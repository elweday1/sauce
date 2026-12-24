/**
 * Keyed lifetime container (`ScopeMap<V>`).
 *
 * Replaces ad-hoc `*ByMonitor`, per-item timer maps, and manual unplug cleanup.
 * Each key owns a `DisposeScope` that runs automatically when the key is deleted,
 * dropped from `sync(activeKeys)`, or the map is disposed.
 */

import { createProviderLifecycle, type ProviderLifecycle } from './provider-lifecycle.ts';

export interface ScopeMap<V> {
	ensure(key: string): V;
	get(key: string): V | undefined;
	has(key: string): boolean;
	delete(key: string): boolean;
	sync(activeKeys: readonly string[]): void;
	keys(): string[];
	values(): V[];
	entries(): Array<[string, V]>;
	readonly size: number;
	dispose(): void;
}

export function createScopeMap<V>(factory: (key: string, scope: ProviderLifecycle) => V): ScopeMap<V> {
	const items = new Map<string, { value: V; scope: ProviderLifecycle }>();

	const ensure = (key: string): V => {
		const existing = items.get(key);
		if (existing) return existing.value;
		const scope = createProviderLifecycle();
		scope.start();
		const value = factory(key, scope);
		items.set(key, { value, scope });
		return value;
	};

	const remove = (key: string): boolean => {
		const rec = items.get(key);
		if (!rec) return false;
		items.delete(key);
		rec.scope.stop();
		return true;
	};

	return {
		ensure,
		get(key: string): V | undefined {
			return items.get(key)?.value;
		},
		has(key: string): boolean {
			return items.has(key);
		},
		delete: remove,
		sync(activeKeys: readonly string[]): void {
			const active = new Set(activeKeys);
			for (const existingKey of [...items.keys()]) {
				if (!active.has(existingKey)) remove(existingKey);
			}
			for (const key of activeKeys) {
				ensure(key);
			}
		},
		keys(): string[] {
			return [...items.keys()];
		},
		values(): V[] {
			return [...items.values()].map((r) => r.value);
		},
		entries(): Array<[string, V]> {
			return [...items.entries()].map(([k, r]) => [k, r.value]);
		},
		get size(): number {
			return items.size;
		},
		dispose(): void {
			for (const key of [...items.keys()]) {
				remove(key);
			}
		}
	};
}
