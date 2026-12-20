/** Extracted from theme-manager.ts (pure refactor). */
import { getHostGI } from './env.ts';


export interface ExtractedPaletteVariant {
	primary: string;
	onPrimary: string;
	secondary: string;
	primaryContainer: string;
	info: string;
}

export interface ExtractedPalettePatch extends ExtractedPaletteVariant {
	hue: number;
	/** Perceptual OKLCH chroma preserved for dark/light polarity derivation. */
	chroma?: number;
	/** Pre-derived Light Mode (`glass-light`) WCAG AA palette tokens. */
	light?: ExtractedPaletteVariant;
}

export interface PaletteTokens {
	primary: string;
	onPrimary: string;
	primaryContainer: string;
	secondary: string;
	surface: string;
	surfaceText: string;
	surfaceVariant: string;
	surfaceVariantText: string;
	background: string;
	outline: string;
	surfaceContainer: string;
	surfaceContainerHigh: string;
	error: string;
	warning: string;
	info: string;
}

export interface OklchColor {
	l: number;
	c: number;
	h: number;
}

export interface RuntimeGtkThemeLib {
	rgbToOklch?: (r: number, g: number, b: number) => OklchColor;
	oklchToHex?: (l: number, c: number, h: number) => string;
	hexToOklch?: (hex: string) => OklchColor;
	contrastRatio?: (a: string, b: string) => number;
	ensureContrast?: (fg: string, bg: string, minRatio?: number) => string;
	pickReadableOnColor?: (bg: string, darkFg?: string, lightFg?: string) => string;
}

export function getRuntimeThemeLib(): RuntimeGtkThemeLib | null {
	const bridge = (globalThis as Record<string, any>).__SHELL_RUNTIME__;
	const mod = bridge?.['#gtk/theme'] ?? bridge?.['svelte-gjs/theme'];
	return mod && typeof mod === 'object' ? (mod as RuntimeGtkThemeLib) : null;
}

export function clamp(v: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, v));
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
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
	return { r: 134, g: 183, b: 232 };
}

export function rgbToHex(r: number, g: number, b: number): string {
	const byte = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, '0');
	return `#${byte(r)}${byte(g)}${byte(b)}`;
}

export function hexToRgba(hex: string, alpha: number): string {
	const { r, g, b } = hexToRgb(hex);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function srgbToLinear(c255: number): number {
	const s = clamp(c255, 0, 255) / 255;
	return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function linearToSrgbByte(lin: number): number {
	const c = clamp(lin, 0, 1);
	const s = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
	return Math.round(clamp(s, 0, 1) * 255);
}

export function rgbToOklch(r: number, g: number, b: number): OklchColor {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.rgbToOklch === 'function') {
		return lib.rgbToOklch(r, g, b);
	}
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

	return { l: clamp(L, 0, 1), c: C, h: H };
}

export function oklchToLinearRgb(L: number, C: number, H: number): [number, number, number] {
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

export function isInSrgbGamut(lr: number, lg: number, lb: number): boolean {
	const eps = 1e-4;
	return lr >= -eps && lr <= 1 + eps && lg >= -eps && lg <= 1 + eps && lb >= -eps && lb <= 1 + eps;
}

export function oklchToHex(l: number, c: number, h: number): string {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.oklchToHex === 'function') {
		return lib.oklchToHex(l, c, h);
	}
	const L = clamp(l, 0, 1);
	const C = Math.max(0, c);
	const H = ((h % 360) + 360) % 360;
	if (L <= 0) return '#000000';
	if (L >= 1) return '#ffffff';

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
	return rgbToHex(linearToSrgbByte(lr), linearToSrgbByte(lg), linearToSrgbByte(lb));
}

export function hexToOklch(hex: string): OklchColor {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.hexToOklch === 'function') {
		return lib.hexToOklch(hex);
	}
	const { r, g, b } = hexToRgb(hex);
	return rgbToOklch(r, g, b);
}

export function relativeLuminance(hex: string): number {
	const { r, g, b } = hexToRgb(hex);
	return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(hexA: string, hexB: string): number {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.contrastRatio === 'function') {
		return lib.contrastRatio(hexA, hexB);
	}
	const l1 = relativeLuminance(hexA);
	const l2 = relativeLuminance(hexB);
	const lighter = Math.max(l1, l2);
	const darker = Math.min(l1, l2);
	return (lighter + 0.05) / (darker + 0.05);
}

export function ensureContrast(fgHex: string, bgHex: string, minRatio = 4.5): string {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.ensureContrast === 'function') {
		return lib.ensureContrast(fgHex, bgHex, minRatio);
	}
	const { r, g, b } = hexToRgb(fgHex);
	const normalizedFg = rgbToHex(r, g, b);
	if (contrastRatio(normalizedFg, bgHex) >= minRatio) {
		return normalizedFg;
	}

	const { l, c, h } = rgbToOklch(r, g, b);
	const bgLum = relativeLuminance(bgHex);

	const searchToward = (targetL: number): string | null => {
		const extremeHex = targetL >= 0.5 ? '#ffffff' : '#000000';
		if (contrastRatio(extremeHex, bgHex) < minRatio) return null;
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
	return (
		searchToward(preferred) ??
		searchToward(fallback) ??
		(contrastRatio('#ffffff', bgHex) >= contrastRatio('#000000', bgHex) ? '#ffffff' : '#000000')
	);
}

export function pickReadableOnColor(bgHex: string, darkFg = '#0b1018', lightFg = '#ffffff'): string {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.pickReadableOnColor === 'function') {
		return lib.pickReadableOnColor(bgHex, darkFg, lightFg);
	}
	return contrastRatio(bgHex, darkFg) >= contrastRatio(bgHex, lightFg) ? darkFg : lightFg;
}

export function resolveSchemeChroma(
	chroma: number,
	scheme: string,
	isLight: boolean
): { pChroma: number; sChroma: number; containerChroma: number } {
	const clean = (scheme || 'tonal-spot').trim().toLowerCase();
	if (clean === 'monochrome') {
		return { pChroma: 0.01, sChroma: 0.012, containerChroma: 0.008 };
	}
	if (clean === 'vibrant' || clean === 'expressive') {
		const boost = clean === 'vibrant' ? 2.2 : 1.7;
		return isLight
			? {
					pChroma: clamp(chroma * boost, 0.18, 0.27),
					sChroma: clamp(chroma * (boost - 0.25), 0.16, 0.24),
					containerChroma: clamp(chroma * 0.55, 0.05, 0.11)
				}
			: {
					pChroma: clamp(chroma * boost, 0.19, 0.27),
					sChroma: clamp(chroma * (boost - 0.3), 0.17, 0.25),
					containerChroma: clamp(chroma * 0.9, 0.08, 0.15)
				};
	}
	if (clean === 'fidelity') {
		return {
			pChroma: clamp(chroma * 1.0, 0.08, 0.22),
			sChroma: clamp(chroma * 0.9, 0.07, 0.19),
			containerChroma: clamp(chroma * 0.42, 0.03, 0.08)
		};
	}
	// Default: `tonal-spot` balanced glass chroma
	return isLight
		? {
				pChroma: clamp(chroma * 1.0, 0.09, 0.19),
				sChroma: clamp(chroma * 0.9, 0.08, 0.17),
				containerChroma: clamp(chroma * 0.32, 0.025, 0.06)
			}
		: {
				pChroma: clamp(chroma * 0.88, 0.075, 0.17),
				sChroma: clamp(chroma * 0.82, 0.065, 0.15),
				containerChroma: clamp(chroma * 0.36, 0.03, 0.075)
			};
}

/**
 * Derives WCAG 2.1 AA-verified Dark Mode (`glass`) accent tokens in perceptual OKLCH space.
 */
export function deriveDarkTokensFromOklch(
	hue: number,
	chroma: number,
	scheme = 'tonal-spot'
): ExtractedPaletteVariant {
	const h = ((hue % 360) + 360) % 360;
	const c = clamp(chroma, 0.04, 0.24);
	const { pChroma, sChroma, containerChroma } = resolveSchemeChroma(c, scheme, false);
	const isVibrant = scheme === 'vibrant' || scheme === 'expressive';

	const rawPrimary = oklchToHex(isVibrant ? 0.60 : 0.58, pChroma, h);
	const preferredInk = pickReadableOnColor(rawPrimary, '#0b1018', '#ffffff');
	const primary = ensureContrast(rawPrimary, preferredInk, 4.6);
	const onPrimary = pickReadableOnColor(primary, '#0b1018', '#ffffff');

	const rawSecondary = oklchToHex(isVibrant ? 0.74 : 0.82, sChroma, (h + 12) % 360);
	const secondary = ensureContrast(rawSecondary, '#2e2e32', 4.5);

	const primaryContainer = oklchToHex(0.31, containerChroma, h);

	return {
		primary,
		onPrimary,
		secondary,
		primaryContainer,
		info: secondary
	};
}

/**
 * Derives WCAG 2.1 AA-verified Light Mode (`glass-light`) accent tokens in perceptual OKLCH space.
 * Enforces >= 4.6:1 contrast against elevated daylight glass (`#e2e8f2`).
 */
export function deriveLightTokensFromOklch(
	hue: number,
	chroma: number,
	scheme = 'tonal-spot'
): ExtractedPaletteVariant {
	const h = ((hue % 360) + 360) % 360;
	const c = clamp(chroma, 0.06, 0.24);
	const { pChroma, sChroma, containerChroma } = resolveSchemeChroma(c, scheme, true);
	const isVibrant = scheme === 'vibrant' || scheme === 'expressive';

	const rawPrimary = oklchToHex(isVibrant ? 0.48 : 0.46, pChroma, h);
	const primary = ensureContrast(rawPrimary, '#e2e8f2', 4.6);

	const rawSecondary = oklchToHex(isVibrant ? 0.42 : 0.40, sChroma, (h + 12) % 360);
	const secondary = ensureContrast(rawSecondary, '#e2e8f2', 4.8);

	const primaryContainer = oklchToHex(0.92, containerChroma, h);
	const onPrimary = pickReadableOnColor(primary, '#14171f', '#ffffff');

	return {
		primary,
		onPrimary,
		secondary,
		primaryContainer,
		info: primary
	};
}

export function deriveTokensFromPatch(
	patch: ExtractedPalettePatch,
	isLight: boolean,
	scheme: string
): ExtractedPaletteVariant {
	const cleanScheme = (scheme || 'tonal-spot').trim().toLowerCase();
	if (cleanScheme === 'tonal-spot') {
		if (isLight && patch.light && typeof patch.light.primary === 'string') {
			return patch.light;
		}
		if (!isLight) {
			return {
				primary: patch.primary,
				onPrimary: patch.onPrimary,
				secondary: patch.secondary,
				primaryContainer: patch.primaryContainer,
				info: patch.info
			};
		}
	}
	if (typeof patch.hue === 'number' && Number.isFinite(patch.hue) && typeof patch.chroma === 'number' && Number.isFinite(patch.chroma)) {
		return isLight
			? deriveLightTokensFromOklch(patch.hue, patch.chroma, cleanScheme)
			: deriveDarkTokensFromOklch(patch.hue, patch.chroma, cleanScheme);
	}
	const seed = hexToOklch(patch.primary);
	const hue = Number.isFinite(patch.hue) && seed.c < 0.02 ? patch.hue : seed.h;
	const chroma = typeof patch.chroma === 'number' && Number.isFinite(patch.chroma)
		? patch.chroma
		: Math.max(0.11, seed.c * 1.4);
	return isLight
		? deriveLightTokensFromOklch(hue, chroma, cleanScheme)
		: deriveDarkTokensFromOklch(hue, chroma, cleanScheme);
}

/**
 * Perceptual OKLCH 36-bucket hue extractor operating directly on an RGB/RGBA pixel buffer.
 * Produces WCAG AA-verified dark & light glass accent patches or `null` for achromatic images.
 */
export function extractPatchFromPixels(
	pixels: Uint8Array,
	width: number,
	height: number,
	channels: number,
	rowstride: number
): ExtractedPalettePatch | null {
	if (width <= 0 || height <= 0 || channels < 3) return null;

	const BUCKETS = 36;
	const scores = new Float64Array(BUCKETS);
	const sumSin = new Float64Array(BUCKETS);
	const sumCos = new Float64Array(BUCKETS);
	const sumChroma = new Float64Array(BUCKETS);

	for (let y = 0; y < height; y++) {
		const rowOff = y * rowstride;
		for (let x = 0; x < width; x++) {
			const i = rowOff + x * channels;
			if (i + 2 >= pixels.length) continue;
			if (channels >= 4 && pixels[i + 3] < 128) continue;

			const { l, c, h } = rgbToOklch(pixels[i], pixels[i + 1], pixels[i + 2]);
			if (c < 0.035 || l < 0.12 || l > 0.92) continue;

			const bucket = Math.floor(h / 10) % BUCKETS;
			const lightWeight = 1 - Math.abs(l - 0.55) * 1.35;
			const weight = Math.pow(c, 1.35) * Math.max(0.15, lightWeight);

			const rad = (h * Math.PI) / 180;
			scores[bucket] += weight;
			sumSin[bucket] += Math.sin(rad) * weight;
			sumCos[bucket] += Math.cos(rad) * weight;
			sumChroma[bucket] += c * weight;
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
	const avgChroma = clamp(sumChroma[bestBucket] / bestScore, 0.05, 0.22);

	const dark = deriveDarkTokensFromOklch(avgHue, avgChroma);
	const light = deriveLightTokensFromOklch(avgHue, avgChroma);

	return {
		hue: Math.round(avgHue),
		chroma: Math.round(avgChroma * 1000) / 1000,
		...dark,
		light
	};
}

/**
 * Loads an image at thumbnail scale completely asynchronously via `Gio.File.read_async` +
 * `GdkPixbuf.Pixbuf.new_from_stream_at_scale_async` so startup/wallpaper changes never
 * block the GTK4 main loop.
 */
export function extractPatchFromImageAsync(
	filePath: string,
	maxDim = 64,
	cancellable: any = null
): Promise<ExtractedPalettePatch | null> {
	const Gio = getHostGI('Gio', '2.0');
	const GLib = getHostGI('GLib', '2.0');
	const GdkPixbuf = getHostGI('GdkPixbuf', '2.0');
	if (
		!filePath ||
		!Gio?.File?.new_for_path ||
		!GdkPixbuf?.Pixbuf?.new_from_stream_at_scale_async
	) {
		return Promise.resolve(null);
	}

	const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;

	return new Promise<ExtractedPalettePatch | null>((resolve) => {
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
							// Ignore stream close errors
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
									extractPatchFromPixels(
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
