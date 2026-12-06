/**
 * Generic VSync-locked GTK4 widget animator (`createWidgetAnimator`).
 *
 * Wraps GTK4's `gtk_widget_add_tick_callback` so custom Cairo drawings, physics springs,
 * wavy seekbars, and smooth scrollers animate at monitor refresh rate (60/120/180Hz)
 * and automatically drop to 0.0% idle CPU when `step(dt, now)` returns `false`.
 *
 * Visibility-aware & frame-coalesced by default:
 * - Automatically pauses on GTK `unmap` (e.g. closed popovers or hidden stack pages) and
 *   never schedules ticks while `!widget.get_mapped()`, resuming cleanly on `map`.
 * - When `maxFps` is provided, coalesces all active animators with the same interval onto
 *   ONE shared `GLib.timeout_add` bucket so multiple animated widgets on the same window
 *   repaint in the exact same compositor frame (cutting Vulkan/Wayland submits by 2x-4x!).
 */

import { getGI } from '../runtime/gi.js';
import { safeRemoveSource, SignalScope } from '../runtime/signal-scope.js';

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
				}
			}
		});
	}

	return () => {
		const b = sharedBuckets.get(intervalMs);
		if (!b) return;
		b.members.delete(tickFn);
		if (b.members.size === 0 && b.timerId !== null && !b.dispatching) {
			const id = b.timerId;
			b.timerId = null;
			safeRemoveSource(GLib, id);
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
			try {
				widgetRef.remove_tick_callback?.(tickId);
			} catch {
				// Widget already destroyed
			}
		}
		tickId = null;

		if (leaveBucket) {
			leaveBucket();
			leaveBucket = null;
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
			console.error('[motion/animator] Tick callback error (stopping animator):', err);
			stop();
			return false;
		}
	}

	function startLoop() {
		if (!widgetRef || tickId !== null || leaveBucket !== null) return;
		if (!isWidgetMapped()) return;

		const GLib = getGI('GLib', '2.0');

		// Capped-FPS shared bucket mode: allows up to 250 FPS (4ms floor) instead of blocking > 62 FPS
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

		if (typeof widgetRef.add_tick_callback !== 'function') {
			const nowSec = (GLib?.get_monotonic_time?.() ?? performance.now() * 1000) / 1_000_000;
			step(0, nowSec, widgetRef);
			if (autoDraw) widgetRef.queue_draw?.();
			wantRunning = false;
			return;
		}

		lastUs = 0;
		tickId = widgetRef.add_tick_callback((w: any, clock: any) => {
			if (!isWidgetMapped()) {
				tickId = null;
				lastUs = 0;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs =
				clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
			const keepGoing = runStep(nowUs, w, clock);
			if (!keepGoing) {
				tickId = null;
				lastUs = 0;
				wantRunning = false;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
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
			if (widget && typeof widget.connect === 'function') {
				scope.connect(widget, 'map', () => {
					if (wantRunning) startLoop();
				});
				scope.connect(widget, 'unmap', () => {
					if (tickId !== null || leaveBucket !== null) {
						cancelActiveSchedule();
					}
				});
			}
			return () => {
				scope.dispose();
				stop();
				widgetRef = null;
			};
		},
		wake,
		stop,
		isRunning() {
			return tickId !== null || leaveBucket !== null;
		}
	};
}
