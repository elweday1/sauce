/**
 * Unified async provider lifecycle helper.
 *
 * Replaces duplicated `#started` flags, manual `unsubs` arrays, uncancelled
 * `setTimeout`/`setInterval` timers, and ad-hoc exponential backoff loops.
 */

export type Disposer = () => void;

export interface RetryOptions {
	readonly baseMs?: number;
	readonly maxMs?: number;
	readonly factor?: number;
	readonly maxAttempts?: number;
	readonly onError?: (err: unknown, attempt: number, delayMs: number) => void;
}

export interface ProviderLifecycle {
	/** `true` between `start()` and `stop()`. */
	readonly alive: boolean;
	/** Monotonic counter incremented on every `start()` and `stop()` to invalidate stale awaits. */
	readonly epoch: number;
	/** Marks the lifecycle started (returns `false` if already running). */
	start(): boolean;
	/** Returns `true` if `capturedEpoch` is still active. */
	isCurrent(capturedEpoch: number): boolean;
	/** Registers a teardown callback executed in reverse order on `stop()`. */
	track(disposer: Disposer | null | undefined): void;
	/** Schedules a timeout that is automatically cancelled on `stop()`. */
	timeout(fn: () => void, ms: number): Disposer;
	/** Schedules an interval that is automatically cancelled on `stop()`. */
	interval(fn: () => void, ms: number): Disposer;
	/**
	 * Runs `fn` with exponential backoff until it succeeds, hits `maxAttempts`,
	 * or the lifecycle stops / epoch changes.
	 */
	retry<T>(fn: (attempt: number) => Promise<T>, opts?: RetryOptions): Promise<T | undefined>;
	/** Idempotently tears down every tracked resource and cancels all timers/retries. */
	stop(): void;
}

export function createProviderLifecycle(): ProviderLifecycle {
	let alive = false;
	let epoch = 0;
	const disposers: Disposer[] = [];

	const removeDisposer = (fn: Disposer): void => {
		const idx = disposers.indexOf(fn);
		if (idx >= 0) disposers.splice(idx, 1);
	};

	const track = (disposer: Disposer | null | undefined): void => {
		if (!disposer) return;
		if (!alive) {
			try {
				disposer();
			} catch {
				// ignore teardown error when already stopped
			}
			return;
		}
		disposers.push(disposer);
	};

	const timeout = (fn: () => void, ms: number): Disposer => {
		if (!alive) return () => {};
		const captured = epoch;
		let handle: ReturnType<typeof setTimeout> | null = null;
		const cancel: Disposer = () => {
			if (handle !== null) {
				clearTimeout(handle);
				handle = null;
			}
			removeDisposer(cancel);
		};
		handle = setTimeout(() => {
			handle = null;
			removeDisposer(cancel);
			if (alive && epoch === captured) fn();
		}, ms);
		disposers.push(cancel);
		return cancel;
	};

	const interval = (fn: () => void, ms: number): Disposer => {
		if (!alive) return () => {};
		const captured = epoch;
		let handle: ReturnType<typeof setInterval> | null = null;
		const cancel: Disposer = () => {
			if (handle !== null) {
				clearInterval(handle);
				handle = null;
			}
			removeDisposer(cancel);
		};
		handle = setInterval(() => {
			if (!alive || epoch !== captured) {
				cancel();
				return;
			}
			fn();
		}, ms);
		disposers.push(cancel);
		return cancel;
	};

	const sleep = (ms: number, captured: number): Promise<boolean> =>
		new Promise((resolve) => {
			if (!alive || epoch !== captured) {
				resolve(false);
				return;
			}
			const cancel = timeout(() => resolve(alive && epoch === captured), ms);
			// Ensure waking happens cleanly if stop() cancels the timer.
			const origIdx = disposers.indexOf(cancel);
			if (origIdx >= 0) {
				const wrapped: Disposer = () => {
					cancel();
					resolve(false);
				};
				disposers[origIdx] = wrapped;
			}
		});

	const retry = async <T>(
		fn: (attempt: number) => Promise<T>,
		opts: RetryOptions = {}
	): Promise<T | undefined> => {
		const baseMs = opts.baseMs ?? 250;
		const maxMs = opts.maxMs ?? 15_000;
		const factor = opts.factor ?? 2;
		const maxAttempts = opts.maxAttempts ?? Infinity;
		const captured = epoch;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			if (!alive || epoch !== captured) return undefined;
			try {
				const result = await fn(attempt);
				return alive && epoch === captured ? result : undefined;
			} catch (err) {
				if (!alive || epoch !== captured || attempt >= maxAttempts) {
					opts.onError?.(err, attempt, 0);
					if (attempt >= maxAttempts) throw err;
					return undefined;
				}
				const delayMs = Math.min(maxMs, Math.round(baseMs * Math.pow(factor, attempt - 1)));
				opts.onError?.(err, attempt, delayMs);
				const ok = await sleep(delayMs, captured);
				if (!ok) return undefined;
			}
		}
		return undefined;
	};

	const stop = (): void => {
		if (!alive && disposers.length === 0) return;
		alive = false;
		epoch += 1;
		while (disposers.length > 0) {
			const fn = disposers.pop()!;
			try {
				fn();
			} catch {
				// continue tearing down remaining resources
			}
		}
	};

	return {
		get alive(): boolean {
			return alive;
		},
		get epoch(): number {
			return epoch;
		},
		start(): boolean {
			if (alive) return false;
			alive = true;
			epoch += 1;
			return true;
		},
		isCurrent(capturedEpoch: number): boolean {
			return alive && epoch === capturedEpoch;
		},
		track,
		timeout,
		interval,
		retry,
		stop
	};
}
