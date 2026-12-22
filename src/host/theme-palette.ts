/** Extracted from theme-manager.ts (pure refactor). */
import { getHostGI } from './env.ts';
import {
	clamp,
	contrastRatio,
	ensureContrast,
	hexToOklch,
	hexToRgb,
	hexToRgba,
	isInSrgbGamut,
	linearToSrgbByte,
	oklchToHex,
	oklchToLinearRgb,
	pickReadableOnColor,
	relativeLuminance,
	rgbToHex,
	rgbToOklch,
	srgbToLinear,
	type OklchColor
} from '../sys/color.ts';

export {
	clamp,
	contrastRatio,
	ensureContrast,
	hexToOklch,
	hexToRgb,
	hexToRgba,
	isInSrgbGamut,
	linearToSrgbByte,
	oklchToHex,
	oklchToLinearRgb,
	pickReadableOnColor,
	relativeLuminance,
	rgbToHex,
	rgbToOklch,
	srgbToLinear,
	type OklchColor
};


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
