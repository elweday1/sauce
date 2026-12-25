/**
 * Reactive Svelte 5 Event-Bus State Helpers (`src/ui/lib/bus-state.svelte.ts`).
 *
 * Lets any module or Svelte component read retained event-bus handles reactively
 * with zero `CapabilityRegistry` or `ctx.use()` coupling.
 *
 * - `createRetainedValue(ctx, topic, fallback)`: tracks the latest retained handle on `topic`.
 * - `createRetainedList(ctx, topic)`: tracks ALL active retained handles on `topic`
 *   (ideal for multi-producer topics like `hardware:telemetry`, `hardware:controls`, `activity`).
 */

import type { EventHandle, ModuleContext } from '#host';

export interface RetainedValueStore<T> {
	readonly value: T;
	readonly active: boolean;
	dispose(): void;
}

export interface RetainedListStore<T> {
	readonly items: readonly T[];
	dispose(): void;
}

export function createRetainedValue<T extends object>(
	ctx: Pick<ModuleContext, 'on'> | null | undefined,
	topic: string,
	fallback: T
): RetainedValueStore<T> {
	let current = $state.raw<T>(fallback);
	let activeHandle = $state.raw<EventHandle<any> | null>(null);
	let unsubUpdate: (() => void) | null = null;
	let unsubDispose: (() => void) | null = null;

	const unsub =
		ctx?.on(topic, (data, ev) => {
			unsubUpdate?.();
			unsubDispose?.();
			activeHandle = ev;
			current = { ...(data as T) };
			unsubUpdate = ev.onUpdate((next) => {
				if (activeHandle === ev) current = { ...(next as T) };
			});
			unsubDispose = ev.onDispose(() => {
				if (activeHandle === ev) {
					activeHandle = null;
					current = fallback;
				}
			});
		}) ?? null;

	return {
		get value() {
			return current;
		},
		get active() {
			return activeHandle !== null && !activeHandle.disposed;
		},
		dispose() {
			unsub?.();
			unsubUpdate?.();
			unsubDispose?.();
			activeHandle = null;
		}
	};
}

export function createRetainedList<T extends object>(
	ctx: Pick<ModuleContext, 'on'> | null | undefined,
	topic: string
): RetainedListStore<T> {
	const map = new Map<string, T>();
	let list = $state.raw<T[]>([]);
	const cleanups = new Map<string, () => void>();

	const sync = () => {
		list = [...map.values()];
	};

	const unsub =
		ctx?.on(topic, (data, ev) => {
			// A re-announced handle id replaces its previous subscriptions instead of stacking them
			cleanups.get(ev.id)?.();
			cleanups.delete(ev.id);
			map.set(ev.id, { ...(data as T) });
			sync();
			const u1 = ev.onUpdate((next) => {
				if (map.has(ev.id)) {
					map.set(ev.id, { ...(next as T) });
					sync();
				}
			});
			const u2 = ev.onDispose(() => {
				if (map.delete(ev.id)) sync();
				cleanups.delete(ev.id);
				u1();
			});
			cleanups.set(ev.id, () => {
				u1();
				u2();
			});
		}) ?? null;

	return {
		get items() {
			return list;
		},
		dispose() {
			unsub?.();
			for (const fn of [...cleanups.values()]) fn();
			cleanups.clear();
			map.clear();
		}
	};
}
