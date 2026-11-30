/**
 * Zero-subprocess Album Art Accent Color Extractor powered by `svelte-gjs/theme`.
 *
 * Extracts a vivid, dark-mode WCAG-readable accent + companion duet voice color
 * from cover artwork and caches results per file path.
 */

import { extractPaletteFromFile, hexToRgb, hslToHex } from 'svelte-gjs/theme';

export interface ArtAccent {
	/** Primary readable accent RGB in [0..1] for Cairo drawing */
	r: number;
	g: number;
	b: number;
	/** Companion duet voice RGB in [0..1] */
	r2: number;
	g2: number;
	b2: number;
	/** CSS hex string e.g. `#8cb4d8` */
	hex: string;
}

const DEFAULT_ACCENT: ArtAccent = {
	r: 0.733,
	g: 0.82,
	b: 0.898,
	r2: 0.56,
	g2: 0.74,
	b2: 0.92,
	hex: '#bbd1e5'
};

const cache = new Map<string, ArtAccent>();

export function extractArtAccent(artPath: string | null): ArtAccent {
	if (!artPath) return DEFAULT_ACCENT;
	const hit = cache.get(artPath);
	if (hit) return hit;

	const pal = extractPaletteFromFile(artPath, 24);
	if (!pal) {
		cache.set(artPath, DEFAULT_ACCENT);
		return DEFAULT_ACCENT;
	}

	// Lift lightness so dark-mode lyrics & visualizers always pass WCAG 4.5:1
	const primaryHex = hslToHex(pal.hue, Math.max(0.32, Math.min(0.68, pal.saturation)), 0.76);
	const duetHex = hslToHex((pal.hue + 100) % 360, Math.max(0.3, Math.min(0.6, pal.saturation)), 0.78);
	const c1 = hexToRgb(primaryHex);
	const c2 = hexToRgb(duetHex);

	const res: ArtAccent = {
		r: c1.r / 255,
		g: c1.g / 255,
		b: c1.b / 255,
		r2: c2.r / 255,
		g2: c2.g / 255,
		b2: c2.b / 255,
		hex: primaryHex
	};
	cache.set(artPath, res);
	return res;
}
