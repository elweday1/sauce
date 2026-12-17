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
 * - Pluggable external-app theme sync target registry (`ThemeSyncTarget`) + standard `Gio.Settings`
 *   `color-scheme`; modules & custom targets subscribe to `host:theme-changed` / `host:external-theme-sync`.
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
import {
	buildDesignTokenMap,
	compileThemeManifestLayers,
	deepMergeManifest,
	resolveInheritedManifest,
	resolveThemeAxes,
	type ThemeManifest,
	type ThemeMode
} from './theme-compiler.ts';

// =============================================================================
// Public Types
// =============================================================================

export type { ResolvedThemeAxes, ThemeAxisKey, ThemeManifest, ThemeMode } from './theme-compiler.ts';

export interface ThemeSwatches {
	bg: string;
	surface: string;
	card: string;
	primary: string;
	secondary: string;
	fg: string;
}

export interface ThemeStyleInfo {
	id: string;
	label: string;
	description: string;
	custom: boolean;
	modes: readonly ThemeMode[];
	isLight: boolean;
	opaque?: boolean;
	opacity?: number;
	blur?: boolean;
	font?: string;
	monoFont?: string;
	radius?: number;
	animationScale?: number;
	paletteScheme?: string;
	wallpaperPath?: string;
	dynamicPalette?: boolean;
	baseStyle?: string;
	themeDir?: string;
	filePath?: string;
	manifestPath?: string;
	manifest?: ThemeManifest;
	assets?: Record<string, string>;
	swatches?: ThemeSwatches;
	lightSwatches?: ThemeSwatches;
}

export interface ThemeSnapshot {
	style: string;
	mode: ThemeMode;
	modes: readonly ThemeMode[];
	label: string;
	isLight: boolean;
	primary: string;
	secondary: string;
	autoWallpaperTheme: boolean;
	externalAppSync: boolean;
	extracted: boolean;
	themesDir: string;
	manifest?: ThemeManifest;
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

export interface ThemeSyncContext {
	readonly configDir: string;
	readonly generatedDir: string;
	readonly cancellable?: any;
	readonly readTextFile: (path: string) => string | null;
	readonly writeTextFile: (path: string, content: string) => Promise<boolean>;
}

/**
 * Pluggable external-app theme exporter registered with {@link HostThemeManager}.
 * Keeps Layer-1 host 100% blind to specific third-party toolkits and terminals.
 */
export interface ThemeSyncTarget {
	readonly id: string;
	sync(payload: ThemeSyncPayload, ctx: ThemeSyncContext): Promise<string[] | void> | string[] | void;
	setEnabled?(
		enabled: boolean,
		payload: ThemeSyncPayload,
		ctx: ThemeSyncContext
	): Promise<string[] | void> | string[] | void;
}

export interface HostThemeManagerOptions {
	host: ShellHost;
	builtinThemes?: Record<string, () => Promise<string>>;
	mode: HostMode;
	initialAutoWallpaperTheme?: boolean;
	/** Optional override for user themes directory (defaults to `~/.config/sauce/style/themes`). */
	themesDir?: string;
	/** Optional override for persisted state file (defaults to `~/.local/state/shell/theme_state.json`). */
	statePath?: string;
	/** When `true` in `desktop` mode, runs registered theme-sync targets once on boot (default `false`). */
	syncOnStart?: boolean;
	/** Pluggable external-app theme sync targets (registered outside Layer-1 host). */
	syncTargets?: readonly ThemeSyncTarget[];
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
	readonly modes: readonly ThemeMode[];
	readonly isLight: boolean;
	readonly opaque?: boolean;
	readonly opacity?: number;
	readonly blur?: boolean;
	readonly blurRadius?: number;
	readonly blurNoise?: number;
	readonly blurSaturation?: number;
	readonly font?: string;
	readonly monoFont?: string;
	readonly fontSize?: number;
	readonly radius?: number;
	readonly animationScale?: number;
	readonly reduceMotion?: boolean;
	readonly paletteScheme?: string;
	readonly wallpaperPath?: string;
	readonly dynamicPalette?: boolean;
	readonly baseStyle?: string;
	readonly custom: boolean;
	readonly themeDir?: string;
	readonly filePath?: string;
	readonly manifestPath?: string;
	readonly manifest?: ThemeManifest;
	readonly tokens?: Record<string, unknown>;
	readonly assets?: Record<string, string>;
	readonly css?: string;
	readonly paletteOverride?: Partial<PaletteTokens>;
	readonly lightPaletteOverride?: Partial<PaletteTokens>;
}

interface PersistedThemeState {
	style: string;
	mode?: ThemeMode;
	lastDarkStyle: string;
	autoWallpaperTheme: boolean;
	externalAppSync?: boolean;
	customPatch: ExtractedPalettePatch | null;
}

// =============================================================================
// Baseline Fallback Palette (used only if ~/.config/sauce/style/themes is empty)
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

const LEGACY_STYLE_ALIASES: Record<string, string> = {
	brutalist: 'paper',
	minimal: 'ink',
	adwaita: 'slate',
	expressive: 'glass'
};

const FALLBACK_THEME_META: InternalStyleMeta = {
	id: 'default',
	label: 'Default',
	description: 'Baseline fallback tokens (add themes in ~/.config/sauce/style/themes)',
	modes: ['dark', 'light'],
	isLight: false,
	opaque: false,
	dynamicPalette: true,
	custom: false
};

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

function resolveSchemeChroma(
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
function deriveDarkTokensFromOklch(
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
function deriveLightTokensFromOklch(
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

function deriveTokensFromPatch(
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

function resolveThemeAssetPath(themeDir: string | undefined, rawPath: string | undefined): string | undefined {
	const clean = (rawPath ?? '').trim();
	if (!clean) return undefined;
	if (clean.startsWith('~/')) {
		return `${getHomeDir().replace(/\/+$/, '')}/${clean.slice(2)}`;
	}
	if (clean.startsWith('/')) return clean;
	if (themeDir) return `${themeDir.replace(/\/+$/, '')}/${clean.replace(/^\.\//, '')}`;
	return clean;
}

function parseThemeManifest(themeDir: string | undefined): {
	manifest: ThemeManifest | null;
	manifestPath?: string;
} {
	if (!themeDir) return { manifest: null };
	const manifestPath = `${themeDir}/theme.json`;
	if (!fileExistsSync(manifestPath)) return { manifest: null };
	const parsed = readJsonFileSync<ThemeManifest>(manifestPath);
	if (!parsed || typeof parsed !== 'object') return { manifest: null, manifestPath };
	return { manifest: parsed, manifestPath };
}

function extractPaletteFromCss(css: string, variant: 'dark' | 'light'): Partial<PaletteTokens> {
	if (!css) return {};
	const inspectedCss = /\/\*\s*@variant\s+[a-z0-9_-]+\s*\*\//i.test(css)
		? extractThemeVariantCss(css, variant)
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
	const primary = grabHex('--shell-primary') ?? grabHex('--shell-accent');
	const onPrimary = grabHex('--shell-on-primary');
	const primaryContainer = grabHex('--shell-primary-container');
	const secondary = grabHex('--shell-secondary');
	const surface = grabHex('--shell-surface') ?? grabHex('--shell-window-bg');
	const surfaceVariant = grabHex('--shell-surface-card') ?? grabHex('--shell-sidebar-bg');
	const surfaceText = grabHex('--shell-fg');
	const surfaceVariantText = grabHex('--shell-fg-muted');
	const background = grabHex('--shell-bg') ?? grabHex('--shell-window-bg') ?? surface;
	const outline = grabHex('--shell-outline') ?? grabHex('--shell-border-strong') ?? grabHex('--shell-border');
	const error = grabHex('--shell-error');
	const warning = grabHex('--shell-warning');
	const info = grabHex('--shell-info');

	const out: Partial<PaletteTokens> = {};
	if (primary) {
		out.primary = primary;
		out.onPrimary = onPrimary ?? pickReadableOnColor(primary, '#0b1018', '#ffffff');
	}
	if (primaryContainer) out.primaryContainer = primaryContainer;
	if (secondary) out.secondary = secondary;
	if (surface) out.surface = surface;
	if (surfaceVariant) out.surfaceVariant = surfaceVariant;
	if (surfaceText) out.surfaceText = surfaceText;
	if (surfaceVariantText) out.surfaceVariantText = surfaceVariantText;
	if (background) out.background = background;
	if (outline) out.outline = outline;
	if (error) out.error = error;
	if (warning) out.warning = warning;
	if (info) out.info = info;
	return out;
}

function manifestPaletteToTokens(
	p: NonNullable<ThemeManifest['palette']>['dark'] | undefined
): Partial<PaletteTokens> {
	if (!p || typeof p !== 'object') return {};
	const out: Partial<PaletteTokens> = {};
	if (p.primary) {
		out.primary = p.primary;
		out.onPrimary = p.onPrimary ?? pickReadableOnColor(p.primary, '#0b1018', '#ffffff');
	}
	if (p.primaryContainer) out.primaryContainer = p.primaryContainer;
	if (p.secondary) out.secondary = p.secondary;
	if (p.surface) out.surface = p.surface;
	if (p.card) out.surfaceVariant = p.card;
	if (p.fg) out.surfaceText = p.fg;
	if (p.muted) out.surfaceVariantText = p.muted;
	if (p.bg) out.background = p.bg;
	if (p.border) out.outline = p.border;
	if (p.error) out.error = p.error;
	if (p.warning) out.warning = p.warning;
	if (p.info) out.info = p.info;
	return out;
}

function parseCustomStyleMeta(
	id: string,
	filePath: string | undefined,
	css: string,
	opts?: {
		themeDir?: string;
		manifest?: ThemeManifest | null;
		manifestPath?: string;
	}
): InternalStyleMeta {
	const manifest = opts?.manifest ?? null;
	const axes = resolveThemeAxes(manifest);

	const hasCssLightVariant = /\/\*\s*@variant\s+light\s*\*\//i.test(css);
	const cssDarkPal = extractPaletteFromCss(css, 'dark');
	const cssLightPal = hasCssLightVariant ? extractPaletteFromCss(css, 'light') : {};
	const darkPal = { ...cssDarkPal, ...manifestPaletteToTokens(manifest?.palette?.dark) };
	const lightPal = { ...cssLightPal, ...manifestPaletteToTokens(manifest?.palette?.light) };

	let modes: ThemeMode[];
	if (Array.isArray(manifest?.modes) && manifest.modes.length > 0) {
		const valid = manifest.modes.filter((m): m is ThemeMode => m === 'dark' || m === 'light');
		modes = valid.length > 0 ? Array.from(new Set(valid)) : ['dark'];
	} else if (hasCssLightVariant || (manifest?.palette?.dark && manifest?.palette?.light)) {
		modes = ['dark', 'light'];
	} else if (/@theme-light\b/i.test(css) || (manifest?.palette?.light && !manifest?.palette?.dark)) {
		modes = ['light'];
	} else {
		modes = ['dark'];
	}

	const isLightOnly = modes.length === 1 && modes[0] === 'light';
	const opaque =
		manifest?.material?.finish !== undefined
			? axes.material.opaque
			: /@theme-opaque\b/i.test(css);
	const opacity = manifest?.material?.opacity !== undefined ? axes.material.opacity : opaque ? 1 : 0.65;
	const blur = manifest?.material?.blur?.enabled !== undefined ? axes.material.blur.enabled : !opaque;
	const dynamicPalette =
		typeof manifest?.wallpaper?.dynamic === 'boolean'
			? manifest.wallpaper.dynamic
			: /@dynamic-palette\b/i.test(css) && !/@static-palette\b/i.test(css);

	const labelMatch = css.match(/@theme-label\s+([^\n*]+)/i);
	const descMatch = css.match(/@theme-description\s+([^\n*]+)/i);
	const label = manifest?.label?.trim() || labelMatch?.[1]?.trim() || titleCaseStyle(id);
	const description = manifest?.description?.trim() || descMatch?.[1]?.trim() || 'User theme';

	const resolvedAssets: Record<string, string> = {};
	if (manifest?.assets && typeof manifest.assets === 'object') {
		for (const [k, v] of Object.entries(manifest.assets)) {
			const resolved = resolveThemeAssetPath(opts?.themeDir, v);
			if (resolved) resolvedAssets[k] = resolved;
		}
	}

	const wallpaperPath = resolveThemeAssetPath(opts?.themeDir, manifest?.wallpaper?.path);

	return {
		id,
		label,
		description,
		modes,
		isLight: isLightOnly,
		opaque,
		opacity,
		blur,
		blurRadius: axes.material.blur.radius,
		blurNoise: axes.material.blur.noise,
		blurSaturation: axes.material.blur.saturation,
		font: axes.typography.sans,
		monoFont: axes.typography.mono,
		fontSize: axes.typography.size,
		radius: axes.shape.radius,
		animationScale: axes.motion.scale,
		reduceMotion: axes.motion.reduceMotion,
		...(manifest?.wallpaper?.scheme ? { paletteScheme: manifest.wallpaper.scheme } : {}),
		...(wallpaperPath ? { wallpaperPath } : {}),
		dynamicPalette,
		custom: true,
		...(opts?.themeDir ? { themeDir: opts.themeDir } : {}),
		...(filePath ? { filePath } : {}),
		...(opts?.manifestPath ? { manifestPath: opts.manifestPath } : {}),
		...(manifest ? { manifest } : {}),
		tokens: buildDesignTokenMap(axes, manifest?.overrides),
		...(Object.keys(resolvedAssets).length > 0 ? { assets: resolvedAssets } : {}),
		css,
		paletteOverride: Object.keys(darkPal).length > 0 ? darkPal : undefined,
		lightPaletteOverride: Object.keys(lightPal).length > 0 ? lightPal : undefined
	};
}

function registerThemeEntry(
	id: string,
	fullPath: string | undefined,
	css: string,
	result: Record<string, InternalStyleMeta>,
	themeDir?: string
): void {
	const { manifest, manifestPath } = parseThemeManifest(themeDir);
	if (!manifest && !css.trim()) return;
	result[id] = parseCustomStyleMeta(id, fullPath, css, { themeDir, manifest, manifestPath });
}

function scanSingleThemesDir(themesDir: string, result: Record<string, InternalStyleMeta>): void {
	if (!themesDir || !fileExistsSync(themesDir)) return;

	const Gio = getHostGI('Gio', '2.0');
	if (Gio?.File) {
		try {
			const dir = Gio.File.new_for_path(themesDir);
			if (!dir.query_exists(null)) return;
			const enumerator = dir.enumerate_children(
				'standard::name,standard::type',
				Gio.FileQueryInfoFlags.NONE,
				null
			);
			let info: any;
			while ((info = enumerator.next_file(null)) !== null) {
				const name = String(info.get_name?.() ?? '');
				const ftype = info.get_file_type?.();
				if (ftype === (Gio.FileType?.DIRECTORY ?? 2)) {
					const id = name.trim();
					if (!id || id === '.' || id === '..' || !SAFE_STYLE_ID_RE.test(id)) continue;
					const themeDir = `${themesDir}/${id}`;
					const fullPath = `${themeDir}/theme.css`;
					const css = readTextFileSync(fullPath) ?? '';
					registerThemeEntry(id, fileExistsSync(fullPath) ? fullPath : undefined, css, result, themeDir);
					continue;
				}
				if (!name.endsWith('.css')) continue;
				const id = name.slice(0, -4).trim();
				if (!id || id === '.' || id === '..' || !SAFE_STYLE_ID_RE.test(id)) continue;
				const fullPath = `${themesDir}/${name}`;
				const css = readTextFileSync(fullPath);
				if (css && css.trim().length > 0) {
					registerThemeEntry(id, fullPath, css, result);
				}
			}
			enumerator.close(null);
			return;
		} catch {
			return;
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			for (const entry of fs.readdirSync(themesDir, { withFileTypes: true })) {
				if (entry.isDirectory()) {
					const id = entry.name.trim();
					if (!id || id === '.' || id === '..' || !SAFE_STYLE_ID_RE.test(id)) continue;
					const themeDir = `${themesDir}/${id}`;
					const fullPath = `${themeDir}/theme.css`;
					const css = readTextFileSync(fullPath) ?? '';
					registerThemeEntry(id, fileExistsSync(fullPath) ? fullPath : undefined, css, result, themeDir);
					continue;
				}
				if (!entry.name.endsWith('.css')) continue;
				const id = entry.name.slice(0, -4).trim();
				if (!id || id === '.' || id === '..' || !SAFE_STYLE_ID_RE.test(id)) continue;
				const fullPath = `${themesDir}/${entry.name}`;
				const css = readTextFileSync(fullPath);
				if (css && css.trim().length > 0) {
					registerThemeEntry(id, fullPath, css, result);
				}
			}
		} catch {
			// Ignore unreadable directory
		}
	}
}

function scanCustomThemesDir(themesDir: string): Record<string, InternalStyleMeta> {
	const result: Record<string, InternalStyleMeta> = {};
	scanSingleThemesDir(themesDir, result);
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
// Pluggable External Theme Sync Dispatch & System Color-Scheme
// =============================================================================

function createThemeSyncContext(cancellable: any = null): ThemeSyncContext | null {
	const configDir = getUserConfigDir().replace(/\/+$/, '');
	if (!configDir) return null;
	return {
		configDir,
		generatedDir: `${configDir}/shell/generated`,
		cancellable,
		readTextFile: (filePath: string) => readTextFileSync(filePath),
		writeTextFile: (filePath: string, content: string) =>
			writeTextFileAsync(filePath, content, { cancellable })
	};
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
	private activeMode: ThemeMode = 'dark';
	private lastDarkStyle = 'glass';
	private liveManifestPatch: Partial<ThemeManifest> | null = null;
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
	private lastSelfWriteMs = 0;
	private dirMonitorCleanup: (() => void) | null = null;
	private stateMonitorCleanup: (() => void) | null = null;
	private toplevelsMonitorCleanup: (() => void) | null = null;
	private lastOpaqueState = false;
	private readonly blurDisabledWindows = new WeakSet<object>();
	private reloadTimerId: number | ReturnType<typeof setTimeout> | null = null;
	private reloadTimerIsGlib = false;
	private stateReloadTimerId: number | ReturnType<typeof setTimeout> | null = null;
	private stateReloadTimerIsGlib = false;
	private readonly unsubs: Array<() => void> = [];
	private readonly syncTargets = new Map<string, ThemeSyncTarget>();

	constructor(options: HostThemeManagerOptions) {
		this.host = options.host;
		this.builtinThemes = options.builtinThemes ?? {};
		this.mode = options.mode;
		this.initialAutoWallpaperTheme = Boolean(options.initialAutoWallpaperTheme);
		this.syncOnStart = Boolean(options.syncOnStart);
		this.onWarn = options.onWarn ?? ((msg) => console.warn(`[shell/theme] ${msg}`));

		if (options.syncTargets) {
			for (const target of options.syncTargets) {
				this.syncTargets.set(target.id, target);
			}
		}

		const cfgRoot = getUserConfigDir().replace(/\/+$/, '');
		this.themesDir = (
			options.themesDir ?? `${cfgRoot}/sauce/style/themes`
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
		const meta = this.resolveMeta(this.activeStyle);
		if (meta.modes.length === 1) return meta.modes[0] === 'light';
		return this.activeMode === 'light';
	}

	get polarity(): ThemeMode {
		return this.isLight ? 'light' : 'dark';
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

		// 2. Read persisted state once on start (zero writes, zero subprocesses; supports legacy wrapped format
		//    and falls back to `/var/cache/shell-greeter/theme_state.json` when running as the greetd user).
		const rawSaved =
			readJsonFileSync<Record<string, any>>(this.statePath) ??
			readJsonFileSync<Record<string, any>>('/var/cache/shell-greeter/theme_state.json');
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
		if (saved?.lastDarkStyle) {
			const resolvedLast = this.resolveStyleAlias(String(saved.lastDarkStyle)).id;
			if (this.hasStyle(resolvedLast) && !this.resolveMeta(resolvedLast).isLight) {
				this.lastDarkStyle = resolvedLast;
			}
		}
		if (saved?.customPatch) {
			this.extractedPatch = this.parseSavedPatch(saved.customPatch);
		}

		// Optional external cached palette (read-only)
		this.externalCachedPalette = loadExternalCachedPalette();

		// 3. Resolve initial active style precedence:
		//    SHELL_THEME_STYLE > highContrast override > explicit non-default KDL style > KDL light mode > persisted state > 'glass'
		const cfgTheme = this.host.config.theme;
		this.lastConfigStyle = this.resolveStyleAlias(cfgTheme.style || 'glass').id;
		this.lastConfigMode = cfgTheme.mode === 'light' ? 'light' : 'dark';
		const envStyleRaw = getEnv('SHELL_THEME_STYLE')?.trim();
		const envStyle = envStyleRaw ? this.resolveStyleAlias(envStyleRaw).id : undefined;

		if (envStyle && this.hasStyle(envStyle)) {
			this.activeStyle = envStyle;
			this.activeMode = this.lastConfigMode;
		} else if (cfgTheme.highContrast && this.lastConfigStyle === 'glass') {
			this.activeStyle = 'high-contrast';
			this.activeMode = 'dark';
		} else if (this.lastConfigStyle !== 'glass' && this.hasStyle(this.lastConfigStyle)) {
			this.activeStyle = this.lastConfigStyle;
			this.activeMode = this.lastConfigMode;
		} else if (saved?.style) {
			const resolved = this.resolveStyleAlias(String(saved.style));
			const savedMode: ThemeMode = resolved.forcedMode ?? (saved.mode === 'light' ? 'light' : 'dark');
			this.activeStyle = this.hasStyle(resolved.id) ? resolved.id : (this.getAllStyleIds()[0] ?? 'glass');
			this.activeMode = savedMode;
		} else {
			this.activeStyle = this.hasStyle('glass') ? 'glass' : (this.getAllStyleIds()[0] ?? 'glass');
			this.activeMode = this.lastConfigMode;
		}
		const activeModes = this.resolveMeta(this.activeStyle).modes;
		if (!activeModes.includes(this.activeMode)) {
			this.activeMode = activeModes[0] ?? 'dark';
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
		this.watchToplevelWindowsForBlur();
		const initialSnapshot = this.publishSnapshot();
		this.emitThemeChanged(initialSnapshot, false);

		// 6. Watch custom themes directory & persisted theme_state.json for cross-process sync (e.g. sauce-lock)
		if (this.mode === 'desktop' || fileExistsSync(this.themesDir)) {
			this.watchThemesDir(this.mode === 'desktop');
		}
		this.watchStateFile();

		// 7. Only sync system theme files on start if explicitly requested in desktop mode
		if (this.mode === 'desktop' && (this.syncOnStart || this._externalAppSync)) {
			this.syncSystemTheme(false);
		}
	}

	/** Returns the effective manifest for the active theme (resolving cross-preset `inherit` + unsaved live Studio patch). */
	private getEffectiveManifest(meta: InternalStyleMeta): ThemeManifest {
		const rawBase: ThemeManifest = meta.manifest ?? {
			label: meta.label,
			description: meta.description,
			modes: [...meta.modes],
			material: {
				finish: meta.opaque ? 'flat' : 'glass',
				opacity: meta.opacity ?? (meta.opaque ? 1 : 0.65),
				blur: { enabled: meta.blur ?? !meta.opaque }
			}
		};
		const withPatch =
			meta.id === this.activeStyle && this.liveManifestPatch
				? deepMergeManifest(rawBase, this.liveManifestPatch)
				: rawBase;
		return resolveInheritedManifest(withPatch, (refId) => this.customStyles[refId]?.manifest);
	}

	/** Returns an immutable snapshot of current theme state and available skins. */
	getSnapshot(): ThemeSnapshot {
		const meta = this.resolveMeta(this.activeStyle);
		const palette = this.computeEffectivePalette();
		const manifest = this.getEffectiveManifest(meta);
		return {
			style: this.activeStyle,
			mode: this.polarity,
			modes: meta.modes,
			label: manifest.label?.trim() || meta.label,
			isLight: this.isLight,
			primary: palette.primary,
			secondary: palette.secondary,
			autoWallpaperTheme: this.autoWallpaperTheme,
			externalAppSync: this._externalAppSync,
			extracted: Boolean(this.extractedPatch),
			themesDir: this.themesDir,
			manifest,
			available: this.getAvailableStyles()
		};
	}

	/** Switches to `style` (supports legacy `<id>-light` aliases cleanly without duplicating themes). */
	/** Resolves legacy theme IDs (`brutalist` -> `paper`, `<id>-light`, etc.) when no exact match exists. */
	private resolveStyleAlias(style: string): { id: string; forcedMode: ThemeMode | null } {
		const raw = style.trim();
		if (!raw || this.hasStyle(raw)) {
			return { id: raw, forcedMode: null };
		}
		if (raw.endsWith('-light') && raw.length > 6) {
			const base = raw.slice(0, -6);
			if (this.hasStyle(base)) {
				return { id: base, forcedMode: 'light' };
			}
			const mappedBase = LEGACY_STYLE_ALIASES[base];
			if (mappedBase && this.hasStyle(mappedBase)) {
				return { id: mappedBase, forcedMode: 'light' };
			}
		}
		const mapped = LEGACY_STYLE_ALIASES[raw];
		if (mapped && this.hasStyle(mapped)) {
			return { id: mapped, forcedMode: null };
		}
		return { id: raw, forcedMode: null };
	}

	async setStyle(style: string, notify = true): Promise<string> {
		let clean = style.trim();
		if (!clean || !SAFE_STYLE_ID_RE.test(clean)) {
			throw new Error(`Invalid style name "${style}".`);
		}

		// On-demand rescan in case the user just dropped a new theme into themesDir
		if (!this.hasStyle(clean)) {
			this.customStyles = scanCustomThemesDir(this.themesDir);
		}
		const resolved = this.resolveStyleAlias(clean);
		clean = resolved.id;
		const forcedMode = resolved.forcedMode;
		if (!this.hasStyle(clean)) {
			throw new Error(
				`Unknown style "${clean}". Available: ${this.getAllStyleIds().join(', ')}`
			);
		}

		const meta = this.resolveMeta(clean);
		const prevStyle = this.activeStyle;
		const prevMode = this.polarity;
		this.activeStyle = clean;
		this.liveManifestPatch = null;

		const desiredMode: ThemeMode = forcedMode ?? this.activeMode;
		if (meta.modes.includes(desiredMode)) {
			this.activeMode = desiredMode;
		} else {
			this.activeMode = meta.modes[0] ?? 'dark';
		}

		if (this.activeMode === 'dark') {
			this.lastDarkStyle = clean;
		}

		const changed = prevStyle !== this.activeStyle || prevMode !== this.polarity;
		await this.applyActiveThemeCss();
		await this.persistState();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(true);

		this.emitThemeChanged(snapshot, notify && changed);
		return this.activeStyle;
	}

	/** Cycles through all available themes. */
	async cycleStyle(notify = true): Promise<string> {
		const ids = this.getAllStyleIds();
		if (ids.length === 0) return this.activeStyle;
		const idx = ids.indexOf(this.activeStyle);
		const next = ids[(idx + 1) % ids.length] ?? ids[0];
		return this.setStyle(next, notify);
	}

	/** Toggles cleanly between light and dark polarity on the active theme (if supported). */
	async toggleDarkMode(notify = true): Promise<string> {
		return this.setDarkMode(this.isLight, notify);
	}

	/** Explicitly selects dark (`true`) or light (`false`) polarity on the active theme. */
	async setDarkMode(dark: boolean, notify = true): Promise<string> {
		const desired: ThemeMode = dark ? 'dark' : 'light';
		const meta = this.resolveMeta(this.activeStyle);
		if (!meta.modes.includes(desired)) {
			// Single-mode theme (dark-only or light-only): stay on its supported polarity
			this.activeMode = meta.modes[0] ?? 'dark';
			this.syncSystemTheme(true);
			return this.activeStyle;
		}
		const changed = this.activeMode !== desired;
		this.activeMode = desired;
		if (desired === 'dark') {
			this.lastDarkStyle = this.activeStyle;
		}
		await this.applyActiveThemeCss();
		await this.persistState();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(true);
		this.emitThemeChanged(snapshot, notify && changed);
		return this.activeStyle;
	}

	/** Applies a live in-memory ThemeManifest patch (Theme Studio mix & match preview). */
	async patchActiveManifest(patch: Partial<ThemeManifest>): Promise<ThemeSnapshot> {
		this.liveManifestPatch = this.liveManifestPatch
			? deepMergeManifest(this.liveManifestPatch, patch)
			: patch;
		await this.applyActiveThemeCss();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(false);
		this.emitThemeChanged(snapshot, false);
		return snapshot;
	}

	/** Saves the active (or specified) theme's `theme.json` to `~/.config/sauce/style/themes/<id>/theme.json`. */
	async saveManifest(targetId?: string, explicitManifest?: ThemeManifest): Promise<{ id: string; file: string }> {
		const id = (targetId?.trim() || this.activeStyle).replace(/[^a-zA-Z0-9._-]/g, '-');
		if (!id || id === '.' || id === '..') {
			throw new Error(`Invalid theme id "${targetId ?? ''}".`);
		}
		const meta = this.resolveMeta(this.activeStyle);
		const manifest = explicitManifest ?? this.getEffectiveManifest(meta);
		const themeDir = `${this.themesDir}/${id}`;
		const outPath = `${themeDir}/theme.json`;
		const ok = await writeTextFileAsync(outPath, JSON.stringify(manifest, null, 2) + '\n');
		if (!ok) {
			throw new Error(`Failed to write theme manifest to "${outPath}".`);
		}
		this.liveManifestPatch = null;
		this.customStyles = scanCustomThemesDir(this.themesDir);
		if (this.activeStyle !== id) {
			this.activeStyle = id;
		}
		await this.applyActiveThemeCss();
		await this.persistState();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(true);
		this.emitThemeChanged(snapshot, true);
		return { id, file: outPath };
	}

	/** Creates a brand-new JSON-first Theme Pack (`theme.json` + optional `assets/`) and activates it. */
	async createTheme(newId: string, manifest?: ThemeManifest): Promise<{ id: string; file: string }> {
		const cleanId = newId.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
		if (!cleanId || !SAFE_STYLE_ID_RE.test(cleanId)) {
			throw new Error(`Invalid theme name "${newId}".`);
		}
		const meta = this.resolveMeta(this.activeStyle);
		const base = this.getEffectiveManifest(meta);
		const nextManifest: ThemeManifest = {
			...base,
			...(manifest ?? {}),
			label: manifest?.label?.trim() || titleCaseStyle(cleanId),
			description: manifest?.description?.trim() || base.description || 'Custom Sauce Theme'
		};
		return this.saveManifest(cleanId, nextManifest);
	}

	/** Deletes a custom theme directory/file from `~/.config/sauce/style/themes/`. */
	async deleteTheme(targetId: string): Promise<{ deleted: boolean; active: string }> {
		const id = targetId.trim();
		if (!id || !SAFE_STYLE_ID_RE.test(id)) {
			throw new Error(`Invalid theme id "${targetId}".`);
		}
		const fsMod = getNodeBuiltin<typeof import('node:fs')>('fs');
		const Gio = getHostGI('Gio', '2.0');
		const dirPath = `${this.themesDir}/${id}`;
		const cssPath = `${this.themesDir}/${id}.css`;
		let removed = false;
		if (fsMod) {
			if (fsMod.existsSync(dirPath)) {
				fsMod.rmSync(dirPath, { recursive: true, force: true });
				removed = true;
			}
			if (fsMod.existsSync(cssPath)) {
				fsMod.rmSync(cssPath, { force: true });
				removed = true;
			}
		} else if (Gio?.File) {
			const delTree = (p: string) => {
				try {
					const f = Gio.File.new_for_path(p);
					if (!f.query_exists(null)) return false;
					const info = f.query_info('standard::type', Gio.FileQueryInfoFlags.NONE, null);
					if (info.get_file_type() === Gio.FileType.DIRECTORY) {
						const en = f.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
						let child: any;
						while ((child = en.next_file(null)) !== null) {
							delTree(`${p}/${child.get_name()}`);
						}
						en.close(null);
					}
					f.delete(null);
					return true;
				} catch {
					return false;
				}
			};
			removed = delTree(dirPath) || delTree(cssPath);
		}
		this.customStyles = scanCustomThemesDir(this.themesDir);
		if (this.activeStyle === id || !this.hasStyle(this.activeStyle)) {
			const fallback = this.getAllStyleIds()[0] ?? 'glass';
			this.activeStyle = fallback;
			this.liveManifestPatch = null;
			await this.applyActiveThemeCss();
			await this.persistState();
			const snap = this.publishSnapshot();
			this.syncSystemTheme(true);
			this.emitThemeChanged(snap, true);
		} else {
			this.publishSnapshot();
		}
		return { deleted: removed, active: this.activeStyle };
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
			const baseId = this.getThemeFamily(cleanSource);
			const loader = this.builtinThemes[cleanSource] ?? this.builtinThemes[baseId];
			if (!loader) {
				throw new Error(`No stylesheet source available for "${cleanSource}".`);
			}
			const rawCss = await loader();
			if (cleanSource === 'high-contrast') {
				const extracted = extractThemeVariantCss(rawCss, 'high-contrast');
				cssText = /@theme-label\b/i.test(extracted)
					? extracted
					: `/* @theme-label High Contrast */\n${extracted}`;
			} else if (cleanSource.endsWith('-light')) {
				const extracted = extractThemeVariantCss(rawCss, 'light');
				cssText = /@theme-light\b/i.test(extracted)
					? extracted
					: `/* @theme-light */\n/* @theme-label ${titleCaseStyle(cleanSource)} */\n${extracted}`;
			} else if (safeName !== cleanSource) {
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
		await this.applyActiveThemeCss();
		await this.persistState();
		const snapshot = this.publishSnapshot();
		this.syncSystemTheme(false);
		this.emitThemeChanged(snapshot, notify);
		return patch;
	}

	/** Clears any extracted wallpaper palette patch and restores the active skin's default palette. */
	async resetPalette(notify = true): Promise<void> {
		this.extractedPatch = null;
		await this.applyActiveThemeCss();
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

	/** Registers a pluggable external-app theme sync target. Returns an unregister callback. */
	registerSyncTarget(target: ThemeSyncTarget): () => void {
		this.syncTargets.set(target.id, target);
		return () => {
			if (this.syncTargets.get(target.id) === target) {
				this.syncTargets.delete(target.id);
			}
		};
	}

	/** Removes a registered theme sync target by ID. */
	unregisterSyncTarget(id: string): void {
		this.syncTargets.delete(id);
	}

	/**
	 * Opt-in external app theme sync:
	 * - `true`: runs all registered `ThemeSyncTarget` exporters and enables their integration hooks.
	 * - `false`: disables external integration hooks (e.g. removing auto-wired CSS `@import` markers).
	 */
	async setExternalAppSync(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this._externalAppSync = next;
		await this.persistState();
		this.publishSnapshot();

		const payload = this.buildSyncPayload();
		if (next) {
			try {
				this.syncCancellable?.cancel?.();
			} catch {
				// Ignore
			}
			const Gio = getHostGI('Gio', '2.0');
			const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
			this.syncCancellable = cancellable;
			await this.runSyncTargetsAsync(payload, cancellable);
			await this.setSyncTargetsEnabledAsync(true, payload, cancellable);
		} else {
			await this.setSyncTargetsEnabledAsync(false, payload, null);
		}
		this.host.emit('host:external-theme-sync', {
			enabled: next,
			payload: payload as unknown as Record<string, unknown>
		});
	}

	/** Disposes file monitors, debounce timers, cancellables, bus subscriptions, and IPC target. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.started = false;

		this.clearReloadTimer();
		this.clearStateReloadTimer();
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
		this.stateMonitorCleanup?.();
		this.stateMonitorCleanup = null;
		this.toplevelsMonitorCleanup?.();
		this.toplevelsMonitorCleanup = null;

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
		const seen = new Set<string>();
		const out: string[] = [];
		const add = (id: string) => {
			if (!seen.has(id)) {
				seen.add(id);
				out.push(id);
			}
		};
		for (const id of Object.keys(this.customStyles).sort()) {
			add(id);
		}
		for (const id of Object.keys(this.builtinThemes).sort()) {
			add(id);
		}
		return out;
	}

	private getAvailableStyles(): ThemeStyleInfo[] {
		return this.getAllStyleIds().map((id) => {
			const meta = this.resolveMeta(id);
			const manifest = this.getEffectiveManifest(meta);
			const axes = resolveThemeAxes(manifest);
			const darkPal = { ...DEFAULT_GLASS_PALETTE, ...(meta.paletteOverride ?? {}) };
			const lightPal = meta.lightPaletteOverride
				? { ...DEFAULT_GLASS_PALETTE, ...meta.lightPaletteOverride }
				: null;
			return {
				id: meta.id,
				label: manifest.label?.trim() || meta.label,
				description: manifest.description?.trim() || meta.description,
				custom: Boolean(meta.custom),
				modes: meta.modes,
				isLight: meta.modes.length === 1 && meta.modes[0] === 'light',
				opaque: axes.material.opaque,
				opacity: axes.material.opacity,
				blur: axes.material.blur.enabled,
				font: axes.typography.sans,
				monoFont: axes.typography.mono,
				radius: axes.shape.radius,
				animationScale: axes.motion.scale,
				...(meta.paletteScheme ? { paletteScheme: meta.paletteScheme } : {}),
				...(meta.wallpaperPath ? { wallpaperPath: meta.wallpaperPath } : {}),
				dynamicPalette: this.isDynamicPaletteEnabled(meta, manifest),
				...(meta.themeDir ? { themeDir: meta.themeDir } : {}),
				...(meta.filePath ? { filePath: meta.filePath } : {}),
				...(meta.manifestPath ? { manifestPath: meta.manifestPath } : {}),
				manifest,
				...(meta.assets ? { assets: meta.assets } : {}),
				swatches: {
					bg: darkPal.background,
					surface: darkPal.surface,
					card: darkPal.surfaceVariant,
					primary: darkPal.primary,
					secondary: darkPal.secondary,
					fg: darkPal.surfaceText
				},
				...(lightPal
					? {
							lightSwatches: {
								bg: lightPal.background,
								surface: lightPal.surface,
								card: lightPal.surfaceVariant,
								primary: lightPal.primary,
								secondary: lightPal.secondary,
								fg: lightPal.surfaceText
							}
						}
					: {})
			};
		});
	}

	private hasStyle(id: string): boolean {
		return Boolean(this.customStyles[id] || this.builtinThemes[id]);
	}

	private resolveMeta(id: string): InternalStyleMeta {
		if (this.customStyles[id]) return this.customStyles[id];
		if (this.builtinThemes[id]) {
			return {
				id,
				label: titleCaseStyle(id),
				description: 'Registered CSS theme',
				modes: ['dark', 'light'],
				isLight: id.endsWith('-light'),
				custom: false
			};
		}
		return FALLBACK_THEME_META;
	}

	private getThemeFamily(styleId: string): string {
		const meta = this.customStyles[styleId];
		if (meta?.baseStyle) return meta.baseStyle;
		if (styleId.endsWith('-light') && styleId.length > 6) {
			return styleId.slice(0, -6);
		}
		return styleId;
	}

	private findPreferredLightStyle(forStyle?: string): string {
		const family = forStyle ? this.getThemeFamily(forStyle) : '';
		if (family) {
			const familyLight = `${family}-light`;
			if (this.hasStyle(familyLight) && this.resolveMeta(familyLight).isLight) {
				return familyLight;
			}
		}
		for (const id of this.getAllStyleIds()) {
			if (this.resolveMeta(id).isLight) return id;
		}
		return this.activeStyle;
	}

	private isDynamicPaletteEnabled(
		meta: InternalStyleMeta,
		manifest: ThemeManifest = this.getEffectiveManifest(meta)
	): boolean {
		const css = meta.css ?? '';
		if (/@static-palette\b/i.test(css)) {
			return false;
		}
		if (typeof manifest.wallpaper?.dynamic === 'boolean') {
			return manifest.wallpaper.dynamic;
		}
		return Boolean(meta.dynamicPalette);
	}

	private supportsDynamicWallpaperPalette(): boolean {
		const meta = this.resolveMeta(this.activeStyle);
		return this.isDynamicPaletteEnabled(meta);
	}

	private computeEffectivePalette(): PaletteTokens {
		const meta = this.resolveMeta(this.activeStyle);
		const isLight = this.isLight;
		const manifest = this.getEffectiveManifest(meta);
		const manifestPal = manifestPaletteToTokens(isLight ? manifest.palette?.light : manifest.palette?.dark);
		const baseOverride = isLight
			? (meta.lightPaletteOverride ?? meta.paletteOverride)
			: meta.paletteOverride;
		let palette: PaletteTokens;

		if (baseOverride || Object.keys(manifestPal).length > 0) {
			palette = { ...DEFAULT_GLASS_PALETTE, ...(baseOverride ?? {}), ...manifestPal };
		} else {
			palette = {
				...DEFAULT_GLASS_PALETTE,
				...(this.externalCachedPalette ?? {})
			};
		}

		if (this.supportsDynamicWallpaperPalette() && this.extractedPatch) {
			const wpScheme = manifest.wallpaper?.scheme?.trim() || meta.paletteScheme || 'tonal-spot';
			const derived = deriveTokensFromPatch(this.extractedPatch, isLight, wpScheme);
			palette = {
				...palette,
				primary: derived.primary,
				onPrimary: derived.onPrimary,
				secondary: derived.secondary,
				primaryContainer: derived.primaryContainer,
				info: derived.info
			};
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
		const manifest = this.getEffectiveManifest(activeMeta);
		const axes = resolveThemeAxes(manifest);
		const isLight = this.isLight;
		const palette = this.computeEffectivePalette();
		const applyWallpaperTokens =
			this.supportsDynamicWallpaperPalette() &&
			this.extractedPatch !== null;
		const dynamicPalette = applyWallpaperTokens ? palette : null;

		const hasCustomCss = Boolean(activeMeta.css && activeMeta.css.trim().length > 0);
		const { varsCss, structureCss } = compileThemeManifestLayers(
			axes,
			{
				bg: palette.background,
				surface: palette.surface,
				card: palette.surfaceVariant,
				fg: palette.surfaceText,
				muted: palette.surfaceVariantText,
				primary: palette.primary,
				onPrimary: palette.onPrimary,
				primaryContainer: palette.primaryContainer,
				secondary: palette.secondary,
				border: palette.outline,
				error: palette.error,
				warning: palette.warning,
				info: palette.info
			},
			hasCustomCss
		);
		this.host.css.setManifestThemeLayers(structureCss, varsCss);

		const effectiveTheme: HostThemeConfig = {
			...cfgTheme,
			style: this.activeStyle,
			mode: isLight ? 'light' : 'dark',
			highContrast:
				this.activeStyle === 'high-contrast' ? true : cfgTheme.highContrast,
			...(axes.typography.sans && !cfgTheme.font ? { font: axes.typography.sans } : {}),
			...(typeof axes.motion.scale === 'number'
				? { animationScale: axes.motion.scale }
				: {}),
			...(typeof axes.motion.reduceMotion === 'boolean'
				? { reduceMotion: axes.motion.reduceMotion }
				: {}),
			...(dynamicPalette && !cfgTheme.accent ? { accent: dynamicPalette.primary } : {}),
			...(dynamicPalette && !cfgTheme.secondary ? { secondary: dynamicPalette.secondary } : {})
		};
		await this.host.css.applyTheme(effectiveTheme);
		this.applyDynamicPaletteLayer();
		const disableBlur = axes.material.opaque || !axes.material.blur.enabled;
		this.syncWindowBlurState(disableBlur);
	}

	/**
	 * Toggles `.no-blur` and `.theme-opaque` across all GTK4 toplevel windows when an
	 * opaque (non-glass) theme is active so `libwayland_blur.so` detaches compositor blur
	 * cleanly (zero ghost blur halos or double borders) and re-engages blur on Glass themes.
	 */
	private syncWindowBlurState(opaque: boolean): void {
		this.lastOpaqueState = opaque;
		const Gtk = getHostGI('Gtk', '4.0');
		const toplevels = Gtk?.Window?.get_toplevels?.() ?? Gtk?.Window?.list_toplevels?.();
		if (!toplevels || typeof toplevels.get_n_items !== 'function') return;

		try {
			const count = toplevels.get_n_items();
			for (let i = 0; i < count; i++) {
				const win = toplevels.get_item?.(i);
				if (!win || typeof win !== 'object') continue;
				this.applyBlurClassToWindow(win, opaque);
			}
		} catch {
			// Ignore when running headless or during teardown
		}
	}

	private applyBlurClassToWindow(win: any, opaque: boolean): void {
		try {
			if (opaque) {
				win.add_css_class?.('theme-opaque');
				if (!win.has_css_class?.('no-blur')) {
					win.add_css_class?.('no-blur');
					this.blurDisabledWindows.add(win);
				}
				win.queue_draw?.();
			} else {
				win.remove_css_class?.('theme-opaque');
				if (this.blurDisabledWindows.has(win)) {
					win.remove_css_class?.('no-blur');
					this.blurDisabledWindows.delete(win);
				}
				win.queue_draw?.();
			}
		} catch {
			// Ignore destroyed window
		}
	}

	private watchToplevelWindowsForBlur(): void {
		if (this.toplevelsMonitorCleanup || this.disposed) return;
		const Gtk = getHostGI('Gtk', '4.0');
		const toplevels = Gtk?.Window?.get_toplevels?.();
		if (!toplevels || typeof toplevels.connect !== 'function') return;
		try {
			const sigId = toplevels.connect('items-changed', () => {
				if (this.disposed) return;
				this.syncWindowBlurState(this.lastOpaqueState);
			});
			this.toplevelsMonitorCleanup = () => {
				try {
					toplevels.disconnect(sigId);
				} catch {
					// Ignore
				}
			};
		} catch {
			// Optional in headless mode
		}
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
			mode: this.polarity,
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
			this.lastSelfWriteMs = Date.now();
			try {
				await writeTextFileAsync(this.statePath, payload, { private: true });
				this.lastSelfWriteMs = Date.now();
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

	private async runSyncTargetsAsync(
		payload: ThemeSyncPayload,
		cancellable: any = null
	): Promise<string[]> {
		if (this.syncTargets.size === 0) return [];
		const ctx = createThemeSyncContext(cancellable);
		if (!ctx) return [];
		const written: string[] = [];
		await Promise.all(
			[...this.syncTargets.values()].map(async (target) => {
				try {
					const files = await target.sync(payload, ctx);
					if (Array.isArray(files)) written.push(...files);
				} catch (err) {
					this.onWarn(`Theme sync target "${target.id}" failed: ${err}`);
				}
			})
		);
		return written;
	}

	private async setSyncTargetsEnabledAsync(
		enabled: boolean,
		payload: ThemeSyncPayload,
		cancellable: any = null
	): Promise<string[]> {
		if (this.syncTargets.size === 0) return [];
		const ctx = createThemeSyncContext(cancellable);
		if (!ctx) return [];
		const updated: string[] = [];
		await Promise.all(
			[...this.syncTargets.values()].map(async (target) => {
				if (typeof target.setEnabled !== 'function') return;
				try {
					const files = await target.setEnabled(enabled, payload, ctx);
					if (Array.isArray(files)) updated.push(...files);
				} catch (err) {
					this.onWarn(`Theme sync target "${target.id}" toggle failed: ${err}`);
				}
			})
		);
		return updated;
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
		void this.runSyncTargetsAsync(payload, cancellable);

		if (this._externalAppSync) {
			this.host.emit('host:external-theme-sync', {
				enabled: true,
				payload: payload as unknown as Record<string, unknown>
			});
		}

		const nextScheme: ColorSchemePreference = payload.isLight ? 'prefer-light' : 'prefer-dark';
		if (forceColorScheme || nextScheme !== this.lastSyncedColorScheme) {
			this.lastSyncedColorScheme = nextScheme;
			syncSystemColorScheme(nextScheme);
		}

		// Sync theme-declared GTK icon theme, cursor theme, and cursor size (when specified on theme.json)
		const meta = this.resolveMeta(this.activeStyle);
		const manifest = this.getEffectiveManifest(meta);
		const iconCfg = manifest.icons;
		if (iconCfg && (iconCfg.gtkTheme || iconCfg.cursorTheme || typeof iconCfg.cursorSize === 'number')) {
			try {
				const source = Gio?.SettingsSchemaSource?.get_default?.();
				const schema = source ? source.lookup('org.gnome.desktop.interface', true) : null;
				if (schema && Gio?.Settings) {
					const settings = new Gio.Settings({ settings_schema: schema });
					if (iconCfg.gtkTheme) settings.set_string('icon-theme', iconCfg.gtkTheme);
					if (iconCfg.cursorTheme) settings.set_string('cursor-theme', iconCfg.cursorTheme);
					if (typeof iconCfg.cursorSize === 'number' && iconCfg.cursorSize >= 16) {
						settings.set_int('cursor-size', Math.round(iconCfg.cursorSize));
					}
				}
			} catch {
				// Ignore in headless/non-GNOME environments
			}
			if (iconCfg.cursorTheme || typeof iconCfg.cursorSize === 'number') {
				this.host.emit('compositor:set-cursor', {
					...(iconCfg.cursorTheme ? { theme: iconCfg.cursorTheme } : {}),
					...(typeof iconCfg.cursorSize === 'number' ? { size: Math.round(iconCfg.cursorSize) } : {})
				});
			}
		}
	}

	private emitThemeChanged(snapshot: ThemeSnapshot, notify: boolean): void {
		const meta = this.resolveMeta(this.activeStyle);
		const manifest = this.getEffectiveManifest(meta);
		const axes = resolveThemeAxes(manifest);
		const palette = this.computeEffectivePalette();
		const cfgAccent = this.host.config.theme.accent?.trim();
		const cfgSecondary = this.host.config.theme.secondary?.trim();
		const wallpaper = meta.wallpaperPath && fileExistsSync(meta.wallpaperPath)
			? meta.wallpaperPath
			: this.resolveCurrentWallpaperPath();
		const opaque = axes.material.opaque;
		const opacity = axes.material.opacity;
		const blur = axes.material.blur.enabled;
		const font = axes.typography.sans;
		const monoFont = axes.typography.mono;
		const fontSize = axes.typography.size;
		const radius = axes.shape.radius;
		const animationScale = axes.motion.scale;
		const reduceMotion = axes.motion.reduceMotion || Boolean(this.host.config.theme.reduceMotion);
		const tokens = buildDesignTokenMap(axes, manifest.overrides);
		const wpDynamic = this.isDynamicPaletteEnabled(meta, manifest);
		const wpScheme = manifest.wallpaper?.scheme?.trim() || meta.paletteScheme || 'tonal-spot';

		const eventPayload = {
			style: snapshot.style,
			mode: snapshot.mode,
			modes: snapshot.modes,
			label: snapshot.label,
			themeDir: meta.themeDir ?? this.themesDir,
			primary: cfgAccent || snapshot.primary,
			secondary: cfgSecondary || cfgAccent || snapshot.secondary,
			radius,
			font,
			monoFont,
			fontSize,
			isLight: snapshot.isLight,
			opaque,
			opacity,
			blur,
			surface: {
				finish: axes.material.finish,
				opaque,
				opacity,
				blur,
				blurRadius: axes.material.blur.radius,
				blurNoise: axes.material.blur.noise,
				blurSaturation: axes.material.blur.saturation
			},
			typography: { font, monoFont, fontSize },
			geometry: {
				radius,
				corner: axes.shape.corner,
				strokeWidth: axes.stroke.width,
				elevation: axes.chrome.elevation,
				topology: axes.chrome.topology
			},
			motion: { animationScale, reduceMotion, feel: axes.motion.feel },
			icons: axes.icons,
			tokens,
			manifest,
			wallpaper,
			wallpaperConfig: {
				path: meta.wallpaperPath ?? '',
				dynamic: wpDynamic,
				scheme: wpScheme
			},
			assets: meta.assets ?? {},
			palette: {
				primary: cfgAccent || palette.primary,
				onPrimary: palette.onPrimary,
				primaryContainer: palette.primaryContainer,
				secondary: cfgSecondary || cfgAccent || palette.secondary,
				background: palette.background,
				surface: palette.surface,
				surfaceVariant: palette.surfaceVariant,
				outline: palette.outline,
				surfaceText: palette.surfaceText,
				surfaceVariantText: palette.surfaceVariantText,
				error: palette.error,
				warning: palette.warning,
				info: palette.info
			},
			autoWallpaperTheme: snapshot.autoWallpaperTheme,
			extracted: snapshot.extracted,
			notify,
			snapshot
		};
		this.host.emit('host:theme-changed', eventPayload);
		this.host.emit('theme:changed', eventPayload);
		if (notify && meta.wallpaperPath && fileExistsSync(meta.wallpaperPath)) {
			this.host.emit('wallpaper:set', { path: meta.wallpaperPath });
		}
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
						if (
							(f1 && (f1.endsWith('.css') || f1 === 'theme.json')) ||
							(f2 && (f2.endsWith('.css') || f2 === 'theme.json'))
						) {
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

	private parseSavedPatch(raw: unknown): ExtractedPalettePatch | null {
		if (!raw || typeof raw !== 'object') return null;
		const p = raw as Record<string, any>;
		if (typeof p.primary !== 'string') return null;
		const savedLight =
			p.light && typeof p.light.primary === 'string'
				? {
						primary: p.light.primary,
						onPrimary:
							typeof p.light.onPrimary === 'string'
								? p.light.onPrimary
								: pickReadableOnColor(p.light.primary, '#14171f', '#ffffff'),
						secondary:
							typeof p.light.secondary === 'string' ? p.light.secondary : p.light.primary,
						primaryContainer:
							typeof p.light.primaryContainer === 'string'
								? p.light.primaryContainer
								: '#dce7fa',
						info: typeof p.light.info === 'string' ? p.light.info : p.light.primary
					}
				: undefined;
		return {
			hue: Number(p.hue) || 0,
			...(typeof p.chroma === 'number' && Number.isFinite(p.chroma) ? { chroma: p.chroma } : {}),
			primary: p.primary,
			onPrimary:
				typeof p.onPrimary === 'string'
					? p.onPrimary
					: pickReadableOnColor(p.primary, '#0b1018', '#ffffff'),
			secondary: typeof p.secondary === 'string' ? p.secondary : p.primary,
			primaryContainer:
				typeof p.primaryContainer === 'string' ? p.primaryContainer : '#223042',
			info: typeof p.info === 'string' ? p.info : p.primary,
			...(savedLight ? { light: savedLight } : {})
		};
	}

	private clearStateReloadTimer(): void {
		if (this.stateReloadTimerId === null) return;
		if (this.stateReloadTimerIsGlib) {
			try {
				getHostGI('GLib', '2.0')?.Source?.remove?.(this.stateReloadTimerId);
			} catch {
				// Ignore
			}
		} else {
			clearTimeout(this.stateReloadTimerId as ReturnType<typeof setTimeout>);
		}
		this.stateReloadTimerId = null;
		this.stateReloadTimerIsGlib = false;
	}

	private scheduleStateReload(): void {
		if (this.disposed || this.persistingState || Date.now() - this.lastSelfWriteMs < 500) return;
		this.clearStateReloadTimer();
		const GLib = getHostGI('GLib', '2.0');
		if (GLib && typeof GLib.timeout_add === 'function') {
			this.stateReloadTimerIsGlib = true;
			this.stateReloadTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, 160, () => {
				this.stateReloadTimerId = null;
				this.stateReloadTimerIsGlib = false;
				if (!this.disposed) {
					void this.reloadPersistedState().catch(() => {});
				}
				return GLib.SOURCE_REMOVE ?? false;
			});
			return;
		}
		this.stateReloadTimerIsGlib = false;
		this.stateReloadTimerId = setTimeout(() => {
			this.stateReloadTimerId = null;
			if (!this.disposed) {
				void this.reloadPersistedState().catch(() => {});
			}
		}, 160);
	}

	private async reloadPersistedState(): Promise<void> {
		if (this.disposed || this.persistingState || Date.now() - this.lastSelfWriteMs < 500) return;
		const rawSaved = readJsonFileSync<Record<string, any>>(this.statePath);
		const saved = (
			rawSaved && typeof rawSaved.data === 'object' && rawSaved.data !== null
				? rawSaved.data
				: rawSaved
		) as Partial<PersistedThemeState> | null;
		if (!saved) return;

		let changed = false;
		if (typeof saved.autoWallpaperTheme === 'boolean' && saved.autoWallpaperTheme !== this.autoWallpaperTheme) {
			this.autoWallpaperTheme = saved.autoWallpaperTheme;
			changed = true;
		}
		if (saved.lastDarkStyle) {
			const resolvedLast = this.resolveStyleAlias(String(saved.lastDarkStyle)).id;
			if (
				this.hasStyle(resolvedLast) &&
				!this.resolveMeta(resolvedLast).isLight &&
				resolvedLast !== this.lastDarkStyle
			) {
				this.lastDarkStyle = resolvedLast;
			}
		}

		const nextPatch = saved.customPatch ? this.parseSavedPatch(saved.customPatch) : null;
		if (JSON.stringify(nextPatch) !== JSON.stringify(this.extractedPatch)) {
			this.extractedPatch = nextPatch;
			changed = true;
		}

		const envStyle = getEnv('SHELL_THEME_STYLE')?.trim();
		if (!envStyle && saved.style) {
			if (!this.hasStyle(saved.style)) {
				this.customStyles = scanCustomThemesDir(this.themesDir);
			}
			const nextStyle = this.resolveStyleAlias(String(saved.style)).id;
			if (nextStyle !== this.activeStyle && this.hasStyle(nextStyle)) {
				this.activeStyle = nextStyle;
				changed = true;
			}
		}

		if (!changed) return;
		await this.applyActiveThemeCss();
		const snapshot = this.publishSnapshot();
		this.emitThemeChanged(snapshot, false);
	}

	private watchStateFile(): void {
		if (this.stateMonitorCleanup || this.disposed || !this.statePath) return;
		const Gio = getHostGI('Gio', '2.0');
		if (!Gio?.File) return;
		const lastSlash = this.statePath.lastIndexOf('/');
		if (lastSlash <= 0) return;
		const dirPath = this.statePath.slice(0, lastSlash);
		const targetBase = this.statePath.slice(lastSlash + 1);
		if (!dirPath || !targetBase) return;

		try {
			const dir = Gio.File.new_for_path(dirPath);
			if (!dir.query_exists(null)) return;
			const monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
			const sigId = monitor.connect(
				'changed',
				(_mon: any, file: any, otherFile: any, eventType: number) => {
					if (
						eventType !== Gio.FileMonitorEvent.CHANGES_DONE_HINT &&
						eventType !== Gio.FileMonitorEvent.CREATED &&
						eventType !== Gio.FileMonitorEvent.MOVED_IN &&
						eventType !== Gio.FileMonitorEvent.RENAMED &&
						eventType !== Gio.FileMonitorEvent.CHANGED
					) {
						return;
					}
					const f1 = String(file?.get_basename?.() ?? '');
					const f2 = String(otherFile?.get_basename?.() ?? '');
					if (f1 === targetBase || f2 === targetBase) {
						this.scheduleStateReload();
					}
				}
			);
			this.stateMonitorCleanup = () => {
				try {
					monitor.disconnect(sigId);
					monitor.cancel();
				} catch {
					// Ignore
				}
			};
		} catch {
			// Optional cross-process state sync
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
						nextCfgMode === 'light' &&
						this.hasStyle(nextCfgStyle) &&
						!this.resolveMeta(nextCfgStyle).isLight
							? this.findPreferredLightStyle(nextCfgStyle)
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
				void this.applyActiveThemeCss()
					.then(() => {
						this.publishSnapshot();
					})
					.catch((err) => {
						this.onWarn(`Config theme refresh failed: ${err}`);
					});
			})
		);
	}

	private registerIpc(): void {
		const disposeIpc = this.host.ipc.registerTarget(
			'theme',
			{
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
					this.liveManifestPatch = null;
					const customThemes = await this.reloadCustomThemes(true);
					return { active: this.activeStyle, mode: this.polarity, customThemes };
				},

				patch: async (patchJson?: string) => {
					const raw = typeof patchJson === 'string' ? JSON.parse(patchJson) : patchJson;
					if (!raw || typeof raw !== 'object') {
						throw new Error('theme.patch requires a JSON object.');
					}
					return this.patchActiveManifest(raw as Partial<ThemeManifest>);
				},

				save: async (targetId?: string, manifestJson?: string) => {
					const explicit =
						typeof manifestJson === 'string' && manifestJson.trim()
							? (JSON.parse(manifestJson) as ThemeManifest)
							: undefined;
					return this.saveManifest(targetId, explicit);
				},

				create: async (newId?: string, manifestJson?: string) => {
					if (!newId?.trim()) throw new Error('theme.create requires a theme name.');
					const explicit =
						typeof manifestJson === 'string' && manifestJson.trim()
							? (JSON.parse(manifestJson) as ThemeManifest)
							: undefined;
					return this.createTheme(newId, explicit);
				},

				delete: async (targetId?: string) => {
					if (!targetId?.trim()) throw new Error('theme.delete requires a theme id.');
					return this.deleteTheme(targetId);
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
			},
			{
				style: {
					label: 'Set Theme Style',
					description: 'Switch active theme preset, cycle presets, or list available themes',
					argsHint: '[name|cycle|list]'
				},
				list: {
					label: 'List Themes',
					description: 'List active theme, themes directory, and available theme manifests',
					bindable: false
				},
				export: {
					label: 'Export Theme',
					description: 'Export a theme manifest to the user themes directory',
					argsHint: '[source] [targetName]',
					bindable: false
				},
				'export-base': {
					label: 'Export Base CSS',
					description: 'Export base shell CSS stylesheets to the user styles directory',
					bindable: false
				},
				reload: {
					label: 'Reload Themes',
					description: 'Reload custom theme manifests and stylesheets from disk'
				},
				patch: {
					label: 'Patch Active Theme',
					description: 'Apply a live JSON manifest patch over the active theme',
					argsHint: '<json>',
					bindable: false
				},
				save: {
					label: 'Save Theme',
					description: 'Persist active or provided theme manifest to disk',
					argsHint: '[targetId] [manifestJson]',
					bindable: false
				},
				create: {
					label: 'Create Theme',
					description: 'Create a new custom theme manifest in the user themes directory',
					argsHint: '<newId> [manifestJson]',
					bindable: false
				},
				delete: {
					label: 'Delete Theme',
					description: 'Delete a custom user theme by ID',
					argsHint: '<targetId>',
					bindable: false
				},
				extract: {
					label: 'Extract Wallpaper Palette',
					description: 'Extract dynamic OKLCH accent palette from current or given wallpaper image',
					argsHint: '[imagePath]'
				},
				reset: {
					label: 'Reset Theme Palette',
					description: 'Clear extracted wallpaper palette overrides and restore preset defaults'
				},
				auto: {
					label: 'Toggle Auto Wallpaper Palette',
					description: 'Toggle or set automatic wallpaper palette extraction (on|off|toggle)',
					argsHint: '[on|off|toggle]'
				},
				dark: {
					label: 'Dark Mode',
					description: 'Switch theme polarity to dark mode',
					phrases: ['dark mode', 'enable dark mode', 'switch to dark mode']
				},
				light: {
					label: 'Light Mode',
					description: 'Switch theme polarity to light mode',
					phrases: ['light mode', 'enable light mode', 'switch to light mode']
				},
				toggle: {
					label: 'Toggle Dark/Light Mode',
					description: 'Toggle between dark and light theme polarity',
					phrases: ['toggle dark mode', 'toggle theme mode']
				},
				getMode: {
					label: 'Get Polarity Mode',
					description: 'Return current theme polarity (dark or light)',
					bindable: false
				},
				status: {
					label: 'Theme Status',
					description: 'Return active theme snapshot, polarity, tokens, and available styles',
					bindable: false
				}
			}
		);

		this.unsubs.push(disposeIpc);
	}
}
