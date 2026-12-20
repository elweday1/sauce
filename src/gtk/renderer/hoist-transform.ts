/**
 * Compile-time Svelte 5 -> GTK4 static property & CSS class hoisting transform.
 *
 * Shared pure-JS post-pass invoked identically by both:
 * - `src/gtk/build/esbuild-plugin.ts` (production / bundle builds)
 * - `src/host/runtime-compiler.ts` (GJS live drop-in / HMR compiler)
 *
 * Supports:
 * 1. Real Svelte 5.59 `customRenderer` output (`$.from_tree(...)` + static `$.set_attribute(...)` / `$.set_class(...)`)
 * 2. Direct `createElement('tag')` + static `setAttribute(el, 'key', literal)` sequences
 *
 * Only hoists pure static string/number/boolean literals for whitelisted GObject constructor
 * properties and static CSS classes, leaving dynamic expressions, event handlers, `{@attach}`,
 * `style`, ARIA, tooltip, cursor, and deferred layout/slot properties intact.
 */

export type StaticPropKind =
	| 'bool'
	| 'num'
	| 'int'
	| 'str'
	| 'enum'
	| 'opacity'
	| 'visible'
	| 'label'
	| 'name'
	| 'margin'
	| 'expand'
	| 'revealer_duration';

export interface StaticPropSpec {
	readonly kind: StaticPropKind;
	readonly target?: string;
	readonly invert?: boolean;
	readonly targets?: readonly string[];
	readonly enumValues?: ReadonlySet<string>;
}

export interface HoistStaticGtkPropsOptions {
	/** Callee expression used when rewriting bare `createElement('tag')` calls. */
	readonly staticElementCallee?: string;
}

const ALIGN_ENUMS = new Set([
	'fill',
	'start',
	'end',
	'center',
	'baseline',
	'baseline-fill',
	'baseline-center'
]);
const OVERFLOW_ENUMS = new Set(['visible', 'hidden']);
const ORIENTATION_ENUMS = new Set(['horizontal', 'vertical']);
const ELLIPSIZE_ENUMS = new Set(['none', 'start', 'middle', 'end']);
const WRAP_MODE_ENUMS = new Set(['word', 'char', 'word-char', 'none']);
const JUSTIFY_ENUMS = new Set(['left', 'right', 'center', 'fill']);
const POLICY_ENUMS = new Set(['always', 'automatic', 'never', 'external']);

export const CLASS_ATTR_KEYS: ReadonlySet<string> = new Set([
	'class',
	'className',
	'css-classes',
	'cssClasses',
	'css_classes'
]);

/**
 * Tags that are either non-deferrable windows (`isWindow: true`) or wrap a factory
 * that ignores constructor props (`gsk-canvas`), so ctor props must not be hoisted onto them.
 */
export const NON_CTOR_TAG_SET: ReadonlySet<string> = new Set([
	'window',
	'applicationwindow',
	'application-window',
	'adw-window',
	'adw-applicationwindow',
	'adw-application-window',
	'gsk-canvas',
	'gskcanvas',
	'squircle-box',
	'squirclebox'
]);

const SHADOW_METADATA_KEYS: ReadonlySet<string> = new Set([
	'type',
	'area',
	'place',
	'slot',
	'child-type',
	'col',
	'column',
	'row',
	'colspan',
	'grid-width',
	'rowspan',
	'grid-height',
	'x',
	'y',
	'stack-name',
	'tab-title',
	'tab-label',
	'stack-title',
	'stack-icon'
]);

export const SAFE_UNIVERSAL_CTOR_PROPS: Readonly<Record<string, StaticPropSpec>> = {
	margin: { kind: 'margin', targets: ['margin_top', 'margin_bottom', 'margin_start', 'margin_end'] },
	margin_x: { kind: 'margin', targets: ['margin_start', 'margin_end'] },
	margin_y: { kind: 'margin', targets: ['margin_top', 'margin_bottom'] },
	margin_top: { kind: 'int' },
	margin_bottom: { kind: 'int' },
	margin_start: { kind: 'int' },
	margin_end: { kind: 'int' },
	width_request: { kind: 'int' },
	height_request: { kind: 'int' },
	opacity: { kind: 'opacity' },
	disabled: { kind: 'bool', target: 'sensitive', invert: true },
	sensitive: { kind: 'bool', target: 'sensitive' },
	visible: { kind: 'visible' },
	id: { kind: 'name' },
	name: { kind: 'name' },
	expand: { kind: 'expand' },
	hexpand: { kind: 'bool' },
	vexpand: { kind: 'bool' },
	focusable: { kind: 'bool' },
	can_focus: { kind: 'bool' },
	can_target: { kind: 'bool' },
	halign: { kind: 'enum', enumValues: ALIGN_ENUMS },
	valign: { kind: 'enum', enumValues: ALIGN_ENUMS },
	overflow: { kind: 'enum', enumValues: OVERFLOW_ENUMS }
};

export const SAFE_TAG_CTOR_PROPS: Readonly<Record<string, Readonly<Record<string, StaticPropSpec>>>> = {
	box: {
		orientation: { kind: 'enum', enumValues: ORIENTATION_ENUMS },
		spacing: { kind: 'int' },
		homogeneous: { kind: 'bool' }
	},
	hbox: {
		orientation: { kind: 'enum', enumValues: ORIENTATION_ENUMS },
		spacing: { kind: 'int' },
		homogeneous: { kind: 'bool' }
	},
	vbox: {
		orientation: { kind: 'enum', enumValues: ORIENTATION_ENUMS },
		spacing: { kind: 'int' },
		homogeneous: { kind: 'bool' }
	},
	label: {
		label: { kind: 'label' },
		xalign: { kind: 'num' },
		yalign: { kind: 'num' },
		ellipsize: { kind: 'enum', enumValues: ELLIPSIZE_ENUMS },
		wrap: { kind: 'bool' },
		wrap_mode: { kind: 'enum', enumValues: WRAP_MODE_ENUMS },
		justify: { kind: 'enum', enumValues: JUSTIFY_ENUMS },
		lines: { kind: 'int' },
		width_chars: { kind: 'int' },
		max_width_chars: { kind: 'int' },
		selectable: { kind: 'bool' }
	},
	button: {
		label: { kind: 'label' },
		has_frame: { kind: 'bool' }
	},
	togglebutton: {
		label: { kind: 'label' },
		has_frame: { kind: 'bool' },
		active: { kind: 'bool', target: 'active' },
		checked: { kind: 'bool', target: 'active' }
	},
	checkbutton: {
		label: { kind: 'label' },
		active: { kind: 'bool', target: 'active' },
		checked: { kind: 'bool', target: 'active' }
	},
	menubutton: {
		label: { kind: 'label' },
		has_frame: { kind: 'bool' },
		icon_name: { kind: 'str' }
	},
	image: {
		icon_name: { kind: 'str' },
		pixel_size: { kind: 'int' }
	},
	scrolledwindow: {
		hscrollbar_policy: { kind: 'enum', enumValues: POLICY_ENUMS },
		vscrollbar_policy: { kind: 'enum', enumValues: POLICY_ENUMS },
		propagate_natural_width: { kind: 'bool' },
		propagate_natural_height: { kind: 'bool' },
		min_content_width: { kind: 'int' },
		max_content_width: { kind: 'int' },
		min_content_height: { kind: 'int' },
		max_content_height: { kind: 'int' },
		has_frame: { kind: 'bool' }
	},
	grid: {
		column_spacing: { kind: 'int' },
		row_spacing: { kind: 'int' },
		column_homogeneous: { kind: 'bool' },
		row_homogeneous: { kind: 'bool' }
	},
	revealer: {
		reveal_child: { kind: 'bool' },
		transition_duration: { kind: 'revealer_duration' }
	},
	levelbar: {
		min: { kind: 'num', target: 'min_value' },
		min_value: { kind: 'num' },
		max: { kind: 'num', target: 'max_value' },
		max_value: { kind: 'num' },
		value: { kind: 'num' }
	}
};

const TAG_ALIASES: Readonly<Record<string, string>> = {
	'toggle-button': 'togglebutton',
	'check-button': 'checkbutton',
	'menu-button': 'menubutton',
	'scrolled-window': 'scrolledwindow',
	'level-bar': 'levelbar'
};

export function toSnakeCaseProp(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/-/g, '_')
		.toLowerCase();
}

export function coerceStaticBool(value: string | number | boolean): boolean {
	if (value === '') return true;
	if (value === 'false' || value === '0') return false;
	return Boolean(value);
}

/** Parses and deduplicates static CSS class tokens while preserving first-seen order. */
export function parseStaticClassList(raw: string): string[] {
	const trimmed = raw.trim();
	if (!trimmed) return [];
	const parts = trimmed.split(/\s+/);
	if (parts.length === 1) return parts;
	const seen = new Set<string>();
	const out: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const cls = parts[i];
		if (!cls || seen.has(cls)) continue;
		seen.add(cls);
		out.push(cls);
	}
	return out;
}

export type NormalizedStaticPropResult =
	| { readonly kind: 'class'; readonly classes: string[] }
	| { readonly kind: 'props'; readonly entries: ReadonlyArray<readonly [string, string | number | boolean]> };

/**
 * Validates and normalizes a static attribute key/value against the strict constructor-safe whitelist.
 * Returns `null` for any property that must remain an unhoisted `setAttribute` call.
 */
export function normalizeStaticGtkProp(
	tag: string,
	rawKey: string,
	value: string | number | boolean
): NormalizedStaticPropResult | null {
	if (CLASS_ATTR_KEYS.has(rawKey)) {
		if (typeof value !== 'string') return null;
		return { kind: 'class', classes: parseStaticClassList(value) };
	}

	const lowerTag = tag.toLowerCase();
	if (NON_CTOR_TAG_SET.has(lowerTag)) return null;

	const canonicalTag = TAG_ALIASES[lowerTag] ?? lowerTag;
	const snakeKey = toSnakeCaseProp(rawKey);
	const spec = SAFE_TAG_CTOR_PROPS[canonicalTag]?.[snakeKey] ?? SAFE_UNIVERSAL_CTOR_PROPS[snakeKey];
	if (!spec) return null;

	const targetKey = spec.target ?? snakeKey;

	switch (spec.kind) {
		case 'bool': {
			const b = coerceStaticBool(value);
			return { kind: 'props', entries: [[targetKey, spec.invert ? !b : b]] };
		}
		case 'num': {
			if (typeof value === 'boolean') return null;
			const n = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : Number(value);
			if (!Number.isFinite(n)) return null;
			return { kind: 'props', entries: [[targetKey, Object.is(n, -0) ? 0 : n]] };
		}
		case 'int': {
			if (typeof value === 'boolean') return null;
			const n = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : Number(value);
			if (!Number.isFinite(n)) return null;
			const rounded = Math.round(n);
			return { kind: 'props', entries: [[targetKey, Object.is(rounded, -0) ? 0 : rounded]] };
		}
		case 'str':
			return { kind: 'props', entries: [[targetKey, String(value)]] };
		case 'enum': {
			if (typeof value !== 'string') return null;
			const norm = value.trim().toLowerCase().replace(/_/g, '-');
			if (!spec.enumValues?.has(norm)) return null;
			return { kind: 'props', entries: [[targetKey, value]] };
		}
		case 'opacity': {
			if (typeof value === 'boolean') return null;
			const n = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : Number(value);
			if (!Number.isFinite(n)) return null;
			const clamped = Math.max(0, Math.min(1, n));
			return { kind: 'props', entries: [['opacity', Object.is(clamped, -0) ? 0 : clamped]] };
		}
		case 'visible':
			return { kind: 'props', entries: [['visible', coerceStaticBool(value)]] };
		case 'label':
			return { kind: 'props', entries: [['label', String(value)]] };
		case 'name':
			return { kind: 'props', entries: [['name', String(value)]] };
		case 'margin': {
			if (typeof value === 'boolean') return null;
			const n = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : Number(value);
			if (!Number.isFinite(n)) return null;
			const rounded = Math.round(n) || 0;
			return {
				kind: 'props',
				entries: (spec.targets ?? []).map((t) => [t, rounded] as const)
			};
		}
		case 'expand': {
			const b = coerceStaticBool(value);
			return {
				kind: 'props',
				entries: [
					['hexpand', b],
					['vexpand', b]
				]
			};
		}
		case 'revealer_duration': {
			if (typeof value === 'boolean') return null;
			const n = typeof value === 'string' ? (value.trim() === '' ? NaN : Number(value)) : Number(value);
			if (!Number.isFinite(n)) return null;
			const raw = Math.round(n) || 0;
			return { kind: 'props', entries: [['transition_duration', raw <= 0 ? 1 : raw]] };
		}
	}
}

// ============================================================================
// Lexical Scanner & Safe JS Literal Parser
// ============================================================================

const REGEX_BEFORE_KEYWORDS = new Set([
	'return',
	'throw',
	'case',
	'delete',
	'void',
	'typeof',
	'yield',
	'await',
	'else',
	'do',
	'in',
	'of',
	'instanceof',
	'new'
]);

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isIdentStart(ch: string): boolean {
	const c = ch.charCodeAt(0);
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		c === 95 ||
		c === 36
	);
}

function isIdentPart(ch: string): boolean {
	const c = ch.charCodeAt(0);
	return (
		(c >= 65 && c <= 90) ||
		(c >= 97 && c <= 122) ||
		(c >= 48 && c <= 57) ||
		c === 95 ||
		c === 36
	);
}

function skipWs(code: string, i: number): number {
	while (i < code.length) {
		const ch = code[i];
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i++;
		} else {
			break;
		}
	}
	return i;
}

function skipWsAndComments(code: string, i: number): number {
	while (i < code.length) {
		i = skipWs(code, i);
		if (code[i] === '/' && code[i + 1] === '/') {
			i += 2;
			while (i < code.length && code[i] !== '\n') i++;
			continue;
		}
		if (code[i] === '/' && code[i + 1] === '*') {
			i += 2;
			while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
			i = Math.min(code.length, i + 2);
			continue;
		}
		break;
	}
	return i;
}

function skipStringEnd(code: string, quoteIdx: number): number {
	const q = code[quoteIdx];
	let i = quoteIdx + 1;
	while (i < code.length) {
		const ch = code[i];
		if (ch === '\\') {
			i += 2;
			continue;
		}
		if (ch === q) return i + 1;
		i++;
	}
	return code.length;
}

function skipTemplateEnd(code: string, start: number): number {
	let i = start + 1;
	while (i < code.length) {
		const ch = code[i];
		if (ch === '\\') {
			i += 2;
			continue;
		}
		if (ch === '`') return i + 1;
		if (ch === '$' && code[i + 1] === '{') {
			i += 2;
			let depth = 1;
			let prevAllowsRegex = true;
			while (i < code.length && depth > 0) {
				const inner = skipTrivia(code, i, prevAllowsRegex);
				if (inner) {
					if (inner.kind === 'value') prevAllowsRegex = false;
					i = inner.next;
					continue;
				}
				const c = code[i];
				if (c === '{') {
					depth++;
					prevAllowsRegex = true;
					i++;
				} else if (c === '}') {
					depth--;
					prevAllowsRegex = false;
					i++;
				} else {
					prevAllowsRegex = c !== ')' && c !== ']' && c !== '.';
					i++;
				}
			}
			continue;
		}
		i++;
	}
	return code.length;
}

function skipRegexEnd(code: string, start: number): number {
	let i = start + 1;
	let inClass = false;
	while (i < code.length) {
		const ch = code[i];
		if (ch === '\\') {
			i += 2;
			continue;
		}
		if (ch === '[') {
			inClass = true;
			i++;
			continue;
		}
		if (ch === ']') {
			inClass = false;
			i++;
			continue;
		}
		if (ch === '/' && !inClass) {
			i++;
			while (i < code.length && /[a-z]/i.test(code[i])) i++;
			return i;
		}
		if (ch === '\n' || ch === '\r') return start + 1;
		i++;
	}
	return code.length;
}

function skipTrivia(
	code: string,
	i: number,
	prevAllowsRegex: boolean
): { next: number; kind: 'trivia' | 'value' } | null {
	const ch = code[i];
	if (ch === '/' && code[i + 1] === '/') {
		let j = i + 2;
		while (j < code.length && code[j] !== '\n') j++;
		return { next: j, kind: 'trivia' };
	}
	if (ch === '/' && code[i + 1] === '*') {
		let j = i + 2;
		while (j < code.length && !(code[j] === '*' && code[j + 1] === '/')) j++;
		return { next: Math.min(code.length, j + 2), kind: 'trivia' };
	}
	if (ch === "'" || ch === '"') {
		return { next: skipStringEnd(code, i), kind: 'value' };
	}
	if (ch === '`') {
		return { next: skipTemplateEnd(code, i), kind: 'value' };
	}
	if (ch === '/' && prevAllowsRegex && code[i + 1] !== '/' && code[i + 1] !== '*') {
		return { next: skipRegexEnd(code, i), kind: 'value' };
	}
	return null;
}

function readIdentAt(code: string, i: number): { ident: string; end: number } | null {
	if (i >= code.length || !isIdentStart(code[i])) return null;
	if (i > 0 && isIdentPart(code[i - 1])) return null;
	let j = i + 1;
	while (j < code.length && isIdentPart(code[j])) j++;
	return { ident: code.slice(i, j), end: j };
}

function decodeStringLiteral(rawToken: string): string | null {
	if (rawToken.length < 2) return null;
	const q = rawToken[0];
	if ((q !== "'" && q !== '"') || rawToken[rawToken.length - 1] !== q) return null;
	let out = '';
	let i = 1;
	const end = rawToken.length - 1;
	while (i < end) {
		const ch = rawToken[i];
		if (ch !== '\\') {
			out += ch;
			i++;
			continue;
		}
		i++;
		if (i >= end) return null;
		const esc = rawToken[i++];
		switch (esc) {
			case '\\':
				out += '\\';
				break;
			case "'":
				out += "'";
				break;
			case '"':
				out += '"';
				break;
			case 'n':
				out += '\n';
				break;
			case 'r':
				out += '\r';
				break;
			case 't':
				out += '\t';
				break;
			case 'b':
				out += '\b';
				break;
			case 'f':
				out += '\f';
				break;
			case 'v':
				out += '\v';
				break;
			case '0':
				if (i < end && /[0-7]/.test(rawToken[i])) return null;
				out += '\0';
				break;
			case '\n':
				break;
			case '\r':
				if (rawToken[i] === '\n') i++;
				break;
			case 'x': {
				const hex = rawToken.slice(i, i + 2);
				if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
				out += String.fromCharCode(parseInt(hex, 16));
				i += 2;
				break;
			}
			case 'u': {
				if (rawToken[i] === '{') {
					const close = rawToken.indexOf('}', i + 1);
					if (close === -1) return null;
					const hex = rawToken.slice(i + 1, close);
					if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
					const cp = parseInt(hex, 16);
					if (cp > 0x10ffff) return null;
					out += String.fromCodePoint(cp);
					i = close + 1;
				} else {
					const hex = rawToken.slice(i, i + 4);
					if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
					out += String.fromCharCode(parseInt(hex, 16));
					i += 4;
				}
				break;
			}
			default:
				out += esc;
				break;
		}
	}
	return out;
}

type StaticLiteralVal = string | number | boolean;

function parseStaticPrimitiveLiteral(exprText: string): StaticLiteralVal | null {
	const trimmed = exprText.trim();
	if (!trimmed) return null;
	if (trimmed === 'true') return true;
	if (trimmed === 'false') return false;
	if (trimmed[0] === "'" || trimmed[0] === '"') {
		const end = skipStringEnd(trimmed, 0);
		if (end !== trimmed.length) return null;
		return decodeStringLiteral(trimmed);
	}
	if (/^[+-]?\s*(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.test(trimmed)) {
		const compact = trimmed.replace(/\s+/g, '');
		const neg = compact[0] === '-';
		const body = compact[0] === '-' || compact[0] === '+' ? compact.slice(1) : compact;
		const num = Number(body);
		if (!Number.isFinite(num)) return null;
		const signed = neg ? -num : num;
		return Object.is(signed, -0) ? 0 : signed;
	}
	return null;
}

function collectUsedIdentifiers(code: string): Set<string> {
	const used = new Set<string>();
	let i = 0;
	let prevAllowsRegex = true;
	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i++;
			continue;
		}
		if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < code.length && isIdentPart(code[j])) j++;
			const ident = code.slice(i, j);
			used.add(ident);
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(ident);
			i = j;
			continue;
		}
		if (ch >= '0' && ch <= '9') {
			while (i < code.length && /[0-9A-Za-z_.]/.test(code[i])) i++;
			prevAllowsRegex = false;
			continue;
		}
		prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		i++;
	}
	return used;
}

function findBalancedClose(code: string, openIdx: number, openCh: string, closeCh: string): number {
	let depth = 0;
	let i = openIdx;
	let prevAllowsRegex = true;
	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === openCh) {
			depth++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === closeCh) {
			depth--;
			if (depth === 0) return i;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < code.length && isIdentPart(code[j])) j++;
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(code.slice(i, j));
			i = j;
			continue;
		}
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i++;
			continue;
		}
		prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		i++;
	}
	return -1;
}

function splitTopLevelArgs(argsText: string): string[] {
	const out: string[] = [];
	let i = 0;
	let start = 0;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let prevAllowsRegex = true;

	while (i < argsText.length) {
		const triv = skipTrivia(argsText, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = argsText[i];
		if (ch === '(') {
			paren++;
			prevAllowsRegex = true;
		} else if (ch === ')') {
			paren--;
			prevAllowsRegex = false;
		} else if (ch === '[') {
			bracket++;
			prevAllowsRegex = true;
		} else if (ch === ']') {
			bracket--;
			prevAllowsRegex = false;
		} else if (ch === '{') {
			brace++;
			prevAllowsRegex = true;
		} else if (ch === '}') {
			brace--;
			prevAllowsRegex = false;
		} else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
			out.push(argsText.slice(start, i).trim());
			start = i + 1;
			prevAllowsRegex = true;
		} else if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < argsText.length && isIdentPart(argsText[j])) j++;
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(argsText.slice(i, j));
			i = j;
			continue;
		} else if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
			prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		}
		i++;
	}
	const tail = argsText.slice(start).trim();
	if (tail || out.length > 0) out.push(tail);
	return out;
}

// ============================================================================
// Svelte `$.from_tree` Tree Literal Parser
// ============================================================================

interface TreeTextNode {
	kind: 'text';
	data: string;
}

interface TreeCommentNode {
	kind: 'comment';
	data: string;
}

interface TreeAttrEntry {
	key: string;
	value: StaticLiteralVal | null | undefined;
}

interface TreeElementNode {
	kind: 'element';
	tag: string;
	attrs: TreeAttrEntry[];
	children: TreeNode[];
}

type TreeNode = TreeTextNode | TreeCommentNode | TreeElementNode;

class TreeLiteralParser {
	private pos = 0;
	private readonly src: string;

	constructor(src: string) {
		this.src = src;
	}

	parseRootArray(): TreeNode[] | null {
		this.pos = skipWsAndComments(this.src, 0);
		const arr = this.parseArray(true);
		if (!arr) return null;
		this.pos = skipWsAndComments(this.src, this.pos);
		if (this.pos !== this.src.length) return null;
		return this.convertStructure(arr);
	}

	private convertStructure(items: unknown[]): TreeNode[] | null {
		const out: TreeNode[] = [];
		for (const item of items) {
			if (typeof item === 'string') {
				out.push({ kind: 'text', data: item });
				continue;
			}
			if (item === undefined) {
				out.push({ kind: 'comment', data: '' });
				continue;
			}
			if (!Array.isArray(item) || item.length === 0 || typeof item[0] !== 'string') {
				return null;
			}
			const first = item[0];
			if (first.startsWith('/')) {
				out.push({ kind: 'comment', data: first.slice(3) });
				continue;
			}
			const rawAttrs = item.length > 1 ? item[1] : undefined;
			const attrs: TreeAttrEntry[] = [];
			if (rawAttrs !== undefined && rawAttrs !== null) {
				if (typeof rawAttrs !== 'object' || Array.isArray(rawAttrs)) return null;
				for (const [k, v] of Object.entries(rawAttrs as Record<string, unknown>)) {
					if (
						v !== null &&
						v !== undefined &&
						typeof v !== 'string' &&
						typeof v !== 'number' &&
						typeof v !== 'boolean'
					) {
						return null;
					}
					attrs.push({ key: k, value: v });
				}
			}
			const childrenRaw = item.slice(2);
			const children = this.convertStructure(childrenRaw);
			if (!children) return null;
			out.push({ kind: 'element', tag: first, attrs, children });
		}
		return out;
	}

	private parseValue(): { ok: boolean; value: unknown } {
		this.pos = skipWsAndComments(this.src, this.pos);
		if (this.pos >= this.src.length) return { ok: false, value: undefined };
		const ch = this.src[this.pos];
		if (ch === '[') {
			const arr = this.parseArray(true);
			return arr ? { ok: true, value: arr } : { ok: false, value: undefined };
		}
		if (ch === '{') {
			const obj = this.parseObject();
			return obj ? { ok: true, value: obj } : { ok: false, value: undefined };
		}
		if (ch === "'" || ch === '"') {
			const end = skipStringEnd(this.src, this.pos);
			const str = decodeStringLiteral(this.src.slice(this.pos, end));
			if (str === null) return { ok: false, value: undefined };
			this.pos = end;
			return { ok: true, value: str };
		}
		if (ch === '-' || ch === '+' || ch === '.' || (ch >= '0' && ch <= '9')) {
			const start = this.pos;
			if (ch === '-' || ch === '+') this.pos++;
			while (this.pos < this.src.length && /[0-9A-Za-z_.+-]/.test(this.src[this.pos])) {
				// stop at +- unless after e/E
				const c = this.src[this.pos];
				if ((c === '+' || c === '-') && this.src[this.pos - 1] !== 'e' && this.src[this.pos - 1] !== 'E') {
					break;
				}
				this.pos++;
			}
			const val = parseStaticPrimitiveLiteral(this.src.slice(start, this.pos));
			return typeof val === 'number' ? { ok: true, value: val } : { ok: false, value: undefined };
		}
		const identTok = readIdentAt(this.src, this.pos);
		if (identTok) {
			this.pos = identTok.end;
			if (identTok.ident === 'true') return { ok: true, value: true };
			if (identTok.ident === 'false') return { ok: true, value: false };
			if (identTok.ident === 'null') return { ok: true, value: null };
			if (identTok.ident === 'undefined') return { ok: true, value: undefined };
			return { ok: false, value: undefined };
		}
		return { ok: false, value: undefined };
	}

	private parseArray(allowElisions: boolean): unknown[] | null {
		if (this.src[this.pos] !== '[') return null;
		this.pos++;
		const arr: unknown[] = [];
		while (true) {
			this.pos = skipWsAndComments(this.src, this.pos);
			if (this.pos >= this.src.length) return null;
			if (this.src[this.pos] === ']') {
				this.pos++;
				return arr;
			}
			if (this.src[this.pos] === ',') {
				if (!allowElisions) return null;
				arr.push(undefined);
				this.pos++;
				continue;
			}
			const item = this.parseValue();
			if (!item.ok) return null;
			arr.push(item.value);
			this.pos = skipWsAndComments(this.src, this.pos);
			if (this.src[this.pos] === ',') {
				this.pos++;
				continue;
			}
			if (this.src[this.pos] === ']') {
				this.pos++;
				return arr;
			}
			return null;
		}
	}

	private parseObject(): Record<string, unknown> | null {
		if (this.src[this.pos] !== '{') return null;
		this.pos++;
		const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
		while (true) {
			this.pos = skipWsAndComments(this.src, this.pos);
			if (this.pos >= this.src.length) return null;
			if (this.src[this.pos] === '}') {
				this.pos++;
				return obj;
			}
			let key: string;
			const ch = this.src[this.pos];
			if (ch === "'" || ch === '"') {
				const end = skipStringEnd(this.src, this.pos);
				const decoded = decodeStringLiteral(this.src.slice(this.pos, end));
				if (decoded === null) return null;
				key = decoded;
				this.pos = end;
			} else {
				const id = readIdentAt(this.src, this.pos);
				if (!id) return null;
				key = id.ident;
				this.pos = id.end;
			}
			this.pos = skipWsAndComments(this.src, this.pos);
			if (this.src[this.pos] !== ':') return null;
			this.pos++;
			const val = this.parseValue();
			if (!val.ok) return null;
			if (key !== '__proto__') obj[key] = val.value;
			this.pos = skipWsAndComments(this.src, this.pos);
			if (this.src[this.pos] === ',') {
				this.pos++;
				continue;
			}
			if (this.src[this.pos] === '}') {
				this.pos++;
				return obj;
			}
			return null;
		}
	}
}

// ============================================================================
// Constant Pool & Text Edit Utilities
// ============================================================================

interface TextEdit {
	readonly start: number;
	readonly end: number;
	readonly replacement: string;
}

class HoistPool {
	private readonly usedIdents: Set<string>;
	private readonly propMap = new Map<string, string>();
	private readonly classMap = new Map<string, string>();
	readonly declarations: string[] = [];
	private propSeq = 0;
	private classSeq = 0;
	private tempSeq = 0;

	constructor(usedIdents: Set<string>) {
		this.usedIdents = usedIdents;
	}

	allocIdent(prefix: string): string {
		let idx = 0;
		while (true) {
			const cand = `${prefix}${idx === 0 && prefix !== '_p' && prefix !== '_c' ? '' : idx}`;
			if (!this.usedIdents.has(cand)) {
				this.usedIdents.add(cand);
				return cand;
			}
			idx++;
		}
	}

	internProps(props: Record<string, StaticLiteralVal>): string | null {
		const keys = Object.keys(props).sort();
		if (keys.length === 0) return null;
		const canonical = keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(props[k])}`).join(',');
		const hit = this.propMap.get(canonical);
		if (hit) return hit;

		while (this.usedIdents.has(`_p${this.propSeq}`)) this.propSeq++;
		const name = `_p${this.propSeq++}`;
		this.usedIdents.add(name);
		this.propMap.set(canonical, name);

		const fields = keys
			.map((k) => `${VALID_IDENT_RE.test(k) ? k : JSON.stringify(k)}: ${JSON.stringify(props[k])}`)
			.join(', ');
		this.declarations.push(`const ${name} = Object.freeze({ ${fields} });`);
		return name;
	}

	internClasses(classes: readonly string[]): string | null {
		if (classes.length === 0) return null;
		const canonical = JSON.stringify(classes);
		const hit = this.classMap.get(canonical);
		if (hit) return hit;

		while (this.usedIdents.has(`_c${this.classSeq}`)) this.classSeq++;
		const name = `_c${this.classSeq++}`;
		this.usedIdents.add(name);
		this.classMap.set(canonical, name);

		this.declarations.push(`const ${name} = Object.freeze(${canonical});`);
		return name;
	}

	allocLocal(prefix: string): string {
		while (this.usedIdents.has(`${prefix}${this.tempSeq}`)) this.tempSeq++;
		const name = `${prefix}${this.tempSeq++}`;
		this.usedIdents.add(name);
		return name;
	}
}

function applyTextEdits(code: string, edits: readonly TextEdit[]): string {
	if (edits.length === 0) return code;
	const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
	let out = '';
	let cursor = 0;
	for (const edit of sorted) {
		if (edit.start < cursor) continue;
		out += code.slice(cursor, edit.start) + edit.replacement;
		cursor = edit.end;
	}
	out += code.slice(cursor);
	return out;
}

function findTopLevelStatementEnd(code: string, start: number): number {
	let i = start;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let prevAllowsRegex = true;

	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === '(') {
			paren++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ')') {
			paren--;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (ch === '[') {
			bracket++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ']') {
			bracket--;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (ch === '{') {
			brace++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === '}') {
			brace--;
			prevAllowsRegex = false;
			i++;
			if (brace === 0 && paren === 0 && bracket === 0) {
				const next = skipWs(code, i);
				if (code[next] === ';') return next + 1;
				return i;
			}
			continue;
		}
		if (ch === ';' && paren === 0 && bracket === 0 && brace === 0) {
			return i + 1;
		}
		if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < code.length && isIdentPart(code[j])) j++;
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(code.slice(i, j));
			i = j;
			continue;
		}
		if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
			prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		}
		i++;
	}
	return code.length;
}

function findImportStatementEnd(code: string, importStart: number): number {
	let i = importStart + 'import'.length;
	let brace = 0;
	let prevAllowsRegex = true;
	let sawString = false;

	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') {
				prevAllowsRegex = false;
				if (code[i] === "'" || code[i] === '"') {
					sawString = true;
				}
			}
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === '{') {
			brace++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === '}') {
			brace = Math.max(0, brace - 1);
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (ch === ';' && brace === 0) {
			return i + 1;
		}
		if (sawString && brace === 0 && (ch === '\n' || ch === '\r')) {
			return i;
		}
		if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < code.length && isIdentPart(code[j])) j++;
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(code.slice(i, j));
			i = j;
			continue;
		}
		if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
			prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		}
		i++;
	}
	return code.length;
}

function findImportInsertionOffset(code: string): {
	offset: number;
	rendererImportIdent: string | null;
	clientNsIdent: string | null;
} {
	let i = 0;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let prevAllowsRegex = true;
	let lastImportEnd = -1;
	let rendererImportIdent: string | null = null;
	let clientNsIdent: string | null = null;

	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === '(') {
			paren++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ')') {
			paren--;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (ch === '[') {
			bracket++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ']') {
			bracket--;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (ch === '{') {
			brace++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === '}') {
			brace--;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (paren === 0 && bracket === 0 && brace === 0) {
			const tok = readIdentAt(code, i);
			if (tok && tok.ident === 'import') {
				const next = skipWsAndComments(code, tok.end);
				if (code[next] !== '(' && code[next] !== '.') {
					const end = findImportStatementEnd(code, i);
					const stmt = code.slice(i, end);
					const defMatch = stmt.match(
						/^import\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"](?:#gtk\/renderer|svelte-gjs\/renderer)['"]/
					);
					if (defMatch) rendererImportIdent = defMatch[1];
					const nsMatch = stmt.match(
						/^import\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]svelte\/internal\/client['"]/
					);
					if (nsMatch) clientNsIdent = nsMatch[1];
					lastImportEnd = end;
					i = end;
					prevAllowsRegex = true;
					continue;
				}
			}
		}
		if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < code.length && isIdentPart(code[j])) j++;
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(code.slice(i, j));
			i = j;
			continue;
		}
		if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
			prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		}
		i++;
	}

	if (lastImportEnd === -1) {
		return { offset: 0, rendererImportIdent, clientNsIdent };
	}
	let offset = lastImportEnd;
	if (code[offset] === '\r') offset++;
	if (code[offset] === '\n') offset++;
	return { offset, rendererImportIdent, clientNsIdent };
}

// ============================================================================
// Block Statement Walker (shared by Shape A folding & Shape B hoisting)
// ============================================================================

function findTopLevelBraces(text: string): Array<{ open: number; close: number }> {
	const out: Array<{ open: number; close: number }> = [];
	let i = 0;
	let prevAllowsRegex = true;

	while (i < text.length) {
		const triv = skipTrivia(text, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = text[i];
		if (ch === '{') {
			const close = findBalancedClose(text, i, '{', '}');
			if (close === -1) break;
			out.push({ open: i, close });
			i = close + 1;
			prevAllowsRegex = false;
			continue;
		}
		if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < text.length && isIdentPart(text[j])) j++;
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(text.slice(i, j));
			i = j;
			continue;
		}
		if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
			prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		}
		i++;
	}
	return out;
}

function findControlOrSimpleStatementEnd(code: string, start: number): number {
	const kw = readIdentAt(code, start);
	if (!kw) return findTopLevelStatementEnd(code, start);
	if (kw.ident === 'return' || kw.ident === 'throw') {
		return findTopLevelStatementEnd(code, start);
	}

	let pos = skipWsAndComments(code, kw.end);
	if (
		(kw.ident === 'if' ||
			kw.ident === 'for' ||
			kw.ident === 'while' ||
			kw.ident === 'switch' ||
			kw.ident === 'catch') &&
		code[pos] === '('
	) {
		const closeParen = findBalancedClose(code, pos, '(', ')');
		if (closeParen === -1) return code.length;
		pos = skipWsAndComments(code, closeParen + 1);
	} else if (kw.ident === 'else') {
		const nextKw = readIdentAt(code, pos);
		if (nextKw && nextKw.ident === 'if') {
			return findControlOrSimpleStatementEnd(code, pos);
		}
	}

	if (code[pos] === '{') {
		const closeBrace = findBalancedClose(code, pos, '{', '}');
		if (closeBrace === -1) return code.length;
		let end = closeBrace + 1;
		if (kw.ident === 'do') {
			const afterDo = skipWsAndComments(code, end);
			const whileKw = readIdentAt(code, afterDo);
			if (whileKw?.ident === 'while') {
				const condOpen = skipWsAndComments(code, whileKw.end);
				if (code[condOpen] === '(') {
					const condClose = findBalancedClose(code, condOpen, '(', ')');
					if (condClose !== -1) {
						const semi = skipWs(code, condClose + 1);
						end = code[semi] === ';' ? semi + 1 : condClose + 1;
					}
				}
			}
		}
		return end;
	}

	return findTopLevelStatementEnd(code, pos);
}

interface SimpleStatement {
	readonly start: number;
	readonly end: number;
	readonly removeStart: number;
	readonly removeEnd: number;
	readonly text: string;
	readonly isBlock: boolean;
	readonly isControlFlow: boolean;
}

function scanBlockStatements(code: string, fromIdx: number, stopAtBrace: boolean): SimpleStatement[] {
	const stmts: SimpleStatement[] = [];
	let i = fromIdx;

	while (i < code.length) {
		const wsStart = i;
		i = skipWsAndComments(code, i);
		if (i >= code.length) break;
		if (stopAtBrace && code[i] === '}') break;

		// Skip empty semicolons
		if (code[i] === ';') {
			i++;
			continue;
		}

		// Calculate clean line-removal start (strip leading horizontal indentation if whole line is removed)
		let lineStart = i;
		while (lineStart > wsStart && (code[lineStart - 1] === ' ' || code[lineStart - 1] === '\t')) {
			lineStart--;
		}
		const removeStart = lineStart === wsStart || code[lineStart - 1] === '\n' ? lineStart : i;

		if (code[i] === '{') {
			const close = findBalancedClose(code, i, '{', '}');
			if (close === -1) break;
			const end = close + 1;
			stmts.push({
				start: i,
				end,
				removeStart,
				removeEnd: end,
				text: code.slice(i, end),
				isBlock: true,
				isControlFlow: false
			});
			i = end;
			continue;
		}

		const tok = readIdentAt(code, i);
		if (
			tok &&
			(tok.ident === 'if' ||
				tok.ident === 'else' ||
				tok.ident === 'for' ||
				tok.ident === 'while' ||
				tok.ident === 'do' ||
				tok.ident === 'switch' ||
				tok.ident === 'try' ||
				tok.ident === 'catch' ||
				tok.ident === 'finally' ||
				tok.ident === 'return' ||
				tok.ident === 'throw')
		) {
			const end = findControlOrSimpleStatementEnd(code, i);
			stmts.push({
				start: i,
				end,
				removeStart,
				removeEnd: end,
				text: code.slice(i, end),
				isBlock: false,
				isControlFlow: true
			});
			i = end;
			continue;
		}

		const end = findTopLevelStatementEnd(code, i);
		let removeEnd = end;
		while (removeEnd < code.length && (code[removeEnd] === ' ' || code[removeEnd] === '\t')) {
			removeEnd++;
		}
		if (code[removeEnd] === '\r') removeEnd++;
		if (code[removeEnd] === '\n') removeEnd++;

		stmts.push({
			start: i,
			end,
			removeStart,
			removeEnd,
			text: code.slice(i, end),
			isBlock: false,
			isControlFlow: false
		});
		i = end;
	}

	return stmts;
}

// ============================================================================
// Shape A: Svelte 5 `$.from_tree(...)` + `$.set_attribute(...)` / `$.set_class(...)`
// ============================================================================

interface FromTreeDecl {
	readonly rootVar: string;
	readonly replaceStart: number;
	readonly replaceEnd: number;
	readonly nodes: TreeNode[];
	readonly isFragment: boolean;
}

function treeHasElement(nodes: readonly TreeNode[]): boolean {
	for (const n of nodes) {
		if (n.kind === 'element') return true;
	}
	return false;
}

function findFromTreeDecls(code: string, clientNs: string): FromTreeDecl[] {
	const decls: FromTreeDecl[] = [];
	let i = 0;
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let prevAllowsRegex = true;

	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === '(') {
			paren++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ')') {
			paren--;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (ch === '[') {
			bracket++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ']') {
			bracket--;
			prevAllowsRegex = false;
			i++;
			continue;
		}
		if (ch === '{') {
			brace++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === '}') {
			brace--;
			prevAllowsRegex = false;
			i++;
			continue;
		}

		if (paren === 0 && bracket === 0 && brace === 0) {
			const kw = readIdentAt(code, i);
			if (kw && (kw.ident === 'var' || kw.ident === 'let' || kw.ident === 'const')) {
				const p1 = skipWsAndComments(code, kw.end);
				const varTok = readIdentAt(code, p1);
				if (varTok) {
					const p2 = skipWsAndComments(code, varTok.end);
					if (code[p2] === '=') {
						let exprPos = skipWsAndComments(code, p2 + 1);
						let resumePos = -1;
						// Handle optional dev `$.add_locations($.from_tree(...), ...)` wrapper
						if (code.startsWith(`${clientNs}.add_locations`, exprPos)) {
							const afterAddLoc = skipWsAndComments(code, exprPos + `${clientNs}.add_locations`.length);
							if (code[afterAddLoc] === '(') {
								const addLocClose = findBalancedClose(code, afterAddLoc, '(', ')');
								if (addLocClose !== -1) resumePos = addLocClose + 1;
								exprPos = skipWsAndComments(code, afterAddLoc + 1);
							}
						}
						const fromTreePrefix = `${clientNs}.from_tree`;
						if (code.startsWith(fromTreePrefix, exprPos)) {
							const openParen = skipWsAndComments(code, exprPos + fromTreePrefix.length);
							if (code[openParen] === '(') {
								const closeParen = findBalancedClose(code, openParen, '(', ')');
								if (closeParen !== -1) {
									const args = splitTopLevelArgs(code.slice(openParen + 1, closeParen));
									if (args.length >= 1 && args.length <= 2) {
										const parsedTree = new TreeLiteralParser(args[0]).parseRootArray();
										let flags = 0;
										let flagsValid = true;
										if (args.length === 2) {
											const fVal = parseStaticPrimitiveLiteral(args[1]);
											if (typeof fVal === 'number') flags = fVal;
											else flagsValid = false;
										}
										if (parsedTree && flagsValid && treeHasElement(parsedTree)) {
											decls.push({
												rootVar: varTok.ident,
												replaceStart: exprPos,
												replaceEnd: closeParen + 1,
												nodes: parsedTree,
												isFragment: (flags & 1) !== 0
											});
											i = resumePos !== -1 ? resumePos : closeParen + 1;
											prevAllowsRegex = false;
											continue;
										}
									}
								}
							}
						}
					}
				}
			}
		}

		if (isIdentStart(ch)) {
			let j = i + 1;
			while (j < code.length && isIdentPart(code[j])) j++;
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(code.slice(i, j));
			i = j;
			continue;
		}
		if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
			prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		}
		i++;
	}

	return decls;
}

function findRootVarCallSites(code: string, rootVar: string): Array<{ varName: string; stmtEnd: number }> | null {
	const matches: Array<{ varName: string; stmtEnd: number }> = [];
	let i = 0;
	let prevAllowsRegex = true;
	let callCount = 0;

	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (isIdentStart(ch)) {
			const tok = readIdentAt(code, i);
			if (tok) {
				if (tok.ident === rootVar) {
					const after = skipWsAndComments(code, tok.end);
					if (code[after] === '(') {
						const close = skipWsAndComments(code, after + 1);
						if (code[close] !== ')') return null;
						callCount++;
						// Check if part of `var <name> = <rootVar>();`
						const beforeStmt = code.slice(Math.max(0, i - 120), i);
						const declM = beforeStmt.match(/(?:var|let|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*$/);
						if (!declM) return null;
						const end = findTopLevelStatementEnd(code, i);
						matches.push({ varName: declM[1], stmtEnd: end });
					}
				}
				prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(tok.ident);
				i = tok.end;
				continue;
			}
		}
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i++;
			continue;
		}
		prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		i++;
	}

	return callCount === 1 && matches.length === 1 ? matches : null;
}

function mergeTreeAttr(el: TreeElementNode, key: string, value: StaticLiteralVal): void {
	const existingIdx = el.attrs.findIndex((a) => a.key === key);
	if (existingIdx !== -1) {
		el.attrs[existingIdx] = { key, value };
	} else {
		el.attrs.push({ key, value });
	}
}

function foldSetAttributesForFromTree(
	code: string,
	decl: FromTreeDecl,
	clientNs: string,
	edits: TextEdit[]
): void {
	const sites = findRootVarCallSites(code, decl.rootVar);
	if (!sites) return;
	const site = sites[0];

	const nodeVars = new Map<string, TreeNode>();
	const nodeParentPos = new Map<string, { children: TreeNode[]; index: number }>();
	const frozenNodes = new Set<TreeNode>();
	const fragVar = decl.isFragment ? site.varName : null;

	if (!decl.isFragment) {
		const rootEl = decl.nodes[0];
		if (rootEl) {
			nodeVars.set(site.varName, rootEl);
			nodeParentPos.set(site.varName, { children: decl.nodes, index: 0 });
		}
	}

	const stmts = scanBlockStatements(code, site.stmtEnd, true);
	const childRe = new RegExp(
		`^(?:var|let|const)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*${escapeRegex(clientNs)}\\.(child|only_child|first_child)\\(([^)]+)\\)\\s*;?$`
	);
	const siblingRe = new RegExp(
		`^(?:var|let|const)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=\\s*${escapeRegex(clientNs)}\\.sibling\\(([^)]+)\\)\\s*;?$`
	);
	const setAttrRe = new RegExp(
		`^${escapeRegex(clientNs)}\\.set_attribute\\(([\\s\\S]+)\\)\\s*;?$`
	);
	const setClassRe = new RegExp(
		`^${escapeRegex(clientNs)}\\.set_class\\(([\\s\\S]+)\\)\\s*;?$`
	);
	const resetOrNextRe = new RegExp(
		`^${escapeRegex(clientNs)}\\.(?:next|reset)\\([^)]*\\)\\s*;?$`
	);

	for (const stmt of stmts) {
		if (stmt.isControlFlow) break;
		if (stmt.isBlock) {
			const idents = collectUsedIdentifiers(stmt.text);
			for (const [varName, node] of nodeVars) {
				if (idents.has(varName)) frozenNodes.add(node);
			}
			continue;
		}

		const text = stmt.text.trim();
		if (resetOrNextRe.test(text)) {
			continue;
		}

		let m = text.match(childRe);
		if (m) {
			const targetVar = m[1];
			const fnName = m[2];
			const args = splitTopLevelArgs(m[3]);
			const parentVar = args[0];
			if (fnName === 'first_child') {
				if (fragVar && parentVar === fragVar && decl.nodes.length > 0) {
					let idx = 0;
					if (decl.nodes[0]?.kind === 'comment' && decl.nodes[0].data === '') idx = 1;
					if (idx < decl.nodes.length) {
						nodeVars.set(targetVar, decl.nodes[idx]);
						nodeParentPos.set(targetVar, { children: decl.nodes, index: idx });
					}
				}
			} else {
				const parentNode = nodeVars.get(parentVar);
				if (parentNode && parentNode.kind === 'element' && parentNode.children.length > 0) {
					nodeVars.set(targetVar, parentNode.children[0]);
					nodeParentPos.set(targetVar, { children: parentNode.children, index: 0 });
				}
			}
			continue;
		}

		m = text.match(siblingRe);
		if (m) {
			const targetVar = m[1];
			const args = splitTopLevelArgs(m[2]);
			const prevVar = args[0];
			const pos = nodeParentPos.get(prevVar);
			let count = 1;
			let countOk = true;
			if (args.length >= 2 && args[1]) {
				const c = parseStaticPrimitiveLiteral(args[1]);
				if (typeof c === 'number' && Number.isInteger(c) && c >= 0) count = c;
				else countOk = false;
			}
			if (pos && countOk && pos.index + count < pos.children.length) {
				const nextIdx = pos.index + count;
				nodeVars.set(targetVar, pos.children[nextIdx]);
				nodeParentPos.set(targetVar, { children: pos.children, index: nextIdx });
			}
			continue;
		}

		m = text.match(setAttrRe);
		if (m) {
			const args = splitTopLevelArgs(m[1]);
			if (args.length >= 3 && args.length <= 4) {
				const elVar = args[0];
				const elNode = nodeVars.get(elVar);
				const key = parseStaticPrimitiveLiteral(args[1]);
				const val = parseStaticPrimitiveLiteral(args[2]);
				if (elNode && elNode.kind === 'element' && !frozenNodes.has(elNode) && typeof key === 'string' && val !== null) {
					const norm = normalizeStaticGtkProp(elNode.tag, key, val);
					if (norm) {
						mergeTreeAttr(elNode, key, val);
						edits.push({ start: stmt.removeStart, end: stmt.removeEnd, replacement: '' });
						continue;
					}
				}
				// Unhoistable set_attribute: shadow metadata leaves el unfrozen; anything else freezes el
				if (elNode && !(typeof key === 'string' && SHADOW_METADATA_KEYS.has(key))) {
					frozenNodes.add(elNode);
				}
			}
			continue;
		}

		m = text.match(setClassRe);
		if (m) {
			const args = splitTopLevelArgs(m[1]);
			if (args.length === 3 && args[1] === '0') {
				const elVar = args[0];
				const elNode = nodeVars.get(elVar);
				const val = parseStaticPrimitiveLiteral(args[2]);
				if (elNode && elNode.kind === 'element' && !frozenNodes.has(elNode) && typeof val === 'string') {
					mergeTreeAttr(elNode, 'class', val);
					edits.push({ start: stmt.removeStart, end: stmt.removeEnd, replacement: '' });
					continue;
				}
				if (elNode) frozenNodes.add(elNode);
			} else {
				const elNode = nodeVars.get(args[0]);
				if (elNode) frozenNodes.add(elNode);
			}
			continue;
		}

		// Any other statement referencing a mapped node variable freezes that node against later folding
		const idents = collectUsedIdentifiers(text);
		for (const [varName, node] of nodeVars) {
			if (idents.has(varName)) frozenNodes.add(node);
		}
	}
}

function buildStaticElementCreationCode(
	el: TreeElementNode,
	pool: HoistPool,
	ceVar: string,
	rendererVar: string
): { varName: string; lines: string[] } {
	const varName = pool.allocLocal('_e');
	const propsBag: Record<string, StaticLiteralVal> = Object.create(null);
	let classes: string[] = [];
	const unhoisted: Array<{ key: string; value: StaticLiteralVal | null | undefined }> = [];

	for (const attr of el.attrs) {
		if (attr.value === null || attr.value === undefined) {
			unhoisted.push(attr);
			continue;
		}
		const norm = normalizeStaticGtkProp(el.tag, attr.key, attr.value);
		if (!norm) {
			unhoisted.push(attr);
			continue;
		}
		if (norm.kind === 'class') {
			classes = norm.classes;
		} else {
			for (const [k, v] of norm.entries) {
				propsBag[k] = v;
			}
		}
	}

	const propsIdent = pool.internProps(propsBag);
	const classIdent = pool.internClasses(classes);
	const lines: string[] = [];

	if (propsIdent || classIdent) {
		lines.push(
			`var ${varName} = ${ceVar}(${JSON.stringify(el.tag)}, ${propsIdent ?? 'null'}, ${classIdent ?? 'null'});`
		);
	} else {
		lines.push(`var ${varName} = ${rendererVar}.createElement(${JSON.stringify(el.tag)});`);
	}

	for (const u of unhoisted) {
		lines.push(
			`${rendererVar}.setAttribute(${varName}, ${JSON.stringify(u.key)}, ${u.value === undefined ? 'undefined' : JSON.stringify(u.value)});`
		);
	}

	for (const child of el.children) {
		if (child.kind === 'text') {
			lines.push(`${rendererVar}.insert(${varName}, ${rendererVar}.createText(${JSON.stringify(child.data)}), null);`);
		} else if (child.kind === 'comment') {
			lines.push(`${rendererVar}.insert(${varName}, ${rendererVar}.createComment(${JSON.stringify(child.data)}), null);`);
		} else {
			const built = buildStaticElementCreationCode(child, pool, ceVar, rendererVar);
			lines.push(...built.lines);
			lines.push(`${rendererVar}.insert(${varName}, ${built.varName}, null);`);
		}
	}

	return { varName, lines };
}

function buildFromTreeFactoryCode(
	decl: FromTreeDecl,
	pool: HoistPool,
	ceVar: string,
	rendererVar: string,
	clientNs: string
): string {
	const bodyLines: string[] = [];
	if (!decl.isFragment && decl.nodes.length === 1 && decl.nodes[0].kind === 'element') {
		const built = buildStaticElementCreationCode(decl.nodes[0], pool, ceVar, rendererVar);
		bodyLines.push(...built.lines);
		bodyLines.push(
			`if (${rendererVar}.assignStaticNodes) { ${rendererVar}.assignStaticNodes(${built.varName}, ${built.varName}); } else if (${clientNs}.active_effect != null && ${clientNs}.active_effect.nodes === null) { ${clientNs}.active_effect.nodes = { start: ${built.varName}, end: ${built.varName}, a: null, t: null }; }`
		);
		bodyLines.push(`return ${built.varName};`);
	} else {
		const fragVar = pool.allocLocal('_f');
		bodyLines.push(`var ${fragVar} = ${rendererVar}.createFragment();`);
		for (const item of decl.nodes) {
			if (item.kind === 'text') {
				bodyLines.push(
					`${rendererVar}.insert(${fragVar}, ${rendererVar}.createText(${JSON.stringify(item.data)}), null);`
				);
			} else if (item.kind === 'comment') {
				bodyLines.push(
					`${rendererVar}.insert(${fragVar}, ${rendererVar}.createComment(${JSON.stringify(item.data)}), null);`
				);
			} else {
				const built = buildStaticElementCreationCode(item, pool, ceVar, rendererVar);
				bodyLines.push(...built.lines);
				bodyLines.push(`${rendererVar}.insert(${fragVar}, ${built.varName}, null);`);
			}
		}
		bodyLines.push(
			`if (${rendererVar}.assignStaticNodes) { ${rendererVar}.assignStaticNodes(${fragVar}.firstChild, ${fragVar}.lastChild); } else if (${clientNs}.active_effect != null && ${clientNs}.active_effect.nodes === null) { ${clientNs}.active_effect.nodes = { start: ${fragVar}.firstChild, end: ${fragVar}.lastChild, a: null, t: null }; }`
		);
		bodyLines.push(`return ${fragVar};`);
	}
	return `() => {\n\t${bodyLines.join('\n\t')}\n}`;
}

function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ============================================================================
// Shape B: Direct `createElement('tag')` + `setAttribute(el, 'key', literal)`
// ============================================================================

interface TrackedCreateEl {
	readonly varName: string;
	readonly tag: string;
	readonly recv: string;
	readonly callStart: number;
	readonly callEnd: number;
	readonly propsBag: Record<string, StaticLiteralVal>;
	classes: string[];
	readonly removalEdits: TextEdit[];
	active: boolean;
}

function processCreateElementBlock(
	code: string,
	blockStart: number,
	stopAtBrace: boolean,
	pool: HoistPool,
	edits: TextEdit[],
	options?: HoistStaticGtkPropsOptions
): { bareRewritten: boolean } {
	const stmts = scanBlockStatements(code, blockStart, stopAtBrace);
	const tracked = new Map<string, TrackedCreateEl>();
	let bareRewritten = false;

	const createRe =
		/^(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*)?createElement\s*\(([^)]+)\)\s*;?$/;
	const setAttrRe =
		/^(?:([A-Za-z_$][A-Za-z0-9_$]*)\s*\.\s*)?setAttribute\s*\(([\s\S]+)\)\s*;?$/;

	const flushTracked = (entry: TrackedCreateEl) => {
		const hasProps = Object.keys(entry.propsBag).length > 0;
		const hasClasses = entry.classes.length > 0;
		if (!hasProps && !hasClasses) return;

		const propsIdent = pool.internProps(entry.propsBag);
		const classIdent = pool.internClasses(entry.classes);
		const callee =
			options?.staticElementCallee ??
			(entry.recv ? `${entry.recv}.createStaticElement` : 'createStaticElement');
		if (!entry.recv && !options?.staticElementCallee) bareRewritten = true;

		edits.push({
			start: entry.callStart,
			end: entry.callEnd,
			replacement: `${callee}(${JSON.stringify(entry.tag)}, ${propsIdent ?? 'null'}, ${classIdent ?? 'null'})`
		});
		edits.push(...entry.removalEdits);
	};

	for (const stmt of stmts) {
		if (stmt.isControlFlow) {
			for (const entry of tracked.values()) {
				entry.active = false;
			}
			for (const b of findTopLevelBraces(stmt.text)) {
				const inner = processCreateElementBlock(
					code,
					stmt.start + b.open + 1,
					true,
					pool,
					edits,
					options
				);
				if (inner.bareRewritten) bareRewritten = true;
			}
			continue;
		}
		if (stmt.isBlock) {
			// Recursively inspect inner block, and freeze any tracked outer variables referenced inside it
			const inner = processCreateElementBlock(code, stmt.start + 1, true, pool, edits, options);
			if (inner.bareRewritten) bareRewritten = true;
			const idents = collectUsedIdentifiers(stmt.text);
			for (const entry of tracked.values()) {
				if (entry.active && idents.has(entry.varName)) {
					entry.active = false;
				}
			}
			continue;
		}

		// Recurse into any function expressions / arrows / blocks inside the statement (trivia-safe)
		for (const b of findTopLevelBraces(stmt.text)) {
			const inner = processCreateElementBlock(
				code,
				stmt.start + b.open + 1,
				true,
				pool,
				edits,
				options
			);
			if (inner.bareRewritten) bareRewritten = true;
		}

		const trimmed = stmt.text.trim();
		let m = trimmed.match(createRe);
		if (m) {
			const varName = m[2];
			const recv = m[3] ?? '';
			const tagVal = parseStaticPrimitiveLiteral(m[4]);
			if (typeof tagVal === 'string') {
				const prev = tracked.get(varName);
				if (prev) {
					flushTracked(prev);
					tracked.delete(varName);
				}
				const eqIdx = code.indexOf('=', stmt.start);
				const callStart = skipWsAndComments(code, eqIdx + 1);
				let callEnd = stmt.end;
				if (code[callEnd - 1] === ';') callEnd--;
				while (callEnd > callStart && (code[callEnd - 1] === ' ' || code[callEnd - 1] === '\t')) {
					callEnd--;
				}
				tracked.set(varName, {
					varName,
					tag: tagVal,
					recv,
					callStart,
					callEnd,
					propsBag: Object.create(null),
					classes: [],
					removalEdits: [],
					active: true
				});
				continue;
			}
		}

		m = trimmed.match(setAttrRe);
		if (m) {
			const recv = m[1] ?? '';
			const args = splitTopLevelArgs(m[2]);
			if (args.length === 3) {
				const elVar = args[0];
				const entry = tracked.get(elVar);
				if (entry && entry.active && entry.recv === recv) {
					const key = parseStaticPrimitiveLiteral(args[1]);
					const val = parseStaticPrimitiveLiteral(args[2]);
					if (typeof key === 'string' && val !== null) {
						const norm = normalizeStaticGtkProp(entry.tag, key, val);
						if (norm) {
							if (norm.kind === 'class') {
								entry.classes = norm.classes;
							} else {
								for (const [k, v] of norm.entries) {
									entry.propsBag[k] = v;
								}
							}
							entry.removalEdits.push({
								start: stmt.removeStart,
								end: stmt.removeEnd,
								replacement: ''
							});
							continue;
						}
					}
					if (!(typeof key === 'string' && SHADOW_METADATA_KEYS.has(key))) {
						entry.active = false;
					}
					continue;
				}
			}
		}

		// Any other statement mentioning a tracked element var ends its pre-mount hoist window
		const idents = collectUsedIdentifiers(trimmed);
		for (const entry of tracked.values()) {
			if (entry.active && idents.has(entry.varName)) {
				entry.active = false;
			}
		}
	}

	for (const entry of tracked.values()) {
		flushTracked(entry);
	}

	return { bareRewritten };
}

function addNamedImportIfPresent(
	code: string,
	edits: TextEdit[],
	namedIdent: string
): void {
	const importRe = /import\s*\{([^}]*)\}\s*from\s*['"](?:#gtk(?:\/renderer)?|svelte-gjs(?:\/renderer)?)['"]/g;
	const match = importRe.exec(code);
	if (!match) return;
	const specList = match[1];
	const existing = specList.split(',').map((s) => s.trim());
	if (existing.some((s) => s === namedIdent || s.endsWith(` as ${namedIdent}`))) return;
	const braceOpen = match.index + match[0].indexOf('{');
	const braceClose = match.index + match[0].indexOf('}');
	const inner = code.slice(braceOpen + 1, braceClose);
	const trimmedEndLen = inner.replace(/\s+$/, '').length;
	const insertAt = braceOpen + 1 + trimmedEndLen;
	const sep = trimmedEndLen > 0 ? ', ' : '';
	edits.push({
		start: insertAt,
		end: insertAt,
		replacement: `${sep}${namedIdent}`
	});
}

// ============================================================================
// Public Entry Point
// ============================================================================

/**
 * Transforms Svelte 5 customRenderer output (or direct `createElement`/`setAttribute` sequences)
 * by hoisting pure static constructor properties and parsed CSS class lists into deduplicated
 * frozen module-level bindings (`_p0`, `_c0`, ...) passed to `createStaticElement`.
 */
export function hoistStaticGtkProps(
	code: string,
	options?: HoistStaticGtkPropsOptions
): string {
	if (!code || (!code.includes('from_tree') && !code.includes('createElement'))) {
		return code;
	}

	const usedIdents = collectUsedIdentifiers(code);
	const pool = new HoistPool(usedIdents);
	const edits: TextEdit[] = [];
	const { offset: insertOffset, rendererImportIdent, clientNsIdent } =
		findImportInsertionOffset(code);

	let bareCreateElementRewritten = false;
	const effectiveRendererVar = rendererImportIdent ?? '$renderer';
	const effectiveClientNs = clientNsIdent ?? '$';

	// Pass 1: Svelte 5 `$.from_tree(...)` + static `$.set_attribute(...)` / `$.set_class(...)`
	if (code.includes('from_tree')) {
		const fromTreeDecls = findFromTreeDecls(code, effectiveClientNs);
		if (fromTreeDecls.length > 0) {
			const ceVar = pool.allocIdent('_ce');
			let rewrittenTrees = 0;

			for (const decl of fromTreeDecls) {
				foldSetAttributesForFromTree(code, decl, effectiveClientNs, edits);
				const factoryCode = buildFromTreeFactoryCode(
					decl,
					pool,
					ceVar,
					effectiveRendererVar,
					effectiveClientNs
				);
				edits.push({
					start: decl.replaceStart,
					end: decl.replaceEnd,
					replacement: factoryCode
				});
				rewrittenTrees++;
			}

			if (rewrittenTrees > 0) {
				// Emit _ce helper only if at least one static element call uses it
				const needsRendererStaticHelper = edits.some(
					(e) => e.replacement.includes(`${ceVar}(`)
				);
				if (needsRendererStaticHelper) {
					pool.declarations.unshift(
						`const ${ceVar} = ${effectiveRendererVar}.createStaticElement || ((t, p, c) => {\n` +
							`\tconst el = ${effectiveRendererVar}.createElement(t);\n` +
							`\tif (p) for (const k in p) ${effectiveRendererVar}.setAttribute(el, k, p[k]);\n` +
							`\tif (c && c.length) ${effectiveRendererVar}.setAttribute(el, 'class', c.join(' '));\n` +
							`\treturn el;\n` +
							`});`
					);
				}
			}
		}
	}

	// Pass 2: Direct `createElement('tag')` + static `setAttribute(el, 'key', literal)`
	if (code.includes('createElement')) {
		const res = processCreateElementBlock(code, 0, false, pool, edits, options);
		if (res.bareRewritten) bareCreateElementRewritten = true;
	}

	if (edits.length === 0 && pool.declarations.length === 0) {
		return code;
	}

	if (bareCreateElementRewritten) {
		addNamedImportIfPresent(code, edits, 'createStaticElement');
	}

	if (pool.declarations.length > 0) {
		const hoistBlock = `${pool.declarations.join('\n')}\n`;
		edits.push({
			start: insertOffset,
			end: insertOffset,
			replacement: insertOffset > 0 && code[insertOffset - 1] !== '\n' ? `\n${hoistBlock}` : hoistBlock
		});
	}

	return applyTextEdits(code, edits);
}
