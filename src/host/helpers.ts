

export function stableFingerprint(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((v) => stableFingerprint(v)).join(',')}]`;
	}
	const keys = Object.keys(value as Record<string, unknown>).sort();
	const entries = keys.map(
		(k) => `${JSON.stringify(k)}:${stableFingerprint((value as Record<string, unknown>)[k])}`
	);
	return `{${entries.join(',')}}`;
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	let timer: ReturnType<typeof setTimeout> | null = null;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				timer = null;
				reject(new Error(`${label} timed out after ${ms}ms`));
			}, ms);
		})
	]).finally(() => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	});
}

export function isPromiseLike<T>(val: unknown): val is PromiseLike<T> {
	return (
		val !== null &&
		(typeof val === 'object' || typeof val === 'function') &&
		typeof (val as { then?: unknown }).then === 'function'
	);
}

export const FORBIDDEN_SETTING_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainConfigObject(val: unknown): val is Record<string, unknown> {
	if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
	const proto = Object.getPrototypeOf(val);
	return proto === Object.prototype || proto === null;
}

export function cloneConfigValue<T>(val: T): T {
	if (Array.isArray(val)) {
		return val.map((item) => cloneConfigValue(item)) as unknown as T;
	}
	if (isPlainConfigObject(val)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(val)) {
			out[k] = cloneConfigValue(v);
		}
		return out as T;
	}
	return val;
}

export function parseSettingSegments(rawKey: string): string[] | null {
	const key = String(rawKey ?? '').trim();
	if (!key) return null;
	if (!key.includes('.')) {
		return FORBIDDEN_SETTING_SEGMENTS.has(key) ? null : [key];
	}
	const parts = key.split('.');
	if (parts.some((p) => !p || FORBIDDEN_SETTING_SEGMENTS.has(p))) {
		return null;
	}
	return parts;
}

export function readSettingPath(root: Record<string, unknown> | undefined, rawKey: string): unknown {
	if (!root || typeof root !== 'object') return undefined;
	const segments = parseSettingSegments(rawKey);
	if (!segments) return undefined;

	if (segments.length === 1) {
		const k = segments[0]!;
		return Object.prototype.hasOwnProperty.call(root, k) ? cloneConfigValue(root[k]) : undefined;
	}

	let cur: unknown = root;
	for (const seg of segments) {
		if (!isPlainConfigObject(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) {
			cur = undefined;
			break;
		}
		cur = cur[seg];
	}
	if (cur !== undefined) {
		return cloneConfigValue(cur);
	}

	// Preserve compatibility with legacy flat dotted keys (e.g. `options['gameMode.autoFullscreen']`)
	const flatKey = segments.join('.');
	if (Object.prototype.hasOwnProperty.call(root, flatKey) && root[flatKey] !== undefined) {
		return cloneConfigValue(root[flatKey]);
	}
	return undefined;
}

export function setNestedNodeCopyOnWrite(
	node: unknown,
	segments: readonly string[],
	idx: number,
	value: unknown
): Record<string, unknown> {
	const base = isPlainConfigObject(node) ? { ...node } : {};
	const seg = segments[idx]!;
	if (idx === segments.length - 1) {
		base[seg] = cloneConfigValue(value);
	} else {
		base[seg] = setNestedNodeCopyOnWrite(base[seg], segments, idx + 1, value);
	}
	return base;
}

export function setSettingPathCopyOnWrite(
	root: Record<string, unknown> | undefined,
	segments: readonly string[],
	value: unknown
): Record<string, unknown> {
	const next = setNestedNodeCopyOnWrite(root, segments, 0, value);
	if (segments.length > 1) {
		const flatKey = segments.join('.');
		if (Object.prototype.hasOwnProperty.call(next, flatKey)) {
			delete next[flatKey];
		}
	}
	return next;
}

export function deleteNestedNodeCopyOnWrite(
	node: Record<string, unknown>,
	segments: readonly string[],
	idx: number
): { next: Record<string, unknown>; changed: boolean } {
	const seg = segments[idx]!;
	if (!Object.prototype.hasOwnProperty.call(node, seg)) {
		return { next: node, changed: false };
	}
	if (idx === segments.length - 1) {
		const next = { ...node };
		delete next[seg];
		return { next, changed: true };
	}
	const child = node[seg];
	if (!isPlainConfigObject(child)) {
		return { next: node, changed: false };
	}
	const sub = deleteNestedNodeCopyOnWrite(child, segments, idx + 1);
	if (!sub.changed) {
		return { next: node, changed: false };
	}
	const next = { ...node };
	if (Object.keys(sub.next).length === 0) {
		delete next[seg];
	} else {
		next[seg] = sub.next;
	}
	return { next, changed: true };
}

export function deleteSettingPathCopyOnWrite(
	root: Record<string, unknown>,
	segments: readonly string[]
): Record<string, unknown> {
	let next = deleteNestedNodeCopyOnWrite(root, segments, 0).next;
	if (segments.length > 1) {
		const flatKey = segments.join('.');
		if (Object.prototype.hasOwnProperty.call(next, flatKey)) {
			if (next === root) next = { ...root };
			delete next[flatKey];
		}
	}
	return next === root ? { ...root } : next;
}

