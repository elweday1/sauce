/**
 * Shared state persistence & pin-ordering utilities in core `#host`.
 * Powered by `#sys/storage` (`getStateDir`, atomic `JsonStore`, `writeJsonAtomicAsync`).
 */

import { getStateDir, JsonStore, writeJsonAtomicAsync } from '#sys/storage';

export function getShellStatePath(filename: string): string {
	return `${getStateDir('shell')}/${filename}`;
}

export function createShellStore<T>(
	filename: string,
	defaults: T,
	options?: {
		version?: number;
		migrate?: (oldData: any, fromVersion: number) => T;
		debounceMs?: number;
		watch?: boolean;
	}
): JsonStore<T> {
	return new JsonStore<T>({
		path: getShellStatePath(filename),
		defaults,
		version: options?.version ?? 1,
		migrate: options?.migrate,
		debounceMs: options?.debounceMs ?? 0,
		watch: options?.watch ?? false
	});
}

export function readShellState<T>(filename: string, fallback: T): T {
	const store = new JsonStore<T>({
		path: getShellStatePath(filename),
		defaults: fallback
	});
	const val = store.current;
	store.destroy();
	return val;
}

export function writeShellState<T = unknown>(filename: string, value: T): Promise<boolean> {
	return writeJsonAtomicAsync(getShellStatePath(filename), value, 1);
}

/** Toggles an identifier inside a pinned-items list. */
export function togglePinEntry(list: readonly string[], key: string, maxPins = 8): string[] {
	if (!key) return [...list];
	if (list.includes(key)) {
		return list.filter((x) => x !== key);
	}
	return [key, ...list].slice(0, maxPins);
}

/** Sorts items so pinned entries appear first in their pinned order, preserving relative order otherwise. */
export function sortPinnedFirst<T>(
	items: readonly T[],
	pinnedKeys: readonly string[],
	getKey: (item: T) => string,
	secondaryCompare?: (a: T, b: T) => number
): T[] {
	return [...items].sort((a, b) => {
		const ai = pinnedKeys.indexOf(getKey(a));
		const bi = pinnedKeys.indexOf(getKey(b));
		if (ai !== -1 || bi !== -1) {
			if (ai === -1) return 1;
			if (bi === -1) return -1;
			return ai - bi;
		}
		return secondaryCompare ? secondaryCompare(a, b) : 0;
	});
}
