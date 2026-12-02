/**
 * GTK4 Event & GObject Signal system.
 *
 * Bridges Svelte's `on<event>={handler}` attributes seamlessly to:
 *  1. Direct GObject signals (`onclicked`, `ontoggled`, `onactivate`, `onvalue-changed`, `onclose-request`, etc.)
 *  2. GObject `notify::<prop>` signals (`onnotify-active`, `onnotify__selected`, `onnotify:text`)
 *  3. Web-friendly event aliases backed by GTK4 `Gtk.EventController` / `Gtk.Gesture`:
 *     - `click`, `dblclick`, `rightclick` / `contextmenu`
 *     - `input`, `change`
 *     - `keydown`, `keyup`
 *     - `mouseenter` / `pointerenter` / `hover`, `mouseleave` / `pointerleave`, `mousemove` / `pointermove`
 *     - `scroll` / `wheel`
 *     - `focus`, `blur`
 */

import { getGI } from '../runtime/gi.js';
import { connectManaged } from '../runtime/signal-scope.js';
import type { GtkElementNode } from './nodes.js';
import { syncDefaultInteractiveCursor } from './properties.js';
import type { GtkWidgetLike } from './types.js';

export interface GtkEventListenerOptions {
	capture?: boolean;
	once?: boolean;
	passive?: boolean;
	/** Opt-in/out of `Gtk.EventControllerScrollFlags.KINETIC` (default `true` for scroll/decelerate). */
	kinetic?: boolean;
	/** Opt-in/out of `Gtk.EventControllerScrollFlags.DISCRETE` (default `true` for `wheel`, `false` for `scroll`). */
	discrete?: boolean;
	/** Restrict scroll controller axis (`'both' | 'vertical' | 'horizontal'`). */
	axis?: 'both' | 'vertical' | 'horizontal';
}

const signalLookupCache = new WeakMap<object, Map<string, boolean>>();

function hasSignal(widget: GtkWidgetLike, signalName: string): boolean {
	try {
		const GObject = getGI('GObject', '2.0');
		const ctor = widget?.constructor as any;
		const gtype = ctor?.$gtype;
		if (GObject?.signal_lookup && gtype) {
			const baseName = signalName.split('::')[0];
			const cacheKey = (typeof gtype === 'object' && gtype !== null ? gtype : ctor) as object | undefined;
			if (cacheKey) {
				let perType = signalLookupCache.get(cacheKey);
				if (perType && perType.has(baseName)) {
					return perType.get(baseName)!;
				}
				const found = GObject.signal_lookup(baseName, gtype) !== 0;
				if (!perType) {
					perType = new Map<string, boolean>();
					signalLookupCache.set(cacheKey, perType);
				}
				perType.set(baseName, found);
				return found;
			}
			return GObject.signal_lookup(baseName, gtype) !== 0;
		}
	} catch {
		// Fall back to mock / heuristic check
	}
	if (typeof widget._hasSignal === 'function') {
		return widget._hasSignal(signalName);
	}
	return false;
}

function connectSignal(
	target: any,
	signalName: string,
	handler: (...args: any[]) => any
): () => void {
	return connectManaged(target, signalName, handler);
}

function attachController(
	widget: GtkWidgetLike,
	controller: any,
	signalName: string,
	handler: (...args: any[]) => any,
	capture = false
): () => void {
	if (capture) {
		const Gtk = getGI('Gtk', '4.0');
		if (Gtk?.PropagationPhase?.CAPTURE !== undefined && typeof controller.set_propagation_phase === 'function') {
			controller.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
		}
	}
	const disconnect = connectManaged(controller, signalName, handler);
	widget.add_controller(controller);
	let cleaned = false;
	return () => {
		if (cleaned) return;
		cleaned = true;
		disconnect();
		try {
			widget.remove_controller(controller);
		} catch {
			// ignore
		}
	};
}

/**
 * Resolves `notify-prop` / `notify__prop` / `notify:prop` to canonical `notify::prop`.
 */
function resolveNotifySignal(type: string): string | null {
	if (type.startsWith('notify::')) return type;
	if (type.startsWith('notify:')) return `notify::${type.slice(7)}`;
	if (type.startsWith('notify__')) return `notify::${type.slice(8).replace(/_/g, '-')}`;
	if (type.startsWith('notify-')) return `notify::${type.slice(7)}`;
	return null;
}

/**
 * Attaches an event listener to a `GtkElementNode` and returns a cleanup disposer.
 */
export function addGtkEventListener(
	node: GtkElementNode,
	type: string,
	rawHandler: (...args: any[]) => any,
	options?: boolean | GtkEventListenerOptions
): () => void {
	const opts: GtkEventListenerOptions =
		typeof options === 'boolean' ? { capture: options } : (options ?? {});
	const capture = Boolean(opts.capture);
	const once = Boolean(opts.once);

	let cleanupFn: (() => void) | null = null;
	let cleaned = false;
	const handler = once
		? (...args: any[]) => {
				cleanupFn?.();
				return rawHandler(...args);
			}
		: rawHandler;

	const cleanup = attachGtkEventListener(node, type, handler, capture, opts);
	const isClickType = (type === 'click' || type === 'clicked') && !node.def.isWindow;
	if (isClickType) {
		node.hasInteractiveClick = true;
		syncDefaultInteractiveCursor(node);
	}
	const wrappedCleanup = () => {
		if (cleaned) return;
		cleaned = true;
		cleanup();
		// Splice this binding out of `node.listeners` (essential for `{ once: true }`!)
		const idx = node.listeners.findIndex((b) => b.cleanup === wrappedCleanup);
		if (idx !== -1) {
			node.listeners.splice(idx, 1);
		}
		if (isClickType) {
			node.hasInteractiveClick = node.listeners.some(
				(l) => l.type === 'click' || l.type === 'clicked'
			);
			if (!node.hasInteractiveClick && !node.hasExplicitCursor) {
				try {
					node.widget.set_cursor?.(null);
				} catch {
					// ignore
				}
				syncDefaultInteractiveCursor(node);
			}
		}
	};
	cleanupFn = wrappedCleanup;
	return wrappedCleanup;
}

function attachGtkEventListener(
	node: GtkElementNode,
	type: string,
	handler: (...args: any[]) => any,
	capture: boolean,
	opts: GtkEventListenerOptions
): () => void {
	const widget = node.widget;
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');

	// 1. GObject notify::<prop> shorthand
	const notifySignal = resolveNotifySignal(type);
	if (notifySignal) {
		return connectSignal(widget, notifySignal, (...args) => handler(...args));
	}

	// 2. Web-friendly `click` alias
	if (type === 'click') {
		if (
			!capture &&
			(node.tag === 'button' ||
				node.tag === 'togglebutton' ||
				node.tag === 'linkbutton' ||
				node.tag === 'adw-splitbutton' ||
				hasSignal(widget, 'clicked'))
		) {
			return connectSignal(widget, 'clicked', (...args) => handler(...args));
		}
		if (!capture && node.tag === 'adw-actionrow' && hasSignal(widget, 'activated')) {
			return connectSignal(widget, 'activated', (...args) => handler(...args));
		}
		if (Gtk?.GestureClick && typeof widget.add_controller === 'function') {
			const gesture = new Gtk.GestureClick({ button: 1 });
			return attachController(
				widget,
				gesture,
				'released',
				(_g, nPress, x, y) => {
					if (!capture && Gtk?.EventSequenceState) {
						gesture.set_state?.(Gtk.EventSequenceState.CLAIMED);
					}
					handler({ widget, nPress, x, y, button: gesture.get_current_button?.() ?? 1 });
				},
				capture
			);
		}
		return connectSignal(widget, 'clicked', (...args) => handler(...args));
	}

	// 3. `dblclick`
	if (type === 'dblclick' && Gtk?.GestureClick && typeof widget.add_controller === 'function') {
		const gesture = new Gtk.GestureClick();
		return attachController(
			widget,
			gesture,
			'released',
			(_g, nPress, x, y) => {
				if (nPress === 2) {
					handler({ widget, nPress, x, y, button: gesture.get_current_button?.() ?? 1 });
				}
			},
			capture
		);
	}

	// 4. `rightclick` / `contextmenu`
	if (
		(type === 'rightclick' || type === 'contextmenu') &&
		Gtk?.GestureClick &&
		typeof widget.add_controller === 'function'
	) {
		const gesture = new Gtk.GestureClick({ button: 3 });
		return attachController(
			widget,
			gesture,
			'released',
			(_g, nPress, x, y) => {
				if (!capture && Gtk?.EventSequenceState) {
					gesture.set_state?.(Gtk.EventSequenceState.CLAIMED);
				}
				handler({ widget, nPress, x, y, button: 3 });
			},
			capture
		);
	}

	// 5. `input` alias (Editable / Entry / Scale / SpinButton / TextView)
	if (type === 'input') {
		if (node.tag === 'textview') {
			const buf = widget.get_buffer?.();
			if (buf) {
				return connectSignal(buf, 'changed', () => handler(buf.text, widget));
			}
		}
		if (node.tag === 'scale' || node.tag === 'spinbutton' || node.tag === 'adw-spinrow') {
			const sig = hasSignal(widget, 'value-changed') ? 'value-changed' : 'notify::value';
			return connectSignal(widget, sig, () => {
				const val = typeof widget.get_value === 'function' ? widget.get_value() : widget.value;
				handler(val, widget);
			});
		}
		return connectSignal(widget, 'changed', () => {
			const val = typeof widget.get_text === 'function' ? widget.get_text() : widget.text;
			handler(val, widget);
		});
	}

	// 6. `change` alias (Switch / CheckButton / ToggleButton / DropDown / Scale / Entry)
	if (type === 'change') {
		if (
			node.tag === 'switch' ||
			node.tag === 'checkbutton' ||
			node.tag === 'togglebutton' ||
			node.tag === 'adw-switchrow'
		) {
			return connectSignal(widget, 'notify::active', () => handler(Boolean(widget.active), widget));
		}
		if (node.tag === 'dropdown' || node.tag === 'adw-comborow') {
			return connectSignal(widget, 'notify::selected', () => handler(widget.selected, widget));
		}
		if (node.tag === 'scale' || node.tag === 'spinbutton' || node.tag === 'adw-spinrow') {
			const sig = hasSignal(widget, 'value-changed') ? 'value-changed' : 'notify::value';
			return connectSignal(widget, sig, () => {
				const val = typeof widget.get_value === 'function' ? widget.get_value() : widget.value;
				handler(val, widget);
			});
		}
		return connectSignal(widget, 'changed', (...args) => handler(...args));
	}

	// 7. Keyboard events (`keydown`, `keyup`) via Gtk.EventControllerKey
	if (
		(type === 'keydown' || type === 'keyup') &&
		Gtk?.EventControllerKey &&
		typeof widget.add_controller === 'function'
	) {
		const ctrl = new Gtk.EventControllerKey();
		const sig = type === 'keydown' ? 'key-pressed' : 'key-released';
		return attachController(
			widget,
			ctrl,
			sig,
			(_c, keyval, keycode, state) => {
				const key = Gdk?.keyval_name ? Gdk.keyval_name(keyval) : String(keyval);
				return handler({ widget, keyval, keycode, state, key });
			},
			capture
		);
	}

	// 8. Pointer / Motion events via Gtk.EventControllerMotion
	if (
		(type === 'mouseenter' ||
			type === 'pointerenter' ||
			type === 'hover' ||
			type === 'mouseleave' ||
			type === 'pointerleave' ||
			type === 'mousemove' ||
			type === 'pointermove') &&
		Gtk?.EventControllerMotion &&
		typeof widget.add_controller === 'function'
	) {
		const ctrl = new Gtk.EventControllerMotion();
		if (type === 'mouseenter' || type === 'pointerenter' || type === 'hover') {
			return attachController(widget, ctrl, 'enter', (_c, x, y) => handler({ widget, x, y }), capture);
		}
		if (type === 'mouseleave' || type === 'pointerleave') {
			return attachController(widget, ctrl, 'leave', () => handler({ widget }), capture);
		}
		return attachController(widget, ctrl, 'motion', (_c, x, y) => handler({ widget, x, y }), capture);
	}

	// 9. Scroll / Wheel / Kinetic events via Gtk.EventControllerScroll
	if (
		(type === 'scroll' ||
			type === 'wheel' ||
			type === 'scroll-begin' ||
			type === 'scroll-end' ||
			type === 'decelerate') &&
		Gtk?.EventControllerScroll &&
		typeof widget.add_controller === 'function'
	) {
		const SF = Gtk.EventControllerScrollFlags ?? {};
		let flags =
			opts.axis === 'vertical'
				? (SF.VERTICAL ?? 1)
				: opts.axis === 'horizontal'
					? (SF.HORIZONTAL ?? 2)
					: (SF.BOTH_AXES ?? SF.VERTICAL ?? 0);

		const wantKinetic =
			opts.kinetic !== undefined
				? opts.kinetic
				: type === 'decelerate' || type === 'scroll-begin' || type === 'scroll-end' || type === 'scroll';
		const wantDiscrete = opts.discrete !== undefined ? opts.discrete : type === 'wheel';

		if (wantKinetic && SF.KINETIC !== undefined) {
			flags |= SF.KINETIC;
		}
		if (wantDiscrete && SF.DISCRETE !== undefined) {
			flags |= SF.DISCRETE;
		}

		const ctrl = new Gtk.EventControllerScroll({ flags });
		if (type === 'scroll-begin') {
			return attachController(widget, ctrl, 'scroll-begin', () => handler({ widget }), capture);
		}
		if (type === 'scroll-end') {
			return attachController(widget, ctrl, 'scroll-end', () => handler({ widget }), capture);
		}
		if (type === 'decelerate') {
			return attachController(
				widget,
				ctrl,
				'decelerate',
				(_c, vx, vy) => handler({ widget, vx, vy }),
				capture
			);
		}
		return attachController(
			widget,
			ctrl,
			'scroll',
			(_c, dx, dy) => handler({ widget, dx, dy, unit: ctrl.get_unit?.() }),
			capture
		);
	}

	// 10. Focus / Blur events via Gtk.EventControllerFocus
	if (
		(type === 'focus' || type === 'blur') &&
		Gtk?.EventControllerFocus &&
		typeof widget.add_controller === 'function'
	) {
		const ctrl = new Gtk.EventControllerFocus();
		const sig = type === 'focus' ? 'enter' : 'leave';
		return attachController(widget, ctrl, sig, () => handler({ widget }), capture);
	}

	// 11. Direct GObject signal connection (e.g. `clicked`, `toggled`, `activate`, `value-changed`, `close-request`)
	return connectSignal(widget, type, (...args) => handler(...args));
}
