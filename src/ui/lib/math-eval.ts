/**
 * Shared Safe Recursive-Descent Math, Base, Epoch & Unit Evaluator (`src/ui/lib/math-eval.ts`).
 *
 * Pure zero-dependency TypeScript with ZERO `eval()` / `new Function()` — runs identically
 * in GJS, bundled modules, and direct Node.js unit tests.
 */

type MathToken =
	| { type: 'num'; value: number }
	| { type: 'ident'; value: string }
	| { type: 'op'; value: string }
	| { type: 'lparen' }
	| { type: 'rparen' }
	| { type: 'comma' };

export interface PureMathOptions {
	readonly allowFunctions?: boolean;
	readonly allowImplicitMul?: boolean;
	readonly allowRadixLiterals?: boolean;
	readonly requireBinaryOp?: boolean;
}

export interface CalcEvaluation {
	result: string;
	expression: string;
}

const MATH_CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };

const MATH_FUNCS: Record<string, (...args: number[]) => number> = {
	sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs,
	sin: Math.sin, cos: Math.cos, tan: Math.tan,
	asin: Math.asin, acos: Math.acos, atan: Math.atan,
	ln: Math.log, log: Math.log10, log10: Math.log10, log2: Math.log2, exp: Math.exp,
	floor: Math.floor, ceil: Math.ceil, round: Math.round,
	pow: Math.pow, min: Math.min, max: Math.max
};

function tokenizeMath(raw: string, allowFunctions: boolean, allowRadixLiterals: boolean): MathToken[] | null {
	const src = raw.replace(/[×✕]/g, '*').replace(/÷/g, '/').replace(/[−–—]/g, '-').trim();
	if (!src) return null;

	const tokens: MathToken[] = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i]!;
		if (ch === ' ' || ch === '\t') {
			i++;
			continue;
		}
		if (ch === '(' || ch === ')') {
			tokens.push({ type: ch === '(' ? 'lparen' : 'rparen' });
			i++;
			continue;
		}
		if (ch === ',') {
			if (!allowFunctions) return null;
			tokens.push({ type: 'comma' });
			i++;
			continue;
		}
		if ('+-*/%^'.includes(ch)) {
			const isPow = ch === '*' && src[i + 1] === '*';
			tokens.push({ type: 'op', value: isPow ? '^' : ch });
			i += isPow ? 2 : 1;
			continue;
		}

		// Hex / binary / octal / decimal numbers
		const nextCh = src[i + 1] ?? '';
		if ((ch >= '0' && ch <= '9') || (ch === '.' && nextCh >= '0' && nextCh <= '9')) {
			if (allowRadixLiterals && ch === '0') {
				const pfx = nextCh.toLowerCase();
				const radix = pfx === 'x' ? 16 : pfx === 'b' ? 2 : pfx === 'o' ? 8 : 0;
				if (radix > 0) {
					const re = radix === 16 ? /[0-9a-fA-F_]/ : radix === 2 ? /[01_]/ : /[0-7_]/;
					let j = i + 2;
					while (j < src.length && re.test(src[j]!)) j++;
					const digits = src.slice(i + 2, j).replace(/_/g, '');
					if (!digits) return null;
					tokens.push({ type: 'num', value: Number.parseInt(digits, radix) });
					i = j;
					continue;
				}
			}

			let j = i;
			let hasDot = false;
			while (j < src.length && ((src[j]! >= '0' && src[j]! <= '9') || src[j] === '_' || (src[j] === '.' && !hasDot))) {
				if (src[j] === '.') hasDot = true;
				j++;
			}
			if (j < src.length && (src[j] === 'e' || src[j] === 'E')) {
				let k = j + 1;
				if (k < src.length && (src[k] === '+' || src[k] === '-')) k++;
				const expStart = k;
				while (k < src.length && src[k]! >= '0' && src[k]! <= '9') k++;
				if (k > expStart) j = k;
			}
			const num = Number(src.slice(i, j).replace(/_/g, ''));
			if (!Number.isFinite(num)) return null;
			tokens.push({ type: 'num', value: num });
			i = j;
			continue;
		}

		if (allowFunctions && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))) {
			let j = i;
			while (j < src.length && /[a-zA-Z0-9]/.test(src[j]!)) j++;
			tokens.push({ type: 'ident', value: src.slice(i, j).toLowerCase() });
			i = j;
			continue;
		}
		return null;
	}
	return tokens.length > 0 ? tokens : null;
}

/** Pure recursive-descent arithmetic evaluator (ZERO `eval()` / `new Function()`). */
export function evaluatePureMath(raw: string, opts: PureMathOptions = {}): number | null {
	const allowFunctions = opts.allowFunctions !== false;
	const allowImplicitMul = opts.allowImplicitMul !== false;
	const allowRadixLiterals = opts.allowRadixLiterals !== false;
	const requireBinaryOp = opts.requireBinaryOp === true;

	const tokens = tokenizeMath(raw, allowFunctions, allowRadixLiterals);
	if (!tokens) return null;
	const hasMathFeature =
		tokens.length > 1 ||
		(allowRadixLiterals && /^0[xbo]/i.test(raw.trim())) ||
		tokens.some((t) => t.type === 'op' || t.type === 'ident' || t.type === 'lparen');
	if (!hasMathFeature) return null;

	let pos = 0;
	let sawBinaryOp = false;
	const peek = (): MathToken | undefined => tokens[pos];
	const next = (): MathToken | undefined => tokens[pos++];

	const parseAddSub = (): number => {
		let left = parseMulDiv();
		while (true) {
			const tok = peek();
			if (tok?.type !== 'op' || (tok.value !== '+' && tok.value !== '-')) break;
			next();
			sawBinaryOp = true;
			const right = parseMulDiv();
			left = tok.value === '+' ? left + right : left - right;
		}
		return left;
	};

	const parseMulDiv = (): number => {
		let left = parsePower();
		while (true) {
			const tok = peek();
			if (tok?.type === 'op' && (tok.value === '*' || tok.value === '/' || tok.value === '%')) {
				sawBinaryOp = true;
				next();
				const right = parsePower();
				if (tok.value === '*') left *= right;
				else {
					if (right === 0) throw new Error('Division by zero');
					left = tok.value === '/' ? left / right : left % right;
				}
			} else if (allowImplicitMul && tok && (tok.type === 'lparen' || tok.type === 'ident')) {
				sawBinaryOp = true;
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
			sawBinaryOp = true;
			next();
			return Math.pow(base, parsePower());
		}
		return base;
	};

	const parseUnary = (): number => {
		const tok = peek();
		if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
			next();
			return tok.value === '-' ? -parseUnary() : parseUnary();
		}
		return parsePrimary();
	};

	const parsePrimary = (): number => {
		const tok = next();
		if (!tok) throw new Error('Unexpected end');
		if (tok.type === 'num') return tok.value;
		if (tok.type === 'lparen') {
			const val = parseAddSub();
			if (next()?.type !== 'rparen') throw new Error('Missing )');
			return val;
		}
		if (tok.type === 'ident') {
			if (tok.value in MATH_CONSTANTS) return MATH_CONSTANTS[tok.value]!;
			const fn = MATH_FUNCS[tok.value];
			if (!fn || next()?.type !== 'lparen') throw new Error(`Invalid ident: ${tok.value}`);
			const args: number[] = [];
			if (peek()?.type !== 'rparen') {
				args.push(parseAddSub());
				while (peek()?.type === 'comma') {
					next();
					args.push(parseAddSub());
				}
			}
			if (next()?.type !== 'rparen' || args.length === 0) throw new Error('Invalid args');
			return fn(...args);
		}
		throw new Error('Unexpected token');
	};

	try {
		const val = parseAddSub();
		if (pos !== tokens.length || (requireBinaryOp && !sawBinaryOp)) return null;
		return Number.isFinite(val) ? val : null;
	} catch {
		return null;
	}
}

/** High-precision clean number formatting for launcher calculator output. */
export function formatNumberClean(n: number): string {
	if (!Number.isFinite(n)) return '';
	return Number.isInteger(n) && Math.abs(n) < 1e15 ? String(n) : String(Number(n.toPrecision(10)));
}

/** Compact 4-decimal / exponential formatting for OCR & Lens entity chips. */
export function formatNumberCompact(val: number): string {
	if (!Number.isFinite(val)) return '';
	if (Number.isInteger(val) && Math.abs(val) < 1e12) return String(val);
	const abs = Math.abs(val);
	if (abs > 0 && abs < 0.0001) return val.toExponential(3);
	return String(Math.round(val * 10000) / 10000);
}

/** Parses a decimal, `0x` hex, `0b` binary, or `0o` octal integer literal. */
export function parseRadixInteger(raw: string): number | null {
	const clean = raw.trim().replace(/_/g, '');
	if (!clean) return null;
	const val = /^0x[0-9a-f]+$/i.test(clean)
		? Number.parseInt(clean.slice(2), 16)
		: /^0b[01]+$/i.test(clean)
			? Number.parseInt(clean.slice(2), 2)
			: /^0o[0-7]+$/i.test(clean)
				? Number.parseInt(clean.slice(2), 8)
				: /^\d+$/.test(clean)
					? Number.parseInt(clean, 10)
					: Number.NaN;
	return Number.isSafeInteger(val) ? val : null;
}

/** Formats an integer into `hex` (`0x...`), `bin` (`0b...`), `oct` (`0o...`), or `dec`. */
export function formatRadixInteger(val: number, target: 'hex' | 'bin' | 'oct' | 'dec'): string {
	if (target === 'hex') return `0x${val.toString(16).toUpperCase()}`;
	if (target === 'bin') return `0b${val.toString(2)}`;
	if (target === 'oct') return `0o${val.toString(8)}`;
	return String(val);
}

interface LinearUnitSpec {
	group: string;
	factorToBase: number;
	display: string;
	autoTo?: string;
}

// Single source of truth for linear units across Launcher calc and Capture CTS auto-conversion.
// Tuple: [space-separated aliases, factorToBase, display?, autoCounterpartKey?]
const LINEAR_UNITS: Record<string, LinearUnitSpec> = (() => {
	const table: Record<string, LinearUnitSpec> = {};
	const groups: Record<string, ReadonlyArray<readonly [string, number, string?, string?]>> = {
		length: [
			['mm', 0.001], ['cm', 0.01, 'cm', 'in'], ['m meter meters', 1, 'm', 'ft'],
			['km', 1000, 'km', 'mi'], ['in inch inches', 0.0254, 'in', 'cm'],
			['ft foot feet', 0.3048, 'ft', 'm'], ['yd yard yards', 0.9144, 'yd'],
			['mi mile miles', 1609.344, 'mi', 'km'], ['nmi', 1852]
		],
		mass: [
			['mg', 0.001], ['g', 1, 'g', 'oz'], ['kg', 1000, 'kg', 'lb'],
			['oz', 28.349523125, 'oz', 'g'], ['lb lbs pound pounds', 453.59237, 'lb', 'kg'],
			['st', 6350.29318], ['t tonne', 1_000_000, 't']
		],
		data: [
			['b byte bytes', 1, 'B'], ['bit bits', 0.125, 'bit'],
			['kb', 1e3, 'KB'], ['mb', 1e6, 'MB', 'mib'], ['gb', 1e9, 'GB', 'gib'],
			['tb', 1e12, 'TB', 'gib'], ['pb', 1e15, 'PB'],
			['kib', 1024, 'KiB'], ['mib', 1024 ** 2, 'MiB', 'mb'],
			['gib', 1024 ** 3, 'GiB', 'gb'], ['tib', 1024 ** 4, 'TiB'],
			['kbit', 125, 'kbit'], ['mbit', 125_000, 'Mbit'], ['gbit', 125_000_000, 'Gbit']
		],
		volume: [
			['ml', 0.001, 'mL', 'floz'], ['l liter liters litre litres', 1, 'L', 'gal'],
			['tsp', 0.00492892], ['tbsp', 0.0147868], ['floz', 0.0295735, 'fl oz', 'ml'],
			['cup', 0.236588, 'cup'], ['cups', 0.236588, 'cups'],
			['pt', 0.473176], ['qt', 0.946353], ['gal gallon gallons', 3.785411784, 'gal', 'l']
		],
		speed: [
			['m/s mps', 1, 'm/s'], ['km/h kmh kph', 1 / 3.6, 'km/h', 'mph'],
			['mph', 0.44704, 'mph', 'km/h'], ['kn knot knots', 0.514444, 'kn']
		],
		time: [
			['ms', 0.001], ['s sec secs', 1, 's'], ['min mins', 60, 'min'],
			['h hr hrs hour hours', 3600, 'h'], ['d', 86400, 'd'],
			['day days', 86400, 'days'], ['wk', 604800, 'wk'], ['week weeks', 604800, 'weeks']
		],
		area: [
			['mm2', 1e-6, 'mm²'], ['cm2', 1e-4, 'cm²'], ['m2 sqm', 1, 'm²'],
			['km2', 1e6, 'km²'], ['ha', 1e4], ['ft2 sqft', 0.09290304, 'ft²'],
			['ac acre acres', 4046.8564224, 'acres']
		],
		css: [['px', 1], ['rem', 16], ['em', 16]]
	};
	for (const [group, defs] of Object.entries(groups)) {
		for (const [aliasStr, factorToBase, display, autoTo] of defs) {
			const aliases = aliasStr.split(' ');
			const spec: LinearUnitSpec = { group, factorToBase, display: display ?? aliases[0]!, autoTo };
			for (const a of aliases) table[a] = spec;
		}
	}
	return table;
})();

export function normalizeTempUnit(u: string): 'c' | 'f' | 'k' | null {
	const k = u.toLowerCase().replace(/^°/, '');
	if (k === 'c' || k === 'celsius' || k === 'degc') return 'c';
	if (k === 'f' || k === 'fahrenheit' || k === 'degf') return 'f';
	if (k === 'k' || k === 'kelvin') return 'k';
	return null;
}

export function convertTemperature(
	value: number,
	from: 'c' | 'f' | 'k',
	to: 'c' | 'f' | 'k'
): { value: number; suffix: string } {
	const c = from === 'f' ? ((value - 32) * 5) / 9 : from === 'k' ? value - 273.15 : value;
	if (to === 'f') return { value: (c * 9) / 5 + 32, suffix: '°F' };
	if (to === 'k') return { value: c + 273.15, suffix: 'K' };
	return { value: c, suffix: '°C' };
}

/**
 * Safe OCR/Lens arithmetic evaluator: rejects lone numbers, dates, and non-math prose.
 * Supports `+`, `-`, `*`, `×`, `/`, `÷`, `%`, `^`, parentheses, trailing `=`, and `N% of [$]M`.
 */
export function evaluateSafeMath(exprText: string): { value: number; formatted: string } | null {
	let s = exprText.trim();
	if (!s || s.length > 96) return null;
	s = s.replace(/\s*=\s*$/, '').trim();
	if (!s) return null;

	const pctOf = s.match(/^([+-]?\d+(?:[.,]\d+)?)\s*%\s+of\s+\$?([+-]?[\d,]+(?:\.\d+)?)$/i);
	if (pctOf) {
		const pct = Number(pctOf[1]!.replace(',', '.'));
		const base = Number(pctOf[2]!.replace(/,/g, ''));
		if (!Number.isFinite(pct) || !Number.isFinite(base)) return null;
		const val = (pct / 100) * base;
		return { value: val, formatted: formatNumberCompact(val) };
	}

	const normalized = s
		.replace(/[×✕]/g, '*')
		.replace(/÷/g, '/')
		.replace(/[−–—]/g, '-')
		.replace(/(\d),(?=\d{3}(?:\D|$))/g, '$1')
		.trim();
	if (!/[+\-*/%^]/.test(normalized) || !/\d/.test(normalized) || !/^[0-9.\s+\-*/%^()]+$/.test(normalized)) {
		return null;
	}
	const compact = normalized.replace(/\s+/g, '');
	if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(compact) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(compact)) {
		return null;
	}

	const val = evaluatePureMath(normalized, {
		allowFunctions: false,
		allowImplicitMul: false,
		allowRadixLiterals: false,
		requireBinaryOp: true
	});
	return val !== null ? { value: val, formatted: formatNumberCompact(val) } : null;
}

/** Detects an inline measurement or temperature in OCR/Lens text and converts to its counterpart unit. */
export function detectAutoUnitConversion(text: string): { label: string; copyValue: string } | null {
	const tempM = text.match(/\b(-?\d+(?:\.\d+)?)\s*(?:°|deg(?:rees?)?\s*)([CFcf])\b/);
	if (tempM) {
		const val = Number(tempM[1]);
		if (Number.isFinite(val)) {
			const from = tempM[2]!.toUpperCase() === 'F' ? 'f' : 'c';
			const conv = convertTemperature(val, from, from === 'f' ? 'c' : 'f');
			const formatted = `${formatNumberCompact(conv.value)}${conv.suffix}`;
			return { label: `${tempM[1]}°${from.toUpperCase()} = ${formatted}`, copyValue: formatted };
		}
	}

	const unitM = text.match(
		/\b(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(km|mi|miles?|m|ft|feet|foot|cm|in|inch(?:es)?|kg|lbs?|pounds?|g|oz|l|liters?|litres?|gal|gallons?|ml|fl\s*oz|mph|km\/h|kph|gib|gb|mib|mb|tb)\b/i
	);
	if (!unitM) return null;
	const num = Number(unitM[1]!.replace(/,/g, ''));
	if (!Number.isFinite(num)) return null;
	const uFrom = LINEAR_UNITS[unitM[2]!.toLowerCase().replace(/\s+/g, '')];
	const uTo = uFrom?.autoTo ? LINEAR_UNITS[uFrom.autoTo] : undefined;
	if (!uFrom || !uTo || uFrom.group !== uTo.group) return null;

	const formatted = `${formatNumberCompact((num * uFrom.factorToBase) / uTo.factorToBase)} ${uTo.display}`;
	return { label: `= ${formatted}`, copyValue: formatted };
}

/** Pure safe math, radix, Unix epoch & unit conversion evaluator (ZERO `eval()`!). */
export function evaluateMathOrUnit(rawInput: string): CalcEvaluation | null {
	let q = rawInput.trim();
	if (q.startsWith('=')) q = q.slice(1).trim();
	if (!q) return null;

	// 1. Percentage phrases: "50% of 240", "200 + 15%", "200 - 20%"
	const pctOf = q.match(/^([+-]?\d+(?:\.\d+)?)\s*%\s+of\s+(.+)$/i);
	if (pctOf) {
		const pct = Number(pctOf[1]);
		const baseVal = Number.isFinite(Number(pctOf[2])) ? Number(pctOf[2]) : evaluatePureMath(pctOf[2]!);
		if (Number.isFinite(pct) && baseVal !== null && Number.isFinite(baseVal)) {
			return {
				result: formatNumberClean((pct / 100) * baseVal),
				expression: `${pct}% of ${formatNumberClean(baseVal)}`
			};
		}
	}
	const pctDelta = q.match(/^([+-]?\d+(?:\.\d+)?)\s*([+-])\s*(\d+(?:\.\d+)?)\s*%$/);
	if (pctDelta) {
		const base = Number(pctDelta[1]);
		const pct = Number(pctDelta[3]);
		if (Number.isFinite(base) && Number.isFinite(pct)) {
			return {
				result: formatNumberClean(pctDelta[2] === '+' ? base * (1 + pct / 100) : base * (1 - pct / 100)),
				expression: q
			};
		}
	}

	// 2. Radix conversions: "255 to hex", "0xff to bin", "42 in oct"
	const radix = q.match(/^((?:0[xbo][0-9a-f_]+)|\d+)\s+(?:to|in)\s+(hex|bin|oct|dec)$/i);
	if (radix) {
		const val = parseRadixInteger(radix[1]!);
		if (val !== null) {
			const target = radix[2]!.toLowerCase() as 'hex' | 'bin' | 'oct' | 'dec';
			return { result: formatRadixInteger(val, target), expression: `${radix[1]!.replace(/_/g, '')} → ${target}` };
		}
	}

	// 2b. Unix epoch / timestamp conversions
	const lowerQ = q.toLowerCase();
	if (lowerQ === 'unix' || lowerQ === 'epoch' || lowerQ === 'unix now' || lowerQ === 'timestamp') {
		const nowSec = Math.floor(Date.now() / 1000);
		return { result: String(nowSec), expression: `Unix epoch (${new Date(nowSec * 1000).toISOString()})` };
	}
	const epoch =
		q.match(/^(\d{10}|\d{13})\s+(?:to|in|->|=>)\s+(?:date|iso|utc|time)$/i) ??
		q.match(/^(?:epoch|unix|ts)\s+(\d{10}|\d{13})$/i);
	if (epoch) {
		const rawTs = Number(epoch[1]);
		const dt = new Date(epoch[1]!.length === 13 ? rawTs : rawTs * 1000);
		if (Number.isFinite(dt.getTime())) {
			return { result: dt.toISOString(), expression: `Epoch ${epoch[1]} → UTC` };
		}
	}

	// 3. Explicit unit conversions: "100 km to mi", "72 f to c", "2.5 gb to mb", "24px to rem"
	const unit = q.match(
		/^([+-]?\d+(?:\.\d+)?)\s*(°?[a-zA-Z][a-zA-Z0-9/]*)\s+(?:to|in|->|=>)\s+(°?[a-zA-Z][a-zA-Z0-9/]*)$/i
	);
	if (unit) {
		const value = Number(unit[1]);
		const fromRaw = unit[2]!.toLowerCase();
		const toRaw = unit[3]!.toLowerCase();
		if (Number.isFinite(value)) {
			const tFrom = normalizeTempUnit(fromRaw);
			const tTo = normalizeTempUnit(toRaw);
			if (tFrom && tTo) {
				const conv = convertTemperature(value, tFrom, tTo);
				return {
					result: `${formatNumberClean(Math.round(conv.value * 100) / 100)} ${conv.suffix}`,
					expression: `${value} ${tFrom.toUpperCase()} → ${conv.suffix}`
				};
			}
			const uFrom = LINEAR_UNITS[fromRaw];
			const uTo = LINEAR_UNITS[toRaw];
			if (uFrom && uTo && uFrom.group === uTo.group) {
				return {
					result: `${formatNumberClean((value * uFrom.factorToBase) / uTo.factorToBase)} ${uTo.display}`,
					expression: `${value} ${uFrom.display} → ${uTo.display}`
				};
			}
		}
	}

	// 4. General pure recursive-descent math expression
	const numeric = evaluatePureMath(q);
	return numeric !== null ? { result: formatNumberClean(numeric), expression: q } : null;
}
