/**
 * Composable GTK4 Gesture, Pointer, Stylus & Accessibility Focus Attachments (`svelte-gjs/gestures`).
 *
 * Provides clean Svelte 5 `{@attach}` primitives with automatic `SignalScope` teardown:
 * - Touch / Trackpad / Mouse: `swipe`, `pinchZoom`, `longPress`, `pan`, `hoverIntent`,
 *   `clickOutside`, `swipeToDismiss`, `swipeTracker`
 * - Stylus / Graphics Tablet: `stylus` (`Gtk.GestureStylus` pressure, tilt, tool type)
 * - Keyboard Focus & A11y: `focusTrap` (nested trap stack), `rovingTabIndex` (RTL-aware)
 */

import { getGI } from '../runtime/gi.js';
import { safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import { setup, type GtkAttachment } from '../attachments/index.js';
import {
	getRefreshRateDt,
	isReducedMotion,
	project,
	rubberBand,
	springPresets,
	stepSpring
} from '../motion/index.js';

export type SwipeDirection = 'left' | 'right' | 'up' | 'down';

export interface SwipeEvent {
	direction: SwipeDirection;
	vx: number;
	vy: number;
	speed: number;
}

export interface SwipeOptions {
	/** Minimum swipe velocity in px/sec before triggering (default `180`). */
	minVelocity?: number;
	/** Restrict to touch/trackpad or accept mouse drags too (default `false`). */
	touchOnly?: boolean;
	onSwipe: (event: SwipeEvent) => void;
}

export interface PinchZoomEvent {
	scale: number;
	delta: number;
	centerX: number;
	centerY: number;
}

export interface PinchZoomOptions {
	onBegin?: () => void;
	onScale: (event: PinchZoomEvent) => void;
	onEnd?: (finalScale: number) => void;
}

export interface LongPressOptions {
	/** Multiplier on GTK's default long-press delay (e.g. `0.7` = 30% faster). */
	delayFactor?: number;
	/** Restrict long-press recognition strictly to touchscreens (`ctrl.set_touch_only(true)`). */
	touchOnly?: boolean;
	button?: number;
	onPressed: (x: number, y: number) => void;
	onCancelled?: () => void;
}

export interface PanMoveEvent {
	startX: number;
	startY: number;
	dx: number;
	dy: number;
	x: number;
	y: number;
}

export interface PanOptions {
	axis?: 'both' | 'x' | 'y';
	button?: number;
	capture?: boolean;
	claimOnStart?: boolean;
	onStart?: (x: number, y: number) => void;
	onMove?: (event: PanMoveEvent) => void;
	onEnd?: (event: PanMoveEvent) => void;
	onCancel?: () => void;
}

export interface HoverIntentOptions {
	/** Delay in ms before firing `onEnter` (prevents flicker during fast pointer sweeps, default `120`). */
	enterDelayMs?: number;
	/** Delay in ms before firing `onLeave` (gives forgiveness when moving to a popover, default `80`). */
	leaveDelayMs?: number;
	/** Optional CSS class toggled while active. */
	hoverClass?: string;
	onEnter?: () => void;
	onLeave?: () => void;
}

export interface ClickOutsideOptions {
	/** Whether outside clicks are currently active (default `true`). */
	enabled?: () => boolean;
	onClickOutside: () => void;
}

export interface FocusTrapOptions {
	/** Focus the first focusable descendant when mapped/opened (default `true`). */
	autoFocus?: boolean;
	/** Restore focus to the previously focused widget on unmap/unmount (default `true`). */
	restoreFocus?: boolean;
	/**
	 * Optional active gate (boolean or getter) for persistently mounted / prewarmed
	 * popovers or overlays. When `false`, Tab/Escape interception is bypassed.
	 */
	active?: boolean | (() => boolean);
	onEscape?: () => void;
}

export interface RovingTabIndexOptions {
	orientation?: 'horizontal' | 'vertical' | 'both';
	wrap?: boolean;
	onActivate?: (widget: any, index: number) => void;
}

export interface SwipeToDismissOptions {
	/** Allowed horizontal dismiss direction(s) (default `'both'`). */
	direction?: 'left' | 'right' | 'both';
	/** Distance in px past which releasing dismisses the card (default `88`). */
	threshold?: number;
	/** Horizontal fling velocity in px/sec that triggers dismiss even below `threshold` (default `380`). */
	velocityThreshold?: number;
	/** Maximum visual slide distance in px during drag (default `220`). */
	maxOffset?: number;
	/** Optional dynamic predicate to temporarily enable/disable swiping (default `true`). */
	enabled?: () => boolean;
	/** Optional callback toggled while actively swiping. */
	onSwipeState?: (active: boolean) => void;
	/** Fired once the swipe exit glide finishes. */
	onDismiss: (direction: 'left' | 'right') => void;
}

export type StylusToolType =
	| 'pen'
	| 'eraser'
	| 'brush'
	| 'pencil'
	| 'airbrush'
	| 'mouse'
	| 'lens'
	| 'unknown';

export interface StylusEvent {
	x: number;
	y: number;
	pressure: number;
	tiltX: number;
	tiltY: number;
	distance: number;
	rotation: number;
	slider: number;
	toolType: StylusToolType;
	hardwareId: number;
	serial: number;
}

export interface StylusHandlers {
	/** Restrict strictly to stylus devices (default `true`). */
	stylusOnly?: boolean;
	onProximity?: (event: StylusEvent) => void;
	onDown?: (event: StylusEvent) => void;
	onMotion?: (event: StylusEvent) => void;
	onUp?: (event: StylusEvent) => void;
}

export interface SwipeTrackerEndEvent {
	velocity: number;
	to: number;
}

export interface SwipeTrackerOptions {
	orientation?: 'horizontal' | 'vertical';
	allowMouseDrag?: boolean;
	allowLongSwipes?: boolean;
	reversed?: boolean;
	/** When `true` on horizontal trackers, mirrors swipe direction automatically in RTL layouts. */
	rtlAware?: boolean;
	enabled?: () => boolean;
	/** Reference distance in px for 1.0 progress unit in `GestureDrag` fallback mode. */
	distance?: number;
	/** Snap points for `GestureDrag` fallback projection (default `[0, 1]`). */
	snapPoints?: readonly number[];
	/** Initial progress getter for `GestureDrag` fallback mode (default `() => 0`). */
	getInitialProgress?: () => number;
	onPrepare?: (direction: 'back' | 'forward' | 'none') => void;
	onBegin?: () => void;
	onUpdate: (progress: number) => void;
	onEnd?: (event: SwipeTrackerEndEvent) => void;
}

/** Pure helper classifying `(vx, vy)` into a cardinal swipe direction (or `null` below threshold). */
export function classifySwipe(vx: number, vy: number, minVelocity = 180): SwipeEvent | null {
	const speed = Math.hypot(vx, vy);
	if (speed < minVelocity) return null;
	const direction: SwipeDirection =
		Math.abs(vx) >= Math.abs(vy) ? (vx >= 0 ? 'right' : 'left') : vy >= 0 ? 'down' : 'up';
	return { direction, vx, vy, speed };
}

/**
 * Collects visible, sensitive, mapped, can-focus, focusable descendant widgets in depth-first order.
 */
export function collectFocusableChildren(root: any): any[] {
	const out: any[] = [];
	const visit = (node: any) => {
		if (!node) return;
		if (typeof node.get_visible === 'function' && !node.get_visible()) return;
		if (typeof node.get_sensitive === 'function' && !node.get_sensitive()) return;
		if (typeof node.get_can_focus === 'function' && !node.get_can_focus()) return;
		if (typeof node.get_mapped === 'function' && !node.get_mapped()) return;
		if (node !== root && node.get_focusable?.()) {
			out.push(node);
		}
		let child = node.get_first_child?.();
		while (child) {
			visit(child);
			child = child.get_next_sibling?.();
		}
	};
	visit(root);
	return out;
}

/** Attaches a `Gtk.GestureSwipe` controller detecting directional swipes. */
export function swipe(options: SwipeOptions): GtkAttachment {
	const minVelocity = options.minVelocity ?? 180;
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureSwipe) return;

		const scope = new SignalScope();
		const ctrl = new Gtk.GestureSwipe();
		if (options.touchOnly) ctrl.set_touch_only?.(true);
		scope.connect(ctrl, 'swipe', (_g: any, vx: number, vy: number) => {
			const ev = classifySwipe(vx, vy, minVelocity);
			if (ev) options.onSwipe(ev);
		});
		widget.add_controller(ctrl);
		scope.add(() => safeRemoveController(widget, ctrl));
		return () => scope.dispose();
	});
}

/** Attaches a `Gtk.GestureZoom` controller for touchpad/touchscreen pinch-to-zoom. */
export function pinchZoom(options: PinchZoomOptions): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureZoom) return;

		const scope = new SignalScope();
		const ctrl = new Gtk.GestureZoom();
		let prevScale = 1;

		scope.connect(ctrl, 'begin', () => {
			prevScale = 1;
			options.onBegin?.();
		});
		scope.connect(ctrl, 'scale-changed', (g: any, scale: number) => {
			let cx = 0;
			let cy = 0;
			try {
				const [ok, x, y] = g.get_bounding_box_center();
				if (ok) {
					cx = x;
					cy = y;
				}
			} catch {
				// ignore
			}
			const delta = scale - prevScale;
			prevScale = scale;
			options.onScale({ scale, delta, centerX: cx, centerY: cy });
		});
		scope.connect(ctrl, 'end', () => {
			options.onEnd?.(prevScale);
			prevScale = 1;
		});

		widget.add_controller(ctrl);
		scope.add(() => safeRemoveController(widget, ctrl));
		return () => scope.dispose();
	});
}

/** Attaches a `Gtk.GestureLongPress` controller. */
export function longPress(options: LongPressOptions): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureLongPress) return;

		const scope = new SignalScope();
		const ctrl = new Gtk.GestureLongPress();
		if (options.touchOnly) ctrl.set_touch_only?.(true);
		if (options.button !== undefined) ctrl.set_button?.(options.button);
		if (options.delayFactor !== undefined && 'delay_factor' in ctrl) {
			ctrl.delay_factor = options.delayFactor;
		}
		scope.connect(ctrl, 'pressed', (_g: any, x: number, y: number) => options.onPressed(x, y));
		scope.connect(ctrl, 'cancelled', () => options.onCancelled?.());

		widget.add_controller(ctrl);
		scope.add(() => safeRemoveController(widget, ctrl));
		return () => scope.dispose();
	});
}

/** Attaches a lightweight `Gtk.GestureDrag` for 1D/2D panning, scrubbers, or split-pane dividers. */
export function pan(options: PanOptions): GtkAttachment {
	const axis = options.axis ?? 'both';
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureDrag) return;

		const scope = new SignalScope();
		const ctrl = new Gtk.GestureDrag();
		ctrl.set_button?.(options.button ?? 1);
		if (options.capture) {
			ctrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
		}

		let startX = 0;
		let startY = 0;
		let lastDx = 0;
		let lastDy = 0;

		scope.connect(ctrl, 'drag-begin', (g: any, sx: number, sy: number) => {
			startX = sx;
			startY = sy;
			lastDx = 0;
			lastDy = 0;
			if (options.claimOnStart) g.set_state?.(Gtk.EventSequenceState.CLAIMED);
			options.onStart?.(sx, sy);
		});

		scope.connect(ctrl, 'drag-update', (_g: any, rawDx: number, rawDy: number) => {
			const dx = axis === 'y' ? 0 : rawDx;
			const dy = axis === 'x' ? 0 : rawDy;
			lastDx = dx;
			lastDy = dy;
			options.onMove?.({ startX, startY, dx, dy, x: startX + dx, y: startY + dy });
		});

		scope.connect(ctrl, 'drag-end', (_g: any, rawDx: number, rawDy: number) => {
			const dx = axis === 'y' ? 0 : rawDx ?? lastDx;
			const dy = axis === 'x' ? 0 : rawDy ?? lastDy;
			options.onEnd?.({ startX, startY, dx, dy, x: startX + dx, y: startY + dy });
		});

		scope.connect(ctrl, 'cancel', () => options.onCancel?.());

		widget.add_controller(ctrl);
		scope.add(() => safeRemoveController(widget, ctrl));
		return () => scope.dispose();
	});
}

/**
 * Debounced hover-intent attachment (`Gtk.EventControllerMotion`).
 * Avoids jittery previews/tooltips when moving quickly across dense UI bars.
 */
export function hoverIntent(options: HoverIntentOptions): GtkAttachment {
	const enterDelay = Math.max(0, options.enterDelayMs ?? 120);
	const leaveDelay = Math.max(0, options.leaveDelayMs ?? 80);

	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.EventControllerMotion) return;

		const scope = new SignalScope();
		const ctrl = new Gtk.EventControllerMotion();
		let cancelEnter: (() => void) | null = null;
		let cancelLeave: (() => void) | null = null;
		let active = false;

		const clearTimers = () => {
			cancelEnter?.();
			cancelEnter = null;
			cancelLeave?.();
			cancelLeave = null;
		};

		scope.connect(ctrl, 'enter', () => {
			cancelLeave?.();
			cancelLeave = null;
			if (active) return;
			const fire = () => {
				cancelEnter = null;
				if (active) return;
				active = true;
				if (options.hoverClass) widget.add_css_class?.(options.hoverClass);
				options.onEnter?.();
			};
			if (enterDelay === 0) fire();
			else cancelEnter = scope.timeout(enterDelay, fire);
		});

		scope.connect(ctrl, 'leave', () => {
			cancelEnter?.();
			cancelEnter = null;
			if (!active) return;
			const fire = () => {
				cancelLeave = null;
				if (!active) return;
				active = false;
				if (options.hoverClass) widget.remove_css_class?.(options.hoverClass);
				options.onLeave?.();
			};
			if (leaveDelay === 0) fire();
			else cancelLeave = scope.timeout(leaveDelay, fire);
		});

		widget.add_controller(ctrl);
		scope.add(() => {
			clearTimers();
			if (active && options.hoverClass) widget.remove_css_class?.(options.hoverClass);
			safeRemoveController(widget, ctrl);
		});
		return () => scope.dispose();
	});
}

/**
 * Fires `onClickOutside` when a primary click lands outside the attached widget's bounds
 * inside its root window. Ideal for custom overlays, floating pickers, and popouts.
 */
export function clickOutside(options: ClickOutsideOptions): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureClick) return;

		const scope = new SignalScope();
		let rootScope: SignalScope | null = null;
		let attachedRoot: any = null;

		const unbindRoot = () => {
			rootScope?.dispose();
			rootScope = null;
			attachedRoot = null;
		};

		const bindToRoot = () => {
			const root = widget.get_root?.();
			if (!root || root === attachedRoot) return;
			unbindRoot();
			attachedRoot = root;
			const rs = new SignalScope();
			rootScope = rs;

			const clickCtrl = new Gtk.GestureClick();
			clickCtrl.set_button?.(1);
			clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			rs.connect(clickCtrl, 'pressed', (_g: any, _n: number, x: number, y: number) => {
				if (options.enabled && !options.enabled()) return;
				if (!widget.get_mapped?.()) return;
				try {
					const [ok, rect] = widget.compute_bounds(root);
					if (!ok || !rect) return;
					const rx = rect.origin?.x ?? 0;
					const ry = rect.origin?.y ?? 0;
					const rw = rect.size?.width ?? 0;
					const rh = rect.size?.height ?? 0;
					if (x < rx || x > rx + rw || y < ry || y > ry + rh) {
						options.onClickOutside();
					}
				} catch {
					// ignore
				}
			});
			root.add_controller?.(clickCtrl);
			rs.add(() => safeRemoveController(root, clickCtrl));
		};

		scope.connect(widget, 'map', bindToRoot);
		scope.connect(widget, 'unmap', unbindRoot);
		if (widget.get_mapped?.()) bindToRoot();

		return () => {
			unbindRoot();
			scope.dispose();
		};
	});
}

/** Module-level stack of active nested focus traps (only top-of-stack intercepts Tab/Escape). */
const activeFocusTrapStack: symbol[] = [];

/**
 * Traps `Tab` / `Shift+Tab` keyboard focus inside a modal/overlay container and optionally
 * restores focus to the previously focused widget upon unmount. Supports nested traps cleanly.
 */
export function focusTrap(options: FocusTrapOptions = {}): GtkAttachment {
	const autoFocus = options.autoFocus ?? true;
	const restoreFocus = options.restoreFocus ?? true;
	const isActive = (): boolean =>
		typeof options.active === 'function'
			? Boolean(options.active())
			: options.active !== undefined
				? Boolean(options.active)
				: true;

	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gtk?.EventControllerKey || !Gdk) return;

		const scope = new SignalScope();
		const trapToken = Symbol('focusTrap');
		let prevFocus: any = null;

		const pushTrap = () => {
			if (!isActive()) return;
			const idx = activeFocusTrapStack.lastIndexOf(trapToken);
			if (idx !== -1) activeFocusTrapStack.splice(idx, 1);
			activeFocusTrapStack.push(trapToken);
			prevFocus = widget.get_root?.()?.get_focus?.() ?? prevFocus;
		};

		const popTrap = () => {
			const idx = activeFocusTrapStack.lastIndexOf(trapToken);
			if (idx !== -1) activeFocusTrapStack.splice(idx, 1);
		};

		const restorePrevFocus = () => {
			if (!restoreFocus || !prevFocus || typeof prevFocus.grab_focus !== 'function') return;
			const target = prevFocus;
			prevFocus = null;
			const canRestore =
				typeof target.get_mapped !== 'function' || Boolean(target.get_mapped());
			if (canRestore) {
				try {
					target.grab_focus();
				} catch {
					// ignore if previously focused widget was destroyed
				}
			}
		};

		const isTopTrap = () =>
			isActive() &&
			(activeFocusTrapStack.length === 0 ||
				activeFocusTrapStack[activeFocusTrapStack.length - 1] === trapToken);

		// Capture phase strictly for Tab cycling; Bubble phase for Escape so child subpages,
		// search entries, and edit modes handle Escape before dismissing the outer dialog/popover.
		const tabCtrl = new Gtk.EventControllerKey();
		tabCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
		scope.connect(tabCtrl, 'key-pressed', (_c: any, keyval: number, _kc: number, state: number) => {
			if (!isTopTrap()) return false;
			if (keyval !== Gdk.KEY_Tab && keyval !== Gdk.KEY_ISO_Left_Tab) return false;

			const items = collectFocusableChildren(widget);
			if (items.length === 0) return true;

			const backwards =
				keyval === Gdk.KEY_ISO_Left_Tab || Boolean(state & Gdk.ModifierType.SHIFT_MASK);
			const current = widget.get_root?.()?.get_focus?.();
			const idx = items.indexOf(current);
			const nextIdx =
				idx < 0
					? backwards
						? items.length - 1
						: 0
					: (idx + (backwards ? -1 : 1) + items.length) % items.length;
			items[nextIdx]?.grab_focus?.();
			return true;
		});
		widget.add_controller(tabCtrl);
		scope.add(() => safeRemoveController(widget, tabCtrl));

		if (options.onEscape) {
			const escCtrl = new Gtk.EventControllerKey();
			escCtrl.set_propagation_phase?.(Gtk.PropagationPhase.BUBBLE);
			scope.connect(escCtrl, 'key-pressed', (_c: any, keyval: number) => {
				if (!isTopTrap()) return false;
				if (keyval === Gdk.KEY_Escape) {
					options.onEscape?.();
					return true;
				}
				return false;
			});
			widget.add_controller(escCtrl);
			scope.add(() => safeRemoveController(widget, escCtrl));
		}

		const focusFirst = () => {
			if (!autoFocus || !isTopTrap()) return;
			const items = collectFocusableChildren(widget);
			if (items.length > 0) {
				items[0]?.grab_focus?.();
			}
		};

		const onMap = () => {
			pushTrap();
			if (autoFocus) {
				queueMicrotask(focusFirst);
			}
		};
		const onUnmap = () => {
			popTrap();
			restorePrevFocus();
		};

		scope.connect(widget, 'map', onMap);
		scope.connect(widget, 'unmap', onUnmap);
		scope.add(popTrap);

		// For headless/mock widgets without `get_mapped` or already-mapped widgets
		const hasMappedApi = typeof widget.get_mapped === 'function';
		if (!hasMappedApi || widget.get_mapped()) {
			pushTrap();
			if (autoFocus) focusFirst();
		}

		return () => {
			scope.dispose();
			restorePrevFocus();
		};
	});
}

/**
 * Arrow-key (`Home`/`End`/`Arrows`) keyboard navigation across focusable items inside toolbars,
 * tab bars, and grids. Maintains true WAI-ARIA roving tabindex (`set_focusable(i === activeIdx)`)
 * so `Tab` stops only on the active item, and mirrors `Left`/`Right` in RTL layouts.
 */
export function rovingTabIndex(options: RovingTabIndexOptions = {}): GtkAttachment {
	const orientation = options.orientation ?? 'horizontal';
	const wrap = options.wrap ?? true;

	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gtk?.EventControllerKey || !Gdk) return;

		const scope = new SignalScope();
		const managedItems = new WeakSet<object>();
		let activeIdx = 0;

		const collectRovingItems = (): any[] => {
			const out: any[] = [];
			const visit = (node: any) => {
				if (!node) return;
				if (typeof node.get_visible === 'function' && !node.get_visible()) return;
				if (typeof node.get_sensitive === 'function' && !node.get_sensitive()) return;
				if (typeof node.get_can_focus === 'function' && !node.get_can_focus()) return;
				if (typeof node.get_mapped === 'function' && !node.get_mapped()) return;
				if (node !== widget && (node.get_focusable?.() || managedItems.has(node))) {
					managedItems.add(node);
					out.push(node);
				}
				let child = node.get_first_child?.();
				while (child) {
					visit(child);
					child = child.get_next_sibling?.();
				}
			};
			visit(widget);
			return out;
		};

		const syncFocusable = (items: any[], nextActive: number) => {
			if (items.length === 0) return;
			activeIdx = Math.max(0, Math.min(items.length - 1, nextActive));
			for (let i = 0; i < items.length; i++) {
				try {
					items[i].set_focusable?.(i === activeIdx);
				} catch {
					// ignore
				}
			}
		};

		const initRoving = () => {
			const items = collectRovingItems();
			if (items.length === 0) return;
			const current = widget.get_root?.()?.get_focus?.();
			const focusedIdx = items.indexOf(current);
			syncFocusable(items, focusedIdx >= 0 ? focusedIdx : activeIdx);
		};

		const keyCtrl = new Gtk.EventControllerKey();
		scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number) => {
			const items = collectRovingItems();
			if (items.length === 0) return false;

			const current = widget.get_root?.()?.get_focus?.();
			const idx = items.indexOf(current);
			if (idx < 0) return false;

			const allowH = orientation === 'horizontal' || orientation === 'both';
			const allowV = orientation === 'vertical' || orientation === 'both';
			const isRtl =
				Gtk?.TextDirection?.RTL !== undefined &&
				widget.get_direction?.() === Gtk.TextDirection.RTL;
			const nextHKey = isRtl ? Gdk.KEY_Left : Gdk.KEY_Right;
			const prevHKey = isRtl ? Gdk.KEY_Right : Gdk.KEY_Left;

			let nextIdx: number | null = null;
			if ((allowH && keyval === nextHKey) || (allowV && keyval === Gdk.KEY_Down)) {
				nextIdx = wrap ? (idx + 1) % items.length : Math.min(items.length - 1, idx + 1);
			} else if ((allowH && keyval === prevHKey) || (allowV && keyval === Gdk.KEY_Up)) {
				nextIdx = wrap ? (idx - 1 + items.length) % items.length : Math.max(0, idx - 1);
			} else if (keyval === Gdk.KEY_Home) {
				nextIdx = 0;
			} else if (keyval === Gdk.KEY_End) {
				nextIdx = items.length - 1;
			} else if (
				(keyval === Gdk.KEY_Return || keyval === Gdk.KEY_space) &&
				options.onActivate
			) {
				options.onActivate(items[idx], idx);
				return true;
			}

			if (nextIdx !== null && nextIdx !== idx) {
				syncFocusable(items, nextIdx);
				items[nextIdx]?.grab_focus?.();
				return true;
			}
			return false;
		});

		// Clicking a non-active roving item makes it the active tab stop
		if (Gtk?.GestureClick && typeof widget.add_controller === 'function') {
			const clickCtrl = new Gtk.GestureClick({ button: 1 });
			if (Gtk.PropagationPhase?.CAPTURE !== undefined) {
				clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			}
			scope.connect(clickCtrl, 'pressed', (_g: any, _n: number, x: number, y: number) => {
				if (typeof widget.pick !== 'function') return;
				const items = collectRovingItems();
				if (items.length === 0) return;
				try {
					let cur = widget.pick(x, y, Gtk.PickFlags?.DEFAULT ?? 0);
					while (cur && cur !== widget) {
						const idx = items.indexOf(cur);
						if (idx >= 0) {
							syncFocusable(items, idx);
							break;
						}
						cur = cur.get_parent?.();
					}
				} catch {
					// ignore
				}
			});
			widget.add_controller(clickCtrl);
			scope.add(() => safeRemoveController(widget, clickCtrl));
		}

		widget.add_controller(keyCtrl);
		scope.add(() => safeRemoveController(widget, keyCtrl));
		scope.connect(widget, 'map', initRoving);
		if (widget.get_mapped?.()) initRoving();

		return () => {
			// Restore focusable state on managed items before detaching
			const items = collectRovingItems();
			for (const item of items) {
				try {
					item.set_focusable?.(true);
				} catch {
					// ignore
				}
			}
			scope.dispose();
		};
	});
}

// ============================================================================
// GPU-accelerated Gtk.LayoutManager + Gsk.Transform.translate() swipe driver
// (ZERO Gtk.CssProvider.load_from_string(), ZERO widget.queue_allocate()!)
// ============================================================================

let cachedSwipeBoxLayoutClass: any = null;
let cachedSwipeBinLayoutClass: any = null;
let cachedSwipeGenericLayoutClass: any = null;

function applySwipeChildOffsets(
	Gtk: any,
	Gsk: any,
	Graphene: any,
	parent: any,
	offsets: Map<any, number>
): void {
	for (const [child, dx] of offsets) {
		if (Math.abs(dx) < 0.01) continue;
		if (child.get_parent?.() !== parent || !child.should_layout?.()) continue;
		try {
			const [ok, rect] = child.compute_bounds(parent);
			if (!ok || !rect) continue;
			const isRtl =
				Gtk?.TextDirection?.RTL !== undefined &&
				child.get_direction?.() === Gtk.TextDirection.RTL;
			const ms = child.get_margin_start?.() ?? 0;
			const me = child.get_margin_end?.() ?? 0;
			const mt = child.get_margin_top?.() ?? 0;
			const mb = child.get_margin_bottom?.() ?? 0;
			const leftMargin = isRtl ? me : ms;
			const w = Math.max(1, Math.round(rect.size.width + ms + me));
			const h = Math.max(1, Math.round(rect.size.height + mt + mb));
			const tr = new Gsk.Transform().translate(
				new Graphene.Point({
					x: rect.origin.x - leftMargin + dx,
					y: rect.origin.y - mt
				})
			);
			child.allocate(w, h, -1, tr);
		} catch {
			// ignore if child was detached mid-allocation
		}
	}
}

function getSwipeBoxLayoutClass(): any {
	if (cachedSwipeBoxLayoutClass) return cachedSwipeBoxLayoutClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk?.BoxLayout || !GObject || !Gsk || !Graphene) return null;

	cachedSwipeBoxLayoutClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsSwipeBoxLayout' },
		class SvelteGjsSwipeBoxLayout extends Gtk.BoxLayout {
			_offsets = new Map<any, number>();

			vfunc_allocate(widget: any, width: number, height: number, baseline: number) {
				super.vfunc_allocate(widget, width, height, baseline);
				applySwipeChildOffsets(Gtk, Gsk, Graphene, widget, this._offsets);
			}
		}
	);
	return cachedSwipeBoxLayoutClass;
}

function getSwipeBinLayoutClass(): any {
	if (cachedSwipeBinLayoutClass) return cachedSwipeBinLayoutClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk?.BinLayout || !GObject || !Gsk || !Graphene) return null;

	cachedSwipeBinLayoutClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsSwipeBinLayout' },
		class SvelteGjsSwipeBinLayout extends Gtk.BinLayout {
			_offsets = new Map<any, number>();

			vfunc_allocate(widget: any, width: number, height: number, baseline: number) {
				super.vfunc_allocate(widget, width, height, baseline);
				applySwipeChildOffsets(Gtk, Gsk, Graphene, widget, this._offsets);
			}
		}
	);
	return cachedSwipeBinLayoutClass;
}

function getSwipeGenericLayoutClass(): any {
	if (cachedSwipeGenericLayoutClass) return cachedSwipeGenericLayoutClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk?.LayoutManager || !GObject || !Gsk || !Graphene) return null;

	cachedSwipeGenericLayoutClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsSwipeGenericLayout' },
		class SvelteGjsSwipeGenericLayout extends Gtk.LayoutManager {
			_inner: any = null;
			_requestMode: any = null;
			_offsets = new Map<any, number>();

			vfunc_get_request_mode() {
				return this._requestMode ?? Gtk.SizeRequestMode?.CONSTANT_SIZE ?? 0;
			}

			vfunc_measure(widget: any, orientation: any, forSize: number) {
				if (this._inner) {
					return this._inner.measure(widget, orientation, forSize);
				}
				return [0, 0, -1, -1];
			}

			vfunc_allocate(widget: any, width: number, height: number, baseline: number) {
				if (this._inner) {
					this._inner.allocate(widget, width, height, baseline);
				}
				applySwipeChildOffsets(Gtk, Gsk, Graphene, widget, this._offsets);
			}
		}
	);
	return cachedSwipeGenericLayoutClass;
}

interface SwipeParentDriver {
	parent: any;
	origLayout: any;
	swipeLayout: any;
	kind: 'box' | 'bin' | 'generic';
}

const swipeDriversByParent = new WeakMap<object, SwipeParentDriver>();

function setWidgetSwipeTranslateX(widget: any, offsetX: number): void {
	const parent = widget?.get_parent?.();
	if (!parent || typeof parent.set_layout_manager !== 'function') return;

	const Gtk = getGI('Gtk', '4.0');
	const existing = swipeDriversByParent.get(parent);

	if (Math.abs(offsetX) < 0.01) {
		if (!existing) return;
		existing.swipeLayout._offsets.delete(widget);
		if (existing.swipeLayout._offsets.size === 0) {
			swipeDriversByParent.delete(parent);
			try {
				if (existing.kind === 'box' && existing.origLayout) {
					existing.origLayout.set_orientation?.(existing.swipeLayout.get_orientation());
					existing.origLayout.set_spacing?.(existing.swipeLayout.get_spacing());
					existing.origLayout.set_homogeneous?.(existing.swipeLayout.get_homogeneous());
					existing.origLayout.set_baseline_position?.(existing.swipeLayout.get_baseline_position());
				}
				if (existing.kind === 'generic') {
					existing.swipeLayout._inner = null;
				}
				if (parent.get_layout_manager?.() === existing.swipeLayout) {
					parent.set_layout_manager(existing.origLayout);
				}
			} catch {
				// parent may already be disposed
			}
		} else {
			existing.swipeLayout.layout_changed?.();
		}
		return;
	}

	let driver = existing;
	if (!driver) {
		const origLayout = parent.get_layout_manager?.();
		if (!origLayout) return;

		let swipeLayout: any = null;
		let kind: 'box' | 'bin' | 'generic' = 'generic';

		if (Gtk?.BoxLayout && origLayout instanceof Gtk.BoxLayout) {
			const Cls = getSwipeBoxLayoutClass();
			if (Cls) {
				swipeLayout = new Cls({
					orientation: origLayout.get_orientation(),
					spacing: origLayout.get_spacing(),
					homogeneous: origLayout.get_homogeneous(),
					baseline_position: origLayout.get_baseline_position()
				});
				const bChild = origLayout.get_baseline_child?.();
				if (typeof bChild === 'number' && bChild >= 0) {
					swipeLayout.set_baseline_child?.(bChild);
				}
				kind = 'box';
			}
		} else if (Gtk?.BinLayout && origLayout instanceof Gtk.BinLayout) {
			const Cls = getSwipeBinLayoutClass();
			if (Cls) {
				swipeLayout = new Cls();
				kind = 'bin';
			}
		} else {
			const Cls = getSwipeGenericLayoutClass();
			if (Cls) {
				swipeLayout = new Cls();
				swipeLayout._requestMode =
					typeof origLayout.get_request_mode === 'function'
						? origLayout.get_request_mode()
						: (Gtk?.SizeRequestMode?.CONSTANT_SIZE ?? 0);
				swipeLayout._inner = origLayout;
				kind = 'generic';
			}
		}

		if (!swipeLayout) return;
		driver = { parent, origLayout, swipeLayout, kind };
		swipeDriversByParent.set(parent, driver);
		parent.set_layout_manager(swipeLayout);
	}

	driver.swipeLayout._offsets.set(widget, offsetX);
	driver.swipeLayout.layout_changed?.();
}

/**
 * Physical, spring-driven horizontal swipe-to-dismiss attachment for notification cards,
 * toasts, and dismissible list items (`svelte-gjs/gestures`).
 *
 * - Tracks pointer deltas in **stationary root/surface coordinates** so translating the widget
 *   NEVER feeds back into `Gtk.GestureDrag` (zero jitter).
 * - Translates via a lightweight **`Gtk.LayoutManager` + `Gsk.Transform.translate()`**
 *   (ZERO `Gtk.CssProvider.load_from_string()`, ZERO `widget.queue_allocate()`, ZERO display restyles).
 * - Never interferes with vertical scrolling, clicks, or typing in `<entry>` widgets:
 *   claims the pointer sequence only after horizontal motion exceeds `10px` and dominates vertical motion.
 */
export function swipeToDismiss(options: SwipeToDismissOptions): GtkAttachment {
	const dirMode = options.direction ?? 'both';
	const threshold = options.threshold ?? 88;
	const velocityThreshold = options.velocityThreshold ?? 380;
	const configuredMaxOffset = options.maxOffset ?? 0;

	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const GLib = getGI('GLib', '2.0');
		const Graphene = getGI('Graphene', '1.0');
		if (!Gtk?.GestureDrag) return;

		const scope = new SignalScope();
		const drag = new Gtk.GestureDrag();
		drag.set_button?.(1);
		if (Gtk.PropagationPhase?.CAPTURE !== undefined) {
			drag.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
		}

		let locked = false;
		let ignored = false;
		let dismissed = false;
		let dragOriginX = 0;
		let dragOriginY = 0;
		let dragBaseX = 0;
		let refStartX = 0;
		let refStartY = 0;
		let coordMode: 'surface' | 'root' | 'local' = 'local';
		let lastDx = 0;
		let lastTsMs = 0;
		let velocityX = 0;
		let currentX = 0;
		let currentOpacity = 1;
		let tickId: number | null = null;
		let lastTickUs = 0;
		const spring = { value: 0, velocity: 0 };

		function monotonicNowMs(): number {
			if (typeof GLib?.get_monotonic_time === 'function') {
				return GLib.get_monotonic_time() / 1000;
			}
			return performance.now();
		}

		function getExitDistance(): number {
			const w = Number(widget.get_width?.() ?? 0);
			return Math.max(configuredMaxOffset, w > 0 ? w + 56 : 400, 380);
		}

		function stopSpring() {
			if (tickId !== null) {
				try {
					widget.remove_tick_callback?.(tickId);
				} catch {
					// ignore
				}
				tickId = null;
			}
			lastTickUs = 0;
		}

		function applyVisual(offsetX: number, opacityOverride?: number) {
			const exitDist = getExitDistance();
			const clamped = Math.max(-exitDist, Math.min(exitDist, offsetX));
			currentX = clamped;
			try {
				setWidgetSwipeTranslateX(widget, clamped);
				let fade: number;
				if (opacityOverride !== undefined) {
					fade = Math.max(0, Math.min(1, opacityOverride));
				} else {
					const absX = Math.abs(clamped);
					const deadzone = 36;
					const norm = Math.min(
						1,
						Math.max(0, (absX - deadzone) / Math.max(120, exitDist - deadzone))
					);
					fade = 1 - 0.62 * norm;
				}
				currentOpacity = fade;
				widget.set_opacity?.(fade);
			} catch {
				// ignore
			}
		}

		function resetVisual() {
			stopSpring();
			currentX = 0;
			currentOpacity = 1;
			try {
				setWidgetSwipeTranslateX(widget, 0);
				widget.set_opacity?.(1);
			} catch {
				// ignore
			}
		}

		function animateTo(targetX: number, initialVel: number, onDone?: () => void) {
			stopSpring();
			const startX = currentX;
			const startOpacity = currentOpacity;
			const isExit = targetX !== 0;

			if (isReducedMotion() || typeof widget.add_tick_callback !== 'function') {
				if (isExit) {
					applyVisual(targetX, 0);
				} else {
					resetVisual();
				}
				onDone?.();
				return;
			}

			spring.value = startX;
			spring.velocity = initialVel;
			const physics = isExit
				? { stiffness: 320, damping: 32, posEps: 2.0, velEps: 12.0 }
				: springPresets.settle;

			const exitSpan = Math.max(60, Math.abs(targetX - startX));
			let elapsedSec = 0;
			const exitDurationSec = Math.max(
				0.14,
				Math.min(0.24, exitSpan / Math.max(900, Math.abs(initialVel) + 1100))
			);

			lastTickUs = 0;
			tickId = widget.add_tick_callback((_w: any, clock: any) => {
				const nowUs =
					clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
				const dt =
					lastTickUs === 0
						? getRefreshRateDt(clock, nowUs, 0)
						: Math.min(0.04, Math.max(0.001, (nowUs - lastTickUs) / 1_000_000));
				lastTickUs = nowUs;

				if (isExit) {
					elapsedSec += dt;
					const t = Math.min(1, elapsedSec / exitDurationSec);
					const eased = 1 - Math.pow(1 - t, 3);
					const nextX = startX + (targetX - startX) * eased;
					const nextOp = startOpacity * (1 - t);
					applyVisual(nextX, nextOp);
					if (t >= 1) {
						tickId = null;
						try {
							widget.set_opacity?.(0);
						} catch {
							// ignore
						}
						onDone?.();
						return GLib?.SOURCE_REMOVE ?? false;
					}
					return GLib?.SOURCE_CONTINUE ?? true;
				}

				const moving = stepSpring(spring, 0, dt, physics);
				applyVisual(spring.value);

				if (!moving) {
					tickId = null;
					resetVisual();
					onDone?.();
					return GLib?.SOURCE_REMOVE ?? false;
				}
				return GLib?.SOURCE_CONTINUE ?? true;
			});
		}

		function getSurfacePoint(g: any): { x: number; y: number } | null {
			try {
				const seq = g?.get_last_updated_sequence?.();
				const ev = g?.get_last_event?.(seq);
				if (ev && typeof ev.get_position === 'function') {
					const res = ev.get_position();
					if (Array.isArray(res) && res[0]) {
						return { x: Number(res[1]), y: Number(res[2]) };
					}
				}
			} catch {
				// ignore
			}
			return null;
		}

		function toRootPoint(localX: number, localY: number): { x: number; y: number } | null {
			const root = widget.get_root?.();
			if (!root || !Graphene?.Point || typeof widget.compute_point !== 'function') return null;
			try {
				const res = widget.compute_point(root, new Graphene.Point({ x: localX, y: localY }));
				if (Array.isArray(res) && res[0] && res[1]) {
					return { x: res[1].x, y: res[1].y };
				}
			} catch {
				// ignore
			}
			return null;
		}

		function isEditableAt(x: number, y: number): boolean {
			if (typeof widget.pick !== 'function') return false;
			try {
				let cur = widget.pick(x, y, Gtk.PickFlags?.DEFAULT ?? 0);
				while (cur && cur !== widget) {
					if (
						(Gtk.Entry && cur instanceof Gtk.Entry) ||
						(Gtk.SearchEntry && cur instanceof Gtk.SearchEntry) ||
						(Gtk.TextView && cur instanceof Gtk.TextView) ||
						(Gtk.Scale && cur instanceof Gtk.Scale)
					) {
						return true;
					}
					cur = cur.get_parent?.();
				}
			} catch {
				// ignore
			}
			return false;
		}

		function mapDirection(dx: number): number {
			if (dirMode === 'right') {
				return dx >= 0 ? dx : rubberBand(dx, 24, 0.45);
			}
			if (dirMode === 'left') {
				return dx <= 0 ? dx : rubberBand(dx, 24, 0.45);
			}
			return dx;
		}

		function isAllowedDirection(dx: number): boolean {
			if (dirMode === 'right') return dx > 0;
			if (dirMode === 'left') return dx < 0;
			return dx !== 0;
		}

		scope.connect(drag, 'drag-begin', (g: any, sx: number, sy: number) => {
			if (dismissed || (options.enabled && !options.enabled())) {
				ignored = true;
				return;
			}
			stopSpring();
			locked = false;
			ignored = isEditableAt(sx, sy);
			if (!ignored) {
				dragOriginX = sx;
				dragOriginY = sy;
				dragBaseX = currentX;
				const surfPt = getSurfacePoint(g);
				if (surfPt) {
					refStartX = surfPt.x;
					refStartY = surfPt.y;
					coordMode = 'surface';
				} else {
					const rootPt = toRootPoint(sx, sy);
					if (rootPt) {
						refStartX = rootPt.x;
						refStartY = rootPt.y;
						coordMode = 'root';
					} else {
						coordMode = 'local';
					}
				}
				lastDx = currentX;
				velocityX = 0;
				lastTsMs = monotonicNowMs();
			}
		});

		scope.connect(drag, 'drag-update', (g: any, dx: number, dy: number) => {
			if (ignored || dismissed) return;

			let rawDx = dx;
			let rawDy = dy;
			if (coordMode === 'surface') {
				const pt = getSurfacePoint(g);
				if (pt) {
					rawDx = pt.x - refStartX;
					rawDy = pt.y - refStartY;
				}
			} else if (coordMode === 'root') {
				const pt = toRootPoint(dragOriginX + dx, dragOriginY + dy);
				if (pt) {
					rawDx = pt.x - refStartX;
					rawDy = pt.y - refStartY;
				}
			}

			const trueDx = dragBaseX + rawDx;
			const allowedDx = mapDirection(trueDx);
			if (!locked) {
				if (Math.abs(rawDy) > 14 && Math.abs(rawDy) > Math.abs(rawDx)) {
					ignored = true;
					return;
				}
				if (Math.abs(rawDx) >= 10 && Math.abs(rawDx) > Math.abs(rawDy) * 1.35) {
					locked = true;
					if (Gtk.EventSequenceState?.CLAIMED !== undefined) {
						g.set_state?.(Gtk.EventSequenceState.CLAIMED);
					}
					options.onSwipeState?.(true);
				} else {
					return;
				}
			}
			if (Math.abs(allowedDx - currentX) < 0.25) return;

			const nowMs = monotonicNowMs();
			const dtSec = Math.max(0.008, (nowMs - lastTsMs) / 1000);
			const instVel = (allowedDx - lastDx) / dtSec;
			velocityX = velocityX * 0.45 + instVel * 0.55;
			lastDx = allowedDx;
			lastTsMs = nowMs;
			applyVisual(allowedDx);
		});

		const finishDrag = (cancelled: boolean) => {
			if (!locked || dismissed) {
				locked = false;
				return;
			}
			locked = false;
			options.onSwipeState?.(false);

			const canDismissDir = isAllowedDirection(currentX);
			const absX = Math.abs(currentX);
			const fastFling =
				!cancelled &&
				canDismissDir &&
				absX >= 32 &&
				Math.abs(velocityX) >= velocityThreshold &&
				Math.sign(velocityX) === Math.sign(currentX);
			const shouldDismiss = !cancelled && canDismissDir && (absX >= threshold || fastFling);

			if (shouldDismiss) {
				dismissed = true;
				const dir: 'left' | 'right' = currentX >= 0 ? 'right' : 'left';
				const exitDist = getExitDistance();
				const exitX = dir === 'right' ? exitDist : -exitDist;
				animateTo(exitX, velocityX, () => options.onDismiss(dir));
			} else {
				animateTo(0, velocityX * 0.35);
			}
		};

		scope.connect(drag, 'drag-end', () => finishDrag(false));
		scope.connect(drag, 'cancel', () => finishDrag(true));
		scope.connect(widget, 'unmap', () => {
			if (!dismissed) resetVisual();
			else stopSpring();
		});

		widget.add_controller(drag);
		scope.add(() => {
			resetVisual();
			safeRemoveController(widget, drag);
		});

		return () => scope.dispose();
	});
}

// ============================================================================
// Stylus / Graphics Tablet Attachment (`Gtk.GestureStylus`)
// ============================================================================

function mapStylusToolType(Gdk: any, tool: any): StylusToolType {
	if (!tool || typeof tool.get_tool_type !== 'function') return 'unknown';
	const tt = tool.get_tool_type();
	const DT = Gdk?.DeviceToolType;
	if (!DT) return 'unknown';
	switch (tt) {
		case DT.PEN:
			return 'pen';
		case DT.ERASER:
			return 'eraser';
		case DT.BRUSH:
			return 'brush';
		case DT.PENCIL:
			return 'pencil';
		case DT.AIRBRUSH:
			return 'airbrush';
		case DT.MOUSE:
			return 'mouse';
		case DT.LENS:
			return 'lens';
		default:
			return 'unknown';
	}
}

function readStylusAxis(ctrl: any, axisEnum: any, fallback = 0): number {
	if (axisEnum === undefined || typeof ctrl.get_axis !== 'function') return fallback;
	try {
		const res = ctrl.get_axis(axisEnum);
		if (Array.isArray(res) && res[0]) return Number(res[1]);
	} catch {
		// ignore
	}
	return fallback;
}

/**
 * Attaches a `Gtk.GestureStylus` controller delivering high-precision pressure, tilt,
 * distance, rotation, and tool-type (`pen`, `eraser`, `brush`, ...) events.
 */
export function stylus(handlers: StylusHandlers): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gtk?.GestureStylus) return;

		const scope = new SignalScope();
		const ctrl = new Gtk.GestureStylus();
		if (handlers.stylusOnly !== undefined && typeof ctrl.set_stylus_only === 'function') {
			ctrl.set_stylus_only(Boolean(handlers.stylusOnly));
		}

		const buildEvent = (x: number, y: number): StylusEvent => {
			const AU = Gdk?.AxisUse;
			const tool = ctrl.get_device_tool?.() ?? null;
			return {
				x,
				y,
				pressure: readStylusAxis(ctrl, AU?.PRESSURE, 0),
				tiltX: readStylusAxis(ctrl, AU?.XTILT, 0),
				tiltY: readStylusAxis(ctrl, AU?.YTILT, 0),
				distance: readStylusAxis(ctrl, AU?.DISTANCE, 0),
				rotation: readStylusAxis(ctrl, AU?.ROTATION, 0),
				slider: readStylusAxis(ctrl, AU?.SLIDER, 0),
				toolType: mapStylusToolType(Gdk, tool),
				hardwareId: Number(tool?.get_hardware_id?.() ?? 0),
				serial: Number(tool?.get_serial?.() ?? 0)
			};
		};

		if (handlers.onProximity) {
			scope.connect(ctrl, 'proximity', (_g: any, x: number, y: number) => {
				handlers.onProximity?.(buildEvent(x, y));
			});
		}
		if (handlers.onDown) {
			scope.connect(ctrl, 'down', (_g: any, x: number, y: number) => {
				handlers.onDown?.(buildEvent(x, y));
			});
		}
		if (handlers.onMotion) {
			scope.connect(ctrl, 'motion', (_g: any, x: number, y: number) => {
				handlers.onMotion?.(buildEvent(x, y));
			});
		}
		if (handlers.onUp) {
			scope.connect(ctrl, 'up', (_g: any, x: number, y: number) => {
				handlers.onUp?.(buildEvent(x, y));
			});
		}

		widget.add_controller(ctrl);
		scope.add(() => safeRemoveController(widget, ctrl));
		return () => scope.dispose();
	});
}

// ============================================================================
// 1:1 Gesture Scrub Wrapper (`Adw.SwipeTracker` + clean `GestureDrag` fallback)
// ============================================================================

/**
 * 1:1 continuous swipe scrub attachment backed by `Adw.SwipeTracker` whenever Libadwaita
 * is loaded and the target widget implements `Adw.Swipeable`, falling back seamlessly to
 * a velocity-projected `Gtk.GestureDrag` tracker on any standard GTK4 widget.
 */
export function swipeTracker(options: SwipeTrackerOptions): GtkAttachment {
	const orientation = options.orientation ?? 'horizontal';
	const allowMouseDrag = options.allowMouseDrag ?? true;
	const allowLongSwipes = options.allowLongSwipes ?? false;
	const reversed = options.reversed ?? false;
	const rtlAware = options.rtlAware ?? false;
	const snapPoints = options.snapPoints && options.snapPoints.length > 0 ? options.snapPoints : [0, 1];

	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Adw = getGI('Adw', '1');
		const GLib = getGI('GLib', '2.0');
		const scope = new SignalScope();
		const isEffectivelyReversed = () => {
			if (!rtlAware || orientation !== 'horizontal') return reversed;
			const isRtl =
				Gtk?.TextDirection?.RTL !== undefined &&
				widget.get_direction?.() === Gtk.TextDirection.RTL;
			return isRtl ? !reversed : reversed;
		};

		// Primary path: native Adw.SwipeTracker on Adw.Swipeable widgets
		const canUseAdw =
			Boolean(Adw?.SwipeTracker) &&
			Boolean(Adw?.Swipeable) &&
			(() => {
				try {
					return widget instanceof Adw.Swipeable;
				} catch {
					return false;
				}
			})();

		if (canUseAdw) {
			const tracker = new Adw.SwipeTracker({ swipeable: widget });
			if (Gtk?.Orientation) {
				tracker.orientation =
					orientation === 'vertical' ? Gtk.Orientation.VERTICAL : Gtk.Orientation.HORIZONTAL;
			}
			tracker.allow_mouse_drag = allowMouseDrag;
			tracker.allow_long_swipes = allowLongSwipes;
			tracker.reversed = isEffectivelyReversed();
			if (options.enabled) {
				tracker.enabled = Boolean(options.enabled());
			}

			scope.connect(tracker, 'prepare', (_t: any, direction: number) => {
				const dir =
					direction < 0 ? 'back' : direction > 0 ? 'forward' : ('none' as const);
				options.onPrepare?.(dir);
			});
			scope.connect(tracker, 'begin-swipe', () => {
				options.onBegin?.();
			});
			scope.connect(tracker, 'update-swipe', (_t: any, progress: number) => {
				options.onUpdate(progress);
			});
			scope.connect(tracker, 'end-swipe', (_t: any, velocity: number, to: number) => {
				options.onEnd?.({ velocity, to });
			});

			return () => scope.dispose();
		}

		// Fallback path: 1:1 Gtk.GestureDrag with monotonic velocity tracking & WWDC projection
		if (!Gtk?.GestureDrag) return;
		const drag = new Gtk.GestureDrag();
		drag.set_button?.(allowMouseDrag ? 1 : 0);

		const isHoriz = orientation === 'horizontal';
		const minSnap = Math.min(...snapPoints);
		const maxSnap = Math.max(...snapPoints);

		let active = false;
		let startProgress = 0;
		let currentProgress = 0;
		let lastDelta = 0;
		let lastTsMs = 0;
		let velocityPx = 0;

		const nowMs = () =>
			typeof GLib?.get_monotonic_time === 'function'
				? GLib.get_monotonic_time() / 1000
				: performance.now();

		const getDistance = () => {
			if (options.distance && options.distance > 0) return options.distance;
			const measured = isHoriz ? widget.get_width?.() : widget.get_height?.();
			return Math.max(80, Number(measured) || 300);
		};

		const nearestSnap = (val: number): number => {
			let best = snapPoints[0];
			let bestDiff = Math.abs(val - best);
			for (let i = 1; i < snapPoints.length; i++) {
				const d = Math.abs(val - snapPoints[i]);
				if (d < bestDiff) {
					bestDiff = d;
					best = snapPoints[i];
				}
			}
			return best;
		};

		scope.connect(drag, 'drag-begin', () => {
			if (options.enabled && !options.enabled()) return;
			active = false;
			startProgress = options.getInitialProgress ? options.getInitialProgress() : 0;
			currentProgress = startProgress;
			lastDelta = 0;
			velocityPx = 0;
			lastTsMs = nowMs();
		});

		scope.connect(drag, 'drag-update', (g: any, dx: number, dy: number) => {
			if (options.enabled && !options.enabled()) return;
			const primary = (isHoriz ? dx : dy) * (isEffectivelyReversed() ? -1 : 1);
			const cross = isHoriz ? dy : dx;

			if (!active) {
				if (Math.abs(primary) < 6 || Math.abs(cross) > Math.abs(primary) * 1.2) return;
				active = true;
				g.set_state?.(Gtk.EventSequenceState?.CLAIMED);
				options.onPrepare?.(primary >= 0 ? 'forward' : 'back');
				options.onBegin?.();
			}

			const dist = getDistance();
			const rawProg = startProgress + primary / dist;
			if (rawProg < minSnap) {
				currentProgress = minSnap + rubberBand((rawProg - minSnap) * dist, dist * 0.25) / dist;
			} else if (rawProg > maxSnap) {
				currentProgress = maxSnap + rubberBand((rawProg - maxSnap) * dist, dist * 0.25) / dist;
			} else {
				currentProgress = rawProg;
			}

			const t = nowMs();
			const dt = Math.max(0.008, (t - lastTsMs) / 1000);
			const instVel = (primary - lastDelta) / dt;
			velocityPx = velocityPx * 0.45 + instVel * 0.55;
			lastDelta = primary;
			lastTsMs = t;

			options.onUpdate(currentProgress);
		});

		const finish = (cancelled: boolean) => {
			if (!active) return;
			active = false;
			const dist = getDistance();
			const velUnits = velocityPx / dist;
			if (cancelled) {
				options.onEnd?.({ velocity: 0, to: startProgress });
				return;
			}
			const projectedPx = project(velocityPx, allowLongSwipes ? 0.998 : 0.99);
			const projectedProgress = currentProgress + projectedPx / dist;
			const target = nearestSnap(projectedProgress);
			options.onEnd?.({ velocity: velUnits, to: target });
		};

		scope.connect(drag, 'drag-end', () => finish(false));
		scope.connect(drag, 'cancel', () => finish(true));

		widget.add_controller(drag);
		scope.add(() => safeRemoveController(widget, drag));
		return () => scope.dispose();
	});
}
