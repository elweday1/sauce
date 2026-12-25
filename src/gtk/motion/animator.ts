/**
 * Generic VSync-locked GTK4 widget animator (`createWidgetAnimator`).
 *
 * Wraps GTK4's `gtk_widget_add_tick_callback` so custom Cairo drawings, physics springs,
 * wavy seekbars, and smooth scrollers animate aligned to monitor VSync (60/120/180Hz)
 * and automatically drop to 0.0% idle CPU when `step(dt, now)` returns `false`.
 *
 * Visibility-aware & VSync-aligned by default:
 * - Automatically pauses on GTK `unmap` / `destroy` (e.g. closed popovers or hidden stack pages)
 *   and never schedules ticks while `!widget.get_mapped()`, resuming cleanly on `map`.
 * - Whenever a mapped widget supporting `add_tick_callback` is attached, even `maxFps`-capped
 *   animators run via `add_tick_callback` (skipping intermediate VSyncs) so all animations
 *   stay phase-locked with compositor frames. Falls back to coalesced `GLib.timeout_add`
 *   only when no mapped widget tick callback is available.
 */

import { getGI } from '../runtime/gi.js';
import { logGtkError } from '../runtime/log.js';
import { safeRemoveSource, SignalScope } from '../runtime/signal-scope.js';
import { registerWidgetDisposer } from '../renderer/disposers.js';

const animatorCleanupsByWidget = new WeakMap<object, Set<() => void>>();

registerWidgetDisposer((widget) => {
	const set = animatorCleanupsByWidget.get(widget);
	if (!set) return;
	animatorCleanupsByWidget.delete(widget);
	for (const cleanup of Array.from(set)) {
		try {
			cleanup();
		} catch {
			// ignore
		}
	}
});

export interface WidgetAnimatorOptions {
	/** Automatically call `widget.queue_draw()` after each tick (default `true`). */
	queueDraw?: boolean;
	/** Maximum `dt` clamp in seconds to prevent physics explosions after resume (default `0.05`). */
	maxDt?: number;
	/**
	 * Optional frame-rate cap (e.g. `8`, `15`, `24`, `60`, `120`, or `180` FPS). When set,
	 * drives ticks on a shared coalesced timer cadence instead of every monitor VSync.
	 */
	maxFps?: number;
}

export interface WidgetAnimator {
	/** Attach this animator to a GTK4 widget; returns a cleanup disposer. */
	attach(widget: any): () => void;
	/** Wake the animation loop if attached and currently sleeping. */
	wake(): void;
	/** Immediately stop ticking. */
	stop(): void;
	/** Returns true while a tick callback or timer is actively scheduled. */
	isRunning(): boolean;
}

/**
 * Derives a first-frame `dt` in seconds from `Gdk.FrameClock`'s refresh interval / FPS
 * instead of a hardcoded `0.016`. Falls back to `fallback` (default `0`).
 */
export function getRefreshRateDt(clock?: any, nowUs?: number, fallback = 0): number {
	if (clock) {
		if (typeof clock.get_refresh_info === 'function') {
			try {
				const base = nowUs ?? clock.get_frame_time?.() ?? 0;
				const info = clock.get_refresh_info(base);
				const intervalUs = Array.isArray(info) ? Number(info[0]) : 0;
				if (Number.isFinite(intervalUs) && intervalUs >= 1000 && intervalUs <= 100_000) {
					return intervalUs / 1_000_000;
				}
			} catch {
				// fall through to get_fps
			}
		}
		if (typeof clock.get_fps === 'function') {
			try {
				const fps = Number(clock.get_fps());
				if (Number.isFinite(fps) && fps >= 15 && fps <= 500) {
					return 1 / fps;
				}
			} catch {
				// ignore
			}
		}
	}
	return fallback;
}

interface SharedBucket {
	intervalMs: number;
	timerId: number | null;
	dispatching: boolean;
	members: Set<() => boolean>;
}

const sharedBuckets = new Map<number, SharedBucket>();

function joinSharedBucket(intervalMs: number, tickFn: () => boolean): () => void {
	const GLib = getGI('GLib', '2.0');
	let bucket = sharedBuckets.get(intervalMs);
	if (!bucket) {
		bucket = { intervalMs, timerId: null, dispatching: false, members: new Set() };
		sharedBuckets.set(intervalMs, bucket);
	}
	bucket.members.add(tickFn);

	if (bucket.timerId === null && typeof GLib?.timeout_add === 'function') {
		const b = bucket;
		b.timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, intervalMs, () => {
			b.dispatching = true;
			let keepTimer = false;
			try {
				if (b.members.size === 0) {
					return GLib.SOURCE_REMOVE ?? false;
				}
				// Snapshot so members can safely remove themselves inside tickFn
				const snapshot = Array.from(b.members);
				for (const fn of snapshot) {
					if (!b.members.has(fn)) continue;
					const keep = fn();
					if (!keep) b.members.delete(fn);
				}
				if (b.members.size === 0) {
					return GLib.SOURCE_REMOVE ?? false;
				}
				keepTimer = true;
				return GLib.SOURCE_CONTINUE ?? true;
			} finally {
				b.dispatching = false;
				if (!keepTimer) {
					b.timerId = null;
					if (b.members.size === 0 && sharedBuckets.get(intervalMs) === b) {
						sharedBuckets.delete(intervalMs);
					}
				}
			}
		});
	}

	return () => {
		const b = sharedBuckets.get(intervalMs);
		if (!b) return;
		b.members.delete(tickFn);
		if (b.members.size === 0 && !b.dispatching) {
			if (b.timerId !== null) {
				const id = b.timerId;
				b.timerId = null;
				safeRemoveSource(GLib, id);
			}
			if (sharedBuckets.get(intervalMs) === b) {
				sharedBuckets.delete(intervalMs);
			}
		}
	};
}

export function createWidgetAnimator(
	step: (dtSeconds: number, nowSeconds: number, widget: any) => boolean,
	options: WidgetAnimatorOptions = {}
): WidgetAnimator {
	const autoDraw = options.queueDraw ?? true;
	const maxDt = options.maxDt ?? 0.05;
	const maxFps = options.maxFps && options.maxFps > 0 ? options.maxFps : 0;

	let widgetRef: any = null;
	let tickId: number | null = null;
	let leaveBucket: (() => void) | null = null;
	let lastUs = 0;
	let wantRunning = false;

	function isWidgetMapped(): boolean {
		if (!widgetRef) return false;
		if (widgetRef.in_destruction?.()) return false;
		if (typeof widgetRef.get_mapped === 'function') {
			try {
				return Boolean(widgetRef.get_mapped());
			} catch {
				return true;
			}
		}
		return true;
	}

	function cancelActiveSchedule() {
		if (tickId !== null && widgetRef) {
			const id = tickId;
			tickId = null;
			try {
				widgetRef.remove_tick_callback?.(id);
			} catch {
				// Widget already destroyed
			}
		}
		tickId = null;

		if (leaveBucket) {
			const leave = leaveBucket;
			leaveBucket = null;
			leave();
		}
		lastUs = 0;
	}

	function stop() {
		wantRunning = false;
		cancelActiveSchedule();
	}

	function runStep(nowUs: number, w: any, clock?: any): boolean {
		const dt =
			lastUs === 0
				? maxFps > 0
					? Math.min(maxDt, 1 / maxFps)
					: Math.min(maxDt, getRefreshRateDt(clock, nowUs, 0))
				: Math.min(maxDt, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
		lastUs = nowUs;

		try {
			const keepGoing = Boolean(step(dt, nowUs / 1_000_000, w));
			if (autoDraw) w.queue_draw?.();
			return keepGoing;
		} catch (err) {
			logGtkError('motion/animator', 'Tick callback error (stopping animator):', err);
			stop();
			return false;
		}
	}

	function startLoop() {
		if (!widgetRef || tickId !== null || leaveBucket !== null) return;
		if (!isWidgetMapped()) return;

		const GLib = getGI('GLib', '2.0');

		// Prefer VSync-aligned GTK4 tick callback whenever a mapped widget supports it
		if (typeof widgetRef.add_tick_callback === 'function') {
			const minStepUs = maxFps > 0 ? Math.round(1_000_000 / maxFps) : 0;
			const thresholdUs = minStepUs > 0 ? minStepUs - Math.min(2500, minStepUs * 0.12) : 0;
			lastUs = 0;
			tickId = widgetRef.add_tick_callback((w: any, clock: any) => {
				if (!isWidgetMapped()) {
					tickId = null;
					lastUs = 0;
					return GLib?.SOURCE_REMOVE ?? false;
				}
				const nowUs =
					clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
				if (thresholdUs > 0 && lastUs !== 0 && nowUs - lastUs < thresholdUs) {
					return GLib?.SOURCE_CONTINUE ?? true;
				}
				const keepGoing = runStep(nowUs, w, clock);
				if (!keepGoing) {
					tickId = null;
					lastUs = 0;
					wantRunning = false;
					return GLib?.SOURCE_REMOVE ?? false;
				}
				return GLib?.SOURCE_CONTINUE ?? true;
			});
			return;
		}

		// Headless/non-widget fallback: shared GLib timeout bucket when maxFps is configured
		if (maxFps > 0 && typeof GLib?.timeout_add === 'function') {
			const intervalMs = Math.max(4, Math.round(1000 / maxFps));
			lastUs = 0;
			leaveBucket = joinSharedBucket(intervalMs, () => {
				if (!widgetRef) {
					leaveBucket = null;
					lastUs = 0;
					wantRunning = false;
					return false;
				}
				if (!isWidgetMapped()) {
					leaveBucket = null;
					lastUs = 0;
					return false;
				}
				const nowUs = GLib.get_monotonic_time?.() ?? performance.now() * 1000;
				const keepGoing = runStep(nowUs, widgetRef);
				if (!keepGoing) {
					leaveBucket = null;
					lastUs = 0;
					wantRunning = false;
					return false;
				}
				return true;
			});
			return;
		}

		const nowSec = (GLib?.get_monotonic_time?.() ?? performance.now() * 1000) / 1_000_000;
		step(0, nowSec, widgetRef);
		if (autoDraw) widgetRef.queue_draw?.();
		wantRunning = false;
	}

	function wake() {
		wantRunning = true;
		startLoop();
	}

	return {
		attach(widget: any) {
			stop();
			widgetRef = widget;
			const scope = new SignalScope();
			if (widget && !widget.in_destruction?.() && typeof widget.connect === 'function') {
				scope.connect(widget, 'map', () => {
					if (wantRunning) startLoop();
				});
				scope.connect(widget, 'unmap', () => {
					if (tickId !== null || leaveBucket !== null) {
						cancelActiveSchedule();
					}
				});
			}
			let disposed = false;
			const dispose = () => {
				if (disposed) return;
				disposed = true;
				if (widget && typeof widget === 'object') {
					const set = animatorCleanupsByWidget.get(widget);
					set?.delete(dispose);
					if (set && set.size === 0) animatorCleanupsByWidget.delete(widget);
				}
				scope.dispose();
				stop();
				widgetRef = null;
			};
			if (widget && typeof widget === 'object') {
				let set = animatorCleanupsByWidget.get(widget);
				if (!set) {
					set = new Set();
					animatorCleanupsByWidget.set(widget, set);
				}
				set.add(dispose);
			}
			return dispose;
		},
		wake,
		stop,
		isRunning() {
			return tickId !== null || leaveBucket !== null;
		}
	};
}
