/**
 * Pure, stateless calculator, unit-conversion, and color-swatch helpers for the unified launcher.
 * Zero Svelte runes, zero I/O, zero side effects.
 */

import {
	evaluateMathOrUnit as evaluateSharedMathOrUnit,
	type CalcEvaluation
} from '#ui/lib/math-eval.ts';

export type { CalcEvaluation };

/**
 * Pure safe math & unit conversion evaluator (ZERO `eval()`!).
 * Delegates to the shared recursive-descent evaluator in `src/ui/lib/math-eval.ts`.
 */
export function evaluateMathOrUnit(rawInput: string): CalcEvaluation | null {
	return evaluateSharedMathOrUnit(rawInput);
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
