/**
 * Perceptual wallpaper accent & dark-glass palette extractor, powered by `svelte-gjs/theme`.
 */

import {
	extractPaletteFromFile as coreExtractFromFile,
	extractPaletteFromPixels as coreExtractFromPixels,
	hslToHex,
	rgbToHsl
} from 'svelte-gjs/theme';

export interface ShellPalette {
	primary: string;
	secondary: string;
	primaryContainer: string;
	info: string;
	[key: string]: string;
}

export { rgbToHsl, hslToHex };

export interface ExtractedPalettePatch {
	hue: number;
	primary: string;
	secondary: string;
	primaryContainer: string;
	info: string;
}

function toGlassPatch(
	pal: ReturnType<typeof coreExtractFromPixels>
): ExtractedPalettePatch | null {
	if (!pal) return null;
	// Harmonious dark frosted-glass palette: calm slate-tinted primary + luminous secondary
	const sat = Math.max(0.22, Math.min(0.65, pal.saturation));
	const primary = hslToHex(pal.hue, Math.min(0.46, sat * 0.72), 0.52);
	const secondary = hslToHex(pal.hue, Math.min(0.62, sat * 0.88), 0.78);
	const primaryContainer = hslToHex(pal.hue, Math.min(0.28, sat * 0.45), 0.21);
	return {
		hue: Math.round(pal.hue),
		primary,
		secondary,
		primaryContainer,
		info: primary
	};
}

/** Pure pixel-buffer palette extractor backed by `svelte-gjs/theme`. */
export function extractPaletteFromPixels(
	pixels: Uint8Array,
	w: number,
	h: number,
	channels: number,
	rowstride: number
): ExtractedPalettePatch | null {
	return toGlassPatch(coreExtractFromPixels(pixels, w, h, channels, rowstride));
}

/** Extracts a harmonious accent palette from an image file on disk via `svelte-gjs/theme`. */
export function extractPaletteFromImage(filePath: string): ExtractedPalettePatch | null {
	if (!filePath) return null;
	return toGlassPatch(coreExtractFromFile(filePath, 64));
}

export function mergePalettePatch(base: ShellPalette, patch: ExtractedPalettePatch): ShellPalette {
	return {
		...base,
		primary: patch.primary,
		secondary: patch.secondary,
		primaryContainer: patch.primaryContainer,
		info: patch.info
	};
}
