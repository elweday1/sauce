/**
 * Wayland Layer Shell (`Gtk4LayerShell-1.0`) integration for building panels,
 * status bars, launchers, lock screens, and OSD overlays natively on GTK4.
 *
 * Works both declaratively via `<window layer="top" anchor="top left right" exclusivity="exclusive">`
 * and via the `{@attach layerShell({ ... })}` Svelte 5 attachment.
 */

import { getGI } from '../runtime/gi.js';
import { logGtkWarn } from '../runtime/log.js';
import type { GtkWidgetLike } from '../renderer/types.js';

export type LayerName = 'background' | 'bottom' | 'top' | 'overlay';
export type EdgeName = 'top' | 'bottom' | 'left' | 'right';
export type ExclusivityMode = 'normal' | 'exclusive' | 'ignore' | number;
export type KeyboardMode = 'none' | 'exclusive' | 'on-demand';

export interface LayerShellConfig {
	layer?: LayerName | number;
	anchor?: EdgeName | EdgeName[] | string;
	exclusivity?: ExclusivityMode;
	/** Explicit exclusive edge (`Gtk4LayerShell.set_exclusive_edge`). */
	exclusiveEdge?: EdgeName | number | null;
	/** Whether the compositor close request should be respected (`Gtk4LayerShell.set_respect_close`). */
	respectClose?: boolean;
	keymode?: KeyboardMode | number;
	namespace?: string;
	monitor?: any;
	marginTop?: number;
	marginBottom?: number;
	marginLeft?: number;
	marginRight?: number;
}

const LAYER_SHELL_PROPS = new Set([
	'layer',
	'anchor',
	'exclusivity',
	'exclusive_edge',
	'respect_close',
	'keymode',
	'keyboard_mode',
	'namespace',
	'gdkmonitor',
	'monitor',
	'layer_margin_top',
	'layer_margin_bottom',
	'layer_margin_left',
	'layer_margin_right'
]);

const initializedWindows = new WeakSet<object>();
let warnedMissingPreload = false;

export interface PreloadOptions {
	blur?: boolean;
	blurRadius?: number;
	popoverBlurRadius?: number;
	fontDirs?: string[];
}

function isTempFontConfigPath(GLib: any, candidate: string): boolean {
	const runtimeDir = GLib?.get_user_runtime_dir?.() || '';
	if (runtimeDir) {
		const prefix = `${runtimeDir}/shell/`;
		if (
			candidate === `${prefix}fonts.conf` ||
			(candidate.startsWith(`${prefix}fonts-`) && candidate.endsWith('.conf')) ||
			(candidate.startsWith(`${prefix}greeter-fonts-`) && candidate.endsWith('.conf'))
		) {
			return true;
		}
		if (candidate === `${runtimeDir}/shell-fonts.conf`) return true;
	}
	return candidate === '/tmp/svelte-gjs-fonts.conf';
}

export function sanitizePreloadEnv(): void {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.getenv) return;

	const curPreload = GLib.getenv('LD_PRELOAD');
	if (curPreload) {
		const filtered = curPreload
			.split(/[:\s]+/)
			.filter((entry: string) => {
				if (!entry) return false;
				return !entry.includes('libwayland_blur') && !entry.includes('libgtk4-layer-shell');
			});
		if (filtered.length === 0) {
			GLib.unsetenv?.('LD_PRELOAD');
		} else {
			GLib.setenv?.('LD_PRELOAD', filtered.join(':'), true);
		}
	}

	const curFc = GLib.getenv('FONTCONFIG_FILE');
	if (curFc && isTempFontConfigPath(GLib, curFc)) {
		// Warm Pango/Fontconfig in-process before unsetting FONTCONFIG_FILE so this GJS
		// process retains its custom font directories while child apps stay clean.
		try {
			const PangoCairo = getGI('PangoCairo', '1.0');
			PangoCairo?.FontMap?.get_default?.()?.list_families?.();
		} catch {
			// ignore when PangoCairo is unavailable (e.g. headless / tests)
		}
		GLib.unsetenv?.('FONTCONFIG_FILE');
	}
}

/** Checks whether `libgtk4-layer-shell.so` (and optional blur lib) are already preloaded. */
export function ensureLayerShellPreload(options: PreloadOptions = {}): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!GLib) return false;
	if (GLib.getenv('SVELTE_GJS_LAYER_SHELL_PRELOADED') === '1') return true;
	const isWayland = Boolean(GLib.getenv('WAYLAND_DISPLAY'));
	if (!isWayland) return false;
	const cur = GLib.getenv('LD_PRELOAD') ?? '';
	const hasLs = cur.includes('libgtk4-layer-shell');
	const hasBlur = !options.blur || cur.includes('libwayland_blur');
	if (hasLs && hasBlur) return true;
	if (!warnedMissingPreload) {
		warnedMissingPreload = true;
		logGtkWarn(
			'svelte-gjs',
			'LayerShell preload libraries are not active in LD_PRELOAD; launch via `sauce`.'
		);
	}
	return false;
}

export function isLayerShellProp(snakeKey: string): boolean {
	return LAYER_SHELL_PROPS.has(snakeKey);
}

/**
 * Returns the `Gtk4LayerShell` GI namespace if installed and supported by the active Wayland compositor.
 */
export function getLayerShell(): any | null {
	const ls = getGI('Gtk4LayerShell', '1.0');
	if (!ls) return null;
	if (typeof ls.is_supported === 'function') {
		try {
			if (!ls.is_supported()) {
				const GLib = getGI('GLib', '2.0');
				if (GLib?.getenv?.('WAYLAND_DISPLAY') && !warnedMissingPreload) {
					warnedMissingPreload = true;
					logGtkWarn(
						'svelte-gjs',
						'Gtk4LayerShell.is_supported() returned false on Wayland. ' +
							'libgtk4-layer-shell.so must be preloaded before libwayland-client. ' +
							'Pass `{ layerShell: true }` to `runApp()` or launch with `LD_PRELOAD=/usr/lib64/libgtk4-layer-shell.so gjs -m ...`.'
					);
				}
				return null;
			}
		} catch {
			return null;
		}
	}
	return ls;
}

/**
 * Ensures `Gtk4LayerShell.init_for_window(win)` is called at most once per window.
 */
export function ensureLayerShellWindow(win: GtkWidgetLike): any | null {
	const ls = getLayerShell();
	if (!ls) return null;
	if (!initializedWindows.has(win)) {
		if (!ls.is_layer_window?.(win)) {
			ls.init_for_window(win);
		}
		initializedWindows.add(win);
	}
	return ls;
}

function parseEdges(value: EdgeName | EdgeName[] | string | null | undefined): Set<EdgeName> {
	const edges = new Set<EdgeName>();
	if (!value) return edges;
	const tokens = Array.isArray(value) ? value : String(value).split(/[\s,|]+/);
	for (const raw of tokens) {
		const t = raw.trim().toLowerCase();
		if (t === 'top' || t === 'bottom' || t === 'left' || t === 'right') {
			edges.add(t);
		}
	}
	return edges;
}

/**
 * Applies a single LayerShell property to a GTK4 window.
 * Returns `true` if handled (either via Gtk4LayerShell or as a graceful no-op if unsupported).
 */
export function applyLayerShellProp(win: GtkWidgetLike, snakeKey: string, value: any): boolean {
	if (!LAYER_SHELL_PROPS.has(snakeKey)) return false;

	const ls = ensureLayerShellWindow(win);
	if (!ls) {
		// Record metadata cleanly when running in X11/headless test environments
		win._layerShell ??= {};
		win._layerShell[snakeKey] = value;
		return true;
	}

	switch (snakeKey) {
		case 'layer': {
			let layerVal = value;
			if (typeof value === 'string') {
				const k = value.trim().toUpperCase();
				if (ls.Layer && k in ls.Layer) layerVal = ls.Layer[k];
			}
			if (typeof layerVal === 'number') {
				ls.set_layer(win, layerVal);
				if (typeof win.get_mapped === 'function' && win.get_mapped()) {
					win.queue_draw?.();
				}
			}
			return true;
		}

		case 'anchor': {
			const edges = parseEdges(value);
			const edgeMap: Array<[EdgeName, number]> = [
				['top', ls.Edge.TOP],
				['bottom', ls.Edge.BOTTOM],
				['left', ls.Edge.LEFT],
				['right', ls.Edge.RIGHT]
			];
			for (const [name, edgeEnum] of edgeMap) {
				ls.set_anchor(win, edgeEnum, edges.has(name));
			}
			return true;
		}

		case 'exclusivity': {
			if (value === 'exclusive' || value === true) {
				ls.auto_exclusive_zone_enable(win);
			} else if (value === 'ignore') {
				ls.set_exclusive_zone(win, -1);
			} else if (value === 'normal' || value === false) {
				ls.set_exclusive_zone(win, 0);
			} else if (typeof value === 'number') {
				ls.set_exclusive_zone(win, value);
			}
			return true;
		}

		case 'exclusive_edge': {
			if (typeof ls.set_exclusive_edge === 'function') {
				let edgeVal: number | undefined;
				if (typeof value === 'string') {
					const k = value.trim().toUpperCase();
					if (ls.Edge && k in ls.Edge) edgeVal = ls.Edge[k];
				} else if (typeof value === 'number') {
					edgeVal = value;
				} else if (value === null && ls.Edge && 'ENTRY_NUMBER' in ls.Edge) {
					edgeVal = ls.Edge.ENTRY_NUMBER;
				}
				if (typeof edgeVal === 'number') {
					ls.set_exclusive_edge(win, edgeVal);
				}
			}
			return true;
		}

		case 'respect_close': {
			ls.set_respect_close?.(win, Boolean(value));
			return true;
		}

		case 'keymode':
		case 'keyboard_mode': {
			let km = value;
			if (typeof value === 'string') {
				const k = value.trim().toUpperCase().replace(/-/g, '_');
				if (ls.KeyboardMode && k in ls.KeyboardMode) km = ls.KeyboardMode[k];
			}
			if (typeof km === 'number') {
				ls.set_keyboard_mode(win, km);
			}
			return true;
		}

		case 'namespace': {
			if (value != null) {
				ls.set_namespace(win, String(value));
			}
			return true;
		}

		case 'gdkmonitor':
		case 'monitor': {
			// Allow explicitly unsetting monitor (`monitor={null}` / `undefined`) so compositor chooses output
			ls.set_monitor(win, value ?? null);
			return true;
		}

		case 'layer_margin_top':
			ls.set_margin(win, ls.Edge.TOP, Number(value) || 0);
			win.queue_resize?.();
			return true;
		case 'layer_margin_bottom':
			ls.set_margin(win, ls.Edge.BOTTOM, Number(value) || 0);
			win.queue_resize?.();
			return true;
		case 'layer_margin_left':
			ls.set_margin(win, ls.Edge.LEFT, Number(value) || 0);
			win.queue_resize?.();
			return true;
		case 'layer_margin_right':
			ls.set_margin(win, ls.Edge.RIGHT, Number(value) || 0);
			win.queue_resize?.();
			return true;
	}

	return false;
}

/**
 * Svelte 5 `{@attach layerShell({...})}` attachment for configuring Gtk4LayerShell on a `<window>`.
 */
export function layerShell(config: LayerShellConfig): (node: any) => void {
	return (node: any) => {
		const win = node?.widget ?? node;
		if (!win) return;
		if (config.namespace !== undefined) applyLayerShellProp(win, 'namespace', config.namespace);
		if (config.layer !== undefined) applyLayerShellProp(win, 'layer', config.layer);
		if (config.anchor !== undefined) applyLayerShellProp(win, 'anchor', config.anchor);
		if (config.exclusivity !== undefined)
			applyLayerShellProp(win, 'exclusivity', config.exclusivity);
		if (config.exclusiveEdge !== undefined)
			applyLayerShellProp(win, 'exclusive_edge', config.exclusiveEdge);
		if (config.respectClose !== undefined)
			applyLayerShellProp(win, 'respect_close', config.respectClose);
		if (config.keymode !== undefined) applyLayerShellProp(win, 'keymode', config.keymode);
		if ('monitor' in config) applyLayerShellProp(win, 'monitor', config.monitor ?? null);
		if (config.marginTop !== undefined)
			applyLayerShellProp(win, 'layer_margin_top', config.marginTop);
		if (config.marginBottom !== undefined)
			applyLayerShellProp(win, 'layer_margin_bottom', config.marginBottom);
		if (config.marginLeft !== undefined)
			applyLayerShellProp(win, 'layer_margin_left', config.marginLeft);
		if (config.marginRight !== undefined)
			applyLayerShellProp(win, 'layer_margin_right', config.marginRight);
	};
}

/**
 * Returns all connected `Gdk.Monitor` objects as a JS array.
 */
export function getMonitors(): any[] {
	const Gdk = getGI('Gdk', '4.0');
	if (!Gdk) return [];
	const display = Gdk.Display.get_default();
	if (!display) return [];
	const model = display.get_monitors();
	const out: any[] = [];
	const n = model.get_n_items();
	for (let i = 0; i < n; i++) {
		const item = model.get_item(i);
		if (item) out.push(item);
	}
	return out;
}
