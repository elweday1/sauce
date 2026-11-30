/**
 * Reusable GTK4 pointer & touch gesture attachments for `shell`:
 *  - `middleClick(fn)` — middle mouse button (button 2) click in CAPTURE phase
 *  - `horizontalSwipe({ onLeft, onRight, threshold })` — touch/trackpad horizontal swipe
 *  - `verticalSwipeDown({ onSwipeDown, threshold })` — pull-down from top bar for tablet ergonomics
 */

import { getGI, setup } from 'svelte-gjs';

export function middleClick(handler: () => void) {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureClick || !widget?.add_controller) return;
		const gesture = new Gtk.GestureClick();
		gesture.set_button(2);
		gesture.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
		const id = gesture.connect('pressed', (g: any) => {
			g.set_state?.(Gtk.EventSequenceState?.CLAIMED ?? 1);
			handler();
		});
		widget.add_controller(gesture);
		return () => {
			try {
				gesture.disconnect(id);
				widget.remove_controller(gesture);
			} catch {
				// ignore
			}
		};
	});
}

export function horizontalSwipe(opts: {
	onLeft?: () => void;
	onRight?: () => void;
	thresholdPx?: number;
}) {
	const threshold = opts.thresholdPx ?? 48;
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureDrag || !widget?.add_controller) return;
		const drag = new Gtk.GestureDrag();
		drag.set_touch_only?.(true);
		let fired = false;
		const idBegin = drag.connect('drag-begin', () => {
			fired = false;
		});
		const idEnd = drag.connect('drag-end', (_g: any, dx: number, dy: number) => {
			if (fired) return;
			if (Math.abs(dx) >= threshold && Math.abs(dx) > Math.abs(dy) * 1.35) {
				fired = true;
				if (dx < 0) opts.onLeft?.();
				else opts.onRight?.();
			}
		});
		widget.add_controller(drag);
		return () => {
			try {
				drag.disconnect(idBegin);
				drag.disconnect(idEnd);
				widget.remove_controller(drag);
			} catch {
				// ignore
			}
		};
	});
}

export function barSwipeDown(opts: {
	onZone: (zone: 'left' | 'center' | 'right') => void;
	thresholdPx?: number;
}) {
	const threshold = opts.thresholdPx ?? 28;
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureDrag || !widget?.add_controller) return;
		const drag = new Gtk.GestureDrag();
		drag.set_touch_only?.(true);
		let startX = 0;
		const idBegin = drag.connect('drag-begin', (_g: any, sx: number) => {
			startX = sx;
		});
		const idEnd = drag.connect('drag-end', (_g: any, dx: number, dy: number) => {
			if (dy >= threshold && dy > Math.abs(dx) * 1.2) {
				const w = Math.max(1, widget.get_width?.() ?? 1280);
				const ratio = startX / w;
				if (ratio < 0.32) opts.onZone('left');
				else if (ratio > 0.68) opts.onZone('right');
				else opts.onZone('center');
			}
		});
		widget.add_controller(drag);
		return () => {
			try {
				drag.disconnect(idBegin);
				drag.disconnect(idEnd);
				widget.remove_controller(drag);
			} catch {
				// ignore
			}
		};
	});
}

export function longPress(handler: () => void, delayMs = 450) {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureLongPress || !widget?.add_controller) return;
		const lp = new Gtk.GestureLongPress();
		lp.set_touch_only?.(true);
		lp.set_delay_factor?.(Math.max(0.5, Math.min(2.0, delayMs / 500)));
		const id = lp.connect('pressed', (g: any) => {
			g.set_state?.(Gtk.EventSequenceState?.CLAIMED ?? 1);
			handler();
		});
		widget.add_controller(lp);
		return () => {
			try {
				lp.disconnect(id);
				widget.remove_controller(lp);
			} catch {
				// ignore
			}
		};
	});
}
