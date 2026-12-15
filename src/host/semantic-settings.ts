/**
 * Pure-TS Semantic Settings Search & Safe Intent Resolver (`src/host/semantic-settings.ts`).
 *
 * - Ranks shell & live settings using embedding similarity (from any injected embedder
 *   or registered `'embedder'` capability) combined with a lightweight lexical tie-breaker.
 * - Falls back cleanly to deterministic lexical matching when no embedder is attached
 *   or when the external embed daemon is offline.
 * - Caches normalized setting vectors by a schema fingerprint (excluding live values),
 *   batching doc embeds in chunks of <= 128 items and incurring zero boot overhead.
 * - Parses deterministic user intent (`boolHint`, `numberHint`, `deltaHint`, `toggle`, `reset`)
 *   into a schema-safe `ProposedSettingAction` without hallucinating out-of-range values.
 */

export type SemanticEmbedder = (
	texts: string[],
	mode: 'query' | 'document'
) => Promise<number[][] | null>;

export interface SemanticSettingEntry {
	readonly id: string;
	readonly moduleId: string;
	readonly key: string;
	readonly pageId?: string;
	readonly label: string;
	readonly description?: string;
	readonly kind: string;
	readonly source: 'owned' | 'live';
	readonly value: unknown;
	readonly defaultValue?: unknown;
	readonly min?: number;
	readonly max?: number;
	readonly step?: number;
	readonly unit?: string;
	readonly options?: readonly string[];
}

export type SettingMutationIntent = 'set' | 'toggle' | 'reset' | 'inspect';

export interface ParsedSettingIntent {
	readonly rawQuery: string;
	readonly cleanQuery: string;
	readonly intent: SettingMutationIntent;
	readonly boolHint?: boolean;
	readonly numberHint?: number;
	readonly deltaHint?: 1 | -1;
	readonly unitHint?: string;
}

export interface SemanticSettingMatch {
	readonly id: string;
	readonly moduleId: string;
	readonly key: string;
	readonly label: string;
	readonly description?: string;
	readonly kind: string;
	readonly value: unknown;
	readonly defaultValue?: unknown;
	readonly min?: number;
	readonly max?: number;
	readonly step?: number;
	readonly unit?: string;
	readonly options?: readonly string[];
	readonly score: number;
	readonly semanticScore?: number;
	readonly lexicalScore: number;
}

export interface ProposedSettingAction {
	readonly op: 'set' | 'reset';
	readonly id: string;
	readonly moduleId: string;
	readonly key: string;
	readonly value?: unknown;
	readonly command: string;
	readonly reason: string;
}

export interface SemanticAskResult {
	readonly ok: boolean;
	readonly query: string;
	readonly mode: 'semantic' | 'lexical';
	readonly applied: boolean;
	readonly intent: ParsedSettingIntent;
	readonly proposed: ProposedSettingAction | null;
	readonly matches: readonly SemanticSettingMatch[];
	readonly previous?: unknown;
	readonly value?: unknown;
}

const EMBED_BATCH_SIZE = 128;
const SEMANTIC_PROPOSE_THRESHOLD = 0.68;
const LEXICAL_PROPOSE_THRESHOLD = 0.5;

const STOPWORDS = new Set([
	'a',
	'an',
	'the',
	'to',
	'from',
	'for',
	'of',
	'on',
	'off',
	'in',
	'is',
	'are',
	'be',
	'it',
	'my',
	'me',
	'i',
	'can',
	'you',
	'please',
	'make',
	'set',
	'get',
	'change',
	'turn',
	'switch',
	'enable',
	'disable',
	'stop',
	'start',
	'activate',
	'deactivate',
	'reset',
	'restore',
	'default',
	'toggle',
	'flip',
	'hide',
	'show'
]);

const RESET_RE = /\b(?:reset|restore|default)\b/i;
const TOGGLE_RE = /\b(?:toggle|flip|switch)\b/i;
const BOOL_OFF_RE =
	/\b(?:disable|disabled|turn\s+off|switch\s+off|deactivate|hide|stop|prevent|avoid)\b|\bno\b|\boff$/i;
const BOOL_ON_RE = /\b(?:enable|enabled|turn\s+on|switch\s+on|activate|show)\b|\bon$/i;
const DELTA_UP_RE =
	/\b(?:bigger|larger|more|increase|raise|higher|warmer|brighter|faster|wider|louder|up)\b/i;
const DELTA_DOWN_RE =
	/\b(?:smaller|less|decrease|lower|reduce|cooler|dimmer|slower|narrower|quieter|down)\b/i;
const NUMBER_RE = /(-?\d+(?:\.\d+)?)\s*(%|px|k|ms|s|min|m|h)?\b/i;

/** Deterministically parses boolean, numeric, relative, toggle, and reset intent from a natural query. */
export function parseSettingIntent(rawQuery: string): ParsedSettingIntent {
	const cleanQuery = String(rawQuery ?? '').trim();
	if (!cleanQuery) {
		return { rawQuery: String(rawQuery ?? ''), cleanQuery: '', intent: 'inspect' };
	}

	let intent: SettingMutationIntent = 'inspect';
	let boolHint: boolean | undefined;
	let numberHint: number | undefined;
	let unitHint: string | undefined;
	let deltaHint: 1 | -1 | undefined;

	const numMatch = cleanQuery.match(NUMBER_RE);
	if (numMatch) {
		const parsedNum = Number(numMatch[1]);
		if (Number.isFinite(parsedNum)) {
			numberHint = parsedNum;
			if (numMatch[2]) unitHint = numMatch[2].toLowerCase();
			intent = 'set';
		}
	}

	if (RESET_RE.test(cleanQuery)) {
		intent = 'reset';
	} else if (BOOL_OFF_RE.test(cleanQuery)) {
		boolHint = false;
		intent = 'set';
	} else if (BOOL_ON_RE.test(cleanQuery)) {
		boolHint = true;
		intent = 'set';
	} else if (TOGGLE_RE.test(cleanQuery)) {
		intent = 'toggle';
	}

	if (numberHint === undefined && boolHint === undefined && intent !== 'reset') {
		if (DELTA_UP_RE.test(cleanQuery)) {
			deltaHint = 1;
			if (intent === 'inspect') intent = 'set';
		} else if (DELTA_DOWN_RE.test(cleanQuery)) {
			deltaHint = -1;
			if (intent === 'inspect') intent = 'set';
		}
	}

	return {
		rawQuery: String(rawQuery ?? ''),
		cleanQuery,
		intent,
		...(boolHint !== undefined ? { boolHint } : {}),
		...(numberHint !== undefined ? { numberHint } : {}),
		...(deltaHint !== undefined ? { deltaHint } : {}),
		...(unitHint !== undefined ? { unitHint } : {})
	};
}

function tokenizeQuery(text: string): string[] {
	const raw = text
		.toLowerCase()
		.replace(/[^a-z0-9_.-]+/g, ' ')
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	const meaningful = raw.filter((tok) => !STOPWORDS.has(tok) && tok.length >= 2);
	return meaningful.length > 0 ? meaningful : raw.filter((tok) => tok.length >= 2);
}

function buildSettingDocText(entry: SemanticSettingEntry): string {
	const parts = [entry.label, entry.id.replace(/[._-]+/g, ' ')];
	if (entry.description) parts.push(entry.description);
	parts.push(`type ${entry.kind}`);
	if (entry.options?.length) parts.push(`options: ${entry.options.join(', ')}`);
	if (entry.unit) parts.push(`unit ${entry.unit}`);
	return parts.join(' | ');
}

function computeSchemaFingerprint(entries: readonly SemanticSettingEntry[]): string {
	return entries
		.map(
			(e) =>
				`${e.id}\0${e.label}\0${e.description ?? ''}\0${e.kind}\0${(e.options ?? []).join(',')}\0${e.unit ?? ''}`
		)
		.join('\n');
}

function normalizeVector(vec: readonly number[]): Float64Array | null {
	if (!Array.isArray(vec) || vec.length === 0) return null;
	let normSq = 0;
	for (let i = 0; i < vec.length; i++) {
		const v = Number(vec[i]);
		if (!Number.isFinite(v)) return null;
		normSq += v * v;
	}
	if (normSq <= 0) return null;
	const inv = 1 / Math.sqrt(normSq);
	const out = new Float64Array(vec.length);
	for (let i = 0; i < vec.length; i++) {
		out[i] = Number(vec[i]) * inv;
	}
	return out;
}

function dotNormalized(a: Float64Array, b: Float64Array): number {
	const len = Math.min(a.length, b.length);
	let sum = 0;
	for (let i = 0; i < len; i++) {
		sum += a[i]! * b[i]!;
	}
	return sum;
}

function scoreLexical(
	queryLower: string,
	tokens: readonly string[],
	entry: SemanticSettingEntry
): number {
	const idLow = entry.id.toLowerCase();
	const idWords = idLow.replace(/[._-]+/g, ' ');
	const labelLow = entry.label.toLowerCase();
	const descLow = (entry.description ?? '').toLowerCase();
	const optsLow = (entry.options ?? []).join(' ').toLowerCase();

	if (queryLower === idLow || queryLower === labelLow) return 1.0;

	let score = 0;
	if (labelLow.includes(queryLower) || idWords.includes(queryLower)) {
		score += 0.55;
	}

	if (tokens.length > 0) {
		let matched = 0;
		let strongHits = 0;
		for (const tok of tokens) {
			const inIdOrLabel = idWords.includes(tok) || labelLow.includes(tok);
			const inDescOrOpts = descLow.includes(tok) || optsLow.includes(tok);
			if (inIdOrLabel) {
				matched += 1;
				strongHits += 1;
			} else if (inDescOrOpts) {
				matched += 0.7;
			}
		}
		const coverage = Math.min(1, matched / tokens.length);
		score += coverage * 0.65 + (strongHits > 0 ? 0.15 : 0);
	}

	return Math.max(0, Math.min(1, Number(score.toFixed(4))));
}

function buildProposedAction(
	entry: SemanticSettingEntry,
	intent: ParsedSettingIntent
): ProposedSettingAction | null {
	if (intent.intent === 'reset') {
		return {
			op: 'reset',
			id: entry.id,
			moduleId: entry.moduleId,
			key: entry.key,
			...(entry.defaultValue !== undefined ? { value: entry.defaultValue } : {}),
			command: `sauce reset ${entry.id}`,
			reason: 'Matched reset/default cue'
		};
	}

	if (entry.kind === 'toggle') {
		if (intent.boolHint !== undefined) {
			return {
				op: 'set',
				id: entry.id,
				moduleId: entry.moduleId,
				key: entry.key,
				value: intent.boolHint,
				command: `sauce set ${entry.id} ${String(intent.boolHint)}`,
				reason: intent.boolHint ? 'Matched enable cue' : 'Matched disable cue'
			};
		}
		if (intent.intent === 'toggle' && typeof entry.value === 'boolean') {
			const nextVal = !entry.value;
			return {
				op: 'set',
				id: entry.id,
				moduleId: entry.moduleId,
				key: entry.key,
				value: nextVal,
				command: `sauce set ${entry.id} ${String(nextVal)}`,
				reason: 'Matched toggle cue'
			};
		}
		return null;
	}

	if (entry.kind === 'slider' || entry.kind === 'number') {
		const clampVal = (n: number): number => {
			let out = n;
			if (entry.min !== undefined && out < entry.min) out = entry.min;
			if (entry.max !== undefined && out > entry.max) out = entry.max;
			return Number(out.toFixed(4));
		};
		if (intent.numberHint !== undefined) {
			const nextVal = clampVal(intent.numberHint);
			return {
				op: 'set',
				id: entry.id,
				moduleId: entry.moduleId,
				key: entry.key,
				value: nextVal,
				command: `sauce set ${entry.id} ${nextVal}`,
				reason: 'Matched explicit numeric value within range'
			};
		}
		if (intent.deltaHint !== undefined) {
			const cur =
				typeof entry.value === 'number'
					? entry.value
					: typeof entry.defaultValue === 'number'
						? entry.defaultValue
						: undefined;
			if (cur === undefined) return null;
			const step =
				typeof entry.step === 'number' && entry.step > 0
					? entry.step
					: entry.min !== undefined && entry.max !== undefined
						? Math.max(1, Math.round((entry.max - entry.min) / 10))
						: 1;
			const nextVal = clampVal(cur + intent.deltaHint * step);
			return {
				op: 'set',
				id: entry.id,
				moduleId: entry.moduleId,
				key: entry.key,
				value: nextVal,
				command: `sauce set ${entry.id} ${nextVal}`,
				reason: `Adjusted by ${intent.deltaHint > 0 ? '+' : '-'}${step}`
			};
		}
		return null;
	}

	if (entry.kind === 'select' && entry.options?.length) {
		const qLow = intent.cleanQuery.toLowerCase();
		const sortedOpts = [...entry.options].sort((a, b) => b.length - a.length);
		for (const opt of sortedOpts) {
			const optLow = opt.toLowerCase();
			const re = new RegExp(`\\b${optLow.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
			if (re.test(qLow)) {
				return {
					op: 'set',
					id: entry.id,
					moduleId: entry.moduleId,
					key: entry.key,
					value: opt,
					command: `sauce set ${entry.id} ${opt}`,
					reason: `Matched option "${opt}"`
				};
			}
		}
		return null;
	}

	return null;
}

/** Semantic + lexical natural-language settings engine with fingerprint-keyed vector caching. */
export class SemanticSettingsEngine {
	readonly #embed: SemanticEmbedder | null;
	#cachedFingerprint: string | null = null;
	#cachedVectors = new Map<string, Float64Array>();

	constructor(embed?: SemanticEmbedder | null) {
		this.#embed = embed ?? null;
	}

	/** Invalidates cached document vectors (e.g. if external model changes). */
	clearCache(): void {
		this.#cachedFingerprint = null;
		this.#cachedVectors.clear();
	}

	private async ensureDocVectors(
		entries: readonly SemanticSettingEntry[]
	): Promise<Map<string, Float64Array> | null> {
		if (!this.#embed || entries.length === 0) return null;

		const fp = computeSchemaFingerprint(entries);
		if (this.#cachedFingerprint === fp && this.#cachedVectors.size === entries.length) {
			return this.#cachedVectors;
		}

		const nextVectors = new Map<string, Float64Array>();
		const docs = entries.map(buildSettingDocText);

		for (let start = 0; start < docs.length; start += EMBED_BATCH_SIZE) {
			const batchTexts = docs.slice(start, start + EMBED_BATCH_SIZE);
			const batchEntries = entries.slice(start, start + EMBED_BATCH_SIZE);
			const raw = await this.#embed(batchTexts, 'document');
			if (!raw || raw.length !== batchEntries.length) {
				return null;
			}
			for (let i = 0; i < batchEntries.length; i++) {
				const norm = normalizeVector(raw[i]!);
				if (!norm) return null;
				nextVectors.set(batchEntries[i]!.id, norm);
			}
		}

		this.#cachedFingerprint = fp;
		this.#cachedVectors = nextVectors;
		return this.#cachedVectors;
	}

	async ask(
		rawQuery: string,
		entries: readonly SemanticSettingEntry[],
		limit = 5
	): Promise<SemanticAskResult> {
		const intent = parseSettingIntent(rawQuery);
		const q = intent.cleanQuery;
		if (!q || entries.length === 0) {
			return {
				ok: true,
				query: q,
				mode: 'lexical',
				applied: false,
				intent,
				proposed: null,
				matches: []
			};
		}

		let mode: 'semantic' | 'lexical' = 'lexical';
		let queryVec: Float64Array | null = null;
		let docVecs: Map<string, Float64Array> | null = null;

		if (this.#embed) {
			try {
				docVecs = await this.ensureDocVectors(entries);
				if (docVecs) {
					const rawQueryVecs = await this.#embed([q], 'query');
					if (rawQueryVecs && rawQueryVecs[0]) {
						queryVec = normalizeVector(rawQueryVecs[0]);
						if (queryVec) mode = 'semantic';
					}
				}
			} catch {
				// Degrade cleanly to lexical scoring
				queryVec = null;
				docVecs = null;
				mode = 'lexical';
			}
		}

		const queryLower = q.toLowerCase();
		const tokens = tokenizeQuery(q);
		const entryById = new Map<string, SemanticSettingEntry>();
		const scored: SemanticSettingMatch[] = [];

		for (const entry of entries) {
			entryById.set(entry.id, entry);
			const lexicalScore = scoreLexical(queryLower, tokens, entry);
			let semanticScore: number | undefined;
			let score: number;

			if (mode === 'semantic' && queryVec && docVecs) {
				const dv = docVecs.get(entry.id);
				const cosine = dv ? Math.max(0, dotNormalized(queryVec, dv)) : 0;
				semanticScore = Number(cosine.toFixed(4));
				score = Number(Math.min(1, cosine * 0.85 + lexicalScore * 0.25).toFixed(4));
			} else {
				score = lexicalScore;
			}

			scored.push({
				id: entry.id,
				moduleId: entry.moduleId,
				key: entry.key,
				label: entry.label,
				...(entry.description ? { description: entry.description } : {}),
				kind: entry.kind,
				value: entry.value,
				...(entry.defaultValue !== undefined ? { defaultValue: entry.defaultValue } : {}),
				...(entry.min !== undefined ? { min: entry.min } : {}),
				...(entry.max !== undefined ? { max: entry.max } : {}),
				...(entry.step !== undefined ? { step: entry.step } : {}),
				...(entry.unit ? { unit: entry.unit } : {}),
				...(entry.options ? { options: entry.options } : {}),
				score,
				...(semanticScore !== undefined ? { semanticScore } : {}),
				lexicalScore
			});
		}

		scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
		const matches = scored.slice(0, Math.max(1, limit));
		const top = matches[0];
		const threshold = mode === 'semantic' ? SEMANTIC_PROPOSE_THRESHOLD : LEXICAL_PROPOSE_THRESHOLD;

		let proposed: ProposedSettingAction | null = null;
		if (top && top.score >= threshold) {
			const entry = entryById.get(top.id);
			if (entry) {
				proposed = buildProposedAction(entry, intent);
			}
		}

		return {
			ok: true,
			query: q,
			mode,
			applied: false,
			intent,
			proposed,
			matches
		};
	}

	/** Formats a `SemanticAskResult` into a clean human-readable CLI report. */
	formatAskText(result: SemanticAskResult): string {
		if (!result.query) {
			return 'Usage: sauce ask "<natural language query>" [--apply]';
		}
		if (result.matches.length === 0) {
			return `No settings found for "${result.query}".`;
		}

		const lines = [`Query (${result.mode}): "${result.query}"`, '', 'Top matches:'];
		const maxId = Math.min(34, Math.max(12, ...result.matches.map((m) => m.id.length)));
		for (let i = 0; i < result.matches.length; i++) {
			const m = result.matches[i]!;
			const pct = `${Math.round(m.score * 100)}%`.padStart(4);
			const idCol = m.id.length <= maxId ? m.id.padEnd(maxId + 2) : `${m.id}  `;
			const valStr = JSON.stringify(m.value ?? null);
			lines.push(`  ${i + 1}. ${pct}  ${idCol}${valStr}  (${m.label})`);
		}

		lines.push('');
		if (result.applied && result.proposed) {
			lines.push(
				`Applied: ${result.proposed.command}  (was ${JSON.stringify(result.previous ?? null)}, now ${JSON.stringify(result.value ?? null)})`
			);
		} else if (result.proposed) {
			lines.push(`Proposed: ${result.proposed.command}  (${result.proposed.reason})`);
			lines.push('Pass --apply to execute this change.');
		} else {
			lines.push('No automatic mutation proposed; use `sauce set <module.key> <value>` if desired.');
		}
		return lines.join('\n');
	}
}
