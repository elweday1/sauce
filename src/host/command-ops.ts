import {
	buildCommandGbnf,
	isDestructiveCall,
	type CommandStep,
	type NlPlannerContract,
	type UnifiedCommandSchema,
	type UnifiedSchemaTarget
} from './command-schema.ts';
import {
	planFastPath
} from './command-planner.ts';
import type { ShellHost } from './index.ts';

export function formatCommandStepCli(this: ShellHost, step: CommandStep): string {
	if (step.op === 'undo') return 'sauce undo';
	if (step.op === 'reset') return `sauce reset ${step.id}`;
	if (step.op === 'set') return `sauce set ${step.id} ${JSON.stringify(step.value)}`;
	const args = step.args?.length ? ` ${step.args.join(' ')}` : '';
	return `sauce call ${step.target} ${step.method}${args}`;
}

export function validateAndNormalizeStep(
	this: ShellHost,
	rawStep: CommandStep,
	schema: UnifiedCommandSchema
): { step: CommandStep; destructive: boolean } {
	if (!rawStep || typeof rawStep !== 'object') {
		throw new Error('Planned command step must be an object.');
	}
	if (rawStep.op === 'undo') {
		return { step: { op: 'undo' }, destructive: false };
	}
	if (rawStep.op === 'reset' || rawStep.op === 'set') {
		const cleanId = String(rawStep.id ?? '').trim().toLowerCase();
		const match = schema.settings.find((s) => s.id.toLowerCase() === cleanId);
		if (!match) {
			throw new Error(`Unknown setting "${rawStep.id}" in planned step.`);
		}
		if (rawStep.op === 'reset') {
			return { step: { op: 'reset', id: match.id }, destructive: false };
		}
		return {
			step: { op: 'set', id: match.id, value: rawStep.value },
			destructive: false
		};
	}
	if (rawStep.op === 'call') {
		const rawT = String(rawStep.target ?? '').trim().toLowerCase();
		const rawM = String(rawStep.method ?? '').trim().toLowerCase();
		const targetEntry = schema.targets.find((t) => t.target.toLowerCase() === rawT);
		if (!targetEntry) {
			throw new Error(`Unknown IPC target "${rawStep.target}" in planned step.`);
		}
		const methodEntry = targetEntry.methods.find((m) => m.method.toLowerCase() === rawM);
		if (!methodEntry) {
			throw new Error(
				`Unknown IPC method "${targetEntry.target}.${rawStep.method}" in planned step.`
			);
		}
		const args = Array.isArray(rawStep.args)
			? rawStep.args.map((a) => String(a))
			: undefined;
		return {
			step:
				args && args.length > 0
					? { op: 'call', target: targetEntry.target, method: methodEntry.method, args }
					: { op: 'call', target: targetEntry.target, method: methodEntry.method },
			destructive: isDestructiveCall(targetEntry.target, methodEntry.method)
		};
	}
	throw new Error('Unsupported command step op.');
}

export async function performUndo(this: ShellHost): Promise<{
		readonly ok: true;
		readonly undone: string;
		readonly steps: readonly CommandStep[];
		readonly remainingUndoCount: number;
	}> {
	const frame = this.undoStack.pop();
	if (!frame) {
		throw new Error('Nothing to undo.');
	}
	for (const step of frame.revertSteps) {
		if (step.op === 'set') {
			const { moduleId, key } = this.parseModuleAndKey(step.id);
			await this.applyValidatedSetting(moduleId, key, step.value);
		} else if (step.op === 'reset') {
			const { moduleId, key } = this.parseModuleAndKey(step.id);
			await this.resetValidatedSetting(moduleId, key);
		}
	}
	return {
		ok: true,
		undone: frame.label,
		steps: frame.revertSteps,
		remainingUndoCount: this.undoStack.length
	};
}

export async function executeCommandBatch(
	this: ShellHost,
	rawQuery: string,
	opts: { dryRun?: boolean; force?: boolean; format?: string } = {}
): Promise<unknown> {
	const query = String(rawQuery ?? '').trim();
	if (!query) {
		throw new Error('Usage: sauce do "<natural language command...>" [--dry-run] [--yes]');
	}

	const dryRun = Boolean(opts.dryRun);
	const force = Boolean(opts.force);
	const isText = String(opts.format ?? '').trim().toLowerCase() === 'text';
	const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
	const schema = this.buildUnifiedSchema();

	const fast = planFastPath(query, schema);
	let rawSteps: CommandStep[] = [];
	let mode: 'fast' | 'planner' | 'semantic' = 'fast';
	let modelName: string | undefined;

	if (fast.matchedAll) {
		rawSteps = fast.steps;
	} else {
		const planner = this.registry.useOptional<NlPlannerContract>('command-planner');
		if (planner && typeof planner.plan === 'function') {
			const gbnf = buildCommandGbnf(schema);
			const planned = await planner.plan({ query, schema, gbnf });
			if (planned && Array.isArray(planned.steps) && planned.steps.length > 0) {
				rawSteps = [...planned.steps];
				mode = 'planner';
				modelName = planned.model;
			}
		}
		if (rawSteps.length === 0 && fast.steps.length === 0) {
			const descriptors = this.collectSettingDescriptors();
			const askRes = await this.semantic.ask(query, descriptors, 5);
			if (askRes.proposed) {
				rawSteps = [
					askRes.proposed.op === 'reset'
						? { op: 'reset', id: askRes.proposed.id }
						: { op: 'set', id: askRes.proposed.id, value: askRes.proposed.value }
				];
				mode = 'semantic';
			}
		}
	}

	if (rawSteps.length === 0) {
		throw new Error(
			`Could not understand "${query}". Try e.g. 'sauce do "dark mode and mute"', 'sauce list', or enable a 'command-planner' capability provider.`
		);
	}

	const validated = rawSteps.map((s) => this.validateAndNormalizeStep(s, schema));
	const steps = validated.map((v) => v.step);
	const destructiveSteps = validated
		.filter((v) => v.destructive)
		.map((v) => this.formatCommandStepCli(v.step));

	if (destructiveSteps.length > 0 && !force && !dryRun) {
		throw new Error(
			`Refusing destructive action (${destructiveSteps.join('; ')}) without confirmation. Re-run with --yes (or preview with --dry-run).`
		);
	}

	if (dryRun) {
		const ms = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) / 10;
		const payload = {
			ok: true,
			query,
			mode,
			dryRun: true,
			applied: false,
			steps,
			destructive: destructiveSteps,
			undoable: false,
			ms,
			...(modelName ? { model: modelName } : {})
		};
		if (!isText) return payload;
		const lines = [
			`Dry run (${mode}${modelName ? ` · ${modelName}` : ''}, ${ms} ms) — ${steps.length} step${steps.length === 1 ? '' : 's'}:`
		];
		steps.forEach((st, i) => lines.push(`  ${i + 1}. ${this.formatCommandStepCli(st)}`));
		if (destructiveSteps.length > 0) {
			lines.push(`Warning: includes destructive step(s); pass --yes when executing.`);
		}
		return lines.join('\n');
	}

	const revertSteps: CommandStep[] = [];
	const results: Array<{ step: CommandStep; command: string; result: unknown }> = [];

	for (const step of steps) {
		const command = this.formatCommandStepCli(step);
		if (step.op === 'undo') {
			const u = await this.performUndo();
			results.push({ step, command, result: u });
		} else if (step.op === 'set') {
			const { moduleId, key } = this.parseModuleAndKey(step.id);
			const mut = await this.applyValidatedSetting(moduleId, key, step.value);
			const found = this.findSettingField(moduleId, key);
			const wasUnset =
				mut.previous === null ||
				(found?.field.defaultValue !== undefined && mut.previous === found.field.defaultValue);
			revertSteps.push(
				wasUnset && found?.field.defaultValue === undefined
					? { op: 'reset', id: step.id }
					: { op: 'set', id: step.id, value: mut.previous }
			);
			results.push({ step, command, result: mut });
		} else if (step.op === 'reset') {
			const { moduleId, key } = this.parseModuleAndKey(step.id);
			const mut = await this.resetValidatedSetting(moduleId, key);
			if (mut.previous !== null && mut.previous !== undefined) {
				revertSteps.push({ op: 'set', id: step.id, value: mut.previous });
			}
			results.push({ step, command, result: mut });
		} else {
			const res = await this.ipc.dispatch({
				target: step.target,
				method: step.method,
				args: [...(step.args ?? [])]
			});
			if (!res.ok) {
				throw new Error(res.error ?? `Failed executing "${command}"`);
			}
			results.push({ step, command, result: res.result });
		}
	}

	this.pushUndoFrame(query, revertSteps.reverse());
	const ms = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) / 10;
	const payload = {
		ok: true,
		query,
		mode,
		dryRun: false,
		applied: true,
		steps,
		results,
		undoable: revertSteps.length > 0,
		ms,
		...(modelName ? { model: modelName } : {})
	};
	if (!isText) return payload;
	const lines = [
		`Executed (${mode}${modelName ? ` · ${modelName}` : ''}, ${ms} ms) — ${steps.length} step${steps.length === 1 ? '' : 's'}:`
	];
	steps.forEach((st, i) => lines.push(`  ${i + 1}. ${this.formatCommandStepCli(st)}`));
	if (revertSteps.length > 0) {
		lines.push("Run 'sauce undo' to revert.");
	}
	return lines.join('\n');
}

export function buildUnifiedSchema(this: ShellHost): UnifiedCommandSchema {
	const desc = this.ipc.describe();
	const excludedByTarget: Record<string, ReadonlySet<string>> = {
		host: new Set(['complete', 'describe', 'schema', 'do', 'undo']),
		settings: new Set(['ask'])
	};
	const targets: UnifiedSchemaTarget[] = [];
	for (const summary of desc.targets ?? []) {
		const detail = this.ipc.describe(summary.target);
		const skipSet = excludedByTarget[summary.target];
		const methods = (detail.methods ?? [])
			.filter((m) => !skipSet?.has(m.method))
			.map((m) => ({
				method: m.method,
				...(m.argsHint ? { argsHint: m.argsHint } : {}),
				...(m.description ? { description: m.description } : {}),
				...(m.phrases?.length ? { phrases: m.phrases } : {}),
				destructive: isDestructiveCall(summary.target, m.method)
			}));
		if (methods.length > 0) {
			targets.push({ target: summary.target, methods });
		}
	}

	const settings = this.collectSettingDescriptors().map((d) => ({
		id: d.id,
		kind: d.kind,
		value: d.value,
		...(d.defaultValue !== undefined ? { defaultValue: d.defaultValue } : {}),
		...(d.min !== undefined ? { min: d.min } : {}),
		...(d.max !== undefined ? { max: d.max } : {}),
		...(d.unit ? { unit: d.unit } : {}),
		...(d.options ? { options: d.options } : {}),
		label: d.label,
		...(d.description ? { description: d.description } : {})
	}));

	return { targets, settings };
}
