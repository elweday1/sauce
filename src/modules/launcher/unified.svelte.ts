/**
 * Unified Sub-16 ms Fuzzy Launcher Backend (`src/modules/launcher/unified.svelte.ts`).
 *
 * - Zero import-time side effects: indexes desktop apps, attaches `Gio.FileMonitor`s,
 *   and discovers `org.gnome.Shell.SearchProvider2` `.ini` manifests ONLY in `start()`,
 *   and cleanly cancels/disconnects every monitor, cancellable, and timer in `stop()`.
 * - Per-keystroke cancellation via generation counter + `Gio.Cancellable`.
 * - Built-in Search Providers:
 *   1. Apps (`Gio.AppInfo.get_all()` + live directory `Gio.FileMonitor` auto-reindex)
 *   2. Safe Calculator & Unit Converter (pure recursive-descent parser — ZERO `eval()`)
 *   3. Open Windows (`'compositor'`)
 *   4. Clipboard History (`'clipboard'`)
 *   5. Curated 200+ Emoji & NerdFont / Material Symbol Quick Search
 *   6. Shell Actions (Lock, Suspend, Reboot, Power Off, DND, Night Light, Theme, Screenshot, Color Picker, Doctor)
 *   7. Federated `org.gnome.Shell.SearchProvider2` D-Bus providers (`/usr/share/gnome-shell/search-providers/*.ini`)
 *   8. Optional external launcher bridge (`vicinae` / `fuzzel`) when configured
 */

import { copyToClipboard, execAsync, getGI } from '#gtk';
import {
	launchDesktopActionInScope,
	launchDesktopAppInScope,
	spawnInAppScope
} from './app-scope.ts';
import { getDbusConnection, packVariant, unpackVariant } from '#gtk/dbus';
import type { ClipboardContract } from '#modules/clipboard-daemon/types';
import type { CompositorContract } from '#modules/niri/types';
import type { NetworkContract } from '#modules/nm/types';
import type { NightLightContract } from '#modules/gamma/types';
import type { NotificationsContract } from '#modules/notifications-daemon/types';
import type { SessionContract } from '#modules/logind-idle/types';
import type {
	LauncherService,
	SearchCategory,
	SearchProvider,
	SearchResult
} from './types.ts';
import {
	findProgramInPathSync,
	getHomeDir,
	getNodeBuiltin,
	readTextFileSync
} from '../../host/env.ts';
import { createShellStore } from '#host/state-store';
import type { ModuleContext, Unsubscribe } from '#host';

const GNOME_SEARCH_IFACE = 'org.gnome.Shell.SearchProvider2';
const GNOME_SEARCH_TIMEOUT_MS = 350;

// =============================================================================
// Fast In-Memory Fuzzy Scoring Engine
// =============================================================================

function scoreSingleToken(token: string, target: string): number {
	if (!token || !target) return 0;
	const q = token.toLowerCase();
	const t = target.toLowerCase();

	if (t === q) return 1000;
	if (t.startsWith(q)) return 860 - Math.min(80, t.length - q.length);

	const subIdx = t.indexOf(q);
	if (subIdx >= 0) {
		const prev = target[subIdx - 1];
		const isBoundary =
			prev === ' ' || prev === '-' || prev === '_' || prev === '.' || prev === '/' ||
			(target[subIdx] >= 'A' && target[subIdx] <= 'Z');
		return (isBoundary ? 740 : 620) - Math.min(100, subIdx * 2);
	}

	// Subsequence fuzzy match with consecutive-run & word-boundary bonuses
	let qi = 0;
	let score = 0;
	let run = 0;
	let firstMatchIdx = -1;

	for (let ti = 0; ti < t.length && qi < q.length; ti++) {
		if (t[ti] === q[qi]) {
			if (firstMatchIdx === -1) firstMatchIdx = ti;
			run++;
			const prev = ti > 0 ? target[ti - 1] : ' ';
			const boundary =
				ti === 0 ||
				prev === ' ' ||
				prev === '-' ||
				prev === '_' ||
				prev === '.' ||
				prev === '/' ||
				(target[ti] >= 'A' && target[ti] <= 'Z');
			score += 18 + run * 12 + (boundary ? 24 : 0);
			qi++;
		} else {
			run = 0;
		}
	}

	if (qi < q.length) return 0;
	const spanPenalty = Math.min(120, Math.max(0, t.length - q.length) * 1.5);
	const startPenalty = Math.min(80, firstMatchIdx * 2);
	return Math.max(40, Math.min(580, Math.round(score - spanPenalty - startPenalty)));
}

/** Multi-token fuzzy matcher returning `0` on non-match and `1..1000` on match. */
export function fuzzyScore(query: string, target: string): number {
	const trimmed = query.trim();
	if (!trimmed || !target) return 0;
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (tokens.length === 1) {
		return scoreSingleToken(tokens[0], target);
	}

	let total = 0;
	for (const tok of tokens) {
		const s = scoreSingleToken(tok, target);
		if (s <= 0) return 0;
		total += s;
	}
	return Math.round(total / tokens.length);
}

// =============================================================================
// Pure Recursive-Descent Math & Unit Converter (ZERO eval()!)
// =============================================================================

type MathToken =
	| { type: 'num'; value: number }
	| { type: 'ident'; value: string }
	| { type: 'op'; value: string }
	| { type: 'lparen' }
	| { type: 'rparen' }
	| { type: 'comma' };

const MATH_CONSTANTS: Record<string, number> = {
	pi: Math.PI,
	e: Math.E,
	tau: Math.PI * 2
};

const MATH_FUNCS: Record<string, (...args: number[]) => number> = {
	sqrt: (x) => Math.sqrt(x),
	cbrt: (x) => Math.cbrt(x),
	abs: (x) => Math.abs(x),
	sin: (x) => Math.sin(x),
	cos: (x) => Math.cos(x),
	tan: (x) => Math.tan(x),
	asin: (x) => Math.asin(x),
	acos: (x) => Math.acos(x),
	atan: (x) => Math.atan(x),
	ln: (x) => Math.log(x),
	log: (x) => Math.log10(x),
	log10: (x) => Math.log10(x),
	log2: (x) => Math.log2(x),
	exp: (x) => Math.exp(x),
	floor: (x) => Math.floor(x),
	ceil: (x) => Math.ceil(x),
	round: (x) => Math.round(x),
	pow: (a, b) => Math.pow(a, b),
	min: (...xs) => Math.min(...xs),
	max: (...xs) => Math.max(...xs)
};

function tokenizeMath(raw: string): MathToken[] | null {
	const src = raw
		.replace(/×/g, '*')
		.replace(/÷/g, '/')
		.replace(/[−–—]/g, '-')
		.trim();
	if (!src) return null;

	const tokens: MathToken[] = [];
	let i = 0;

	while (i < src.length) {
		const ch = src[i];
		if (ch === ' ' || ch === '\t') {
			i++;
			continue;
		}
		if (ch === '(') {
			tokens.push({ type: 'lparen' });
			i++;
			continue;
		}
		if (ch === ')') {
			tokens.push({ type: 'rparen' });
			i++;
			continue;
		}
		if (ch === ',') {
			tokens.push({ type: 'comma' });
			i++;
			continue;
		}
		if ('+-*/%^'.includes(ch)) {
			// Handle `**` as power operator `^`
			if (ch === '*' && src[i + 1] === '*') {
				tokens.push({ type: 'op', value: '^' });
				i += 2;
				continue;
			}
			tokens.push({ type: 'op', value: ch });
			i++;
			continue;
		}

		// Hex / binary / octal / decimal numbers
		if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < src.length && src[i + 1] >= '0' && src[i + 1] <= '9')) {
			if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
				let j = i + 2;
				while (j < src.length && /[0-9a-fA-F_]/.test(src[j])) j++;
				const hexStr = src.slice(i + 2, j).replace(/_/g, '');
				if (!hexStr) return null;
				tokens.push({ type: 'num', value: Number.parseInt(hexStr, 16) });
				i = j;
				continue;
			}
			if (ch === '0' && (src[i + 1] === 'b' || src[i + 1] === 'B')) {
				let j = i + 2;
				while (j < src.length && /[01_]/.test(src[j])) j++;
				const binStr = src.slice(i + 2, j).replace(/_/g, '');
				if (!binStr) return null;
				tokens.push({ type: 'num', value: Number.parseInt(binStr, 2) });
				i = j;
				continue;
			}
			if (ch === '0' && (src[i + 1] === 'o' || src[i + 1] === 'O')) {
				let j = i + 2;
				while (j < src.length && /[0-7_]/.test(src[j])) j++;
				const octStr = src.slice(i + 2, j).replace(/_/g, '');
				if (!octStr) return null;
				tokens.push({ type: 'num', value: Number.parseInt(octStr, 8) });
				i = j;
				continue;
			}

			let j = i;
			let hasDot = false;
			while (j < src.length && ((src[j] >= '0' && src[j] <= '9') || src[j] === '_' || (src[j] === '.' && !hasDot))) {
				if (src[j] === '.') hasDot = true;
				j++;
			}
			if (j < src.length && (src[j] === 'e' || src[j] === 'E')) {
				let k = j + 1;
				if (k < src.length && (src[k] === '+' || src[k] === '-')) k++;
				const expStart = k;
				while (k < src.length && src[k] >= '0' && src[k] <= '9') k++;
				if (k > expStart) j = k;
			}
			const num = Number(src.slice(i, j).replace(/_/g, ''));
			if (!Number.isFinite(num)) return null;
			tokens.push({ type: 'num', value: num });
			i = j;
			continue;
		}

		// Identifiers (functions / constants)
		if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
			let j = i;
			while (j < src.length && /[a-zA-Z0-9]/.test(src[j])) j++;
			tokens.push({ type: 'ident', value: src.slice(i, j).toLowerCase() });
			i = j;
			continue;
		}

		return null;
	}

	return tokens.length > 0 ? tokens : null;
}

function evaluatePureMath(raw: string): number | null {
	const tokens = tokenizeMath(raw);
	if (!tokens) return null;

	// Must look like an expression (avoid treating a lone plain number like "2026" as calc unless hex/bin/op/func)
	const hasMathFeature =
		tokens.length > 1 ||
		/^0[xbo]/i.test(raw.trim()) ||
		tokens.some((t) => t.type === 'op' || t.type === 'ident' || t.type === 'lparen');
	if (!hasMathFeature) return null;

	let pos = 0;
	const peek = (): MathToken | undefined => tokens[pos];
	const next = (): MathToken | undefined => tokens[pos++];

	const parseExpression = (): number => parseAddSub();

	const parseAddSub = (): number => {
		let left = parseMulDiv();
		while (true) {
			const tok = peek();
			if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
				next();
				const right = parseMulDiv();
				left = tok.value === '+' ? left + right : left - right;
			} else {
				break;
			}
		}
		return left;
	};

	const parseMulDiv = (): number => {
		let left = parsePower();
		while (true) {
			const tok = peek();
			if (tok?.type === 'op' && (tok.value === '*' || tok.value === '/' || tok.value === '%')) {
				next();
				const right = parsePower();
				if (tok.value === '*') left *= right;
				else if (tok.value === '/') {
					if (right === 0) throw new Error('Division by zero');
					left /= right;
				} else {
					if (right === 0) throw new Error('Modulo by zero');
					left %= right;
				}
			} else if (tok && (tok.type === 'lparen' || tok.type === 'ident')) {
				// Implicit multiplication (e.g. `2pi`, `2(3+4)`)
				left *= parsePower();
			} else {
				break;
			}
		}
		return left;
	};

	const parsePower = (): number => {
		const base = parseUnary();
		const tok = peek();
		if (tok?.type === 'op' && tok.value === '^') {
			next();
			const exp = parsePower(); // right-associative
			return Math.pow(base, exp);
		}
		return base;
	};

	const parseUnary = (): number => {
		const tok = peek();
		if (tok?.type === 'op' && tok.value === '+') {
			next();
			return parseUnary();
		}
		if (tok?.type === 'op' && tok.value === '-') {
			next();
			return -parseUnary();
		}
		return parsePrimary();
	};

	const parsePrimary = (): number => {
		const tok = next();
		if (!tok) throw new Error('Unexpected end of expression');

		if (tok.type === 'num') return tok.value;

		if (tok.type === 'lparen') {
			const val = parseExpression();
			const close = next();
			if (close?.type !== 'rparen') throw new Error('Missing closing parenthesis');
			return val;
		}

		if (tok.type === 'ident') {
			if (tok.value in MATH_CONSTANTS) {
				return MATH_CONSTANTS[tok.value];
			}
			const fn = MATH_FUNCS[tok.value];
			if (!fn) throw new Error(`Unknown identifier: ${tok.value}`);
			const lp = next();
			if (lp?.type !== 'lparen') throw new Error(`Expected '(' after ${tok.value}`);
			const args: number[] = [];
			if (peek()?.type !== 'rparen') {
				args.push(parseExpression());
				while (peek()?.type === 'comma') {
					next();
					args.push(parseExpression());
				}
			}
			const rp = next();
			if (rp?.type !== 'rparen') throw new Error(`Expected ')' after ${tok.value}(...)`);
			if (args.length === 0) throw new Error(`Function ${tok.value} requires arguments`);
			return fn(...args);
		}

		throw new Error('Unexpected token');
	};

	try {
		const val = parseExpression();
		if (pos !== tokens.length) return null;
		return Number.isFinite(val) ? val : null;
	} catch {
		return null;
	}
}

interface LinearUnitSpec {
	group: string;
	factorToBase: number;
	display: string;
}

const LINEAR_UNITS: Record<string, LinearUnitSpec> = {
	// Length (base: meter)
	mm: { group: 'length', factorToBase: 0.001, display: 'mm' },
	cm: { group: 'length', factorToBase: 0.01, display: 'cm' },
	m: { group: 'length', factorToBase: 1, display: 'm' },
	meter: { group: 'length', factorToBase: 1, display: 'm' },
	meters: { group: 'length', factorToBase: 1, display: 'm' },
	km: { group: 'length', factorToBase: 1000, display: 'km' },
	in: { group: 'length', factorToBase: 0.0254, display: 'in' },
	inch: { group: 'length', factorToBase: 0.0254, display: 'in' },
	inches: { group: 'length', factorToBase: 0.0254, display: 'in' },
	ft: { group: 'length', factorToBase: 0.3048, display: 'ft' },
	foot: { group: 'length', factorToBase: 0.3048, display: 'ft' },
	feet: { group: 'length', factorToBase: 0.3048, display: 'ft' },
	yd: { group: 'length', factorToBase: 0.9144, display: 'yd' },
	yard: { group: 'length', factorToBase: 0.9144, display: 'yd' },
	yards: { group: 'length', factorToBase: 0.9144, display: 'yd' },
	mi: { group: 'length', factorToBase: 1609.344, display: 'mi' },
	mile: { group: 'length', factorToBase: 1609.344, display: 'mi' },
	miles: { group: 'length', factorToBase: 1609.344, display: 'mi' },
	nmi: { group: 'length', factorToBase: 1852, display: 'nmi' },
	// Mass (base: gram)
	mg: { group: 'mass', factorToBase: 0.001, display: 'mg' },
	g: { group: 'mass', factorToBase: 1, display: 'g' },
	kg: { group: 'mass', factorToBase: 1000, display: 'kg' },
	oz: { group: 'mass', factorToBase: 28.349523125, display: 'oz' },
	lb: { group: 'mass', factorToBase: 453.59237, display: 'lb' },
	lbs: { group: 'mass', factorToBase: 453.59237, display: 'lb' },
	st: { group: 'mass', factorToBase: 6350.29318, display: 'st' },
	t: { group: 'mass', factorToBase: 1_000_000, display: 't' },
	tonne: { group: 'mass', factorToBase: 1_000_000, display: 't' },
	// Digital data (base: byte)
	b: { group: 'data', factorToBase: 1, display: 'B' },
	byte: { group: 'data', factorToBase: 1, display: 'B' },
	bytes: { group: 'data', factorToBase: 1, display: 'B' },
	bit: { group: 'data', factorToBase: 0.125, display: 'bit' },
	bits: { group: 'data', factorToBase: 0.125, display: 'bit' },
	kb: { group: 'data', factorToBase: 1e3, display: 'KB' },
	mb: { group: 'data', factorToBase: 1e6, display: 'MB' },
	gb: { group: 'data', factorToBase: 1e9, display: 'GB' },
	tb: { group: 'data', factorToBase: 1e12, display: 'TB' },
	pb: { group: 'data', factorToBase: 1e15, display: 'PB' },
	kib: { group: 'data', factorToBase: 1024, display: 'KiB' },
	mib: { group: 'data', factorToBase: 1024 ** 2, display: 'MiB' },
	gib: { group: 'data', factorToBase: 1024 ** 3, display: 'GiB' },
	tib: { group: 'data', factorToBase: 1024 ** 4, display: 'TiB' },
	kbit: { group: 'data', factorToBase: 125, display: 'kbit' },
	mbit: { group: 'data', factorToBase: 125_000, display: 'Mbit' },
	gbit: { group: 'data', factorToBase: 125_000_000, display: 'Gbit' },
	// Volume (base: liter)
	ml: { group: 'volume', factorToBase: 0.001, display: 'mL' },
	l: { group: 'volume', factorToBase: 1, display: 'L' },
	liter: { group: 'volume', factorToBase: 1, display: 'L' },
	liters: { group: 'volume', factorToBase: 1, display: 'L' },
	tsp: { group: 'volume', factorToBase: 0.00492892, display: 'tsp' },
	tbsp: { group: 'volume', factorToBase: 0.0147868, display: 'tbsp' },
	floz: { group: 'volume', factorToBase: 0.0295735, display: 'fl oz' },
	cup: { group: 'volume', factorToBase: 0.236588, display: 'cup' },
	cups: { group: 'volume', factorToBase: 0.236588, display: 'cups' },
	pt: { group: 'volume', factorToBase: 0.473176, display: 'pt' },
	qt: { group: 'volume', factorToBase: 0.946353, display: 'qt' },
	gal: { group: 'volume', factorToBase: 3.785411784, display: 'gal' },
	// Speed (base: m/s)
	'm/s': { group: 'speed', factorToBase: 1, display: 'm/s' },
	mps: { group: 'speed', factorToBase: 1, display: 'm/s' },
	'km/h': { group: 'speed', factorToBase: 1 / 3.6, display: 'km/h' },
	kmh: { group: 'speed', factorToBase: 1 / 3.6, display: 'km/h' },
	kph: { group: 'speed', factorToBase: 1 / 3.6, display: 'km/h' },
	mph: { group: 'speed', factorToBase: 0.44704, display: 'mph' },
	kn: { group: 'speed', factorToBase: 0.514444, display: 'kn' },
	knot: { group: 'speed', factorToBase: 0.514444, display: 'kn' },
	knots: { group: 'speed', factorToBase: 0.514444, display: 'kn' },
	// Time (base: second)
	ms: { group: 'time', factorToBase: 0.001, display: 'ms' },
	s: { group: 'time', factorToBase: 1, display: 's' },
	sec: { group: 'time', factorToBase: 1, display: 's' },
	secs: { group: 'time', factorToBase: 1, display: 's' },
	min: { group: 'time', factorToBase: 60, display: 'min' },
	mins: { group: 'time', factorToBase: 60, display: 'min' },
	h: { group: 'time', factorToBase: 3600, display: 'h' },
	hr: { group: 'time', factorToBase: 3600, display: 'h' },
	hrs: { group: 'time', factorToBase: 3600, display: 'h' },
	hour: { group: 'time', factorToBase: 3600, display: 'h' },
	hours: { group: 'time', factorToBase: 3600, display: 'h' },
	d: { group: 'time', factorToBase: 86400, display: 'd' },
	day: { group: 'time', factorToBase: 86400, display: 'days' },
	days: { group: 'time', factorToBase: 86400, display: 'days' },
	wk: { group: 'time', factorToBase: 604800, display: 'wk' },
	week: { group: 'time', factorToBase: 604800, display: 'weeks' },
	weeks: { group: 'time', factorToBase: 604800, display: 'weeks' },
	// Area (base: m²)
	mm2: { group: 'area', factorToBase: 1e-6, display: 'mm²' },
	cm2: { group: 'area', factorToBase: 1e-4, display: 'cm²' },
	m2: { group: 'area', factorToBase: 1, display: 'm²' },
	sqm: { group: 'area', factorToBase: 1, display: 'm²' },
	km2: { group: 'area', factorToBase: 1e6, display: 'km²' },
	ha: { group: 'area', factorToBase: 1e4, display: 'ha' },
	ft2: { group: 'area', factorToBase: 0.09290304, display: 'ft²' },
	sqft: { group: 'area', factorToBase: 0.09290304, display: 'ft²' },
	ac: { group: 'area', factorToBase: 4046.8564224, display: 'acres' },
	acre: { group: 'area', factorToBase: 4046.8564224, display: 'acres' },
	acres: { group: 'area', factorToBase: 4046.8564224, display: 'acres' },
	// CSS / Typography (base: px, 1rem = 16px)
	px: { group: 'css', factorToBase: 1, display: 'px' },
	rem: { group: 'css', factorToBase: 16, display: 'rem' },
	em: { group: 'css', factorToBase: 16, display: 'em' }
};

function normalizeTempUnit(u: string): 'c' | 'f' | 'k' | null {
	const k = u.toLowerCase().replace(/^°/, '');
	if (k === 'c' || k === 'celsius' || k === 'degc') return 'c';
	if (k === 'f' || k === 'fahrenheit' || k === 'degf') return 'f';
	if (k === 'k' || k === 'kelvin') return 'k';
	return null;
}

function formatNumberClean(n: number): string {
	if (!Number.isFinite(n)) return '';
	if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
	const rounded = Number(n.toPrecision(10));
	return String(rounded);
}

export interface CalcEvaluation {
	result: string;
	expression: string;
}

/**
 * Pure safe math & unit conversion evaluator (ZERO `eval()`!).
 */
export function evaluateMathOrUnit(rawInput: string): CalcEvaluation | null {
	let q = rawInput.trim();
	if (!q) return null;
	if (q.startsWith('=')) q = q.slice(1).trim();
	if (!q) return null;

	// 1. Percentage phrases: "50% of 240", "200 + 15%", "200 - 20%"
	const pctOfMatch = q.match(/^([+-]?\d+(?:\.\d+)?)\s*%\s+of\s+(.+)$/i);
	if (pctOfMatch) {
		const pct = Number(pctOfMatch[1]);
		const baseVal = Number.isFinite(Number(pctOfMatch[2]))
			? Number(pctOfMatch[2])
			: evaluatePureMath(pctOfMatch[2]);
		if (Number.isFinite(pct) && baseVal !== null && Number.isFinite(baseVal)) {
			const res = (pct / 100) * baseVal;
			return { result: formatNumberClean(res), expression: `${pct}% of ${formatNumberClean(baseVal)}` };
		}
	}

	const pctDeltaMatch = q.match(/^([+-]?\d+(?:\.\d+)?)\s*([+-])\s*(\d+(?:\.\d+)?)\s*%$/);
	if (pctDeltaMatch) {
		const base = Number(pctDeltaMatch[1]);
		const op = pctDeltaMatch[2];
		const pct = Number(pctDeltaMatch[3]);
		if (Number.isFinite(base) && Number.isFinite(pct)) {
			const res = op === '+' ? base * (1 + pct / 100) : base * (1 - pct / 100);
			return { result: formatNumberClean(res), expression: q };
		}
	}

	// 2. Radix conversions: "255 to hex", "0xff to bin", "42 in oct"
	const radixMatch = q.match(/^((?:0[xbo][0-9a-f_]+)|\d+)\s+(?:to|in)\s+(hex|bin|oct|dec)$/i);
	if (radixMatch) {
		const rawNum = radixMatch[1].replace(/_/g, '');
		let val: number;
		if (/^0x/i.test(rawNum)) val = Number.parseInt(rawNum.slice(2), 16);
		else if (/^0b/i.test(rawNum)) val = Number.parseInt(rawNum.slice(2), 2);
		else if (/^0o/i.test(rawNum)) val = Number.parseInt(rawNum.slice(2), 8);
		else val = Number.parseInt(rawNum, 10);

		if (Number.isSafeInteger(val)) {
			const target = radixMatch[2].toLowerCase();
			const formatted =
				target === 'hex'
					? `0x${val.toString(16).toUpperCase()}`
					: target === 'bin'
						? `0b${val.toString(2)}`
						: target === 'oct'
							? `0o${val.toString(8)}`
							: String(val);
			return { result: formatted, expression: `${rawNum} → ${target}` };
		}
	}

	// 2b. Unix epoch / timestamp conversions: "unix now", "epoch", "1733100000 to date", "epoch 1733100000"
	const lowerQ = q.toLowerCase();
	if (lowerQ === 'unix' || lowerQ === 'epoch' || lowerQ === 'unix now' || lowerQ === 'timestamp') {
		const nowSec = Math.floor(Date.now() / 1000);
		return {
			result: String(nowSec),
			expression: `Unix epoch (${new Date(nowSec * 1000).toISOString()})`
		};
	}
	const epochToDate =
		q.match(/^(\d{10}|\d{13})\s+(?:to|in|->|=>)\s+(?:date|iso|utc|time)$/i) ??
		q.match(/^(?:epoch|unix|ts)\s+(\d{10}|\d{13})$/i);
	if (epochToDate) {
		const rawTs = Number(epochToDate[1]);
		const ms = epochToDate[1].length === 13 ? rawTs : rawTs * 1000;
		const dt = new Date(ms);
		if (Number.isFinite(dt.getTime())) {
			const iso = dt.toISOString();
			return {
				result: iso,
				expression: `Epoch ${epochToDate[1]} → UTC`
			};
		}
	}

	// 3. Unit conversions: "100 km to mi", "72 f to c", "2.5 gb to mb", "24px to rem"
	const unitMatch = q.match(
		/^([+-]?\d+(?:\.\d+)?)\s*(°?[a-zA-Z][a-zA-Z0-9/]*)\s+(?:to|in|->|=>)\s+(°?[a-zA-Z][a-zA-Z0-9/]*)$/i
	);
	if (unitMatch) {
		const value = Number(unitMatch[1]);
		const fromRaw = unitMatch[2].toLowerCase();
		const toRaw = unitMatch[3].toLowerCase();

		if (Number.isFinite(value)) {
			const tFrom = normalizeTempUnit(fromRaw);
			const tTo = normalizeTempUnit(toRaw);
			if (tFrom && tTo) {
				let c = value;
				if (tFrom === 'f') c = ((value - 32) * 5) / 9;
				else if (tFrom === 'k') c = value - 273.15;

				let out = c;
				let suffix = '°C';
				if (tTo === 'f') {
					out = (c * 9) / 5 + 32;
					suffix = '°F';
				} else if (tTo === 'k') {
					out = c + 273.15;
					suffix = 'K';
				}
				return {
					result: `${formatNumberClean(Math.round(out * 100) / 100)} ${suffix}`,
					expression: `${value} ${tFrom.toUpperCase()} → ${suffix}`
				};
			}

			const uFrom = LINEAR_UNITS[fromRaw];
			const uTo = LINEAR_UNITS[toRaw];
			if (uFrom && uTo && uFrom.group === uTo.group) {
				const converted = (value * uFrom.factorToBase) / uTo.factorToBase;
				return {
					result: `${formatNumberClean(converted)} ${uTo.display}`,
					expression: `${value} ${uFrom.display} → ${uTo.display}`
				};
			}
		}
	}

	// 4. General pure recursive-descent math expression
	const numeric = evaluatePureMath(q);
	if (numeric !== null) {
		return { result: formatNumberClean(numeric), expression: q };
	}
	return null;
}

// =============================================================================
// Curated 200+ Emoji & NerdFont Symbol Catalog
// =============================================================================

interface GlyphEntry {
	glyph: string;
	name: string;
	tags: string;
}

const EMOJI_AND_SYMBOLS: readonly GlyphEntry[] = [
	// Smileys & Emotions
	{ glyph: '😀', name: 'Grinning Face', tags: 'smile happy joy grin' },
	{ glyph: '😃', name: 'Smiling Face Big Eyes', tags: 'happy smile joy' },
	{ glyph: '😄', name: 'Grinning Smiling Eyes', tags: 'happy laugh smile' },
	{ glyph: '😁', name: 'Beaming Face', tags: 'grin smile teeth happy' },
	{ glyph: '😂', name: 'Face with Tears of Joy', tags: 'laugh lol haha funny cry' },
	{ glyph: '🤣', name: 'Rolling on Floor Laughing', tags: 'rofl lol haha funny' },
	{ glyph: '😊', name: 'Smiling Face Blush', tags: 'warm happy blush smile' },
	{ glyph: '😇', name: 'Smiling Face Halo', tags: 'angel innocent good' },
	{ glyph: '🙂', name: 'Slightly Smiling Face', tags: 'smile ok fine' },
	{ glyph: '😉', name: 'Winking Face', tags: 'wink flirt joke' },
	{ glyph: '😌', name: 'Relieved Face', tags: 'calm peace relaxed' },
	{ glyph: '😍', name: 'Heart Eyes', tags: 'love crush adore' },
	{ glyph: '🥰', name: 'Smiling Face with Hearts', tags: 'love warm adore' },
	{ glyph: '😘', name: 'Face Blowing Kiss', tags: 'kiss love' },
	{ glyph: '😋', name: 'Face Savoring Food', tags: 'yum delicious tasty' },
	{ glyph: '😎', name: 'Smiling Face Sunglasses', tags: 'cool shades awesome' },
	{ glyph: '🤩', name: 'Star Struck', tags: 'wow amazing star excited' },
	{ glyph: '🥳', name: 'Partying Face', tags: 'party celebrate birthday' },
	{ glyph: '😏', name: 'Smirking Face', tags: 'smirk smug sly' },
	{ glyph: '🤔', name: 'Thinking Face', tags: 'think hmm wonder question' },
	{ glyph: '🤨', name: 'Raised Eyebrow', tags: 'skeptical doubt hmm' },
	{ glyph: '😐', name: 'Neutral Face', tags: 'meh flat poker' },
	{ glyph: '😑', name: 'Expressionless Face', tags: 'blank deadpan' },
	{ glyph: '😶', name: 'Face Without Mouth', tags: 'silent quiet speechless' },
	{ glyph: '🙄', name: 'Face Rolling Eyes', tags: 'eyeroll annoyed whatever' },
	{ glyph: '😬', name: 'Grimacing Face', tags: 'awkward yikes cringe' },
	{ glyph: '😮', name: 'Face Open Mouth', tags: 'surprised shock wow' },
	{ glyph: '😲', name: 'Astonished Face', tags: 'shocked amazed gasp' },
	{ glyph: '😳', name: 'Flushed Face', tags: 'embarrassed shy blush' },
	{ glyph: '🥺', name: 'Pleading Face', tags: 'please puppy eyes cute' },
	{ glyph: '😢', name: 'Crying Face', tags: 'sad tear cry' },
	{ glyph: '😭', name: 'Loudly Crying Face', tags: 'sob sad cry tears' },
	{ glyph: '😤', name: 'Face with Steam', tags: 'angry triumph huff' },
	{ glyph: '😠', name: 'Angry Face', tags: 'mad angry annoyed' },
	{ glyph: '😡', name: 'Pouting Face', tags: 'rage furious mad' },
	{ glyph: '🤯', name: 'Exploding Head', tags: 'mindblown shock wow' },
	{ glyph: '😱', name: 'Face Screaming in Fear', tags: 'scared omg horror' },
	{ glyph: '🥵', name: 'Hot Face', tags: 'heat sweat warm' },
	{ glyph: '🥶', name: 'Cold Face', tags: 'freeze ice chill' },
	{ glyph: '😴', name: 'Sleeping Face', tags: 'sleep tired zzz nap' },
	{ glyph: '🥱', name: 'Yawning Face', tags: 'tired bored sleepy' },
	{ glyph: '🤒', name: 'Face with Thermometer', tags: 'sick ill fever' },
	{ glyph: '🤕', name: 'Head Bandage', tags: 'hurt injured ouch' },
	{ glyph: '🤢', name: 'Nauseated Face', tags: 'sick gross yuck' },
	{ glyph: '🤧', name: 'Sneezing Face', tags: 'achoo cold tissue' },
	{ glyph: '🫡', name: 'Saluting Face', tags: 'salute respect yes sir' },
	{ glyph: '🫠', name: 'Melting Face', tags: 'melt awkward heat' },
	{ glyph: '🤫', name: 'Shushing Face', tags: 'shh quiet secret' },
	{ glyph: '🤭', name: 'Hand Over Mouth', tags: 'oops giggle' },
	{ glyph: '🤗', name: 'Hugging Face', tags: 'hug warm welcome' },
	{ glyph: '😈', name: 'Smiling Devil', tags: 'evil mischievous horns' },
	{ glyph: '💀', name: 'Skull', tags: 'dead death lmao skeleton' },
	{ glyph: '👻', name: 'Ghost', tags: 'spooky halloween boo' },
	{ glyph: '👽', name: 'Alien', tags: 'ufo space extraterrestrial' },
	{ glyph: '🤖', name: 'Robot', tags: 'bot ai tech cyborg' },
	{ glyph: '💩', name: 'Pile of Poo', tags: 'poop crap' },
	{ glyph: '🤡', name: 'Clown Face', tags: 'clown silly joke' },
	// Hands & Gestures
	{ glyph: '👍', name: 'Thumbs Up', tags: 'yes ok good approve like +1' },
	{ glyph: '👎', name: 'Thumbs Down', tags: 'no bad dislike -1' },
	{ glyph: '👏', name: 'Clapping Hands', tags: 'clap applause bravo congrats' },
	{ glyph: '🙌', name: 'Raising Hands', tags: 'hooray praise celebrate' },
	{ glyph: '🙏', name: 'Folded Hands', tags: 'please thanks pray namaste' },
	{ glyph: '🤝', name: 'Handshake', tags: 'deal agree partner meet' },
	{ glyph: '👋', name: 'Waving Hand', tags: 'hello hi bye wave' },
	{ glyph: '✌️', name: 'Victory Hand', tags: 'peace two v' },
	{ glyph: '🤞', name: 'Crossed Fingers', tags: 'luck hope wish' },
	{ glyph: '👌', name: 'OK Hand', tags: 'ok perfect nice' },
	{ glyph: '🤙', name: 'Call Me Hand', tags: 'shaka chill call' },
	{ glyph: '💪', name: 'Flexed Biceps', tags: 'strong muscle gym power' },
	{ glyph: '✍️', name: 'Writing Hand', tags: 'write note edit sign' },
	{ glyph: '👀', name: 'Eyes', tags: 'look watch see peek' },
	{ glyph: '🧠', name: 'Brain', tags: 'smart think idea mind' },
	{ glyph: '🫶', name: 'Heart Hands', tags: 'love appreciate' },
	{ glyph: '🎉', name: 'Party Popper', tags: 'tada celebrate congrats launch' },
	{ glyph: '🎊', name: 'Confetti Ball', tags: 'celebrate party' },
	{ glyph: '🏆', name: 'Trophy', tags: 'win award champion prize' },
	{ glyph: '🥇', name: '1st Place Medal', tags: 'gold win first' },
	{ glyph: '🎯', name: 'Direct Hit', tags: 'target goal bullseye focus' },
	// Hearts & Status
	{ glyph: '❤️', name: 'Red Heart', tags: 'love like heart' },
	{ glyph: '🧡', name: 'Orange Heart', tags: 'love orange heart' },
	{ glyph: '💛', name: 'Yellow Heart', tags: 'love yellow heart' },
	{ glyph: '💚', name: 'Green Heart', tags: 'love green heart' },
	{ glyph: '💙', name: 'Blue Heart', tags: 'love blue heart' },
	{ glyph: '💜', name: 'Purple Heart', tags: 'love purple heart' },
	{ glyph: '🖤', name: 'Black Heart', tags: 'dark black heart' },
	{ glyph: '🤍', name: 'White Heart', tags: 'pure white heart' },
	{ glyph: '💔', name: 'Broken Heart', tags: 'sad breakup heart' },
	{ glyph: '🔥', name: 'Fire', tags: 'hot lit flame burn trending' },
	{ glyph: '✨', name: 'Sparkles', tags: 'magic shine stars clean new' },
	{ glyph: '⭐', name: 'Star', tags: 'favorite star rating' },
	{ glyph: '🌟', name: 'Glowing Star', tags: 'shine bright star' },
	{ glyph: '⚡', name: 'High Voltage', tags: 'lightning fast zap energy power' },
	{ glyph: '💥', name: 'Collision', tags: 'boom crash bang' },
	{ glyph: '💯', name: 'Hundred Points', tags: '100 perfect score agree' },
	{ glyph: '✅', name: 'Check Mark Button', tags: 'done yes ok pass green check' },
	{ glyph: '❌', name: 'Cross Mark', tags: 'no error fail wrong cancel x' },
	{ glyph: '⚠️', name: 'Warning', tags: 'alert caution danger warn' },
	{ glyph: '🚫', name: 'Prohibited', tags: 'no ban block forbidden' },
	{ glyph: '❓', name: 'Question Mark', tags: 'help what ask' },
	{ glyph: '❗', name: 'Exclamation Mark', tags: 'important alert notice' },
	{ glyph: '💡', name: 'Light Bulb', tags: 'idea tip bright smart' },
	{ glyph: '📌', name: 'Pushpin', tags: 'pin save sticky' },
	{ glyph: '📍', name: 'Round Pushpin', tags: 'location map pin' },
	{ glyph: '🏷️', name: 'Label', tags: 'tag price category' },
	{ glyph: '🔔', name: 'Bell', tags: 'notification alert ring' },
	{ glyph: '🔕', name: 'Bell with Slash', tags: 'mute silent dnd' },
	{ glyph: '🟢', name: 'Green Circle', tags: 'online ok status dot' },
	{ glyph: '🟡', name: 'Yellow Circle', tags: 'away warn status dot' },
	{ glyph: '🔴', name: 'Red Circle', tags: 'busy error record dot' },
	{ glyph: '🔵', name: 'Blue Circle', tags: 'info status dot' },
	// Tech, Dev & Work
	{ glyph: '💻', name: 'Laptop', tags: 'computer dev code pc' },
	{ glyph: '🖥️', name: 'Desktop Computer', tags: 'monitor screen workstation' },
	{ glyph: '⌨️', name: 'Keyboard', tags: 'type input keys' },
	{ glyph: '🖱️', name: 'Computer Mouse', tags: 'click cursor' },
	{ glyph: '📱', name: 'Mobile Phone', tags: 'smartphone cell' },
	{ glyph: '🔋', name: 'Battery', tags: 'power energy charge' },
	{ glyph: '🔌', name: 'Electric Plug', tags: 'power cable adapter' },
	{ glyph: '📡', name: 'Satellite Antenna', tags: 'signal network broadcast' },
	{ glyph: '🌐', name: 'Globe with Meridians', tags: 'web internet world url' },
	{ glyph: '🔒', name: 'Locked', tags: 'security private lock pad' },
	{ glyph: '🔓', name: 'Unlocked', tags: 'open security unlock' },
	{ glyph: '🔑', name: 'Key', tags: 'password auth ssh token' },
	{ glyph: '🛡️', name: 'Shield', tags: 'security protect firewall' },
	{ glyph: '⚙️', name: 'Gear', tags: 'settings config preferences' },
	{ glyph: '🔧', name: 'Wrench', tags: 'tool fix repair' },
	{ glyph: '🔨', name: 'Hammer', tags: 'build tool work' },
	{ glyph: '🛠️', name: 'Hammer and Wrench', tags: 'tools dev build fix' },
	{ glyph: '🧪', name: 'Test Tube', tags: 'experiment test science lab' },
	{ glyph: '🔬', name: 'Microscope', tags: 'inspect debug research' },
	{ glyph: '🐛', name: 'Bug', tags: 'issue defect debug insect' },
	{ glyph: '🚀', name: 'Rocket', tags: 'launch deploy ship fast space' },
	{ glyph: '📦', name: 'Package', tags: 'box release bundle npm' },
	{ glyph: '📁', name: 'File Folder', tags: 'dir directory files' },
	{ glyph: '📂', name: 'Open File Folder', tags: 'dir open files' },
	{ glyph: '📄', name: 'Page Facing Up', tags: 'doc document file' },
	{ glyph: '📝', name: 'Memo', tags: 'note write edit docs' },
	{ glyph: '📋', name: 'Clipboard', tags: 'paste copy list' },
	{ glyph: '📊', name: 'Bar Chart', tags: 'stats analytics graph metrics' },
	{ glyph: '📈', name: 'Chart Increasing', tags: 'growth stonks up metrics' },
	{ glyph: '📉', name: 'Chart Decreasing', tags: 'down drop decline' },
	{ glyph: '📅', name: 'Calendar', tags: 'date schedule meeting event' },
	{ glyph: '⏰', name: 'Alarm Clock', tags: 'time wake timer' },
	{ glyph: '⏱️', name: 'Stopwatch', tags: 'timer speed benchmark' },
	{ glyph: '⏳', name: 'Hourglass', tags: 'wait loading time' },
	{ glyph: '🔍', name: 'Magnifying Glass', tags: 'search find lookup zoom' },
	{ glyph: '🔗', name: 'Link', tags: 'url chain hyper' },
	{ glyph: '📧', name: 'E-Mail', tags: 'mail inbox message' },
	{ glyph: '💬', name: 'Speech Balloon', tags: 'chat message comment' },
	{ glyph: '🗑️', name: 'Wastebasket', tags: 'trash delete remove bin' },
	// Media & Creative
	{ glyph: '🎵', name: 'Musical Note', tags: 'music song audio' },
	{ glyph: '🎶', name: 'Musical Notes', tags: 'music melody song' },
	{ glyph: '🎧', name: 'Headphone', tags: 'audio listen music' },
	{ glyph: '🎤', name: 'Microphone', tags: 'mic voice record podcast' },
	{ glyph: '🔊', name: 'Speaker High Volume', tags: 'sound loud audio' },
	{ glyph: '🔇', name: 'Muted Speaker', tags: 'silent mute audio' },
	{ glyph: '🎬', name: 'Clapper Board', tags: 'movie film video' },
	{ glyph: '📸', name: 'Camera with Flash', tags: 'photo screenshot snap' },
	{ glyph: '🎨', name: 'Artist Palette', tags: 'design color theme paint' },
	{ glyph: '🎮', name: 'Video Game', tags: 'controller gaming play' },
	// Nature, Weather & Food
	{ glyph: '☀️', name: 'Sun', tags: 'sunny day bright weather' },
	{ glyph: '🌤️', name: 'Sun Behind Small Cloud', tags: 'partly cloudy weather' },
	{ glyph: '☁️', name: 'Cloud', tags: 'cloudy weather' },
	{ glyph: '🌧️', name: 'Cloud with Rain', tags: 'rain weather storm' },
	{ glyph: '⛈️', name: 'Cloud with Lightning and Rain', tags: 'thunderstorm weather' },
	{ glyph: '❄️', name: 'Snowflake', tags: 'snow winter cold' },
	{ glyph: '🌙', name: 'Crescent Moon', tags: 'night sleep dark mode' },
	{ glyph: '🌈', name: 'Rainbow', tags: 'color pride weather' },
	{ glyph: '🌍', name: 'Globe Europe-Africa', tags: 'earth world planet' },
	{ glyph: '🌱', name: 'Seedling', tags: 'plant grow green spring' },
	{ glyph: '🌲', name: 'Evergreen Tree', tags: 'forest nature pine' },
	{ glyph: '🌸', name: 'Cherry Blossom', tags: 'flower sakura spring' },
	{ glyph: '🐱', name: 'Cat Face', tags: 'kitty pet animal' },
	{ glyph: '🐶', name: 'Dog Face', tags: 'puppy pet animal' },
	{ glyph: '🦊', name: 'Fox', tags: 'animal firefox' },
	{ glyph: '🐧', name: 'Penguin', tags: 'linux tux animal' },
	{ glyph: '🦀', name: 'Crab', tags: 'rust ferris animal' },
	{ glyph: '🐍', name: 'Snake', tags: 'python animal' },
	{ glyph: '☕', name: 'Hot Beverage', tags: 'coffee tea cafe break' },
	{ glyph: '🍵', name: 'Teacup', tags: 'tea matcha green' },
	{ glyph: '🍕', name: 'Pizza', tags: 'food slice lunch' },
	{ glyph: '🍔', name: 'Hamburger', tags: 'burger food lunch' },
	{ glyph: '🍣', name: 'Sushi', tags: 'food japanese' },
	{ glyph: '🍜', name: 'Steaming Bowl', tags: 'ramen noodles soup' },
	{ glyph: '🍰', name: 'Shortcake', tags: 'cake dessert birthday' },
	{ glyph: '🍎', name: 'Red Apple', tags: 'fruit food' },
	// Arrows, Math & Typography
	{ glyph: '→', name: 'Right Arrow', tags: 'arrow next right' },
	{ glyph: '←', name: 'Left Arrow', tags: 'arrow back left' },
	{ glyph: '↑', name: 'Up Arrow', tags: 'arrow up' },
	{ glyph: '↓', name: 'Down Arrow', tags: 'arrow down' },
	{ glyph: '↔', name: 'Left Right Arrow', tags: 'arrow bidirectional' },
	{ glyph: '⇒', name: 'Double Right Arrow', tags: 'implies arrow fat' },
	{ glyph: '✓', name: 'Check Mark', tags: 'check tick ok' },
	{ glyph: '✗', name: 'Ballot X', tags: 'cross fail x' },
	{ glyph: '•', name: 'Bullet', tags: 'dot list point' },
	{ glyph: '—', name: 'Em Dash', tags: 'dash typography' },
	{ glyph: '…', name: 'Horizontal Ellipsis', tags: 'dots more' },
	{ glyph: '±', name: 'Plus-Minus Sign', tags: 'math approx' },
	{ glyph: '×', name: 'Multiplication Sign', tags: 'math times multiply' },
	{ glyph: '÷', name: 'Division Sign', tags: 'math divide' },
	{ glyph: '≠', name: 'Not Equal To', tags: 'math compare' },
	{ glyph: '≤', name: 'Less-Than or Equal To', tags: 'math compare' },
	{ glyph: '≥', name: 'Greater-Than or Equal To', tags: 'math compare' },
	{ glyph: '≈', name: 'Almost Equal To', tags: 'math approx' },
	{ glyph: '∞', name: 'Infinity', tags: 'math forever loop' },
	{ glyph: '°', name: 'Degree Sign', tags: 'temp angle math' },
	{ glyph: 'µ', name: 'Micro Sign', tags: 'mu unit math' },
	{ glyph: 'λ', name: 'Greek Small Letter Lambda', tags: 'lambda functional math' },
	{ glyph: 'π', name: 'Greek Small Letter Pi', tags: 'pi math circle' },
	{ glyph: '∑', name: 'N-Ary Summation', tags: 'sigma sum math' },
	{ glyph: '⌘', name: 'Command Key', tags: 'cmd super meta key' },
	{ glyph: '⌥', name: 'Option Key', tags: 'alt key' },
	{ glyph: '⇧', name: 'Shift Key', tags: 'shift key' },
	{ glyph: '⏎', name: 'Return Symbol', tags: 'enter newline key' },
	// NerdFont Symbols (nf-dev / nf-fa / nf-md)
	{ glyph: '\uf17c', name: 'NerdFont Linux', tags: 'nf linux tux os' },
	{ glyph: '\uf303', name: 'NerdFont Arch Linux', tags: 'nf arch linux distro' },
	{ glyph: '\uf30a', name: 'NerdFont Fedora', tags: 'nf fedora linux distro' },
	{ glyph: '\uf31b', name: 'NerdFont Ubuntu', tags: 'nf ubuntu linux distro' },
	{ glyph: '\uf313', name: 'NerdFont NixOS', tags: 'nf nix nixos linux' },
	{ glyph: '\ue7a8', name: 'NerdFont Rust', tags: 'nf rust cargo dev' },
	{ glyph: '\ue628', name: 'NerdFont TypeScript', tags: 'nf ts typescript js dev' },
	{ glyph: '\ue73c', name: 'NerdFont Python', tags: 'nf py python dev' },
	{ glyph: '\ue627', name: 'NerdFont Go', tags: 'nf golang go dev' },
	{ glyph: '\ue702', name: 'NerdFont Git', tags: 'nf git branch commit' },
	{ glyph: '\uf408', name: 'NerdFont GitHub', tags: 'nf github repo git' },
	{ glyph: '\uf308', name: 'NerdFont Docker', tags: 'nf docker container' },
	{ glyph: '\ue62b', name: 'NerdFont Neovim', tags: 'nf nvim vim editor' },
	{ glyph: '\uf120', name: 'NerdFont Terminal', tags: 'nf terminal shell bash' },
	{ glyph: '\uf1eb', name: 'NerdFont Wi-Fi', tags: 'nf wifi network wireless' },
	{ glyph: '\uf293', name: 'NerdFont Bluetooth', tags: 'nf bluetooth bt' },
	{ glyph: '\uf240', name: 'NerdFont Battery Full', tags: 'nf battery power' },
	{ glyph: '\uf028', name: 'NerdFont Volume High', tags: 'nf audio speaker volume' },
	{ glyph: '\uf023', name: 'NerdFont Lock', tags: 'nf lock security' },
	{ glyph: '\uf011', name: 'NerdFont Power', tags: 'nf power shutdown' },
	{ glyph: '\uf013', name: 'NerdFont Settings Gear', tags: 'nf gear config settings' },
	{ glyph: '\uf002', name: 'NerdFont Search', tags: 'nf search find' },
	{ glyph: '\uf07c', name: 'NerdFont Folder Open', tags: 'nf folder dir files' },
	{ glyph: '\uf0e7', name: 'NerdFont Bolt', tags: 'nf lightning fast power' }
];

// =============================================================================
// Indexed Desktop App & GNOME SearchProvider2 Types
// =============================================================================

export interface DesktopAppAction {
	readonly id: string;
	readonly label: string;
	activate(): void;
}

export interface LauncherSearchResult extends SearchResult {
	readonly actions?: readonly DesktopAppAction[];
	readonly imagePath?: string;
}

interface IndexedDesktopApp {
	id: string;
	name: string;
	description: string;
	executable: string;
	keywords: string;
	iconName?: string;
	appInfo: any;
	desktopActions: readonly { id: string; label: string }[];
}

interface PersistedLauncherFrecency {
	counts: Record<string, number>;
}

interface GnomeSearchManifest {
	desktopId: string;
	busName: string;
	objectPath: string;
	defaultDisabled: boolean;
}

function parseSimpleIni(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) {
			continue;
		}
		const eq = trimmed.indexOf('=');
		if (eq > 0) {
			out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
		}
	}
	return out;
}

function listIniFilesInDir(dirPath: string): string[] {
	const Gio = getGI('Gio', '2.0');
	if (Gio?.File) {
		try {
			const dir = Gio.File.new_for_path(dirPath);
			if (!dir.query_exists(null)) return [];
			const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
			const out: string[] = [];
			while (true) {
				const info = enumerator.next_file(null);
				if (!info) break;
				const name = String(info.get_name() ?? '');
				if (name.endsWith('.ini')) out.push(`${dirPath}/${name}`);
			}
			enumerator.close(null);
			return out;
		} catch {
			return [];
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			return fs
				.readdirSync(dirPath)
				.filter((f) => f.endsWith('.ini'))
				.map((f) => `${dirPath}/${f}`);
		} catch {
			return [];
		}
	}
	return [];
}

function callSessionDbusCancellable<T = any>(
	busName: string,
	objectPath: string,
	iface: string,
	method: string,
	signature: string,
	args: readonly unknown[],
	cancellable: any,
	timeoutMs = GNOME_SEARCH_TIMEOUT_MS
): Promise<T | null> {
	const conn = getDbusConnection('session');
	const Gio = getGI('Gio', '2.0');
	if (!conn || !Gio) return Promise.resolve(null);

	return new Promise((resolve) => {
		try {
			conn.call(
				busName,
				objectPath,
				iface,
				method,
				packVariant(signature, args),
				null,
				Gio.DBusCallFlags?.NONE ?? 0,
				timeoutMs,
				cancellable,
				(source: any, res: any) => {
					try {
						const reply = source.call_finish(res);
						const unpacked = unpackVariant(reply);
						resolve((Array.isArray(unpacked) && unpacked.length === 1 ? unpacked[0] : unpacked) as T);
					} catch {
						resolve(null);
					}
				}
			);
		} catch {
			resolve(null);
		}
	});
}

// =============================================================================
// Unified Launcher Backend Implementation
// =============================================================================

class UnifiedLauncher implements LauncherService {
	readonly id = 'unified';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext<any>;
	#started = false;
	#providers = new Map<string, SearchProvider>();
	#builtinUnsubscribes: Unsubscribe[] = [];

	#apps: IndexedDesktopApp[] = [];
	#appUsageBoost = new Map<string, number>();
	#frecencyStore: ReturnType<typeof createShellStore<PersistedLauncherFrecency>> | null = null;
	#appMonitors: Array<{ monitor: any; signalId: number }> = [];
	#reindexTimer: ReturnType<typeof setTimeout> | null = null;

	#gnomeProviders: GnomeSearchManifest[] = [];
	#enableGnomeSearch: boolean;
	#externalCmd: string | null;

	// Per-keystroke cancellation tracking
	#querySeq = 0;
	#activeCancellable: any = null;

	constructor(ctx: ModuleContext<any>) {
		this.#ctx = ctx;
		const cfg = (ctx.config ?? {}) as Record<string, unknown>;
		this.#enableGnomeSearch = cfg.gnomeSearch !== false && cfg['gnome-search'] !== false;
		const rawExt = cfg.externalCommand ?? cfg.external ?? cfg.command;
		const extRaw = Array.isArray(rawExt)
			? rawExt.map(String).join(' ').trim()
			: String(rawExt ?? '').trim();
		this.#externalCmd = extRaw || null;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		this.#loadFrecency();
		this.#reindexApps();
		this.#watchApplicationDirs();

		if (this.#enableGnomeSearch) {
			this.#discoverGnomeSearchProviders();
		}

		this.#registerBuiltinProviders();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		this.#querySeq++;
		if (this.#activeCancellable) {
			try {
				this.#activeCancellable.cancel();
			} catch {
				// ignore
			}
			this.#activeCancellable = null;
		}

		if (this.#reindexTimer !== null) {
			clearTimeout(this.#reindexTimer);
			this.#reindexTimer = null;
		}

		for (const entry of this.#appMonitors) {
			try {
				entry.monitor.disconnect(entry.signalId);
				entry.monitor.cancel();
			} catch {
				// ignore
			}
		}
		this.#appMonitors = [];

		for (const unsub of this.#builtinUnsubscribes) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#builtinUnsubscribes = [];
		this.#providers.clear();
		this.#apps = [];
		this.#gnomeProviders = [];
		if (this.#frecencyStore) {
			try {
				this.#frecencyStore.destroy();
			} catch {
				// ignore
			}
			this.#frecencyStore = null;
		}
	}

	#loadFrecency(): void {
		try {
			this.#frecencyStore = createShellStore<PersistedLauncherFrecency>(
				'launcher_frecency.json',
				{ counts: {} },
				{ debounceMs: 250 }
			);
			const saved = this.#frecencyStore.current?.counts;
			if (saved && typeof saved === 'object') {
				for (const [id, rawCount] of Object.entries(saved)) {
					const n = Number(rawCount);
					if (id && Number.isFinite(n) && n > 0) {
						this.#appUsageBoost.set(id, Math.round(n));
					}
				}
			}
		} catch {
			this.#frecencyStore = null;
		}
	}

	#recordAppUsage(appId: string): void {
		if (!appId) return;
		this.#appUsageBoost.set(appId, (this.#appUsageBoost.get(appId) ?? 0) + 1);
		if (!this.#frecencyStore) return;
		try {
			const entries = [...this.#appUsageBoost.entries()]
				.sort((a, b) => b[1] - a[1])
				.slice(0, 256);
			const counts: Record<string, number> = {};
			for (const [k, v] of entries) counts[k] = v;
			this.#frecencyStore.set({ counts });
		} catch {
			// ignore persistence error
		}
	}

	registerProvider(provider: SearchProvider): Unsubscribe {
		this.#providers.set(provider.id, provider);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			if (this.#providers.get(provider.id) === provider) {
				this.#providers.delete(provider.id);
			}
		};
	}

	/** Optional helper to open the configured external launcher (`vicinae` / `fuzzel`). */
	async openExternal(): Promise<boolean> {
		if (!this.#externalCmd) return false;
		const parts = this.#externalCmd.split(/\s+/).filter(Boolean);
		if (parts.length === 0) return false;
		const bin = findProgramInPathSync(parts[0]);
		if (!bin) return false;
		if (spawnInAppScope('external-launcher', [bin, ...parts.slice(1)])) {
			return true;
		}
		try {
			await execAsync([bin, ...parts.slice(1)]);
			return true;
		} catch {
			return false;
		}
	}

	#reindexApps(): void {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.AppInfo?.get_all) {
			this.#apps = [];
			return;
		}

		try {
			const all = Gio.AppInfo.get_all() as any[];
			const indexed: IndexedDesktopApp[] = [];
			const seen = new Set<string>();

			for (const info of all) {
				try {
					if (typeof info.should_show === 'function' && !info.should_show()) continue;
					const id = String(info.get_id?.() ?? '').trim();
					const name = String(info.get_display_name?.() ?? info.get_name?.() ?? '').trim();
					if (!name) continue;
					const key = id || name.toLowerCase();
					if (seen.has(key)) continue;
					seen.add(key);

					const description = String(info.get_description?.() ?? '').trim();
					const executable = String(info.get_executable?.() ?? '').trim();
					let keywords = '';
					if (typeof info.get_keywords === 'function') {
						const kws = info.get_keywords();
						if (Array.isArray(kws)) keywords = kws.map(String).join(' ');
					}
					let iconName: string | undefined;
					try {
						const gicon = info.get_icon?.();
						const iconStr = gicon?.to_string?.();
						if (typeof iconStr === 'string' && iconStr.trim()) {
							iconName = iconStr.trim();
						}
					} catch {
						// ignore
					}

					const desktopActions: Array<{ id: string; label: string }> = [];
					try {
						if (typeof info.list_actions === 'function') {
							const rawActions = info.list_actions();
							if (Array.isArray(rawActions)) {
								for (const rawId of rawActions) {
									const actId = String(rawId ?? '').trim();
									if (!actId) continue;
									const actLabel =
										String(
											(typeof info.get_action_name === 'function'
												? info.get_action_name(actId)
												: actId) ?? actId
										).trim() || actId;
									desktopActions.push({ id: actId, label: actLabel });
								}
							}
						}
					} catch {
						// ignore non-DesktopAppInfo
					}

					indexed.push({
						id: key,
						name,
						description,
						executable,
						keywords,
						iconName,
						appInfo: info,
						desktopActions
					});
				} catch {
					// skip broken desktop file
				}
			}
			indexed.sort((a, b) => a.name.localeCompare(b.name));
			this.#apps = indexed;
		} catch {
			this.#apps = [];
		}
	}

	#watchApplicationDirs(): void {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.File) return;

		const home = getHomeDir();
		const dirs = [
			'/usr/share/applications',
			'/usr/local/share/applications',
			`${home}/.local/share/applications`,
			'/var/lib/flatpak/exports/share/applications',
			`${home}/.local/share/flatpak/exports/share/applications`
		];

		for (const dirPath of dirs) {
			try {
				const dir = Gio.File.new_for_path(dirPath);
				if (!dir.query_exists(null)) continue;
				const monitor = dir.monitor_directory(Gio.FileMonitorFlags?.NONE ?? 0, null);
				const signalId = monitor.connect('changed', () => {
					if (!this.#started) return;
					if (this.#reindexTimer !== null) clearTimeout(this.#reindexTimer);
					this.#reindexTimer = setTimeout(() => {
						this.#reindexTimer = null;
						if (this.#started) this.#reindexApps();
					}, 400);
				});
				this.#appMonitors.push({ monitor, signalId });
			} catch {
				// directory unwatched
			}
		}
	}

	#discoverGnomeSearchProviders(): void {
		const home = getHomeDir();
		const dirs = [
			'/usr/share/gnome-shell/search-providers',
			`${home}/.local/share/gnome-shell/search-providers`
		];

		const manifests: GnomeSearchManifest[] = [];
		const seenBus = new Set<string>();

		for (const dir of dirs) {
			for (const filePath of listIniFilesInDir(dir)) {
				const raw = readTextFileSync(filePath);
				if (!raw) continue;
				const kv = parseSimpleIni(raw);
				const busName = kv.BusName ?? '';
				const objectPath = kv.ObjectPath ?? '';
				const desktopId = kv.DesktopId ?? '';
				const version = Number(kv.Version ?? 2);
				const defaultDisabled = kv.DefaultDisabled?.toLowerCase() === 'true';
				if (!busName || !objectPath || version !== 2 || defaultDisabled) continue;
				if (seenBus.has(`${busName}:${objectPath}`)) continue;
				seenBus.add(`${busName}:${objectPath}`);
				manifests.push({ desktopId, busName, objectPath, defaultDisabled });
			}
		}

		this.#gnomeProviders = manifests;
	}

	#registerBuiltinProviders(): void {
		const add = (p: SearchProvider) => {
			this.#builtinUnsubscribes.push(this.registerProvider(p));
		};

		// 1. Desktop Applications
		add({
			id: 'apps',
			name: 'Applications',
			categories: ['app'],
			priority: 90,
			search: (text) => {
				const q = text.trim();
				const buildActions = (app: IndexedDesktopApp): readonly DesktopAppAction[] | undefined =>
					app.desktopActions.length > 0
						? app.desktopActions.map((act) => ({
								id: act.id,
								label: act.label,
								activate: () => this.#launchAppAction(app, act.id)
							}))
						: undefined;

				if (!q) {
					const ranked = [...this.#apps].sort(
						(a, b) =>
							(this.#appUsageBoost.get(b.id) ?? 0) - (this.#appUsageBoost.get(a.id) ?? 0) ||
							a.name.localeCompare(b.name)
					);
					return ranked.slice(0, 16).map((app, i): LauncherSearchResult => ({
						id: `app:${app.id}`,
						provider: 'apps',
						title: app.name,
						subtitle: app.description || app.executable || undefined,
						icon: app.iconName,
						score: 500 + (this.#appUsageBoost.get(app.id) ?? 0) * 20 - i,
						category: 'app' as const,
						actions: buildActions(app),
						activate: () => this.#launchApp(app)
					}));
				}

				const out: LauncherSearchResult[] = [];
				for (const app of this.#apps) {
					const nameScore = fuzzyScore(q, app.name);
					const execScore = app.executable ? Math.round(fuzzyScore(q, app.executable) * 0.85) : 0;
					const kwScore = app.keywords ? Math.round(fuzzyScore(q, app.keywords) * 0.78) : 0;
					const descScore = app.description ? Math.round(fuzzyScore(q, app.description) * 0.6) : 0;
					const best = Math.max(nameScore, execScore, kwScore, descScore);
					if (best <= 0) continue;

					const boost = Math.min(120, (this.#appUsageBoost.get(app.id) ?? 0) * 15);
					out.push({
						id: `app:${app.id}`,
						provider: 'apps',
						title: app.name,
						subtitle: app.description || app.executable || undefined,
						icon: app.iconName,
						score: best + boost,
						category: 'app',
						actions: buildActions(app),
						activate: () => this.#launchApp(app)
					});
				}
				return out;
			}
		});

		// 2. Safe Calculator & Unit Converter (ZERO eval()!)
		add({
			id: 'calc',
			name: 'Calculator',
			categories: ['calc'],
			priority: 100,
			search: (text) => {
				const evalRes = evaluateMathOrUnit(text);
				if (!evalRes) return [];
				return [
					{
						id: `calc:${evalRes.result}`,
						provider: 'calc',
						title: evalRes.result,
						subtitle: `${evalRes.expression} — Press Enter to copy`,
						copyValue: evalRes.result,
						icon: 'accessories-calculator',
						score: 1200,
						category: 'calc',
						activate: () => {
							copyToClipboard(evalRes.result);
						}
					}
				];
			}
		});

		// 3. Open Windows & Workspaces (via optional 'compositor' provider)
		add({
			id: 'windows',
			name: 'Open Windows',
			categories: ['window'],
			priority: 85,
			search: (text, category) => {
				const comp = this.#ctx.useOptional<CompositorContract>('compositor');
				if (!comp) return [];
				const trimmed = text.trim();
				const wsPrefix = /^(?:ws:|workspace\s+)/i.test(trimmed);
				const winPrefix = /^(?:w|win):/i.test(trimmed);
				const q = wsPrefix
					? trimmed.replace(/^(?:ws:|workspace\s+)/i, '').trim()
					: winPrefix
						? trimmed.replace(/^(?:w|win):/i, '').trim()
						: trimmed;
				const out: LauncherSearchResult[] = [];
				const wsById = new Map((comp.workspaces ?? []).map((ws) => [ws.id, ws]));

				// Direct workspace jump ("ws:2", "ws:dock", "workspace 3")
				if (wsPrefix && Array.isArray(comp.workspaces)) {
					for (const ws of comp.workspaces) {
						const wsTitle = ws.name ? `Workspace ${ws.idx}: ${ws.name}` : `Workspace ${ws.idx}`;
						const hay = `${ws.idx} ${ws.name ?? ''} ${ws.output ?? ''}`;
						const score = !q ? (ws.focused ? 960 : 900 - ws.idx) : fuzzyScore(q, hay);
						if (q && score <= 0) continue;
						out.push({
							id: `ws:${ws.id}`,
							provider: 'windows',
							title: wsTitle,
							subtitle: ws.output
								? `${ws.output}${ws.focused ? ' · Active' : ''}`
								: ws.focused
									? 'Active workspace'
									: 'Switch workspace',
							icon: 'view-grid',
							score: q ? score + 220 : score,
							category: 'window',
							activate: () => comp.focusWorkspace(ws.name || ws.idx)
						});
					}
					return out;
				}

				if (!Array.isArray(comp.windows) || comp.windows.length === 0) return [];
				for (const win of comp.windows) {
					const label = win.title || win.appId || `Window ${win.id}`;
					let score: number;
					if (!q) {
						if (!winPrefix && category !== 'window') continue;
						score = win.focused ? 780 : 700;
					} else {
						const titleScore = fuzzyScore(q, win.title);
						const appScore = Math.round(fuzzyScore(q, win.appId) * 0.9);
						score = Math.max(titleScore, appScore);
						if (score <= 0) continue;
						score = winPrefix ? score + 160 : Math.round(score * 0.96);
					}
					const ws = win.workspaceId !== null ? wsById.get(win.workspaceId) : undefined;
					const wsTag = ws ? (ws.name ? ws.name : `WS ${ws.idx}`) : undefined;
					const subParts = [win.appId, wsTag, win.output].filter(Boolean);
					out.push({
						id: `win:${win.id}`,
						provider: 'windows',
						title: label,
						subtitle: subParts.length > 0 ? subParts.join(' · ') : undefined,
						copyValue: win.title || win.appId,
						icon: win.appId || 'window',
						score,
						category: 'window',
						actions: [
							{
								id: `win-float:${win.id}`,
								label: win.floating ? 'Tile Window' : 'Toggle Floating',
								activate: () => comp.toggleWindowFloating(win.id)
							},
							{
								id: `win-fs:${win.id}`,
								label: win.fullscreen ? 'Exit Fullscreen' : 'Toggle Fullscreen',
								activate: () => comp.toggleWindowFullscreen(win.id)
							},
							{
								id: `win-close:${win.id}`,
								label: 'Close Window',
								activate: () => comp.closeWindow(win.id)
							}
						],
						activate: () => comp.focusWindow(win.id)
					});
				}
				return out;
			}
		});

		// 4. Clipboard History (via optional 'clipboard' provider)
		add({
			id: 'clipboard',
			name: 'Clipboard',
			categories: ['clipboard'],
			priority: 70,
			search: (text, category) => {
				const clip = this.#ctx.useOptional<ClipboardContract>('clipboard');
				if (!clip || !Array.isArray(clip.entries) || clip.entries.length === 0) return [];

				const trimmed = text.trim();
				const explicitPrefix = /^(?:cb|clip):/i.test(trimmed);
				const queryBody = explicitPrefix ? trimmed.replace(/^(?:cb|clip):/i, '').trim() : trimmed;

				if (!explicitPrefix && category !== 'clipboard' && queryBody.length < 2) {
					return [];
				}

				const out: SearchResult[] = [];
				for (let i = 0; i < clip.entries.length; i++) {
					const entry = clip.entries[i];
					const hay = entry.preview || entry.text || entry.mime;
					let score: number;
					if (!queryBody) {
						score = (entry.pinned ? 820 : 700) - i;
					} else {
						const s = fuzzyScore(queryBody, hay);
						if (s <= 0) continue;
						score = explicitPrefix || category === 'clipboard' ? s + 100 : Math.round(s * 0.72);
					}
					const imgPath =
						entry.kind === 'image' && typeof entry.imagePath === 'string' && entry.imagePath.trim()
							? entry.imagePath.trim()
							: undefined;
					const clipItem: LauncherSearchResult = {
						id: `clip:${entry.id}`,
						provider: 'clipboard',
						title: entry.preview || (entry.kind === 'image' ? 'Image' : 'Clipboard Entry'),
						subtitle: entry.pinned ? `Pinned · ${entry.mime}` : entry.mime,
						copyValue: entry.text || entry.preview,
						icon: imgPath ?? (entry.kind === 'image' ? 'image-x-generic' : 'edit-paste'),
						imagePath: imgPath,
						score,
						category: 'clipboard',
						actions: [
							{
								id: `clip-pin:${entry.id}`,
								label: entry.pinned ? 'Unpin Entry' : 'Pin Entry',
								activate: () => clip.togglePin(entry.id)
							},
							{
								id: `clip-rm:${entry.id}`,
								label: 'Delete Entry',
								activate: () => clip.remove(entry.id)
							}
						],
						activate: () => clip.select(entry.id)
					};
					out.push(clipItem);
				}
				return out.slice(0, 12);
			}
		});

		// 5. Curated 200+ Emoji & NerdFont Quick Search
		add({
			id: 'emoji',
			name: 'Emoji & Symbols',
			categories: ['emoji'],
			priority: 65,
			search: (text, category) => {
				const trimmed = text.trim();
				const explicitPrefix = /^(?::|emoji:|icon:|nf:)/i.test(trimmed);
				const q = explicitPrefix ? trimmed.replace(/^(?::|emoji:|icon:|nf:)/i, '').trim() : trimmed;

				if (!explicitPrefix && category !== 'emoji' && q.length < 2) {
					return [];
				}

				const out: SearchResult[] = [];
				for (let i = 0; i < EMOJI_AND_SYMBOLS.length; i++) {
					const item = EMOJI_AND_SYMBOLS[i];
					let score: number;
					if (!q) {
						score = 600 - i;
					} else {
						const nameScore = fuzzyScore(q, item.name);
						const tagScore = Math.round(fuzzyScore(q, item.tags) * 0.92);
						const best = Math.max(nameScore, tagScore);
						if (best <= 0) continue;
						score = explicitPrefix || category === 'emoji' ? best + 120 : Math.round(best * 0.65);
					}
					out.push({
						id: `emoji:${i}:${item.name}`,
						provider: 'emoji',
						title: `${item.glyph}  ${item.name}`,
						subtitle: 'Copy to clipboard',
						icon: item.glyph,
						score,
						category: 'emoji',
						activate: () => {
							copyToClipboard(item.glyph);
						}
					});
				}
				return out.sort((a, b) => b.score - a.score).slice(0, 20);
			}
		});

		// 6. Shell Actions (plus optional external launcher bridge)
		add({
			id: 'actions',
			name: 'Shell Actions',
			categories: ['action'],
			priority: 80,
			search: (text, category) => {
				const q = text.trim();
				const actions = this.#buildShellActions();
				const out: SearchResult[] = [];

				for (let i = 0; i < actions.length; i++) {
					const act = actions[i];
					let score: number;
					if (!q) {
						if (category !== 'action') continue;
						score = 680 - i;
					} else {
						const titleScore = fuzzyScore(q, act.title);
						const kwScore = Math.round(fuzzyScore(q, act.keywords) * 0.88);
						const best = Math.max(titleScore, kwScore);
						if (best <= 0) continue;
						score = best;
					}
					out.push({
						id: `action:${act.id}`,
						provider: 'actions',
						title: act.title,
						subtitle: act.subtitle,
						icon: act.icon,
						score,
						category: 'action',
						activate: act.run
					});
				}
				return out;
			}
		});
	}

	#launchApp(app: IndexedDesktopApp): void {
		this.#recordAppUsage(app.id);
		if (launchDesktopAppInScope(app.id, app.appInfo)) {
			return;
		}
		if (app.executable && spawnInAppScope(app.id, [app.executable])) {
			return;
		}
		try {
			const Gdk = getGI('Gdk', '4.0');
			const launchCtx = Gdk?.Display?.get_default?.()?.get_app_launch_context?.() ?? null;
			app.appInfo.launch([], launchCtx);
		} catch {
			if (app.executable) {
				void execAsync([app.executable]).catch(() => {});
			}
		}
	}

	#launchAppAction(app: IndexedDesktopApp, actionId: string): void {
		this.#recordAppUsage(app.id);
		if (launchDesktopActionInScope(app.id, app.appInfo, actionId)) {
			return;
		}
		try {
			if (typeof app.appInfo?.launch_action === 'function') {
				const Gdk = getGI('Gdk', '4.0');
				const launchCtx = Gdk?.Display?.get_default?.()?.get_app_launch_context?.() ?? null;
				app.appInfo.launch_action(actionId, launchCtx);
				return;
			}
		} catch {
			// Fall back to default launch
		}
		this.#launchApp(app);
	}

	#buildShellActions(): Array<{
		id: string;
		title: string;
		subtitle: string;
		icon: string;
		keywords: string;
		run: () => void | Promise<void>;
	}> {
		const session = this.#ctx.useOptional<SessionContract>('session');
		const comp = this.#ctx.useOptional<CompositorContract>('compositor');
		const notifs = this.#ctx.useOptional<NotificationsContract>('notifications');
		const nightLight = this.#ctx.useOptional<NightLightContract>('night-light');
		const net = this.#ctx.useOptional<NetworkContract>('network');

		const list: Array<{
			id: string;
			title: string;
			subtitle: string;
			icon: string;
			keywords: string;
			run: () => void | Promise<void>;
		}> = [
			{
				id: 'lock',
				title: 'Lock Session',
				subtitle: 'Engage Wayland session lockscreen',
				icon: 'system-lock-screen',
				keywords: 'lock screen sleep secure',
				run: () => {
					this.#ctx.emit('lock:engage');
				}
			},
			{
				id: 'suspend',
				title: 'Suspend',
				subtitle: 'Put the computer to sleep',
				icon: 'system-suspend',
				keywords: 'suspend sleep standby',
				run: () => session?.suspend()
			},
			{
				id: 'reboot',
				title: 'Reboot',
				subtitle: 'Restart the system',
				icon: 'system-reboot',
				keywords: 'reboot restart power',
				run: () => session?.reboot()
			},
			{
				id: 'poweroff',
				title: 'Power Off',
				subtitle: 'Shut down the computer',
				icon: 'system-shutdown',
				keywords: 'power off shutdown halt',
				run: () => session?.powerOff()
			},
			{
				id: 'toggle-dnd',
				title: notifs?.dnd ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb',
				subtitle: 'Toggle desktop notification popups',
				icon: 'notifications-disabled',
				keywords: 'dnd do not disturb mute notifications quiet focus',
				run: () => notifs?.setDnd(!notifs.dnd)
			},
			{
				id: 'toggle-night-light',
				title: nightLight?.enabled ? 'Disable Night Light' : 'Enable Night Light',
				subtitle: 'Toggle warm display color temperature',
				icon: 'night-light',
				keywords: 'night light blue filter gamma temperature warm redshift',
				run: () => nightLight?.setEnabled(!nightLight.enabled)
			},
			{
				id: 'switch-theme',
				title: 'Switch Theme',
				subtitle: 'Cycle shell color scheme / aesthetic skin',
				icon: 'preferences-desktop-theme',
				keywords: 'theme dark light style skin color appearance',
				run: () => {
					this.#ctx.emit('shell:switch-theme');
				}
			},
			{
				id: 'screenshot',
				title: 'Screenshot',
				subtitle: 'Capture screen or region',
				icon: 'applets-screenshooter',
				keywords: 'screenshot capture snip screen region',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'screenshot', scope: 'region' });
				}
			},
			{
				id: 'screen-record',
				title: 'Record Screen',
				subtitle: 'Start screen or region recording',
				icon: 'camera-video',
				keywords: 'record video screencast capture screen',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'record', scope: 'region' });
				}
			},
			{
				id: 'capture-ocr',
				title: 'OCR Text Capture',
				subtitle: 'Extract text from a screen region to clipboard',
				icon: 'accessories-text-editor',
				keywords: 'ocr extract text scan copy screenshot',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'ocr', scope: 'region' });
				}
			},
			{
				id: 'capture-lens',
				title: 'Visual Lens',
				subtitle: 'Search or inspect a selected screen region',
				icon: 'system-search',
				keywords: 'lens visual search image inspect capture',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'lens', scope: 'region' });
				}
			},
			{
				id: 'color-picker',
				title: 'Color Picker',
				subtitle: 'Sample pixel color from screen',
				icon: 'color-select',
				keywords: 'color picker eyedropper hex rgb sample',
				run: () => {
					this.#ctx.emit('color-picker:pick');
				}
			},
			{
				id: 'settings',
				title: 'Shell Settings',
				subtitle: 'Configure appearance, bar, dock, and modules',
				icon: 'preferences-system',
				keywords: 'settings preferences config shell customize',
				run: () => {
					this.#ctx.emit('host:settings-open', {});
				}
			},
			{
				id: 'wallpapers',
				title: 'Wallpapers',
				subtitle: 'Browse and switch desktop wallpapers',
				icon: 'preferences-desktop-wallpaper',
				keywords: 'wallpaper background theme photo gallery',
				run: () => {
					this.#ctx.emit('wallpaper:open');
				}
			},
			{
				id: 'next-wallpaper',
				title: 'Next Wallpaper',
				subtitle: 'Cycle to the next wallpaper in the active folder',
				icon: 'media-skip-forward',
				keywords: 'next wallpaper cycle random background',
				run: () => {
					this.#ctx.emit('wallpaper:next', {});
				}
			},
			{
				id: 'control-center',
				title: 'Control Center',
				subtitle: 'Open quick settings, Wi-Fi, Bluetooth, and audio',
				icon: 'preferences-other',
				keywords: 'control center quick settings wifi bluetooth audio',
				run: () => {
					this.#ctx.emit('bar:toggle-panel', { id: 'control-center' });
				}
			},
			{
				id: 'dashboard',
				title: 'Dashboard',
				subtitle: 'Open calendar, weather, media, and widgets',
				icon: 'x-office-calendar',
				keywords: 'dashboard calendar agenda weather widgets dash',
				run: () => {
					this.#ctx.emit('bar:toggle-panel', { id: 'dash' });
				}
			},
			{
				id: 'notifications',
				title: 'Notification Center',
				subtitle: 'Toggle notification history drawer',
				icon: 'preferences-system-notifications',
				keywords: 'notifications history alerts drawer',
				run: () => {
					this.#ctx.emit('notifications:toggle');
				}
			},
			{
				id: 'window-switcher',
				title: 'Window Switcher',
				subtitle: 'Open live-preview window switcher',
				icon: 'preferences-system-windows',
				keywords: 'window switcher alt tab open windows',
				run: () => {
					this.#ctx.emit('window-switcher:open');
				}
			},
			{
				id: 'keybinds-hud',
				title: 'Keybind Cheat Sheet',
				subtitle: 'Browse compositor and shell keyboard shortcuts',
				icon: 'input-keyboard',
				keywords: 'keybinds shortcuts hotkeys cheat sheet hud',
				run: () => {
					this.#ctx.emit('keybinds-hud:open');
				}
			},
			{
				id: 'power-menu',
				title: 'Power Menu',
				subtitle: 'Open session power actions overlay',
				icon: 'system-shutdown',
				keywords: 'power menu logout shutdown reboot suspend lock',
				run: () => {
					this.#ctx.emit('powermenu:open');
				}
			},
			{
				id: 'doctor',
				title: 'Shell Doctor',
				subtitle: 'Run environment, daemon, and security diagnostics',
				icon: 'utilities-system-monitor',
				keywords: 'doctor diagnostics health check debug status',
				run: () => {
					this.#ctx.emit('shell:doctor');
				}
			}
		];

		if (net) {
			list.push({
				id: 'airplane-mode',
				title: net.airplaneMode ? 'Disable Airplane Mode' : 'Enable Airplane Mode',
				subtitle: 'Toggle Wi-Fi and Bluetooth radios together',
				icon: 'airplane-mode',
				keywords: 'airplane flight mode radio wifi bluetooth offline',
				run: () => net.setAirplaneMode(!net.airplaneMode)
			});
		}

		if (comp?.overview) {
			list.push({
				id: 'overview',
				title: 'Toggle Workspace Overview',
				subtitle: 'Open or close compositor overview',
				icon: 'view-grid',
				keywords: 'overview workspaces windows expose',
				run: () => comp.overview?.toggle()
			});
		}

		if (this.#externalCmd) {
			list.push({
				id: 'external-launcher',
				title: `Open ${this.#externalCmd}`,
				subtitle: 'Launch configured external launcher bridge',
				icon: 'system-search',
				keywords: `external launcher ${this.#externalCmd} vicinae fuzzel`,
				run: async () => {
					await this.openExternal();
				}
			});
		}

		return list;
	}

	async #queryGnomeSearchProviders(
		text: string,
		seq: number,
		cancellable: any,
		onProviderResults?: (batch: SearchResult[]) => void
	): Promise<SearchResult[]> {
		if (!this.#enableGnomeSearch || this.#gnomeProviders.length === 0) return [];
		const terms = text.trim().split(/\s+/).filter(Boolean);
		if (terms.length === 0 || text.trim().length < 2) return [];
		if (!getDbusConnection('session')) return [];

		const perProvider = await Promise.all(
			this.#gnomeProviders.map(async (manifest): Promise<SearchResult[]> => {
				if (this.#querySeq !== seq) return [];
				const rawIds = await callSessionDbusCancellable<string[]>(
					manifest.busName,
					manifest.objectPath,
					GNOME_SEARCH_IFACE,
					'GetInitialResultSet',
					'(as)',
					[terms],
					cancellable
				);
				if (this.#querySeq !== seq || !Array.isArray(rawIds) || rawIds.length === 0) return [];

				const topIds = rawIds.slice(0, 5).map(String);
				const metas = await callSessionDbusCancellable<Array<Record<string, any>>>(
					manifest.busName,
					manifest.objectPath,
					GNOME_SEARCH_IFACE,
					'GetResultMetas',
					'(as)',
					[topIds],
					cancellable
				);
				if (this.#querySeq !== seq || !Array.isArray(metas)) return [];

				const results: SearchResult[] = [];
				for (let i = 0; i < metas.length; i++) {
					const meta = metas[i];
					if (!meta || typeof meta !== 'object') continue;
					const resultId = String(meta.id ?? topIds[i] ?? '');
					const name = String(meta.name ?? '').trim();
					if (!resultId || !name) continue;
					const description = String(meta.description ?? '').trim();
					const gicon = typeof meta.gicon === 'string' ? meta.gicon : undefined;
					const providerTag = manifest.desktopId || manifest.busName;

					results.push({
						id: `gnome:${manifest.busName}:${resultId}`,
						provider: `gnome:${providerTag}`,
						title: name,
						subtitle: description || providerTag,
						icon: gicon,
						score: 480 - i * 10,
						category: 'file',
						activate: async () => {
							const ts = Math.floor(Date.now() / 1000);
							await callSessionDbusCancellable(
								manifest.busName,
								manifest.objectPath,
								GNOME_SEARCH_IFACE,
								'ActivateResult',
								'(sasu)',
								[resultId, terms, ts],
								null,
								2000
							);
						}
					});
				}
				if (results.length > 0 && this.#querySeq === seq) {
					onProviderResults?.(results);
				}
				return results;
			})
		);

		return perProvider.flat();
	}

	#mergeResults(batches: readonly (readonly SearchResult[])[]): SearchResult[] {
		const merged: SearchResult[] = [];
		const seenIds = new Set<string>();
		for (const batch of batches) {
			for (const item of batch) {
				if (seenIds.has(item.id)) continue;
				seenIds.add(item.id);
				merged.push(item);
			}
		}
		merged.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
		return merged;
	}

	async query(
		text: string,
		category?: SearchCategory,
		onProgress?: (results: SearchResult[], complete: boolean) => void
	): Promise<SearchResult[]> {
		const seq = ++this.#querySeq;

		// Cancel any in-flight federated D-Bus search from the previous keystroke immediately
		if (this.#activeCancellable) {
			try {
				this.#activeCancellable.cancel();
			} catch {
				// ignore
			}
			this.#activeCancellable = null;
		}

		const Gio = getGI('Gio', '2.0');
		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
		this.#activeCancellable = cancellable;

		const matchingProviders = [...this.#providers.values()].filter(
			(p) => !category || p.categories.includes(category)
		);

		const providerTasks = matchingProviders.map(async (p) => {
			try {
				const res = await p.search(text, category);
				if (this.#querySeq !== seq) return [];
				const weight = (p.priority ?? 0) * 0.01;
				return res
					.filter((r) => !category || r.category === category)
					.map((r) => ({ ...r, score: r.score + weight }));
			} catch {
				return [];
			}
		});

		const shouldQueryGnome =
			this.#enableGnomeSearch &&
			this.#gnomeProviders.length > 0 &&
			text.trim().length >= 2 &&
			(!category || category === 'file' || category === 'app' || category === 'web');

		const progressiveGnomeBatches: SearchResult[][] = [];
		let localReady = false;
		let localBatches: SearchResult[][] = [];

		// Kick off async SearchProvider2 D-Bus queries in parallel WITHOUT blocking local results!
		const gnomeTask = shouldQueryGnome
			? this.#queryGnomeSearchProviders(text, seq, cancellable, (batch) => {
					if (this.#querySeq !== seq) return;
					progressiveGnomeBatches.push(batch);
					if (localReady && onProgress) {
						onProgress(this.#mergeResults([...localBatches, ...progressiveGnomeBatches]), false);
					}
				})
			: Promise.resolve<SearchResult[]>([]);

		// 1. Emit instant local results (apps, calc, windows, clipboard, emoji, actions) immediately!
		localBatches = await Promise.all(providerTasks);
		if (this.#querySeq !== seq) return [];
		localReady = true;

		const initialMerged = this.#mergeResults([...localBatches, ...progressiveGnomeBatches]);
		if (onProgress) {
			onProgress(initialMerged, !shouldQueryGnome);
		}

		if (!shouldQueryGnome) {
			if (this.#activeCancellable === cancellable) {
				this.#activeCancellable = null;
			}
			return initialMerged;
		}

		// 2. Merge async SearchProvider2 D-Bus hits progressively when they settle
		const gnomeResults = await gnomeTask;
		if (this.#querySeq !== seq) return [];
		if (this.#activeCancellable === cancellable) {
			this.#activeCancellable = null;
		}

		const finalMerged = this.#mergeResults([...localBatches, gnomeResults]);
		if (onProgress) {
			onProgress(finalMerged, true);
		}
		return finalMerged;
	}
}

/** Creates a unified sub-16ms fuzzy launcher backend bound to `ctx`. */
export function createUnifiedLauncher(ctx: ModuleContext<any>): LauncherService {
	return new UnifiedLauncher(ctx);
}
