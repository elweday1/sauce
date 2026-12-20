/**
 * Pure, stateless calculator, unit-conversion, and color-swatch helpers for the unified launcher.
 * Zero Svelte runes, zero I/O, zero side effects.
 */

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
// Color Swatch Parsing & Formatting
// =============================================================================

export interface ColorSwatchInfo {
	readonly css: string;
	readonly hex: string;
	readonly rgb: string;
	readonly hsl: string;
	readonly contrastFg: string;
}

function srgbToLinear(c: number): number {
	const v = c / 255;
	return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function formatRgbToHsl(r: number, g: number, b: number): string {
	const rn = r / 255;
	const gn = g / 255;
	const bn = b / 255;
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const l = (max + min) / 2;
	let h = 0;
	let s = 0;
	if (max !== min) {
		const d = max - min;
		s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
		if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
		else if (max === gn) h = (bn - rn) / d + 2;
		else h = (rn - gn) / d + 4;
		h /= 6;
	}
	return `hsl(${Math.round(h * 360)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
}

function hslToRgb255(h: number, sPct: number, lPct: number): [number, number, number] {
	const hn = (((h % 360) + 360) % 360) / 360;
	const s = Math.max(0, Math.min(1, sPct / 100));
	const l = Math.max(0, Math.min(1, lPct / 100));
	if (s === 0) {
		const v = Math.round(l * 255);
		return [v, v, v];
	}
	const hue2rgb = (p: number, q: number, t: number) => {
		let tn = t;
		if (tn < 0) tn += 1;
		if (tn > 1) tn -= 1;
		if (tn < 1 / 6) return p + (q - p) * 6 * tn;
		if (tn < 1 / 2) return q;
		if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
		return p;
	};
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	return [
		Math.round(hue2rgb(p, q, hn + 1 / 3) * 255),
		Math.round(hue2rgb(p, q, hn) * 255),
		Math.round(hue2rgb(p, q, hn - 1 / 3) * 255)
	];
}

function makeSwatchFromRgb(r: number, g: number, b: number, a?: number, rawCss?: string): ColorSwatchInfo {
	const cr = Math.max(0, Math.min(255, Math.round(r)));
	const cg = Math.max(0, Math.min(255, Math.round(g)));
	const cb = Math.max(0, Math.min(255, Math.round(b)));
	const toHex = (n: number) => n.toString(16).padStart(2, '0');
	const hexBase = `#${toHex(cr)}${toHex(cg)}${toHex(cb)}`.toUpperCase();
	const alphaClean = a !== undefined && Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : undefined;
	const hex =
		alphaClean !== undefined && alphaClean < 0.999
			? `${hexBase}${toHex(Math.round(alphaClean * 255)).toUpperCase()}`
			: hexBase;
	const rgb =
		alphaClean !== undefined && alphaClean < 0.999
			? `rgba(${cr}, ${cg}, ${cb}, ${Number(alphaClean.toFixed(2))})`
			: `rgb(${cr}, ${cg}, ${cb})`;
	const hsl = formatRgbToHsl(cr, cg, cb);
	const lum = 0.2126 * srgbToLinear(cr) + 0.7152 * srgbToLinear(cg) + 0.0722 * srgbToLinear(cb);
	const contrastFg = lum > 0.36 ? '#0b1018' : '#ffffff';
	return { css: rawCss ?? rgb, hex, rgb, hsl, contrastFg };
}

/** Parses hex (`#RGB`, `#RRGGBB`, `#RRGGBBAA`), `rgb(...)`, `hsl(...)`, or `oklch(...)` strings. */
export function parseColorSwatch(raw: string): ColorSwatchInfo | null {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 64 || trimmed.includes('\n')) return null;

	const hexMatch = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(trimmed);
	if (hexMatch) {
		const body = hexMatch[1];
		const expanded =
			body.length <= 4
				? [...body].map((c) => c + c).join('')
				: body;
		const r = Number.parseInt(expanded.slice(0, 2), 16);
		const g = Number.parseInt(expanded.slice(2, 4), 16);
		const b = Number.parseInt(expanded.slice(4, 6), 16);
		const a = expanded.length === 8 ? Number.parseInt(expanded.slice(6, 8), 16) / 255 : undefined;
		return makeSwatchFromRgb(r, g, b, a, trimmed);
	}

	const rgbMatch =
		/^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(
			trimmed
		);
	if (rgbMatch) {
		const parseChan = (s: string) =>
			s.endsWith('%') ? (Number.parseFloat(s) / 100) * 255 : Number.parseFloat(s);
		const parseAlpha = (s?: string) =>
			!s ? undefined : s.endsWith('%') ? Number.parseFloat(s) / 100 : Number.parseFloat(s);
		const r = parseChan(rgbMatch[1]);
		const g = parseChan(rgbMatch[2]);
		const b = parseChan(rgbMatch[3]);
		const a = parseAlpha(rgbMatch[4]);
		if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && r <= 255 && g <= 255 && b <= 255) {
			return makeSwatchFromRgb(r, g, b, a, trimmed);
		}
	}

	const hslMatch =
		/^hsla?\(\s*([+-]?[0-9.]+)(?:deg)?\s*[,\s]\s*([0-9.]+)%\s*[,\s]\s*([0-9.]+)%(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(
			trimmed
		);
	if (hslMatch) {
		const h = Number.parseFloat(hslMatch[1]);
		const s = Number.parseFloat(hslMatch[2]);
		const l = Number.parseFloat(hslMatch[3]);
		const a = hslMatch[4]
			? hslMatch[4].endsWith('%')
				? Number.parseFloat(hslMatch[4]) / 100
				: Number.parseFloat(hslMatch[4])
			: undefined;
		if (Number.isFinite(h) && Number.isFinite(s) && Number.isFinite(l)) {
			const [r, g, b] = hslToRgb255(h, s, l);
			return makeSwatchFromRgb(r, g, b, a, trimmed);
		}
	}

	const oklchMatch = /^oklch\(\s*([0-9.]+%?)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+%?))?\s*\)$/i.exec(trimmed);
	if (oklchMatch) {
		const rawL = oklchMatch[1];
		const lVal = rawL.endsWith('%') ? Number.parseFloat(rawL) / 100 : Number.parseFloat(rawL);
		if (Number.isFinite(lVal)) {
			return {
				css: trimmed,
				hex: trimmed,
				rgb: trimmed,
				hsl: trimmed,
				contrastFg: lVal > 0.68 ? '#0b1018' : '#ffffff'
			};
		}
	}

	return null;
}
