/**
 * Unified Live Command Schema, Destructive Safety Classifier & GBNF Generator
 * (`src/host/command-schema.ts`).
 *
 * Pure TypeScript — ZERO GTK, ZERO hardcoded LLM/daemon dependencies.
 * Exports the complete runtime action surface (IPC targets/methods + schema settings)
 * as structured JSON, compact prompt text, and llama.cpp GBNF grammar so either a
 * sub-millisecond in-process planner or any decoupled `'command-planner'` capability can
 * emit schema-guaranteed, undoable multi-step desktop commands.
 */

export type CommandStep =
	| {
			readonly op: 'call';
			readonly target: string;
			readonly method: string;
			readonly args?: readonly string[];
	  }
	| {
			readonly op: 'set';
			readonly id: string;
			readonly value: unknown;
	  }
	| {
			readonly op: 'reset';
			readonly id: string;
	  }
	| {
			readonly op: 'undo';
	  };

export interface UnifiedSchemaTargetMethod {
	readonly method: string;
	readonly argsHint?: string;
	readonly description?: string;
	readonly phrases?: readonly string[];
	readonly destructive: boolean;
}

export interface UnifiedSchemaTarget {
	readonly target: string;
	readonly methods: readonly UnifiedSchemaTargetMethod[];
}

export interface UnifiedSchemaSetting {
	readonly id: string;
	readonly kind: string;
	readonly value: unknown;
	readonly defaultValue?: unknown;
	readonly min?: number;
	readonly max?: number;
	readonly unit?: string;
	readonly options?: readonly string[];
	readonly label: string;
	readonly description?: string;
}

export interface UnifiedCommandSchema {
	readonly targets: readonly UnifiedSchemaTarget[];
	readonly settings: readonly UnifiedSchemaSetting[];
}

export interface NlPlannerRequest {
	readonly query: string;
	readonly schema: UnifiedCommandSchema;
	readonly gbnf: string;
}

export interface NlPlannerResult {
	readonly steps: readonly CommandStep[];
	readonly summary?: string;
	readonly ms?: number;
	readonly model?: string;
}

export interface NlPlannerContract {
	plan(req: NlPlannerRequest): Promise<NlPlannerResult | null>;
	status?(): Record<string, unknown>;
}

const DESTRUCTIVE_METHODS = new Set([
	'disable',
	'clear',
	'delete',
	'eject',
	'poweroff',
	'reboot',
	'suspend',
	'stop-recording',
	'stopcast',
	'uninstall'
]);

/** Returns `true` when invoking `target.method` can log out, power down, erase, or terminate state. */
export function isDestructiveCall(_target: string, method: string): boolean {
	const m = String(method ?? '')
		.trim()
		.toLowerCase();
	if (!m) return false;
	return DESTRUCTIVE_METHODS.has(m) || m.startsWith('kill');
}

function escapeGbnfStringLiteral(raw: string): string {
	const escaped = raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
	return `"${escaped}"`;
}

function gbnfJsonString(value: string): string {
	return escapeGbnfStringLiteral(JSON.stringify(value));
}

/**
 * Generates a llama.cpp-compatible GBNF grammar strictly constraining model output
 * to `{"steps":[...]}` using only live targets, valid `(target, method)` pairs,
 * valid setting IDs, and schema-matched value types.
 */
export function buildCommandGbnf(schema: UnifiedCommandSchema): string {
	const lines: string[] = [
		'root ::= "{" ws "\\"steps\\"" ws ":" ws "[" ws step (ws "," ws step)? (ws "," ws step)? (ws "," ws step)? (ws "," ws step)? (ws "," ws step)? ws "]" ws "}"'
	];

	const stepBranches = ['undo-step'];
	const activeTargets = schema.targets.filter((t) => t.methods.length > 0);
	const toggleSettings = schema.settings.filter((s) => s.kind === 'toggle');
	const numberSettings = schema.settings.filter((s) => s.kind === 'slider' || s.kind === 'number');
	const selectSettings = schema.settings.filter(
		(s) => s.kind === 'select' && Array.isArray(s.options) && s.options.length > 0
	);
	const stringKinds = new Set(['text', 'path', 'color', 'font']);
	const stringSettings = schema.settings.filter((s) => stringKinds.has(s.kind));
	const otherSettings = schema.settings.filter(
		(s) =>
			s.kind !== 'toggle' &&
			s.kind !== 'slider' &&
			s.kind !== 'number' &&
			!stringKinds.has(s.kind) &&
			!(s.kind === 'select' && Array.isArray(s.options) && s.options.length > 0)
	);

	if (activeTargets.length > 0) {
		stepBranches.unshift('call-step');
	}
	if (schema.settings.length > 0) {
		stepBranches.push('set-step', 'reset-step');
	}

	lines.push(`step ::= ${stepBranches.join(' | ')}`);
	lines.push('undo-step ::= "{" ws "\\"op\\"" ws ":" ws "\\"undo\\"" ws "}"');

	if (activeTargets.length > 0) {
		const targetRules: string[] = [];
		for (let i = 0; i < activeTargets.length; i++) {
			const t = activeTargets[i]!;
			const ruleName = `call-target-${i}`;
			const methodChoices = t.methods.map((m) => gbnfJsonString(m.method)).join(' | ');
			lines.push(
				`${ruleName} ::= "\\"target\\"" ws ":" ws ${gbnfJsonString(t.target)} ws "," ws "\\"method\\"" ws ":" ws (${methodChoices})`
			);
			targetRules.push(ruleName);
		}
		lines.push(`call-pair ::= ${targetRules.join(' | ')}`);
		lines.push(
			'call-step ::= "{" ws "\\"op\\"" ws ":" ws "\\"call\\"" ws "," ws call-pair (ws "," ws "\\"args\\"" ws ":" ws string-array)? ws "}"'
		);
	}

	if (schema.settings.length > 0) {
		const setRules: string[] = [];
		if (toggleSettings.length > 0) {
			const ids = toggleSettings.map((s) => gbnfJsonString(s.id)).join(' | ');
			lines.push(`set-toggle ::= "\\"id\\"" ws ":" ws (${ids}) ws "," ws "\\"value\\"" ws ":" ws boolean`);
			setRules.push('set-toggle');
		}
		if (numberSettings.length > 0) {
			const ids = numberSettings.map((s) => gbnfJsonString(s.id)).join(' | ');
			lines.push(`set-number ::= "\\"id\\"" ws ":" ws (${ids}) ws "," ws "\\"value\\"" ws ":" ws number`);
			setRules.push('set-number');
		}
		for (let i = 0; i < selectSettings.length; i++) {
			const s = selectSettings[i]!;
			const ruleName = `set-select-${i}`;
			const opts = s.options!.map((o) => gbnfJsonString(o)).join(' | ');
			lines.push(
				`${ruleName} ::= "\\"id\\"" ws ":" ws ${gbnfJsonString(s.id)} ws "," ws "\\"value\\"" ws ":" ws (${opts})`
			);
			setRules.push(ruleName);
		}
		if (stringSettings.length > 0) {
			const ids = stringSettings.map((s) => gbnfJsonString(s.id)).join(' | ');
			lines.push(`set-string ::= "\\"id\\"" ws ":" ws (${ids}) ws "," ws "\\"value\\"" ws ":" ws string`);
			setRules.push('set-string');
		}
		if (otherSettings.length > 0) {
			const ids = otherSettings.map((s) => gbnfJsonString(s.id)).join(' | ');
			lines.push(`set-other ::= "\\"id\\"" ws ":" ws (${ids}) ws "," ws "\\"value\\"" ws ":" ws scalar`);
			setRules.push('set-other');
		}

		lines.push(`set-pair ::= ${setRules.join(' | ')}`);
		lines.push('set-step ::= "{" ws "\\"op\\"" ws ":" ws "\\"set\\"" ws "," ws set-pair ws "}"');

		const allSettingIds = schema.settings.map((s) => gbnfJsonString(s.id)).join(' | ');
		lines.push(`setting-id ::= ${allSettingIds}`);
		lines.push('reset-step ::= "{" ws "\\"op\\"" ws ":" ws "\\"reset\\"" ws "," ws "\\"id\\"" ws ":" ws setting-id ws "}"');
	}

	lines.push(
		'string-array ::= "[" ws "]" | "[" ws string (ws "," ws string)? (ws "," ws string)? (ws "," ws string)? ws "]"',
		'scalar ::= boolean | number | string',
		'boolean ::= "true" | "false"',
		'number ::= "-"? ([0-9] | [1-9] [0-9]{0,4}) ("." [0-9]{1,2})?',
		'string ::= "\\"" ([^"\\\\\\n\\r] | "\\\\" ["\\\\/bfnrt])* "\\""',
		'ws ::= ""'
	);

	return `${lines.join('\n')}\n`;
}

/**
 * Formats the static, KV-cacheable system schema prompt listing all live IPC targets
 * and schema settings cleanly without redundant per-field verbosity.
 */
export function buildPlannerSystemPrompt(schema: UnifiedCommandSchema): string {
	const lines: string[] = [
		'Translate desktop requests into JSON: {"steps":[...]}.',
		'Step ops:',
		'- {"op":"call","target":"<t>","method":"<m>","args":["..."]} (omit args when none)',
		'- {"op":"set","id":"<module.key>","value":<bool|number|string>}',
		'- {"op":"reset","id":"<module.key>"}',
		'- {"op":"undo"}',
		'Rules: Use ONLY targets, methods, setting IDs, and options below. Decompose multi-step requests into ordered steps. Do not invent file paths or names for args. Prefer "call" for runtime actions listed under IPC Targets and "set" for persistent preferences listed under Settings.',
		'',
		'IPC Targets:'
	];

	for (const t of schema.targets) {
		lines.push(`${t.target}: ${t.methods.map((m) => m.method).join(', ')}`);
	}

	if (schema.settings.length > 0) {
		lines.push('', 'Settings:');
		for (const s of schema.settings) {
			let typeHint = s.kind;
			if (s.kind === 'slider' || s.kind === 'number') {
				typeHint = `${s.min ?? ''}..${s.max ?? ''}${s.unit ?? ''}`;
			} else if (s.kind === 'select' && s.options?.length) {
				typeHint = s.options.join('|');
			}
			lines.push(`${s.id} [${typeHint}]`);
		}
	}

	const sampleTarget = schema.targets.find((t) => t.methods.length > 0);
	const sampleSetting = schema.settings.find((s) => s.kind === 'toggle' || typeof s.value === 'boolean') ?? schema.settings[0];
	if (sampleTarget || sampleSetting) {
		lines.push('', 'Examples:');
		if (sampleTarget) {
			const m = sampleTarget.methods[0]!;
			const step = { op: 'call', target: sampleTarget.target, method: m.method };
			lines.push(`Q: ${m.method} ${sampleTarget.target} -> ${JSON.stringify({ steps: [step] })}`);
		}
		if (sampleSetting) {
			const exVal = sampleSetting.kind === 'toggle' ? !sampleSetting.value : sampleSetting.defaultValue ?? sampleSetting.value;
			const step = { op: 'set', id: sampleSetting.id, value: exVal };
			lines.push(`Q: set ${sampleSetting.id} -> ${JSON.stringify({ steps: [step] })}`);
		}
	}

	return lines.join('\n');
}

/**
 * Formats a compact, cache-friendly prompt listing all live targets and settings
 * followed by the user request so `cache_prompt: true` keeps KV cache warm across calls.
 */
export function buildCompactPlannerPrompt(schema: UnifiedCommandSchema, query: string): string {
	return `${buildPlannerSystemPrompt(schema)}\n\nRequest: ${query.trim()}\nJSON:`;
}
