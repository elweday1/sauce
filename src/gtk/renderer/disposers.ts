/**
 * Generic widget disposal hook registry for Layer-0 `src/gtk/renderer/`.
 *
 * Kept in a standalone leaf module so `gtk-backend.ts`, `properties.ts`, `attachments/`,
 * `virtual-list/`, `motion/`, and Layer-1 `#ui` helpers (like `cairo-colors.ts`) can all
 * register teardown callbacks without circular imports or upward layer dependencies.
 */

import type { GtkElementNode } from './nodes.js';
import type { GtkWidgetLike } from './types.js';

export type WidgetDisposerFn = (widget: GtkWidgetLike, node: GtkElementNode) => void;

const widgetDisposers = new Set<WidgetDisposerFn>();

/**
 * Registers a generic cleanup hook invoked whenever `gtkBackend.disposeWidget()` tears down
 * a widget. Returns an unregister function.
 */
export function registerWidgetDisposer(fn: WidgetDisposerFn): () => void {
	widgetDisposers.add(fn);
	return () => {
		widgetDisposers.delete(fn);
	};
}

/**
 * Invokes all registered widget disposers for `(widget, node)` safely.
 */
export function runWidgetDisposers(widget: GtkWidgetLike, node: GtkElementNode): void {
	for (const disposer of widgetDisposers) {
		try {
			disposer(widget, node);
		} catch {
			// ignore disposer errors during teardown
		}
	}
}

export interface OrigPopoverMethods {
	popup?: () => void;
	popdown?: () => void;
}

const origPopoverMethods = new WeakMap<object, OrigPopoverMethods>();

/**
 * Stores original `popup` / `popdown` methods for an animated GTK4 Popover in a WeakMap
 * (avoiding GObject expando properties that risk toggle-ref cycles).
 */
export function setOrigPopoverMethod(
	widget: object,
	key: keyof OrigPopoverMethods,
	fn: (() => void) | undefined
): void {
	let entry = origPopoverMethods.get(widget);
	if (fn) {
		if (!entry) {
			entry = {};
			origPopoverMethods.set(widget, entry);
		}
		entry[key] = fn;
	} else if (entry) {
		delete entry[key];
		if (!entry.popup && !entry.popdown) {
			origPopoverMethods.delete(widget);
		}
	}
}

export function getOrigPopoverPopdown(widget: unknown): (() => void) | undefined {
	if (!widget || typeof widget !== 'object') return undefined;
	return origPopoverMethods.get(widget)?.popdown;
}
