import {
	CSS_PRIORITY_USER,
	desktopStyle,
	getGI,
	getStateDir,
	GioSetting,
	JsonStore,
	loadCss
} from '#gtk';
import type { A11ySettingsState } from './types.ts';

export const DEFAULT_A11Y_STATE: A11ySettingsState = {
	highContrast: false,
	reduceTransparency: false,
	reduceMotion: false,
	diffNoColor: false,
	largeTargets: false,
	screenReader: false,
	textScale: 1.0,
	animationSpeed: 1.0
};

// Strictly lazy singletons: ZERO synchronous disk I/O or GSettings lookups when `#ui` is imported!
let _a11yStore: JsonStore<A11ySettingsState> | null = null;
let _gioHighContrast: GioSetting<boolean> | null = null;
let _gioReducedTransparency: GioSetting<boolean> | null = null;
let _gioScreenReader: GioSetting<boolean> | null = null;
let _gioTextScale: GioSetting<number> | null = null;

let disposeDynamicCss: (() => void) | null = null;
let configuredBaseFontSizePx = 12;

export function getA11yStore(): JsonStore<A11ySettingsState> {
	if (!_a11yStore) {
		_a11yStore = new JsonStore<A11ySettingsState>({
			path: `${getStateDir('shell')}/a11y_state.json`,
			defaults: DEFAULT_A11Y_STATE,
			debounceMs: 80
		});
	}
	return _a11yStore;
}

export function getGioHighContrast(): GioSetting<boolean> {
	if (!_gioHighContrast) {
		_gioHighContrast = new GioSetting<boolean>(
			'org.gnome.desktop.a11y.interface',
			'high-contrast',
			'boolean',
			false
		);
	}
	return _gioHighContrast;
}

export function getGioReducedTransparency(): GioSetting<boolean> {
	if (!_gioReducedTransparency) {
		_gioReducedTransparency = new GioSetting<boolean>(
			'org.gnome.desktop.a11y.interface',
			'reduced-transparency',
			'boolean',
			false
		);
	}
	return _gioReducedTransparency;
}

export function getGioScreenReader(): GioSetting<boolean> {
	if (!_gioScreenReader) {
		_gioScreenReader = new GioSetting<boolean>(
			'org.gnome.desktop.a11y.applications',
			'screen-reader-enabled',
			'boolean',
			false
		);
	}
	return _gioScreenReader;
}

export function getGioTextScale(): GioSetting<number> {
	if (!_gioTextScale) {
		_gioTextScale = new GioSetting<number>(
			'org.gnome.desktop.interface',
			'text-scaling-factor',
			'double',
			1.0
		);
	}
	return _gioTextScale;
}

function syncCssClass(widget: any, cls: string, active: boolean): void {
	if (!widget) return;
	try {
		if (active) widget.add_css_class?.(cls);
		else widget.remove_css_class?.(cls);
	} catch {
		// ignore destroyed widget
	}
}

export function hasCustomA11yVisualOverrides(state: A11ySettingsState): boolean {
	return (
		state.highContrast ||
		state.reduceTransparency ||
		state.reduceMotion ||
		state.diffNoColor ||
		Boolean(state.largeTargets) ||
		Math.abs(state.textScale - 1.0) > 0.01 ||
		Math.abs(state.animationSpeed - 1.0) > 0.01
	);
}

/**
 * Updates the configured base font size (from `config.kdl` `theme.fontSize`) so scaling
 * `textScale` multiplies the user's configured font size instead of clobbering it to 12px.
 */
export function setA11yBaseFontSize(fontSizePx?: number | null): void {
	const next =
		typeof fontSizePx === 'number' &&
		Number.isFinite(fontSizePx) &&
		fontSizePx >= 8 &&
		fontSizePx <= 32
			? fontSizePx
			: 12;
	if (configuredBaseFontSizePx === next) return;
	configuredBaseFontSizePx = next;
	if (_a11yStore && Math.abs(_a11yStore.current.textScale - 1.0) > 0.01) {
		applyA11yGlobally(_a11yStore.current);
	}
}

/**
 * Applies current accessibility root classes (`.high-contrast`, `.reduce-transparency`,
 * `.reduce-motion`, `.diff-no-color`, `.tablet-mode`) to a specific GTK4 window (useful when
 * mounting newly created windows such as LockScreen, Greeter, Settings, or popouts).
 */
export function applyA11yToWindow(
	win: any,
	state: A11ySettingsState = getA11yStore().current
): void {
	syncCssClass(win, 'high-contrast', state.highContrast);
	syncCssClass(win, 'reduce-transparency', state.reduceTransparency);
	syncCssClass(win, 'reduce-motion', state.reduceMotion || state.animationSpeed <= 0);
	syncCssClass(win, 'diff-no-color', state.diffNoColor);
	syncCssClass(win, 'tablet-mode', Boolean(state.largeTargets));
}

/**
 * Applies accessibility classes, GTK animation settings, and dynamic CSS token overrides
 * globally across all open GTK4 windows.
 */
export function applyA11yGlobally(
	state: A11ySettingsState,
	extraWindows?: readonly any[]
): void {
	const Gtk = getGI('Gtk', '4.0');

	// 1. Toggle classes across ALL active toplevel GTK4 windows + any caller-supplied windows
	try {
		const toplevels = Gtk?.Window?.list_toplevels?.();
		if (toplevels && typeof toplevels.get_n_items === 'function') {
			const n = toplevels.get_n_items();
			for (let i = 0; i < n; i++) {
				applyA11yToWindow(toplevels.get_item(i), state);
			}
		}
	} catch {
		// ignore in headless tests
	}
	if (extraWindows) {
		for (const w of extraWindows) applyA11yToWindow(w, state);
	}

	// 2. Sync live desktopStyle & GtkSettings
	const effectiveReducedMotion = state.reduceMotion || state.animationSpeed <= 0;
	desktopStyle.prefersReducedTransparency = state.reduceTransparency;
	desktopStyle.animationDurationFactor = effectiveReducedMotion ? 0 : state.animationSpeed;

	try {
		const gtkSettings = Gtk?.Settings?.get_default?.();
		if (gtkSettings && 'gtk_enable_animations' in gtkSettings) {
			gtkSettings.gtk_enable_animations = !effectiveReducedMotion;
		}
	} catch {
		// ignore
	}

	// 3. Apply live font-size & animation-scale CSS token overrides
	const vars: string[] = [];
	if (Math.abs(state.textScale - 1.0) > 0.01) {
		const scaledPx = (
			configuredBaseFontSizePx * Math.max(1.0, Math.min(2.0, state.textScale))
		).toFixed(1);
		vars.push(`\t--shell-font-size: ${scaledPx}px;`);
	}
	const effectiveScale = effectiveReducedMotion ? 0 : state.animationSpeed;
	if (effectiveReducedMotion || Math.abs(effectiveScale - 1.0) > 0.01) {
		vars.push(`\t--shell-anim-scale: ${effectiveScale.toFixed(2)};`);
		vars.push(`\t--shell-animation-scale: ${effectiveScale.toFixed(2)};`);
	}

	const prev = disposeDynamicCss;
	if (vars.length > 0) {
		disposeDynamicCss = loadCss(`:root {\n${vars.join('\n')}\n}\n`, CSS_PRIORITY_USER - 20);
	} else {
		disposeDynamicCss = null;
	}
	prev?.();
}

/**
 * Loads persisted accessibility settings once on startup and applies them across all
 * active GTK4 windows without blocking module import time.
 */
export function applyPersistedA11yOnStartup(
	options: { baseFontSizePx?: number | null; extraWindows?: readonly any[] } = {}
): A11ySettingsState {
	if (options.baseFontSizePx !== undefined) {
		setA11yBaseFontSize(options.baseFontSizePx);
	}
	const state = getA11yStore().current;
	if (hasCustomA11yVisualOverrides(state)) {
		applyA11yGlobally(state, options.extraWindows);
	} else if (options.extraWindows) {
		for (const w of options.extraWindows) applyA11yToWindow(w, state);
	}
	return state;
}
