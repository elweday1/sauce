/**
 * Dynamic Perceptual Palette & GdkPixbuf Image Extractor (`#gtk/theme`).
 *
 * Pure OKLCH / sRGB / HSL / WCAG color math and pixel extraction live in `#sys/color`.
 */

import '../runtime/polyfills.js';
import { getGI } from '../runtime/gi.js';
import {
	contrastRatio,
	ensureContrast,
	extractPaletteFromPixels,
	hexToOklch,
	hexToRgb,
	hslToHex,
	mixHex,
	oklchToHex,
	oklchToRgb,
	pickReadableOnColor,
	relativeLuminance,
	rgbToHex,
	rgbToHsl,
	rgbToOklch,
	type ExtractedPalette,
	type OklchColor,
	type RgbColor
} from '../../sys/color.ts';

export {
	contrastRatio,
	ensureContrast,
	extractPaletteFromPixels,
	hexToOklch,
	hexToRgb,
	hslToHex,
	mixHex,
	oklchToHex,
	oklchToRgb,
	pickReadableOnColor,
	relativeLuminance,
	rgbToHex,
	rgbToHsl,
	rgbToOklch,
	type ExtractedPalette,
	type OklchColor,
	type RgbColor
};

export type ThemeMode = 'dark' | 'light' | 'system';
export type ResolvedThemeMode = 'dark' | 'light';

export interface GenerateMaterialTokensOptions {
	highContrast?: boolean;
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
	prefix?: string;
	emitAdwaitaAccent?: boolean;
	extraVars?: Record<string, string>;
}

export interface ThemeEngineOptions extends ThemeCssOptions {
	seed?: string;
	mode?: ThemeMode;
	highContrast?: boolean;
	autoApply?: boolean;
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

/**
 * Loads an image at thumbnail resolution synchronously via `GdkPixbuf` and extracts a perceptual palette.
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
 * and extracts a perceptual palette without blocking the GTK4 main loop.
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
								const pixels = pb?.get_pixels?.();
								resolve(
									pb && pixels
										? extractPaletteFromPixels(
												pixels,
												pb.get_width(),
												pb.get_height(),
												pb.get_n_channels(),
												pb.get_rowstride()
											)
										: null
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
