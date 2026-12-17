/**
 * Web-standard polyfills for GJS (SpiderMonkey) required by Svelte 5's client runtime.
 *
 * GJS 1.88 provides `Promise`, `setTimeout`, `setInterval`, `console`, and `TextEncoder`,
 * but omits `queueMicrotask`, `AbortController` / `AbortSignal`, `performance.now()`,
 * `requestAnimationFrame` / `cancelAnimationFrame`, `structuredClone`, `URL` / `URLSearchParams`,
 * `EventTarget` / `Event` / `CustomEvent`, and `matchMedia`.
 */

import { getGI } from './gi.js';
import { SignalScope } from './signal-scope.js';

let installed = false;
const registeredFrameWindows = new Set<any>();

/**
 * Registers a mapped root `Gtk.Window` (or `Adw.Window`) with the coalesced `Gdk.FrameClock`
 * `requestAnimationFrame` scheduler. Optional — `Gtk.Window.list_toplevels()` is also discovered
 * automatically — and returns an unregister cleanup function.
 */
export function registerFrameClockWindow(win: any): () => void {
	if (!win) return () => {};
	registeredFrameWindows.add(win);
	return () => {
		registeredFrameWindows.delete(win);
	};
}

function isMappedFrameWindow(win: any): boolean {
	if (!win) return false;
	if (typeof win.add_tick_callback !== 'function' && typeof win.get_frame_clock !== 'function') {
		return false;
	}
	if (typeof win.get_mapped === 'function') {
		try {
			if (!win.get_mapped()) return false;
		} catch {
			return false;
		}
	}
	if (typeof win.get_visible === 'function') {
		try {
			if (!win.get_visible()) return false;
		} catch {
			return false;
		}
	}
	return true;
}

function findActiveFrameWindow(): any | null {
	for (const win of registeredFrameWindows) {
		if (isMappedFrameWindow(win)) return win;
	}
	try {
		const Gtk = getGI('Gtk', '4.0');
		const toplevels = Gtk?.Window?.list_toplevels?.();
		if (toplevels) {
			if (typeof toplevels.get_n_items === 'function' && typeof toplevels.get_item === 'function') {
				const n = toplevels.get_n_items();
				for (let i = 0; i < n; i++) {
					const win = toplevels.get_item(i);
					if (isMappedFrameWindow(win)) return win;
				}
			} else if (Array.isArray(toplevels)) {
				for (const win of toplevels) {
					if (isMappedFrameWindow(win)) return win;
				}
			}
		}
	} catch {
		// Headless or before Gtk.init()
	}
	return null;
}

interface GLibLike {
	get_monotonic_time?: () => number;
	timeout_add?: (priority: number, interval: number, cb: () => boolean) => number;
	idle_add?: (priority: number, cb: () => boolean) => number;
	Source?: { remove: (id: number) => boolean };
	PRIORITY_DEFAULT_IDLE?: number;
	SOURCE_REMOVE?: boolean;
}

function getGLib(): GLibLike | null {
	try {
		const g = (globalThis as Record<string, unknown>).__svelte_gjs_glib as GLibLike | undefined;
		if (g) return g;
		const importsObj = (globalThis as Record<string, any>).imports;
		if (importsObj?.gi?.GLib) return importsObj.gi.GLib as GLibLike;
	} catch {
		// Not running in GJS
	}
	return null;
}

class PolyfillAbortSignal {
	aborted = false;
	reason: unknown = undefined;
	onabort: ((event: { type: 'abort'; target: PolyfillAbortSignal }) => void) | null = null;
	private _listeners = new Set<(event: { type: 'abort'; target: PolyfillAbortSignal }) => void>();

	addEventListener(
		type: string,
		listener: ((event: { type: 'abort'; target: PolyfillAbortSignal }) => void) | { handleEvent: (e: any) => void } | null,
		options?: boolean | { once?: boolean }
	): void {
		if (type !== 'abort' || !listener) return;
		const fn =
			typeof listener === 'function'
				? listener
				: (ev: { type: 'abort'; target: PolyfillAbortSignal }) => listener.handleEvent(ev);
		const once = typeof options === 'object' && options?.once;
		if (this.aborted) {
			return;
		}
		if (once) {
			const wrapper = (ev: { type: 'abort'; target: PolyfillAbortSignal }) => {
				this._listeners.delete(wrapper);
				fn(ev);
			};
			this._listeners.add(wrapper);
		} else {
			this._listeners.add(fn);
		}
	}

	removeEventListener(type: string, listener: any): void {
		if (type !== 'abort' || !listener) return;
		this._listeners.delete(listener);
	}

	throwIfAborted(): void {
		if (this.aborted) {
			throw this.reason;
		}
	}

	_trigger(reason?: unknown): void {
		if (this.aborted) return;
		this.aborted = true;
		if (reason !== undefined) {
			this.reason = reason;
		} else {
			const err = new Error('The operation was aborted.');
			err.name = 'AbortError';
			this.reason = err;
		}
		const event = { type: 'abort' as const, target: this };
		this.onabort?.(event);
		for (const listener of [...this._listeners]) {
			try {
				listener(event);
			} catch (err) {
				console.error('Unhandled error in AbortSignal listener:', err);
			}
		}
		this._listeners.clear();
	}

	static abort(reason?: unknown): PolyfillAbortSignal {
		const signal = new PolyfillAbortSignal();
		signal._trigger(reason);
		return signal;
	}

	static timeout(ms: number): PolyfillAbortSignal {
		const signal = new PolyfillAbortSignal();
		setTimeout(() => {
			const err = new Error('The operation timed out.');
			err.name = 'TimeoutError';
			signal._trigger(err);
		}, ms);
		return signal;
	}

	static any(signals: Iterable<PolyfillAbortSignal>): PolyfillAbortSignal {
		const composite = new PolyfillAbortSignal();
		const list = Array.from(signals);
		for (const sig of list) {
			if (sig?.aborted) {
				composite._trigger(sig.reason);
				return composite;
			}
		}
		const listeners: Array<{ sig: PolyfillAbortSignal; fn: () => void }> = [];
		const cleanup = () => {
			for (const entry of listeners) {
				entry.sig.removeEventListener('abort', entry.fn);
			}
			listeners.length = 0;
		};
		for (const sig of list) {
			if (!sig || typeof sig.addEventListener !== 'function') continue;
			const onAbort = () => {
				cleanup();
				composite._trigger(sig.reason);
			};
			listeners.push({ sig, fn: onAbort });
			sig.addEventListener('abort', onAbort, { once: true });
		}
		return composite;
	}
}

class PolyfillAbortController {
	readonly signal = new PolyfillAbortSignal();

	abort(reason?: unknown): void {
		this.signal._trigger(reason);
	}
}

function cloneValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
	if (value === null || typeof value !== 'object') return value;
	if (seen.has(value as object)) return seen.get(value as object) as T;

	if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
	if (value instanceof RegExp) return new RegExp(value.source, value.flags) as unknown as T;

	if (ArrayBuffer.isView(value)) {
		const Ctor = (value as any).constructor;
		return new Ctor(value) as T;
	}
	if (value instanceof ArrayBuffer) {
		return value.slice(0) as unknown as T;
	}
	if (value instanceof Map) {
		const out = new Map();
		seen.set(value, out);
		for (const [k, v] of value.entries()) {
			out.set(cloneValue(k, seen), cloneValue(v, seen));
		}
		return out as unknown as T;
	}
	if (value instanceof Set) {
		const out = new Set();
		seen.set(value, out);
		for (const v of value.values()) {
			out.add(cloneValue(v, seen));
		}
		return out as unknown as T;
	}
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		seen.set(value, out);
		for (let i = 0; i < value.length; i++) {
			out[i] = cloneValue(value[i], seen);
		}
		return out as unknown as T;
	}

	const out: Record<string, unknown> = {};
	seen.set(value as object, out);
	for (const key of Object.keys(value as Record<string, unknown>)) {
		out[key] = cloneValue((value as Record<string, unknown>)[key], seen);
	}
	return out as T;
}

/**
 * Installs missing Web API polyfills onto `globalThis` (idempotent).
 */
export function installPolyfills(glibOverride?: GLibLike): void {
	const g = globalThis as Record<string, any>;

	if (glibOverride) {
		g.__svelte_gjs_glib = glibOverride;
	}

	if (installed) return;
	installed = true;

	// 1. queueMicrotask
	if (typeof g.queueMicrotask !== 'function') {
		const resolved = Promise.resolve();
		g.queueMicrotask = (callback: () => void) => {
			resolved.then(() => {
				try {
					callback();
				} catch (err) {
					// Surface errors outside the promise chain so they are never silently swallowed
					if (typeof g.setTimeout === 'function') {
						g.setTimeout(() => {
							throw err;
						}, 0);
					} else {
						console.error('Uncaught error in microtask:', err);
					}
				}
			});
		};
	}

	// 2. AbortController & AbortSignal
	if (typeof g.AbortController === 'undefined') {
		g.AbortSignal = PolyfillAbortSignal;
		g.AbortController = PolyfillAbortController;
	}

	// 3. performance.now()
	let monoStartUs: number | null = null;
	if (typeof g.performance === 'undefined') {
		const glib = getGLib();
		const startMono = glib?.get_monotonic_time ? glib.get_monotonic_time() : Date.now() * 1000;
		monoStartUs = glib?.get_monotonic_time ? startMono : null;
		g.performance = {
			timeOrigin: Date.now(),
			now(): number {
				const curGlib = getGLib();
				if (curGlib?.get_monotonic_time) {
					return (curGlib.get_monotonic_time() - startMono) / 1000;
				}
				return Date.now() - startMono / 1000;
			}
		};
	}

	// 4. Coalesced Gdk.FrameClock-backed requestAnimationFrame / cancelAnimationFrame
	//    Batches ALL callbacks onto ONE tick_callback / FrameClock::update per frame, dropping to
	//    0 Hz immediately when idle or unmapped. Falls back to ONE shared 16ms GLib timer if headless.
	if (typeof g.requestAnimationFrame !== 'function') {
		let nextId = 1;
		const pending = new Map<number, (timestamp: number) => void>();
		let activeDriver: { cancel: () => void } | null = null;

		const getFrameTimestampMs = (clock?: any): number => {
			if (monoStartUs !== null && typeof clock?.get_frame_time === 'function') {
				try {
					return (clock.get_frame_time() - monoStartUs) / 1000;
				} catch {
					// fall through
				}
			}
			return g.performance.now();
		};

		const flushBatch = (timestamp: number): void => {
			if (pending.size === 0) return;
			const batch = Array.from(pending.values());
			pending.clear();
			for (const cb of batch) {
				try {
					cb(timestamp);
				} catch (err) {
					console.error('[svelte-gjs] Unhandled error in requestAnimationFrame callback:', err);
				}
			}
		};

		const disarmDriver = (): void => {
			if (!activeDriver) return;
			const drv = activeDriver;
			activeDriver = null;
			drv.cancel();
		};

		const ensureScheduled = (): void => {
			if (activeDriver !== null || pending.size === 0) return;

			const glib = getGLib() ?? getGI('GLib', '2.0');
			const win = findActiveFrameWindow();

			// Primary path: GTK4 Gtk.Widget.add_tick_callback (directly driven by Gdk.FrameClock VSync!)
			if (win && typeof win.add_tick_callback === 'function') {
				let tickId: number | null = null;
				const guardScope = new SignalScope();

				const cancelTick = () => {
					guardScope.dispose();
					if (tickId !== null) {
						const id = tickId;
						tickId = null;
						try {
							win.remove_tick_callback?.(id);
						} catch {
							// window already disposed
						}
					}
				};

				const onWindowUnmapped = () => {
					if (activeDriver?.cancel === cancelTick) {
						activeDriver = null;
					}
					cancelTick();
					// Re-arm onto another mapped window or headless fallback if callbacks remain
					if (pending.size > 0) {
						ensureScheduled();
					}
				};

				guardScope.connect(win, 'unmap', onWindowUnmapped);
				const Gtk = getGI('Gtk', '4.0');
				if (!Gtk?.Window || win instanceof Gtk.Window) {
					guardScope.connect(win, 'destroy', onWindowUnmapped);
				}

				activeDriver = { cancel: cancelTick };
				tickId = win.add_tick_callback((_w: any, clock: any) => {
					flushBatch(getFrameTimestampMs(clock));
					if (pending.size === 0) {
						if (activeDriver?.cancel === cancelTick) {
							activeDriver = null;
						}
						tickId = null;
						guardScope.dispose();
						return glib?.SOURCE_REMOVE ?? false;
					}
					if (!isMappedFrameWindow(win)) {
						if (activeDriver?.cancel === cancelTick) {
							activeDriver = null;
						}
						tickId = null;
						guardScope.dispose();
						ensureScheduled();
						return glib?.SOURCE_REMOVE ?? false;
					}
					return glib?.SOURCE_CONTINUE ?? true;
				});
				return;
			}

			// Secondary path: direct Gdk.FrameClock::update signal
			if (win && typeof win.get_frame_clock === 'function') {
				const clock = win.get_frame_clock();
				if (clock && typeof clock.connect === 'function') {
					const clockScope = new SignalScope();
					let updating = false;

					const cancelClock = () => {
						clockScope.dispose();
						if (updating) {
							updating = false;
							try {
								clock.end_updating?.();
							} catch {
								// ignore
							}
						}
					};

					activeDriver = { cancel: cancelClock };
					clockScope.connect(clock, 'update', () => {
						flushBatch(getFrameTimestampMs(clock));
						if (pending.size === 0 || !isMappedFrameWindow(win)) {
							if (activeDriver?.cancel === cancelClock) {
								activeDriver = null;
							}
							cancelClock();
							if (pending.size > 0) ensureScheduled();
						}
					});
					clockScope.connect(win, 'unmap', () => {
						if (activeDriver?.cancel === cancelClock) {
							activeDriver = null;
						}
						cancelClock();
						if (pending.size > 0) ensureScheduled();
					});
					updating = true;
					try {
						clock.begin_updating?.();
					} catch {
						// ignore
					}
					return;
				}
			}

			// Headless / pre-map fallback: ONE shared 16ms GLib timer (or setTimeout),
			// cancelling immediately as soon as the queue drains (0 Hz idle) or upgrading
			// to Gdk.FrameClock once a mapped window exists.
			if (glib?.timeout_add && glib?.Source?.remove) {
				let sourceId: number | null = null;
				const cancelGlib = () => {
					if (sourceId !== null) {
						const id = sourceId;
						sourceId = null;
						try {
							glib.Source?.remove(id);
						} catch {
							// ignore
						}
					}
				};
				activeDriver = { cancel: cancelGlib };
				sourceId = glib.timeout_add(glib.PRIORITY_DEFAULT_IDLE ?? 200, 16, () => {
					flushBatch(g.performance.now());
					if (pending.size === 0) {
						sourceId = null;
						if (activeDriver?.cancel === cancelGlib) activeDriver = null;
						return glib.SOURCE_REMOVE ?? false;
					}
					// Upgrade seamlessly to Gdk.FrameClock if a mapped window has appeared
					if (findActiveFrameWindow()) {
						sourceId = null;
						if (activeDriver?.cancel === cancelGlib) activeDriver = null;
						ensureScheduled();
						return glib.SOURCE_REMOVE ?? false;
					}
					return glib.SOURCE_CONTINUE ?? true;
				});
				return;
			}

			let timer: ReturnType<typeof setTimeout> | null = null;
			const cancelTimeout = () => {
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
			};
			const armTimeout = () => {
				timer = setTimeout(() => {
					timer = null;
					flushBatch(g.performance.now());
					if (pending.size === 0) {
						if (activeDriver?.cancel === cancelTimeout) activeDriver = null;
						return;
					}
					if (findActiveFrameWindow()) {
						if (activeDriver?.cancel === cancelTimeout) activeDriver = null;
						ensureScheduled();
						return;
					}
					armTimeout();
				}, 16);
			};
			activeDriver = { cancel: cancelTimeout };
			armTimeout();
		};

		g.requestAnimationFrame = (cb: (timestamp: number) => void): number => {
			const id = nextId++;
			pending.set(id, cb);
			ensureScheduled();
			return id;
		};

		g.cancelAnimationFrame = (id: number): void => {
			pending.delete(id);
			if (pending.size === 0) {
				disarmDriver();
			}
		};
	}

	// 5. structuredClone
	if (typeof g.structuredClone !== 'function') {
		g.structuredClone = <T>(val: T): T => cloneValue(val);
	}

	// 6. URLSearchParams & URL (required at module load time by `svelte/reactivity`'s SvelteURL/SvelteURLSearchParams)
	if (typeof g.URLSearchParams === 'undefined') {
		class PolyfillURLSearchParams {
			private _entries: Array<[string, string]> = [];

			constructor(init?: string | Record<string, string> | Array<[string, string]> | PolyfillURLSearchParams) {
				if (!init) return;
				if (typeof init === 'string') {
					const str = init.startsWith('?') ? init.slice(1) : init;
					if (!str) return;
					for (const part of str.split('&')) {
						if (!part) continue;
						const eq = part.indexOf('=');
						const k = decodeURIComponent((eq === -1 ? part : part.slice(0, eq)).replace(/\+/g, ' '));
						const v = decodeURIComponent((eq === -1 ? '' : part.slice(eq + 1)).replace(/\+/g, ' '));
						this._entries.push([k, v]);
					}
				} else if (init instanceof PolyfillURLSearchParams) {
					this._entries = init._entries.map(([k, v]) => [k, v]);
				} else if (Array.isArray(init)) {
					for (const [k, v] of init) this._entries.push([String(k), String(v)]);
				} else if (typeof init === 'object') {
					for (const [k, v] of Object.entries(init)) this._entries.push([k, String(v)]);
				}
			}

			get size(): number {
				return this._entries.length;
			}
			append(name: string, value: string): void {
				this._entries.push([String(name), String(value)]);
			}
			delete(name: string, value?: string): void {
				const n = String(name);
				this._entries = this._entries.filter(
					([k, v]) => !(k === n && (value === undefined || v === String(value)))
				);
			}
			get(name: string): string | null {
				const found = this._entries.find(([k]) => k === String(name));
				return found ? found[1] : null;
			}
			getAll(name: string): string[] {
				return this._entries.filter(([k]) => k === String(name)).map(([, v]) => v);
			}
			has(name: string, value?: string): boolean {
				const n = String(name);
				return this._entries.some(
					([k, v]) => k === n && (value === undefined || v === String(value))
				);
			}
			set(name: string, value: string): void {
				const n = String(name);
				const v = String(value);
				let replaced = false;
				this._entries = this._entries.filter(([k]) => {
					if (k !== n) return true;
					if (!replaced) {
						replaced = true;
						return true;
					}
					return false;
				});
				if (replaced) {
					const idx = this._entries.findIndex(([k]) => k === n);
					this._entries[idx] = [n, v];
				} else {
					this._entries.push([n, v]);
				}
			}
			sort(): void {
				this._entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			}
			entries(): IterableIterator<[string, string]> {
				return this._entries[Symbol.iterator]();
			}
			keys(): IterableIterator<string> {
				return this._entries.map(([k]) => k)[Symbol.iterator]();
			}
			values(): IterableIterator<string> {
				return this._entries.map(([, v]) => v)[Symbol.iterator]();
			}
			forEach(cb: (value: string, key: string, parent: PolyfillURLSearchParams) => void): void {
				for (const [k, v] of this._entries) cb(v, k, this);
			}
			[Symbol.iterator](): IterableIterator<[string, string]> {
				return this.entries();
			}
			toString(): string {
				return this._entries
					.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
					.join('&');
			}
		}
		g.URLSearchParams = PolyfillURLSearchParams;
	}

	if (typeof g.URL === 'undefined') {
		const DEFAULT_PORTS: Record<string, string> = {
			'http:': '80',
			'ws:': '80',
			'https:': '443',
			'wss:': '443',
			'ftp:': '21'
		};

		class PolyfillURL {
			#protocol = '';
			#username = '';
			#password = '';
			#hostname = '';
			#port = '';
			#pathname = '/';
			#hash = '';
			#searchParams: any;

			constructor(url: string | PolyfillURL, base?: string | PolyfillURL) {
				this.#parse(String(url), base !== undefined ? String(base) : undefined);
			}

			#parse(url: string, base?: string): void {
				let full = String(url);
				if (base && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(full)) {
					const b = new PolyfillURL(base);
					full = full.startsWith('/') ? `${b.origin}${full}` : `${b.origin}/${full}`;
				}
				const m = full.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/);
				if (!m) throw new TypeError(`Invalid URL: ${url}`);
				this.#protocol = m[1].toLowerCase();
				this.#username = '';
				this.#password = '';
				this.#hostname = '';
				this.#port = '';
				const authority = m[2] ?? '';
				if (authority) {
					const atIdx = authority.lastIndexOf('@');
					const hostPart = atIdx !== -1 ? authority.slice(atIdx + 1) : authority;
					if (atIdx !== -1) {
						const auth = authority.slice(0, atIdx);
						const colon = auth.indexOf(':');
						this.#username = colon === -1 ? auth : auth.slice(0, colon);
						this.#password = colon === -1 ? '' : auth.slice(colon + 1);
					}
					const colonIdx = hostPart.lastIndexOf(':');
					if (colonIdx !== -1 && !hostPart.endsWith(']')) {
						this.#hostname = hostPart.slice(0, colonIdx);
						const parsedPort = hostPart.slice(colonIdx + 1);
						this.#port = DEFAULT_PORTS[this.#protocol] === parsedPort ? '' : parsedPort;
					} else {
						this.#hostname = hostPart;
					}
				}
				this.#pathname = m[3] || '/';
				this.#searchParams = new g.URLSearchParams(m[4] ?? '');
				this.#hash = m[5] ?? '';
			}

			#hostString(): string {
				return this.#port ? `${this.#hostname}:${this.#port}` : this.#hostname;
			}

			#searchString(): string {
				const s = this.#searchParams.toString();
				return s ? `?${s}` : '';
			}

			get protocol(): string {
				return this.#protocol;
			}
			set protocol(v: string) {
				const raw = String(v).trim().toLowerCase();
				const cleaned = raw.endsWith(':') ? raw : `${raw}:`;
				if (/^[a-z][a-z0-9+.-]*:$/.test(cleaned)) {
					this.#protocol = cleaned;
					if (DEFAULT_PORTS[this.#protocol] === this.#port) {
						this.#port = '';
					}
				}
			}

			get username(): string {
				return this.#username;
			}
			set username(v: string) {
				this.#username = String(v);
			}

			get password(): string {
				return this.#password;
			}
			set password(v: string) {
				this.#password = String(v);
			}

			get hostname(): string {
				return this.#hostname;
			}
			set hostname(v: string) {
				this.#hostname = String(v);
			}

			get port(): string {
				return this.#port;
			}
			set port(v: string) {
				const p = String(v).trim();
				this.#port = DEFAULT_PORTS[this.#protocol] === p ? '' : p;
			}

			get pathname(): string {
				return this.#pathname;
			}
			set pathname(v: string) {
				const s = String(v);
				this.#pathname = s ? (s.startsWith('/') ? s : `/${s}`) : '/';
			}

			get hash(): string {
				return this.#hash;
			}
			set hash(v: string) {
				const s = String(v);
				this.#hash = !s || s === '#' ? '' : s.startsWith('#') ? s : `#${s}`;
			}

			get host(): string {
				return this.#hostString();
			}
			set host(v: string) {
				const str = String(v);
				const colonIdx = str.lastIndexOf(':');
				if (colonIdx !== -1 && !str.endsWith(']')) {
					this.#hostname = str.slice(0, colonIdx);
					const p = str.slice(colonIdx + 1);
					this.#port = DEFAULT_PORTS[this.#protocol] === p ? '' : p;
				} else {
					this.#hostname = str;
					this.#port = '';
				}
			}

			get origin(): string {
				return `${this.#protocol}//${this.#hostString()}`;
			}

			get search(): string {
				return this.#searchString();
			}
			set search(v: string) {
				this.#searchParams = new g.URLSearchParams(String(v));
			}

			get searchParams(): any {
				return this.#searchParams;
			}

			get href(): string {
				const auth = this.#username
					? `${this.#username}${this.#password ? `:${this.#password}` : ''}@`
					: '';
				return `${this.#protocol}//${auth}${this.#hostString()}${this.#pathname}${this.#searchString()}${this.#hash}`;
			}
			set href(v: string) {
				this.#parse(String(v));
			}

			toString(): string {
				return this.href;
			}
			toJSON(): string {
				return this.href;
			}
		}
		g.URL = PolyfillURL;
	}

	// 7. EventTarget / Event / CustomEvent (required by Svelte 5's `$state.snapshot()` check `value instanceof EventTarget`)
	if (typeof g.Event === 'undefined') {
		class PolyfillEvent {
			type: string;
			target: unknown = null;
			currentTarget: unknown = null;
			defaultPrevented = false;
			constructor(type: string) {
				this.type = String(type);
			}
			preventDefault(): void {
				this.defaultPrevented = true;
			}
			stopPropagation(): void {}
			stopImmediatePropagation(): void {}
		}
		g.Event = PolyfillEvent;
	}

	if (typeof g.CustomEvent === 'undefined') {
		class PolyfillCustomEvent extends g.Event {
			detail: unknown;
			constructor(type: string, init?: { detail?: unknown }) {
				super(type);
				this.detail = init?.detail ?? null;
			}
		}
		g.CustomEvent = PolyfillCustomEvent;
	}

	if (typeof g.EventTarget === 'undefined') {
		class PolyfillEventTarget {
			private _listeners = new Map<string, Set<any>>();
			addEventListener(type: string, listener: any): void {
				if (!listener) return;
				let set = this._listeners.get(type);
				if (!set) {
					set = new Set();
					this._listeners.set(type, set);
				}
				set.add(listener);
			}
			removeEventListener(type: string, listener: any): void {
				this._listeners.get(type)?.delete(listener);
			}
			dispatchEvent(event: any): boolean {
				const set = this._listeners.get(event?.type);
				if (!set) return true;
				for (const listener of [...set]) {
					if (typeof listener === 'function') listener(event);
					else listener?.handleEvent?.(event);
				}
				return !event?.defaultPrevented;
			}
		}
		g.EventTarget = PolyfillEventTarget;
	}

	// 8. matchMedia (backed by GTK4 Gtk.Settings & Adw.StyleManager for `svelte/motion`'s
	//    `prefersReducedMotion` and `svelte/reactivity`'s `MediaQuery`)
	if (typeof g.matchMedia !== 'function') {
		g.matchMedia = createGtkMatchMedia;
	}

	// 9. W3C Headers, Response & fetch() (backed by libsoup 3.0 in GJS; Node keeps native fetch)
	if (typeof g.Headers === 'undefined') {
		g.Headers = PolyfillHeaders;
	}
	if (typeof g.Response === 'undefined') {
		g.Response = PolyfillResponse;
	}
	if (typeof g.fetch !== 'function') {
		g.fetch = createSoupFetch();
	}

	// 10. Web Crypto `crypto.getRandomValues()` (backed by /dev/urandom in GJS; Node keeps native crypto)
	if (!g.crypto || typeof g.crypto.getRandomValues !== 'function') {
		const cryptoObj = g.crypto && typeof g.crypto === 'object' ? g.crypto : {};
		cryptoObj.getRandomValues = function getRandomValues<T extends ArrayBufferView>(typedArray: T): T {
			const bytes = new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
			if (bytes.length === 0) return typedArray;
			const Gio = getGI('Gio', '2.0');
			if (Gio?.File?.new_for_path) {
				let stream: any = null;
				try {
					stream = Gio.File.new_for_path('/dev/urandom').read(null);
					let filled = 0;
					while (filled < bytes.length) {
						const gbytes = stream.read_bytes(bytes.length - filled, null);
						const raw =
							typeof gbytes?.get_data === 'function'
								? gbytes.get_data()
								: typeof gbytes?.toArray === 'function'
									? gbytes.toArray()
									: null;
						if (!raw || raw.length === 0) break;
						const chunk = raw instanceof Uint8Array ? raw : Uint8Array.from(raw);
						const take = Math.min(chunk.length, bytes.length - filled);
						bytes.set(chunk.subarray(0, take), filled);
						filled += take;
					}
					if (filled === bytes.length) return typedArray;
				} catch {
					// fall through to pseudo-random fallback if /dev/urandom unavailable
				} finally {
					try {
						stream?.close?.(null);
					} catch {
						// ignore
					}
				}
			}
			for (let i = 0; i < bytes.length; i++) {
				bytes[i] = Math.floor(Math.random() * 256);
			}
			return typedArray;
		};
		g.crypto = cryptoObj;
	}
}

class PolyfillHeaders {
	#map = new Map<string, string>();

	constructor(init?: Record<string, string> | Iterable<readonly [string, string]> | PolyfillHeaders) {
		if (!init) return;
		if (init instanceof PolyfillHeaders || typeof (init as any).forEach === 'function') {
			(init as PolyfillHeaders).forEach((v, k) => this.append(k, v));
		} else if (Symbol.iterator in Object(init)) {
			for (const [k, v] of init as Iterable<readonly [string, string]>) {
				this.append(k, v);
			}
		} else {
			for (const [k, v] of Object.entries(init)) {
				this.append(k, v);
			}
		}
	}

	get(name: string): string | null {
		return this.#map.get(String(name).toLowerCase()) ?? null;
	}

	has(name: string): boolean {
		return this.#map.has(String(name).toLowerCase());
	}

	set(name: string, value: string): void {
		this.#map.set(String(name).toLowerCase(), String(value));
	}

	append(name: string, value: string): void {
		const key = String(name).toLowerCase();
		const prev = this.#map.get(key);
		this.#map.set(key, prev !== undefined ? `${prev}, ${String(value)}` : String(value));
	}

	delete(name: string): void {
		this.#map.delete(String(name).toLowerCase());
	}

	forEach(cb: (value: string, key: string, parent: PolyfillHeaders) => void, thisArg?: unknown): void {
		for (const [k, v] of this.#map.entries()) {
			cb.call(thisArg, v, k, this);
		}
	}

	entries(): IterableIterator<[string, string]> {
		return this.#map.entries();
	}

	keys(): IterableIterator<string> {
		return this.#map.keys();
	}

	values(): IterableIterator<string> {
		return this.#map.values();
	}

	[Symbol.iterator](): IterableIterator<[string, string]> {
		return this.#map.entries();
	}
}

class PolyfillResponse {
	readonly status: number;
	readonly statusText: string;
	readonly ok: boolean;
	readonly headers: PolyfillHeaders;
	readonly url: string;
	#bodyBytes: Uint8Array;
	#bodyUsed = false;

	constructor(
		body: Uint8Array | string = new Uint8Array(0),
		init: {
			status?: number;
			statusText?: string;
			headers?: PolyfillHeaders | Record<string, string>;
			url?: string;
		} = {}
	) {
		this.status = init.status ?? 200;
		this.statusText = init.statusText ?? '';
		this.ok = this.status >= 200 && this.status < 300;
		this.headers =
			init.headers instanceof PolyfillHeaders ? init.headers : new PolyfillHeaders(init.headers);
		this.url = init.url ?? '';
		this.#bodyBytes =
			body instanceof Uint8Array ? body : new TextEncoder().encode(String(body));
	}

	get bodyUsed(): boolean {
		return this.#bodyUsed;
	}

	#consumeBytes(): Uint8Array {
		if (this.#bodyUsed) {
			throw new TypeError('Body has already been read');
		}
		this.#bodyUsed = true;
		return this.#bodyBytes;
	}

	async arrayBuffer(): Promise<ArrayBuffer> {
		const bytes = this.#consumeBytes();
		return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
	}

	async bytes(): Promise<Uint8Array> {
		return this.#consumeBytes().slice();
	}

	async text(): Promise<string> {
		return new TextDecoder('utf-8').decode(this.#consumeBytes());
	}

	async json(): Promise<any> {
		return JSON.parse(await this.text());
	}
}

let cachedSoupSession: any = null;

function createSoupFetch(): (input: unknown, init?: Record<string, any>) => Promise<PolyfillResponse> {
	return (input: unknown, init: Record<string, any> = {}): Promise<PolyfillResponse> => {
		const rawUrl =
			typeof input === 'string'
				? input
				: input && typeof (input as any).url === 'string'
					? (input as any).url
					: String(input ?? '');
		const trimmedUrl = rawUrl.trim();
		if (!trimmedUrl.startsWith('http://') && !trimmedUrl.startsWith('https://')) {
			return Promise.reject(
				new TypeError(`Fetch URL scheme must be http: or https: (got "${trimmedUrl.slice(0, 64)}")`)
			);
		}

		const signal = init?.signal as PolyfillAbortSignal | undefined;
		if (signal?.aborted) {
			const err = new Error('The operation was aborted.');
			err.name = 'AbortError';
			return Promise.reject(err);
		}

		const Soup = getGI('Soup', '3.0');
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Soup?.Session || !Soup?.Message || !GLib) {
			return Promise.reject(new Error('libsoup 3.0 unavailable for fetch()'));
		}

		if (!cachedSoupSession) {
			cachedSoupSession = new Soup.Session();
		}

		const method = String(init?.method ?? 'GET').toUpperCase();
		const msg = Soup.Message.new(method, trimmedUrl);
		if (!msg) {
			return Promise.reject(new TypeError(`Invalid fetch URL: ${trimmedUrl}`));
		}

		const reqHeaders = init?.headers
			? init.headers instanceof PolyfillHeaders
				? init.headers
				: new PolyfillHeaders(init.headers)
			: null;
		if (reqHeaders && msg.request_headers) {
			reqHeaders.forEach((v, k) => {
				msg.request_headers.replace?.(k, v) ?? msg.request_headers.append?.(k, v);
			});
		}

		if (init?.body !== undefined && init.body !== null && GLib.Bytes) {
			const rawBytes =
				init.body instanceof Uint8Array
					? init.body
					: init.body instanceof ArrayBuffer
						? new Uint8Array(init.body)
						: new TextEncoder().encode(String(init.body));
			const ctype = reqHeaders?.get('content-type') ?? 'text/plain;charset=utf-8';
			msg.set_request_body_from_bytes?.(ctype, new GLib.Bytes(rawBytes));
		}

		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
		return new Promise<PolyfillResponse>((resolve, reject) => {
			let settled = false;
			const cleanup = () => {
				signal?.removeEventListener?.('abort', onAbort);
			};
			const onAbort = () => {
				if (settled) return;
				settled = true;
				cleanup();
				try {
					cancellable?.cancel?.();
				} catch {
					// ignore
				}
				const err = new Error('The operation was aborted.');
				err.name = 'AbortError';
				reject(err);
			};
			signal?.addEventListener?.('abort', onAbort, { once: true });

			try {
				cachedSoupSession.send_and_read_async(
					msg,
					GLib.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(sess: any, res: any) => {
						if (settled) return;
						cleanup();
						if (signal?.aborted) {
							const err = new Error('The operation was aborted.');
							err.name = 'AbortError';
							reject(err);
							return;
						}
						try {
							const gbytes = sess.send_and_read_finish(res);
							settled = true;
							const status = Number(msg.get_status?.() ?? msg.status_code ?? 0) || 200;
							const statusText = String(msg.get_reason_phrase?.() ?? '');
							const resHeaders = new PolyfillHeaders();
							msg.get_response_headers?.()?.foreach?.((k: string, v: string) => {
								resHeaders.append(k, v);
							});
							let bytes: Uint8Array = new Uint8Array(0);
							if (gbytes) {
								if (gbytes instanceof Uint8Array) bytes = new Uint8Array(gbytes);
								else if (typeof gbytes.toArray === 'function') {
									const a = gbytes.toArray();
									bytes = new Uint8Array(a);
								} else if (typeof gbytes.get_data === 'function') {
									const a = gbytes.get_data();
									bytes = new Uint8Array(a ?? []);
								}
							}
							const finalUrl = String(msg.get_uri?.()?.to_string?.() ?? trimmedUrl);
							resolve(
								new PolyfillResponse(bytes, {
									status,
									statusText,
									headers: resHeaders,
									url: finalUrl
								})
							);
						} catch (err) {
							settled = true;
							reject(err instanceof Error ? err : new Error(String(err)));
						}
					}
				);
			} catch (err) {
				if (!settled) {
					settled = true;
					cleanup();
					reject(err instanceof Error ? err : new Error(String(err)));
				}
			}
		});
	};
}

function tryGetGioSettings(schemaId: string): { settings: any; schema: any } | null {
	try {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.Settings) return null;
		const source = Gio.SettingsSchemaSource?.get_default?.();
		if (source) {
			const schema = source.lookup(schemaId, true);
			if (!schema) return null;
			return { settings: new Gio.Settings({ schema_id: schemaId }), schema };
		}
		return null;
	} catch {
		return null;
	}
}

function readA11yBooleanKey(schemaId: string, key: string): boolean | null {
	const entry = tryGetGioSettings(schemaId);
	if (!entry) return null;
	try {
		if (typeof entry.schema?.has_key === 'function' && !entry.schema.has_key(key)) {
			return null;
		}
		return Boolean(entry.settings.get_boolean(key));
	} catch {
		return null;
	}
}

function getInitializedGtkSettings(): any | null {
	try {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.Settings?.get_default) return null;
		if (typeof Gtk.is_initialized === 'function' && !Gtk.is_initialized()) return null;
		return Gtk.Settings.get_default() ?? null;
	} catch {
		return null;
	}
}

function getInitializedAdwStyleManager(): any | null {
	try {
		const Adw = getGI('Adw', '1');
		if (!Adw?.StyleManager?.get_default) return null;
		// Do not lazily instantiate AdwStyleManager when libadwaita has not been initialized
		// (plain Gtk.Application), which emits an Adwaita-WARNING on gtk-4.0/settings.ini dark hints.
		if (typeof Adw.is_initialized === 'function' && !Adw.is_initialized()) return null;
		const Gtk = getGI('Gtk', '4.0');
		if (typeof Gtk?.is_initialized === 'function' && !Gtk.is_initialized()) return null;
		return Adw.StyleManager.get_default() ?? null;
	} catch {
		return null;
	}
}

function readGioStringKey(schemaId: string, key: string): string | null {
	const entry = tryGetGioSettings(schemaId);
	if (!entry) return null;
	try {
		if (typeof entry.schema?.has_key === 'function' && !entry.schema.has_key(key)) {
			return null;
		}
		return String(entry.settings.get_string(key) ?? '');
	} catch {
		return null;
	}
}

function evaluateDesktopMediaFeature(feature: string): boolean {
	const cleaned = feature.trim().toLowerCase().replace(/^\(+|\)+$/g, '').trim();
	if (!cleaned || cleaned === 'all' || cleaned === 'screen') return true;
	if (cleaned === 'print') return false;

	const colonIdx = cleaned.indexOf(':');
	if (colonIdx === -1) return false;
	const name = cleaned.slice(0, colonIdx).trim();
	const value = cleaned.slice(colonIdx + 1).trim();

	if (name === 'prefers-reduced-motion') {
		let reduced = false;
		try {
			const settings = getInitializedGtkSettings();
			if (settings && 'gtk_enable_animations' in settings) {
				if (!settings.gtk_enable_animations) reduced = true;
			}
			if (settings && 'gtk_interface_reduced_motion' in settings) {
				const rm = settings.gtk_interface_reduced_motion;
				if (rm === 1 || rm === 'reduce') reduced = true;
			}
		} catch {
			// headless / before Gtk.init
		}
		return value === 'reduce' ? reduced : value === 'no-preference' ? !reduced : false;
	}

	if (name === 'prefers-color-scheme') {
		let prefersDark = false;
		let resolved = false;
		try {
			const adw = getInitializedAdwStyleManager();
			if (adw && typeof adw.get_dark === 'function') {
				prefersDark = Boolean(adw.get_dark());
				resolved = true;
			}
		} catch {
			// ignore
		}
		if (!resolved) {
			try {
				const Gtk = getGI('Gtk', '4.0');
				const settings = getInitializedGtkSettings();
				if (
					settings &&
					'gtk_interface_color_scheme' in settings &&
					Gtk?.InterfaceColorScheme &&
					settings.gtk_interface_color_scheme !== Gtk.InterfaceColorScheme.UNSUPPORTED &&
					settings.gtk_interface_color_scheme !== Gtk.InterfaceColorScheme.DEFAULT
				) {
					prefersDark = settings.gtk_interface_color_scheme === Gtk.InterfaceColorScheme.DARK;
					resolved = true;
				}
			} catch {
				// ignore
			}
		}
		if (!resolved) {
			const scheme = readGioStringKey('org.gnome.desktop.interface', 'color-scheme');
			if (scheme === 'prefer-dark') {
				prefersDark = true;
				resolved = true;
			} else if (scheme === 'prefer-light') {
				prefersDark = false;
				resolved = true;
			}
		}
		if (!resolved) {
			try {
				const settings = getInitializedGtkSettings();
				if (
					settings &&
					!('gtk_interface_color_scheme' in settings) &&
					'gtk_application_prefer_dark_theme' in settings
				) {
					prefersDark = Boolean(settings.gtk_application_prefer_dark_theme);
				}
			} catch {
				// headless / before Gtk.init
			}
		}
		return value === 'dark' ? prefersDark : value === 'light' ? !prefersDark : false;
	}

	if (name === 'prefers-contrast') {
		let highContrast = false;
		let resolved = false;
		try {
			const adw = getInitializedAdwStyleManager();
			if (adw && typeof adw.get_high_contrast === 'function') {
				highContrast = Boolean(adw.get_high_contrast());
				resolved = true;
			}
		} catch {
			// headless / before Gtk.init
		}
		if (!resolved) {
			try {
				const Gtk = getGI('Gtk', '4.0');
				const settings = getInitializedGtkSettings();
				if (
					settings &&
					'gtk_interface_contrast' in settings &&
					Gtk?.InterfaceContrast?.MORE !== undefined &&
					settings.gtk_interface_contrast !== Gtk.InterfaceContrast.UNSUPPORTED
				) {
					highContrast = settings.gtk_interface_contrast === Gtk.InterfaceContrast.MORE;
					resolved = true;
				}
			} catch {
				// ignore
			}
		}
		if (!resolved) {
			const gsettingsVal = readA11yBooleanKey('org.gnome.desktop.a11y.interface', 'high-contrast');
			if (gsettingsVal !== null) {
				highContrast = gsettingsVal;
			}
		}
		if (value === 'more' || value === 'high') return highContrast;
		if (value === 'no-preference') return !highContrast;
		return false;
	}

	if (name === 'prefers-reduced-transparency') {
		let reducedTransparency = false;
		let resolved = false;
		try {
			const adw = getInitializedAdwStyleManager();
			if (adw && typeof adw.get_reduced_transparency === 'function') {
				reducedTransparency = Boolean(adw.get_reduced_transparency());
				resolved = true;
			}
		} catch {
			// ignore
		}
		if (!resolved) {
			try {
				const settings = getInitializedGtkSettings();
				if (settings && 'gtk_interface_reduced_transparency' in settings) {
					const val = settings.gtk_interface_reduced_transparency;
					reducedTransparency = val === true || val === 1 || val === 'reduce';
					resolved = true;
				}
			} catch {
				// ignore
			}
		}
		if (!resolved) {
			const a11yVal = readA11yBooleanKey('org.gnome.desktop.a11y.interface', 'reduced-transparency');
			if (a11yVal !== null) {
				reducedTransparency = a11yVal;
				resolved = true;
			}
		}
		if (!resolved) {
			const ifaceVal = readA11yBooleanKey('org.gnome.desktop.interface', 'reduced-transparency');
			if (ifaceVal !== null) {
				reducedTransparency = ifaceVal;
			}
		}
		if (value === 'reduce') return reducedTransparency;
		if (value === 'no-preference') return !reducedTransparency;
		return false;
	}

	return false;
}

function evaluateDesktopMediaQuery(query: string): boolean {
	const branches = String(query).split(',');
	for (const rawBranch of branches) {
		let branch = rawBranch.trim();
		if (!branch) continue;
		let negate = false;
		if (/^not\s+/i.test(branch)) {
			negate = true;
			branch = branch.replace(/^not\s+/i, '').trim();
		} else if (/^only\s+/i.test(branch)) {
			branch = branch.replace(/^only\s+/i, '').trim();
		}
		const parts = branch.split(/\s+and\s+/i);
		const matched = parts.every((part) => evaluateDesktopMediaFeature(part));
		if (negate ? !matched : matched) return true;
	}
	return false;
}

/**
 * GTK4 / Libadwaita-backed `matchMedia(query)` implementation.
 * Evaluates desktop accessibility/theme queries (`prefers-reduced-motion`, `prefers-color-scheme`,
 * `prefers-contrast`, `prefers-reduced-transparency`) lazily and only subscribes to GObject
 * `notify::` / `Gio.Settings` signals while listeners are attached.
 */
export function createGtkMatchMedia(query: string): {
	readonly media: string;
	readonly matches: boolean;
	onchange: ((ev: any) => void) | null;
	addEventListener: (type: string, listener: any) => void;
	removeEventListener: (type: string, listener: any) => void;
	addListener: (listener: any) => void;
	removeListener: (listener: any) => void;
} {
	const media = String(query);
	const listeners = new Set<any>();
	let signalScope: SignalScope | null = null;
	let lastMatches: boolean | undefined;

	const emitIfChanged = () => {
		const next = evaluateDesktopMediaQuery(media);
		if (lastMatches !== undefined && next === lastMatches) return;
		lastMatches = next;
		const ev = { type: 'change', matches: next, media };
		mql.onchange?.(ev);
		for (const listener of [...listeners]) {
			try {
				if (typeof listener === 'function') listener(ev);
				else listener?.handleEvent?.(ev);
			} catch (err) {
				console.error('[svelte-gjs] Error in matchMedia listener:', err);
			}
		}
	};

	const ensureSignals = () => {
		if (signalScope !== null) return;
		const scope = new SignalScope();
		signalScope = scope;
		lastMatches = evaluateDesktopMediaQuery(media);

		const lower = media.toLowerCase();
		let hasAdwStyleManager = false;
		try {
			const mgr = getInitializedAdwStyleManager();
			if (mgr && typeof mgr.connect === 'function') {
				hasAdwStyleManager = true;
				const props: string[] = [];
				if (lower.includes('prefers-color-scheme')) props.push('dark', 'color-scheme');
				if (lower.includes('prefers-contrast')) props.push('high-contrast');
				if (lower.includes('prefers-reduced-transparency') && typeof mgr.get_reduced_transparency === 'function') {
					props.push('reduced-transparency');
				}
				for (const prop of props) {
					scope.connect(mgr, `notify::${prop}`, emitIfChanged);
				}
			}
		} catch {
			// ignore
		}

		try {
			const settings = getInitializedGtkSettings();
			if (settings && typeof settings.connect === 'function') {
				const props: string[] = [];
				if (lower.includes('prefers-reduced-motion')) {
					props.push('gtk-enable-animations');
					if ('gtk_interface_reduced_motion' in settings) {
						props.push('gtk-interface-reduced-motion');
					}
				}
				// Prefer GTK 4.20+ gtk-interface-color-scheme when Adw.StyleManager is absent;
				// only fall back to deprecated gtk-application-prefer-dark-theme on older GTK4.
				if (!hasAdwStyleManager && lower.includes('prefers-color-scheme')) {
					if ('gtk_interface_color_scheme' in settings) {
						props.push('gtk-interface-color-scheme');
					} else {
						props.push('gtk-application-prefer-dark-theme');
					}
				}
				if (!hasAdwStyleManager && lower.includes('prefers-contrast') && 'gtk_interface_contrast' in settings) {
					props.push('gtk-interface-contrast');
				}
				if (lower.includes('prefers-reduced-transparency') && 'gtk_interface_reduced_transparency' in settings) {
					props.push('gtk-interface-reduced-transparency');
				}
				for (const prop of props) {
					scope.connect(settings, `notify::${prop}`, emitIfChanged);
				}
			}
		} catch {
			// ignore
		}

		// Gio.Settings fallback for `prefers-color-scheme`, `prefers-contrast` (when Adw isn't initialized)
		// and `prefers-reduced-transparency`
		if (!hasAdwStyleManager && lower.includes('prefers-color-scheme')) {
			const iface = tryGetGioSettings('org.gnome.desktop.interface');
			if (iface && (!iface.schema?.has_key || iface.schema.has_key('color-scheme'))) {
				scope.connect(iface.settings, 'changed::color-scheme', emitIfChanged);
			}
		}
		if (!hasAdwStyleManager && lower.includes('prefers-contrast')) {
			const a11y = tryGetGioSettings('org.gnome.desktop.a11y.interface');
			if (a11y && (!a11y.schema?.has_key || a11y.schema.has_key('high-contrast'))) {
				scope.connect(a11y.settings, 'changed::high-contrast', emitIfChanged);
			}
		}
		if (lower.includes('prefers-reduced-transparency')) {
			for (const schemaId of ['org.gnome.desktop.a11y.interface', 'org.gnome.desktop.interface']) {
				const entry = tryGetGioSettings(schemaId);
				if (entry && entry.schema?.has_key?.('reduced-transparency')) {
					scope.connect(entry.settings, 'changed::reduced-transparency', emitIfChanged);
				}
			}
		}
	};

	const teardownSignalsIfIdle = () => {
		if (listeners.size > 0 || signalScope === null) return;
		const scope = signalScope;
		signalScope = null;
		lastMatches = undefined;
		scope.dispose();
	};

	const mql = {
		get media() {
			return media;
		},
		get matches() {
			return evaluateDesktopMediaQuery(media);
		},
		onchange: null as ((ev: any) => void) | null,
		addEventListener(type: string, listener: any) {
			if (type !== 'change' || !listener) return;
			listeners.add(listener);
			ensureSignals();
		},
		removeEventListener(type: string, listener: any) {
			if (type !== 'change' || !listener) return;
			listeners.delete(listener);
			teardownSignalsIfIdle();
		},
		addListener(listener: any) {
			mql.addEventListener('change', listener);
		},
		removeListener(listener: any) {
			mql.removeEventListener('change', listener);
		}
	};

	return mql;
}

// Automatically install polyfills when loaded
installPolyfills();
