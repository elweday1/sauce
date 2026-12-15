/**
 * Application lifecycle and component mounting API for GTK4 / Libadwaita / GJS.
 */

import './runtime/polyfills.js';
import { getContext, mount, unmount } from 'svelte';
import { flushPendingCss, loadCss, loadCssFile, inlineStyleManager } from './css/index.js';
import { ensureLayerShellPreload, sanitizePreloadEnv } from './layer-shell/index.js';
import { getGI, requireGI } from './runtime/gi.js';
import { safeRemoveSource } from './runtime/signal-scope.js';
import { createRootNode, renderer, type GtkElementNode } from './renderer/index.js';
import { setGtkEventErrorHandler } from './renderer/events.js';
import type { ContainerKind, GtkWidgetLike } from './renderer/types.js';

export const APP_CONTEXT_KEY = Symbol('svelte-gjs:app');

export interface MountGtkOptions<Props extends Record<string, any> = Record<string, any>> {
	/** Existing GTK widget to mount inside. If omitted, creates a virtual top-level root (for `<window>`s). */
	target?: GtkWidgetLike;
	/** Explicit container kind if mounting inside a custom widget (defaults to `'box'` for widgets, `'root'` for app). */
	container?: ContainerKind;
	/** Optional `Gtk.Application` / `Adw.Application` instance for top-level windows. */
	app?: any;
	/** Props passed to the root Svelte component. */
	props?: Props;
	/** Additional Svelte context entries. */
	context?: Map<any, any>;
	/** Optional error transformer forwarded to Svelte's `mount()` for `<svelte:boundary>`. */
	transformError?: (error: unknown) => unknown;
	/** Optional global error handler invoked on render/mount/unmount errors. */
	onError?: (error: unknown) => void;
}

export interface MountedGtkApp<Exports = Record<string, any>> {
	component: Exports;
	root: GtkElementNode;
	unmount: () => Promise<void>;
}

/**
 * Mounts a Svelte 5 component into either a virtual application root (supporting one or more
 * top-level `<window>` / `<adw-applicationwindow>` elements) or any existing GTK widget.
 */
export function mountGtk<
	Props extends Record<string, any> = Record<string, any>,
	Exports extends Record<string, any> = Record<string, any>
>(
	Component: any,
	options: MountGtkOptions<Props> = {}
): MountedGtkApp<Exports> {
	flushPendingCss();

	const root = createRootNode({
		widget: options.target,
		container: options.container,
		app: options.app
	});

	const ctx = new Map<any, any>(options.context ?? []);
	if (options.app) {
		ctx.set(APP_CONTEXT_KEY, options.app);
	}

	const effectiveTransformError =
		options.transformError || options.onError
			? (error: unknown) => {
					try {
						options.onError?.(error);
					} catch {
						// ignore errors thrown inside user error callback
					}
					return options.transformError ? options.transformError(error) : error;
				}
			: undefined;

	const component = mount(Component, {
		target: root as any,
		renderer: renderer as any,
		props: (options.props ?? {}) as any,
		context: ctx,
		...(effectiveTransformError ? { transformError: effectiveTransformError } : {})
	}) as Exports;

	// Flush any inline styles created during initial mount
	if (inlineStyleManager.getRules().size > 0) {
		inlineStyleManager.flush();
	}

	let unmounted = false;
	return {
		component,
		root,
		async unmount() {
			if (unmounted) return;
			unmounted = true;
			try {
				await unmount(component as any);
			} catch (err) {
				options.onError?.(err);
				throw err;
			}
		}
	};
}

/**
 * Returns the active `Gtk.Application` / `Adw.Application` inside any Svelte component
 * mounted via `runApp()` or `mountGtk({ app })`, or falls back to `Gio.Application.get_default()`
 * when called outside a Svelte component lifecycle (e.g. module `start()` hooks or async callbacks).
 */
export function getApp<T = any>(): T | undefined {
	try {
		const ctxApp = getContext<T>(APP_CONTEXT_KEY);
		if (ctxApp !== undefined) return ctxApp;
	} catch {
		// Outside Svelte component render/mount context — fall back to Gio default app
	}
	try {
		const Gio = getGI('Gio', '2.0');
		const defApp = Gio?.Application?.get_default?.();
		if (defApp) return defApp as T;
	} catch {
		// ignore outside GJS
	}
	return undefined;
}

export interface RunAppOptions<Props extends Record<string, any> = Record<string, any>> {
	/** Reverse-DNS application ID (e.g. `'dev.sveltegjs.Demo'`). */
	applicationId?: string;
	/** Use `Adw.Application` (Libadwaita) instead of plain `Gtk.Application`. */
	adwaita?: boolean;
	/** Automatically preload `libgtk4-layer-shell.so` on Wayland so LayerShell windows work without manual `LD_PRELOAD`. */
	layerShell?: boolean;
	/** Enable native Wayland `ext-background-effect-v1` backdrop blur for LayerShell windows & popovers. */
	blur?: boolean;
	/** Corner radius (px) for rounded LayerShell window blur (default: 12). */
	blurRadius?: number;
	/** Corner radius (px) for rounded popover blur (default: 16). */
	popoverBlurRadius?: number;
	/** Extra font directories exposed to Pango/Fontconfig (e.g. Material Symbols Rounded). */
	fontDirs?: string[];
	/** Optional Gio.ApplicationFlags (defaults to `DEFAULT_FLAGS`). */
	flags?: number;
	/** Inline global CSS string loaded on activate. */
	css?: string;
	/** Path to a CSS file loaded on activate (supports live hot-reload when `watchCss: true`). */
	cssFile?: string;
	/** Watch `cssFile` for live changes via `Gio.FileMonitor`. */
	watchCss?: boolean;
	/** Keep application running even when all windows close (useful for daemon/bars). */
	hold?: boolean;
	/** Props passed to the root Svelte component (in addition to `app`). */
	props?: Props;
	/** Optional CLI argv passed to `app.run(argv)` (defaults to GJS `ARGV` / `[]`). */
	argv?: string[];
	/** Auto-quit after N milliseconds (handy for automated smoke tests). */
	autoQuitMs?: number;
	/** Optional error transformer forwarded to Svelte's `mount()` for `<svelte:boundary>`. */
	transformError?: (error: unknown) => unknown;
	/** Global error hook invoked on mount, boundary, lifecycle, or shutdown unmount errors. */
	onError?: (err: unknown) => void;
	/** Enable dev-mode Render Hitch Monitor (also enabled automatically via `SHELL_PERF_TRACE=1`). */
	perfTrace?: boolean;
	/** Callback invoked right after the root component is mounted. */
	onMounted?: (mounted: MountedGtkApp, app: any) => void;
}

/**
 * Dev-mode Apple-style Render Hitch Monitor (`SHELL_PERF_TRACE=1`):
 * - Tracks `Gdk.FrameClock` `GdkFrameTimings` Hitch Time Ratio (`ms/s`)
 * - Detects and logs any GTK main-loop stall exceeding `250ms`
 */
function installRenderHitchMonitor(app: any, GLib: any): () => void {
	const cleanups: Array<() => void> = [];
	const trackedClocks = new WeakSet<object>();
	const STALL_INTERVAL_MS = 100;
	const STALL_THRESHOLD_MS = 250;
	const REPORT_WINDOW_US = 2_000_000;

	const nowMonoUs = (): number =>
		typeof GLib?.get_monotonic_time === 'function' ? Number(GLib.get_monotonic_time()) : Date.now() * 1000;

	// 1. Main-loop stall watchdog (> 250ms)
	if (typeof GLib?.timeout_add === 'function') {
		let lastTickUs = nowMonoUs();
		const stallSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, STALL_INTERVAL_MS, () => {
			const nowUs = nowMonoUs();
			const elapsedMs = (nowUs - lastTickUs) / 1000;
			const stallMs = elapsedMs - STALL_INTERVAL_MS;
			lastTickUs = nowUs;
			if (stallMs > STALL_THRESHOLD_MS) {
				console.warn(
					`[shell-perf] Main-loop stall detected: ${stallMs.toFixed(1)}ms (tick interval ${elapsedMs.toFixed(1)}ms)`
				);
			}
			return GLib.SOURCE_CONTINUE ?? true;
		});
		cleanups.push(() => {
			safeRemoveSource(GLib, stallSourceId);
		});
	}

	// 2. Gdk.FrameClock GdkFrameTimings Hitch Time Ratio (ms/s)
	let windowStartUs = nowMonoUs();
	let windowHitchMs = 0;
	let windowHitchCount = 0;
	let windowMaxHitchMs = 0;

	const flushHitchReport = (nowUs: number) => {
		const spanUs = nowUs - windowStartUs;
		if (spanUs < REPORT_WINDOW_US) return;
		if (windowHitchCount > 0) {
			const spanSec = spanUs / 1_000_000;
			const ratioMsPerSec = windowHitchMs / spanSec;
			const severity =
				ratioMsPerSec >= 10 ? 'critical' : ratioMsPerSec >= 5 ? 'warning' : 'acceptable';
			console.warn(
				`[shell-perf] Render Hitch Time Ratio: ${ratioMsPerSec.toFixed(1)} ms/s ` +
					`(${windowHitchCount} hitches, max ${windowMaxHitchMs.toFixed(1)}ms, severity=${severity})`
			);
		}
		windowStartUs = nowUs;
		windowHitchMs = 0;
		windowHitchCount = 0;
		windowMaxHitchMs = 0;
	};

	const attachFrameClock = (clock: any) => {
		if (!clock || typeof clock !== 'object' || trackedClocks.has(clock)) return;
		if (typeof clock.connect !== 'function') return;
		trackedClocks.add(clock);

		let lastProcessedFrame = -1;
		let prevFrameNum = -1;
		let prevFrameUs = 0;

		const sigId = clock.connect('after-paint', () => {
			try {
				const latest = Number(clock.get_frame_counter?.() ?? -1);
				const histStart = Number(clock.get_history_start?.() ?? latest);
				const fromFrame = Math.max(histStart, lastProcessedFrame + 1);

				for (let f = fromFrame; f <= latest; f++) {
					const timings = clock.get_timings?.(f);
					if (!timings) continue;
					if (typeof timings.get_complete === 'function' && !timings.get_complete()) {
						break;
					}
					lastProcessedFrame = f;

					const refreshUs = Number(timings.get_refresh_interval?.() ?? 0) || 16_667;
					const presentationUs = Number(timings.get_presentation_time?.() ?? 0);
					const predictedUs = Number(timings.get_predicted_presentation_time?.() ?? 0);
					const frameUs = Number(timings.get_frame_time?.() ?? 0);

					let hitchMs = 0;
					if (presentationUs > 0 && predictedUs > 0) {
						const overrunUs = presentationUs - predictedUs;
						if (overrunUs > refreshUs * 0.5) {
							hitchMs = overrunUs / 1000;
						}
					} else if (frameUs > 0 && prevFrameUs > 0 && f === prevFrameNum + 1) {
						const deltaUs = frameUs - prevFrameUs;
						if (deltaUs > refreshUs * 1.5) {
							hitchMs = (deltaUs - refreshUs) / 1000;
						}
					}

					if (frameUs > 0) {
						prevFrameNum = f;
						prevFrameUs = frameUs;
					}

					if (hitchMs > 0) {
						windowHitchMs += hitchMs;
						windowHitchCount++;
						if (hitchMs > windowMaxHitchMs) windowMaxHitchMs = hitchMs;
					}
				}

				flushHitchReport(nowMonoUs());
			} catch {
				// ignore transient frame clock introspection issues
			}
		});

		cleanups.push(() => {
			try {
				clock.disconnect?.(sigId);
			} catch {
				// ignore
			}
		});
	};

	const watchWindow = (win: any) => {
		if (!win) return;
		const existingClock = win.get_frame_clock?.();
		if (existingClock) {
			attachFrameClock(existingClock);
			return;
		}
		if (typeof win.connect === 'function') {
			let realizeId: number | null = null;
			realizeId = win.connect('realize', () => {
				if (realizeId !== null) {
					try {
						win.disconnect?.(realizeId);
					} catch {
						// ignore
					}
					realizeId = null;
				}
				attachFrameClock(win.get_frame_clock?.());
			});
			cleanups.push(() => {
				if (realizeId !== null) {
					try {
						win.disconnect?.(realizeId);
					} catch {
						// ignore
					}
					realizeId = null;
				}
			});
		}
	};

	try {
		const existingWindows = app.get_windows?.();
		if (Array.isArray(existingWindows)) {
			for (const w of existingWindows) watchWindow(w);
		}
	} catch {
		// ignore
	}

	if (typeof app.connect === 'function') {
		try {
			const winAddedId = app.connect('window-added', (_a: any, win: any) => {
				watchWindow(win);
			});
			cleanups.push(() => {
				try {
					app.disconnect?.(winAddedId);
				} catch {
					// ignore
				}
			});
		} catch {
			// ignore
		}
	}

	return () => {
		for (const fn of cleanups.splice(0)) {
			try {
				fn();
			} catch {
				// ignore
			}
		}
	};
}

/**
 * Bootstraps and runs a full GTK4 or Libadwaita application with a Svelte 5 root component.
 * Returns the process exit status code.
 */
export function runApp<Props extends Record<string, any> = Record<string, any>>(
	RootComponent: any,
	options: RunAppOptions<Props> = {}
): number {
	if (options.layerShell || options.blur || (options.fontDirs && options.fontDirs.length > 0)) {
		ensureLayerShellPreload({
			blur: options.blur,
			blurRadius: options.blurRadius,
			popoverBlurRadius: options.popoverBlurRadius,
			fontDirs: options.fontDirs
		});
	}

	const Gtk = requireGI('Gtk', '4.0');
	const Gio = requireGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	const Adw = options.adwaita ? requireGI('Adw', '1') : null;

	const AppClass = Adw ? Adw.Application : Gtk.Application;
	const app = new AppClass({
		application_id: options.applicationId ?? 'dev.sveltegjs.App',
		flags: options.flags ?? Gio.ApplicationFlags.DEFAULT_FLAGS
	});

	let mounted: MountedGtkApp | null = null;
	let autoQuitSourceId: number | null = null;
	let disposePerfMonitor: (() => void) | null = null;
	const cssDisposers: Array<() => void> = [];

	const reportError = (context: string, err: unknown) => {
		if (options.onError) {
			try {
				options.onError(err);
			} catch (cbErr) {
				console.error('[svelte-gjs] Error inside onError handler:', cbErr);
			}
		} else {
			console.error(`[svelte-gjs] ${context}:`, err);
		}
	};

	const removeGLibSource = (id: number) => {
		safeRemoveSource(GLib, id);
	};

	const perfTraceEnabled =
		options.perfTrace === true ||
		GLib?.getenv?.('SHELL_PERF_TRACE') === '1' ||
		(typeof process !== 'undefined' && process.env?.SHELL_PERF_TRACE === '1');

	if (perfTraceEnabled) {
		disposePerfMonitor = installRenderHitchMonitor(app, GLib);
	}

	setGtkEventErrorHandler((err, info) => {
		reportError(`Event error on <${info.tag}> (${info.type})`, err);
	});

	app.connect('activate', () => {
		if (mounted) {
			// Application already running — raise active window if present
			app.get_active_window?.()?.present?.();
			return;
		}

		// Strip internal LD_PRELOAD and temporary FONTCONFIG_FILE immediately before mounting
		// so child CLI helpers and launched user apps never inherit shell preload libraries.
		sanitizePreloadEnv();

		flushPendingCss();

		if (options.css) {
			cssDisposers.push(loadCss(options.css));
		}
		if (options.cssFile) {
			cssDisposers.push(
				loadCssFile(options.cssFile, {
					watch: options.watchCss,
					onError: options.onError
				})
			);
		}

		if (options.hold) {
			app.hold();
		}

		try {
			mounted = mountGtk(RootComponent, {
				app,
				props: {
					...(options.props ?? {}),
					app
				} as any,
				transformError: options.transformError,
				onError: options.onError
			});

			options.onMounted?.(mounted, app);
		} catch (err) {
			reportError('Error mounting root component', err);
		}

		if (typeof options.autoQuitMs === 'number' && options.autoQuitMs >= 0 && GLib?.timeout_add) {
			if (autoQuitSourceId !== null) {
				removeGLibSource(autoQuitSourceId);
				autoQuitSourceId = null;
			}
			autoQuitSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, options.autoQuitMs, () => {
				autoQuitSourceId = null;
				app.quit();
				return GLib.SOURCE_REMOVE ?? false;
			});
		}
	});

	// Install clean SIGINT/SIGTERM handlers so `kill` shuts down GTK cleanly without zombies.
	// Prefer `GLibUnix.signal_add` (GJS 1.80+) to avoid deprecated `GLib.unix_signal_add` warnings.
	const signalSources = new Set<number>();
	const GLibUnix = getGI('GLibUnix', '2.0');
	const addUnixSignal: ((prio: number, sig: number, cb: () => boolean) => number) | null =
		typeof GLibUnix?.signal_add === 'function'
			? (p, s, cb) => GLibUnix.signal_add(p, s, cb)
			: typeof GLib?.unix_signal_add === 'function'
				? (p, s, cb) => GLib.unix_signal_add(p, s, cb)
				: null;
	if (addUnixSignal) {
		for (const sig of [2, 15]) {
			try {
				let sid = 0;
				sid = addUnixSignal(GLib?.PRIORITY_DEFAULT ?? 0, sig, () => {
					signalSources.delete(sid);
					app.quit();
					return GLib?.SOURCE_REMOVE ?? false;
				});
				signalSources.add(sid);
			} catch {
				// ignore on non-unix environments
			}
		}
	}

	app.connect('shutdown', () => {
		setGtkEventErrorHandler(null);
		if (autoQuitSourceId !== null) {
			removeGLibSource(autoQuitSourceId);
			autoQuitSourceId = null;
		}
		if (disposePerfMonitor) {
			disposePerfMonitor();
			disposePerfMonitor = null;
		}
		for (const sid of signalSources) {
			removeGLibSource(sid);
		}
		signalSources.clear();
		if (mounted) {
			const m = mounted;
			mounted = null;
			try {
				void m.unmount().catch((err) => {
					if (!options.onError) {
						console.error('[svelte-gjs] Error during unmount:', err);
					}
				});
			} catch (err) {
				reportError('Error during unmount', err);
			}
		}
		for (const dispose of cssDisposers.splice(0)) {
			try {
				dispose();
			} catch {
				// ignore
			}
		}
	});

	const argv = options.argv ?? ((globalThis as Record<string, any>).ARGV as string[] | undefined) ?? [];
	return app.run(argv);
}
