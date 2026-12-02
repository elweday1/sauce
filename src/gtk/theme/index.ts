/**
 * Dynamic Perceptual Palette, Material 3 Tonal Tokens & Live GTK4 CSS Variable Engine (`svelte-gjs/theme`).
 *
 * Works identically for Wayland shells (wallpaper / album-art dynamic theming) and standalone
 * GTK4/Libadwaita desktop apps:
 * - Color math & WCAG contrast utilities (`hexToRgb`, `rgbToHsl`, `hslToHex`, `contrastRatio`, `mixHex`)
 * - Perceptual pixel & image file extractor (`extractPaletteFromPixels`, `extractPaletteFromFile`)
 * - Material 3 dark/light token generator (`generateMaterialTokens`)
 * - Zero-flash atomic GTK4 CSS variable injector (`createThemeEngine`, `buildThemeCss`)
 */

import '../runtime/polyfills.js';
import { createSubscriber } from 'svelte/reactivity';
import { getGI } from '../runtime/gi.js';
import { safeRemoveSource } from '../runtime/signal-scope.js';
import { CSS_PRIORITY_APPLICATION } from '../css/index.js';
import { desktopStyle } from '../reactivity/desktop.js';

export type ThemeMode = 'dark' | 'light' | 'system';
export type ResolvedThemeMode = 'dark' | 'light';

export interface RgbColor {
	r: number;
	g: number;
	b: number;
}

export interface OklchColor {
	/** Perceptual lightness in `[0..1]`. */
	l: number;
	/** Perceptual chroma `>= 0` (typically `0..0.37` in sRGB). */
	c: number;
	/** Hue angle in degrees `[0..360)`. */
	h: number;
}

export interface GenerateMaterialTokensOptions {
	/** Generate WCAG AA/AAA verified high-contrast tokens. */
	highContrast?: boolean;
}

export interface ExtractedPalette {
	seed: string;
	hue: number;
	saturation: number;
	lightness: number;
	primary: string;
	secondary: string;
	tertiary: string;
	primaryContainer: string;
}

export interface MaterialThemeTokens {
	mode: ResolvedThemeMode;
	highContrast?: boolean;
	seed: string;
	primary: string;
	onPrimary: string;
	primaryContainer: string;
	onPrimaryContainer: string;
	secondary: string;
	onSecondary: string;
	tertiary: string;
	surface: string;
	surfaceContainer: string;
	surfaceContainerHigh: string;
	onSurface: string;
	onSurfaceVariant: string;
	outline: string;
	outlineVariant: string;
	error: string;
	onError: string;
	success: string;
	warning: string;
}

export interface ThemeCssOptions {
	/** CSS variable prefix (default `'theme'`, e.g. `--theme-primary`). */
	prefix?: string;
	/** Also emit Libadwaita `--accent-bg-color`, `--accent-fg-color`, and `@define-color accent_color` (default `true`). */
	emitAdwaitaAccent?: boolean;
	/** Optional extra CSS custom properties appended to `:root`. */
	extraVars?: Record<string, string>;
}

export interface ThemeEngineOptions extends ThemeCssOptions {
	seed?: string;
	mode?: ThemeMode;
	/** Override desktop high-contrast detection (`undefined` follows `desktopStyle.highContrast`). */
	highContrast?: boolean;
	/** Inject CSS into the default GTK display immediately (default `true`). */
	autoApply?: boolean;
	/** CSS provider priority (defaults to `CSS_PRIORITY_APPLICATION - 1` = `599`). */
	priority?: number;
}

export interface ThemeEngine {
	readonly seed: string;
	readonly mode: ThemeMode;
	readonly resolvedMode: ResolvedThemeMode;
	readonly isDark: boolean;
	readonly highContrast: boolean;
	readonly tokens: MaterialThemeTokens;
	readonly css: string;
	setSeed(hex: string): void;
	setMode(mode: ThemeMode): void;
	setExtraVars(vars: Record<string, string>): void;
	applyFromImage(filePath: string, maxDim?: number): ExtractedPalette | null;
	applyFromImageAsync(filePath: string, maxDim?: number, cancellable?: any): Promise<ExtractedPalette | null>;
	refresh(): void;
	dispose(): void;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Parses `#rgb` or `#rrggbb` into `{ r, g, b }` in `[0..255]`. */
export function hexToRgb(hex: string): RgbColor {
	const clean = hex.trim().replace(/^#/, '');
	if (clean.length === 3) {
		return {
			r: parseInt(clean[0] + clean[0], 16) || 0,
			g: parseInt(clean[1] + clean[1], 16) || 0,
			b: parseInt(clean[2] + clean[2], 16) || 0
		};
	}
	if (clean.length >= 6) {
		return {
			r: parseInt(clean.slice(0, 2), 16) || 0,
			g: parseInt(clean.slice(2, 4), 16) || 0,
			b: parseInt(clean.slice(4, 6), 16) || 0
		};
	}
	return { r: 108, g: 138, b: 196 };
}

/** Formats `[0..255]` RGB channels into lowercase `#rrggbb`. */
export function rgbToHex(r: number, g: number, b: number): string {
	const byte = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, '0');
	return `#${byte(r)}${byte(g)}${byte(b)}`;
}

/** Converts `[0..255]` RGB to `[hue 0..360, sat 0..1, light 0..1]`. */
export function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
	const rn = clamp(r, 0, 255) / 255;
	const gn = clamp(g, 0, 255) / 255;
	const bn = clamp(b, 0, 255) / 255;
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const l = (max + min) / 2;
	if (max === min) return [0, 0, l];
	const d = max - min;
	const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
	let h: number;
	if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
	else if (max === gn) h = (bn - rn) / d + 2;
	else h = (rn - gn) / d + 4;
	return [((h * 60) % 360 + 360) % 360, s, l];
}

/** Converts `[hue 0..360, sat 0..1, light 0..1]` to `#rrggbb`. */
export function hslToHex(h: number, s: number, l: number): string {
	const hh = ((h % 360) + 360) % 360;
	const ss = clamp(s, 0, 1);
	const ll = clamp(l, 0, 1);
	const c = (1 - Math.abs(2 * ll - 1)) * ss;
	const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
	const m = ll - c / 2;
	let r: number;
	let g: number;
	let b: number;
	if (hh < 60) [r, g, b] = [c, x, 0];
	else if (hh < 120) [r, g, b] = [x, c, 0];
	else if (hh < 180) [r, g, b] = [0, c, x];
	else if (hh < 240) [r, g, b] = [0, x, c];
	else if (hh < 300) [r, g, b] = [x, 0, c];
	else [r, g, b] = [c, 0, x];
	return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

function srgbToLinear(c255: number): number {
	const s = clamp(c255, 0, 255) / 255;
	return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(lin: number): number {
	const c = clamp(lin, 0, 1);
	const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
	return Math.round(clamp(s, 0, 1) * 255);
}

/** Converts `[0..255]` sRGB channels into perceptual OKLCH `{ l, c, h }` (Ottosson 2020). */
export function rgbToOklch(r: number, g: number, b: number): OklchColor {
	const lr = srgbToLinear(r);
	const lg = srgbToLinear(g);
	const lb = srgbToLinear(b);

	const l_ = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
	const m_ = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
	const s_ = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

	const l = Math.cbrt(l_);
	const m = Math.cbrt(m_);
	const s = Math.cbrt(s_);

	const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
	const a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
	const bVal = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;

	const C = Math.sqrt(a * a + bVal * bVal);
	let H = (Math.atan2(bVal, a) * 180) / Math.PI;
	if (H < 0) H += 360;
	if (C < 1e-7) H = 0;

	return {
		l: clamp(L, 0, 1),
		c: C,
		h: H
	};
}

function oklchToLinearRgb(L: number, C: number, H: number): [number, number, number] {
	const hRad = (H * Math.PI) / 180;
	const a = C * Math.cos(hRad);
	const bVal = C * Math.sin(hRad);

	const l = L + 0.3963377774 * a + 0.2158037573 * bVal;
	const m = L - 0.1055613458 * a - 0.0638541728 * bVal;
	const s = L - 0.0894841775 * a - 1.2914855480 * bVal;

	const l3 = l * l * l;
	const m3 = m * m * m;
	const s3 = s * s * s;

	const lr = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
	const lg = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
	const lb = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;
	return [lr, lg, lb];
}

function isInSrgbGamut(lr: number, lg: number, lb: number): boolean {
	const eps = 1e-4;
	return (
		lr >= -eps &&
		lr <= 1 + eps &&
		lg >= -eps &&
		lg <= 1 + eps &&
		lb >= -eps &&
		lb <= 1 + eps
	);
}

/**
 * Converts perceptual OKLCH `(l, c, h)` into gamut-mapped `[0..255]` sRGB `{ r, g, b }`.
 * Out-of-gamut colors preserve exact lightness and hue via chroma bisection.
 */
export function oklchToRgb(l: number, c: number, h: number): RgbColor {
	const L = clamp(l, 0, 1);
	const C = Math.max(0, c);
	const H = ((h % 360) + 360) % 360;

	if (L <= 0) return { r: 0, g: 0, b: 0 };
	if (L >= 1) return { r: 255, g: 255, b: 255 };

	let [lr, lg, lb] = oklchToLinearRgb(L, C, H);
	if (!isInSrgbGamut(lr, lg, lb)) {
		let lo = 0;
		let hi = C;
		for (let i = 0; i < 16; i++) {
			const mid = (lo + hi) * 0.5;
			const [tr, tg, tb] = oklchToLinearRgb(L, mid, H);
			if (isInSrgbGamut(tr, tg, tb)) {
				lo = mid;
				lr = tr;
				lg = tg;
				lb = tb;
			} else {
				hi = mid;
			}
		}
	}

	return {
		r: linearToSrgbByte(lr),
		g: linearToSrgbByte(lg),
		b: linearToSrgbByte(lb)
	};
}

/** Parses a hex color directly into perceptual OKLCH `{ l, c, h }`. */
export function hexToOklch(hex: string): OklchColor {
	const { r, g, b } = hexToRgb(hex);
	return rgbToOklch(r, g, b);
}

/** Converts perceptual OKLCH `(l, c, h)` directly into lowercase `#rrggbb`. */
export function oklchToHex(l: number, c: number, h: number): string {
	const { r, g, b } = oklchToRgb(l, c, h);
	return rgbToHex(r, g, b);
}

/** Computes WCAG 2.1 relative luminance (`[0..1]`). */
export function relativeLuminance(hex: string): number {
	const { r, g, b } = hexToRgb(hex);
	return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/** Computes WCAG 2.1 contrast ratio (`[1..21]`) between two hex colors. */
export function contrastRatio(hexA: string, hexB: string): number {
	const l1 = relativeLuminance(hexA);
	const l2 = relativeLuminance(hexB);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Adjusts `fgHex` perceptually in OKLCH lightness (preserving hue & chroma wherever gamut permits)
 * so its WCAG 2.1 contrast ratio against `bgHex` is at least `minRatio` (default `4.5` = WCAG AA).
 */
export function ensureContrast(fgHex: string, bgHex: string, minRatio = 4.5): string {
	const { r, g, b } = hexToRgb(fgHex);
	const normalizedFg = rgbToHex(r, g, b);
	if (contrastRatio(normalizedFg, bgHex) >= minRatio) {
		return normalizedFg;
	}

	const { l, c, h } = rgbToOklch(r, g, b);
	const bgLum = relativeLuminance(bgHex);

	const searchToward = (targetL: number): string | null => {
		const extremeHex = targetL >= 0.5 ? '#ffffff' : '#000000';
		if (contrastRatio(extremeHex, bgHex) < minRatio) {
			return null;
		}
		let lo = 0;
		let hi = 1;
		let best = extremeHex;
		for (let i = 0; i < 18; i++) {
			const mid = (lo + hi) * 0.5;
			const candL = l + (targetL - l) * mid;
			const chromaScale = mid > 0.75 ? Math.max(0, 1 - (mid - 0.75) / 0.25) : 1;
			const candHex = oklchToHex(candL, c * chromaScale, h);
			if (contrastRatio(candHex, bgHex) >= minRatio) {
				best = candHex;
				hi = mid;
			} else {
				lo = mid;
			}
		}
		return best;
	};

	const preferred = bgLum < 0.5 ? 1 : 0;
	const fallback = bgLum < 0.5 ? 0 : 1;

	const first = searchToward(preferred);
	if (first) return first;

	const second = searchToward(fallback);
	if (second) return second;

	return contrastRatio('#ffffff', bgHex) >= contrastRatio('#000000', bgHex) ? '#ffffff' : '#000000';
}

/** Picks whichever foreground (`darkFg` or `lightFg`) yields higher WCAG contrast on `bgHex`. */
export function pickReadableOnColor(
	bgHex: string,
	darkFg = '#101216',
	lightFg = '#f4f6fa'
): string {
	return contrastRatio(bgHex, darkFg) >= contrastRatio(bgHex, lightFg) ? darkFg : lightFg;
}

/** Blends two hex colors linearly in sRGB (`weightB = 0` returns `hexA`, `1` returns `hexB`). */
export function mixHex(hexA: string, hexB: string, weightB: number): string {
	const w = clamp(weightB, 0, 1);
	const a = hexToRgb(hexA);
	const b = hexToRgb(hexB);
	return rgbToHex(a.r + (b.r - a.r) * w, a.g + (b.g - a.g) * w, a.b + (b.b - a.b) * w);
}

/**
 * Perceptual hue-bucket palette extractor from raw RGB/RGBA pixel buffers.
 * Ignores muddy grays, near-blacks, and blown-out highlights, returning `null` for achromatic inputs.
 */
export function extractPaletteFromPixels(
	pixels: Uint8Array,
	width: number,
	height: number,
	channels: number,
	rowstride: number
): ExtractedPalette | null {
	if (width <= 0 || height <= 0 || channels < 3) return null;

	const BUCKETS = 36; // 10-degree perceptual hue bins
	const scores = new Float64Array(BUCKETS);
	const sumSin = new Float64Array(BUCKETS);
	const sumCos = new Float64Array(BUCKETS);
	const sumSat = new Float64Array(BUCKETS);
	const sumLight = new Float64Array(BUCKETS);

	for (let y = 0; y < height; y++) {
		const rowOff = y * rowstride;
		for (let x = 0; x < width; x++) {
			const i = rowOff + x * channels;
			if (i + 2 >= pixels.length) continue;
			if (channels >= 4 && pixels[i + 3] < 128) continue;

			const [h, s, l] = rgbToHsl(pixels[i], pixels[i + 1], pixels[i + 2]);
			if (s < 0.14 || l < 0.08 || l > 0.92) continue;

			const bucket = Math.floor(h / 10) % BUCKETS;
			const lightWeight = 1 - Math.abs(l - 0.5) * 1.4;
			const weight = Math.pow(s, 1.35) * Math.max(0.15, lightWeight);

			const rad = (h * Math.PI) / 180;
			scores[bucket] += weight;
			sumSin[bucket] += Math.sin(rad) * weight;
			sumCos[bucket] += Math.cos(rad) * weight;
			sumSat[bucket] += s * weight;
			sumLight[bucket] += l * weight;
		}
	}

	let bestBucket = -1;
	let bestScore = 0;
	for (let b = 0; b < BUCKETS; b++) {
		if (scores[b] > bestScore) {
			bestScore = scores[b];
			bestBucket = b;
		}
	}
	if (bestBucket < 0 || bestScore <= 0) return null;

	const avgHue = ((Math.atan2(sumSin[bestBucket], sumCos[bestBucket]) * 180) / Math.PI + 360) % 360;
	const avgSat = clamp(sumSat[bestBucket] / bestScore, 0.28, 0.78);
	const avgLight = clamp(sumLight[bestBucket] / bestScore, 0.35, 0.68);

	const seed = hslToHex(avgHue, avgSat, avgLight);
	const primary = hslToHex(avgHue, clamp(avgSat * 0.9, 0.35, 0.72), 0.68);
	const secondary = hslToHex((avgHue + 18) % 360, clamp(avgSat * 0.62, 0.24, 0.54), 0.78);
	const tertiary = hslToHex((avgHue + 52) % 360, clamp(avgSat * 0.65, 0.28, 0.58), 0.72);
	const primaryContainer = hslToHex(avgHue, clamp(avgSat * 0.72, 0.25, 0.58), 0.28);

	return {
		seed,
		hue: avgHue,
		saturation: avgSat,
		lightness: avgLight,
		primary,
		secondary,
		tertiary,
		primaryContainer
	};
}

/**
 * Loads an image at thumbnail resolution synchronously via `GdkPixbuf` and extracts a balanced perceptual palette.
 * Prefer `extractPaletteFromFileAsync()` in interactive UI paths to avoid stalling the GTK4 main loop.
 */
export function extractPaletteFromFile(filePath: string, maxDim = 48): ExtractedPalette | null {
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	if (!GdkPixbuf?.Pixbuf?.new_from_file_at_scale) return null;
	try {
		const pb = GdkPixbuf.Pixbuf.new_from_file_at_scale(filePath, maxDim, maxDim, true);
		if (!pb) return null;
		const pixels = pb.get_pixels?.();
		if (!pixels) return null;
		return extractPaletteFromPixels(
			pixels,
			pb.get_width(),
			pb.get_height(),
			pb.get_n_channels(),
			pb.get_rowstride()
		);
	} catch {
		return null;
	}
}

/**
 * Loads an image asynchronously via `Gio.File.read_async` + `GdkPixbuf.Pixbuf.new_from_stream_at_scale_async`
 * and extracts a balanced perceptual palette without blocking the GTK4 main loop.
 */
export function extractPaletteFromFileAsync(
	filePath: string,
	maxDim = 48,
	cancellable: any = null
): Promise<ExtractedPalette | null> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	if (
		!filePath ||
		!Gio?.File?.new_for_path ||
		!GdkPixbuf?.Pixbuf?.new_from_stream_at_scale_async
	) {
		return Promise.resolve(null);
	}

	const priority = GLib?.PRIORITY_DEFAULT ?? 0;

	return new Promise<ExtractedPalette | null>((resolve) => {
		try {
			const file = Gio.File.new_for_path(filePath);
			file.read_async(priority, cancellable, (f: any, res: any) => {
				let stream: any = null;
				const closeStream = () => {
					if (!stream) return;
					const s = stream;
					stream = null;
					try {
						s.close_async?.(priority, null, null);
					} catch {
						try {
							s.close?.(null);
						} catch {
							// ignore
						}
					}
				};

				try {
					stream = f.read_finish(res);
					if (!stream) {
						resolve(null);
						return;
					}
					GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
						stream,
						maxDim,
						maxDim,
						true,
						cancellable,
						(_src: any, res2: any) => {
							try {
								const pb = GdkPixbuf.Pixbuf.new_from_stream_finish(res2);
								closeStream();
								if (!pb) {
									resolve(null);
									return;
								}
								const pixels = pb.get_pixels?.();
								if (!pixels) {
									resolve(null);
									return;
								}
								resolve(
									extractPaletteFromPixels(
										pixels,
										pb.get_width(),
										pb.get_height(),
										pb.get_n_channels(),
										pb.get_rowstride()
									)
								);
							} catch {
								closeStream();
								resolve(null);
							}
						}
					);
				} catch {
					closeStream();
					resolve(null);
				}
			});
		} catch {
			resolve(null);
		}
	});
}

/**
 * Generates a full WCAG-balanced Material 3 dark or light tonal token set from any seed hex color.
 * When `options.highContrast` is `true`, guarantees WCAG AA/AAA verified contrast ratios across
 * all foreground, surface, accent, status, and outline tokens via perceptual OKLCH adjustment.
 */
export function generateMaterialTokens(
	seedHex: string,
	mode: ResolvedThemeMode = 'dark',
	options: GenerateMaterialTokensOptions = {}
): MaterialThemeTokens {
	const highContrast = Boolean(options.highContrast);
	const { r, g, b } = hexToRgb(seedHex);
	const [hue, rawSat] = rgbToHsl(r, g, b);
	const seedOklch = rgbToOklch(r, g, b);
	const sat = clamp(rawSat, 0.25, 0.78);
	const neutralSat = clamp(sat * 0.14, 0.04, 0.1);

	if (highContrast) {
		const baseChroma = clamp(seedOklch.c, 0.09, 0.22);
		if (mode === 'light') {
			const surface = '#ffffff';
			const surfaceContainer = '#f2f4f8';
			const surfaceContainerHigh = '#e6e9f0';
			const primary = ensureContrast(oklchToHex(0.42, baseChroma, seedOklch.h), surfaceContainerHigh, 7.0);
			const primaryContainer = ensureContrast(
				oklchToHex(0.28, baseChroma * 0.85, seedOklch.h),
				surface,
				7.0
			);
			const secondary = ensureContrast(
				oklchToHex(0.42, baseChroma * 0.75, (seedOklch.h + 24) % 360),
				surfaceContainerHigh,
				7.0
			);
			const tertiary = ensureContrast(
				oklchToHex(0.42, baseChroma * 0.8, (seedOklch.h + 56) % 360),
				surfaceContainerHigh,
				7.0
			);
			const onSurface = ensureContrast('#050608', surfaceContainerHigh, 7.0);
			const onSurfaceVariant = ensureContrast('#1e222b', surfaceContainerHigh, 7.0);
			const outline = ensureContrast('#404654', surfaceContainerHigh, 4.5);
			const outlineVariant = ensureContrast('#636a7a', surfaceContainer, 3.5);
			const error = ensureContrast('#8c0009', surfaceContainerHigh, 7.0);
			const success = ensureContrast('#005a28', surfaceContainerHigh, 7.0);
			const warning = ensureContrast('#6e3b00', surfaceContainerHigh, 7.0);

			return {
				mode,
				highContrast: true,
				seed: seedHex,
				primary,
				onPrimary: ensureContrast(pickReadableOnColor(primary, '#000000', '#ffffff'), primary, 7.0),
				primaryContainer,
				onPrimaryContainer: ensureContrast(
					pickReadableOnColor(primaryContainer, '#000000', '#ffffff'),
					primaryContainer,
					7.0
				),
				secondary,
				onSecondary: ensureContrast(
					pickReadableOnColor(secondary, '#000000', '#ffffff'),
					secondary,
					7.0
				),
				tertiary,
				surface,
				surfaceContainer,
				surfaceContainerHigh,
				onSurface,
				onSurfaceVariant,
				outline,
				outlineVariant,
				error,
				onError: ensureContrast('#ffffff', error, 7.0),
				success,
				warning
			};
		}

		// High-contrast dark mode (WCAG AAA text & accents, AA+ borders/outlines)
		const surface = '#08090c';
		const surfaceContainer = '#111319';
		const surfaceContainerHigh = '#1a1d26';
		const primary = ensureContrast(oklchToHex(0.84, baseChroma, seedOklch.h), surfaceContainerHigh, 7.0);
		const primaryContainer = ensureContrast(
			oklchToHex(0.76, baseChroma * 0.85, seedOklch.h),
			surface,
			7.0
		);
		const secondary = ensureContrast(
			oklchToHex(0.85, baseChroma * 0.72, (seedOklch.h + 24) % 360),
			surfaceContainerHigh,
			7.0
		);
		const tertiary = ensureContrast(
			oklchToHex(0.84, baseChroma * 0.8, (seedOklch.h + 56) % 360),
			surfaceContainerHigh,
			7.0
		);
		const onSurface = ensureContrast('#ffffff', surfaceContainerHigh, 7.0);
		const onSurfaceVariant = ensureContrast('#e1e6f0', surfaceContainerHigh, 7.0);
		const outline = ensureContrast('#a8b1c4', surfaceContainerHigh, 4.5);
		const outlineVariant = ensureContrast('#7e8799', surfaceContainer, 3.5);
		const error = ensureContrast('#ffbab1', surfaceContainerHigh, 7.0);
		const success = ensureContrast('#8ef0b0', surfaceContainerHigh, 7.0);
		const warning = ensureContrast('#ffd480', surfaceContainerHigh, 7.0);

		return {
			mode,
			highContrast: true,
			seed: seedHex,
			primary,
			onPrimary: ensureContrast(pickReadableOnColor(primary, '#000000', '#ffffff'), primary, 7.0),
			primaryContainer,
			onPrimaryContainer: ensureContrast(
				pickReadableOnColor(primaryContainer, '#000000', '#ffffff'),
				primaryContainer,
				7.0
			),
			secondary,
			onSecondary: ensureContrast(
				pickReadableOnColor(secondary, '#000000', '#ffffff'),
				secondary,
				7.0
			),
			tertiary,
			surface,
			surfaceContainer,
			surfaceContainerHigh,
			onSurface,
			onSurfaceVariant,
			outline,
			outlineVariant,
			error,
			onError: ensureContrast('#000000', error, 7.0),
			success,
			warning
		};
	}

	if (mode === 'light') {
		const primary = hslToHex(hue, clamp(sat * 0.92, 0.36, 0.74), 0.42);
		const primaryContainer = hslToHex(hue, clamp(sat * 0.75, 0.3, 0.65), 0.88);
		const secondary = hslToHex((hue + 20) % 360, clamp(sat * 0.5, 0.2, 0.45), 0.46);
		const tertiary = hslToHex((hue + 56) % 360, clamp(sat * 0.55, 0.24, 0.52), 0.44);
		const surface = hslToHex(hue, neutralSat, 0.975);
		const surfaceContainer = hslToHex(hue, neutralSat, 0.935);
		const surfaceContainerHigh = hslToHex(hue, neutralSat, 0.895);
		return {
			mode,
			highContrast: false,
			seed: seedHex,
			primary,
			onPrimary: pickReadableOnColor(primary),
			primaryContainer,
			onPrimaryContainer: pickReadableOnColor(primaryContainer),
			secondary,
			onSecondary: pickReadableOnColor(secondary),
			tertiary,
			surface,
			surfaceContainer,
			surfaceContainerHigh,
			onSurface: '#181a1f',
			onSurfaceVariant: '#4a4f5c',
			outline: '#767c8a',
			outlineVariant: '#c7ccd6',
			error: '#ba1a1a',
			onError: '#ffffff',
			success: '#1b7a43',
			warning: '#9a5b00'
		};
	}

	const primary = hslToHex(hue, clamp(sat * 0.9, 0.36, 0.74), 0.72);
	const primaryContainer = hslToHex(hue, clamp(sat * 0.68, 0.26, 0.58), 0.28);
	const secondary = hslToHex((hue + 20) % 360, clamp(sat * 0.54, 0.22, 0.48), 0.78);
	const tertiary = hslToHex((hue + 56) % 360, clamp(sat * 0.6, 0.26, 0.54), 0.74);
	const surface = hslToHex(hue, neutralSat, 0.1);
	const surfaceContainer = hslToHex(hue, neutralSat, 0.14);
	const surfaceContainerHigh = hslToHex(hue, neutralSat, 0.19);
	return {
		mode,
		highContrast: false,
		seed: seedHex,
		primary,
		onPrimary: pickReadableOnColor(primary),
		primaryContainer,
		onPrimaryContainer: pickReadableOnColor(primaryContainer),
		secondary,
		onSecondary: pickReadableOnColor(secondary),
		tertiary,
		surface,
		surfaceContainer,
		surfaceContainerHigh,
		onSurface: '#eceff4',
		onSurfaceVariant: '#b4bccb',
		outline: '#7e8696',
		outlineVariant: '#3b404c',
		error: '#ffb4ab',
		onError: '#690005',
		success: '#7dd89b',
		warning: '#f5c26b'
	};
}

/**
 * Compiles `MaterialThemeTokens` into zero-warning GTK 4.16+ CSS variables (`:root { --* }`)
 * and optional Libadwaita `@define-color` accent tokens.
 */
export function buildThemeCss(tokens: MaterialThemeTokens, options: ThemeCssOptions = {}): string {
	const p = options.prefix ?? 'theme';
	const emitAdw = options.emitAdwaitaAccent ?? true;

	const vars: Array<[string, string]> = [
		[`--${p}-primary`, tokens.primary],
		[`--${p}-on-primary`, tokens.onPrimary],
		[`--${p}-primary-container`, tokens.primaryContainer],
		[`--${p}-on-primary-container`, tokens.onPrimaryContainer],
		[`--${p}-secondary`, tokens.secondary],
		[`--${p}-on-secondary`, tokens.onSecondary],
		[`--${p}-tertiary`, tokens.tertiary],
		[`--${p}-surface`, tokens.surface],
		[`--${p}-surface-container`, tokens.surfaceContainer],
		[`--${p}-surface-container-high`, tokens.surfaceContainerHigh],
		[`--${p}-on-surface`, tokens.onSurface],
		[`--${p}-on-surface-variant`, tokens.onSurfaceVariant],
		[`--${p}-outline`, tokens.outline],
		[`--${p}-outline-variant`, tokens.outlineVariant],
		[`--${p}-error`, tokens.error],
		[`--${p}-on-error`, tokens.onError],
		[`--${p}-success`, tokens.success],
		[`--${p}-warning`, tokens.warning]
	];

	if (emitAdw) {
		vars.push(
			['--accent-bg-color', tokens.primary],
			['--accent-fg-color', tokens.onPrimary],
			['--accent-color', tokens.primary]
		);
	}

	for (const [k, v] of Object.entries(options.extraVars ?? {})) {
		vars.push([k.startsWith('--') ? k : `--${k}`, v]);
	}

	const lines: string[] = [];
	if (emitAdw) {
		lines.push(`@define-color accent_bg_color ${tokens.primary};`);
		lines.push(`@define-color accent_fg_color ${tokens.onPrimary};`);
		lines.push(`@define-color accent_color ${tokens.primary};`);
	}
	lines.push(':root {');
	for (const [k, v] of vars) {
		lines.push(`  ${k}: ${v};`);
	}
	lines.push('}');
	return lines.join('\n') + '\n';
}

function loadProviderCssInPlace(provider: any, css: string): void {
	if (typeof provider.load_from_string === 'function') {
		provider.load_from_string(css);
	} else if (typeof provider.load_from_data === 'function') {
		provider.load_from_data(css, -1);
	}
}

/**
 * Reactive live GTK4 Theme Engine combining Material 3 & WCAG AA/AAA high-contrast token
 * generation, automatic `desktopStyle.prefersDark` / `desktopStyle.highContrast` tracking,
 * async wallpaper extraction, and a single persistent in-place `Gtk.CssProvider` at
 * `CSS_PRIORITY_APPLICATION - 1` (599).
 */
export function createThemeEngine(options: ThemeEngineOptions = {}): ThemeEngine {
	let seed = options.seed ?? '#6c92d4';
	let mode: ThemeMode = options.mode ?? 'system';
	const explicitHighContrast = options.highContrast;
	let extraVars: Record<string, string> = { ...(options.extraVars ?? {}) };
	const autoApply = options.autoApply ?? true;
	const priority = options.priority ?? CSS_PRIORITY_APPLICATION - 1;

	let persistentProvider: any = null;
	let attachedDisplay: any = null;
	let deferredAttachId: number | null = null;
	let disposed = false;
	let notify: (() => void) | null = null;
	const systemCleanups: Array<() => void> = [];

	const subscribe = createSubscriber((update) => {
		notify = update;
		return () => {
			notify = null;
		};
	});

	function resolveMode(): ResolvedThemeMode {
		if (mode === 'dark' || mode === 'light') return mode;
		return desktopStyle.prefersDark ? 'dark' : 'light';
	}

	function resolveHighContrast(): boolean {
		if (explicitHighContrast !== undefined) return explicitHighContrast;
		return desktopStyle.highContrast;
	}

	let currentResolvedMode: ResolvedThemeMode = resolveMode();
	let currentHighContrast: boolean = resolveHighContrast();
	let currentTokens = generateMaterialTokens(seed, currentResolvedMode, {
		highContrast: currentHighContrast
	});
	let currentCss = buildThemeCss(currentTokens, {
		prefix: options.prefix,
		emitAdwaitaAccent: options.emitAdwaitaAccent,
		extraVars
	});

	function getDefaultDisplay(): any | null {
		try {
			return getGI('Gdk', '4.0')?.Display?.get_default?.() ?? null;
		} catch {
			return null;
		}
	}

	function applyProviderInPlace(cssText: string): void {
		if (!autoApply || disposed) return;
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.CssProvider) return;
		const display = getDefaultDisplay();
		if (!display) {
			// Display not ready yet (called before Gtk.init / activate); attach once display appears
			if (deferredAttachId === null) {
				const GLib = getGI('GLib', '2.0');
				if (GLib?.idle_add) {
					deferredAttachId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, () => {
						deferredAttachId = null;
						if (!disposed) applyProviderInPlace(currentCss);
						return GLib.SOURCE_REMOVE ?? false;
					});
				}
			}
			return;
		}

		try {
			// Allocate ONE persistent Gtk.CssProvider and mutate it in place on every theme update
			if (!persistentProvider) {
				persistentProvider = new Gtk.CssProvider();
			}
			loadProviderCssInPlace(persistentProvider, cssText);
			if (attachedDisplay !== display) {
				if (attachedDisplay) {
					try {
						Gtk.StyleContext.remove_provider_for_display(attachedDisplay, persistentProvider);
					} catch {
						// ignore
					}
				}
				Gtk.StyleContext.add_provider_for_display(display, persistentProvider, priority);
				attachedDisplay = display;
			}
		} catch {
			// ignore in headless / mock environments
		}
	}

	function getInitializedAdwStyleManager(): any | null {
		try {
			const Adw = getGI('Adw', '1');
			if (!Adw?.StyleManager?.get_default) return null;
			if (typeof Adw.is_initialized === 'function' && !Adw.is_initialized()) return null;
			const Gtk = getGI('Gtk', '4.0');
			if (typeof Gtk?.is_initialized === 'function' && !Gtk.is_initialized()) return null;
			return Adw.StyleManager.get_default() ?? null;
		} catch {
			return null;
		}
	}

	function syncAdwColorScheme(targetMode: ThemeMode): void {
		if (!autoApply) return;
		const mgr = getInitializedAdwStyleManager();
		const Adw = getGI('Adw', '1');
		if (!mgr || typeof mgr.set_color_scheme !== 'function' || !Adw?.ColorScheme) return;
		try {
			const scheme =
				targetMode === 'dark'
					? Adw.ColorScheme.FORCE_DARK
					: targetMode === 'light'
						? Adw.ColorScheme.FORCE_LIGHT
						: Adw.ColorScheme.DEFAULT;
			mgr.set_color_scheme(scheme);
		} catch {
			// ignore in headless / mock environments
		}
	}

	function applyNow(): void {
		if (disposed) return;
		syncAdwColorScheme(mode);
		currentResolvedMode = resolveMode();
		currentHighContrast = resolveHighContrast();
		currentTokens = generateMaterialTokens(seed, currentResolvedMode, {
			highContrast: currentHighContrast
		});
		currentCss = buildThemeCss(currentTokens, {
			prefix: options.prefix,
			emitAdwaitaAccent: options.emitAdwaitaAccent,
			extraVars
		});
		applyProviderInPlace(currentCss);
		notify?.();
	}

	function syncIfSystemChanged(): void {
		if (disposed) return;
		const nextMode = resolveMode();
		const nextHc = resolveHighContrast();
		if (nextMode !== currentResolvedMode || nextHc !== currentHighContrast) {
			applyNow();
		}
	}

	// Automatically react to desktopStyle.prefersDark & desktopStyle.highContrast changes
	(function attachSystemListeners() {
		let hasAdw = false;
		try {
			const mgr = getInitializedAdwStyleManager();
			if (mgr && typeof mgr.connect === 'function') {
				hasAdw = true;
				for (const prop of ['dark', 'high-contrast', 'color-scheme']) {
					try {
						const id = mgr.connect(`notify::${prop}`, syncIfSystemChanged);
						systemCleanups.push(() => mgr.disconnect?.(id));
					} catch {
						// ignore
					}
				}
			}
		} catch {
			// Adw unavailable or uninitialized
		}

		if (!hasAdw) {
			try {
				const Gtk = getGI('Gtk', '4.0');
				const gtkSettings =
					typeof Gtk?.is_initialized === 'function' && !Gtk.is_initialized()
						? null
						: Gtk?.Settings?.get_default?.();
				if (gtkSettings && typeof gtkSettings.connect === 'function') {
					const colorProp =
						'gtk_interface_color_scheme' in gtkSettings
							? 'notify::gtk-interface-color-scheme'
							: 'notify::gtk-application-prefer-dark-theme';
					const id = gtkSettings.connect(colorProp, syncIfSystemChanged);
					systemCleanups.push(() => gtkSettings.disconnect?.(id));
				}
			} catch {
				// ignore
			}

			try {
				const Gio = getGI('Gio', '2.0');
				const source = Gio?.SettingsSchemaSource?.get_default?.();
				const watchSchemaKey = (schemaId: string, key: string) => {
					if (!Gio?.Settings || !source) return;
					const schema = source.lookup(schemaId, true);
					if (!schema || (typeof schema.has_key === 'function' && !schema.has_key(key))) return;
					const s = new Gio.Settings({ settings_schema: schema });
					const id = s.connect(`changed::${key}`, syncIfSystemChanged);
					systemCleanups.push(() => s.disconnect?.(id));
				};
				watchSchemaKey('org.gnome.desktop.interface', 'color-scheme');
				watchSchemaKey('org.gnome.desktop.a11y.interface', 'high-contrast');
			} catch {
				// ignore
			}
		}
	})();

	if (autoApply) applyNow();

	return {
		get seed() {
			subscribe();
			return seed;
		},
		get mode() {
			subscribe();
			return mode;
		},
		get resolvedMode() {
			subscribe();
			syncIfSystemChanged();
			return currentResolvedMode;
		},
		get isDark() {
			subscribe();
			syncIfSystemChanged();
			return currentResolvedMode === 'dark';
		},
		get highContrast() {
			subscribe();
			syncIfSystemChanged();
			return currentHighContrast;
		},
		get tokens() {
			subscribe();
			syncIfSystemChanged();
			return currentTokens;
		},
		get css() {
			subscribe();
			syncIfSystemChanged();
			return currentCss;
		},
		setSeed(hex: string) {
			if (seed === hex) return;
			seed = hex;
			applyNow();
		},
		setMode(nextMode: ThemeMode) {
			if (mode === nextMode) return;
			mode = nextMode;
			applyNow();
		},
		setExtraVars(vars: Record<string, string>) {
			extraVars = { ...vars };
			applyNow();
		},
		applyFromImage(filePath: string, maxDim = 48): ExtractedPalette | null {
			const pal = extractPaletteFromFile(filePath, maxDim);
			if (!pal) return null;
			seed = pal.seed;
			applyNow();
			return pal;
		},
		async applyFromImageAsync(
			filePath: string,
			maxDim = 48,
			cancellable?: any
		): Promise<ExtractedPalette | null> {
			const pal = await extractPaletteFromFileAsync(filePath, maxDim, cancellable);
			if (!pal || disposed) return null;
			seed = pal.seed;
			applyNow();
			return pal;
		},
		refresh() {
			applyNow();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			if (deferredAttachId !== null) {
				const id = deferredAttachId;
				deferredAttachId = null;
				safeRemoveSource(getGI('GLib', '2.0'), id);
			}
			for (const cleanup of systemCleanups.splice(0)) {
				try {
					cleanup();
				} catch {
					// ignore
				}
			}
			const Gtk = getGI('Gtk', '4.0');
			if (Gtk && persistentProvider && attachedDisplay) {
				try {
					Gtk.StyleContext.remove_provider_for_display(attachedDisplay, persistentProvider);
				} catch {
					// ignore
				}
			}
			persistentProvider = null;
			attachedDisplay = null;
			notify = null;
		}
	};
}
