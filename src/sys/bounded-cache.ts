/**
 * Generic bounded LRU/TTL cache with optional byte cap and eviction callback.
 *
 * Uses `Map` insertion order for O(1) LRU promotion and eviction — zero cliff wipes.
 */

export interface BoundedCacheOptions<K, V> {
	readonly maxEntries: number;
	readonly maxBytes?: number;
	readonly ttlMs?: number;
	readonly sizeOf?: (value: V, key: K) => number;
	readonly onEvict?: (value: V, key: K, reason: 'lru' | 'bytes' | 'ttl' | 'delete' | 'clear') => void;
	readonly now?: () => number;
}

export interface BoundedCache<K, V> {
	get(key: K): V | undefined;
	peek(key: K): V | undefined;
	has(key: K): boolean;
	set(key: K, value: V, ttlMsOverride?: number): void;
	delete(key: K): boolean;
	clear(): void;
	prune(): number;
	readonly size: number;
	readonly bytes: number;
	keys(): IterableIterator<K>;
}

interface CacheEntry<V> {
	value: V;
	size: number;
	expiresAt: number;
}

export function createBoundedCache<K, V>(opts: BoundedCacheOptions<K, V>): BoundedCache<K, V> {
	const maxEntries = Math.max(0, Math.floor(opts.maxEntries));
	const maxBytes = opts.maxBytes !== undefined ? Math.max(0, opts.maxBytes) : Infinity;
	const defaultTtl = opts.ttlMs !== undefined && opts.ttlMs > 0 ? opts.ttlMs : 0;
	const sizeOf = opts.sizeOf ?? (() => 1);
	const onEvict = opts.onEvict;
	const now = opts.now ?? (() => Date.now());

	const entries = new Map<K, CacheEntry<V>>();
	let totalBytes = 0;

	const drop = (key: K, entry: CacheEntry<V>, reason: 'lru' | 'bytes' | 'ttl' | 'delete' | 'clear'): void => {
		entries.delete(key);
		totalBytes = Math.max(0, totalBytes - entry.size);
		onEvict?.(entry.value, key, reason);
	};

	const isExpired = (entry: CacheEntry<V>, ts: number): boolean =>
		entry.expiresAt > 0 && ts >= entry.expiresAt;

	const evictOverflow = (): void => {
		while (entries.size > maxEntries) {
			const oldest = entries.entries().next();
			if (oldest.done) break;
			drop(oldest.value[0], oldest.value[1], 'lru');
		}
		while (totalBytes > maxBytes && entries.size > 0) {
			const oldest = entries.entries().next();
			if (oldest.done) break;
			drop(oldest.value[0], oldest.value[1], 'bytes');
		}
	};

	return {
		get size(): number {
			return entries.size;
		},
		get bytes(): number {
			return totalBytes;
		},
		keys(): IterableIterator<K> {
			return entries.keys();
		},
		peek(key: K): V | undefined {
			const entry = entries.get(key);
			if (!entry) return undefined;
			if (isExpired(entry, now())) {
				drop(key, entry, 'ttl');
				return undefined;
			}
			return entry.value;
		},
		get(key: K): V | undefined {
			const entry = entries.get(key);
			if (!entry) return undefined;
			if (isExpired(entry, now())) {
				drop(key, entry, 'ttl');
				return undefined;
			}
			// Promote to MRU by re-inserting.
			entries.delete(key);
			entries.set(key, entry);
			return entry.value;
		},
		has(key: K): boolean {
			const entry = entries.get(key);
			if (!entry) return false;
			if (isExpired(entry, now())) {
				drop(key, entry, 'ttl');
				return false;
			}
			return true;
		},
		set(key: K, value: V, ttlMsOverride?: number): void {
			if (maxEntries === 0 || maxBytes === 0) {
				onEvict?.(value, key, maxEntries === 0 ? 'lru' : 'bytes');
				return;
			}
			const existing = entries.get(key);
			if (existing) {
				totalBytes = Math.max(0, totalBytes - existing.size);
				entries.delete(key);
			}
			const sz = Math.max(0, sizeOf(value, key));
			if (sz > maxBytes) {
				onEvict?.(value, key, 'bytes');
				return;
			}
			const ttl = ttlMsOverride !== undefined ? ttlMsOverride : defaultTtl;
			const expiresAt = ttl > 0 ? now() + ttl : 0;
			entries.set(key, { value, size: sz, expiresAt });
			totalBytes += sz;
			evictOverflow();
		},
		delete(key: K): boolean {
			const entry = entries.get(key);
			if (!entry) return false;
			drop(key, entry, 'delete');
			return true;
		},
		clear(): void {
			for (const [key, entry] of [...entries.entries()]) {
				drop(key, entry, 'clear');
			}
			totalBytes = 0;
		},
		prune(): number {
			const ts = now();
			let removed = 0;
			for (const [key, entry] of [...entries.entries()]) {
				if (isExpired(entry, ts)) {
					drop(key, entry, 'ttl');
					removed += 1;
				}
			}
			return removed;
		}
	};
}
