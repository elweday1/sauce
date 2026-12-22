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
import { suggestClosest } from './ipc-router.ts';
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

const BUILTIN_TARGET_DESCRIPTIONS: Record<string, string> = {
	host: 'Runtime status, module lifecycle, diagnostics, schema, find, do, and undo',
	settings: 'Read, write, reset, search, and open shell settings',
	events: 'Emit, request, and list external/bus event topics',
	config: 'Config file path, reload, and validation',
	hooks: 'Lifecycle hook inspection, emission, and reload',
	theme: 'Color mode, palettes, style presets, and theme export',
	popouts: 'Close open popover/overlay windows'
};

function scoreTokenMatch(
	queryLower: string,
	tokens: readonly string[],
	primary: string,
	secondary: string,
	fuzzyPool?: readonly string[]
): number {
	const p = primary.toLowerCase();
	const hay = `${p} ${secondary.toLowerCase()}`;
	if (p === queryLower) return 100;
	if (p.startsWith(queryLower)) return 85;
	if (tokens.length > 0 && tokens.every((tok) => hay.includes(tok))) {
		const primaryHits = tokens.filter((tok) => p.includes(tok)).length;
		return 50 + Math.round((primaryHits / tokens.length) * 25);
	}
	if (tokens.length > 1) {
		const hits = tokens.filter((tok) => hay.includes(tok)).length;
		if (hits >= Math.ceil(tokens.length * 0.75)) {
			return 30 + Math.round((hits / tokens.length) * 15);
		}
	}
	if (fuzzyPool && queryLower.length >= 3) {
		const close = suggestClosest(queryLower, fuzzyPool, 2);
		if (close.length > 0) return 20;
	}
	return 0;
}

export function findCapabilities(
	this: ShellHost,
	rawQuery = '',
	opts: { format?: string; limit?: number } = {}
): unknown {
	const query = String(rawQuery ?? '').trim();
	const isText = String(opts.format ?? 'text').trim().toLowerCase() === 'text';
	const limit = opts.limit === undefined ? 10 : opts.limit;
	const unlimited = limit <= 0;

	const status = this.status();
	const activeMods = this.getActiveModules();
	const dormantIds = this.getDormantModules();
	const failedMods = this.getFailedModules();
	const desc = this.ipc.describe();
	const allSettings = this.collectSettingDescriptors();
	const externalTopics = [...this.externalTopics].sort();

	const modMetaMap = new Map<string, { description?: string; provides: readonly string[] }>();
	for (const m of activeMods) {
		modMetaMap.set(m.id, {
			description: m.def.meta?.description,
			provides: m.provides
		});
	}

	if (!query) {
		const targets = (desc.targets ?? []).map((t) => {
			const modDesc = modMetaMap.get(t.target)?.description;
			const description = modDesc || BUILTIN_TARGET_DESCRIPTIONS[t.target] || '';
			return {
				target: t.target,
				methodCount: t.methodCount,
				...(description ? { description } : {})
			};
		});
		const dormantTargets = desc.dormantTargets ?? [];
		if (!isText) {
			return {
				query: '',
				overview: true,
				status,
				targets,
				dormantTargets,
				settingsCount: allSettings.length,
				externalTopics
			};
		}

		const lines: string[] = [
			`sauce · mode=${status.mode} · ${activeMods.length} active, ${dormantIds.length} dormant, ${failedMods.length} failed · ${allSettings.length} settings`,
			'',
			'IPC Targets:'
		];
		const maxTarget = Math.max(12, ...targets.map((t) => t.target.length));
		for (const t of targets) {
			const countStr = `(${String(t.methodCount).padStart(2)})`;
			const descStr = t.description ? `  ${t.description}` : '';
			lines.push(`  ${t.target.padEnd(maxTarget + 2)} ${countStr}${descStr}`);
		}
		if (dormantTargets.length > 0) {
			lines.push('');
			lines.push(`Dormant (auto-hydrate on call): ${dormantTargets.join(', ')}`);
		}
		lines.push('');
		lines.push(`External Event Topics: ${externalTopics.join(', ')} (plus user:*)`);
		lines.push('');
		lines.push(
			'Explore: sauce find <keyword> | sauce describe <target> | sauce get <module> | sauce schema <filter> --compact'
		);
		return lines.join('\n');
	}

	const qLower = query.toLowerCase();
	const tokens = qLower.split(/\s+/).filter(Boolean);

	const actions: Array<{
		target: string;
		method: string;
		command: string;
		argsHint?: string;
		description?: string;
		destructive: boolean;
		score: number;
	}> = [];
	for (const summary of desc.targets ?? []) {
		const detail = this.ipc.describe(summary.target);
		for (const m of detail.methods ?? []) {
			if (summary.target === 'host' && m.method === 'complete') continue;
			const primary = `${summary.target}.${m.method}`;
			const secondary = `${summary.target} ${m.method} ${m.label} ${m.description ?? ''} ${(m.phrases ?? []).join(' ')} ${m.argsHint ?? ''}`;
			const score = Math.max(
				scoreTokenMatch(qLower, tokens, primary, secondary),
				scoreTokenMatch(qLower, tokens, m.method, secondary, [summary.target, m.method]),
				summary.target.toLowerCase() === qLower ? 80 : 0
			);
			if (score > 0) {
				actions.push({
					target: summary.target,
					method: m.method,
					command: m.command,
					...(m.argsHint ? { argsHint: m.argsHint } : {}),
					...(m.description ? { description: m.description } : {}),
					destructive: isDestructiveCall(summary.target, m.method),
					score
				});
			}
		}
	}
	actions.sort(
		(a, b) =>
			b.score - a.score ||
			a.target.localeCompare(b.target) ||
			a.method.localeCompare(b.method)
	);

	const settings: Array<{
		id: string;
		value: unknown;
		defaultValue?: unknown;
		type: string;
		label: string;
		description?: string;
		command: string;
		score: number;
	}> = [];
	for (const d of allSettings) {
		const secondary = `${d.moduleId} ${d.key} ${d.label} ${d.description ?? ''} ${(d.options ?? []).join(' ')}`;
		const score = Math.max(
			scoreTokenMatch(qLower, tokens, d.id, secondary, [d.id, d.key]),
			scoreTokenMatch(qLower, tokens, d.key, secondary),
			d.moduleId.toLowerCase() === qLower ? 75 : 0
		);
		if (score > 0) {
			settings.push({
				id: d.id,
				value: d.value,
				...(d.defaultValue !== undefined ? { defaultValue: d.defaultValue } : {}),
				type: this.formatSettingTypeSpec(d),
				label: d.label,
				...(d.description ? { description: d.description } : {}),
				command: `sauce set ${d.id} <value>`,
				score
			});
		}
	}
	settings.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

	const modules: Array<{
		id: string;
		state: 'active' | 'dormant' | 'failed';
		provides: readonly string[];
		description?: string;
		score: number;
	}> = [];
	const seenMods = new Set<string>();
	const pushMod = (
		id: string,
		state: 'active' | 'dormant' | 'failed',
		provides: readonly string[],
		label?: string,
		description?: string
	): void => {
		if (seenMods.has(id)) return;
		seenMods.add(id);
		const secondary = `${provides.join(' ')} ${label ?? ''} ${description ?? ''}`;
		const score = scoreTokenMatch(qLower, tokens, id, secondary, [id]);
		if (score > 0) {
			modules.push({
				id,
				state,
				provides,
				...(description ? { description } : {}),
				score
			});
		}
	};
	for (const m of activeMods) {
		pushMod(m.id, 'active', m.provides, m.def.meta?.label, m.def.meta?.description);
	}
	for (const id of dormantIds) {
		const manifest = this.loader.getManifest(id);
		pushMod(id, 'dormant', this.loader.getProvides(id), manifest?.meta?.label, manifest?.meta?.description);
	}
	for (const f of failedMods) {
		const manifest = this.loader.getManifest(f.id);
		pushMod(f.id, 'failed', this.loader.getProvides(f.id), manifest?.meta?.label, f.error);
	}
	modules.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

	const eventMap = new Map<
		string,
		{ topic: string; external: boolean; owner?: string; label?: string }
	>();
	for (const topic of externalTopics) {
		eventMap.set(topic, { topic, external: true });
	}
	for (const bucket of this.topicRegistry.values()) {
		for (const e of bucket) {
			const existing = eventMap.get(e.topic);
			const external = this.isExternalTopicAllowed(e.topic);
			eventMap.set(e.topic, {
				topic: e.topic,
				external: existing?.external || external,
				owner: e.moduleId,
				label: typeof e.meta?.label === 'string' ? e.meta.label : existing?.label
			});
		}
	}
	const events: Array<{
		topic: string;
		external: boolean;
		owner?: string;
		command: string;
		score: number;
	}> = [];
	for (const e of eventMap.values()) {
		const secondary = `${e.owner ?? ''} ${e.label ?? ''} ${e.external ? 'external' : 'bus'}`;
		const score = scoreTokenMatch(qLower, tokens, e.topic, secondary, [e.topic]);
		if (score > 0) {
			events.push({
				topic: e.topic,
				external: e.external,
				...(e.owner ? { owner: e.owner } : {}),
				command: e.external
					? `sauce events emit ${e.topic} [json]`
					: `sauce subscribe ${e.topic}`,
				score
			});
		}
	}
	events.sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic));

	const counts = {
		actions: actions.length,
		settings: settings.length,
		modules: modules.length,
		events: events.length
	};

	const modEventLimit = unlimited ? Infinity : Math.min(limit, 6);
	const sliceActions = unlimited ? actions : actions.slice(0, limit);
	const sliceSettings = unlimited ? settings : settings.slice(0, limit);
	const sliceModules = unlimited ? modules : modules.slice(0, modEventLimit);
	const sliceEvents = unlimited ? events : events.slice(0, modEventLimit);

	if (!isText) {
		return {
			query,
			counts,
			actions: sliceActions,
			settings: sliceSettings,
			modules: sliceModules,
			events: sliceEvents
		};
	}

	if (
		counts.actions === 0 &&
		counts.settings === 0 &&
		counts.modules === 0 &&
		counts.events === 0
	) {
		return [
			`No live actions, settings, modules, or events matched "${query}".`,
			"Try 'sauce find' for the system overview, or 'sauce describe' for all IPC targets."
		].join('\n');
	}

	const lines: string[] = [];
	const pushGap = () => {
		if (lines.length > 0) lines.push('');
	};

	if (sliceActions.length > 0) {
		lines.push(`Actions (${sliceActions.length}/${counts.actions}):`);
		for (const a of sliceActions) {
			const destr = a.destructive ? ' [destructive]' : '';
			const descStr = a.description ? `  — ${a.description}` : '';
			lines.push(`  ${a.command}${destr}${descStr}`);
		}
	}

	if (sliceSettings.length > 0) {
		pushGap();
		lines.push(`Settings (${sliceSettings.length}/${counts.settings}):`);
		for (const s of sliceSettings) {
			const rawVal = JSON.stringify(s.value ?? null);
			const valStr = rawVal.length > 32 ? `${rawVal.slice(0, 29)}...` : rawVal;
			lines.push(`  ${s.id} = ${valStr}  (${s.type})  — ${s.label}`);
		}
	}

	if (sliceModules.length > 0) {
		pushGap();
		lines.push(`Modules (${sliceModules.length}/${counts.modules}):`);
		for (const m of sliceModules) {
			const descStr = m.description ? `  — ${m.description}` : '';
			lines.push(`  ${m.id} [${m.state}]${descStr}`);
		}
	}

	if (sliceEvents.length > 0) {
		pushGap();
		lines.push(`Events (${sliceEvents.length}/${counts.events}):`);
		for (const e of sliceEvents) {
			lines.push(`  ${e.command}  (${e.external ? 'external' : 'bus'})`);
		}
	}

	const truncated =
		sliceActions.length < counts.actions ||
		sliceSettings.length < counts.settings ||
		sliceModules.length < counts.modules ||
		sliceEvents.length < counts.events;
	if (truncated) {
		lines.push('');
		lines.push('Tip: pass --limit 50 or --all (or --json) to see all matches.');
	}
	return lines.join('\n');
}
