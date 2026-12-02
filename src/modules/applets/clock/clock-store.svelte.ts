/**
 * Shared Singleton Minute-Aligned Clock Store (`src/modules/applets/clock/clock-store.svelte.ts`).
 *
 * - ZERO import-time side effects: no timer starts until at least one consumer subscribes.
 * - Single shared timer across ALL monitors (ZERO per-monitor 1 Hz duplication!).
 * - Uses `GLib.timeout_add_seconds` aligned to exact minute rollover (`60 - now.getSeconds()`)
 *   when `!showSeconds`.
 * - Completely pauses its timer whenever `paused === true` (`session?.dpmsOff || session?.locked`),
 *   and re-syncs immediately upon wake/unlock.
 */

import { getGI } from '#gtk';

export class SharedClockStore {
	nowMs = $state(Date.now());

	#subscribers = 0;
	#secondsRequests = 0;
	#paused = false;
	#glibTimerId: number | null = null;
	#fallbackTimer: ReturnType<typeof setTimeout> | null = null;

	get now(): Date {
		return new Date(this.nowMs);
	}

	get active(): boolean {
		return this.#subscribers > 0 && !this.#paused;
	}

	/** Subscribes a surface/consumer to the shared singleton clock. Returns an unsubscribe cleanup. */
	subscribe(options?: { needsSeconds?: boolean }): () => void {
		const wantsSec = Boolean(options?.needsSeconds);
		this.#subscribers += 1;
		if (wantsSec) this.#secondsRequests += 1;

		this.nowMs = Date.now();
		this.#reschedule();

		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#subscribers = Math.max(0, this.#subscribers - 1);
			if (wantsSec) this.#secondsRequests = Math.max(0, this.#secondsRequests - 1);
			if (this.#subscribers === 0) {
				this.#clearTimer();
			} else {
				this.#reschedule();
			}
		};
	}

	/** Pauses or resumes the singleton timer (e.g. when `session?.dpmsOff || session?.locked`). */
	setPaused(paused: boolean): void {
		if (this.#paused === paused) return;
		this.#paused = paused;
		if (paused) {
			this.#clearTimer();
		} else {
			this.nowMs = Date.now();
			this.#reschedule();
		}
	}

	/** Forces an immediate clock refresh & realigns the next tick. */
	syncNow(): void {
		this.nowMs = Date.now();
		if (!this.#paused && this.#subscribers > 0) {
			this.#reschedule();
		}
	}

	dispose(): void {
		this.#subscribers = 0;
		this.#secondsRequests = 0;
		this.#paused = false;
		this.#clearTimer();
	}

	#clearTimer(): void {
		if (this.#glibTimerId !== null) {
			try {
				const GLib = getGI('GLib', '2.0');
				GLib?.Source?.remove?.(this.#glibTimerId);
			} catch {
				// ignore
			}
			this.#glibTimerId = null;
		}
		if (this.#fallbackTimer !== null) {
			clearTimeout(this.#fallbackTimer);
			this.#fallbackTimer = null;
		}
	}

	#reschedule(): void {
		this.#clearTimer();
		if (this.#paused || this.#subscribers <= 0) return;

		const now = new Date();
		const wantsSeconds = this.#secondsRequests > 0;
		// Align strictly to the next minute rollover when !showSeconds
		const delaySec = wantsSeconds ? 1 : Math.max(1, 60 - now.getSeconds());

		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add_seconds) {
			this.#glibTimerId = GLib.timeout_add_seconds(
				GLib.PRIORITY_DEFAULT ?? 0,
				delaySec,
				() => {
					this.#glibTimerId = null;
					if (this.#paused || this.#subscribers <= 0) {
						return GLib.SOURCE_REMOVE ?? false;
					}
					this.nowMs = Date.now();
					this.#reschedule();
					return GLib.SOURCE_REMOVE ?? false;
				}
			);
			return;
		}

		// Headless/Node fallback aligned to next second or exact minute boundary
		const delayMs = wantsSeconds
			? Math.max(50, 1000 - now.getMilliseconds())
			: Math.max(200, (60 - now.getSeconds()) * 1000 - now.getMilliseconds());
		this.#fallbackTimer = setTimeout(() => {
			this.#fallbackTimer = null;
			if (this.#paused || this.#subscribers <= 0) return;
			this.nowMs = Date.now();
			this.#reschedule();
		}, delayMs);
	}
}

let singleton: SharedClockStore | null = null;

export function getSharedClock(): SharedClockStore {
	if (!singleton) {
		singleton = new SharedClockStore();
	}
	return singleton;
}

export function disposeSharedClock(): void {
	singleton?.dispose();
	singleton = null;
}
