/**
 * Wayland Session Lock (`Gtk4SessionLock-1.0` / `ext-session-lock-v1`) integration
 * for building secure native GTK4 lock screens on wlroots/Niri/Hyprland/Sway compositors.
 *
 * `Gtk4SessionLock` ships inside `libgtk4-layer-shell.so`, so apps that already enable
 * `layerShell: true` in `runApp()` automatically satisfy its preload requirement.
 */

import '../runtime/polyfills.js';
import { createSubscriber } from 'svelte/reactivity';
import { getGI } from '../runtime/gi.js';
import type { GtkWidgetLike } from '../renderer/types.js';

export interface SessionLockCallbacks {
	/**
	 * Fired once per connected monitor when `lock()` begins (and again if a monitor is
	 * hotplugged while locked). Call `lock.assignWindow(window, monitor)` and `window.present()`
	 * inside this handler to cover each output.
	 */
	onMonitor?: (monitor: any) => void;
	/**
	 * Fired when a monitor is unplugged/invalidated while locked. Any window assigned via
	 * `assignWindow()` is automatically destroyed if not already destroyed by this handler.
	 */
	onMonitorRemoved?: (monitor: any) => void;
	/** Fired once the compositor confirms the session is securely locked. */
	onLocked?: () => void;
	/** Fired after `unlock()` completes and the lock surface is released. */
	onUnlocked?: () => void;
	/** Fired if the compositor rejects or revokes the session lock. */
	onFailed?: () => void;
}

export interface SessionLockController {
	/** Whether `Gtk4SessionLock-1.0` is available and supported by the active Wayland compositor. */
	readonly isSupported: boolean;
	/** Underlying `Gtk4SessionLock.Instance` GObject (null when unsupported). */
	readonly instance: any | null;
	/** Reactive list of currently active locked `Gdk.Monitor` instances (auto-cleaned on hot-unplug). */
	readonly monitors: readonly any[];
	/** Returns true while the session lock is currently active. */
	isLocked(): boolean;
	/** Requests the compositor to lock the session. Returns false if unsupported or rejected. */
	lock(): boolean;
	/** Releases the active session lock. */
	unlock(): void;
	/** Assigns a `GtkWindow` to a specific `GdkMonitor` under this lock instance. */
	assignWindow(window: GtkWidgetLike | any, monitor: any): boolean;
	/** Returns the currently assigned `GtkWindow` for a monitor, if any. */
	getAssignedWindow(monitor: any): any | null;
	/** Disconnects all signal handlers from the underlying `Gtk4SessionLock.Instance` and monitor list. */
	dispose(): void;
}

/**
 * Returns the `Gtk4SessionLock-1.0` GI namespace if available.
 */
export function getSessionLock(): any | null {
	return getGI('Gtk4SessionLock', '1.0');
}

/**
 * Returns true if `Gtk4SessionLock-1.0` is loaded and supported by the running compositor.
 */
export function isSessionLockSupported(): boolean {
	const SL = getSessionLock();
	if (!SL?.is_supported) return false;
	try {
		return Boolean(SL.is_supported());
	} catch {
		return false;
	}
}

/**
 * Creates a managed `Gtk4SessionLock.Instance` controller with safe lifecycle disposal
 * and automatic monitor hotplug/unplug handling while locked.
 */
export function createSessionLock(callbacks: SessionLockCallbacks = {}): SessionLockController {
	const SL = getSessionLock();
	const supported = isSessionLockSupported();
	let instance: any | null = null;
	const signalIds: number[] = [];

	const trackedMonitors = new Set<any>();
	const assignedWindows = new Map<any, { window: any; destroySignalId: number | null }>();
	let lockingOrLocked = false;
	let monitorList: any = null;
	let monitorListSignalId: number | null = null;
	let notifyMonitors: (() => void) | null = null;

	const subscribeMonitors = createSubscriber((update) => {
		notifyMonitors = update;
		return () => {
			notifyMonitors = null;
		};
	});

	function detachAssignedWindowRecord(monitor: any): any | null {
		const entry = assignedWindows.get(monitor);
		if (!entry) return null;
		assignedWindows.delete(monitor);
		if (entry.destroySignalId !== null) {
			try {
				entry.window?.disconnect?.(entry.destroySignalId);
			} catch {
				// ignore
			}
		}
		return entry.window;
	}

	function destroyWindowForMonitor(monitor: any): void {
		const win = detachAssignedWindowRecord(monitor);
		if (!win) return;
		try {
			if (typeof win.destroy === 'function') {
				win.destroy();
			} else if (typeof win.close === 'function') {
				win.close();
			} else if (typeof win.set_visible === 'function') {
				win.set_visible(false);
			}
		} catch {
			// Window may already be destroyed by Svelte unmount
		}
	}

	function handleMonitorAdded(monitor: any): void {
		if (!monitor || trackedMonitors.has(monitor)) return;
		trackedMonitors.add(monitor);
		notifyMonitors?.();
		callbacks.onMonitor?.(monitor);
	}

	function handleMonitorRemoved(monitor: any): void {
		if (!trackedMonitors.has(monitor)) return;
		trackedMonitors.delete(monitor);
		notifyMonitors?.();
		try {
			callbacks.onMonitorRemoved?.(monitor);
		} finally {
			// If caller/Svelte has not already destroyed the window synchronously, destroy it now
			destroyWindowForMonitor(monitor);
		}
	}

	function syncMonitorsFromDisplayList(list: any): void {
		if (!lockingOrLocked || !list || typeof list.get_n_items !== 'function') return;
		const currentSet = new Set<any>();
		const n = list.get_n_items();
		for (let i = 0; i < n; i++) {
			const mon = list.get_item(i);
			if (mon && (typeof mon.is_valid !== 'function' || mon.is_valid())) {
				currentSet.add(mon);
			}
		}

		// Cleanly remove disconnected monitors and tear down their lock windows
		for (const mon of [...trackedMonitors]) {
			if (!currentSet.has(mon)) {
				handleMonitorRemoved(mon);
			}
		}

		// Immediately provide a lock surface for newly hotplugged monitors
		for (const mon of currentSet) {
			if (!trackedMonitors.has(mon)) {
				handleMonitorAdded(mon);
			}
		}
	}

	function startMonitorWatch(): void {
		if (monitorListSignalId !== null) return;
		const Gdk = getGI('Gdk', '4.0');
		const list = Gdk?.Display?.get_default?.()?.get_monitors?.();
		if (!list || typeof list.connect !== 'function') return;
		monitorList = list;
		monitorListSignalId = list.connect('items-changed', () => {
			syncMonitorsFromDisplayList(list);
		});
	}

	function stopMonitorWatch(): void {
		if (monitorList && monitorListSignalId !== null) {
			try {
				monitorList.disconnect?.(monitorListSignalId);
			} catch {
				// ignore
			}
		}
		monitorList = null;
		monitorListSignalId = null;
	}

	function clearTrackedMonitors(): void {
		stopMonitorWatch();
		for (const mon of [...assignedWindows.keys()]) {
			detachAssignedWindowRecord(mon);
		}
		assignedWindows.clear();
		if (trackedMonitors.size > 0) {
			trackedMonitors.clear();
			notifyMonitors?.();
		}
	}

	if (supported && SL?.Instance?.new) {
		try {
			instance = SL.Instance.new();
			if (instance && typeof instance.connect === 'function') {
				signalIds.push(
					instance.connect('monitor', (_inst: any, monitor: any) => {
						handleMonitorAdded(monitor);
					})
				);
				signalIds.push(
					instance.connect('locked', () => {
						lockingOrLocked = true;
						startMonitorWatch();
						callbacks.onLocked?.();
					})
				);
				signalIds.push(
					instance.connect('unlocked', () => {
						lockingOrLocked = false;
						clearTrackedMonitors();
						callbacks.onUnlocked?.();
					})
				);
				signalIds.push(
					instance.connect('failed', () => {
						lockingOrLocked = false;
						clearTrackedMonitors();
						callbacks.onFailed?.();
					})
				);
			}
		} catch {
			instance = null;
		}
	}

	return {
		get isSupported(): boolean {
			return supported && instance !== null;
		},
		get instance(): any | null {
			return instance;
		},
		get monitors(): readonly any[] {
			subscribeMonitors();
			return [...trackedMonitors];
		},
		isLocked(): boolean {
			if (!instance?.is_locked) return false;
			try {
				return Boolean(instance.is_locked());
			} catch {
				return false;
			}
		},
		lock(): boolean {
			if (!instance?.lock) return false;
			lockingOrLocked = true;
			startMonitorWatch();
			try {
				const ok = Boolean(instance.lock());
				if (!ok) {
					lockingOrLocked = false;
					stopMonitorWatch();
				}
				return ok;
			} catch {
				lockingOrLocked = false;
				stopMonitorWatch();
				return false;
			}
		},
		unlock(): void {
			if (!instance?.unlock) return;
			try {
				instance.unlock();
			} catch {
				// ignore if already unlocked
			}
		},
		assignWindow(window: GtkWidgetLike | any, monitor: any): boolean {
			if (!instance?.assign_window_to_monitor || !window || !monitor) return false;
			if (typeof window.in_destruction === 'function' && window.in_destruction()) return false;
			const existing = assignedWindows.get(monitor);
			if (existing?.window === window) return true;
			try {
				instance.assign_window_to_monitor(window, monitor);
				if (!trackedMonitors.has(monitor)) {
					trackedMonitors.add(monitor);
					notifyMonitors?.();
				}
				detachAssignedWindowRecord(monitor);
				let destroySignalId: number | null = null;
				const Gtk = getGI('Gtk', '4.0');
				if (typeof window.connect === 'function' && (!Gtk?.Window || window instanceof Gtk.Window)) {
					try {
						destroySignalId = window.connect('destroy', () => {
							const cur = assignedWindows.get(monitor);
							if (cur?.window === window) {
								assignedWindows.delete(monitor);
							}
						});
					} catch {
						destroySignalId = null;
					}
				}
				assignedWindows.set(monitor, { window, destroySignalId });
				return true;
			} catch {
				return false;
			}
		},
		getAssignedWindow(monitor: any): any | null {
			return assignedWindows.get(monitor)?.window ?? null;
		},
		dispose(): void {
			lockingOrLocked = false;
			clearTrackedMonitors();
			if (instance && typeof instance.disconnect === 'function') {
				for (const id of signalIds) {
					try {
						instance.disconnect(id);
					} catch {
						// ignore
					}
				}
			}
			signalIds.length = 0;
		}
	};
}
