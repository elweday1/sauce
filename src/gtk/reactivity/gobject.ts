/**
 * Svelte 5 reactive bridges for GObject, Gio, and GLib services.
 *
 * All primitives are built on `createSubscriber` from `svelte/reactivity`, meaning
 * GObject signals, GLib timers, file monitors, and subprocesses are lazily started
 * ONLY when read inside an active Svelte effect/template and automatically torn down
 * when no longer observed.
 */

import '../runtime/polyfills.js';
import { createSubscriber } from 'svelte/reactivity';
import { getGI } from '../runtime/gi.js';
import { connectManaged, safeRemoveSource } from '../runtime/signal-scope.js';
import { toKebabCase, toSnakeCase } from '../renderer/properties.js';

export interface ReactiveBox<T> {
	readonly current: T;
}

export interface WritableReactiveBox<T> {
	current: T;
}

/**
 * Binds any GObject property (`notify::<prop>`) into a lazy Svelte 5 reactive box.
 *
 * ```ts
 * const pct = gprop(battery, 'percentage', (p) => Math.round(p * 100));
 * // Read in template: {pct.current}%
 * // Write (when no transform): active.current = true
 * ```
 */
export function gprop<T = any>(
	obj: any,
	propName: string
): WritableReactiveBox<T>;
export function gprop<T = any, R = T>(
	obj: any,
	propName: string,
	transform: (value: T) => R
): ReactiveBox<R>;
export function gprop<T = any, R = T>(
	obj: any,
	propName: string,
	transform?: (value: T) => R
): WritableReactiveBox<T> | ReactiveBox<R> {
	const kebab = toKebabCase(propName);
	const snake = toSnakeCase(propName);
	const signal = `notify::${kebab}`;

	const subscribe = createSubscriber((update) => {
		if (!obj || typeof obj.connect !== 'function') return;
		return connectManaged(obj, signal, () => update());
	});

	const readRaw = (): T => {
		if (!obj) return undefined as unknown as T;
		if (snake in obj) return obj[snake];
		if (propName in obj) return obj[propName];
		const getter = `get_${snake}`;
		if (typeof obj[getter] === 'function') return obj[getter]();
		return undefined as unknown as T;
	};

	return {
		get current(): any {
			subscribe();
			const raw = readRaw();
			return transform ? transform(raw) : raw;
		},
		set current(value: T) {
			if (!obj) return;
			if (snake in obj) {
				obj[snake] = value;
			} else if (propName in obj) {
				obj[propName] = value;
			} else {
				const setter = `set_${snake}`;
				if (typeof obj[setter] === 'function') obj[setter](value);
			}
		}
	};
}

/**
 * Turns any GObject signal into a lazy Svelte 5 reactive value.
 *
 * ```ts
 * const lastNotif = gsignal(notifd, 'notified', null, (_prev, _self, id) => notifd.get_notification(id));
 * ```
 */
export function gsignal<T>(
	obj: any,
	signalName: string,
	initialValue: T,
	reducer: (prev: T, ...args: any[]) => T
): ReactiveBox<T> {
	let value = initialValue;

	const subscribe = createSubscriber((update) => {
		if (!obj || typeof obj.connect !== 'function') return;
		return connectManaged(obj, signalName, (...args: any[]) => {
			value = reducer(value, ...args);
			update();
		});
	});

	return {
		get current(): T {
			subscribe();
			return value;
		}
	};
}

/**
 * Turns any `Gio.ListModel` (such as `Gdk.Display.get_monitors()` or `Gtk.StringList`)
 * into a lazy Svelte 5 reactive JS array synced to `items-changed`.
 */
export function glist<T = any>(model: any): ReactiveBox<T[]> {
	const readAll = (): T[] => {
		if (!model || typeof model.get_n_items !== 'function') return [];
		const n = model.get_n_items();
		const out: T[] = new Array(n);
		for (let i = 0; i < n; i++) {
			out[i] = model.get_item(i);
		}
		return out;
	};

	const subscribe = createSubscriber((update) => {
		if (!model || typeof model.connect !== 'function') return;
		return connectManaged(model, 'items-changed', () => update());
	});

	return {
		get current(): T[] {
			subscribe();
			return readAll();
		}
	};
}

function createCleanLauncher(Gio: any, GLib: any, flags: number): any {
	const launcher = new Gio.SubprocessLauncher({ flags });
	const curPreload = GLib?.getenv?.('LD_PRELOAD');
	if (curPreload && (curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))) {
		const filtered = curPreload
			.split(/[:\s]+/)
			.filter((e: string) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell'));
		if (filtered.length === 0) {
			launcher.unsetenv('LD_PRELOAD');
		} else {
			launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
		}
	}
	return launcher;
}

/**
 * Runs an external command asynchronously without blocking the GTK4 main loop.
 * Uses `Gio.Subprocess` in GJS and strips internal `svelte-gjs` preload libraries from child envs.
 */
export function execAsync(command: string | string[]): Promise<string> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio || !GLib) {
		return Promise.reject(new Error('[svelte-gjs] execAsync requires GJS Gio/GLib.'));
	}

	let argv: string[];
	if (Array.isArray(command)) {
		argv = command;
	} else {
		const [ok, parsed] = GLib.shell_parse_argv(command);
		if (!ok || !parsed) {
			return Promise.reject(new Error(`[svelte-gjs] Failed to parse command: ${command}`));
		}
		argv = parsed;
	}

	return new Promise((resolve, reject) => {
		try {
			const launcher = createCleanLauncher(
				Gio,
				GLib,
				Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
			);
			const proc = launcher.spawnv(argv);
			proc.communicate_utf8_async(null, null, (_p: any, res: any) => {
				try {
					const [, stdout, stderr] = proc.communicate_utf8_finish(res);
					if (proc.get_successful()) {
						resolve((stdout ?? '').trim());
					} else {
						reject(new Error((stderr ?? stdout ?? `Command failed: ${argv.join(' ')}`).trim()));
					}
				} catch (err) {
					reject(err);
				}
			});
		} catch (err) {
			reject(err);
		}
	});
}

/**
 * Reads a UTF-8 file synchronously via GLib (useful for `/proc` and `/sys` telemetry).
 *
 * @deprecated Prefer `readFileTextAsync()` to avoid blocking the GTK4 main loop;
 * retained for synchronous startup and backward-compatibility paths.
 */
export function readFileText(path: string): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_get_contents) return null;
	try {
		const [ok, bytes] = GLib.file_get_contents(path);
		if (!ok || !bytes) return null;
		return new TextDecoder('utf-8').decode(bytes);
	} catch {
		return null;
	}
}

/**
 * Reads a UTF-8 file asynchronously via `Gio.File.load_contents_async` without blocking
 * the GTK4 main loop. Returns `null` if the file cannot be read or Gio is unavailable.
 */
export function readFileTextAsync(path: string, cancellable: any = null): Promise<string | null> {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File?.new_for_path) {
		return Promise.resolve(null);
	}
	return new Promise<string | null>((resolve) => {
		try {
			const file = Gio.File.new_for_path(path);
			file.load_contents_async(cancellable, (f: any, res: any) => {
				try {
					const [ok, contents] = f.load_contents_finish(res);
					if (!ok || !contents) {
						resolve(null);
						return;
					}
					resolve(new TextDecoder('utf-8').decode(contents));
				} catch {
					resolve(null);
				}
			});
		} catch {
			resolve(null);
		}
	});
}

export interface PollOptions {
	/**
	 * Optional gate checked reactively and before each poll tick.
	 * While returning `true`, timer scheduling suspends completely (zero wakeups)
	 * and resumes immediately when it flips back to `false`.
	 */
	paused?: () => boolean;
}

/**
 * Lazy reactive poller backed by `GLib.timeout_add_seconds` (for whole-second intervals >= 1s,
 * enabling GLib/kernel timer coalescing for CPU deep C-states), `GLib.timeout_add`, or
 * `setTimeout` fallback, driven by `createSubscriber`.
 * Automatically stops polling whenever nothing observes `.current` or `options.paused()` is `true`.
 */
export function poll<T>(
	intervalMs: number,
	initialValue: T,
	getter: (prev: T) => T | Promise<T>,
	options?: PollOptions
): ReactiveBox<T> {
	let value = initialValue;
	let currentlyPaused = false;
	let syncPauseState: ((pausedNow: boolean) => void) | null = null;
	let pauseSyncQueued = false;

	const isPaused = (): boolean => {
		if (!options?.paused) return false;
		try {
			return Boolean(options.paused());
		} catch {
			return false;
		}
	};

	const subscribe = createSubscriber((update) => {
		let cancelled = false;
		let inFlight = false;
		let inSetup = false;
		currentlyPaused = false;

		const notifyUpdate = () => {
			if (cancelled) return;
			if (inSetup) {
				queueMicrotask(() => {
					if (!cancelled) update();
				});
			} else {
				update();
			}
		};

		const runOnce = () => {
			if (cancelled || inFlight || currentlyPaused || isPaused()) return;
			try {
				const res = getter(value);
				if (res && typeof (res as Promise<T>).then === 'function') {
					inFlight = true;
					(res as Promise<T>).then(
						(next) => {
							inFlight = false;
							if (!cancelled && next !== value) {
								value = next;
								notifyUpdate();
							}
						},
						() => {
							inFlight = false;
							// Keep previous value on transient command errors
						}
					);
				} else if (res !== value) {
					value = res as T;
					notifyUpdate();
				}
			} catch {
				inFlight = false;
				// Keep previous value on transient errors
			}
		};

		const GLib = getGI('GLib', '2.0');
		const hasGlibTimers = Boolean(
			(GLib?.timeout_add_seconds || GLib?.timeout_add) &&
				(GLib?.Source?.remove || GLib?.source_remove)
		);

		let activeSourceId: number | null = null;
		let activeTimeout: ReturnType<typeof setTimeout> | null = null;

		const clearTimer = () => {
			if (activeSourceId !== null) {
				const id = activeSourceId;
				activeSourceId = null;
				safeRemoveSource(GLib, id);
			}
			if (activeTimeout !== null) {
				clearTimeout(activeTimeout);
				activeTimeout = null;
			}
		};

		const scheduleNext = () => {
			if (cancelled || currentlyPaused) return;
			if (activeSourceId !== null || activeTimeout !== null) return;
			const useSeconds =
				intervalMs >= 1000 &&
				intervalMs % 1000 === 0 &&
				typeof GLib?.timeout_add_seconds === 'function';

			if (hasGlibTimers) {
				const cb = () => {
					activeSourceId = null;
					if (cancelled) return GLib.SOURCE_REMOVE ?? false;
					if (isPaused()) {
						currentlyPaused = true;
						return GLib.SOURCE_REMOVE ?? false;
					}
					runOnce();
					scheduleNext();
					return GLib.SOURCE_REMOVE ?? false;
				};
				if (useSeconds) {
					activeSourceId = GLib.timeout_add_seconds(
						GLib.PRIORITY_DEFAULT_IDLE ?? 200,
						Math.round(intervalMs / 1000),
						cb
					);
				} else {
					activeSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, intervalMs, cb);
				}
				return;
			}

			activeTimeout = setTimeout(() => {
				activeTimeout = null;
				if (cancelled) return;
				if (isPaused()) {
					currentlyPaused = true;
					return;
				}
				runOnce();
				scheduleNext();
			}, intervalMs);
		};

		const syncPaused = (pausedNow: boolean) => {
			if (cancelled || pausedNow === currentlyPaused) return;
			currentlyPaused = pausedNow;
			clearTimer();
			if (!pausedNow) {
				runOnce();
				scheduleNext();
			}
		};
		syncPauseState = syncPaused;

		currentlyPaused = isPaused();
		if (!currentlyPaused) {
			inSetup = true;
			try {
				runOnce();
			} finally {
				inSetup = false;
			}
			scheduleNext();
		}

		return () => {
			cancelled = true;
			syncPauseState = null;
			clearTimer();
		};
	});

	return {
		get current(): T {
			subscribe();
			if (options?.paused) {
				const pausedNow = isPaused();
				if (syncPauseState && pausedNow !== currentlyPaused && !pauseSyncQueued) {
					pauseSyncQueued = true;
					queueMicrotask(() => {
						pauseSyncQueued = false;
						syncPauseState?.(isPaused());
					});
				}
			}
			return value;
		}
	};
}

/**
 * Streams stdout lines from a long-running subprocess into a lazy Svelte 5 reactive box.
 * Automatically sends graceful `SIGTERM` before `force_exit()` and closes stdout when no longer observed.
 */
export function subprocess<T>(
	command: string | string[],
	initialValue: T,
	onLine: (line: string, prev: T) => T
): ReactiveBox<T> {
	let value = initialValue;

	const subscribe = createSubscriber((update) => {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio || !GLib) return;

		let argv: string[];
		if (Array.isArray(command)) {
			argv = command;
		} else {
			const [ok, parsed] = GLib.shell_parse_argv(command);
			if (!ok || !parsed) return;
			argv = parsed;
		}

		let proc: any = null;
		let stdout: any = null;
		let exited = false;
		let forceKillSourceId: number | null = null;
		let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
		const cancellable = new Gio.Cancellable();

		const clearKillTimer = () => {
			if (forceKillSourceId !== null) {
				const id = forceKillSourceId;
				forceKillSourceId = null;
				safeRemoveSource(GLib, id);
			}
			if (forceKillTimer !== null) {
				clearTimeout(forceKillTimer);
				forceKillTimer = null;
			}
		};

		const closeStdout = () => {
			if (!stdout) return;
			const s = stdout;
			stdout = null;
			try {
				s.close?.(null);
			} catch {
				// ignore
			}
		};

		try {
			const launcher = createCleanLauncher(Gio, GLib, Gio.SubprocessFlags.STDOUT_PIPE);
			proc = launcher.spawnv(argv);
			if (typeof proc?.wait_async === 'function') {
				try {
					proc.wait_async(null, (p: any, res: any) => {
						exited = true;
						clearKillTimer();
						try {
							p.wait_finish?.(res);
						} catch {
							// ignore
						}
					});
				} catch {
					// ignore
				}
			}

			stdout = new Gio.DataInputStream({
				base_stream: proc.get_stdout_pipe(),
				close_base_stream: true
			});

			const readNext = () => {
				if (!stdout) return;
				const currentStream = stdout;
				currentStream.read_line_async(
					GLib.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(_stream: any, res: any) => {
						try {
							const [lineBytes] = currentStream.read_line_finish_utf8(res);
							if (lineBytes === null) {
								closeStdout();
								return;
							}
							const next = onLine(lineBytes, value);
							if (next !== value) {
								value = next;
								update();
							}
							readNext();
						} catch {
							// Stream closed or cancelled
							closeStdout();
						}
					}
				);
			};

			readNext();
		} catch (err) {
			closeStdout();
			console.error('[svelte-gjs] Failed to spawn subprocess:', err);
		}

		return () => {
			try {
				cancellable.cancel();
			} catch {
				// ignore
			}
			closeStdout();
			if (proc && !exited) {
				const targetProc = proc;
				let sentSigterm = false;
				if (typeof targetProc.send_signal === 'function') {
					try {
						// Graceful SIGTERM (15) first before escalating to SIGKILL via force_exit()
						targetProc.send_signal(15);
						sentSigterm = true;
					} catch {
						sentSigterm = false;
					}
				}
				if (sentSigterm) {
					const escalate = () => {
						forceKillSourceId = null;
						forceKillTimer = null;
						if (exited) return;
						try {
							if (!targetProc.get_if_exited?.() && !targetProc.get_if_signaled?.()) {
								targetProc.force_exit?.();
							}
						} catch {
							// ignore
						}
					};
					if (GLib?.timeout_add) {
						forceKillSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, 500, () => {
							escalate();
							return GLib.SOURCE_REMOVE ?? false;
						});
					} else {
						forceKillTimer = setTimeout(escalate, 500);
					}
				} else {
					try {
						targetProc.force_exit?.();
					} catch {
						// ignore
					}
				}
			}
		};
	});

	return {
		get current(): T {
			subscribe();
			return value;
		}
	};
}

/**
 * Watches a file via `Gio.FileMonitor` and reactively updates when it changes on disk.
 */
export function monitorFile<T>(
	path: string,
	initialValue: T,
	reader: (content: string | null, prev: T) => T
): ReactiveBox<T> {
	let value = initialValue;

	const subscribe = createSubscriber((update) => {
		const Gio = getGI('Gio', '2.0');
		if (!Gio) return;

		let disposed = false;
		let readSeq = 0;
		let activeCancellable: any = null;

		const cancelPendingRead = () => {
			if (!activeCancellable) return;
			try {
				activeCancellable.cancel?.();
			} catch {
				// ignore
			}
			activeCancellable = null;
		};

		const refresh = () => {
			if (disposed) return;
			const seq = ++readSeq;
			cancelPendingRead();
			const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
			activeCancellable = cancellable;
			void readFileTextAsync(path, cancellable)
				.then((content) => {
					if (disposed || seq !== readSeq) return;
					if (activeCancellable === cancellable) {
						activeCancellable = null;
					}
					const next = reader(content, value);
					if (next !== value) {
						value = next;
						update();
					}
				})
				.catch(() => {
					if (activeCancellable === cancellable) {
						activeCancellable = null;
					}
				});
		};

		refresh();

		const file = Gio.File.new_for_path(path);
		let monitor: any = null;
		let id: number | null = null;
		try {
			monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
			id = monitor.connect('changed', (_m: any, _f: any, _o: any, eventType: number) => {
				if (
					eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
					eventType === Gio.FileMonitorEvent.CHANGED ||
					eventType === Gio.FileMonitorEvent.CREATED
				) {
					refresh();
				}
			});
		} catch {
			// ignore
		}

		return () => {
			disposed = true;
			cancelPendingRead();
			if (monitor && id !== null) {
				try {
					monitor.disconnect(id);
					monitor.cancel();
				} catch {
					// ignore
				}
			}
		};
	});

	return {
		get current(): T {
			subscribe();
			return value;
		}
	};
}
