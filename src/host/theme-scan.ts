/** Extracted from theme-manager.ts (pure refactor). */
import {
	fileExistsSync,
	getHomeDir,
	getHostGI,
	getNodeBuiltin,
	readTextFileSync
} from './env.ts';
import { extractThemeVariantCss } from './css-loader.ts';
import { buildDesignTokenMap, resolveThemeAxes, type ThemeManifest, type ThemeMode } from './theme-compiler.ts';
import {
	type PaletteTokens,
	hexToRgba,
	pickReadableOnColor
} from './theme-palette.ts';
import {
	getUserCacheDir,
	readJsonFileSync
} from './theme-io.ts';

export interface InternalStyleMeta {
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

export const SAFE_STYLE_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function titleCaseStyle(id: string): string {
	return id
		.split(/[-_]+/)
		.filter(Boolean)
		.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
		.join(' ');
}

export function resolveThemeAssetPath(themeDir: string | undefined, rawPath: string | undefined): string | undefined {
	const clean = (rawPath ?? '').trim();
	if (!clean) return undefined;
	if (clean.startsWith('~/')) {
		return `${getHomeDir().replace(/\/+$/, '')}/${clean.slice(2)}`;
	}
	if (clean.startsWith('/')) return clean;
	if (themeDir) return `${themeDir.replace(/\/+$/, '')}/${clean.replace(/^\.\//, '')}`;
	return clean;
}

export function parseThemeManifest(themeDir: string | undefined): {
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

export function extractPaletteFromCss(css: string, variant: 'dark' | 'light'): Partial<PaletteTokens> {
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

export function manifestPaletteToTokens(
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

export function parseCustomStyleMeta(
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

export function registerThemeEntry(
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

export function scanSingleThemesDir(themesDir: string, result: Record<string, InternalStyleMeta>): void {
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

export function scanCustomThemesDir(themesDir: string): Record<string, InternalStyleMeta> {
	const result: Record<string, InternalStyleMeta> = {};
	scanSingleThemesDir(themesDir, result);
	return result;
}

/** Reads optional cached palette JSON (`~/.cache/shell/palette.json`). */
export function loadExternalCachedPalette(): Partial<PaletteTokens> | null {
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

export function buildDynamicPaletteCss(palette: PaletteTokens, isLight = false): string {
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
