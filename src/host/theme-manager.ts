/**
 * Layer-1 Modular Theme Manager (`HostThemeManager`).
 *
 * Pure TypeScript — ZERO Svelte runes, ZERO static `gi://`/`node:*` imports, ZERO
 * imports of `src/providers/*` or `src/modules/*`. Works identically in GJS GTK4
 * runtime and headless Node.js unit tests.
 *
 * Features:
 * - Built-in metadata for core skins (`glass`, `glass-light`, `high-contrast`)
 * - Custom `~/.config/shell/themes/*.css` auto-discovery & live `Gio.FileMonitor` hot-reload (150ms debounce)
 * - Async perceptual wallpaper palette extraction (`Gio.File.read_async` + `GdkPixbuf.new_from_stream_at_scale_async`)
 *   with WCAG 2.1 AA (>= 4.5:1) contrast guardrails
 * - Persistent state (`~/.local/state/shell/theme_state.json`) respecting `SHELL_THEME_STYLE` and KDL overrides
 * - System app theme-sync (`~/.config/shell/generated/{gtk4.css,gtk3.css,kitty.conf,ghostty.conf,foot.ini,qt6ct.conf,kdeglobals}`,
 *   opt-in GTK3/GTK4 `@import` auto-wiring, and standard `Gio.Settings` `color-scheme`); providers/modules
 *   subscribe to `host:theme-changed` for any backend-specific color sync.
 * - Full `theme` IPC target (`style`, `list`, `export`, `reload`, `extract`, `reset`, `auto`, `dark`, `light`, `toggle`, `getMode`, `status`)
 * - 100% lean in minimal/standalone modes: zero eager image extraction, file writes, or subprocesses on boot.
 */

import type { HostMode, HostThemeConfig } from './config.ts';

type ColorSchemePreference = 'prefer-dark' | 'prefer-light' | 'default';
import { extractThemeVariantCss, type HostCssLoader } from './css-loader.ts';
import {
	fileExistsSync,
	findProgramInPathSync,
	getEnv,
	getHomeDir,
	getHostGI,
	getNodeBuiltin,
	getUserConfigDir,
	readTextFileSync
} from './env.ts';
import type { ShellHost } from './index.ts';

// =============================================================================
// Public Types
// =============================================================================

export interface ThemeStyleInfo {
	id: string;
	label: string;
	description: string;
	custom: boolean;
	isLight: boolean;
}

export interface ThemeSnapshot {
	style: string;
	label: string;
	isLight: boolean;
	primary: string;
	secondary: string;
	autoWallpaperTheme: boolean;
	externalAppSync: boolean;
	extracted: boolean;
	themesDir: string;
	available: readonly ThemeStyleInfo[];
}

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

export interface ThemeSyncPayload {
	style: string;
	primary: string;
	secondary: string;
	isLight: boolean;
	surface?: string;
	background?: string;
	fg?: string;
	muted?: string;
	border?: string;
}

export interface HostThemeManagerOptions {
	host: ShellHost;
	builtinThemes: Record<string, () => Promise<string>>;
	mode: HostMode;
	initialAutoWallpaperTheme?: boolean;
	/** Optional override for custom themes directory (defaults to `~/.config/shell/themes`). */
	themesDir?: string;
	/** Optional override for persisted state file (defaults to `~/.local/state/shell/theme_state.json`). */
	statePath?: string;
	/** When `true` in `desktop` mode, runs system theme-sync once on boot (default `false`). */
	syncOnStart?: boolean;
	onWarn?: (message: string) => void;
}

interface PaletteTokens {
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

interface InternalStyleMeta {
	readonly id: string;
	readonly label: string;
	readonly description: string;
	readonly isLight: boolean;
	readonly custom: boolean;
	readonly filePath?: string;
	readonly css?: string;
	readonly paletteOverride?: Partial<PaletteTokens>;
}

interface PersistedThemeState {
	style: string;
	lastDarkStyle: string;
	autoWallpaperTheme: boolean;
	externalAppSync?: boolean;
	customPatch: ExtractedPalettePatch | null;
}

// =============================================================================
// Built-In Skin Catalog (`glass`, `glass-light`, `high-contrast` + custom CSS)
// =============================================================================

const SAFE_STYLE_ID_RE = /^[a-zA-Z0-9._-]+$/;

const DEFAULT_GLASS_PALETTE: PaletteTokens = {
	primary: '#5b6f82',
	onPrimary: '#ffffff',
	primaryContainer: '#2e2e32',
	secondary: '#bbd1e5',
	surface: '#222226',
	surfaceText: '#ffffff',
	surfaceVariant: '#2e2e32',
	surfaceVariantText: '#bababa',
	background: '#1c1c20',
	outline: '#485260',
	surfaceContainer: '#28282c',
	surfaceContainerHigh: '#2e2e32',
	error: '#c01c28',
	warning: '#f5c211',
	info: '#bbd1e5'
};

export const BUILTIN_THEME_META: Readonly<Record<string, Omit<InternalStyleMeta, 'custom'>>> =
	Object.freeze({
		glass: {
			id: 'glass',
			label: 'Glass',
			description: 'Liquid Frosted Glass',
			isLight: false
		},
		'glass-light': {
			id: 'glass-light',
			label: 'Glass Light',
			description: 'Daylight Frosted Glass (Light)',
			isLight: true,
			paletteOverride: {
				primary: '#1f56b8',
				onPrimary: '#ffffff',
				primaryContainer: '#dce7fa',
				secondary: '#174494',
				surface: '#f5f7fb',
				surfaceText: '#14171f',
				surfaceVariant: '#e8edf5',
				surfaceVariantText: '#444b5a',
				background: '#eef2f8',
				outline: '#bcc4d4',
				surfaceContainer: '#edf1f7',
				surfaceContainerHigh: '#e2e8f2',
				error: '#b91c1c',
				warning: '#9a5200',
				info: '#1f56b8'
			}
		},
		'high-contrast': {
			id: 'high-contrast',
			label: 'High Contrast',
			description: 'WCAG AAA High Contrast',
			isLight: false,
			paletteOverride: {
				primary: '#ffe600',
				onPrimary: '#000000',
				primaryContainer: '#262200',
				secondary: '#70e1ff',
				surface: '#000000',
				surfaceText: '#ffffff',
				surfaceVariant: '#0a0a0a',
				surfaceVariantText: '#e5e5e5',
				background: '#000000',
				outline: '#ffffff',
				surfaceContainer: '#0a0a0a',
				surfaceContainerHigh: '#141414',
				error: '#ff7a8a',
				warning: '#ffe600',
				info: '#70e1ff'
			}
		}
	});

const BUILTIN_STYLE_ORDER: readonly string[] = ['glass', 'glass-light', 'high-contrast'];

// =============================================================================
// Perceptual OKLCH Color Math & WCAG 2.1 AA Guardrails
// (Delegates to `#gtk/theme` on the shared runtime bridge in GJS, with an
//  identical Ottosson 2020 pure-TS implementation for headless Node tests.)
// =============================================================================

interface OklchColor {
	l: number;
	c: number;
	h: number;
}

interface RuntimeGtkThemeLib {
	rgbToOklch?: (r: number, g: number, b: number) => OklchColor;
	oklchToHex?: (l: number, c: number, h: number) => string;
	hexToOklch?: (hex: string) => OklchColor;
	contrastRatio?: (a: string, b: string) => number;
	ensureContrast?: (fg: string, bg: string, minRatio?: number) => string;
	pickReadableOnColor?: (bg: string, darkFg?: string, lightFg?: string) => string;
}

function getRuntimeThemeLib(): RuntimeGtkThemeLib | null {
	const bridge = (globalThis as Record<string, any>).__SHELL_RUNTIME__;
	const mod = bridge?.['#gtk/theme'] ?? bridge?.['svelte-gjs/theme'];
	return mod && typeof mod === 'object' ? (mod as RuntimeGtkThemeLib) : null;
}

function clamp(v: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, v));
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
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

function rgbToHex(r: number, g: number, b: number): string {
	const byte = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, '0');
	return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function hexToRgba(hex: string, alpha: number): string {
	const { r, g, b } = hexToRgb(hex);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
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

function rgbToOklch(r: number, g: number, b: number): OklchColor {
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
	return lr >= -eps && lr <= 1 + eps && lg >= -eps && lg <= 1 + eps && lb >= -eps && lb <= 1 + eps;
}

function oklchToHex(l: number, c: number, h: number): string {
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

function hexToOklch(hex: string): OklchColor {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.hexToOklch === 'function') {
		return lib.hexToOklch(hex);
	}
	const { r, g, b } = hexToRgb(hex);
	return rgbToOklch(r, g, b);
}

function relativeLuminance(hex: string): number {
	const { r, g, b } = hexToRgb(hex);
	return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(hexA: string, hexB: string): number {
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

function ensureContrast(fgHex: string, bgHex: string, minRatio = 4.5): string {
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

function pickReadableOnColor(bgHex: string, darkFg = '#0b1018', lightFg = '#ffffff'): string {
	const lib = getRuntimeThemeLib();
	if (typeof lib?.pickReadableOnColor === 'function') {
		return lib.pickReadableOnColor(bgHex, darkFg, lightFg);
	}
	return contrastRatio(bgHex, darkFg) >= contrastRatio(bgHex, lightFg) ? darkFg : lightFg;
}

function isLightHex(hex: string): boolean {
	const { r, g, b } = hexToRgb(hex);
	const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
	return lum > 0.62;
}

/**
 * Derives WCAG 2.1 AA-verified Dark Mode (`glass`) accent tokens in perceptual OKLCH space.
 */
function deriveDarkTokensFromOklch(hue: number, chroma: number): ExtractedPaletteVariant {
	const h = ((hue % 360) + 360) % 360;
	const c = clamp(chroma, 0.04, 0.22);

	// Calm frosted-glass primary dark enough for crisp #ffffff glyphs (>= 4.6:1 WCAG AA)
	const rawPrimary = oklchToHex(0.50, clamp(c * 0.52, 0.04, 0.11), h);
	const primary = ensureContrast(rawPrimary, '#ffffff', 4.6);

	// Airy ice-tinted secondary highlight (>= 4.5:1 on elevated dark glass #2e2e32)
	const rawSecondary = oklchToHex(0.84, clamp(c * 0.58, 0.045, 0.12), (h + 10) % 360);
	const secondary = ensureContrast(rawSecondary, '#2e2e32', 4.5);

	const primaryContainer = oklchToHex(0.28, clamp(c * 0.28, 0.02, 0.06), h);
	const onPrimary = pickReadableOnColor(primary, '#0b1018', '#ffffff');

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
 * Enforces >= 4.6:1 contrast against elevated daylight glass (`#e2e8f2`), which simultaneously
 * guarantees >= 5.7:1 contrast for `#ffffff` glyphs on primary interactive controls.
 */
function deriveLightTokensFromOklch(hue: number, chroma: number): ExtractedPaletteVariant {
	const h = ((hue % 360) + 360) % 360;
	const c = clamp(chroma, 0.06, 0.22);

	const rawPrimary = oklchToHex(0.46, clamp(c * 0.92, 0.075, 0.18), h);
	const primary = ensureContrast(rawPrimary, '#e2e8f2', 4.6);

	const rawSecondary = oklchToHex(0.40, clamp(c * 0.84, 0.065, 0.16), (h + 12) % 360);
	const secondary = ensureContrast(rawSecondary, '#e2e8f2', 4.8);

	const primaryContainer = oklchToHex(0.92, clamp(c * 0.26, 0.02, 0.055), h);
	const onPrimary = pickReadableOnColor(primary, '#14171f', '#ffffff');

	return {
		primary,
		onPrimary,
		secondary,
		primaryContainer,
		info: primary
	};
}

function deriveLightTokensFromPatch(patch: ExtractedPalettePatch): ExtractedPaletteVariant {
	if (patch.light && typeof patch.light.primary === 'string') {
		return patch.light;
	}
	const seed = hexToOklch(patch.primary);
	const hue = Number.isFinite(patch.hue) && seed.c < 0.02 ? patch.hue : seed.h;
	const chroma = typeof patch.chroma === 'number' && Number.isFinite(patch.chroma)
		? patch.chroma
		: Math.max(0.11, seed.c * 1.4);
	return deriveLightTokensFromOklch(hue, chroma);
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
function extractPatchFromImageAsync(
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

// =============================================================================
// Dual-Runtime Filesystem & State Helpers
// =============================================================================

function getUserStateDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_state_dir === 'function') {
		try {
			const dir = GLib.get_user_state_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_STATE_HOME') ?? `${getHomeDir()}/.local/state`;
}

function getUserCacheDir(): string {
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.get_user_cache_dir === 'function') {
		try {
			const dir = GLib.get_user_cache_dir();
			if (dir) return String(dir);
		} catch {
			// Fall through
		}
	}
	return getEnv('XDG_CACHE_HOME') ?? `${getHomeDir()}/.cache`;
}

interface WriteTextFileOptions {
	private?: boolean;
	cancellable?: any;
}

/**
 * Non-blocking atomic UTF-8 file writer using `Gio.File.replace_contents_bytes_async` /
 * `replace_contents_async` in GJS (or `node:fs/promises` in Node.js tests).
 * When `options.private` is `true`, enforces `0700` parent directory and `0600` file permissions.
 */
async function writeTextFileAsync(
	filePath: string,
	content: string,
	options: WriteTextFileOptions = {}
): Promise<boolean> {
	const isPrivate = Boolean(options.private);
	const dirMode = isPrivate ? 0o700 : 0o755;
	const fileMode = isPrivate ? 0o600 : 0o644;

	const Gio = getHostGI('Gio', '2.0');
	const GLib = getHostGI('GLib', '2.0');
	if (Gio?.File && GLib) {
		try {
			const dir =
				typeof GLib.path_get_dirname === 'function'
					? GLib.path_get_dirname(filePath)
					: filePath.slice(0, filePath.lastIndexOf('/'));
			if (dir && typeof GLib.mkdir_with_parents === 'function') {
				GLib.mkdir_with_parents(dir, dirMode);
				if (isPrivate) {
					try {
						Gio.File.new_for_path(dir).set_attribute_uint32?.(
							'unix::mode',
							0o700,
							Gio.FileQueryInfoFlags?.NONE ?? 0,
							null
						);
					} catch {
						// Ignore filesystems without unix::mode
					}
				}
			}

			const encoded = new TextEncoder().encode(content);
			const file = Gio.File.new_for_path(filePath);
			const flags =
				(isPrivate ? (Gio.FileCreateFlags?.PRIVATE ?? 1) : (Gio.FileCreateFlags?.NONE ?? 0)) |
				(Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);

			return await new Promise<boolean>((resolve) => {
				const onDone = (f: any, res: any) => {
					try {
						f.replace_contents_finish(res);
						if (isPrivate) {
							try {
								f.set_attribute_uint32?.(
									'unix::mode',
									0o600,
									Gio.FileQueryInfoFlags?.NONE ?? 0,
									null
								);
							} catch {
								// Ignore filesystems without unix::mode
							}
						}
						resolve(true);
					} catch {
						resolve(false);
					}
				};

				try {
					if (typeof file.replace_contents_bytes_async === 'function' && GLib.Bytes) {
						file.replace_contents_bytes_async(
							new GLib.Bytes(encoded),
							null,
							false,
							flags,
							options.cancellable ?? null,
							onDone
						);
					} else if (typeof file.replace_contents_async === 'function') {
						file.replace_contents_async(
							encoded,
							null,
							false,
							flags,
							options.cancellable ?? null,
							onDone
						);
					} else {
						resolve(false);
					}
				} catch {
					resolve(false);
				}
			});
		} catch {
			return false;
		}
	}

	const fsPromises = getNodeBuiltin<typeof import('node:fs/promises')>('node:fs/promises');
	if (fsPromises) {
		try {
			const slash = filePath.lastIndexOf('/');
			if (slash > 0) {
				await fsPromises.mkdir(filePath.slice(0, slash), { recursive: true, mode: dirMode });
			}
			await fsPromises.writeFile(filePath, content, { encoding: 'utf8', mode: fileMode });
			if (isPrivate) {
				await fsPromises.chmod(filePath, 0o600).catch(() => {});
			}
			return true;
		} catch {
			return false;
		}
	}

	return false;
}

function readJsonFileSync<T>(filePath: string): T | null {
	const text = readTextFileSync(filePath);
	if (!text) return null;
	try {
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}

function titleCaseStyle(id: string): string {
	return id
		.split(/[-_]+/)
		.filter(Boolean)
		.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
		.join(' ');
}

function parseCustomStyleMeta(id: string, filePath: string, css: string): InternalStyleMeta {
	// If a custom CSS file contains multi-variant `@variant` sections (e.g. exported `glass.css`),
	// inspect the section corresponding to `id` so later variants do not skew base polarity/tokens.
	const inspectedCss = /\/\*\s*@variant\s+[a-z0-9_-]+\s*\*\//i.test(css)
		? extractThemeVariantCss(
				css,
				id === 'glass-light' ? 'light' : id === 'high-contrast' ? 'high-contrast' : 'dark'
			)
		: css;

	const grabHex = (token: string): string | undefined => {
		const re = new RegExp(`${token}\\s*:\\s*(#[0-9a-fA-F]{6})\\b`, 'g');
		let last: string | undefined;
		let m: RegExpExecArray | null;
		while ((m = re.exec(inspectedCss)) !== null) {
			last = m[1];
		}
		return last;
	};
	const primary = grabHex('--shell-primary');
	const secondary = grabHex('--shell-secondary');
	const surface = grabHex('--shell-surface');
	const surfaceText = grabHex('--shell-fg');
	const surfaceVariantText = grabHex('--shell-fg-muted');
	const background = grabHex('--shell-bg');
	const outline = grabHex('--shell-outline') ?? grabHex('--shell-border');

	const isLight =
		/@theme-light\b/i.test(inspectedCss) || (surface ? isLightHex(surface) : false);
	const labelMatch = inspectedCss.match(/@theme-label\s+([^\n*]+)/i);
	const descMatch = inspectedCss.match(/@theme-description\s+([^\n*]+)/i);

	const paletteOverride: Partial<PaletteTokens> = {};
	if (primary) {
		paletteOverride.primary = primary;
		paletteOverride.onPrimary = pickReadableOnColor(primary, '#0b1018', '#ffffff');
	}
	if (secondary) paletteOverride.secondary = secondary;
	if (surface) paletteOverride.surface = surface;
	if (surfaceText) paletteOverride.surfaceText = surfaceText;
	if (surfaceVariantText) paletteOverride.surfaceVariantText = surfaceVariantText;
	if (background) paletteOverride.background = background;
	if (outline) paletteOverride.outline = outline;

	return {
		id,
		label: labelMatch?.[1]?.trim() || titleCaseStyle(id),
		description: descMatch?.[1]?.trim() || 'Custom CSS theme',
		isLight,
		custom: true,
		filePath,
		css,
		paletteOverride: Object.keys(paletteOverride).length > 0 ? paletteOverride : undefined
	};
}

function scanCustomThemesDir(themesDir: string): Record<string, InternalStyleMeta> {
	const result: Record<string, InternalStyleMeta> = {};
	if (!themesDir || !fileExistsSync(themesDir)) return result;

	const Gio = getHostGI('Gio', '2.0');
	if (Gio?.File) {
		try {
			const dir = Gio.File.new_for_path(themesDir);
			if (!dir.query_exists(null)) return result;
			const enumerator = dir.enumerate_children(
				'standard::name,standard::type',
				Gio.FileQueryInfoFlags.NONE,
				null
			);
			let info: any;
			while ((info = enumerator.next_file(null)) !== null) {
				const name = String(info.get_name?.() ?? '');
				if (!name.endsWith('.css')) continue;
				const id = name.slice(0, -4).trim();
				if (!id || id === '.' || id === '..' || !SAFE_STYLE_ID_RE.test(id)) continue;
				const fullPath = `${themesDir}/${name}`;
				const css = readTextFileSync(fullPath);
				if (css && css.trim().length > 0) {
					result[id] = parseCustomStyleMeta(id, fullPath, css);
				}
			}
			enumerator.close(null);
			return result;
		} catch {
			return result;
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			for (const entry of fs.readdirSync(themesDir)) {
				if (!entry.endsWith('.css')) continue;
				const id = entry.slice(0, -4).trim();
				if (!id || id === '.' || id === '..' || !SAFE_STYLE_ID_RE.test(id)) continue;
				const fullPath = `${themesDir}/${entry}`;
				const css = readTextFileSync(fullPath);
				if (css && css.trim().length > 0) {
					result[id] = parseCustomStyleMeta(id, fullPath, css);
				}
			}
		} catch {
			// Ignore unreadable directory
		}
	}

	return result;
}

/** Reads optional cached palette JSON (`~/.cache/shell/palette.json`). */
function loadExternalCachedPalette(): Partial<PaletteTokens> | null {
	const cacheDir = getUserCacheDir().replace(/\/+$/, '');
	const doc = readJsonFileSync<Record<string, any>>(`${cacheDir}/shell/palette.json`);
	const dark = doc?.colors?.dark;
	if (!dark || typeof dark !== 'object') return null;
	const patch: Partial<PaletteTokens> = {};
	if (typeof dark.primary === 'string') patch.primary = dark.primary;
	if (typeof dark.primaryText === 'string') patch.onPrimary = dark.primaryText;
	if (typeof dark.primaryContainer === 'string') patch.primaryContainer = dark.primaryContainer;
	if (typeof dark.secondary === 'string') patch.secondary = dark.secondary;
	if (typeof dark.surface === 'string') patch.surface = dark.surface;
	if (typeof dark.surfaceText === 'string') patch.surfaceText = dark.surfaceText;
	if (typeof dark.background === 'string') patch.background = dark.background;
	if (typeof dark.info === 'string') patch.info = dark.info;
	return Object.keys(patch).length > 0 ? patch : null;
}

function buildDynamicPaletteCss(palette: PaletteTokens, isLight = false): string {
	const onPrimary = pickReadableOnColor(palette.primary, isLight ? '#14171f' : '#0b1018', '#ffffff');
	const onSecondary = pickReadableOnColor(
		palette.secondary,
		isLight ? '#14171f' : '#0b1018',
		'#ffffff'
	);
	const accentColor = isLight ? palette.primary : palette.secondary;
	const activePillAlpha = isLight ? 0.16 : 0.42;
	return [
		`/* Dynamic glass wallpaper palette tokens (${isLight ? 'light' : 'dark'}) */`,
		`@define-color accent_color ${accentColor};`,
		`@define-color accent_bg_color ${palette.primary};`,
		`@define-color accent_fg_color ${onPrimary};`,
		`@define-color shell_primary ${palette.primary};`,
		`@define-color shell_secondary ${palette.secondary};`,
		`@define-color shell_primary_container ${palette.primaryContainer};`,
		``,
		`:root {`,
		`\t--accent-color: ${accentColor};`,
		`\t--accent-bg-color: ${palette.primary};`,
		`\t--accent-fg-color: ${onPrimary};`,
		`\t--shell-primary: ${palette.primary};`,
		`\t--shell-on-primary: ${onPrimary};`,
		`\t--shell-primary-container: ${palette.primaryContainer};`,
		`\t--shell-secondary: ${palette.secondary};`,
		`\t--shell-on-secondary: ${onSecondary};`,
		`\t--shell-info: ${palette.info};`,
		`\t--shell-focus-ring: ${accentColor};`,
		`\t--shell-pill-active-bg: ${hexToRgba(palette.primary, activePillAlpha)};`,
		`}`,
		``
	].join('\n');
}

// =============================================================================
// System-Wide App Theme Sync (GTK3/4, Kitty, Ghostty, Foot, Niri, Color-Scheme)
// =============================================================================

function resolveSyncSurfacePalette(payload: ThemeSyncPayload): {
	bg: string;
	surface: string;
	fg: string;
	muted: string;
	border: string;
} {
	if (payload.background && payload.surface && payload.fg) {
		return {
			bg: payload.background,
			surface: payload.surface,
			fg: payload.fg,
			muted: payload.muted ?? (payload.isLight ? '#544f47' : '#949eb0'),
			border: payload.border ?? (payload.isLight ? '#cdc6b8' : '#2e3442')
		};
	}
	const s = payload.style.toLowerCase();
	if (payload.isLight || s === 'glass-light') {
		return {
			bg: payload.background ?? '#eef2f8',
			surface: payload.surface ?? '#f5f7fb',
			fg: payload.fg ?? '#14171f',
			muted: payload.muted ?? '#444b5a',
			border: payload.border ?? '#bcc4d4'
		};
	}
	if (s === 'high-contrast') {
		return {
			bg: '#000000',
			surface: '#0a0a0a',
			fg: '#ffffff',
			muted: '#e5e5e5',
			border: '#ffffff'
		};
	}
	return {
		bg: payload.background ?? '#1c1c20',
		surface: payload.surface ?? '#222226',
		fg: payload.fg ?? '#ffffff',
		muted: payload.muted ?? '#bababa',
		border: payload.border ?? '#2e2e32'
	};
}

function stripHash(hex: string): string {
	return hex.replace(/^#/, '');
}

function hexToRgbTuple(hex: string): string {
	const { r, g, b } = hexToRgb(hex);
	return `${r},${g},${b}`;
}

function toQtArgb(hex: string, alphaHex = 'ff'): string {
	const { r, g, b } = hexToRgb(hex);
	return `#${alphaHex}${stripHash(rgbToHex(r, g, b))}`;
}

function shiftLightness(hex: string, deltaL: number): string {
	const { l, c, h } = hexToOklch(hex);
	return oklchToHex(clamp(l + deltaL, 0, 1), c, h);
}

const SHELL_AUTO_SYNC_MARKER = '/* shell-auto-sync */';

function stripAutoSyncImport(content: string): string {
	return content.replace(/^[^\r\n]*\/\*\s*shell-auto-sync\s*\*\/[^\r\n]*(?:\r?\n|$)/gm, '');
}

function injectAutoSyncImport(content: string | null, importLine: string): string {
	if (!content) return `${importLine}\n`;
	const stripped = stripAutoSyncImport(content);
	return stripped.length > 0 ? `${importLine}\n${stripped}` : `${importLine}\n`;
}

/**
 * Safely injects or removes a single marked `@import url("..."); /* shell-auto-sync *\/` line
 * at the top of `~/.config/gtk-4.0/gtk.css` and `~/.config/gtk-3.0/gtk.css`.
 * Preserves 100% of existing user CSS and is idempotent across repeated calls.
 */
async function syncExternalGtkImportsAsync(
	enabled: boolean,
	cancellable: any = null
): Promise<string[]> {
	const configDir = getUserConfigDir().replace(/\/+$/, '');
	if (!configDir) return [];

	const entries: Array<{ cssPath: string; importLine: string }> = [
		{
			cssPath: `${configDir}/gtk-4.0/gtk.css`,
			importLine: `@import url("../shell/generated/gtk4.css"); ${SHELL_AUTO_SYNC_MARKER}`
		},
		{
			cssPath: `${configDir}/gtk-3.0/gtk.css`,
			importLine: `@import url("../shell/generated/gtk3.css"); ${SHELL_AUTO_SYNC_MARKER}`
		}
	];

	const updated: string[] = [];
	await Promise.all(
		entries.map(async ({ cssPath, importLine }) => {
			const existing = readTextFileSync(cssPath);
			if (enabled) {
				const next = injectAutoSyncImport(existing, importLine);
				if (existing === next) {
					updated.push(cssPath);
					return;
				}
				if (await writeTextFileAsync(cssPath, next, { cancellable })) {
					updated.push(cssPath);
				}
			} else {
				if (existing === null || !existing.includes(SHELL_AUTO_SYNC_MARKER)) {
					return;
				}
				const next = stripAutoSyncImport(existing);
				if (next === existing) return;
				if (await writeTextFileAsync(cssPath, next, { cancellable })) {
					updated.push(cssPath);
				}
			}
		})
	);
	return updated;
}

function buildQt6ctConf(
	payload: ThemeSyncPayload,
	pal: { bg: string; surface: string; fg: string; muted: string; border: string },
	primary: string,
	secondary: string,
	accentFg: string
): string {
	const lightShade = shiftLightness(pal.surface, payload.isLight ? 0.04 : 0.12);
	const midlightShade = shiftLightness(pal.surface, payload.isLight ? 0.02 : 0.06);
	const darkShade = shiftLightness(pal.bg, payload.isLight ? -0.14 : -0.06);
	const midShade = shiftLightness(pal.bg, payload.isLight ? -0.07 : -0.02);
	const altBase = shiftLightness(pal.surface, payload.isLight ? -0.03 : 0.04);
	const linkColor = payload.isLight ? primary : secondary;
	const linkVisited = shiftLightness(linkColor, payload.isLight ? -0.08 : -0.1);
	const inactiveHighlight = shiftLightness(primary, payload.isLight ? 0.14 : -0.1);
	const disabledFg = toQtArgb(pal.muted, '99');
	const placeholderFg = toQtArgb(pal.muted, '80');

	// QPalette::ColorRole order (0..21):
	// WindowText, Button, Light, Midlight, Dark, Mid, Text, BrightText, ButtonText, Base,
	// Window, Shadow, Highlight, HighlightedText, Link, LinkVisited, AlternateBase, NoRole,
	// ToolTipBase, ToolTipText, PlaceholderText, Accent
	const activeColors = [
		toQtArgb(pal.fg),
		toQtArgb(pal.surface),
		toQtArgb(lightShade),
		toQtArgb(midlightShade),
		toQtArgb(darkShade),
		toQtArgb(midShade),
		toQtArgb(pal.fg),
		toQtArgb(accentFg),
		toQtArgb(pal.fg),
		toQtArgb(pal.surface),
		toQtArgb(pal.bg),
		toQtArgb('#000000'),
		toQtArgb(primary),
		toQtArgb(accentFg),
		toQtArgb(linkColor),
		toQtArgb(linkVisited),
		toQtArgb(altBase),
		'#ff000000',
		toQtArgb(pal.surface),
		toQtArgb(pal.fg),
		placeholderFg,
		toQtArgb(primary)
	];

	const disabledColors = [
		disabledFg,
		toQtArgb(pal.surface),
		toQtArgb(lightShade),
		toQtArgb(midlightShade),
		toQtArgb(darkShade),
		toQtArgb(midShade),
		disabledFg,
		toQtArgb(accentFg),
		disabledFg,
		toQtArgb(pal.bg),
		toQtArgb(pal.bg),
		toQtArgb('#000000'),
		toQtArgb(pal.border),
		disabledFg,
		disabledFg,
		disabledFg,
		toQtArgb(altBase),
		'#ff000000',
		toQtArgb(pal.surface),
		disabledFg,
		placeholderFg,
		toQtArgb(pal.border)
	];

	const inactiveColors = [
		toQtArgb(pal.fg),
		toQtArgb(pal.surface),
		toQtArgb(lightShade),
		toQtArgb(midlightShade),
		toQtArgb(darkShade),
		toQtArgb(midShade),
		toQtArgb(pal.fg),
		toQtArgb(accentFg),
		toQtArgb(pal.fg),
		toQtArgb(pal.surface),
		toQtArgb(pal.bg),
		toQtArgb('#000000'),
		toQtArgb(inactiveHighlight),
		toQtArgb(accentFg),
		toQtArgb(linkColor),
		toQtArgb(linkVisited),
		toQtArgb(altBase),
		'#ff000000',
		toQtArgb(pal.surface),
		toQtArgb(pal.fg),
		placeholderFg,
		toQtArgb(inactiveHighlight)
	];

	return [
		`# Auto-generated by shell theme-sync (style: ${payload.style})`,
		`[ColorScheme]`,
		`active_colors=${activeColors.join(', ')}`,
		`disabled_colors=${disabledColors.join(', ')}`,
		`inactive_colors=${inactiveColors.join(', ')}`,
		''
	].join('\n');
}

function buildKdeGlobals(
	payload: ThemeSyncPayload,
	pal: { bg: string; surface: string; fg: string; muted: string; border: string },
	primary: string,
	secondary: string,
	accentFg: string
): string {
	const altView = shiftLightness(pal.surface, payload.isLight ? -0.03 : 0.04);
	const linkColor = payload.isLight ? primary : secondary;
	const negative = payload.isLight ? '#b91c1c' : '#e05252';
	const neutral = payload.isLight ? '#9a5200' : '#f5c211';
	const positive = payload.isLight ? '#15803d' : '#4ade80';

	return [
		`# Auto-generated by shell theme-sync (style: ${payload.style})`,
		`[General]`,
		`ColorScheme=Shell${payload.isLight ? 'Light' : 'Dark'}`,
		`Name=Shell (${payload.style})`,
		`shadeSortColumn=true`,
		``,
		`[Colors:Window]`,
		`BackgroundNormal=${hexToRgbTuple(pal.bg)}`,
		`BackgroundAlternate=${hexToRgbTuple(pal.surface)}`,
		`ForegroundNormal=${hexToRgbTuple(pal.fg)}`,
		`ForegroundInactive=${hexToRgbTuple(pal.muted)}`,
		`ForegroundActive=${hexToRgbTuple(linkColor)}`,
		`ForegroundLink=${hexToRgbTuple(linkColor)}`,
		`ForegroundVisited=${hexToRgbTuple(primary)}`,
		`ForegroundNegative=${hexToRgbTuple(negative)}`,
		`ForegroundNeutral=${hexToRgbTuple(neutral)}`,
		`ForegroundPositive=${hexToRgbTuple(positive)}`,
		`DecorationFocus=${hexToRgbTuple(primary)}`,
		`DecorationHover=${hexToRgbTuple(secondary)}`,
		``,
		`[Colors:View]`,
		`BackgroundNormal=${hexToRgbTuple(pal.surface)}`,
		`BackgroundAlternate=${hexToRgbTuple(altView)}`,
		`ForegroundNormal=${hexToRgbTuple(pal.fg)}`,
		`ForegroundInactive=${hexToRgbTuple(pal.muted)}`,
		`ForegroundActive=${hexToRgbTuple(linkColor)}`,
		`ForegroundLink=${hexToRgbTuple(linkColor)}`,
		`ForegroundVisited=${hexToRgbTuple(primary)}`,
		`ForegroundNegative=${hexToRgbTuple(negative)}`,
		`ForegroundNeutral=${hexToRgbTuple(neutral)}`,
		`ForegroundPositive=${hexToRgbTuple(positive)}`,
		`DecorationFocus=${hexToRgbTuple(primary)}`,
		`DecorationHover=${hexToRgbTuple(secondary)}`,
		``,
		`[Colors:Selection]`,
		`BackgroundNormal=${hexToRgbTuple(primary)}`,
		`BackgroundAlternate=${hexToRgbTuple(primary)}`,
		`ForegroundNormal=${hexToRgbTuple(accentFg)}`,
		`ForegroundInactive=${hexToRgbTuple(accentFg)}`,
		`ForegroundActive=${hexToRgbTuple(accentFg)}`,
		`ForegroundLink=${hexToRgbTuple(accentFg)}`,
		`ForegroundVisited=${hexToRgbTuple(accentFg)}`,
		`DecorationFocus=${hexToRgbTuple(secondary)}`,
		`DecorationHover=${hexToRgbTuple(secondary)}`,
		``,
		`[Colors:Button]`,
		`BackgroundNormal=${hexToRgbTuple(pal.surface)}`,
		`BackgroundAlternate=${hexToRgbTuple(pal.border)}`,
		`ForegroundNormal=${hexToRgbTuple(pal.fg)}`,
		`ForegroundInactive=${hexToRgbTuple(pal.muted)}`,
		`ForegroundActive=${hexToRgbTuple(linkColor)}`,
		`DecorationFocus=${hexToRgbTuple(primary)}`,
		`DecorationHover=${hexToRgbTuple(secondary)}`,
		''
	].join('\n');
}

async function writeSystemThemeSyncFilesAsync(
	payload: ThemeSyncPayload,
	cancellable: any = null
): Promise<string[]> {
	const configDir = getUserConfigDir().replace(/\/+$/, '');
	if (!configDir) return [];

	const pal = resolveSyncSurfacePalette(payload);
	const primary = payload.primary || '#5b6f82';
	const secondary = payload.secondary || primary;
	const accentFg = pickReadableOnColor(primary, '#0b1018', '#ffffff');
	const genDir = `${configDir}/shell/generated`;

	// 1. GTK4 / Libadwaita named colors
	const gtk4Css = [
		`/* Auto-generated by shell theme-sync (style: ${payload.style}) */`,
		`/* Import in ~/.config/gtk-4.0/gtk.css via: @import url("../shell/generated/gtk4.css"); */`,
		`@define-color accent_color ${primary};`,
		`@define-color accent_bg_color ${primary};`,
		`@define-color accent_fg_color ${accentFg};`,
		`@define-color window_bg_color ${pal.bg};`,
		`@define-color window_fg_color ${pal.fg};`,
		`@define-color view_bg_color ${pal.surface};`,
		`@define-color view_fg_color ${pal.fg};`,
		`@define-color headerbar_bg_color ${pal.surface};`,
		`@define-color headerbar_fg_color ${pal.fg};`,
		`@define-color card_bg_color ${pal.surface};`,
		`@define-color card_fg_color ${pal.fg};`,
		`@define-color popover_bg_color ${pal.surface};`,
		`@define-color popover_fg_color ${pal.fg};`,
		''
	].join('\n');

	// 2. GTK3 named colors
	const gtk3Css = [
		`/* Auto-generated by shell theme-sync (style: ${payload.style}) */`,
		`@define-color theme_selected_bg_color ${primary};`,
		`@define-color theme_selected_fg_color ${accentFg};`,
		`@define-color theme_bg_color ${pal.bg};`,
		`@define-color theme_fg_color ${pal.fg};`,
		`@define-color theme_base_color ${pal.surface};`,
		`@define-color theme_text_color ${pal.fg};`,
		`@define-color borders ${pal.border};`,
		''
	].join('\n');

	// 3. Terminal palettes (Kitty, Ghostty, Foot)
	const kittyConf = [
		`# Auto-generated by shell theme-sync (style: ${payload.style})`,
		`background ${pal.bg}`,
		`foreground ${pal.fg}`,
		`cursor ${primary}`,
		`selection_background ${primary}`,
		`selection_foreground ${accentFg}`,
		`active_border_color ${primary}`,
		`inactive_border_color ${pal.border}`,
		`active_tab_background ${primary}`,
		`active_tab_foreground ${accentFg}`,
		`inactive_tab_background ${pal.surface}`,
		`inactive_tab_foreground ${pal.muted}`,
		`color4 ${primary}`,
		`color12 ${secondary}`,
		''
	].join('\n');

	const ghosttyConf = [
		`# Auto-generated by shell theme-sync (style: ${payload.style})`,
		`background = ${pal.bg}`,
		`foreground = ${pal.fg}`,
		`cursor-color = ${primary}`,
		`selection-background = ${primary}`,
		`selection-foreground = ${accentFg}`,
		''
	].join('\n');

	const footIni = [
		`# Auto-generated by shell theme-sync (style: ${payload.style})`,
		`[colors]`,
		`background=${stripHash(pal.bg)}`,
		`foreground=${stripHash(pal.fg)}`,
		`selection-background=${stripHash(primary)}`,
		`selection-foreground=${stripHash(accentFg)}`,
		`regular4=${stripHash(primary)}`,
		`bright4=${stripHash(secondary)}`,
		''
	].join('\n');

	// 4. Qt6 (qt6ct color scheme + KDE kdeglobals)
	const qt6ctConf = buildQt6ctConf(payload, pal, primary, secondary, accentFg);
	const kdeglobals = buildKdeGlobals(payload, pal, primary, secondary, accentFg);

	const targets: Array<[string, string]> = [
		[`${genDir}/gtk4.css`, gtk4Css],
		[`${genDir}/gtk3.css`, gtk3Css],
		[`${genDir}/kitty.conf`, kittyConf],
		[`${genDir}/ghostty.conf`, ghosttyConf],
		[`${genDir}/foot.ini`, footIni],
		[`${genDir}/qt6ct.conf`, qt6ctConf],
		[`${genDir}/kdeglobals`, kdeglobals]
	];

	const results = await Promise.all(
		targets.map(async ([filePath, content]) => ({
			filePath,
			ok: await writeTextFileAsync(filePath, content, { cancellable })
		}))
	);
	return results.filter((r) => r.ok).map((r) => r.filePath);
}

/**
 * Updates standard `org.gnome.desktop.interface color-scheme` via native `Gio.Settings`
 * (zero subprocesses, zero provider lookups; providers listen to `host:theme-changed` directly).
 */
function syncSystemColorScheme(scheme: ColorSchemePreference): void {
	const Gio = getHostGI('Gio', '2.0');
	if (Gio?.Settings) {
		try {
			const source = Gio.SettingsSchemaSource?.get_default?.();
			const schema = source ? source.lookup('org.gnome.desktop.interface', true) : null;
			if (schema && typeof schema.has_key === 'function' && schema.has_key('color-scheme')) {
				const settings = new Gio.Settings({ settings_schema: schema });
				settings.set_string('color-scheme', scheme);
				return;
			}
		} catch {
			// Fall through to gsettings fallback only when Gio.Settings is unavailable
		}
	}

	if (Gio?.Subprocess && findProgramInPathSync('gsettings')) {
		try {
			const proc = Gio.Subprocess.new(
				['gsettings', 'set', 'org.gnome.desktop.interface', 'color-scheme', scheme],
				Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
			);
			proc?.wait_async?.(null, () => {});
		} catch {
			// Ignore if gsettings unavailable
		}
	}
}

// =============================================================================
// HostThemeManager
// =============================================================================

export class HostThemeManager {
	readonly themesDir: string;
	readonly statePath: string;

	private readonly host: ShellHost;
	private readonly builtinThemes: Record<string, () => Promise<string>>;
	private readonly mode: HostMode;
	private readonly initialAutoWallpaperTheme: boolean;
	private readonly syncOnStart: boolean;
	private readonly onWarn: (message: string) => void;

	private activeStyle = 'glass';
	private lastDarkStyle = 'glass';
	private autoWallpaperTheme = false;
	private _externalAppSync = false;
	private extractedPatch: ExtractedPalettePatch | null = null;
	private externalCachedPalette: Partial<PaletteTokens> | null = null;
	private customStyles: Record<string, InternalStyleMeta> = {};
	private lastConfigStyle = 'glass';
	private lastConfigMode: 'dark' | 'light' = 'dark';
	private lastWallpaperPath = '';
	private lastSyncedColorScheme: ColorSchemePreference | null = null;

	private started = false;
	private disposed = false;
	private extractGen = 0;
	private extractCancellable: any = null;
	private syncCancellable: any = null;
	private persistingState = false;
	private pendingStateJson: string | null = null;
	private dirMonitorCleanup: (() => void) | null = null;
	private reloadTimerId: number | ReturnType<typeof setTimeout> | null = null;
	private reloadTimerIsGlib = false;
	private readonly unsubs: Array<() => void> = [];

	constructor(options: HostThemeManagerOptions) {
		this.host = options.host;
		this.builtinThemes = options.builtinThemes;
		this.mode = options.mode;
		this.initialAutoWallpaperTheme = Boolean(options.initialAutoWallpaperTheme);
		this.syncOnStart = Boolean(options.syncOnStart);
		this.onWarn = options.onWarn ?? ((msg) => console.warn(`[shell/theme] ${msg}`));

		this.themesDir = (
			options.themesDir ?? `${getUserConfigDir().replace(/\/+$/, '')}/shell/themes`
		).replace(/\/+$/, '');
		this.statePath =
			options.statePath ?? `${getUserStateDir().replace(/\/+$/, '')}/shell/theme_state.json`;
		this.autoWallpaperTheme = this.initialAutoWallpaperTheme;
		this.lastConfigStyle = this.host.config.theme.style || 'glass';
		this.lastConfigMode = this.host.config.theme.mode === 'light' ? 'light' : 'dark';

		// Ensure all built-in lazy CSS loaders are registered on HostCssLoader
		for (const [id, loader] of Object.entries(this.builtinThemes)) {
			this.host.css.registerBuiltinTheme(id, loader);
		}
	}

	get style(): string {
		return this.activeStyle;
	}

	get isLight(): boolean {
		return Boolean(this.resolveMeta(this.activeStyle).isLight);
	}

	get externalAppSync(): boolean {
		return this._externalAppSync;
	}

	/** Starts the theme manager: loads persisted state, discovers custom themes, applies CSS, wires bus & IPC. */
	async start(): Promise<void> {
		if (this.started || this.disposed) return;
		this.started = true;

		// 1. Discover any custom CSS themes already present (no directory creation in minimal mode!)
		this.customStyles = scanCustomThemesDir(this.themesDir);

		// 2. Read persisted state once on start (zero writes, zero subprocesses; supports legacy wrapped format)
		const rawSaved = readJsonFileSync<Record<string, any>>(this.statePath);
		const saved = (
			rawSaved && typeof rawSaved.data === 'object' && rawSaved.data !== null
				? rawSaved.data
				: rawSaved
		) as Partial<PersistedThemeState> | null;
		if (typeof saved?.autoWallpaperTheme === 'boolean') {
			this.autoWallpaperTheme = saved.autoWallpaperTheme;
		} else {
			this.autoWallpaperTheme = this.initialAutoWallpaperTheme;
		}
		if (typeof saved?.externalAppSync === 'boolean') {
			this._externalAppSync = saved.externalAppSync;
		}
		if (saved?.lastDarkStyle && this.hasStyle(saved.lastDarkStyle) && !this.resolveMeta(saved.lastDarkStyle).isLight) {
			this.lastDarkStyle = saved.lastDarkStyle;
		}
		if (saved?.customPatch && typeof saved.customPatch.primary === 'string') {
			const savedLight =
				saved.customPatch.light && typeof saved.customPatch.light.primary === 'string'
					? {
							primary: saved.customPatch.light.primary,
							onPrimary:
								typeof saved.customPatch.light.onPrimary === 'string'
									? saved.customPatch.light.onPrimary
									: pickReadableOnColor(saved.customPatch.light.primary, '#14171f', '#ffffff'),
							secondary:
								typeof saved.customPatch.light.secondary === 'string'
									? saved.customPatch.light.secondary
									: saved.customPatch.light.primary,
							primaryContainer:
								typeof saved.customPatch.light.primaryContainer === 'string'
									? saved.customPatch.light.primaryContainer
									: '#dce7fa',
							info:
								typeof saved.customPatch.light.info === 'string'
									? saved.customPatch.light.info
									: saved.customPatch.light.primary
						}
					: undefined;
			this.extractedPatch = {
				hue: Number(saved.customPatch.hue) || 0,
				...(typeof saved.customPatch.chroma === 'number' &&
				Number.isFinite(saved.customPatch.chroma)
					? { chroma: saved.customPatch.chroma }
					: {}),
				primary: saved.customPatch.primary,
				onPrimary:
					typeof saved.customPatch.onPrimary === 'string'
						? saved.customPatch.onPrimary
						: pickReadableOnColor(saved.customPatch.primary, '#0b1018', '#ffffff'),
				secondary:
					typeof saved.customPatch.secondary === 'string'
						? saved.customPatch.secondary
						: saved.customPatch.primary,
				primaryContainer:
					typeof saved.customPatch.primaryContainer === 'string'
						? saved.customPatch.primaryContainer
						: '#223042',
				info:
					typeof saved.customPatch.info === 'string'
						? saved.customPatch.info
						: saved.customPatch.primary,
				...(savedLight ? { light: savedLight } : {})
			};
		}

		// Optional external cached palette (read-only)
		this.externalCachedPalette = loadExternalCachedPalette();

		// 3. Resolve initial active style precedence:
		//    SHELL_THEME_STYLE > highContrast override > explicit non-default KDL style > KDL light mode > persisted state > 'glass'
		const cfgTheme = this.host.config.theme;
		this.lastConfigStyle = cfgTheme.style || 'glass';
		this.lastConfigMode = cfgTheme.mode === 'light' ? 'light' : 'dark';
		const envStyle = getEnv('SHELL_THEME_STYLE')?.trim();

		if (envStyle && this.hasStyle(envStyle)) {
			this.activeStyle = envStyle;
		} else if (cfgTheme.highContrast && this.lastConfigStyle === 'glass') {
			this.activeStyle = 'high-contrast';
		} else if (this.lastConfigStyle !== 'glass' && this.hasStyle(this.lastConfigStyle)) {
			this.activeStyle = this.lastConfigStyle;
		} else if (this.lastConfigMode === 'light') {
			this.activeStyle = this.findPreferredLightStyle();
		} else if (saved?.style && this.hasStyle(saved.style)) {
			this.activeStyle = saved.style;
		} else {
			this.activeStyle = 'glass';
		}

		if (!this.resolveMeta(this.activeStyle).isLight) {
			this.lastDarkStyle = this.activeStyle;
		}

		// 4. Register IPC & bus listeners before awaiting async theme CSS load
		this.registerIpc();
		this.bindBusListeners();
		this.publishSnapshot();

		// 5. Apply active theme CSS & dynamic palette layer
		await this.applyActiveThemeCss();
		this.publishSnapshot();

		// 6. Watch custom themes directory (in desktop mode, or if themesDir already exists)
		if (this.mode === 'desktop' || fileExistsSync(this.themesDir)) {
			this.watchThemesDir(this.mode === 'desktop');
		}

		// 7. Only sync system theme files on start if explicitly requested in desktop mode
		if (this.mode === 'desktop' && (this.syncOnStart || this._externalAppSync)) {
			this.syncSystemTheme(false);
		}
	}

	/** Returns an immutable snapshot of current theme state and available skins. */
	getSnapshot(): ThemeSnapshot {
		const meta = this.resolveMeta(this.activeStyle);
		const palette = this.computeEffectivePalette();
		return {
			style: this.activeStyle,
			label: meta.label,
			isLight: Boolean(meta.isLight),
			primary: palette.primary,
			secondary: palette.secondary,
			autoWallpaperTheme: this.autoWallpaperTheme,
			externalAppSync: this._externalAppSync,
			extracted: Boolean(this.extractedPatch),
			themesDir: this.themesDir,
			available: this.getAvailableStyles()
		};
	}

	/** Switches to `style` (built-in or custom `~/.config/shell/themes/<style>.css`), persists, and syncs system apps. */
	async setStyle(style: string, notify = true): Promise<string> {
		const clean = style.trim();
		if (!clean || !SAFE_STYLE_ID_RE.test(clean)) {
			throw new Error(`Invalid style name "${style}".`);
		}

		// On-demand rescan in case the user just dropped a new CSS file into themesDir
		if (!this.hasStyle(clean)) {
			this.customStyles = scanCustomThemesDir(this.themesDir);
		}
		if (!this.hasStyle(clean)) {
			throw new Error(
				`Unknown style "${clean}". Available: ${this.getAllStyleIds().join(', ')}`
			);
		}

		const prevStyle = this.activeStyle;
		const changed = prevStyle !== clean;
		this.activeStyle = clean;
		if (!this.resolveMeta(clean).isLight) {
			this.lastDarkStyle = clean;
		}

		await this.applyActiveThemeCss();
		await this.persistState();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(true);

		this.emitThemeChanged(snapshot, notify && changed);
		return this.activeStyle;
	}

	/** Cycles through all available styles (built-in + custom). */
	async cycleStyle(notify = true): Promise<string> {
		const ids = this.getAllStyleIds();
		if (ids.length === 0) return this.activeStyle;
		const idx = ids.indexOf(this.activeStyle);
		const next = ids[(idx + 1) % ids.length] ?? 'glass';
		return this.setStyle(next, notify);
	}

	/** Toggles cleanly between light (`glass-light`) and the last active dark skin (`lastDarkStyle`). */
	async toggleDarkMode(notify = true): Promise<string> {
		return this.setDarkMode(this.isLight, notify);
	}

	/** Explicitly selects dark (`true`) or light (`false`) mode and syncs system apps & portal color-scheme. */
	async setDarkMode(dark: boolean, notify = true): Promise<string> {
		if (dark) {
			const target =
				this.lastDarkStyle &&
				this.hasStyle(this.lastDarkStyle) &&
				!this.resolveMeta(this.lastDarkStyle).isLight
					? this.lastDarkStyle
					: 'glass';
			if (this.isLight || this.activeStyle !== target) {
				return this.setStyle(target, notify);
			}
			this.syncSystemTheme(true);
			return this.activeStyle;
		}

		if (!this.isLight) {
			this.lastDarkStyle = this.activeStyle;
			const lightTarget = this.findPreferredLightStyle();
			return this.setStyle(lightTarget, notify);
		}
		this.syncSystemTheme(true);
		return this.activeStyle;
	}

	/** Rescans `~/.config/shell/themes/*.css` + `~/.config/shell/styles/*.css` and hot-reloads live. */
	async reloadCustomThemes(notifyIfChanged = false): Promise<string[]> {
		const prevCss = this.customStyles[this.activeStyle]?.css;
		this.customStyles = scanCustomThemesDir(this.themesDir);
		if (!this.hasStyle(this.activeStyle)) {
			this.activeStyle = 'glass';
		}

		this.host.css.reloadBaseLayers();
		await this.applyActiveThemeCss();
		const snapshot = this.publishSnapshot();
		const nextCss = this.customStyles[this.activeStyle]?.css;
		if (prevCss !== nextCss) {
			this.syncSystemTheme(false);
			this.emitThemeChanged(snapshot, notifyIfChanged);
		}
		return Object.keys(this.customStyles).sort();
	}

	/**
	 * Exports the complete shipped userland base theme (`tokens.css`, `primitives.css`, `a11y.css`,
	 * and `themes/glass.css`) into `~/.config/shell/styles/` & `~/.config/shell/themes/` so users
	 * can fully customize or replace the entire base theme without rebuilding.
	 */
	async exportBaseTheme(): Promise<{ stylesDir: string; themesDir: string; files: string[] }> {
		const stylesDir = this.host.css.getUserStylesDir();
		const files: string[] = [];
		for (const name of ['tokens', 'primitives', 'a11y'] as const) {
			const layer = this.host.css.getLayer(`base:${name}`);
			const resolved = this.host.css.resolveBaseCss(name, layer?.css ?? '');
			const dest = `${stylesDir}/${name}.css`;
			await writeTextFileAsync(dest, resolved.css);
			files.push(dest);
		}
		const themeFile = await this.exportStyle(this.activeStyle || 'glass', this.activeStyle || 'glass');
		files.push(themeFile);
		this.watchThemesDir(true);
		return { stylesDir, themesDir: this.themesDir, files };
	}

	/** Exports a built-in or custom style CSS file into `~/.config/shell/themes/<targetName>.css` for live editing. */
	async exportStyle(sourceId: string = this.activeStyle, targetName?: string): Promise<string> {
		const cleanSource = sourceId.trim() || this.activeStyle;
		if (!this.hasStyle(cleanSource)) {
			throw new Error(`Unknown source style "${cleanSource}".`);
		}

		const safeName = (targetName?.trim() || `${cleanSource}-custom`).replace(
			/[^a-zA-Z0-9._-]/g,
			'-'
		);
		if (!safeName || safeName === '.' || safeName === '..') {
			throw new Error(`Invalid target theme name "${targetName ?? ''}".`);
		}

		let cssText = this.customStyles[cleanSource]?.css ?? '';
		if (!cssText) {
			const loader =
				this.builtinThemes[cleanSource] ??
				(cleanSource === 'glass-light' || cleanSource === 'high-contrast'
					? this.builtinThemes.glass
					: undefined);
			if (!loader) {
				throw new Error(`No stylesheet source available for "${cleanSource}".`);
			}
			const rawCss = await loader();
			if (cleanSource === 'glass-light') {
				const extracted = extractThemeVariantCss(rawCss, 'light');
				cssText = /@theme-light\b/i.test(extracted)
					? extracted
					: `/* @theme-light */\n/* @theme-label Glass Light */\n${extracted}`;
			} else if (cleanSource === 'high-contrast') {
				const extracted = extractThemeVariantCss(rawCss, 'high-contrast');
				cssText = /@theme-label\b/i.test(extracted)
					? extracted
					: `/* @theme-label High Contrast */\n${extracted}`;
			} else if (cleanSource === 'glass' && safeName !== 'glass') {
				cssText = extractThemeVariantCss(rawCss, 'dark');
			} else {
				cssText = rawCss;
			}
		}

		const outPath = `${this.themesDir}/${safeName}.css`;
		if (!(await writeTextFileAsync(outPath, cssText))) {
			throw new Error(`Failed to write exported theme to "${outPath}".`);
		}

		this.customStyles = scanCustomThemesDir(this.themesDir);
		this.watchThemesDir(false);
		this.publishSnapshot();
		return outPath;
	}

	/** Asynchronously extracts a WCAG AA-verified glass accent palette from `imagePath`. */
	async extractFromWallpaper(
		imagePath?: string,
		notify = true
	): Promise<ExtractedPalettePatch | null> {
		const targetPath = (imagePath ?? '').trim() || this.resolveCurrentWallpaperPath();
		if (!targetPath) return null;

		const gen = ++this.extractGen;
		try {
			this.extractCancellable?.cancel?.();
		} catch {
			// Ignore cancel errors
		}
		const Gio = getHostGI('Gio', '2.0');
		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
		this.extractCancellable = cancellable;

		const patch = await extractPatchFromImageAsync(targetPath, 64, cancellable);
		if (this.disposed || gen !== this.extractGen) return null;
		if (!patch) return null;

		this.extractedPatch = patch;
		if (this.isLight) {
			await this.applyActiveThemeCss();
		} else {
			this.applyDynamicPaletteLayer();
		}
		await this.persistState();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(false);
		this.emitThemeChanged(snapshot, notify);
		return patch;
	}

	/** Clears any extracted wallpaper palette patch and restores the active skin's default palette. */
	async resetPalette(notify = true): Promise<void> {
		this.extractedPatch = null;
		if (this.isLight) {
			await this.applyActiveThemeCss();
		} else {
			this.applyDynamicPaletteLayer();
		}
		await this.persistState();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(false);
		this.emitThemeChanged(snapshot, notify);
	}

	/** Toggles or sets automatic wallpaper palette extraction for `glass` and `glass-light` skins. */
	async toggleAutoWallpaperTheme(mode?: string): Promise<boolean> {
		const clean = (mode ?? '').trim().toLowerCase();
		if (clean === 'on' || clean === 'true' || clean === '1') {
			this.autoWallpaperTheme = true;
		} else if (clean === 'off' || clean === 'false' || clean === '0') {
			this.autoWallpaperTheme = false;
		} else {
			this.autoWallpaperTheme = !this.autoWallpaperTheme;
		}
		await this.persistState();
		this.publishSnapshot();

		if (this.autoWallpaperTheme && this.supportsDynamicWallpaperPalette()) {
			const wp = this.resolveCurrentWallpaperPath();
			if (wp) {
				void this.extractFromWallpaper(wp, false);
			}
		}
		return this.autoWallpaperTheme;
	}

	/**
	 * Opt-in external app theme sync:
	 * - `true`: regenerates GTK/Qt/KDE/terminal theme files and safely injects a single
	 *   marked `@import url("..."); /* shell-auto-sync *\/` line at the top of
	 *   `~/.config/gtk-4.0/gtk.css` and `~/.config/gtk-3.0/gtk.css`.
	 * - `false`: cleanly strips only the `/* shell-auto-sync *\/` line from GTK3/GTK4 user CSS.
	 */
	async setExternalAppSync(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this._externalAppSync = next;
		await this.persistState();
		this.publishSnapshot();

		if (next) {
			const payload = this.buildSyncPayload();
			try {
				this.syncCancellable?.cancel?.();
			} catch {
				// Ignore
			}
			const Gio = getHostGI('Gio', '2.0');
			const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
			this.syncCancellable = cancellable;
			await writeSystemThemeSyncFilesAsync(payload, cancellable);
			await syncExternalGtkImportsAsync(true, cancellable);
		} else {
			await syncExternalGtkImportsAsync(false, null);
		}
	}

	/** Disposes file monitors, debounce timers, cancellables, bus subscriptions, and IPC target. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.started = false;

		this.clearReloadTimer();
		try {
			this.extractCancellable?.cancel?.();
		} catch {
			// Ignore
		}
		this.extractCancellable = null;

		try {
			this.syncCancellable?.cancel?.();
		} catch {
			// Ignore
		}
		this.syncCancellable = null;

		this.dirMonitorCleanup?.();
		this.dirMonitorCleanup = null;

		while (this.unsubs.length > 0) {
			const off = this.unsubs.pop()!;
			try {
				off();
			} catch {
				// Ignore
			}
		}
	}

	// =========================================================================
	// Internal Implementation
	// =========================================================================

	private getAllStyleIds(): string[] {
		const builtin = BUILTIN_STYLE_ORDER.filter(
			(id) => Boolean(BUILTIN_THEME_META[id]) || Boolean(this.builtinThemes[id])
		);
		const builtinSet = new Set(builtin);
		const custom = Object.keys(this.customStyles)
			.filter((id) => !builtinSet.has(id))
			.sort();
		return [...builtin, ...custom];
	}

	private getAvailableStyles(): ThemeStyleInfo[] {
		return this.getAllStyleIds().map((id) => {
			const meta = this.resolveMeta(id);
			return {
				id: meta.id,
				label: meta.label,
				description: meta.description,
				custom: Boolean(meta.custom),
				isLight: Boolean(meta.isLight)
			};
		});
	}

	private hasStyle(id: string): boolean {
		return Boolean(
			this.customStyles[id] || BUILTIN_THEME_META[id] || this.builtinThemes[id]
		);
	}

	private resolveMeta(id: string): InternalStyleMeta {
		if (this.customStyles[id]) return this.customStyles[id];
		if (BUILTIN_THEME_META[id]) {
			return { ...BUILTIN_THEME_META[id], custom: false };
		}
		if (this.builtinThemes[id]) {
			return {
				id,
				label: titleCaseStyle(id),
				description: 'Built-in CSS theme',
				isLight: false,
				custom: false
			};
		}
		return { ...BUILTIN_THEME_META.glass, custom: false };
	}

	private findPreferredLightStyle(): string {
		if (this.hasStyle('glass-light') && this.resolveMeta('glass-light').isLight) {
			return 'glass-light';
		}
		for (const id of this.getAllStyleIds()) {
			if (this.resolveMeta(id).isLight) return id;
		}
		return 'glass-light';
	}

	private supportsDynamicWallpaperPalette(): boolean {
		if (this.activeStyle === 'glass') {
			const customCss = this.customStyles.glass?.css ?? '';
			return !/@static-palette\b/i.test(customCss);
		}
		if (this.activeStyle === 'glass-light') {
			const customCss = this.customStyles['glass-light']?.css ?? '';
			return !/@static-palette\b/i.test(customCss);
		}
		return false;
	}

	private computeEffectivePalette(): PaletteTokens {
		const meta = this.resolveMeta(this.activeStyle);
		let palette: PaletteTokens;

		if (meta.paletteOverride) {
			palette = { ...DEFAULT_GLASS_PALETTE, ...meta.paletteOverride };
		} else {
			palette = {
				...DEFAULT_GLASS_PALETTE,
				...(this.externalCachedPalette ?? {})
			};
		}

		if (this.supportsDynamicWallpaperPalette() && this.extractedPatch) {
			if (meta.isLight) {
				const light = deriveLightTokensFromPatch(this.extractedPatch);
				palette = {
					...palette,
					primary: light.primary,
					onPrimary: light.onPrimary,
					secondary: light.secondary,
					primaryContainer: light.primaryContainer,
					info: light.info
				};
			} else {
				palette = {
					...palette,
					primary: this.extractedPatch.primary,
					onPrimary: this.extractedPatch.onPrimary,
					secondary: this.extractedPatch.secondary,
					primaryContainer: this.extractedPatch.primaryContainer,
					info: this.extractedPatch.info
				};
			}
		}

		// Respect explicit config.kdl accent/secondary overrides
		const cfgTheme = this.host.config.theme;
		if (cfgTheme.accent) {
			palette = {
				...palette,
				primary: cfgTheme.accent,
				onPrimary: pickReadableOnColor(
					cfgTheme.accent,
					meta.isLight ? '#14171f' : '#0b1018',
					'#ffffff'
				)
			};
			if (!cfgTheme.secondary) {
				palette = { ...palette, secondary: cfgTheme.accent };
			}
		}
		if (cfgTheme.secondary) {
			palette = { ...palette, secondary: cfgTheme.secondary };
		}
		return palette;
	}

	private async applyActiveThemeCss(): Promise<void> {
		const cfgTheme = this.host.config.theme;
		const activeMeta = this.resolveMeta(this.activeStyle);
		const applyLightWallpaperTokens =
			activeMeta.isLight &&
			this.supportsDynamicWallpaperPalette() &&
			this.extractedPatch !== null;
		const dynamicPalette = applyLightWallpaperTokens ? this.computeEffectivePalette() : null;

		// Keep mode and highContrast aligned with the active style so HostCssLoader's
		// auto-redirects do not override explicit user switches between glass/glass-light/high-contrast.
		// For `glass-light`, also feed dynamic wallpaper accents through `theme:tokens` (priority 640)
		// so they cleanly override `@variant light`'s static accents in `glass.css` (priority 620).
		const effectiveTheme: HostThemeConfig = {
			...cfgTheme,
			style: this.activeStyle,
			mode: activeMeta.isLight ? 'light' : 'dark',
			highContrast:
				this.activeStyle === 'high-contrast'
					? true
					: this.activeStyle === 'glass' || this.activeStyle === 'glass-light'
						? false
						: cfgTheme.highContrast,
			...(dynamicPalette && !cfgTheme.accent ? { accent: dynamicPalette.primary } : {}),
			...(dynamicPalette && !cfgTheme.secondary ? { secondary: dynamicPalette.secondary } : {})
		};
		await this.host.css.applyTheme(effectiveTheme);
		this.applyDynamicPaletteLayer();
	}

	private applyDynamicPaletteLayer(): void {
		const cssLoader = this.host.css as HostCssLoader & {
			setDynamicPaletteCss?: (css: string | null) => void;
		};
		const activeMeta = this.resolveMeta(this.activeStyle);
		const shouldApplyDynamic =
			this.supportsDynamicWallpaperPalette() &&
			(this.extractedPatch !== null ||
				(!activeMeta.isLight && this.externalCachedPalette !== null));

		const css = shouldApplyDynamic
			? buildDynamicPaletteCss(this.computeEffectivePalette(), Boolean(activeMeta.isLight))
			: null;
		if (typeof cssLoader.setDynamicPaletteCss === 'function') {
			cssLoader.setDynamicPaletteCss(css);
		} else {
			this.host.css.setBaseLayer('dynamic-palette', css ?? '');
		}
	}

	private publishSnapshot(): ThemeSnapshot {
		const snapshot = this.getSnapshot();
		(globalThis as Record<string, unknown>).__SHELL_THEME_SNAPSHOT__ = snapshot;
		return snapshot;
	}

	private persistState(): Promise<void> {
		const state: PersistedThemeState = {
			style: this.activeStyle,
			lastDarkStyle: this.lastDarkStyle,
			autoWallpaperTheme: this.autoWallpaperTheme,
			externalAppSync: this._externalAppSync,
			customPatch: this.extractedPatch
				? {
						...this.extractedPatch,
						...(this.extractedPatch.light ? { light: { ...this.extractedPatch.light } } : {})
					}
				: null
		};
		const serialized = JSON.stringify(state, null, 2) + '\n';
		if (this.persistingState) {
			this.pendingStateJson = serialized;
			return Promise.resolve();
		}

		const flushQueue = async (payload: string): Promise<void> => {
			this.persistingState = true;
			try {
				await writeTextFileAsync(this.statePath, payload, { private: true });
			} finally {
				this.persistingState = false;
			}
			if (this.pendingStateJson !== null) {
				const next = this.pendingStateJson;
				this.pendingStateJson = null;
				await flushQueue(next);
			}
		};

		return flushQueue(serialized);
	}

	private buildSyncPayload(): ThemeSyncPayload {
		const meta = this.resolveMeta(this.activeStyle);
		const palette = this.computeEffectivePalette();
		return {
			style: this.activeStyle,
			primary: palette.primary,
			secondary: palette.secondary,
			isLight: Boolean(meta.isLight),
			surface: palette.surface,
			background: palette.background,
			fg: palette.surfaceText,
			muted: palette.surfaceVariantText,
			border: palette.outline
		};
	}

	private syncSystemTheme(forceColorScheme: boolean): void {
		const payload = this.buildSyncPayload();

		try {
			this.syncCancellable?.cancel?.();
		} catch {
			// Ignore
		}
		const Gio = getHostGI('Gio', '2.0');
		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
		this.syncCancellable = cancellable;
		void writeSystemThemeSyncFilesAsync(payload, cancellable);

		const nextScheme: ColorSchemePreference = payload.isLight ? 'prefer-light' : 'prefer-dark';
		if (forceColorScheme || nextScheme !== this.lastSyncedColorScheme) {
			this.lastSyncedColorScheme = nextScheme;
			syncSystemColorScheme(nextScheme);
		}
	}

	private emitThemeChanged(snapshot: ThemeSnapshot, notify: boolean): void {
		const palette = this.computeEffectivePalette();
		const eventPayload = {
			style: snapshot.style,
			label: snapshot.label,
			primary: snapshot.primary,
			secondary: snapshot.secondary,
			isLight: snapshot.isLight,
			palette: {
				primary: palette.primary,
				secondary: palette.secondary,
				background: palette.background,
				surface: palette.surface,
				outline: palette.outline,
				surfaceText: palette.surfaceText,
				surfaceVariantText: palette.surfaceVariantText
			},
			autoWallpaperTheme: snapshot.autoWallpaperTheme,
			extracted: snapshot.extracted,
			notify,
			snapshot
		};
		this.host.emit('host:theme-changed', eventPayload);
		this.host.emit('theme:changed', eventPayload);
	}

	private resolveCurrentWallpaperPath(): string {
		if (this.lastWallpaperPath && fileExistsSync(this.lastWallpaperPath)) {
			return this.lastWallpaperPath;
		}
		return '';
	}

	private clearReloadTimer(): void {
		if (this.reloadTimerId === null) return;
		if (this.reloadTimerIsGlib) {
			try {
				getHostGI('GLib', '2.0')?.Source?.remove?.(this.reloadTimerId);
			} catch {
				// Ignore
			}
		} else {
			clearTimeout(this.reloadTimerId as ReturnType<typeof setTimeout>);
		}
		this.reloadTimerId = null;
		this.reloadTimerIsGlib = false;
	}

	private scheduleCustomThemesReload(): void {
		this.clearReloadTimer();
		const GLib = getHostGI('GLib', '2.0');
		if (GLib && typeof GLib.timeout_add === 'function') {
			this.reloadTimerIsGlib = true;
			this.reloadTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, 150, () => {
				this.reloadTimerId = null;
				this.reloadTimerIsGlib = false;
				if (!this.disposed) {
					void this.reloadCustomThemes(true).catch((err) => {
						this.onWarn(`Custom theme reload failed: ${err}`);
					});
				}
				return GLib.SOURCE_REMOVE ?? false;
			});
			return;
		}

		this.reloadTimerIsGlib = false;
		this.reloadTimerId = setTimeout(() => {
			this.reloadTimerId = null;
			if (!this.disposed) {
				void this.reloadCustomThemes(true).catch((err) => {
					this.onWarn(`Custom theme reload failed: ${err}`);
				});
			}
		}, 150);
	}

	private watchThemesDir(createIfMissing: boolean): void {
		if (this.dirMonitorCleanup || this.disposed) return;
		const Gio = getHostGI('Gio', '2.0');
		const GLib = getHostGI('GLib', '2.0');
		if (!Gio?.File) return;

		const cleanups: Array<() => void> = [];
		const watchDir = (dirPath: string, ensure: boolean) => {
			try {
				if (ensure && GLib?.mkdir_with_parents) {
					GLib.mkdir_with_parents(dirPath, 0o755);
				}
				const dir = Gio.File.new_for_path(dirPath);
				if (!dir.query_exists(null)) return;

				const monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
				const sigId = monitor.connect(
					'changed',
					(_mon: any, file: any, otherFile: any, eventType: number) => {
						if (
							eventType !== Gio.FileMonitorEvent.CHANGES_DONE_HINT &&
							eventType !== Gio.FileMonitorEvent.CREATED &&
							eventType !== Gio.FileMonitorEvent.DELETED &&
							eventType !== Gio.FileMonitorEvent.RENAMED &&
							eventType !== Gio.FileMonitorEvent.MOVED_IN &&
							eventType !== Gio.FileMonitorEvent.MOVED_OUT &&
							eventType !== Gio.FileMonitorEvent.CHANGED
						) {
							return;
						}
						const f1 = String(file?.get_basename?.() ?? '');
						const f2 = String(otherFile?.get_basename?.() ?? '');
						if ((f1 && f1.endsWith('.css')) || (f2 && f2.endsWith('.css'))) {
							this.scheduleCustomThemesReload();
						}
					}
				);

				cleanups.push(() => {
					try {
						monitor.disconnect(sigId);
						monitor.cancel();
					} catch {
						// Ignore
					}
				});
			} catch {
				// Directory monitoring is optional
			}
		};

		watchDir(this.themesDir, createIfMissing);
		watchDir(this.host.css.getUserStylesDir(), false);
		const configured = this.host.css.getConfiguredStylesDir();
		if (configured) {
			watchDir(configured, false);
			watchDir(`${configured}/themes`, false);
		}
		const shipped = this.host.css.getShippedStylesDir();
		if (shipped) watchDir(shipped, false);

		if (cleanups.length > 0) {
			this.dirMonitorCleanup = () => {
				for (const fn of cleanups) fn();
			};
		}
	}

	private bindBusListeners(): void {
		// 1. Generic image palette request (emitted by any module providing a backdrop/image path)
		this.unsubs.push(
			this.host.on('theme:apply-image', (payload) => {
				if (!payload || typeof payload !== 'object') return;
				const p = payload as { path?: unknown; force?: unknown; notify?: unknown };
				const path = typeof p.path === 'string' ? p.path.trim() : '';
				if (!path) return;
				this.lastWallpaperPath = path;
				if (
					(p.force === true || this.autoWallpaperTheme) &&
					this.supportsDynamicWallpaperPalette()
				) {
					void this.extractFromWallpaper(path, Boolean(p.notify));
				}
			})
		);

		// 2. Programmatic style selection
		this.unsubs.push(
			this.host.on('theme:set-style', (payload) => {
				let targetStyle = '';
				let notify = true;
				if (typeof payload === 'string') {
					targetStyle = payload;
				} else if (payload && typeof payload === 'object') {
					const p = payload as { style?: unknown; notify?: unknown };
					if (typeof p.style === 'string') targetStyle = p.style;
					if (typeof p.notify === 'boolean') notify = p.notify;
				}
				if (targetStyle) {
					void this.setStyle(targetStyle, notify).catch((err) => {
						this.onWarn(`theme:set-style failed: ${err}`);
					});
				}
			})
		);

		// 3. Dark/light toggle
		this.unsubs.push(
			this.host.on('theme:toggle-dark', () => {
				void this.toggleDarkMode(true).catch((err) => {
					this.onWarn(`theme:toggle-dark failed: ${err}`);
				});
			})
		);

		// 4. Style cycle
		this.unsubs.push(
			this.host.on('theme:cycle-style', () => {
				void this.cycleStyle(true).catch((err) => {
					this.onWarn(`theme:cycle-style failed: ${err}`);
				});
			})
		);

		// 5. Optional UI helper bus events for wallpaper palette controls
		this.unsubs.push(
			this.host.on('theme:extract', (payload) => {
				const path =
					typeof payload === 'string'
						? payload
						: payload && typeof payload === 'object' && typeof (payload as any).path === 'string'
							? (payload as any).path
							: undefined;
				void this.extractFromWallpaper(path, true);
			})
		);
		this.unsubs.push(
			this.host.on('theme:reset', () => {
				void this.resetPalette(true);
			})
		);
		this.unsubs.push(
			this.host.on('theme:toggle-auto', () => {
				void this.toggleAutoWallpaperTheme();
			})
		);

		// 6. Keep in sync when config.kdl hot-reloads
		this.unsubs.push(
			this.host.on('host:config-applied', () => {
				const cfgTheme = this.host.config.theme;
				const nextCfgStyle = cfgTheme.style || 'glass';
				const nextCfgMode: 'dark' | 'light' = cfgTheme.mode === 'light' ? 'light' : 'dark';
				const styleChanged = nextCfgStyle !== this.lastConfigStyle;
				const modeChanged = nextCfgMode !== this.lastConfigMode;
				this.lastConfigStyle = nextCfgStyle;
				this.lastConfigMode = nextCfgMode;

				if (styleChanged) {
					const target =
						nextCfgStyle === 'glass' && nextCfgMode === 'light'
							? this.findPreferredLightStyle()
							: nextCfgStyle;
					if (this.hasStyle(target) && target !== this.activeStyle) {
						void this.setStyle(target, false).catch((err) => {
							this.onWarn(`Config theme style update failed: ${err}`);
						});
						return;
					}
				} else if (modeChanged) {
					void this.setDarkMode(nextCfgMode !== 'light', false).catch((err) => {
						this.onWarn(`Config theme mode update failed: ${err}`);
					});
					return;
				}
				this.applyDynamicPaletteLayer();
				this.publishSnapshot();
			})
		);
	}

	private registerIpc(): void {
		const disposeIpc = this.host.ipc.registerTarget('theme', {
			style: async (name?: string) => {
				const arg = (name ?? '').trim();
				if (!arg || arg === 'list') {
					const snap = this.getSnapshot();
					return {
						active: snap.style,
						label: snap.label,
						themesDir: snap.themesDir,
						available: snap.available
					};
				}
				if (arg === 'cycle' || arg === 'toggle' || arg === 'next') {
					const active = await this.cycleStyle(true);
					const snap = this.getSnapshot();
					return { active, label: snap.label, isLight: snap.isLight };
				}
				const active = await this.setStyle(arg, true);
				const snap = this.getSnapshot();
				return { active, label: snap.label, isLight: snap.isLight };
			},

			list: () => {
				this.customStyles = scanCustomThemesDir(this.themesDir);
				const snap = this.publishSnapshot();
				return {
					active: snap.style,
					themesDir: snap.themesDir,
					available: snap.available
				};
			},

			export: async (source?: string, targetName?: string) => {
				const file = await this.exportStyle(source || this.activeStyle, targetName);
				return { exported: true, file, themesDir: this.themesDir };
			},

			'export-base': async () => {
				const res = await this.exportBaseTheme();
				return { exported: true, ...res };
			},

			reload: async () => {
				const customThemes = await this.reloadCustomThemes(true);
				return { active: this.activeStyle, customThemes };
			},

			extract: async (path?: string) => {
				const patch = await this.extractFromWallpaper(path, true);
				return { extracted: Boolean(patch), patch };
			},

			reset: async () => {
				await this.resetPalette(true);
				const snap = this.getSnapshot();
				return { reset: true, style: snap.style, primary: snap.primary, secondary: snap.secondary };
			},

			auto: async (mode?: string) => ({
				autoWallpaperTheme: await this.toggleAutoWallpaperTheme(mode)
			}),

			dark: async () => {
				await this.setDarkMode(true, true);
				const snap = this.getSnapshot();
				return { dark: !snap.isLight, style: snap.style, isLight: snap.isLight };
			},

			light: async () => {
				await this.setDarkMode(false, true);
				const snap = this.getSnapshot();
				return { dark: !snap.isLight, style: snap.style, isLight: snap.isLight };
			},

			toggle: async () => {
				await this.toggleDarkMode(true);
				const snap = this.getSnapshot();
				return { dark: !snap.isLight, style: snap.style, isLight: snap.isLight };
			},

			getMode: () => (this.isLight ? 'light' : 'dark'),

			status: () => {
				const snap = this.getSnapshot();
				return {
					dark: !snap.isLight,
					...snap,
					availableStyles: snap.available
				};
			}
		});

		this.unsubs.push(disposeIpc);
	}
}
