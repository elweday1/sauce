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
import { logGtkError } from '../runtime/log.js';
import { connectManaged, safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import type { GtkElementNode } from './nodes.js';
import { syncDefaultInteractiveCursor } from './properties.js';
import type { GtkWidgetLike } from './types.js';
import {
	extractModifiers,
	makeContextMenuEvent,
	makeFocusEvent,
	makeKeyboardEvent,
	makeMouseEvent,
	makePointerEvent,
	makeResizeEvent,
	makeWheelEvent,
	normalizeGdkKey
} from './w3c-events.js';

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

type MultiplexSignalCallback = (...args: any[]) => any;

interface MultiplexSignalSlot {
	callbacks: MultiplexSignalCallback[];
	disconnect: (() => void) | null;
}

interface MultiplexControllerEntry {
	controller: any;
	slots: Map<string, MultiplexSignalSlot>;
	totalCount: number;
}

const nodeControllers = new WeakMap<GtkElementNode, Map<string, MultiplexControllerEntry>>();

function addMultiplexedControllerListener(
	node: GtkElementNode,
	widget: GtkWidgetLike,
	key: string,
	createController: () => any,
	capture: boolean,
	signalName: string,
	callback: MultiplexSignalCallback,
	booleanReturn = false
): () => void {
	let map = nodeControllers.get(node);
	if (!map) {
		map = new Map<string, MultiplexControllerEntry>();
		nodeControllers.set(node, map);
	}

	let entry = map.get(key);
	const isNewEntry = !entry;
	if (!entry) {
		const controller = createController();
		if (capture) {
			const Gtk = getGI('Gtk', '4.0');
			if (Gtk?.PropagationPhase?.CAPTURE !== undefined && typeof controller.set_propagation_phase === 'function') {
				controller.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
			}
		}
		entry = {
			controller,
			slots: new Map<string, MultiplexSignalSlot>(),
			totalCount: 0
		};
		map.set(key, entry);
	}

	let slot = entry.slots.get(signalName);
	if (!slot) {
		const callbacks: MultiplexSignalCallback[] = [callback];
		const slotObj: MultiplexSignalSlot = {
			callbacks,
			disconnect: null
		};
		slotObj.disconnect = connectManaged(entry.controller, signalName, (...args: any[]) => {
			if (callbacks.length === 1) {
				const res = callbacks[0](...args);
				return booleanReturn ? res === true : undefined;
			}
			const snap = callbacks.slice();
			if (booleanReturn) {
				let handled = false;
				for (let i = 0; i < snap.length; i++) {
					if (snap[i](...args) === true) handled = true;
				}
				return handled;
			}
			for (let i = 0; i < snap.length; i++) {
				snap[i](...args);
			}
			return undefined;
		});
		entry.slots.set(signalName, slotObj);
		slot = slotObj;
	} else {
		slot.callbacks.push(callback);
	}

	entry.totalCount++;
	if (isNewEntry) {
		widget.add_controller(entry.controller);
	}

	let cleaned = false;
	return () => {
		if (cleaned) return;
		cleaned = true;
		const idx = slot!.callbacks.indexOf(callback);
		if (idx !== -1) {
			slot!.callbacks.splice(idx, 1);
			entry!.totalCount--;
			if (slot!.callbacks.length === 0) {
				slot!.disconnect?.();
				slot!.disconnect = null;
				entry!.slots.delete(signalName);
			}
			if (entry!.totalCount === 0) {
				map!.delete(key);
				if (map!.size === 0) {
					nodeControllers.delete(node);
				}
				safeRemoveController(widget, entry!.controller);
			}
		}
	};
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
		safeRemoveController(widget, controller);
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

let eventErrorHandler: ((err: unknown, info: { tag: string; type: string }) => void) | null = null;

/**
 * Registers a global error handler invoked when any GTK widget event listener throws
 * synchronously or returns a rejected Promise.
 */
export function setGtkEventErrorHandler(
	fn: ((err: unknown, info: { tag: string; type: string }) => void) | null
): void {
	eventErrorHandler = fn;
}

function reportGtkEventError(err: unknown, node: GtkElementNode, type: string): void {
	if (eventErrorHandler) {
		try {
			eventErrorHandler(err, { tag: node.tag, type });
			return;
		} catch (cbErr) {
			logGtkError('svelte-gjs', 'Error inside GTK event error handler:', cbErr);
		}
	}
	logGtkError('svelte-gjs', `Event error on <${node.tag}> (${type}):`, err);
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
	const invokeGuarded = (...args: any[]) => {
		try {
			const res = rawHandler(...args);
			if (res && typeof (res as Promise<unknown>).then === 'function') {
				(res as Promise<unknown>).catch((err) => reportGtkEventError(err, node, type));
			}
			return res;
		} catch (err) {
			reportGtkEventError(err, node, type);
			return undefined;
		}
	};
	const handler = once
		? (...args: any[]) => {
				cleanupFn?.();
				return invokeGuarded(...args);
			}
		: invokeGuarded;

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

function resolvePointerType(gesture: any, Gdk?: any): 'mouse' | 'touch' | 'pen' {
	try {
		const src = gesture?.get_current_event?.()?.get_device?.()?.get_source?.();
		const IS = Gdk?.InputSource;
		if (IS) {
			if (src === IS.TOUCHSCREEN) return 'touch';
			if (src === IS.PEN || src === IS.ERASER) return 'pen';
		}
	} catch {
		// ignore
	}
	return 'mouse';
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

	let resolvedType = type;
	let effectiveCapture = capture;
	if (!effectiveCapture && resolvedType.length > 7 && resolvedType.endsWith('capture')) {
		resolvedType = resolvedType.slice(0, -7);
		effectiveCapture = true;
	}

	// 1. GObject notify::<prop> shorthand
	const notifySignal = resolveNotifySignal(resolvedType);
	if (notifySignal) {
		return connectSignal(widget, notifySignal, (...args) => handler(...args));
	}

	// 2. Web-friendly `click` alias
	if (resolvedType === 'click') {
		if (
			!effectiveCapture &&
			(node.tag === 'button' ||
				node.tag === 'togglebutton' ||
				node.tag === 'linkbutton' ||
				node.tag === 'adw-splitbutton' ||
				hasSignal(widget, 'clicked'))
		) {
			return connectSignal(widget, 'clicked', (w) =>
				handler(makeMouseEvent(w ?? widget, { gtkButton: 1, Gdk }))
			);
		}
		if (!effectiveCapture && node.tag === 'adw-actionrow' && hasSignal(widget, 'activated')) {
			return connectSignal(widget, 'activated', (w) =>
				handler(makeMouseEvent(w ?? widget, { gtkButton: 1, Gdk }))
			);
		}
		if (Gtk?.GestureClick && typeof widget.add_controller === 'function') {
			const phaseKey = effectiveCapture ? '1' : '0';
			return addMultiplexedControllerListener(
				node,
				widget,
				`click:${phaseKey}:1`,
				() => new Gtk.GestureClick({ button: 1 }),
				effectiveCapture,
				'released',
				(gesture, nPress, x, y) => {
					const gtkBtn = Number(gesture.get_current_button?.() ?? 1);
					const state = Number(gesture.get_current_event_state?.() ?? 0);
					const ev = makeMouseEvent(widget, {
						gtkButton: gtkBtn,
						offsetX: x,
						offsetY: y,
						nPress,
						state,
						Gdk
					});
					handler(ev);
					if ((!effectiveCapture || ev.defaultPrevented || ev.propagationStopped) && Gtk?.EventSequenceState) {
						gesture.set_state?.(Gtk.EventSequenceState.CLAIMED);
					}
				}
			);
		}
		return connectSignal(widget, 'clicked', (w) =>
			handler(makeMouseEvent(w ?? widget, { gtkButton: 1, Gdk }))
		);
	}

	// 2b. W3C `pointerdown`, `pointerup`, `pointercancel`
	if (
		(resolvedType === 'pointerdown' || resolvedType === 'pointerup' || resolvedType === 'pointercancel') &&
		Gtk?.GestureClick &&
		typeof widget.add_controller === 'function'
	) {
		const sig =
			resolvedType === 'pointerdown'
				? 'pressed'
				: resolvedType === 'pointerup'
					? 'released'
					: 'cancel';
		const phaseKey = effectiveCapture ? '1' : '0';
		return addMultiplexedControllerListener(
			node,
			widget,
			`click:${phaseKey}:0`,
			() => new Gtk.GestureClick({ button: 0 }),
			effectiveCapture,
			sig,
			(gesture, nPress, x, y) => {
				const gtkBtn = resolvedType === 'pointercancel' ? 0 : Number(gesture.get_current_button?.() ?? 1);
				const state = Number(gesture.get_current_event_state?.() ?? 0);
				const ev = makePointerEvent(widget, {
					pointerType: resolvePointerType(gesture, Gdk),
					gtkButton: gtkBtn,
					buttons: gtkBtn === 0 ? 0 : undefined,
					offsetX: typeof x === 'number' ? x : 0,
					offsetY: typeof y === 'number' ? y : 0,
					nPress: typeof nPress === 'number' ? nPress : 1,
					state,
					Gdk
				});
				handler(ev);
				if ((ev.defaultPrevented || ev.propagationStopped) && Gtk?.EventSequenceState) {
					gesture.set_state?.(Gtk.EventSequenceState.CLAIMED);
				}
			}
		);
	}

	// 3. `dblclick`
	if (resolvedType === 'dblclick' && Gtk?.GestureClick && typeof widget.add_controller === 'function') {
		const phaseKey = effectiveCapture ? '1' : '0';
		return addMultiplexedControllerListener(
			node,
			widget,
			`click:${phaseKey}:1`,
			() => new Gtk.GestureClick({ button: 1 }),
			effectiveCapture,
			'released',
			(gesture, nPress, x, y) => {
				if (nPress === 2) {
					const gtkBtn = Number(gesture.get_current_button?.() ?? 1);
					const state = Number(gesture.get_current_event_state?.() ?? 0);
					handler(
						makeMouseEvent(widget, {
							gtkButton: gtkBtn,
							offsetX: x,
							offsetY: y,
							nPress,
							state,
							Gdk
						})
					);
				}
			}
		);
	}

	// 3b. `middleclick` (button 2 release)
	if (
		resolvedType === 'middleclick' &&
		Gtk?.GestureClick &&
		typeof widget.add_controller === 'function'
	) {
		const phaseKey = effectiveCapture ? '1' : '0';
		return addMultiplexedControllerListener(
			node,
			widget,
			`click:${phaseKey}:2`,
			() => new Gtk.GestureClick({ button: 2 }),
			effectiveCapture,
			'released',
			(gesture, nPress, x, y) => {
				const state = Number(gesture.get_current_event_state?.() ?? 0);
				const ev = makeMouseEvent(widget, {
					gtkButton: 2,
					offsetX: x,
					offsetY: y,
					nPress,
					state,
					Gdk
				});
				handler(ev);
				if ((ev.defaultPrevented || ev.propagationStopped || !effectiveCapture) && Gtk?.EventSequenceState) {
					gesture.set_state?.(Gtk.EventSequenceState.CLAIMED);
				}
			}
		);
	}

	// 4. `contextmenu` (right-click + Shift+F10 / Menu key) and legacy `rightclick`
	if (
		(resolvedType === 'contextmenu' || resolvedType === 'rightclick') &&
		Gtk?.GestureClick &&
		typeof widget.add_controller === 'function'
	) {
		const phaseKey = effectiveCapture ? '1' : '0';
		const cleanupMouse = addMultiplexedControllerListener(
			node,
			widget,
			`click:${phaseKey}:3`,
			() => new Gtk.GestureClick({ button: 3 }),
			effectiveCapture,
			'released',
			(gesture, _nPress, x, y) => {
				const state = Number(gesture.get_current_event_state?.() ?? 0);
				const ev = makeContextMenuEvent(widget, {
					source: 'mouse',
					offsetX: x,
					offsetY: y,
					state,
					Gdk
				});
				handler(ev);
				const shouldClaim =
					ev.defaultPrevented ||
					ev.propagationStopped ||
					(!effectiveCapture && resolvedType === 'rightclick');
				if (shouldClaim && Gtk?.EventSequenceState) {
					gesture.set_state?.(Gtk.EventSequenceState.CLAIMED);
				}
			}
		);

		let cleanupKey: (() => void) | null = null;
		if (resolvedType === 'contextmenu' && Gtk?.EventControllerKey) {
			cleanupKey = addMultiplexedControllerListener(
				node,
				widget,
				`key:${phaseKey}`,
				() => new Gtk.EventControllerKey(),
				effectiveCapture,
				'key-pressed',
				(_c, keyval, _keycode, state) => {
					const key = normalizeGdkKey(keyval, undefined, Gdk);
					const mods = extractModifiers(state, Gdk);
					if (key === 'ContextMenu' || (key === 'F10' && mods.shiftKey)) {
						const ev = makeContextMenuEvent(widget, {
							source: 'keyboard',
							offsetX: 0,
							offsetY: 0,
							state,
							Gdk
						});
						handler(ev);
						return true;
					}
					return false;
				},
				true
			);
		}

		return () => {
			cleanupMouse();
			cleanupKey?.();
		};
	}

	// 5. `input` alias (Editable / Entry / Scale / SpinButton / TextView)
	if (resolvedType === 'input') {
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
	if (resolvedType === 'change') {
		if (
			node.tag === 'switch' ||
			node.tag === 'checkbutton' ||
			node.tag === 'togglebutton' ||
			node.tag === 'adw-switchrow'
		) {
			return connectSignal(widget, 'notify::active', () => {
				if ((widget as any).__sauceUpdatingModel) return;
				handler(Boolean(widget.active), widget);
			});
		}
		if (node.tag === 'dropdown' || node.tag === 'adw-comborow') {
			return connectSignal(widget, 'notify::selected', () => {
				if ((widget as any).__sauceUpdatingModel) return;
				handler(widget.selected, widget);
			});
		}
		if (node.tag === 'scale' || node.tag === 'spinbutton' || node.tag === 'adw-spinrow') {
			const sig = hasSignal(widget, 'value-changed') ? 'value-changed' : 'notify::value';
			return connectSignal(widget, sig, () => {
				if ((widget as any).__sauceUpdatingModel) return;
				const val = typeof widget.get_value === 'function' ? widget.get_value() : widget.value;
				handler(val, widget);
			});
		}
		return connectSignal(widget, 'changed', (...args) => {
			if ((widget as any).__sauceUpdatingModel) return;
			handler(...args);
		});
	}

	// 7. Keyboard events (`keydown`, `keyup`) via Gtk.EventControllerKey
	if (
		(resolvedType === 'keydown' || resolvedType === 'keyup') &&
		Gtk?.EventControllerKey &&
		typeof widget.add_controller === 'function'
	) {
		const phaseKey = effectiveCapture ? '1' : '0';
		const isKeyDown = resolvedType === 'keydown';
		const sig = isKeyDown ? 'key-pressed' : 'key-released';
		return addMultiplexedControllerListener(
			node,
			widget,
			`key:${phaseKey}`,
			() => new Gtk.EventControllerKey(),
			effectiveCapture,
			sig,
			(_c, keyval, keycode, state) => {
				const ev = makeKeyboardEvent(widget, { keyval, keycode, state, Gdk });
				const ret = handler(ev);
				return Boolean(ret === true || ev.defaultPrevented || ev.propagationStopped);
			},
			isKeyDown
		);
	}

	// 8. Pointer / Motion events via Gtk.EventControllerMotion
	if (
		(resolvedType === 'mouseenter' ||
			resolvedType === 'pointerenter' ||
			resolvedType === 'hover' ||
			resolvedType === 'mouseleave' ||
			resolvedType === 'pointerleave' ||
			resolvedType === 'mousemove' ||
			resolvedType === 'pointermove') &&
		Gtk?.EventControllerMotion &&
		typeof widget.add_controller === 'function'
	) {
		const phaseKey = effectiveCapture ? '1' : '0';
		const key = `motion:${phaseKey}`;
		const createMotion = () => new Gtk.EventControllerMotion();
		let lastX: number | null = null;
		let lastY: number | null = null;
		if (resolvedType === 'mouseenter' || resolvedType === 'pointerenter' || resolvedType === 'hover') {
			return addMultiplexedControllerListener(
				node,
				widget,
				key,
				createMotion,
				effectiveCapture,
				'enter',
				(_c, x, y) => {
					lastX = x;
					lastY = y;
					handler(makePointerEvent(widget, { offsetX: x, offsetY: y, buttons: 0, Gdk }));
				}
			);
		}
		if (resolvedType === 'mouseleave' || resolvedType === 'pointerleave') {
			return addMultiplexedControllerListener(
				node,
				widget,
				key,
				createMotion,
				effectiveCapture,
				'leave',
				() => {
					lastX = null;
					lastY = null;
					handler(makePointerEvent(widget, { offsetX: 0, offsetY: 0, buttons: 0, Gdk }));
				}
			);
		}
		return addMultiplexedControllerListener(
			node,
			widget,
			key,
			createMotion,
			effectiveCapture,
			'motion',
			(_c, x, y) => {
				const movementX = lastX === null ? 0 : x - lastX;
				const movementY = lastY === null ? 0 : y - lastY;
				lastX = x;
				lastY = y;
				handler(
					makePointerEvent(widget, {
						offsetX: x,
						offsetY: y,
						movementX,
						movementY,
						buttons: 0,
						Gdk
					})
				);
			}
		);
	}

	// 9. Scroll / Wheel / Kinetic events via Gtk.EventControllerScroll
	if (
		(resolvedType === 'scroll' ||
			resolvedType === 'wheel' ||
			resolvedType === 'scroll-begin' ||
			resolvedType === 'scroll-end' ||
			resolvedType === 'decelerate') &&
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
				: resolvedType === 'decelerate' ||
					resolvedType === 'scroll-begin' ||
					resolvedType === 'scroll-end' ||
					resolvedType === 'scroll';
		const wantDiscrete = opts.discrete !== undefined ? opts.discrete : resolvedType === 'wheel';

		if (wantKinetic && SF.KINETIC !== undefined) {
			flags |= SF.KINETIC;
		}
		if (wantDiscrete && SF.DISCRETE !== undefined) {
			flags |= SF.DISCRETE;
		}

		const ctrl = new Gtk.EventControllerScroll({ flags });
		if (resolvedType === 'scroll-begin') {
			return attachController(widget, ctrl, 'scroll-begin', () => handler({ widget }), effectiveCapture);
		}
		if (resolvedType === 'scroll-end') {
			return attachController(widget, ctrl, 'scroll-end', () => handler({ widget }), effectiveCapture);
		}
		if (resolvedType === 'decelerate') {
			return attachController(
				widget,
				ctrl,
				'decelerate',
				(_c, vx, vy) => handler({ widget, vx, vy }),
				effectiveCapture
			);
		}
		return attachController(
			widget,
			ctrl,
			'scroll',
			(_c, dx, dy) => {
				const state = Number(ctrl.get_current_event_state?.() ?? 0);
				const ev = makeWheelEvent(widget, {
					deltaX: dx,
					deltaY: dy,
					deltaMode: wantDiscrete ? 'line' : 'pixel',
					state,
					unit: ctrl.get_unit?.(),
					Gdk
				});
				const ret = handler(ev);
				return Boolean(ret === true || ev.defaultPrevented || ev.propagationStopped);
			},
			effectiveCapture
		);
	}

	// 10. Focus / Blur events via Gtk.EventControllerFocus
	if (
		(resolvedType === 'focus' || resolvedType === 'blur') &&
		Gtk?.EventControllerFocus &&
		typeof widget.add_controller === 'function'
	) {
		const phaseKey = effectiveCapture ? '1' : '0';
		const sig = resolvedType === 'focus' ? 'enter' : 'leave';
		return addMultiplexedControllerListener(
			node,
			widget,
			`focus:${phaseKey}`,
			() => new Gtk.EventControllerFocus(),
			effectiveCapture,
			sig,
			() => handler(makeFocusEvent(widget))
		);
	}

	// 11. Resize observation via surface layout / allocation size changes
	if (resolvedType === 'resize') {
		const scope = new SignalScope();
		let surfScope: SignalScope | null = null;
		let prevW = -1;
		let prevH = -1;

		const checkSize = () => {
			if (widget.in_destruction?.()) return;
			const w = Math.max(0, Math.round(Number(widget.get_width?.() ?? 0)));
			const h = Math.max(0, Math.round(Number(widget.get_height?.() ?? 0)));
			if ((w !== prevW || h !== prevH) && (w > 0 || h > 0)) {
				prevW = w;
				prevH = h;
				handler(makeResizeEvent(widget, { x: 0, y: 0, width: w, height: h }));
			}
		};

		const bindSurface = () => {
			surfScope?.dispose();
			surfScope = null;
			const root = widget.get_root?.() ?? widget;
			const surf = root?.get_surface?.() ?? widget.get_surface?.();
			if (surf) {
				surfScope = new SignalScope();
				surfScope.connect(surf, 'layout', checkSize);
			}
			checkSize();
		};

		scope.connect(widget, 'realize', bindSurface);
		scope.connect(widget, 'unrealize', () => {
			surfScope?.dispose();
			surfScope = null;
		});
		if (widget.get_realized?.()) {
			bindSurface();
		}

		return () => {
			surfScope?.dispose();
			surfScope = null;
			scope.dispose();
		};
	}

	// 12. Direct GObject signal connection (e.g. `clicked`, `toggled`, `activate`, `value-changed`, `close-request`)
	return connectSignal(widget, resolvedType, (...args) => handler(...args));
}
