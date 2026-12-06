/**
 * Shared Singleton Minute-Aligned Clock Store (`src/modules/applets/clock/clock-store.svelte.ts`).
 *
 * - ZERO import-time side effects: no timer starts until at least one consumer subscribes.
 * - Single shared timer across ALL monitors (ZERO per-monitor 1 Hz duplication!).
 * - Aligns ticks to exact second or minute rollover (`60 - now.getSeconds()`) when `!showSeconds`.
 * - Completely pauses its timer whenever `paused === true` (`session?.dpmsOff || session?.locked`),
 *   and re-syncs immediately upon wake/unlock.
 */

export class SharedClockStore {
	nowMs = $state(Date.now());

	#subscribers = 0;
	#secondsRequests = 0;
	#paused = false;
	#timer: ReturnType<typeof setTimeout> | null = null;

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
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
	}

	#reschedule(): void {
		this.#clearTimer();
		if (this.#paused || this.#subscribers <= 0) return;

		const now = new Date();
		const wantsSeconds = this.#secondsRequests > 0;
		const delayMs = wantsSeconds
			? Math.max(50, 1000 - now.getMilliseconds())
			: Math.max(200, (60 - now.getSeconds()) * 1000 - now.getMilliseconds());
		this.#timer = setTimeout(() => {
			this.#timer = null;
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
