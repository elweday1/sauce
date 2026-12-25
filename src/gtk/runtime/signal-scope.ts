/**
 * Leak-free GObject signal & GLib source lifetime management (`SignalScope`, `connectManaged`).
 *
 * Eliminates unstored `.connect()` leaks, double-disconnect warnings on disposed GObjects,
 * and orphaned `GLib.timeout_add` / `GLib.idle_add` timers across widgets and attachments.
 */

import { getGI } from './gi.js';

/**
 * Safely removes a GLib main-loop source ID only if it still exists on the default MainContext,
 * preventing `GLib-CRITICAL: Source ID ... was not found when attempting to remove it` warnings.
 */
export function safeRemoveSource(GLib: any, id: number): void {
	if (!GLib || !Number.isFinite(id) || id <= 0) return;
	try {
		const ctx = GLib.MainContext?.default?.();
		if (typeof ctx?.find_source_by_id === 'function') {
			if (!ctx.find_source_by_id(id)) return;
		}
		if (typeof GLib.Source?.remove === 'function') {
			GLib.Source.remove(id);
		} else if (typeof GLib.source_remove === 'function') {
			GLib.source_remove(id);
		}
	} catch {
		// ignore already-removed source
	}
}

/**
 * Safely detaches a `Gtk.EventController` from `widget` after GTK4's current event/crossing
 * controller list traversal unwinds (`0x2602ea` UAF guard).
 *
 * Sets propagation phase to `NONE` immediately so the controller becomes inert synchronously,
 * then defers `widget.remove_controller(ctrl)` via `GLib.idle_add` (falling back synchronously
 * in headless Node environments).
 */
export function safeRemoveController(widget: any, ctrl: any): void {
	if (!widget || !ctrl || typeof widget.remove_controller !== 'function') return;
	try {
		if (typeof ctrl.set_propagation_phase === 'function') {
			const Gtk = getGI('Gtk', '4.0');
			ctrl.set_propagation_phase(Gtk?.PropagationPhase?.NONE ?? 0);
		}
	} catch {
		// ignore disposed controller
	}

	const removeNow = () => {
		try {
			if (typeof ctrl.get_widget === 'function' && ctrl.get_widget() !== widget) return;
			widget.remove_controller(ctrl);
		} catch {
			// ignore already-destroyed widget or controller
		}
	};

	const GLib = getGI('GLib', '2.0');
	if (typeof GLib?.idle_add === 'function') {
		try {
			GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, () => {
				removeNow();
				return GLib.SOURCE_REMOVE ?? false;
			});
			return;
		} catch {
			// fall back to synchronous removal if idle_add fails
		}
	}

	removeNow();
}

/**
 * Safely disconnects a single GObject signal handler if still connected.
 */
function safeDisconnect(obj: any, id: number): void {
	if (!obj || typeof obj.disconnect !== 'function') return;
	try {
		const GObject = getGI('GObject', '2.0');
		if (
			typeof GObject?.signal_handler_is_connected === 'function' &&
			typeof obj === 'object' &&
			GObject?.Object &&
			obj instanceof GObject.Object
		) {
			if (!GObject.signal_handler_is_connected(obj, id)) return;
		}
		obj.disconnect(id);
	} catch {
		// Object may already be disposed or finalized
	}
}

/**
 * Connects a signal handler to any GObject / mock emitter and returns an idempotent,
 * disposal-safe cleanup function guarded by `GObject.signal_handler_is_connected`.
 */
export function connectManaged(
	obj: any,
	signal: string,
	fn: (...args: any[]) => any
): () => void {
	if (!obj || typeof obj.connect !== 'function') {
		return () => {};
	}
	let id: number;
	try {
		id = obj.connect(signal, fn);
	} catch {
		return () => {};
	}
	let active = true;
	return () => {
		if (!active) return;
		active = false;
		safeDisconnect(obj, id);
	};
}

/**
 * Composable lifetime scope for GObject signal connections, GLib timers/idles,
 * and arbitrary teardown callbacks. Call `dispose()` once on unmount to clean up everything
 * in reverse registration order without leaks or double-frees.
 */
export class SignalScope {
	private _cleanups = new Set<() => void>();
	private _children = new Set<SignalScope>();
	private _parent: SignalScope | null = null;
	private _disposed = false;
	private _onError?: (err: unknown) => void;

	constructor(options?: { onError?: (err: unknown) => void }) {
		this._onError = options?.onError;
	}

	private _handleError(err: unknown): void {
		if (this._onError) {
			try {
				this._onError(err);
			} catch {
				// Never allow fault handler error to escape
			}
			return;
		}
		const g = globalThis as Record<string, any>;
		if (typeof g.logError === 'function') {
			g.logError(err, '[SignalScope] Callback error');
		} else {
			console.error('[SignalScope] Callback error:', err);
		}
	}

	/** Whether this scope has already been disposed. */
	get disposed(): boolean {
		return this._disposed;
	}

	/** Number of currently active managed resources (including active child scopes). */
	get size(): number {
		return this._cleanups.size + this._children.size;
	}

	/**
	 * Creates a hierarchical child scope torn down children-first (LIFO) when the parent disposes.
	 * If this scope is already disposed, returns an already-disposed child scope.
	 */
	child(options?: { onError?: (err: unknown) => void }): SignalScope {
		const sub = new SignalScope({ onError: options?.onError ?? this._onError });
		if (this._disposed) {
			sub.dispose();
			return sub;
		}
		sub._parent = this;
		this._children.add(sub);
		return sub;
	}

	/**
	 * Connects a signal on `obj` and tracks it for automatic disconnect on `dispose()`.
	 * Returns an individual disposer that also unregisters itself from the scope.
	 */
	connect(obj: any, signal: string, fn: (...args: any[]) => any): () => void {
		if (this._disposed) return () => {};
		const guarded = (...args: any[]) => {
			if (this._disposed) return undefined;
			try {
				return fn(...args);
			} catch (err) {
				this._handleError(err);
				return undefined;
			}
		};
		const disconnect = connectManaged(obj, signal, guarded);
		return this.add(disconnect);
	}

	/**
	 * Registers a millisecond timeout backed by `GLib.timeout_add` (or `setTimeout` in Node/tests).
	 * Return `true` from `fn` to keep repeating; return `false` or `void` for a one-shot timer.
	 */
	timeout(ms: number, fn: () => boolean | void, priority?: number): () => void {
		if (this._disposed) return () => {};
		const delay = Math.max(0, Math.round(ms));
		const GLib = getGI('GLib', '2.0');

		if (typeof GLib?.timeout_add === 'function') {
			let sourceId: number | null = null;
			let disposer: (() => void) | null = null;
			const prio = priority ?? GLib.PRIORITY_DEFAULT ?? 0;

			sourceId = GLib.timeout_add(prio, delay, () => {
				let keep = false;
				try {
					keep = fn() === true;
				} catch (err) {
					this._handleError(err);
				} finally {
					if (!keep) {
						sourceId = null;
						if (disposer) this._cleanups.delete(disposer);
					}
				}
				return keep ? (GLib.SOURCE_CONTINUE ?? true) : (GLib.SOURCE_REMOVE ?? false);
			});

			disposer = this.add(() => {
				if (sourceId !== null) {
					const id = sourceId;
					sourceId = null;
					safeRemoveSource(GLib, id);
				}
			});
			return disposer;
		}

		// Headless / Node.js fallback
		let timer: ReturnType<typeof setTimeout> | null = null;
		let active = true;
		let disposer: (() => void) | null = null;

		const schedule = () => {
			timer = setTimeout(() => {
				timer = null;
				if (!active) return;
				let keep = false;
				try {
					keep = fn() === true;
				} catch (err) {
					this._handleError(err);
				}
				if (keep && active) {
					schedule();
				} else {
					active = false;
					if (disposer) this._cleanups.delete(disposer);
				}
			}, delay);
		};
		schedule();

		disposer = this.add(() => {
			active = false;
			if (timer !== null) {
				clearTimeout(timer);
				timer = null;
			}
		});
		return disposer;
	}

	/**
	 * Registers a second-granularity timer backed by `GLib.timeout_add_seconds`
	 * (energy-efficient coalesced wakeup) with `setTimeout` fallback.
	 * Return `true` from `fn` to repeat; return `false` or `void` for one-shot.
	 */
	timeoutSeconds(sec: number, fn: () => boolean | void, priority?: number): () => void {
		if (this._disposed) return () => {};
		const seconds = Math.max(0, Math.round(sec));
		const GLib = getGI('GLib', '2.0');

		if (typeof GLib?.timeout_add_seconds === 'function') {
			let sourceId: number | null = null;
			let disposer: (() => void) | null = null;
			const prio = priority ?? GLib.PRIORITY_DEFAULT ?? 0;

			sourceId = GLib.timeout_add_seconds(prio, seconds, () => {
				let keep = false;
				try {
					keep = fn() === true;
				} catch (err) {
					this._handleError(err);
				} finally {
					if (!keep) {
						sourceId = null;
						if (disposer) this._cleanups.delete(disposer);
					}
				}
				return keep ? (GLib.SOURCE_CONTINUE ?? true) : (GLib.SOURCE_REMOVE ?? false);
			});

			disposer = this.add(() => {
				if (sourceId !== null) {
					const id = sourceId;
					sourceId = null;
					safeRemoveSource(GLib, id);
				}
			});
			return disposer;
		}

		return this.timeout(seconds * 1000, fn, priority);
	}

	/**
	 * Registers an idle callback backed by `GLib.idle_add` (or `setTimeout(..., 0)` in Node/tests).
	 * Return `true` from `fn` to continue running on subsequent idles; `false` or `void` for one-shot.
	 */
	idle(fn: () => boolean | void, priority?: number): () => void {
		if (this._disposed) return () => {};
		const GLib = getGI('GLib', '2.0');

		if (typeof GLib?.idle_add === 'function') {
			let sourceId: number | null = null;
			let disposer: (() => void) | null = null;
			const prio = priority ?? GLib.PRIORITY_DEFAULT_IDLE ?? 200;

			sourceId = GLib.idle_add(prio, () => {
				let keep = false;
				try {
					keep = fn() === true;
				} catch (err) {
					this._handleError(err);
				} finally {
					if (!keep) {
						sourceId = null;
						if (disposer) this._cleanups.delete(disposer);
					}
				}
				return keep ? (GLib.SOURCE_CONTINUE ?? true) : (GLib.SOURCE_REMOVE ?? false);
			});

			disposer = this.add(() => {
				if (sourceId !== null) {
					const id = sourceId;
					sourceId = null;
					safeRemoveSource(GLib, id);
				}
			});
			return disposer;
		}

		return this.timeout(0, fn, priority);
	}

	/**
	 * Registers any arbitrary cleanup function (e.g. removing a `Gtk.EventController` or
	 * `remove_tick_callback`) into this scope. Returns an idempotent individual disposer.
	 */
	add(cleanupFn: () => void): () => void {
		if (this._disposed) {
			try {
				cleanupFn();
			} catch {
				// Never allow late teardown error to escape
			}
			return () => {};
		}
		let disposed = false;
		const wrapped = () => {
			if (disposed) return;
			disposed = true;
			this._cleanups.delete(wrapped);
			try {
				cleanupFn();
			} catch {
				// Never allow one teardown error to block remaining cleanups
			}
		};
		this._cleanups.add(wrapped);
		return wrapped;
	}

	/**
	 * Disposes all child scopes (children-first, LIFO) and all tracked signals, timers, idles,
	 * and custom cleanups in reverse (LIFO) order. Safe to call multiple times.
	 */
	dispose(): void {
		if (this._disposed) return;
		this._disposed = true;
		if (this._parent) {
			this._parent._children.delete(this);
			this._parent = null;
		}
		if (this._children.size > 0) {
			const children = Array.from(this._children);
			this._children.clear();
			for (let i = children.length - 1; i >= 0; i--) {
				try {
					children[i]._parent = null;
					children[i].dispose();
				} catch {
					// ignore child scope teardown error
				}
			}
		}
		if (this._cleanups.size === 0) return;
		const list = Array.from(this._cleanups);
		this._cleanups.clear();
		for (let i = list.length - 1; i >= 0; i--) {
			try {
				list[i]();
			} catch {
				// ignore
			}
		}
	}
}
