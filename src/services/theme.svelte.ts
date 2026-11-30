/**
 * Live Theme, Global Stylesheet Switcher, Custom User Themes & Dynamic Wallpaper Palette Service.
 *
 * CSS Priority Architecture:
 * 1. `CSS_PRIORITY_APPLICATION`      — Base `:root` / `@define-color` tokens (`buildShellTokensCss`)
 *                                      so wallpaper palette extraction updates `glass` live with zero restart.
 * 2. `CSS_PRIORITY_APPLICATION + 10` — Single active global stylesheet (`glass`, `monolith`, `paper`,
 *                                      `phosphor`, `aurora`, or any custom `~/.config/shell/themes/<name>.css`),
 *                                      hot-swapped live on demand with zero restart.
 * 3. `CSS_PRIORITY_APPLICATION + 20` — Optional `theme { accent; secondary; font; font-size; radius; }`
 *                                      quick overrides from `~/.config/shell/config.kdl`.
 * 4. `CSS_PRIORITY_USER`             — Optional user `style-file` (`~/.config/shell/style.css`, managed by
 *                                      `ShellConfigService`), always winning on top of everything.
 */

import { CSS_PRIORITY_APPLICATION, getGI, loadCss } from 'svelte-gjs';
import { getConfigDir } from 'svelte-gjs/storage';
import { hexToRgb } from 'svelte-gjs/theme';
import baseCss from '../styles/base.css';
import glassCss from '../styles/themes/glass.css';
import monolithCss from '../styles/themes/monolith.css';
import paperCss from '../styles/themes/paper.css';
import phosphorCss from '../styles/themes/phosphor.css';
import auroraCss from '../styles/themes/aurora.css';
import type {
	BuiltinShellStyleName,
	ShellStyleName,
	ShellThemeOverrides
} from '../config/schema.js';
import {
	buildShellTokensCss,
	getHomeDir,
	loadShellConfig,
	type ShellConfig,
	type ShellPalette
} from '../lib/theme.js';
import {
	extractPaletteFromImage,
	mergePalettePatch,
	type ExtractedPalettePatch
} from '../lib/palette-extract.js';
import { createShellStore } from '../shell/lib/state-store.js';
import { wallpaper } from './wallpaper.svelte.ts';
import { toast } from './toast.svelte.ts';
import { shellConfig } from './config.svelte.ts';
import { shellHooks } from './hooks.svelte.ts';

export interface ShellStyleMeta {
	id: ShellStyleName;
	label: string;
	description: string;
	css: string;
	isLight?: boolean;
	custom?: boolean;
	filePath?: string;
	paletteOverride?: Partial<ShellPalette>;
}

export const BUILTIN_SHELL_STYLES: Record<BuiltinShellStyleName, ShellStyleMeta> = {
	glass: {
		id: 'glass',
		label: 'Glass',
		description: 'Liquid Frosted Glass',
		css: glassCss,
		isLight: false
	},
	monolith: {
		id: 'monolith',
		label: 'Monolith',
		description: 'Stealth Matte Obsidian',
		css: monolithCss,
		isLight: false,
		paletteOverride: {
			name: 'Monolith Obsidian',
			primary: '#ff5a1f',
			primaryText: '#0a0b0d',
			primaryContainer: '#2a1810',
			secondary: '#ff8c42',
			surface: '#12141a',
			surfaceText: '#f3f2ed',
			surfaceVariant: '#191d25',
			surfaceVariantText: '#8b92a1',
			surfaceTint: '#ff5a1f',
			background: '#0d0f13',
			backgroundText: '#f3f2ed',
			outline: '#2a2f3b',
			surfaceContainer: '#161920',
			surfaceContainerHigh: '#1d212a',
			surfaceContainerHighest: '#252a36',
			error: '#ff334b',
			warning: '#ffb800',
			info: '#38bdf8'
		}
	},
	paper: {
		id: 'paper',
		label: 'Paper',
		description: 'Warm Ivory Editorial (Light)',
		css: paperCss,
		isLight: true,
		paletteOverride: {
			name: 'Paper Ivory',
			primary: '#234ec4',
			primaryText: '#ffffff',
			primaryContainer: '#dde6fa',
			secondary: '#234ec4',
			surface: '#faf8f4',
			surfaceText: '#1c1917',
			surfaceVariant: '#ebe6dc',
			surfaceVariantText: '#686259',
			surfaceTint: '#234ec4',
			background: '#f4f1ea',
			backgroundText: '#1c1917',
			outline: '#cdc6b8',
			surfaceContainer: '#efebe2',
			surfaceContainerHigh: '#e6e0d4',
			surfaceContainerHighest: '#ddd6c8',
			error: '#dc2626',
			warning: '#b45309',
			info: '#234ec4'
		}
	},
	phosphor: {
		id: 'phosphor',
		label: 'Phosphor',
		description: 'CRT Terminal HUD',
		css: phosphorCss,
		isLight: false,
		paletteOverride: {
			name: 'Phosphor CRT',
			primary: '#00e676',
			primaryText: '#041008',
			primaryContainer: '#0c2a1a',
			secondary: '#5effb0',
			surface: '#060d09',
			surfaceText: '#d4ffe6',
			surfaceVariant: '#0b1811',
			surfaceVariantText: '#5ea37e',
			surfaceTint: '#00e676',
			background: '#040906',
			backgroundText: '#d4ffe6',
			outline: '#1c4a31',
			surfaceContainer: '#09140e',
			surfaceContainerHigh: '#0e1e15',
			surfaceContainerHighest: '#132a1d',
			error: '#ff4060',
			warning: '#ffd000',
			info: '#00e5ff'
		}
	},
	aurora: {
		id: 'aurora',
		label: 'Aurora',
		description: 'Plush Midnight Orchid Capsules',
		css: auroraCss,
		isLight: false,
		paletteOverride: {
			name: 'Aurora Orchid',
			primary: '#c084fc',
			primaryText: '#160e26',
			primaryContainer: '#2e1d4c',
			secondary: '#f472b6',
			surface: '#18122b',
			surfaceText: '#f7f3ff',
			surfaceVariant: '#251c42',
			surfaceVariantText: '#b6a6d6',
			surfaceTint: '#c084fc',
			background: '#120d21',
			backgroundText: '#f7f3ff',
			outline: '#5b4488',
			surfaceContainer: '#21193a',
			surfaceContainerHigh: '#2a2048',
			surfaceContainerHighest: '#342758',
			error: '#fb7185',
			warning: '#fcd34d',
			info: '#93c5fd'
		}
	}
};

export const BUILTIN_STYLE_IDS: readonly BuiltinShellStyleName[] = [
	'glass',
	'monolith',
	'paper',
	'phosphor',
	'aurora'
];

interface PersistedThemeState {
	style: ShellStyleName;
	autoWallpaperTheme: boolean;
	customPatch: ExtractedPalettePatch | null;
}

function titleCaseStyle(id: string): string {
	return id
		.split(/[-_]+/)
		.filter(Boolean)
		.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
		.join(' ');
}

function isLightHex(hex: string): boolean {
	const { r, g, b } = hexToRgb(hex);
	const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
	return lum > 0.62;
}

function parseCustomStyleMeta(id: string, filePath: string, css: string): ShellStyleMeta {
	const grabHex = (token: string): string | undefined => {
		const m = css.match(new RegExp(`${token}\\s*:\\s*(#[0-9a-fA-F]{6})\\b`));
		return m?.[1];
	};
	const primary = grabHex('--shell-primary');
	const secondary = grabHex('--shell-secondary');
	const surface = grabHex('--shell-surface');
	const surfaceText = grabHex('--shell-fg');
	const background = grabHex('--shell-bg');
	const isLight =
		/@theme-light\b/i.test(css) || (surface ? isLightHex(surface) : false);

	const paletteOverride: Partial<ShellPalette> = {};
	if (primary) paletteOverride.primary = primary;
	if (secondary) paletteOverride.secondary = secondary;
	if (surface) paletteOverride.surface = surface;
	if (surfaceText) paletteOverride.surfaceText = surfaceText;
	if (background) paletteOverride.background = background;

	return {
		id,
		label: titleCaseStyle(id),
		description: 'Custom CSS theme',
		css,
		isLight,
		custom: true,
		filePath,
		paletteOverride: Object.keys(paletteOverride).length > 0 ? paletteOverride : undefined
	};
}

function scanCustomThemesDir(themesDir: string): Record<string, ShellStyleMeta> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	const result: Record<string, ShellStyleMeta> = {};
	if (!Gio?.File || !GLib?.file_get_contents) return result;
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
			if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) continue;
			const fullPath = `${themesDir}/${name}`;
			try {
				const [ok, bytes] = GLib.file_get_contents(fullPath);
				if (!ok || !bytes) continue;
				const css = new TextDecoder('utf-8').decode(bytes);
				if (css.trim().length > 0) {
					result[id] = parseCustomStyleMeta(id, fullPath, css);
				}
			} catch {
				// skip unreadable theme file
			}
		}
		enumerator.close(null);
	} catch {
		// ignore missing themes dir
	}
	return result;
}

function buildThemeOverridesCss(overrides: ShellThemeOverrides): string {
	const rootLines: string[] = [];
	const rules: string[] = [];
	if (overrides.accent) {
		rootLines.push(`\t--shell-primary: ${overrides.accent};`);
		rootLines.push(`\t--accent-bg-color: ${overrides.accent};`);
		if (!overrides.secondary) {
			rootLines.push(`\t--shell-secondary: ${overrides.accent};`);
			rootLines.push(`\t--accent-color: ${overrides.accent};`);
		}
	}
	if (overrides.secondary) {
		rootLines.push(`\t--shell-secondary: ${overrides.secondary};`);
		rootLines.push(`\t--accent-color: ${overrides.secondary};`);
	}
	if (overrides.font) {
		rootLines.push(`\t--shell-font: "${overrides.font}", sans-serif;`);
	}
	if (overrides.fontSize !== null) {
		rootLines.push(`\t--shell-font-size: ${overrides.fontSize}px;`);
	}
	if (overrides.radius !== null) {
		const r = overrides.radius;
		const rSm = Math.max(0, Math.round(r * 0.72));
		const rLg = Math.min(32, Math.round(r * 1.25));
		rules.push(`.dms-bar-surface, .dms-card, .ct-tile, button.ct-tile, .cc-unified-tile, button.cc-unified-tile, .np-card, button.toast-pill, .osd-meter-pill { border-radius: ${r}px; }`);
		rules.push(`box.dms-pill, button.dms-pill, menubutton.dms-pill > button, button.dms-chip, button.dms-icon-btn, button.dms-seg-btn, .ct-icon-circle, button.ct-icon-circle, .cc-icon-circle, button.cc-icon-circle { border-radius: ${rSm}px; }`);
		rules.push(`popover.dms-popover > contents, .pm-dialog, .lock-auth-card, .pk-compact-dialog, .wp-modal-dialog { border-radius: ${rLg}px; }`);
	}
	if (rootLines.length === 0 && rules.length === 0) return '';
	const parts: string[] = [];
	if (rootLines.length > 0) parts.push(`:root {\n${rootLines.join('\n')}\n}`);
	if (rules.length > 0) parts.push(rules.join('\n'));
	return parts.join('\n') + '\n';
}

function updateNiriThemeColors(primary: string, primaryContainer: string): void {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_get_contents || !GLib?.file_set_contents) return;
	const kdlPath = `${getHomeDir()}/.config/niri/shell/theme.kdl`;
	try {
		const [ok, bytes] = GLib.file_get_contents(kdlPath);
		if (!ok || !bytes) return;
		let text = new TextDecoder().decode(bytes);
		text = text.replace(/active-color\s+"#[0-9a-fA-F]{6}"/g, `active-color   "${primary}"`);
		text = text.replace(/color\s+"#[0-9a-fA-F]{8}"/g, (m) =>
			m.includes('000000') ? m : `color "${primary}80"`
		);
		text = text.replace(
			/(highlight\s*\{[\s\S]*?active-color\s+)"#[0-9a-fA-F]{6}"/,
			`$1"${primaryContainer}"`
		);
		GLib.file_set_contents(kdlPath, text);
	} catch {
		// ignore if theme.kdl missing
	}
}

export class ThemeService {
	readonly #baseConfig: ShellConfig = loadShellConfig();
	readonly themesDir = `${getConfigDir('shell')}/themes`;
	readonly #store = createShellStore<PersistedThemeState>('theme_state.json', {
		style: 'glass',
		autoWallpaperTheme: false,
		customPatch: null
	});

	config = $state<ShellConfig>(loadShellConfig());
	activeStyle = $state<ShellStyleName>('glass');
	customStyles = $state<Record<string, ShellStyleMeta>>({});
	autoWallpaperTheme = $state<boolean>(false);
	extractedPatch = $state<ExtractedPalettePatch | null>(null);

	#disposeBaseCss: (() => void) | null = null;
	#disposeStyleCss: (() => void) | null = null;
	#disposeTokensCss: (() => void) | null = null;
	#disposeOverridesCss: (() => void) | null = null;
	#unsubWallpaper: (() => void) | null = null;
	#unsubConfig: (() => void) | null = null;
	#dirMonitorCleanup: (() => void) | null = null;
	#reloadTimer: ReturnType<typeof setTimeout> | null = null;

	get allStyleIds(): ShellStyleName[] {
		const customIds = Object.keys(this.customStyles)
			.filter((id) => !(BUILTIN_STYLE_IDS as readonly string[]).includes(id))
			.sort();
		return [...BUILTIN_STYLE_IDS, ...customIds];
	}

	get availableStyles(): Array<{
		id: ShellStyleName;
		label: string;
		description: string;
		custom: boolean;
		isLight: boolean;
	}> {
		return this.allStyleIds.map((id) => {
			const meta = this.#resolveMeta(id);
			return {
				id: meta.id,
				label: meta.label,
				description: meta.description,
				custom: Boolean(meta.custom),
				isLight: Boolean(meta.isLight)
			};
		});
	}

	get activeStyleMeta(): ShellStyleMeta {
		return this.#resolveMeta(this.activeStyle);
	}

	get isLight(): boolean {
		return Boolean(this.activeStyleMeta.isLight);
	}

	constructor() {
		this.customStyles = scanCustomThemesDir(this.themesDir);
		const saved = this.#store.current;
		this.autoWallpaperTheme = Boolean(saved.autoWallpaperTheme);
		const envStyle = getGI('GLib', '2.0')?.getenv?.('SHELL_THEME_STYLE')?.trim();
		if (envStyle && this.#hasStyle(envStyle)) {
			this.activeStyle = envStyle;
		} else if (saved.style && this.#hasStyle(saved.style)) {
			this.activeStyle = saved.style;
		}
		if (saved.customPatch) {
			this.extractedPatch = saved.customPatch;
		}
		this.config = {
			...this.#baseConfig,
			palette: this.#computeEffectivePalette()
		};
	}

	#hasStyle(id: string): boolean {
		return Boolean(this.customStyles[id] || (BUILTIN_SHELL_STYLES as Record<string, ShellStyleMeta>)[id]);
	}

	#resolveMeta(id: string): ShellStyleMeta {
		// Custom user CSS in ~/.config/shell/themes/<id>.css can even override a built-in style!
		if (this.customStyles[id]) return this.customStyles[id];
		if ((BUILTIN_SHELL_STYLES as Record<string, ShellStyleMeta>)[id]) {
			return (BUILTIN_SHELL_STYLES as Record<string, ShellStyleMeta>)[id];
		}
		return BUILTIN_SHELL_STYLES.glass;
	}

	#computeEffectivePalette(): ShellPalette {
		const meta = this.activeStyleMeta;
		let palette: ShellPalette = meta.paletteOverride
			? { ...this.#baseConfig.palette, ...meta.paletteOverride }
			: this.extractedPatch
				? mergePalettePatch(this.#baseConfig.palette, this.extractedPatch)
				: { ...this.#baseConfig.palette };

		const ov = shellConfig.current.theme;
		if (ov?.accent) {
			palette = { ...palette, primary: ov.accent, surfaceTint: ov.accent };
			if (!ov.secondary) palette = { ...palette, secondary: ov.accent };
		}
		if (ov?.secondary) {
			palette = { ...palette, secondary: ov.secondary };
		}
		return palette;
	}

	#persist(): void {
		this.#store.set({
			style: this.activeStyle,
			autoWallpaperTheme: this.autoWallpaperTheme,
			customPatch: this.extractedPatch ? $state.snapshot(this.extractedPatch) : null
		});
	}

	#applyLiveTokens(palette: ShellPalette): void {
		const nextConfig: ShellConfig = { ...this.#baseConfig, palette };
		this.config = nextConfig;
		const tokensCss = buildShellTokensCss(nextConfig);
		const prevDispose = this.#disposeTokensCss;
		this.#disposeTokensCss = loadCss(tokensCss, CSS_PRIORITY_APPLICATION);
		prevDispose?.();
		updateNiriThemeColors(palette.primary, palette.primaryContainer);
	}

	#applyActiveStylesheet(): void {
		if (!this.#disposeBaseCss) {
			this.#disposeBaseCss = loadCss(baseCss, CSS_PRIORITY_APPLICATION + 5);
		}
		const meta = this.activeStyleMeta;
		const prevDispose = this.#disposeStyleCss;
		this.#disposeStyleCss = loadCss(meta.css, CSS_PRIORITY_APPLICATION + 10);
		prevDispose?.();
	}

	#applyKdlOverrides(): void {
		const css = buildThemeOverridesCss(shellConfig.current.theme);
		const prevDispose = this.#disposeOverridesCss;
		this.#disposeOverridesCss = css ? loadCss(css, CSS_PRIORITY_APPLICATION + 20) : null;
		prevDispose?.();
	}

	#watchThemesDir(): void {
		this.#dirMonitorCleanup?.();
		this.#dirMonitorCleanup = null;
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.File || !GLib?.mkdir_with_parents) return;
		try {
			GLib.mkdir_with_parents(this.themesDir, 0o755);
			const dir = Gio.File.new_for_path(this.themesDir);
			const monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
			const id = monitor.connect('changed', () => {
				if (this.#reloadTimer !== null) clearTimeout(this.#reloadTimer);
				this.#reloadTimer = setTimeout(() => {
					this.#reloadTimer = null;
					this.reloadCustomThemes(true);
				}, 150);
			});
			this.#dirMonitorCleanup = () => {
				try {
					monitor.disconnect(id);
					monitor.cancel();
				} catch {
					// ignore
				}
			};
		} catch {
			// ignore monitor errors
		}
	}

	reloadCustomThemes(notifyIfActiveChanged = false): string[] {
		const prevCss = this.activeStyleMeta.css;
		this.customStyles = scanCustomThemesDir(this.themesDir);
		if (!this.#hasStyle(this.activeStyle)) {
			this.activeStyle = 'glass';
		}
		this.#applyLiveTokens(this.#computeEffectivePalette());
		this.#applyActiveStylesheet();
		this.#applyKdlOverrides();
		if (notifyIfActiveChanged && this.activeStyleMeta.css !== prevCss) {
			toast.info('Theme Reloaded', `Updated "${this.activeStyleMeta.label}" live`, 1800);
		}
		return Object.keys(this.customStyles);
	}

	exportStyle(sourceId: string = this.activeStyle, targetName?: string): string {
		const GLib = getGI('GLib', '2.0');
		if (!GLib?.file_set_contents || !GLib?.mkdir_with_parents) {
			throw new Error('GLib filesystem API unavailable');
		}
		if (!this.#hasStyle(sourceId)) {
			throw new Error(`Unknown source style "${sourceId}"`);
		}
		const meta = this.#resolveMeta(sourceId);
		const safeName = (targetName?.trim() || `${sourceId}-custom`).replace(/[^a-zA-Z0-9._-]/g, '-');
		GLib.mkdir_with_parents(this.themesDir, 0o755);
		const outPath = `${this.themesDir}/${safeName}.css`;
		GLib.file_set_contents(outPath, new TextEncoder().encode(meta.css));
		this.customStyles = scanCustomThemesDir(this.themesDir);
		toast.info('Theme Exported', `Edit ${outPath} for live reload`, 3200);
		return outPath;
	}

	setStyle(style: ShellStyleName, notify = true): ShellStyleName {
		// Rescan custom themes dir on demand in case user just created a file
		if (!this.#hasStyle(style)) {
			this.customStyles = scanCustomThemesDir(this.themesDir);
		}
		if (!this.#hasStyle(style)) {
			throw new Error(`Unknown style "${style}". Available: ${this.allStyleIds.join(', ')}`);
		}
		const changed = this.activeStyle !== style;
		this.activeStyle = style;
		this.#applyLiveTokens(this.#computeEffectivePalette());
		this.#applyActiveStylesheet();
		this.#applyKdlOverrides();
		this.#persist();
		if (changed) {
			shellHooks.emit('theme-changed', {
				style: this.activeStyle,
				primary: this.config.palette.primary,
				secondary: this.config.palette.secondary,
				isLight: this.isLight
			});
		}
		if (notify && changed) {
			const meta = this.activeStyleMeta;
			toast.info(`Style: ${meta.label}`, meta.description, 2200);
		}
		return this.activeStyle;
	}

	cycleStyle(notify = true): ShellStyleName {
		const ids = this.allStyleIds;
		const idx = ids.indexOf(this.activeStyle);
		const next = ids[(idx + 1) % ids.length];
		return this.setStyle(next, notify);
	}

	start(): void {
		this.customStyles = scanCustomThemesDir(this.themesDir);
		const kdlStyle = shellConfig.current.style;
		if (kdlStyle && this.#hasStyle(kdlStyle) && kdlStyle !== this.activeStyle) {
			this.activeStyle = kdlStyle;
		}
		this.#applyLiveTokens(this.#computeEffectivePalette());
		this.#applyActiveStylesheet();
		this.#applyKdlOverrides();
		this.#watchThemesDir();

		if (!this.#unsubWallpaper) {
			this.#unsubWallpaper = wallpaper.onChanged((path) => {
				if (this.autoWallpaperTheme) {
					this.extractFromWallpaper(path, false);
				}
			});
		}
		if (!this.#unsubConfig) {
			this.#unsubConfig = shellConfig.onChange((cfg) => {
				if (this.autoWallpaperTheme !== cfg.wallpaper.autoTheme) {
					this.autoWallpaperTheme = cfg.wallpaper.autoTheme;
				}
				if (cfg.style && cfg.style !== this.activeStyle && this.#hasStyle(cfg.style)) {
					this.setStyle(cfg.style, false);
				} else {
					this.#applyLiveTokens(this.#computeEffectivePalette());
					this.#applyKdlOverrides();
				}
			});
		}
	}

	stop(): void {
		if (this.#reloadTimer !== null) {
			clearTimeout(this.#reloadTimer);
			this.#reloadTimer = null;
		}
		this.#dirMonitorCleanup?.();
		this.#dirMonitorCleanup = null;
		this.#unsubWallpaper?.();
		this.#unsubWallpaper = null;
		this.#unsubConfig?.();
		this.#unsubConfig = null;
	}

	toggleAutoWallpaperTheme(): boolean {
		this.autoWallpaperTheme = !this.autoWallpaperTheme;
		this.#persist();
		if (this.autoWallpaperTheme && wallpaper.currentPath) {
			this.extractFromWallpaper(wallpaper.currentPath, true);
		}
		return this.autoWallpaperTheme;
	}

	extractFromWallpaper(path = wallpaper.currentPath, notify = true): ExtractedPalettePatch | null {
		if (!path) return null;
		const patch = extractPaletteFromImage(path);
		if (!patch) {
			if (notify) toast.warn('Theme Extract', 'Could not extract vibrant accent from wallpaper');
			return null;
		}
		this.extractedPatch = patch;
		this.#applyLiveTokens(this.#computeEffectivePalette());
		this.#persist();
		if (notify) {
			toast.info('Dynamic Theme Applied', `Accent ${patch.primary} / ${patch.secondary}`);
		}
		return patch;
	}

	resetPalette(notify = true): void {
		this.extractedPatch = null;
		this.#applyLiveTokens(this.#computeEffectivePalette());
		this.#persist();
		if (notify) {
			toast.info('Theme Reset', `Restored default ${this.activeStyleMeta.label} palette`);
		}
	}
}

export const themeService = new ThemeService();
