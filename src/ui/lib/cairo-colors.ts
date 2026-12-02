/**
 * GTK4 Theme-Adaptive Color Sampling for Cairo DrawingAreas (`src/ui/cairo-colors.ts`).
 *
 * Samples live CSS colors directly from GTK4 widgets (`widget.get_color()`,
 * `widget.get_style_context().lookup_color(...)`, and ancestor CSS classes like
 * `.high-contrast`, `.diff-no-color`, `.tablet-mode`) so `#ui` primitives adapt
 * automatically across dark themes, `paper` light theme, `high-contrast` AAA,
 * and custom user themes with ZERO coupling to desktop services.
 */

import { desktopStyle, getGI } from '#gtk';

export type Rgb01 = [number, number, number];
export type Rgba01 = [number, number, number, number];

const DEFAULT_FG: Rgba01 = [1.0, 1.0, 1.0, 1.0];
const DEFAULT_PRIMARY: Rgb01 = [0.357, 0.435, 0.51];
const DEFAULT_PRIMARY_CONTAINER: Rgb01 = [0.18, 0.18, 0.196];
const DEFAULT_SECONDARY: Rgb01 = [0.733, 0.82, 0.898];
const DEFAULT_ERROR: Rgb01 = [0.753, 0.11, 0.157];
const DEFAULT_WARNING: Rgb01 = [0.961, 0.761, 0.067];
const DEFAULT_SUCCESS: Rgb01 = [0.545, 0.878, 0.643];

/** Parses a 6-digit `#rrggbb` hex string into `[r, g, b]` in `[0..1]`. */
export function hexToRgb01(hex: string, fallback: Rgb01 = DEFAULT_PRIMARY): Rgb01 {
	const clean = String(hex ?? '').replace('#', '').trim();
	if (clean.length !== 6) return fallback;
	const r = parseInt(clean.slice(0, 2), 16);
	const g = parseInt(clean.slice(2, 4), 16);
	const b = parseInt(clean.slice(4, 6), 16);
	if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return fallback;
	return [r / 255, g / 255, b / 255];
}

/** Walks `widget` and its ancestors checking whether any node carries `cssClass`. */
export function hasAncestorCssClass(widget: any, cssClass: string): boolean {
	let cur = widget;
	let depth = 0;
	while (cur && depth < 32) {
		try {
			if (typeof cur.has_css_class === 'function' && cur.has_css_class(cssClass)) {
				return true;
			}
		} catch {
			// ignore destroyed/mock widget
		}
		cur = typeof cur.get_parent === 'function' ? cur.get_parent() : null;
		depth++;
	}
	return false;
}

/** Samples the widget's resolved GTK4 CSS foreground color (`widget.get_color()`). */
export function sampleWidgetColor(widget: any, fallback: Rgba01 = DEFAULT_FG): Rgba01 {
	if (!widget) return fallback;
	try {
		if (typeof widget.get_color === 'function') {
			const c = widget.get_color();
			if (
				c &&
				typeof c.red === 'number' &&
				typeof c.green === 'number' &&
				typeof c.blue === 'number' &&
				!Number.isNaN(c.red)
			) {
				return [
					Math.max(0, Math.min(1, c.red)),
					Math.max(0, Math.min(1, c.green)),
					Math.max(0, Math.min(1, c.blue)),
					typeof c.alpha === 'number' && !Number.isNaN(c.alpha)
						? Math.max(0, Math.min(1, c.alpha))
						: 1.0
				];
			}
		}
	} catch {
		// fall back gracefully in headless/mock environments
	}
	return fallback;
}

/**
 * Returns `true` when the widget sits on a light surface (e.g. `paper` light theme),
 * inferred from a dark foreground color returned by `widget.get_color()`.
 */
export function isWidgetLightSurface(widget: any): boolean {
	const [r, g, b] = sampleWidgetColor(widget, DEFAULT_FG);
	const lum = 0.299 * r + 0.587 * g + 0.114 * b;
	return lum < 0.5;
}

/** Returns `true` when high-contrast mode is active globally or on any ancestor window. */
export function isHighContrastWidget(widget: any): boolean {
	if (desktopStyle.highContrast) return true;
	return hasAncestorCssClass(widget, 'high-contrast');
}

/** Returns `true` when `.diff-no-color` accessibility mode is active on any ancestor window. */
export function isDiffNoColorWidget(widget: any): boolean {
	return hasAncestorCssClass(widget, 'diff-no-color');
}

/** Returns `true` when `.tablet-mode` touch ergonomics class is active on any ancestor window. */
export function isTabletModeWidget(widget: any): boolean {
	return hasAncestorCssClass(widget, 'tablet-mode');
}

/**
 * Returns `true` ONLY when `widget` currently displays a keyboard-triggered focus ring
 * (`Gtk.StateFlags.FOCUS_VISIBLE`), matching CSS `:focus-visible` so mouse clicks and
 * popover auto-focus never leave permanent focus borders around Cairo controls.
 */
export function isWidgetFocusVisible(widget: any, fallback = false): boolean {
	if (!widget) return false;
	try {
		const Gtk = getGI('Gtk', '4.0');
		const flag = Gtk?.StateFlags?.FOCUS_VISIBLE;
		if (typeof flag === 'number' && flag > 0 && typeof widget.get_state_flags === 'function') {
			return (widget.get_state_flags() & flag) !== 0;
		}
	} catch {
		// fall back gracefully in headless/mock environments
	}
	return fallback;
}

/**
 * Looks up a GTK4 `@define-color` symbol on `widget`, returning `null` if undefined.
 */
function trySampleNamedColor(widget: any, name: string): Rgb01 | null {
	if (!widget) return null;
	try {
		const ctx = typeof widget.get_style_context === 'function' ? widget.get_style_context() : null;
		if (ctx && typeof ctx.lookup_color === 'function') {
			const res = ctx.lookup_color(name);
			const ok = Array.isArray(res) ? Boolean(res[0]) : false;
			const rgba = Array.isArray(res) ? res[1] : null;
			if (
				ok &&
				rgba &&
				typeof rgba.red === 'number' &&
				typeof rgba.green === 'number' &&
				typeof rgba.blue === 'number'
			) {
				return [
					Math.max(0, Math.min(1, rgba.red)),
					Math.max(0, Math.min(1, rgba.green)),
					Math.max(0, Math.min(1, rgba.blue))
				];
			}
		}
	} catch {
		// ignore lookup failures
	}
	return null;
}

function rgbNear(a: Rgb01, b: Rgb01): boolean {
	return (
		Math.abs(a[0] - b[0]) < 0.006 &&
		Math.abs(a[1] - b[1]) < 0.006 &&
		Math.abs(a[2] - b[2]) < 0.006
	);
}

/**
 * Looks up a GTK4 `@define-color` symbol on `widget` (e.g. `'shell_primary'`, `'accent_bg_color'`,
 * `'error_color'`, `'warning_color'`, `'success_color'`).
 */
export function sampleNamedColor(widget: any, name: string, fallback: Rgb01): Rgb01 {
	return trySampleNamedColor(widget, name) ?? fallback;
}

export interface SampledWidgetPalette {
	fg: Rgba01;
	primary: Rgb01;
	primaryContainer: Rgb01;
	secondary: Rgb01;
	error: Rgb01;
	warning: Rgb01;
	success: Rgb01;
	isLight: boolean;
	highContrast: boolean;
	diffNoColor: boolean;
}

/**
 * Samples live foreground, primary/secondary accents, and semantic statuses for Cairo drawing.
 *
 * Reads live GTK4 CSS styles on every draw (no stale GTK3 `style-updated` cache) and prefers
 * shell-namespaced `@define-color shell_*` tokens so external `~/.config/gtk-4.0/gtk.css`
 * priority-800 overrides (`accent_bg_color`, etc.) never hijack shell widget theming.
 */
export function sampleWidgetPalette(widget: any): SampledWidgetPalette {
	const fg = sampleWidgetColor(widget, DEFAULT_FG);
	const isLight = 0.299 * fg[0] + 0.587 * fg[1] + 0.114 * fg[2] < 0.5;
	const highContrast = isHighContrastWidget(widget);
	const diffNoColor = isDiffNoColorWidget(widget);

	const primaryFallback: Rgb01 = highContrast
		? [1.0, 0.902, 0.0]
		: isLight
			? [0.145, 0.388, 0.922]
			: DEFAULT_PRIMARY;
	const primaryContainerFallback: Rgb01 = highContrast
		? [0.149, 0.133, 0.0]
		: isLight
			? [0.863, 0.906, 0.98]
			: DEFAULT_PRIMARY_CONTAINER;
	const secondaryFallback: Rgb01 = highContrast
		? [0.439, 0.882, 1.0]
		: isLight
			? [0.114, 0.306, 0.847]
			: DEFAULT_SECONDARY;
	const errorFallback: Rgb01 = highContrast
		? [1.0, 0.478, 0.541]
		: isLight
			? [0.725, 0.11, 0.11]
			: DEFAULT_ERROR;
	const warningFallback: Rgb01 = highContrast
		? [1.0, 0.902, 0.0]
		: isLight
			? [0.604, 0.322, 0.0]
			: DEFAULT_WARNING;
	const successFallback: Rgb01 = highContrast
		? [0.4, 1.0, 0.667]
		: isLight
			? [0.082, 0.502, 0.239]
			: DEFAULT_SUCCESS;

	// Strictly enforce WCAG AAA high-contrast constants when `.high-contrast` is active
	// so base theme `@define-color shell_*` tokens never override accessible contrast.
	if (highContrast) {
		return {
			fg,
			primary: primaryFallback,
			primaryContainer: primaryContainerFallback,
			secondary: secondaryFallback,
			error: errorFallback,
			warning: warningFallback,
			success: successFallback,
			isLight,
			highContrast,
			diffNoColor
		};
	}

	let primary =
		trySampleNamedColor(widget, 'shell_primary') ??
		trySampleNamedColor(widget, 'accent_bg_color') ??
		primaryFallback;
	let secondary =
		trySampleNamedColor(widget, 'shell_secondary') ??
		trySampleNamedColor(widget, 'accent_color') ??
		secondaryFallback;
	const primaryContainer =
		trySampleNamedColor(widget, 'shell_primary_container') ?? primaryContainerFallback;

	// Custom CSS themes that define `:root { --shell-primary / --shell-secondary }` without
	// `@define-color shell_primary` still publish their resolved hex palette on the global snapshot.
	const snap = (globalThis as Record<string, any>).__SHELL_THEME_SNAPSHOT__;
	if (snap && typeof snap === 'object' && !highContrast) {
		const styleId = typeof snap.style === 'string' ? snap.style : '';
		const isCustomStyle =
			styleId.length > 0 &&
			styleId !== 'glass' &&
			styleId !== 'glass-light' &&
			styleId !== 'high-contrast';
		if (isCustomStyle && Boolean(snap.isLight) === isLight) {
			if (typeof snap.primary === 'string' && rgbNear(primary, DEFAULT_PRIMARY)) {
				primary = hexToRgb01(snap.primary, primary);
			}
			if (typeof snap.secondary === 'string' && rgbNear(secondary, DEFAULT_SECONDARY)) {
				secondary = hexToRgb01(snap.secondary, secondary);
			}
		}
	}

	return {
		fg,
		primary,
		primaryContainer,
		secondary,
		error:
			trySampleNamedColor(widget, 'shell_error') ??
			trySampleNamedColor(widget, 'error_color') ??
			errorFallback,
		warning:
			trySampleNamedColor(widget, 'shell_warning') ??
			trySampleNamedColor(widget, 'warning_color') ??
			warningFallback,
		success:
			trySampleNamedColor(widget, 'shell_success') ??
			trySampleNamedColor(widget, 'success_color') ??
			successFallback,
		isLight,
		highContrast,
		diffNoColor
	};
}
