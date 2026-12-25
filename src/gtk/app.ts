/**
 * Application lifecycle and component mounting API for GTK4 / Libadwaita / GJS.
 */

import './runtime/polyfills.js';
import { getContext, mount, unmount } from 'svelte';
import { flushPendingCss, loadCss, inlineStyleManager } from './css/index.js';
import { ensureLayerShellPreload, sanitizePreloadEnv } from './layer-shell/index.js';
import { getGI, requireGI } from './runtime/gi.js';
import { logGtkError } from './runtime/log.js';
import { safeRemoveSource, SignalScope } from './runtime/signal-scope.js';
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
	/** Async hook awaited while the GLib main loop is still alive on SIGINT/SIGTERM/autoQuitMs before `app.quit()`. */
	beforeQuit?: () => Promise<void> | void;
	/** Max ms to wait for `beforeQuit` before forcing `app.quit()` (default: 4000). */
	shutdownTimeoutMs?: number;
}

/**
 * Dev-mode Apple-style Render Hitch Monitor (`SHELL_PERF_TRACE=1`):
 * - Tracks `Gdk.FrameClock` `GdkFrameTimings` Hitch Time Ratio (`ms/s`)
 * - Detects and logs any GTK main-loop stall exceeding `250ms`
 */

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

	const appScope = new SignalScope();
	let mounted: MountedGtkApp | null = null;
	let autoQuitSourceId: number | null = null;
	let disposePerfMonitor: (() => void) | null = null;
	const cssDisposers: Array<() => void> = [];

	const reportError = (context: string, err: unknown) => {
		if (options.onError) {
			try {
				options.onError(err);
			} catch (cbErr) {
				logGtkError('svelte-gjs', 'Error inside onError handler:', cbErr);
			}
		} else {
			logGtkError('svelte-gjs', `${context}:`, err);
		}
	};

	const removeGLibSource = (id: number) => {
		safeRemoveSource(GLib, id);
	};


	setGtkEventErrorHandler((err, info) => {
		reportError(`Event error on <${info.tag}> (${info.type})`, err);
	});

	appScope.connect(app, 'activate', () => {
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
				requestGracefulQuit();
				return GLib.SOURCE_REMOVE ?? false;
			});
		}
	});

	// Install clean SIGINT/SIGTERM handlers so `kill` / `systemctl stop` runs async teardown
	// while the GLib main loop is STILL alive, before calling `app.quit()`.
	// Prefer `GLibUnix.signal_add` (GJS 1.80+) to avoid deprecated `GLib.unix_signal_add` warnings.
	let quitting = false;
	const requestGracefulQuit = () => {
		if (quitting) {
			app.quit();
			return;
		}
		quitting = true;
		if (!options.beforeQuit) {
			app.quit();
			return;
		}
		const maxMs = typeof options.shutdownTimeoutMs === 'number' && options.shutdownTimeoutMs > 0
			? Math.round(options.shutdownTimeoutMs)
			: 4000;
		let finished = false;
		const finishQuit = () => {
			if (finished) return;
			finished = true;
			if (deadlineId !== null) {
				removeGLibSource(deadlineId);
				deadlineId = null;
			}
			app.quit();
		};
		let deadlineId: number | null = null;
		if (GLib?.timeout_add) {
			deadlineId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, maxMs, () => {
				deadlineId = null;
				finishQuit();
				return GLib.SOURCE_REMOVE ?? false;
			});
		}
		Promise.resolve()
			.then(() => options.beforeQuit?.())
			.catch((err) => reportError('Error during beforeQuit', err))
			.finally(finishQuit);
	};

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
					requestGracefulQuit();
					return GLib?.SOURCE_REMOVE ?? false;
				});
				signalSources.add(sid);
			} catch {
				// ignore on non-unix environments
			}
		}
	}

	appScope.connect(app, 'shutdown', () => {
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
						logGtkError('svelte-gjs', 'Error during unmount:', err);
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
		appScope.dispose();
	});

	const argv = options.argv ?? ((globalThis as Record<string, any>).ARGV as string[] | undefined) ?? [];
	return app.run(argv);
}
