/**
 * Ergonomic Svelte 5 `{@attach ...}` helpers for GTK4 / GJS widgets.
 *
 * Since `bind:` directives are disabled on custom-renderer elements in Svelte 5,
 * these attachments provide clean, leak-free equivalents for refs, setup hooks,
 * two-way property bindings, EventControllers, and keyboard shortcuts.
 */

import { untrack } from 'svelte';
import { getGI } from '../runtime/gi.js';
import { desktopStyle } from '../reactivity/desktop.js';
import { connectManaged, safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import { toKebabCase, toSnakeCase } from '../renderer/properties.js';
import { registerWidgetDisposer } from '../renderer/disposers.js';
import type { GtkElementNode } from '../renderer/nodes.js';
import type { GtkWidgetLike } from '../renderer/types.js';

export type GtkAttachment = (node: any) => void | (() => void);

/**
 * Captures the underlying GTK4 widget reference (clean replacement for `bind:this`).
 * Automatically calls `setter(null)` on teardown.
 *
 * ```svelte
 * <entry {@attach ref((w) => (entryWidget = w))} />
 * ```
 */
export function ref<T = GtkWidgetLike>(setter: (widget: T | null) => void): GtkAttachment {
	return (node: GtkElementNode) => {
		setter((node?.widget ?? node) as T);
		return () => setter(null);
	};
}

/**
 * Widget `setup` attachment giving direct access to the native GTK widget.
 * If `fn` returns a cleanup function, it is called automatically on unmount.
 */
export function setup<T = GtkWidgetLike>(
	fn: (widget: T, node: GtkElementNode) => void | (() => void)
): GtkAttachment {
	return (node: GtkElementNode) => {
		const widget = (node?.widget ?? node) as T;
		return untrack(() => fn(widget, node));
	};
}

/**
 * Attaches a `Gtk.EventController` or `Gtk.Gesture` to a widget and removes it on unmount.
 */
export function controller(ctrl: any): GtkAttachment {
	return (node: GtkElementNode) => {
		const widget = node?.widget ?? node;
		if (!widget || typeof widget.add_controller !== 'function') return;
		widget.add_controller(ctrl);
		return () => {
			safeRemoveController(widget, ctrl);
		};
	};
}

/**
 * Declares one or more keyboard shortcuts on a widget or window using `Gtk.ShortcutController`.
 *
 * ```svelte
 * <window {@attach shortcut('<Control>q', () => app.quit())}>
 * ```
 */
export function shortcut(
	triggerString: string,
	callback: (widget: GtkWidgetLike) => boolean | void,
	options?: { scope?: 'local' | 'managed' | 'global'; phase?: 'capture' | 'bubble' | 'target' }
): GtkAttachment {
	return (node: GtkElementNode) => {
		const Gtk = getGI('Gtk', '4.0');
		const widget = node?.widget ?? node;
		if (!Gtk?.ShortcutController || !widget?.add_controller) return;

		const ctrl = new Gtk.ShortcutController();
		const isEscape = triggerString === 'Escape';
		const resolvedScope = options?.scope ?? (isEscape ? 'managed' : undefined);
		const resolvedPhase = options?.phase ?? (isEscape ? 'capture' : undefined);

		if (resolvedScope && Gtk.ShortcutScope) {
			const scopeKey = resolvedScope.toUpperCase();
			if (scopeKey in Gtk.ShortcutScope) {
				ctrl.set_scope(Gtk.ShortcutScope[scopeKey]);
			}
		}
		if (resolvedPhase && Gtk.PropagationPhase) {
			const phaseKey = resolvedPhase.toUpperCase();
			if (phaseKey in Gtk.PropagationPhase) {
				ctrl.set_propagation_phase?.(Gtk.PropagationPhase[phaseKey]);
			}
		}

		const trigger = Gtk.ShortcutTrigger.parse_string(triggerString);
		const action = Gtk.CallbackAction.new(() => {
			const res = callback(widget);
			return res === undefined ? true : Boolean(res);
		});
		const sc = new Gtk.Shortcut({ trigger, action });
		ctrl.add_shortcut(sc);
		widget.add_controller(ctrl);

		return () => {
			try {
				ctrl.remove_shortcut?.(sc);
			} catch {
				// ignore
			}
			safeRemoveController(widget, ctrl);
		};
	};
}

interface BoundPropEntry {
	get: () => any;
	set: (value: any) => void;
	scope: SignalScope;
	pendingTeardown: boolean;
	dispose: () => void;
}

const boundPropsByWidget = new WeakMap<object, Map<string, BoundPropEntry>>();

registerWidgetDisposer((widget) => {
	const map = boundPropsByWidget.get(widget);
	if (!map) return;
	for (const entry of Array.from(map.values())) {
		entry.pendingTeardown = false;
		entry.dispose();
	}
});

/**
 * Two-way binds a GObject property to Svelte 5 reactive state via `{@attach bindProp(...)}`.
 *
 * Keeps a single persistent `notify::<prop>` signal connection per `(widget, prop)` across
 * reactive updates so typing/keystrokes NEVER tear down and reconnect GObject signals on every
 * frame, while still disconnecting cleanly on conditional detach or widget disposal.
 *
 * ```svelte
 * <entry {@attach bindProp('text', () => query, (v) => (query = v))} />
 * ```
 */
export function bindProp<T>(
	propName: string,
	get: () => T,
	set: (value: T) => void
): GtkAttachment {
	const kebab = toKebabCase(propName);
	const snake = toSnakeCase(propName);

	return (node: GtkElementNode) => {
		const widget: any = node?.widget ?? node;
		if (!widget) return;

		// Push reactive value -> widget (reading `get()` tracks dependencies in Svelte's attach effect)
		const next = get();
		if (widget[snake] !== next) {
			widget[snake] = next;
		}

		if (typeof widget.connect !== 'function') return;

		let perWidget = boundPropsByWidget.get(widget);
		if (!perWidget) {
			perWidget = new Map<string, BoundPropEntry>();
			boundPropsByWidget.set(widget, perWidget);
		}

		let entry = perWidget.get(kebab);
		if (!entry) {
			const scope = new SignalScope();
			const dispose = () => {
				const map = boundPropsByWidget.get(widget);
				if (map && map.get(kebab) === entry) {
					map.delete(kebab);
					if (map.size === 0) boundPropsByWidget.delete(widget);
				}
				scope.dispose();
			};

			const created: BoundPropEntry = {
				get,
				set,
				scope,
				pendingTeardown: false,
				dispose
			};
			entry = created;
			perWidget.set(kebab, created);

			scope.connect(widget, `notify::${kebab}`, () => {
				const cur = widget[snake];
				const latest = untrack(() => created.get());
				if (cur !== latest) {
					created.set(cur);
				}
			});
		} else {
			entry.get = get;
			entry.set = set;
			entry.pendingTeardown = false;
		}

		const currentEntry = entry;
		return () => {
			// When Svelte re-runs an attach effect on a keystroke, cleanup and re-invocation
			// occur synchronously back-to-back. Deferring teardown by one microtask avoids
			// disconnecting/reconnecting `notify::` on every keystroke while still cleaning up
			// immediately if the attachment is conditionally removed!
			currentEntry.pendingTeardown = true;
			queueMicrotask(() => {
				if (currentEntry.pendingTeardown) {
					currentEntry.dispose();
				}
			});
		};
	};
}

/**
 * Grabs keyboard focus when the widget mounts (ideal for LayerShell modals and Popover entries).
 * Automatically cancels pending focus timers on unmount.
 */
export function focusOnMount(delayMs = 80): GtkAttachment {
	return (node: GtkElementNode) => {
		const widget: any = node?.widget ?? node;
		if (!widget) return;
		const scope = new SignalScope();
		scope.timeout(Math.max(0, delayMs), () => {
			try {
				widget.grab_focus?.();
			} catch {
				// ignore
			}
		});
		return () => scope.dispose();
	};
}

/**
 * Tracks pointer hover (`enter` / `leave`) via `Gtk.EventControllerMotion` and cleans up
 * all signal connections and controller references via `SignalScope` on unmount.
 */
export function hover(onChange: (hovered: boolean) => void): GtkAttachment {
	return (node: GtkElementNode) => {
		const Gtk = getGI('Gtk', '4.0');
		const widget: any = node?.widget ?? node;
		if (!Gtk?.EventControllerMotion || !widget?.add_controller) return;
		const scope = new SignalScope();
		const ctrl = new Gtk.EventControllerMotion();
		scope.connect(ctrl, 'enter', () => onChange(true));
		scope.connect(ctrl, 'leave', () => onChange(false));
		widget.add_controller(ctrl);
		scope.add(() => {
			onChange(false);
			safeRemoveController(widget, ctrl);
		});
		return () => scope.dispose();
	};
}

/**
 * Marks a child widget inside a Wayland LayerShell `<window>` as an explicit native
 * `ext-background-effect-v1` blur target (`libwayland_blur.so`).
 *
 * When one or more descendants use `{@attach blurTarget(20)}`, ONLY those widgets' exact
 * rounded rectangles receive compositor backdrop blur while the rest of the window stays sharp!
 */
export function blurTarget(
	radius?:
		| 0
		| 8
		| 10
		| 12
		| 13
		| 14
		| 16
		| 18
		| 20
		| 22
		| 24
		| 28
		| 'pill'
		| 'bar'
		| 'popover'
		| 'modal'
		| 'card'
		| 'control'
): GtkAttachment {
	return (node: GtkElementNode) => {
		const widget: any = node?.widget ?? node;
		if (!widget?.add_css_class) return;
		void desktopStyle.themeRevision;
		const blurEnabled = desktopStyle.getToken<boolean>('material.blur.enabled', true);
		const rClass = radius !== undefined ? `blur-r-${radius}` : null;
		if (blurEnabled) {
			widget.remove_css_class?.('no-blur');
			widget.add_css_class('blur-target');
			if (rClass) widget.add_css_class(rClass);
		} else {
			widget.remove_css_class?.('blur-target');
			if (rClass) widget.remove_css_class?.(rClass);
			widget.add_css_class?.('no-blur');
		}
		return () => {
			try {
				widget.remove_css_class?.('blur-target');
				widget.remove_css_class?.('no-blur');
				if (rClass) widget.remove_css_class?.(rClass);
			} catch {
				// ignore
			}
		};
	};
}

/**
 * Opts a `<window>` out of automatic Wayland backdrop blur (ideal for opaque wallpapers or lockscreens).
 */
export function noBlur(): GtkAttachment {
	return (node: GtkElementNode) => {
		const widget: any = node?.widget ?? node;
		if (!widget?.add_css_class) return;
		widget.add_css_class('no-blur');
		return () => {
			try {
				widget.remove_css_class?.('no-blur');
			} catch {
				// ignore
			}
		};
	};
}

/**
 * Declaratively presents and closes a Libadwaita `Adw.Dialog` / `Adw.PreferencesDialog` / `Adw.AlertDialog`
 * synchronized with Svelte 5 reactive state.
 *
 * ```svelte
 * <adw-dialog {@attach presentDialog(() => open, () => (open = false), () => parentWin)}>
 * ```
 */
export function presentDialog(
	isOpen: () => boolean,
	onClosed?: () => void,
	getParent?: () => any
): GtkAttachment {
	return (node: GtkElementNode) => {
		const dialog: any = node?.widget ?? node;
		if (!dialog) return;

		const open = Boolean(isOpen());
		const disconnectClosed = onClosed ? connectManaged(dialog, 'closed', () => onClosed()) : null;

		if (open) {
			try {
				dialog.present?.(getParent?.() ?? null);
			} catch {
				// ignore
			}
		} else {
			try {
				dialog.close?.();
			} catch {
				// ignore
			}
		}

		return () => {
			disconnectClosed?.();
		};
	};
}
