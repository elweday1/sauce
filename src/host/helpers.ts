

import type { ModuleContext, ServiceKey } from './types.ts';

export interface ModuleSlot<Cfg = Record<string, unknown>> {
	readonly get: () => ModuleContext<Cfg> | null;
	readonly set: (ctx: ModuleContext<Cfg> | null) => void;
	readonly bind: (ctx: ModuleContext<Cfg>) => () => void;
	readonly is: (ctx: ModuleContext<Cfg> | null | undefined) => boolean;
	readonly use: <T = unknown>(key: ServiceKey) => T | null;
	readonly config: <D extends Partial<Cfg> = Partial<Cfg>>(defaults?: D) => Cfg & D;
}

/** Creates a reactive-safe module context singleton slot with scoped auto-unbind. */
export function createModuleSlot<Cfg = Record<string, unknown>>(): ModuleSlot<Cfg> {
	let current: ModuleContext<Cfg> | null = null;
	return {
		get: () => current,
		set: (ctx) => {
			current = ctx;
		},
		bind: (ctx) => {
			current = ctx;
			const unbind = () => {
				if (current === ctx) current = null;
			};
			ctx.scope?.add?.(unbind);
			return unbind;
		},
		is: (ctx) => current === ctx,
		use: <T = unknown>(key: ServiceKey) => current?.useOptional<T>(key) ?? null,
		config: <D extends Partial<Cfg> = Partial<Cfg>>(defaults?: D) =>
			({ ...(defaults ?? {}), ...(current?.config ?? {}) }) as Cfg & D
	};
}

export interface StateChannel<T extends object> {
	readonly get: () => T;
	readonly set: (next: T | Partial<T>) => T;
	readonly subscribe: (cb: (snap: T) => void) => () => void;
	readonly reset: (clearListeners?: boolean) => void;
}

/** Lightweight shallow-cloned state + listener broadcast channel for overlay modules. */
export function createStateChannel<T extends object>(
	initial: T,
	onEmit?: (snap: T) => void
): StateChannel<T> {
	let state: T = { ...initial };
	const listeners = new Set<(snap: T) => void>();
	const notify = (): T => {
		const snap = { ...state };
		for (const cb of [...listeners]) {
			try {
				cb(snap);
			} catch {
				// isolate listener errors
			}
		}
		onEmit?.(snap);
		return snap;
	};
	return {
		get: () => ({ ...state }),
		set: (next) => {
			state = { ...state, ...next };
			return notify();
		},
		subscribe: (cb) => {
			listeners.add(cb);
			return () => {
				listeners.delete(cb);
			};
		},
		reset: (clearListeners = true) => {
			state = { ...initial };
			if (clearListeners) listeners.clear();
		}
	};
}

/** Subscribes a map of event handlers on `ctx` and returns a single LIFO unsubscribe cleanup. */
export function bindEvents(
	ctx: Pick<ModuleContext<any>, 'on'>,
	handlers: Record<string, (payload: any, ev?: any) => unknown>
): () => void {
	const offs = Object.entries(handlers).map(([event, fn]) =>
		ctx.on(event, (payload, ev) => {
			fn(payload, ev);
		})
	);
	return () => {
		for (let i = offs.length - 1; i >= 0; i--) offs[i]?.();
	};
}

/** Intercepts setter writes on `fields` of `target` (own or prototype accessors) and invokes `onChange`. */
export function watchObjectFields<T extends object>(
	target: T,
	fields: readonly (keyof T)[],
	onChange: () => void
): () => void {
	const restores: Array<() => void> = [];
	const proto = Object.getPrototypeOf(target) as object | null;
	for (const key of fields) {
		const ownDesc = Object.getOwnPropertyDescriptor(target, key);
		const protoDesc = proto ? Object.getOwnPropertyDescriptor(proto, key) : undefined;
		if (protoDesc && protoDesc.configurable && (protoDesc.get || protoDesc.set)) {
			Object.defineProperty(target, key, {
				configurable: true,
				enumerable: protoDesc.enumerable,
				...(protoDesc.get ? { get: () => protoDesc.get!.call(target) } : {}),
				...(protoDesc.set
					? {
							set: (value: unknown) => {
								protoDesc.set!.call(target, value);
								onChange();
							}
						}
					: {})
			});
			restores.push(() => {
				if (ownDesc) Object.defineProperty(target, key, ownDesc);
				else Reflect.deleteProperty(target, key);
			});
		} else if (ownDesc && ownDesc.configurable && 'value' in ownDesc && ownDesc.writable) {
			let current = ownDesc.value;
			Object.defineProperty(target, key, {
				configurable: true,
				enumerable: ownDesc.enumerable,
				get: () => current,
				set: (value: unknown) => {
					current = value;
					onChange();
				}
			});
			restores.push(() => Object.defineProperty(target, key, ownDesc));
		}
	}
	return () => {
		for (let i = restores.length - 1; i >= 0; i--) restores[i]!();
	};
}

/** Parses an IPC toggle argument (`on|true|1`, `off|false|0`, or toggle against `current`). */
export function parseToggleArg(arg: string | undefined, current: boolean): boolean {
	const clean = (arg ?? 'toggle').trim().toLowerCase();
	if (clean === 'on' || clean === 'true' || clean === '1') return true;
	if (clean === 'off' || clean === 'false' || clean === '0') return false;
	return !current;
}

/** Parses a positive integer step argument from IPC, falling back to `fallback`. */
export function parseStepArg(arg: string | undefined, fallback: number): number {
	if (!arg) return fallback;
	const n = Number(arg);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

/** Parses a boolean config option (`boolean | 'true' | 'on' | 'false' | 'off'`). */
export function parseBoolOption(raw: unknown, fallback: boolean): boolean {
	if (typeof raw === 'boolean') return raw;
	if (raw === 'true' || raw === 'on') return true;
	if (raw === 'false' || raw === 'off') return false;
	return fallback;
}

/** Parses and clamps a rounded integer config option to `[min, max]`. */
export function parseIntOption(raw: unknown, fallback: number, min: number, max: number): number {
	const n = Number(raw);
	return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

/** Parses an object or JSON-object string passed to an IPC handler, or returns `null`. */
export function parseJsonIpcArg(raw: unknown): Record<string, unknown> | null {
	if (!raw) return null;
	if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (trimmed.startsWith('{')) {
			try {
				const parsed = JSON.parse(trimmed);
				return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: null;
			} catch {
				return null;
			}
		}
	}
	return null;
}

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
			// sauce-lint-allow core/no-raw-js-timers: Layer-1 withTimeout primitive cleared in finally()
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

