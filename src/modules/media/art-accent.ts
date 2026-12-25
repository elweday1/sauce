/**
 * Zero-subprocess Album Art Accent Color Extractor powered by `#ui/theme`.
 *
 * Extracts a vivid, dark-mode WCAG-readable accent + companion duet voice color
 * from cover artwork and caches results per file path.
 */

import { createSubscriber } from 'svelte/reactivity';
import { desktopStyle, extractPaletteFromFileAsync, hexToRgb, hslToHex, type ExtractedPalette } from '#ui/theme';

export interface ArtAccent {
	/** Primary readable accent RGB in [0..1] for Cairo drawing */
	r: number;
	g: number;
	b: number;
	/** Stable cached `[r, g, b]` tuple for zero-churn prop passing */
	rgb: [number, number, number];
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
	rgb: [0.733, 0.82, 0.898],
	r2: 0.56,
	g2: 0.74,
	b2: 0.92,
	hex: '#bbd1e5'
};

const MAX_CACHE_ENTRIES = 64;
const cache = new Map<string, ArtAccent>();
const inFlight = new Map<string, Promise<ArtAccent>>();

let notifyCacheUpdate: (() => void) | null = null;
const subscribeCache = createSubscriber((update) => {
	notifyCacheUpdate = update;
	return () => {
		notifyCacheUpdate = null;
	};
});

function peekCache(artPath: string): ArtAccent | undefined {
	const hit = cache.get(artPath);
	if (!hit) return undefined;
	cache.delete(artPath);
	cache.set(artPath, hit);
	return hit;
}

function putCache(artPath: string, accent: ArtAccent): void {
	if (cache.has(artPath)) {
		cache.delete(artPath);
	}
	while (cache.size >= MAX_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
	cache.set(artPath, accent);
}

function paletteToAccent(pal: ExtractedPalette | null): ArtAccent {
	if (!pal) return DEFAULT_ACCENT;

	// Lift lightness so dark-mode lyrics & visualizers always pass WCAG 4.5:1
	const primaryHex = hslToHex(pal.hue, Math.max(0.32, Math.min(0.68, pal.saturation)), 0.76);
	const duetHex = hslToHex((pal.hue + 100) % 360, Math.max(0.3, Math.min(0.6, pal.saturation)), 0.78);
	const c1 = hexToRgb(primaryHex);
	const c2 = hexToRgb(duetHex);

	const r = c1.r / 255;
	const g = c1.g / 255;
	const b = c1.b / 255;
	return {
		r,
		g,
		b,
		rgb: [r, g, b],
		r2: c2.r / 255,
		g2: c2.g / 255,
		b2: c2.b / 255,
		hex: primaryHex
	};
}

export function extractArtAccentAsync(artPath: string | null): Promise<ArtAccent> {
	const themeOverride = getThemePrimaryAccent();
	if (themeOverride) return Promise.resolve(themeOverride);
	if (!artPath) return Promise.resolve(DEFAULT_ACCENT);
	const hit = peekCache(artPath);
	if (hit) return Promise.resolve(hit);

	const pending = inFlight.get(artPath);
	if (pending) return pending;

	const task = extractPaletteFromFileAsync(artPath, 24)
		.then((pal) => {
			const res = paletteToAccent(pal);
			putCache(artPath, res);
			notifyCacheUpdate?.();
			return res;
		})
		.catch(() => {
			putCache(artPath, DEFAULT_ACCENT);
			notifyCacheUpdate?.();
			return DEFAULT_ACCENT;
		})
		.finally(() => {
			inFlight.delete(artPath);
		});

	inFlight.set(artPath, task);
	return task;
}

function getThemePrimaryAccent(): ArtAccent | null {
	try {
		const singleFamily = desktopStyle.getToken<boolean>('emphasis.singleColorFamily', false);
		if (!singleFamily) return null;
		const snap = (globalThis as Record<string, any>).__SHELL_THEME_SNAPSHOT__;
		const hex =
			(typeof snap?.primary === 'string' && snap.primary) ||
			(typeof snap?.palette?.primary === 'string' && snap.palette.primary) ||
			'';
		if (!hex) return null;
		const c = hexToRgb(hex);
		const r = c.r / 255;
		const g = c.g / 255;
		const b = c.b / 255;
		return { r, g, b, rgb: [r, g, b], r2: r, g2: g, b2: b, hex };
	} catch {
		return null;
	}
}

export function extractArtAccent(artPath: string | null): ArtAccent {
	const themeOverride = getThemePrimaryAccent();
	if (themeOverride) return themeOverride;
	if (!artPath) return DEFAULT_ACCENT;
	const hit = peekCache(artPath);
	if (hit) return hit;

	subscribeCache();
	void extractArtAccentAsync(artPath);
	return DEFAULT_ACCENT;
}
