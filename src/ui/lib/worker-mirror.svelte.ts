/**
 * Reactive Lazy Worker State Mirror (`src/ui/lib/worker-mirror.svelte.ts`).
 *
 * Bridges supervised `sauce-core` worker events & initial/resync RPC snapshots
 * to Svelte 5 using `$state.raw` + `createSubscriber` (`svelte/reactivity`):
 * - Zero deep `Proxy` wrapping of large JSON payloads (`$state.raw<T>`).
 * - Zero background subscriptions (`0 Hz`) when no active reactive reader observes `.value`.
 * - Auto-resyncs via `fetchInitial()` when `'worker:ready'` fires after crash/restart.
 */

import { createSubscriber } from 'svelte/reactivity';
import type { Unsubscribe, WorkerEventMessage, WorkerRuntimeBridge } from '#host';

export type WorkerMirrorBridge = Pick<WorkerRuntimeBridge, 'running' | 'call' | 'subscribe'>;

export interface WorkerStateMirrorOptions<T> {
	/** Supervised worker bridge (`ctx.worker`), or a getter returning the current bridge. */
	readonly worker:
		| WorkerMirrorBridge
		| (() => WorkerMirrorBridge | null | undefined)
		| null
		| undefined;
	/** Worker service / module id (e.g. `'software-depot'`). */
	readonly service: string;
	/** Initial value used before the first worker snapshot arrives. */
	readonly initial: T;
	/**
	 * Worker event topic that carries state updates (default `'state'`).
	 * Pass `null` to match every event topic from `service` (typically paired with `reduce`).
	 */
	readonly topic?: string | null;
	/**
	 * Optional RPC method name (e.g. `'getState'`) or async fetcher invoked when the first
	 * reactive subscriber attaches, on `.refresh()`, and when `'worker:ready'` fires.
	 */
	readonly fetchInitial?:
		| string
		| ((worker: WorkerMirrorBridge) => Promise<T | undefined>);
	/** Optional reducer merging an incoming worker event into the current mirror value. */
	readonly reduce?: (prev: T, msg: WorkerEventMessage) => T;
	/** Optional event bus emitting `'worker:ready'` to auto-resync after worker restarts. */
	readonly eventBus?: {
		on(topic: 'worker:ready', cb: (payload?: unknown) => void): Unsubscribe;
	} | null;
	/** Optional hook called inside `createSubscriber` when active observation begins. */
	readonly onSubscribe?: () => void;
	/** Optional hook called inside `createSubscriber` when active observation drops to zero. */
	readonly onUnsubscribe?: () => void;
	/** Optional listener for non-state worker events emitted on the same `service`. */
	readonly onEvent?: (msg: WorkerEventMessage) => void;
}

export interface WorkerStateMirror<T> {
	/** Reactive current value (subscribes lazily while read in an active effect/template). */
	readonly value: T;
	/** True while an initial fetch or `.refresh()` RPC is currently in flight. */
	readonly loading: boolean;
	/** Last fetch/resync error message, or `null` when healthy. */
	readonly error: string | null;
	/** True while at least one active reactive subscriber is observing `.value`. */
	readonly subscribed: boolean;
	/** Imperatively fetches the latest state via `fetchInitial`. */
	refresh(): Promise<T>;
	/** Replaces the local `$state.raw` snapshot directly without Proxy wrapping. */
	setLocal(value: T): void;
	/** Tears down any active worker/eventBus subscriptions and ignores future updates. */
	destroy(): void;
}

function resolveWorkerBridge(
	source: WorkerStateMirrorOptions<any>['worker']
): WorkerMirrorBridge | null {
	if (!source) return null;
	return typeof source === 'function' ? (source() ?? null) : source;
}

/** Creates a lazy, zero-Proxy `$state.raw` + `createSubscriber` mirror over a `sauce-core` worker service. */
export function createWorkerStateMirror<T>(
	options: WorkerStateMirrorOptions<T>
): WorkerStateMirror<T> {
	const topicFilter = options.topic === undefined ? 'state' : options.topic;

	let rawValue = $state.raw<T>(options.initial);
	let loading = $state.raw(false);
	let error = $state.raw<string | null>(null);

	let notify: (() => void) | null = null;
	let isSubscribed = false;
	let destroyed = false;
	let fetchSeq = 0;
	let activeCleanups: Unsubscribe[] = [];

	const teardownActive = () => {
		const wasSubscribed = isSubscribed;
		isSubscribed = false;
		notify = null;
		fetchSeq++;
		loading = false;
		while (activeCleanups.length > 0) {
			const fn = activeCleanups.pop()!;
			try {
				fn();
			} catch {
				// ignore cleanup errors
			}
		}
		if (wasSubscribed) {
			try {
				options.onUnsubscribe?.();
			} catch {
				// ignore
			}
		}
	};

	const trigger = () => {
		try {
			notify?.();
		} catch {
			// Ignore notification errors during teardown
		}
	};

	const applyValue = (next: T) => {
		rawValue = next;
		error = null;
		trigger();
	};

	const runFetch = async (): Promise<T> => {
		if (destroyed) return rawValue;
		const bridge = resolveWorkerBridge(options.worker);
		const fetcher = options.fetchInitial;
		if (!bridge || !bridge.running || !fetcher) {
			return rawValue;
		}

		const seq = ++fetchSeq;
		loading = true;
		error = null;
		trigger();

		try {
			const next =
				typeof fetcher === 'string'
					? await bridge.call<T>(options.service, fetcher)
					: await fetcher(bridge);
			if (destroyed || seq !== fetchSeq) {
				return rawValue;
			}
			if (next !== undefined) {
				rawValue = next;
			}
			error = null;
			return rawValue;
		} catch (err) {
			if (!destroyed && seq === fetchSeq) {
				error = err instanceof Error ? err.message : String(err);
			}
			return rawValue;
		} finally {
			if (seq === fetchSeq) {
				loading = false;
				trigger();
			}
		}
	};

	const handleWorkerEvent = (msg: WorkerEventMessage) => {
		if (destroyed) return;
		if (topicFilter === null || msg.topic === topicFilter) {
			// Cancel any older in-flight fetchInitial so stale RPC replies never overwrite newer pushed events.
			fetchSeq++;
			loading = false;
			if (options.reduce) {
				applyValue(options.reduce(rawValue, msg));
			} else {
				applyValue(msg.payload as T);
			}
			return;
		}
		options.onEvent?.(msg);
	};

	const subscribe = createSubscriber((update) => {
		if (destroyed) {
			return () => {};
		}

		isSubscribed = true;
		notify = update;

		try {
			options.onSubscribe?.();
		} catch {
			// Keep subscription lifecycle resilient
		}

		const bridge = resolveWorkerBridge(options.worker);
		if (bridge) {
			activeCleanups.push(bridge.subscribe(options.service, handleWorkerEvent));
		}

		if (options.eventBus) {
			activeCleanups.push(
				options.eventBus.on('worker:ready', () => {
					if (!destroyed) {
						void runFetch();
					}
				})
			);
		}

		if (bridge?.running && options.fetchInitial) {
			void runFetch();
		}

		return () => {
			teardownActive();
		};
	});

	return {
		get value(): T {
			if (!destroyed) {
				subscribe();
			}
			return rawValue;
		},
		get loading(): boolean {
			return loading;
		},
		get error(): string | null {
			return error;
		},
		get subscribed(): boolean {
			return isSubscribed;
		},
		refresh(): Promise<T> {
			return runFetch();
		},
		setLocal(value: T): void {
			if (destroyed) return;
			fetchSeq++;
			loading = false;
			applyValue(value);
		},
		destroy(): void {
			if (destroyed) return;
			destroyed = true;
			teardownActive();
		}
	};
}
