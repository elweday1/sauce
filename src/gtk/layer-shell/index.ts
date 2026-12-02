/**
 * Wayland Layer Shell (`Gtk4LayerShell-1.0`) integration for building panels,
 * status bars, launchers, lock screens, and OSD overlays natively on GTK4.
 *
 * Works both declaratively via `<window layer="top" anchor="top left right" exclusivity="exclusive">`
 * and via the `{@attach layerShell({ ... })}` Svelte 5 attachment.
 */

import { getGI } from '../runtime/gi.js';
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

const LAYER_SHELL_LIB_CANDIDATES = [
	'/usr/lib64/libgtk4-layer-shell.so',
	'/usr/lib64/libgtk4-layer-shell.so.0',
	'/usr/lib/libgtk4-layer-shell.so',
	'/usr/lib/libgtk4-layer-shell.so.0',
	'/usr/lib/x86_64-linux-gnu/libgtk4-layer-shell.so',
	'/usr/lib/x86_64-linux-gnu/libgtk4-layer-shell.so.0',
	'/usr/lib/aarch64-linux-gnu/libgtk4-layer-shell.so',
	'/usr/lib/aarch64-linux-gnu/libgtk4-layer-shell.so.0',
	'/usr/local/lib64/libgtk4-layer-shell.so',
	'/usr/local/lib/libgtk4-layer-shell.so'
];

/**
 * Finds the installed `libgtk4-layer-shell.so` shared library path on disk.
 */
export function findLayerShellLibrary(): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;

	const extraDirs = (GLib.getenv('LD_LIBRARY_PATH') ?? '')
		.split(':')
		.filter(Boolean)
		.flatMap((dir: string) => [
			`${dir}/libgtk4-layer-shell.so`,
			`${dir}/libgtk4-layer-shell.so.0`
		]);

	for (const candidate of [...extraDirs, ...LAYER_SHELL_LIB_CANDIDATES]) {
		if (GLib.file_test(candidate, GLib.FileTest.EXISTS)) {
			return candidate;
		}
	}
	return null;
}

export interface PreloadOptions {
	/** Enable native Wayland `ext-background-effect-v1` backdrop blur via `libwayland_blur.so`. */
	blur?: boolean;
	/** Corner radius (px) for the rounded blur region on LayerShell windows (default: 12). */
	blurRadius?: number;
	/** Corner radius (px) for the rounded blur region on GTK popovers (default: 16). */
	popoverBlurRadius?: number;
	/** Extra font directories to expose to Pango/Fontconfig (e.g. Material Symbols Rounded). */
	fontDirs?: string[];
}

/**
 * Finds our compiled `libwayland_blur.so` helper next to the running bundle or dist/native/.
 */
export function findWaylandBlurLibrary(programPath?: string): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;

	const candidates: string[] = [];
	if (programPath) {
		const dir = GLib.path_get_dirname(programPath);
		const parent = GLib.path_get_dirname(dir);
		candidates.push(
			`${dir}/../native/libwayland_blur.so`,
			`${dir}/native/libwayland_blur.so`,
			`${dir}/libwayland_blur.so`,
			`${dir}/node_modules/svelte-gjs/dist/native/libwayland_blur.so`,
			`${parent}/node_modules/svelte-gjs/dist/native/libwayland_blur.so`
		);
	}
	const envPath = GLib.getenv('SVELTE_GJS_BLUR_LIB');
	if (envPath) candidates.unshift(envPath);

	for (const c of candidates) {
		if (GLib.file_test(c, GLib.FileTest.EXISTS)) {
			return c;
		}
	}
	return null;
}

function getTempFontConfigPath(GLib: any): string | null {
	const runtimeDir = GLib?.get_user_runtime_dir?.();
	if (!runtimeDir) return null;
	return `${runtimeDir}/shell/fonts.conf`;
}

function isTempFontConfigPath(GLib: any, candidate: string): boolean {
	if (!candidate) return false;
	const runtimeDir = GLib?.get_user_runtime_dir?.();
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

/**
 * Generates a private user-runtime Fontconfig file at `${XDG_RUNTIME_DIR}/shell/fonts.conf`
 * (with `0700` directory permissions) adding extra font directories (such as Material Symbols Rounded).
 */
export function prepareFontConfig(fontDirs: string[]): string | null {
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	if (!GLib?.file_test || !GLib?.file_set_contents) return null;

	const validDirs = fontDirs.filter((d) => GLib.file_test(d, GLib.FileTest.IS_DIR));
	if (validDirs.length === 0) return null;

	const confPath = getTempFontConfigPath(GLib);
	if (!confPath) return null;

	const confDir = `${GLib.get_user_runtime_dir()}/shell`;
	const dirTags = validDirs
		.map((d) => `  <dir>${d.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</dir>`)
		.join('\n');
	const xml =
		`<?xml version="1.0"?>\n` +
		`<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">\n` +
		`<fontconfig>\n` +
		`  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>\n` +
		`${dirTags}\n` +
		`</fontconfig>\n`;
	try {
		GLib.mkdir_with_parents?.(confDir, 0o700);
		try {
			Gio?.File?.new_for_path?.(confDir)?.set_attribute_uint32?.(
				'unix::mode',
				0o700,
				Gio.FileQueryInfoFlags?.NONE ?? 0,
				null
			);
		} catch {
			// ignore if filesystem does not support unix::mode
		}
		GLib.file_set_contents(confPath, xml);
		return confPath;
	} catch {
		return null;
	}
}

/**
 * Strips `svelte-gjs` internal preload libraries (`libwayland_blur.so`, `libgtk4-layer-shell.so`)
 * from `LD_PRELOAD` and clears our temporary `FONTCONFIG_FILE` in the current process environment
 * once loaded into GJS.
 *
 * CRITICAL: Prevents child CLI processes and launched user applications (`nmcli`, `bluetoothctl`,
 * `wpctl`, `playerctl`, terminals, browsers, etc.) from inheriting `LD_PRELOAD` or temporary
 * Fontconfig overrides.
 */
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

/**
 * Verifies that `libgtk4-layer-shell.so` (and optionally `libwayland_blur.so` + custom Fontconfig dirs)
 * are active before GTK/Pango initialize in GJS.
 *
 * Returns immediately when already preloaded or when `SVELTE_GJS_LAYER_SHELL_PRELOADED=1` is set.
 * Never spawns a holding parent GJS process with `proc.wait(null)`; instead logs a clear warning
 * with the required `LD_PRELOAD` configuration if launched without the launcher wrapper.
 */
export function ensureLayerShellPreload(options: PreloadOptions = {}): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!GLib) return false;

	const isWayland = Boolean(GLib.getenv('WAYLAND_DISPLAY'));
	if (!isWayland && !(options.fontDirs && options.fontDirs.length > 0)) return false;

	// Prepare private runtime fontconfig early in this process if custom fontDirs are requested
	// and FONTCONFIG_FILE is not already configured.
	if (options.fontDirs && options.fontDirs.length > 0 && !GLib.getenv('FONTCONFIG_FILE')) {
		const fontConfPath = prepareFontConfig(options.fontDirs);
		if (fontConfPath) {
			GLib.setenv?.('FONTCONFIG_FILE', fontConfPath, true);
		}
	}

	if (GLib.getenv('SVELTE_GJS_LAYER_SHELL_PRELOADED') === '1') {
		return true;
	}

	const currentPreload = GLib.getenv('LD_PRELOAD') ?? '';
	const hasLayerShell = !isWayland || currentPreload.includes('libgtk4-layer-shell');
	const hasBlur = !isWayland || !options.blur || currentPreload.includes('libwayland_blur');

	if (hasLayerShell && hasBlur) {
		return true;
	}

	const systemMod = (globalThis as Record<string, any>).imports?.system;
	const programPath: string | undefined = systemMod?.programPath;
	const missingLibs: string[] = [];

	if (!hasBlur) {
		const blurLib = findWaylandBlurLibrary(programPath);
		if (blurLib) missingLibs.push(blurLib);
	}
	if (!hasLayerShell) {
		const lsLib = findLayerShellLibrary();
		if (lsLib) {
			missingLibs.push(lsLib);
		} else if (!warnedMissingPreload) {
			warnedMissingPreload = true;
			console.warn(
				'[svelte-gjs] Could not locate libgtk4-layer-shell.so for Wayland LayerShell preloading.'
			);
			return false;
		}
	}

	if (!warnedMissingPreload && missingLibs.length > 0) {
		warnedMissingPreload = true;
		const preloadHint = `LD_PRELOAD=${missingLibs.join(':')}`;
		console.warn(
			`[svelte-gjs] LayerShell preload libraries are not active in LD_PRELOAD (${missingLibs.join(', ')}). ` +
				`Launch via the wrapper binary (bin/shell) or run with \`${preloadHint} SVELTE_GJS_LAYER_SHELL_PRELOADED=1 gjs -m ...\`. ` +
				`Skipping blocking re-exec to avoid keeping a duplicate GJS parent process in memory.`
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
					console.warn(
						'[svelte-gjs] Gtk4LayerShell.is_supported() returned false on Wayland. ' +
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

	// If this widget is an Astal.Window which natively owns these properties, let it handle them
	if (snakeKey in win && !('gtk4_layer_shell' in win)) {
		try {
			// Check if native Astal property accepts it directly
			if (win.constructor?.name?.includes('Astal')) {
				return false;
			}
		} catch {
			// proceed with Gtk4LayerShell
		}
	}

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
