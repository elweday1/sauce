/**
 * Shell Theme Config & Native GTK4 / Libadwaita CSS Custom Property Token Builder.
 *
 * Instead of regenerating thousands of lines of CSS strings on every wallpaper/theme change,
 * all static styles live in self-contained global stylesheets (`src/styles/global.css`,
 * `src/styles/monolith.css`) consuming standard Libadwaita / GTK 4.16+ CSS custom properties
 * (`:root { --shell-*; --accent-*; }`) + `@define-color` variables.
 */

import { getGI } from 'svelte-gjs';
import { getCacheDir, getConfigDir } from 'svelte-gjs/storage';
import { hexToRgb } from 'svelte-gjs/theme';

export interface ShellPalette {
	name: string;
	primary: string;
	primaryText: string;
	primaryContainer: string;
	secondary: string;
	surface: string;
	surfaceText: string;
	surfaceVariant: string;
	surfaceVariantText: string;
	surfaceTint: string;
	background: string;
	backgroundText: string;
	outline: string;
	surfaceContainer: string;
	surfaceContainerHigh: string;
	surfaceContainerHighest: string;
	error: string;
	warning: string;
	info: string;
}

export interface ShellConfig {
	fontFamily: string;
	monoFontFamily: string;
	fontWeight: number;
	fontScale: number;
	spacing: number;
	innerPadding: number;
	cornerRadius: number;
	transparency: number;
	widgetTransparency: number;
	popupTransparency: number;
	blurEnabled: boolean;
	blurBorderOpacity: number;
	memDisplayMode: 'percent' | 'bytes';
	showSeconds: boolean;
	use24HourClock: boolean;
	palette: ShellPalette;
}

export type DmsPalette = ShellPalette;
export type DmsBarConfig = ShellConfig;

const FALLBACK_PALETTE: ShellPalette = {
	name: 'GNOME Adwaita',
	primary: '#6f8396',
	primaryText: '#ffffff',
	primaryContainer: '#2e2e32',
	secondary: '#bbd1e5',
	surface: '#222226',
	surfaceText: '#ffffff',
	surfaceVariant: '#2e2e32',
	surfaceVariantText: '#bababa',
	surfaceTint: '#6f8396',
	background: '#1c1c20',
	backgroundText: '#ffffff',
	outline: '#6f8396',
	surfaceContainer: '#28282c',
	surfaceContainerHigh: '#2e2e32',
	surfaceContainerHighest: '#39393d',
	error: '#c01c28',
	warning: '#f5c211',
	info: '#6f8396'
};

export function getHomeDir(): string {
	const GLib = getGI('GLib', '2.0');
	return GLib?.get_home_dir?.() || GLib?.getenv?.('HOME') || '/tmp';
}

export function shouldAutoOpen(id: string): boolean {
	const GLib = getGI('GLib', '2.0');
	const val = GLib?.getenv?.('SHELL_AUTO_OPEN') || GLib?.getenv?.('SVELTE_GJS_OPEN_POPOVER');
	return val === id;
}

export function readJsonFile<T>(filePath: string): T | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_get_contents) return null;
	try {
		const [ok, bytes] = GLib.file_get_contents(filePath);
		if (!ok || !bytes) return null;
		const text = new TextDecoder().decode(bytes);
		return JSON.parse(text) as T;
	} catch {
		return null;
	}
}

export function writeJsonFile(filePath: string, data: unknown): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_set_contents) return false;
	try {
		const dir = filePath.slice(0, filePath.lastIndexOf('/'));
		if (dir && GLib.mkdir_with_parents) {
			GLib.mkdir_with_parents(dir, 0o755);
		}
		GLib.file_set_contents(filePath, JSON.stringify(data, null, 2));
		return true;
	} catch {
		return false;
	}
}

export function hexToRgba(hex: string, alpha: number): string {
	const { r, g, b } = hexToRgb(hex);
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function loadShellConfig(): ShellConfig {
	const home = getHomeDir();
	const settings =
		readJsonFile<Record<string, any>>(`${getConfigDir('shell')}/settings.json`) ??
		readJsonFile<Record<string, any>>(`${home}/.config/dms/settings.json`) ??
		{};
	const paletteDoc =
		readJsonFile<Record<string, any>>(`${getCacheDir('shell')}/palette.json`) ??
		readJsonFile<Record<string, any>>(`${home}/.cache/dms/dms-colors.json`);

	const bar = Array.isArray(settings.barConfigs) && settings.barConfigs[0] ? settings.barConfigs[0] : {};
	const rightWidgets = Array.isArray(bar.rightWidgets) ? bar.rightWidgets : [];
	const memCfg = rightWidgets.find(
		(w: unknown): w is { id: string; displayMode?: string } =>
			typeof w === 'object' && w !== null && (w as { id?: string }).id === 'memUsage'
	);

	const darkColors = paletteDoc?.colors?.dark ?? {};
	const palette: ShellPalette = { ...FALLBACK_PALETTE, ...darkColors };

	return {
		fontFamily: settings.fontFamily || 'Adwaita Mono',
		monoFontFamily: settings.monoFontFamily || 'Adwaita Mono',
		fontWeight: settings.fontWeight ?? 400,
		fontScale: settings.fontScale ?? 1,
		spacing: bar.spacing ?? 4,
		innerPadding: bar.innerPadding ?? 4,
		cornerRadius: settings.cornerRadius ?? 11,
		transparency: bar.transparency ?? 0.65,
		widgetTransparency: bar.widgetTransparency ?? 0.72,
		popupTransparency: settings.popupTransparency ?? 0.64,
		blurEnabled: settings.blurEnabled ?? true,
		blurBorderOpacity: settings.blurBorderOpacity ?? 0.36,
		memDisplayMode: memCfg?.displayMode === 'bytes' ? 'bytes' : 'percent',
		showSeconds: Boolean(settings.showSeconds),
		use24HourClock: settings.use24HourClock ?? true,
		palette
	};
}

export const loadDmsBarConfig = loadShellConfig;

/**
 * Generates ONLY the ~70-line GTK4 / Libadwaita CSS Custom Property + `@define-color` token sheet.
 * Hot-swapping this tiny provider dynamically re-themes EVERY `.css` stylesheet and EVERY
 * Svelte scoped `<style>` block instantaneously with zero full-stylesheet rebuild!
 */
export function buildShellTokensCss(cfg: ShellConfig): string {
	const p = cfg.palette;
	const barAlpha = cfg.blurEnabled ? 0.44 : cfg.transparency;
	const popAlpha = cfg.blurEnabled
		? Math.max(0.46, Math.min(0.56, cfg.popupTransparency - 0.1))
		: 0.94;
	const fontPx = Math.round(12 * cfg.fontScale);
	const rimOpacity = Math.max(0.14, cfg.blurBorderOpacity * 0.46).toFixed(2);

	return `
/* === Libadwaita Semantic Named Colors (@define-color compatibility) === */
@define-color accent_color ${p.secondary};
@define-color accent_bg_color ${p.primary};
@define-color accent_fg_color ${p.primaryText};
@define-color window_bg_color ${p.surface};
@define-color window_fg_color ${p.surfaceText};
@define-color view_bg_color ${p.background};
@define-color view_fg_color ${p.backgroundText};
@define-color popover_bg_color ${hexToRgba(p.surface, popAlpha)};
@define-color popover_fg_color ${p.surfaceText};
@define-color card_bg_color rgba(255, 255, 255, 0.058);
@define-color card_fg_color ${p.surfaceText};
@define-color error_color ${p.error};
@define-color warning_color ${p.warning};
@define-color success_color #33d17a;

/* === GTK 4.16+ / Libadwaita 1.6+ Native CSS Custom Properties === */
:root {
	/* Libadwaita standard palette variables */
	--accent-color: ${p.secondary};
	--accent-bg-color: ${p.primary};
	--accent-fg-color: ${p.primaryText};
	--window-bg-color: ${p.surface};
	--window-fg-color: ${p.surfaceText};
	--view-bg-color: ${p.background};
	--view-fg-color: ${p.backgroundText};
	--popover-bg-color: ${hexToRgba(p.surface, popAlpha)};
	--popover-fg-color: ${p.surfaceText};
	--card-bg-color: rgba(255, 255, 255, 0.058);
	--card-fg-color: ${p.surfaceText};
	--error-bg-color: ${p.error};
	--warning-bg-color: ${p.warning};
	--success-bg-color: #33d17a;

	/* Shell semantic design tokens */
	--shell-primary: ${p.primary};
	--shell-on-primary: ${p.primaryText};
	--shell-primary-container: ${p.primaryContainer};
	--shell-secondary: ${p.secondary};
	--shell-bg: ${p.background};
	--shell-surface: ${p.surface};
	--shell-surface-container: ${p.surfaceContainer};
	--shell-surface-high: ${p.surfaceContainerHigh};
	--shell-surface-variant: ${p.surfaceVariant};
	--shell-fg: ${p.surfaceText};
	--shell-fg-muted: ${p.surfaceVariantText};
	--shell-outline: ${p.outline};
	--shell-error: ${p.error};
	--shell-warning: ${p.warning};
	--shell-info: ${p.info};

	/* Liquid frosted-glass elevation tokens */
	--shell-glass-bar: ${hexToRgba(p.surface, barAlpha)};
	--shell-glass-popover: ${hexToRgba(p.surface, popAlpha)};
	--shell-glass-modal: ${hexToRgba(p.surface, 0.58)};
	--shell-pill-bg: rgba(255, 255, 255, 0.068);
	--shell-pill-hover-bg: rgba(255, 255, 255, 0.135);
	--shell-pill-hover-border: rgba(255, 255, 255, 0.16);
	--shell-pill-active-bg: ${hexToRgba(p.primary, 0.42)};
	--shell-card-bg: rgba(255, 255, 255, 0.058);
	--shell-card-hover: rgba(255, 255, 255, 0.11);
	--shell-well-bg: rgba(0, 0, 0, 0.28);
	--shell-border: rgba(255, 255, 255, 0.085);
	--shell-border-strong: rgba(255, 255, 255, ${rimOpacity});
	--shell-glass-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.065) 0%, rgba(255, 255, 255, 0.01) 42%, rgba(255, 255, 255, 0.0) 100%);
	--shell-modal-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.085) 0%, rgba(255, 255, 255, 0.015) 48%, rgba(0, 0, 0, 0.04) 100%);

	/* Polarity-adaptive overlay tints & semantic icons (overridden by light skins like paper.css) */
	--shell-tint-1: rgba(255, 255, 255, 0.05);
	--shell-tint-2: rgba(255, 255, 255, 0.085);
	--shell-tint-3: rgba(255, 255, 255, 0.14);
	--shell-tint-4: rgba(255, 255, 255, 0.24);
	--shell-tint-5: rgba(255, 255, 255, 0.44);
	--shell-icon-warn: #ffd166;
	--shell-icon-danger: #ff8e96;
	--shell-icon-good: #8be0a4;

	/* Geometry & elevation tokens (overridden cleanly by any lean theme skin) */
	--shell-radius-bar: 13px;
	--shell-radius-popover: 16px;
	--shell-radius-modal: 20px;
	--shell-radius-card: 14px;
	--shell-radius-control: 12px;
	--shell-radius-pill: 9px;
	--shell-radius-xs: 6px;
	--shell-radius-chip: 999px;
	--shell-radius-icon: 999px;
	--shell-radius-track: 999px;
	--shell-shadow-bar: 0 4px 18px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.11);
	--shell-shadow-popover: 0 6px 16px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.13);
	--shell-shadow-modal: 0 28px 72px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.16);

	/* Typography & layout metrics */
	--shell-font: "${cfg.fontFamily}", "Adwaita Sans", sans-serif;
	--shell-mono-font: "${cfg.monoFontFamily}", monospace;
	--shell-font-weight: ${cfg.fontWeight};
	--shell-font-size: ${fontPx}px;
	--shell-bar-pad-y: ${cfg.innerPadding}px;
}
`;
}

export const buildShellCss = buildShellTokensCss;
export const buildDmsBarCss = buildShellTokensCss;
