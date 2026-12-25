import {
	animateMount,
	animatePopover,
	animateWidgetExit,
	clearWidgetChildOffset,
	createToastController,
	createWidgetAnimator,
	cubicBezier,
	easings,
	elasticTabIndicator,
	getAnimationScale,
	getGI,
	getRefreshRateDt,
	isReducedMotion,
	project,
	rubberBand,
	scaleDuration,
	scaleSpringDt,
	setWidgetChildOffset,
	SignalScope,
	springFromDurationBounce,
	springPresets,
	SpringValue,
	stepSpring,
	TweenValue,
	type AnimateMountOptions,
	type AnimatePopoverOptions,
	type AnimateWidgetExitOptions,
	type EasingFn,
	type ElasticTabIndicatorOptions,
	type SpringOptions,
	type SpringPhysics,
	type SpringState,
	type ToastController,
	type ToastOptions,
	type TweenOptions,
	type WidgetAnimator,
	type WidgetAnimatorOptions
} from '#gtk';
import { unwrapWidgetHandle, type Unsubscribe, type WidgetHandle } from '../../gtk/renderer/w3c-events.js';
import { logUiError } from './log.ts';

export {
	animateMount,
	animatePopover,
	animateWidgetExit,
	clearWidgetChildOffset,
	createToastController,
	createWidgetAnimator,
	cubicBezier,
	elasticTabIndicator,
	project,
	rubberBand,
	setWidgetChildOffset,
	SpringValue,
	TweenValue,
	stepSpring,
	springPresets,
	springFromDurationBounce,
	easings,
	scaleDuration,
	scaleSpringDt,
	getAnimationScale,
	getRefreshRateDt,
	isReducedMotion,
};

export type {
	AnimateMountOptions,
	AnimatePopoverOptions,
	AnimateWidgetExitOptions,
	EasingFn,
	ElasticTabIndicatorOptions,
	SpringOptions,
	SpringPhysics,
	SpringState,
	ToastController,
	ToastOptions,
	TweenOptions,
	WidgetAnimator,
	WidgetAnimatorOptions
};

/**
 * Schedules a VSync-synchronized animation loop bound to a widget or `WidgetHandle`.
 * Callback receives `(dtSec, elapsedSec)` and returns `true` to continue or `false` to stop.
 */
export function onFrame(
	target: WidgetHandle | any,
	cb: (dtSec: number, elapsedSec: number) => boolean
): Unsubscribe {
	const widget = unwrapWidgetHandle(target) ?? target;
	let disposed = false;

	if (widget && typeof widget.add_tick_callback === 'function') {
		const GLib = getGI('GLib', '2.0');
		let startUs: number | null = null;
		let prevUs: number | null = null;
		let tickId: number | null = widget.add_tick_callback((_w: any, clock: any) => {
			if (disposed || widget.in_destruction?.()) {
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs =
				clock?.get_frame_time?.() ?? GLib?.get_monotonic_time?.() ?? Date.now() * 1000;
			const baseUs = startUs ?? (startUs = nowUs);
			const dt =
				prevUs === null
					? getRefreshRateDt(clock, nowUs, 0.016)
					: Math.min(0.05, Math.max(0.001, (nowUs - prevUs) / 1_000_000));
			prevUs = nowUs;
			const elapsed = Math.max(0, (nowUs - baseUs) / 1_000_000);

			let keepGoing: boolean;
			try {
				keepGoing = Boolean(cb(dt, elapsed));
			} catch (err) {
				logUiError('#ui/motion', 'onFrame callback error:', err);
				keepGoing = false;
			}
			if (!keepGoing) {
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});

		return () => {
			if (disposed) return;
			disposed = true;
			if (tickId !== null) {
				const id = tickId;
				tickId = null;
				try {
					widget.remove_tick_callback?.(id);
				} catch {
					// ignore
				}
			}
		};
	}

	// Browser / headless timer fallback when widget tick callback isn't available
	const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
	let prevMs = t0;
	let rafId: number | null = null;
	const fallbackScope = new SignalScope();

	const scheduleNext = () => {
		if (disposed) return;
		if (typeof requestAnimationFrame === 'function') {
			rafId = requestAnimationFrame(step);
		} else {
			fallbackScope.timeout(16, () => {
				step(typeof performance !== 'undefined' ? performance.now() : Date.now());
			});
		}
	};

	const step = (nowMs: number) => {
		if (disposed) return;
		rafId = null;
		const dt = Math.min(0.05, Math.max(0.001, (nowMs - prevMs) / 1000));
		prevMs = nowMs;
		const elapsed = Math.max(0, (nowMs - t0) / 1000);
		let keepGoing: boolean;
		try {
			keepGoing = Boolean(cb(dt, elapsed));
		} catch {
			keepGoing = false;
		}
		if (keepGoing && !disposed) {
			scheduleNext();
		} else {
			disposed = true;
			fallbackScope.dispose();
		}
	};

	scheduleNext();
	return () => {
		if (disposed) return;
		disposed = true;
		fallbackScope.dispose();
		if (rafId !== null && typeof cancelAnimationFrame === 'function') {
			try {
				cancelAnimationFrame(rafId);
			} catch {
				// ignore
			}
			rafId = null;
		}
	};
}

/**
 * Starts a native VSync tick loop on `widget` (`add_tick_callback`), returning a stop handle,
 * or `null` if the widget does not support native frame ticks.
 */
export function startTickLoop(
	widget: any,
	cb: (widget: any, frameTimeUs: number, clock: any) => boolean
): (() => void) | null {
	if (!widget || widget.in_destruction?.() || typeof widget.add_tick_callback !== 'function') {
		return null;
	}
	const GLib = getGI('GLib', '2.0');
	let disposed = false;
	let tickId: number | null = widget.add_tick_callback((w: any, clock: any) => {
		if (disposed || widget.in_destruction?.()) {
			tickId = null;
			return GLib?.SOURCE_REMOVE ?? false;
		}
		const nowUs =
			clock?.get_frame_time?.() ??
			GLib?.get_monotonic_time?.() ??
			(typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
		let keep: boolean;
		try {
			keep = Boolean(cb(w, nowUs, clock));
		} catch (err) {
			logUiError('#ui/motion', 'startTickLoop callback error:', err);
			keep = false;
		}
		if (!keep || disposed) {
			tickId = null;
			return GLib?.SOURCE_REMOVE ?? false;
		}
		return GLib?.SOURCE_CONTINUE ?? true;
	});
	return () => {
		if (disposed) return;
		disposed = true;
		if (tickId !== null) {
			const id = tickId;
			tickId = null;
			if (!widget.in_destruction?.()) {
				try {
					widget.remove_tick_callback?.(id);
				} catch {
					// ignore
				}
			}
		}
	};
}
