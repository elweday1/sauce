/**
 * Sub-Millisecond Module-Agnostic Fast-Path Command Planner (`src/host/command-planner.ts`).
 *
 * Pure TypeScript — ZERO GTK, ZERO hardcoded module IDs or external daemon dependencies.
 * Deterministically maps explicit CLI commands, natural-language phrases, setting intents,
 * and schema-declared IPC aliases against the live {@link UnifiedCommandSchema} in <1 ms,
 * falling back cleanly (`matchedAll: false`) to Tier-2 `'command-planner'` when open-ended
 * language reasoning is required.
 */

import type { CommandStep, UnifiedCommandSchema, UnifiedSchemaSetting } from './command-schema.ts';

/** Splits compound commands on `;`, `,`, `and`, or `then` outside quotes without breaking phrases like "do not disturb". */
export function splitCommandClauses(rawQuery: string): string[] {
	const input = String(rawQuery ?? '').trim();
	if (!input) return [];

	const clauses: string[] = [];
	let cur = '';
	let quote: '"' | "'" | null = null;

	const flush = () => {
		const cleaned = cur.replace(/\s+/g, ' ').replace(/^[;,\s]+|[;,\s.!?]+$/g, '').trim();
		if (cleaned) clauses.push(cleaned);
		cur = '';
	};

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (quote) {
			cur += ch;
			if (ch === quote && input[i - 1] !== '\\') {
				quote = null;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === ';' || ch === ',') {
			flush();
			continue;
		}
		const rest = input.slice(i);
		const conj = rest.match(/^(?:\s+(?:and(?:\s+then)?|then)\s+)/i);
		if (conj && cur.trim().length > 0) {
			flush();
			i += conj[0].length - 1;
			continue;
		}
		cur += ch;
	}
	flush();
	return clauses;
}

function splitShellTokens(text: string): string[] {
	const out: string[] = [];
	let cur = '';
	let quote: '"' | "'" | null = null;
	let hasToken = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (quote) {
			if (ch === quote && text[i - 1] !== '\\') {
				quote = null;
			} else {
				cur += ch;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			hasToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (hasToken) {
				out.push(cur);
				cur = '';
				hasToken = false;
			}
			continue;
		}
		cur += ch;
		hasToken = true;
	}
	if (hasToken) out.push(cur);
	return out;
}

function parseSettingScalar(raw: string): unknown {
	const trimmed = raw.trim();
	try {
		return JSON.parse(trimmed);
	} catch {
		return trimmed;
	}
}

function splitIdentWords(raw: string): string[] {
	return raw
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

function normalizePhraseText(text: string): string {
	return text
		.toLowerCase()
		.replace(/\bdo\s+not\s+disturb\b/g, 'dnd')
		.replace(/\bplay\s*\/\s*pause\b/g, 'play-pause')
		.replace(/\bcolor\s+temp(?:erature)?\b/g, 'kelvin')
		.replace(/\bvol\b/g, 'volume')
		.replace(/\s+/g, ' ')
		.trim();
}

const MODIFIER_STOP_WORDS = new Set([
	'a',
	'an',
	'the',
	'to',
	'for',
	'my',
	'of',
	'into',
	'from',
	'please',
	'mode',
	'top',
	'all'
]);

function singularize(word: string): string {
	if (word.length > 3 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
	if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
	return word;
}

function wordsMatch(a: readonly string[], b: readonly string[]): boolean {
	if (a.length === 0 || b.length === 0) return false;
	if (a.join('') === b.join('')) return true;
	const aSing = a.map(singularize);
	const bSing = b.map(singularize);
	if (aSing.join('') === bSing.join('')) return true;
	if (aSing.length === bSing.length && aSing.every((w) => bSing.includes(w))) return true;
	return false;
}

interface IndexedTarget {
	readonly target: string;
	readonly tokens: readonly string[];
	readonly methods: readonly string[];
	readonly methodMap: Map<string, string>;
	readonly phrases: readonly { phrase: string; method: string }[];
}

interface IndexedSetting {
	readonly setting: UnifiedSchemaSetting;
	readonly idTokens: readonly string[];
	readonly labelTokens: readonly string[];
	readonly allTokens: ReadonlySet<string>;
}

interface SchemaIndex {
	readonly targets: readonly IndexedTarget[];
	readonly settings: readonly IndexedSetting[];
	resolveTarget(raw: string): string | null;
	resolveMethod(target: string, rawMethod: string): string | null;
	getSetting(id: string): UnifiedSchemaSetting | undefined;
}

function buildSchemaIndex(schema: UnifiedCommandSchema): SchemaIndex {
	const targets: IndexedTarget[] = [];
	const targetMap = new Map<string, IndexedTarget>();

	for (const t of schema.targets) {
		const methodMap = new Map<string, string>();
		const methods: string[] = [];
		const phrases: { phrase: string; method: string }[] = [];

		for (const m of t.methods) {
			methodMap.set(m.method.toLowerCase(), m.method);
			methods.push(m.method);
			for (const p of m.phrases ?? []) {
				const clean = normalizePhraseText(p);
				if (clean) phrases.push({ phrase: clean, method: m.method });
			}
		}

		const entry: IndexedTarget = {
			target: t.target,
			tokens: splitIdentWords(t.target),
			methods,
			methodMap,
			phrases
		};
		targets.push(entry);
		targetMap.set(t.target.toLowerCase(), entry);
	}

	const settings: IndexedSetting[] = [];
	const settingMap = new Map<string, UnifiedSchemaSetting>();
	for (const s of schema.settings) {
		const idTokens = splitIdentWords(s.id);
		const labelTokens = splitIdentWords(s.label ?? '');
		settings.push({
			setting: s,
			idTokens,
			labelTokens,
			allTokens: new Set([...idTokens.map(singularize), ...labelTokens.map(singularize)])
		});
		settingMap.set(s.id.toLowerCase(), s);
	}

	return {
		targets,
		settings,
		resolveTarget(raw) {
			const lower = raw.toLowerCase();
			if (targetMap.has(lower)) return targetMap.get(lower)!.target;
			const toks = splitIdentWords(lower);
			const match = targets.find((t) => wordsMatch(toks, t.tokens));
			return match?.target ?? null;
		},
		resolveMethod(target, rawMethod) {
			return targetMap.get(target.toLowerCase())?.methodMap.get(rawMethod.toLowerCase()) ?? null;
		},
		getSetting(id) {
			return settingMap.get(id.toLowerCase());
		}
	};
}

function matchSettingIntent(normClause: string, idx: SchemaIndex): CommandStep | null {
	if (idx.settings.length === 0) return null;

	// 1. Boolean toggle phrases: `stop/disable/turn off <setting>`, `enable/turn on <setting>`, `toggle <setting>`
	let boolVerb: 'on' | 'off' | 'toggle' | null = null;
	let rest = normClause;
	let m = normClause.match(/^(?:enable|turn\s+on|start)\s+(.+)$/i);
	if (m) {
		boolVerb = 'on';
		rest = m[1]!;
	} else if ((m = normClause.match(/^(?:disable|turn\s+off|stop)\s+(.+)$/i))) {
		boolVerb = 'off';
		rest = m[1]!;
	} else if ((m = normClause.match(/^toggle\s+(.+)$/i))) {
		boolVerb = 'toggle';
		rest = m[1]!;
	}

	const restWords = splitIdentWords(rest).filter((w) => !MODIFIER_STOP_WORDS.has(w));
	if (boolVerb && restWords.length >= 2) {
		for (const entry of idx.settings) {
			const s = entry.setting;
			if (s.kind !== 'toggle' && typeof s.value !== 'boolean') continue;
			if (wordsMatch(restWords, entry.idTokens) || wordsMatch(restWords, entry.labelTokens)) {
				const value = boolVerb === 'on' ? true : boolVerb === 'off' ? false : !s.value;
				return { op: 'set', id: s.id, value };
			}
		}
	}

	// 2. Numeric / select value assignment phrases: `[set|move|change] <setting> [to] <scalar>`
	const strippedPrefix = normClause.replace(/^(?:set|move|change)\s+/i, '');
	const tokens = strippedPrefix.split(/\s+/).filter(Boolean);
	if (tokens.length >= 2) {
		const rawVal = tokens[tokens.length - 1]!;
		const subjectTokens = tokens
			.slice(0, -1)
			.filter((w) => !MODIFIER_STOP_WORDS.has(w))
			.flatMap(splitIdentWords);

		if (subjectTokens.length >= 2) {
			for (const entry of idx.settings) {
				const s = entry.setting;
				if (!wordsMatch(subjectTokens, entry.idTokens) && !wordsMatch(subjectTokens, entry.labelTokens)) {
					continue;
				}
				if (s.kind === 'slider' || s.kind === 'number') {
					const numMatch = rawVal.match(/^(-?\d+(?:\.\d+)?)(?:px|%|k|ms|s)?$/i);
					if (numMatch) {
						return { op: 'set', id: s.id, value: Number(numMatch[1]) };
					}
				} else if (s.kind === 'select' && Array.isArray(s.options)) {
					const opt = s.options.find((o) => o.toLowerCase() === rawVal.toLowerCase());
					if (opt) return { op: 'set', id: s.id, value: opt };
				}
			}
		}
	}

	return null;
}

function matchDeclaredPhrase(normClause: string, idx: SchemaIndex): CommandStep | null {
	for (const t of idx.targets) {
		for (const p of t.phrases) {
			if (p.phrase === normClause) {
				return { op: 'call', target: t.target, method: p.method };
			}
		}
	}
	return null;
}

function matchMetricAdjustment(normClause: string, idx: SchemaIndex): CommandStep | null {
	// Relative adjustment: `increase|raise|turn up <metric> [by <N>]` or `<metric> up|down [by <N>]`
	let direction: 'increment' | 'decrement' | null = null;
	let metricTokens: string[] = [];
	let amountArg: string | undefined;

	let m = normClause.match(
		/^(?:(increase|raise|turn\s+up|decrease|lower|turn\s+down)\s+(.+?))(?:\s+(?:by\s+)?(\d+(?:\.\d+)?)[%]?)?$/i
	);
	if (m) {
		direction = /^(?:increase|raise|turn\s+up)$/i.test(m[1]!) ? 'increment' : 'decrement';
		metricTokens = splitIdentWords(m[2]!).filter((w) => !MODIFIER_STOP_WORDS.has(w));
		amountArg = m[3];
	} else if (
		(m = normClause.match(/^(.+?)\s+(up|down)(?:\s+(?:by\s+)?(\d+(?:\.\d+)?)[%]?)?$/i))
	) {
		direction = m[2]!.toLowerCase() === 'up' ? 'increment' : 'decrement';
		metricTokens = splitIdentWords(m[1]!).filter((w) => !MODIFIER_STOP_WORDS.has(w));
		amountArg = m[3];
	}

	if (direction && metricTokens.length >= 1) {
		const match = idx.targets.find((t) => {
			if (!t.methodMap.has(direction!)) return false;
			if (wordsMatch(metricTokens, t.tokens)) return true;
			return t.methods.some((meth) => wordsMatch(metricTokens, splitIdentWords(meth)));
		});
		if (match) {
			return amountArg
				? { op: 'call', target: match.target, method: direction, args: [amountArg] }
				: { op: 'call', target: match.target, method: direction };
		}
	}

	// Numeric setter against matching method (e.g. `set volume 50%`, `5m timer`, `timer for 5m`, `5000k`)
	if ((m = normClause.match(/^(\d{4})\s*k$/i))) {
		const kelvinTarget = idx.targets.find((t) => t.methods.some((meth) => /kelvin/i.test(meth)));
		if (kelvinTarget) {
			const method =
				kelvinTarget.methods.find((meth) => /^kelvin$/i.test(meth)) ??
				kelvinTarget.methods.find((meth) => /kelvin/i.test(meth))!;
			return { op: 'call', target: kelvinTarget.target, method, args: [m[1]!] };
		}
	}

	const setNum = normClause.match(/^(?:set\s+|start\s+)?(.+?)\s+(?:to\s+|for\s+)?(\d+[smh]?|\d+(?:\.\d+)?)[%]?$/i);
	if (setNum) {
		const nounWords = splitIdentWords(setNum[1]!).filter((w) => !MODIFIER_STOP_WORDS.has(w));
		const arg = setNum[2]!;
		if (nounWords.length >= 1) {
			for (const t of idx.targets) {
				const exactMethod = t.methods.find((meth) => wordsMatch(nounWords, splitIdentWords(meth)));
				if (exactMethod) {
					return { op: 'call', target: t.target, method: exactMethod, args: [arg] };
				}
			}
		}
	}

	const preNum = normClause.match(/^(?:set\s+|start\s+)?(\d+[smh]?)\s+([a-z][a-z0-9-]+)$/i);
	if (preNum) {
		const arg = preNum[1]!;
		const nounWords = splitIdentWords(preNum[2]!);
		for (const t of idx.targets) {
			const exactMethod = t.methods.find((meth) => wordsMatch(nounWords, splitIdentWords(meth)));
			if (exactMethod) {
				return { op: 'call', target: t.target, method: exactMethod, args: [arg] };
			}
		}
	}

	return null;
}

function matchTargetMethodIntent(normClause: string, idx: SchemaIndex): CommandStep | null {
	const words = normClause.split(/\s+/).filter(Boolean);
	if (words.length === 0) return null;

	// 1. Single-word boolean / mode triggers (`mute`, `unmute`, `dnd`)
	if (words.length === 1) {
		const w = words[0]!;
		const isUn = w.startsWith('un') && w.length > 4;
		const stem = isUn ? w.slice(2) : w;
		const stemMatch = idx.targets.find((t) => t.methodMap.has(stem));
		if (stemMatch) {
			const method = stemMatch.methodMap.get(stem)!;
			return isUn || w === 'mute'
				? { op: 'call', target: stemMatch.target, method, args: [isUn ? 'off' : 'on'] }
				: { op: 'call', target: stemMatch.target, method };
		}
	}

	// 2. Method + mode/filler (`dark mode`, `light mode`, `toggle dnd`, `dnd on|off`)
	const filtered = words.filter((w) => !MODIFIER_STOP_WORDS.has(w));
	if (filtered.length === 1) {
		const w = filtered[0]!;
		for (const t of idx.targets) {
			const m = t.methodMap.get(w);
			if (m) return { op: 'call', target: t.target, method: m };
			if (wordsMatch([w], t.tokens)) {
				const defMethod = t.methodMap.get('toggle') ?? t.methodMap.get('open');
				if (defMethod) return { op: 'call', target: t.target, method: defMethod };
			}
		}
	}

	// 3. Method/verb + `on|off|toggle` (`dnd on`, `mute off`, `toggle mute`)
	if (filtered.length >= 2) {
		const last = filtered[filtered.length - 1]!;
		const first = filtered[0]!;
		const boolStates = new Set(['on', 'off', 'toggle']);

		if (boolStates.has(last)) {
			const subj = filtered.slice(0, -1).flatMap(splitIdentWords);
			const match = idx.targets.find((t) =>
				t.methods.some((meth) => wordsMatch(subj, splitIdentWords(meth)))
			);
			if (match) {
				const method = match.methods.find((meth) => wordsMatch(subj, splitIdentWords(meth)))!;
				return { op: 'call', target: match.target, method, args: [last] };
			}
			const onTarget = idx.targets.find((t) => wordsMatch(subj, t.tokens) && t.methodMap.has(last));
			if (onTarget) {
				return { op: 'call', target: onTarget.target, method: onTarget.methodMap.get(last)! };
			}
		}

		// `enable|turn on|disable|turn off <method>` without target (`turn on dnd`, `mute audio`)
		const enableVerb = /^(?:enable|turn\s+on|silence|mute)$/i.test(first) ? 'on' : /^(?:disable|turn\s+off|unmute)$/i.test(first) ? 'off' : first === 'toggle' ? 'toggle' : null;
		if (enableVerb) {
			const subj = filtered.slice(1).flatMap(splitIdentWords);
			if (first === 'mute' || first === 'unmute' || first === 'toggle') {
				const argTarget = idx.targets.find(
					(t) =>
						t.methodMap.has(first === 'unmute' ? 'mute' : first) &&
						(wordsMatch(subj, t.tokens) || subj.some((w) => ['sound', 'speaker', 'speakers'].includes(w)))
				);
				if (argTarget && (first === 'mute' || first === 'unmute')) {
					return {
						op: 'call',
						target: argTarget.target,
						method: 'mute',
						args: [first === 'unmute' ? 'off' : 'on']
					};
				}
			}
			const stateTarget = idx.targets.find((t) => wordsMatch(subj, t.tokens) && t.methodMap.has(enableVerb));
			if (stateTarget) {
				return {
					op: 'call',
					target: stateTarget.target,
					method: stateTarget.methodMap.get(enableVerb)!
				};
			}
			const toggleMeth = idx.targets.find((t) =>
				t.methods.some((meth) => wordsMatch(subj, splitIdentWords(meth)))
			);
			if (toggleMeth && (first === 'toggle' || enableVerb === 'on' || enableVerb === 'off')) {
				const method = toggleMeth.methods.find((meth) => wordsMatch(subj, splitIdentWords(meth)))!;
				return { op: 'call', target: toggleMeth.target, method, args: [enableVerb] };
			}
		}
	}

	// 4. `<verb/method> <target>` (e.g., `next wallpaper`, `clear notifications`, `open launcher`, `hide bar`)
	if (filtered.length >= 2) {
		const verb = filtered[0]!;
		const targetWords = filtered.slice(1).flatMap(splitIdentWords);
		for (const t of idx.targets) {
			if (!wordsMatch(targetWords, t.tokens)) continue;
			const method = t.methods.find((meth) => wordsMatch([verb], splitIdentWords(meth)));
			if (method) {
				return { op: 'call', target: t.target, method };
			}
		}
	}

	return null;
}

function matchClause(clause: string, idx: SchemaIndex): CommandStep | null {
	const q = clause.trim();
	if (!q) return null;

	// 1. Undo
	if (/^(?:undo|revert(?:\s+(?:that|last))?)$/i.test(q)) {
		return { op: 'undo' };
	}

	// 2. Explicit reset / set (`reset foo.bar`, `set foo.bar false`, `foo.bar = false`)
	const resetMatch = q.match(/^reset\s+([a-z0-9_.-]+)$/i);
	if (resetMatch) {
		const s = idx.getSetting(resetMatch[1]!);
		if (s) return { op: 'reset', id: s.id };
	}

	const eqMatch = q.match(/^(?:set\s+)?([a-z0-9_-]+\.[a-z0-9_.-]+)\s*(?:=|\s+(?:to\s+)?)\s*(.+)$/i);
	if (eqMatch) {
		const s = idx.getSetting(eqMatch[1]!);
		if (s) return { op: 'set', id: s.id, value: parseSettingScalar(eqMatch[2]!) };
	}

	const spacedSetMatch = q.match(/^set\s+([a-z0-9_-]+)\s+([a-z0-9_.-]+)\s+(?:to\s+)?(.+)$/i);
	if (spacedSetMatch) {
		const s = idx.getSetting(`${spacedSetMatch[1]!}.${spacedSetMatch[2]!}`);
		if (s) return { op: 'set', id: s.id, value: parseSettingScalar(spacedSetMatch[3]!) };
	}

	const norm = normalizePhraseText(q);

	// 3. Schema-declared natural-language phrases on active methods
	const declared = matchDeclaredPhrase(norm, idx);
	if (declared) return declared;

	// 4. Schema-driven setting intents (toggles, sliders, selects)
	const settingStep = matchSettingIntent(norm, idx);
	if (settingStep) return settingStep;

	// 5. Direct `<target> <method> [args...]` match against live IPC targets
	const tokens = splitShellTokens(q);
	if (tokens.length >= 2) {
		const target = idx.resolveTarget(tokens[0]!);
		if (target) {
			const method = idx.resolveMethod(target, tokens[1]!);
			if (method) {
				const args = tokens.slice(2);
				return args.length > 0
					? { op: 'call', target, method, args }
					: { op: 'call', target, method };
			}
		}
	}

	// 6. Schema-driven natural-language target & metric intents
	return matchMetricAdjustment(norm, idx) ?? matchTargetMethodIntent(norm, idx);
}

/**
 * Deterministically plans single or multi-clause commands in <1 ms against `schema`.
 * Returns `matchedAll: true` only when every clause in `rawQuery` resolved cleanly.
 */
export function planFastPath(
	rawQuery: string,
	schema: UnifiedCommandSchema
): { steps: CommandStep[]; matchedAll: boolean } {
	const clauses = splitCommandClauses(rawQuery);
	if (clauses.length === 0) return { steps: [], matchedAll: false };

	const idx = buildSchemaIndex(schema);
	const steps: CommandStep[] = [];
	for (const clause of clauses) {
		const step = matchClause(clause, idx);
		if (!step) return { steps: [], matchedAll: false };
		steps.push(step);
	}
	return { steps, matchedAll: true };
}
