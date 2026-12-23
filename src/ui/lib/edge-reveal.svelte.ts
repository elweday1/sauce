/**
 * Shared Edge Auto-Hide, Dodge-Windows, Dwell Hotspot & Focus Controller
 * (`src/ui/lib/edge-reveal.svelte.ts`).
 *
 * Unifies multi-monitor LayerShell edge reveal machinery across `BarSurface` and `DockSurface`:
 * - Compositor window-state queries (`isOutputFullscreen`, `isOutputMaximizedOrTiled`, `isOutputMaximized`, `isOutputFocused`)
 * - Edge direction helpers (`getEdgeRevealTransition`, `getEdgeHotspotSwipeDirection`, `computeEdgeAnchorString`)
 * - Per-monitor auto-hide / dodge-windows / edge-dwell / hotspot-grace / leave-delay / `<revealer>` mount-unmount lifecycle
 * - Accessible monitor focus-jump controller & memoized attachment/timer pruning helpers
 */

import { untrack } from 'svelte';
import { announce, collectFocusableChildren } from './a11y.ts';
import { swipe } from './gestures.ts';
import { isReducedMotion, onFrame, scaleDuration } from './motion.ts';
import { SignalScope, type UiAttachment } from './surface.ts';

export type EdgePosition = 'top' | 'bottom' | 'left' | 'right';
export type EdgeVisibilityMode = 'always' | 'dodge-windows' | 'auto-hide';
export type EdgeRevealTransition = 'slide-down' | 'slide-up' | 'slide-right' | 'slide-left';
export type EdgeSwipeDirection = 'down' | 'up' | 'right' | 'left';

export interface EdgeMonitorTarget {
	readonly key: string;
	readonly connector: string | null;
}

export interface EdgeCompositorLike {
	readonly focusedOutput?: { readonly name?: string | null } | null;
	readonly isFullscreen?: boolean;
	readonly workspaces?: ReadonlyArray<{
		readonly id: unknown;
		readonly active?: boolean;
		readonly focused?: boolean;
		readonly output?: string | null;
	}>;
	readonly windows?: ReadonlyArray<{
		readonly fullscreen?: boolean;
		readonly output?: string | null;
		readonly workspaceId?: unknown;
	}>;
	hasMaximizedOn?(output: string): boolean;
	hasMaximizedOrTiledOn?(output: string): boolean;
}

/** Maps a screen edge to its inward `<revealer>` slide transition direction. */
export function getEdgeRevealTransition(position: EdgePosition): EdgeRevealTransition {
	if (position === 'bottom') return 'slide-up';
	if (position === 'left') return 'slide-right';
	if (position === 'right') return 'slide-left';
	return 'slide-down';
}

/** Maps a screen edge to the touch swipe-in direction on its edge hotspot. */
export function getEdgeHotspotSwipeDirection(position: EdgePosition): EdgeSwipeDirection {
	if (position === 'bottom') return 'up';
	if (position === 'left') return 'right';
	if (position === 'right') return 'left';
	return 'down';
}

/** Full-edge LayerShell anchor string for edge-spanning bars. */
export function computeEdgeAnchorString(position: EdgePosition): string {
	switch (position) {
		case 'bottom':
			return 'bottom left right';
		case 'left':
			return 'left top bottom';
		case 'right':
			return 'right top bottom';
		case 'top':
		default:
			return 'top left right';
	}
}

export function isOutputMaximized(
	compositor: EdgeCompositorLike | null | undefined,
	connector: string | null
): boolean {
	if (!compositor) return false;
	const target = connector ?? compositor.focusedOutput?.name ?? '';
	if (!target) return false;
	try {
		if (typeof compositor.hasMaximizedOn === 'function') {
			return Boolean(compositor.hasMaximizedOn(target));
		}
		return Boolean(compositor.hasMaximizedOrTiledOn?.(target));
	} catch {
		return false;
	}
}

export function isOutputMaximizedOrTiled(
	compositor: EdgeCompositorLike | null | undefined,
	connector: string | null
): boolean {
	if (!compositor) return false;
	const target = connector ?? compositor.focusedOutput?.name ?? '';
	if (!target) return false;
	try {
		return Boolean(compositor.hasMaximizedOrTiledOn?.(target));
	} catch {
		return false;
	}
}

export function isOutputFullscreen(
	compositor: EdgeCompositorLike | null | undefined,
	connector: string | null
): boolean {
	if (!compositor) return false;
	const target = connector ?? compositor.focusedOutput?.name ?? '';
	if (!target) return Boolean(compositor.isFullscreen);
	const activeWsIds = new Set(
		(compositor.workspaces ?? [])
			.filter((ws) => (ws.active || ws.focused) && (!ws.output || ws.output === target))
			.map((ws) => ws.id)
	);
	const hasFsWindow = (compositor.windows ?? []).some(
		(win) =>
			win.fullscreen &&
			(!win.output || win.output === target) &&
			(activeWsIds.size === 0 || win.workspaceId === null || activeWsIds.has(win.workspaceId))
	);
	if (hasFsWindow) return true;
	if (compositor.focusedOutput?.name === target) {
		return Boolean(compositor.isFullscreen);
	}
	return false;
}

export function isOutputFocused(
	compositor: EdgeCompositorLike | null | undefined,
	connector: string | null
): boolean {
	if (!compositor?.focusedOutput || !connector) return true;
	return compositor.focusedOutput.name === connector;
}

export function resolveTargetMonitorKey<T extends EdgeMonitorTarget>(
	targets: readonly T[],
	preferred?: string,
	compositor?: EdgeCompositorLike | null
): string | null {
	if (targets.length === 0) return null;
	if (preferred) {
		const exact = targets.find((t) => t.key === preferred || t.connector === preferred);
		if (exact) return exact.key;
	}
	const focusedName = compositor?.focusedOutput?.name;
	if (focusedName) {
		const match = targets.find((t) => t.connector === focusedName || t.key === focusedName);
		if (match) return match.key;
	}
	return targets[0]?.key ?? null;
}

/** Memoizes a keyed attachment/callback in `cache` so Svelte `{@attach}` never churns. */
export function memoAttach<A = UiAttachment>(
	cache: Map<string, A>,
	key: string,
	factory: () => A
): A {
	let existing = cache.get(key);
	if (!existing) {
		existing = factory();
		cache.set(key, existing);
	}
	return existing;
}

export function splitCompositeKey(key: string): [string, string] {
	const sep = key.indexOf('\0');
	return sep === -1 ? [key, ''] : [key.slice(0, sep), key.slice(sep + 1)];
}

export function pruneMonitorRecord<T>(
	rec: Record<string, T>,
	activeKeys: ReadonlySet<string>
): Record<string, T> {
	let dirty = false;
	for (const k of Object.keys(rec)) {
		if (!activeKeys.has(k)) {
			dirty = true;
			break;
		}
	}
	if (!dirty) return rec;
	const next: Record<string, T> = {};
	for (const k of Object.keys(rec)) {
		if (activeKeys.has(k)) next[k] = rec[k];
	}
	return next;
}

export function clearTimerMap(
	timers: Map<string, ReturnType<typeof setTimeout>>,
	shouldRemove?: (key: string) => boolean
): void {
	for (const [k, t] of timers.entries()) {
		if (!shouldRemove || shouldRemove(k)) {
			clearTimeout(t);
			timers.delete(k);
		}
	}
}

export function pruneKeyedMaps(
	maps: readonly Map<string, any>[],
	activeKeys: ReadonlySet<string>,
	compositePrefix = false
): void {
	for (const m of maps) {
		for (const k of m.keys()) {
			const matchKey = compositePrefix ? splitCompositeKey(k)[0] : k;
			if (!activeKeys.has(matchKey)) m.delete(k);
		}
	}
}

export interface MonitorFocusControllerOptions {
	getSurface: (monKey: string) => any;
	announcement: string;
	onBeforeFocus?: (monKey: string) => void;
	retryMs?: number;
}

export interface MonitorFocusController {
	focusFirst(monKey: string): boolean;
	focus(monKey: string): boolean;
	flushPending(monKey: string): void;
	dispose(): void;
}

/**
 * Coordinates keyboard focus jumps onto a multi-monitor edge surface, retrying once
 * when an auto-hidden LayerShell surface is still mounting.
 */
export function createMonitorFocusController(
	options: MonitorFocusControllerOptions
): MonitorFocusController {
	const retryMs = options.retryMs ?? 120;
	let pendingMonitorKey: string | null = null;
	let pendingTimer: ReturnType<typeof setTimeout> | null = null;

	function focusFirst(monKey: string): boolean {
		const surface = options.getSurface(monKey);
		if (!surface) return false;
		const first = collectFocusableChildren(surface)[0];
		if (!first) return false;
		try {
			first.grab_focus?.();
			announce(surface, options.announcement, 'medium');
			return true;
		} catch {
			return false;
		}
	}

	function focus(monKey: string): boolean {
		options.onBeforeFocus?.(monKey);
		if (focusFirst(monKey)) {
			pendingMonitorKey = null;
			return true;
		}
		pendingMonitorKey = monKey;
		if (pendingTimer !== null) clearTimeout(pendingTimer);
		pendingTimer = setTimeout(() => {
			pendingTimer = null;
			if (pendingMonitorKey === monKey) {
				focusFirst(monKey);
				pendingMonitorKey = null;
			}
		}, retryMs);
		return false;
	}

	function flushPending(monKey: string): void {
		if (pendingMonitorKey !== monKey) return;
		queueMicrotask(() => {
			if (focusFirst(monKey)) pendingMonitorKey = null;
		});
	}

	function dispose(): void {
		pendingMonitorKey = null;
		if (pendingTimer !== null) {
			clearTimeout(pendingTimer);
			pendingTimer = null;
		}
	}

	return { focusFirst, focus, flushPending, dispose };
}

export interface EdgeRevealOptions {
	getPosition: () => EdgePosition;
	getVisibility: () => EdgeVisibilityMode;
	getDwellMs: () => number;
	getLeaveDelayMs: () => number;
	getCompositor: () => EdgeCompositorLike | null | undefined;
	/** Global visibility predicate (e.g. `barPopouts.barVisible` or `dockStore.visible && hasItems`). */
	isGloballyVisible?: () => boolean;
	/** Temporary hold-open sources (active popouts, menus, drags, edit mode) that block auto-hide. */
	isHoldOpen?: (monKey: string) => boolean;
	/** External force-reveal flag (e.g. `dockStore.forceReveal`). */
	isForceRevealed?: () => boolean;
	onClearForceReveal?: () => void;
	/** User-triggered suppression flag (e.g. `dockStore.userSuppressed`). */
	isSuppressed?: () => boolean;
	onClearSuppressed?: () => void;
	/** Exit unmount delay in ms after `<revealer>` closes (default `220`). */
	unmountDelayMs?: number;
	/** Optional grace period after edge reveal when pointer never enters the surface. */
	getHotspotGraceMs?: () => number;
	/** `'microtask'` flips revealer open on next microtask; `'map-frames'` waits for `attachWindowReveal`. */
	openMode?: 'microtask' | 'map-frames';
	/** Optional callback invoked when a surface begins hiding or completes unmount. */
	onHideMonitor?: (monKey: string) => void;
	/** Optional callback invoked whenever any-monitor shown state changes. */
	onShownChange?: (anyShown: boolean) => void;
}

export interface EdgeRevealController {
	readonly revealedByMonitor: Record<string, boolean>;
	readonly focusedByMonitor: Record<string, boolean>;
	readonly mountedByMonitor: Record<string, boolean>;
	readonly revealerOpenByMonitor: Record<string, boolean>;
	isPointerInside(monKey: string): boolean;
	isRevealed(monKey: string, connector: string | null): boolean;
	shouldShow(monKey: string, connector: string | null): boolean;
	setRevealed(monKey: string, revealed: boolean): void;
	setFocused(monKey: string, focused: boolean): void;
	clearAllRevealed(clearFocus?: boolean): void;
	revealFromEdge(monKey: string): void;
	handleHotspotEnter(monKey: string, restart?: boolean): void;
	cancelHotspotDwell(monKey: string): void;
	attachHotspotSwipe(monKey: string): UiAttachment;
	handleSurfaceEnter(monKey: string): void;
	handleSurfaceLeave(monKey: string): void;
	cancelSurfaceLeave(monKey: string): void;
	handleFocusEnter(monKey: string): void;
	handleFocusLeave(monKey: string, clearSticky?: boolean): void;
	maybeClearStickyReveal(monKey: string): void;
	syncMonitors(targets: readonly EdgeMonitorTarget[]): Set<string>;
	attachWindowReveal(
		monKey: string,
		win: any,
		callbacks?: { onMapped?: () => void; onOpened?: () => void }
	): () => void;
	dispose(): void;
}

/**
 * Creates a unified per-monitor edge auto-hide / dodge-windows / dwell-hotspot /
 * `<revealer>` lifecycle controller for top/bottom/left/right LayerShell surfaces.
 */
export function createEdgeRevealController(options: EdgeRevealOptions): EdgeRevealController {
	const unmountDelayMs = options.unmountDelayMs ?? 220;
	const openMode = options.openMode ?? 'microtask';

	let revealedByMonitor = $state<Record<string, boolean>>({});
	let focusedByMonitor = $state<Record<string, boolean>>({});
	let mountedByMonitor = $state<Record<string, boolean>>({});
	let revealerOpenByMonitor = $state<Record<string, boolean>>({});

	const desiredByMonitor = new Map<string, boolean>();
	const pointerInside = new Map<string, boolean>();
	const hotspotDwellTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const hotspotGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const leaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const unmountTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const hotspotSwipeCache = new Map<string, UiAttachment>();

	function cancelTimer(map: Map<string, ReturnType<typeof setTimeout>>, key: string): void {
		const t = map.get(key);
		if (!t) return;
		clearTimeout(t);
		map.delete(key);
	}

	function cancelHotspotDwell(monKey: string): void {
		cancelTimer(hotspotDwellTimers, monKey);
	}

	function cancelHotspotGrace(monKey: string): void {
		cancelTimer(hotspotGraceTimers, monKey);
	}

	function cancelSurfaceLeave(monKey: string): void {
		cancelTimer(leaveTimers, monKey);
	}

	function cancelUnmount(monKey: string): void {
		cancelTimer(unmountTimers, monKey);
	}

	function isHeldOpen(monKey: string): boolean {
		return Boolean(options.isHoldOpen?.(monKey) || focusedByMonitor[monKey]);
	}

	function isRevealed(monKey: string, connector: string | null): boolean {
		if (options.isForceRevealed?.()) return true;
		if (isHeldOpen(monKey)) return true;
		if (revealedByMonitor[monKey]) return true;
		if (options.isSuppressed?.()) return false;
		const vis = options.getVisibility();
		if (vis === 'always') return true;
		if (vis === 'dodge-windows') {
			return !isOutputMaximizedOrTiled(options.getCompositor(), connector);
		}
		return false;
	}

	function shouldShow(monKey: string, connector: string | null): boolean {
		if (options.isGloballyVisible && !options.isGloballyVisible()) return false;
		return isRevealed(monKey, connector);
	}

	function setRevealed(monKey: string, value: boolean): void {
		if (Boolean(revealedByMonitor[monKey]) !== value) {
			revealedByMonitor = { ...revealedByMonitor, [monKey]: value };
		}
	}

	function setFocused(monKey: string, value: boolean): void {
		if (Boolean(focusedByMonitor[monKey]) !== value) {
			focusedByMonitor = { ...focusedByMonitor, [monKey]: value };
		}
	}

	function clearAllRevealed(clearFocus = false): void {
		revealedByMonitor = {};
		if (clearFocus) focusedByMonitor = {};
	}

	function maybeClearStickyReveal(monKey: string): void {
		if (options.getVisibility() === 'always') return;
		if (pointerInside.get(monKey) || isHeldOpen(monKey)) return;
		options.onClearForceReveal?.();
		setRevealed(monKey, false);
	}

	function revealFromEdge(monKey: string): void {
		options.onClearSuppressed?.();
		setRevealed(monKey, true);
		cancelHotspotGrace(monKey);
		const graceMs = options.getHotspotGraceMs?.() ?? 0;
		if (graceMs > 0) {
			hotspotGraceTimers.set(
				monKey,
				setTimeout(() => {
					hotspotGraceTimers.delete(monKey);
					maybeClearStickyReveal(monKey);
				}, graceMs)
			);
		}
	}

	function handleHotspotEnter(monKey: string, restart = true): void {
		if (restart) cancelHotspotDwell(monKey);
		else if (hotspotDwellTimers.has(monKey)) return;
		const delay = Math.max(0, options.getDwellMs());
		if (delay === 0) {
			revealFromEdge(monKey);
			return;
		}
		hotspotDwellTimers.set(
			monKey,
			setTimeout(() => {
				hotspotDwellTimers.delete(monKey);
				revealFromEdge(monKey);
			}, delay)
		);
	}

	function attachHotspotSwipe(monKey: string): UiAttachment {
		return memoAttach(hotspotSwipeCache, monKey, () =>
			swipe({
				touchOnly: true,
				minVelocity: 60,
				onSwipe: (ev) => {
					if (ev.direction === getEdgeHotspotSwipeDirection(options.getPosition())) {
						cancelHotspotDwell(monKey);
						revealFromEdge(monKey);
					}
				}
			})
		);
	}

	function handleSurfaceEnter(monKey: string): void {
		pointerInside.set(monKey, true);
		cancelSurfaceLeave(monKey);
		if (options.getVisibility() !== 'always') {
			setRevealed(monKey, true);
		}
	}

	function handleSurfaceLeave(monKey: string): void {
		pointerInside.set(monKey, false);
		if (options.getVisibility() === 'always') return;
		cancelSurfaceLeave(monKey);
		const hideNow = () => {
			if (isHeldOpen(monKey)) return;
			options.onClearForceReveal?.();
			setRevealed(monKey, false);
		};
		const delay = Math.max(0, options.getLeaveDelayMs());
		if (delay === 0) {
			hideNow();
			return;
		}
		leaveTimers.set(
			monKey,
			setTimeout(() => {
				leaveTimers.delete(monKey);
				hideNow();
			}, delay)
		);
	}

	function handleFocusEnter(monKey: string): void {
		cancelSurfaceLeave(monKey);
		setFocused(monKey, true);
	}

	function handleFocusLeave(monKey: string, clearSticky = false): void {
		setFocused(monKey, false);
		if (clearSticky) queueMicrotask(() => maybeClearStickyReveal(monKey));
	}

	function pruneDetached(activeKeys: ReadonlySet<string>): void {
		const isDetached = (k: string) => !activeKeys.has(k);
		clearTimerMap(unmountTimers, isDetached);
		clearTimerMap(hotspotDwellTimers, isDetached);
		clearTimerMap(hotspotGraceTimers, isDetached);
		clearTimerMap(leaveTimers, isDetached);
		pruneKeyedMaps([desiredByMonitor, pointerInside, hotspotSwipeCache], activeKeys);
		revealedByMonitor = pruneMonitorRecord(revealedByMonitor, activeKeys);
		focusedByMonitor = pruneMonitorRecord(focusedByMonitor, activeKeys);
		mountedByMonitor = pruneMonitorRecord(mountedByMonitor, activeKeys);
		revealerOpenByMonitor = pruneMonitorRecord(revealerOpenByMonitor, activeKeys);
	}

	function syncMonitors(targets: readonly EdgeMonitorTarget[]): Set<string> {
		const activeKeys = new Set<string>();
		const desired: Array<{ key: string; want: boolean }> = [];
		let anyDesired = false;
		const always = options.getVisibility() === 'always';
		for (const t of targets) {
			activeKeys.add(t.key);
			const want = shouldShow(t.key, t.connector);
			desired.push({ key: t.key, want });
			if (want) anyDesired = true;
		}

		untrack(() => {
			options.onShownChange?.(anyDesired);
			pruneDetached(activeKeys);
			const reduced = isReducedMotion();

			for (const { key, want } of desired) {
				desiredByMonitor.set(key, want);
				const isMounted = Boolean(mountedByMonitor[key]);
				const isOpen = Boolean(revealerOpenByMonitor[key]);

				if (want) {
					cancelUnmount(key);
					if (!isMounted) {
						if (openMode === 'map-frames') {
							revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: reduced };
							mountedByMonitor = { ...mountedByMonitor, [key]: true };
						} else {
							mountedByMonitor = { ...mountedByMonitor, [key]: true };
							if (always || reduced) {
								revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
							} else {
								revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
								queueMicrotask(() => {
									if (desiredByMonitor.get(key)) {
										revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
									}
								});
							}
						}
					} else if (!isOpen) {
						revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
					}
				} else if (isMounted) {
					options.onHideMonitor?.(key);
					const delay = reduced ? 0 : scaleDuration(unmountDelayMs);
					if (delay <= 0) {
						cancelUnmount(key);
						revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
						mountedByMonitor = { ...mountedByMonitor, [key]: false };
					} else {
						if (isOpen) {
							revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
						}
						if (!unmountTimers.has(key)) {
							unmountTimers.set(
								key,
								setTimeout(() => {
									unmountTimers.delete(key);
									if (!desiredByMonitor.get(key)) {
										mountedByMonitor = { ...mountedByMonitor, [key]: false };
										revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
										options.onHideMonitor?.(key);
									}
								}, delay)
							);
						}
					}
				}
			}
		});

		return activeKeys;
	}

	function attachWindowReveal(
		monKey: string,
		win: any,
		callbacks?: { onMapped?: () => void; onOpened?: () => void }
	): () => void {
		const scope = new SignalScope();
		let stopFrames: (() => void) | null = null;
		let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
		let started = false;

		const clearHandles = () => {
			if (stopFrames) {
				const stop = stopFrames;
				stopFrames = null;
				try { stop(); } catch { /* ignore */ }
			}
			if (fallbackTimer !== null) {
				clearTimeout(fallbackTimer);
				fallbackTimer = null;
			}
		};

		const openIfDesired = () => {
			clearHandles();
			if (desiredByMonitor.get(monKey)) {
				revealerOpenByMonitor = { ...revealerOpenByMonitor, [monKey]: true };
			}
			callbacks?.onOpened?.();
		};

		const scheduleOpen = () => {
			callbacks?.onMapped?.();
			if (started) return;
			started = true;
			if (isReducedMotion()) {
				openIfDesired();
				return;
			}
			let frames = 0;
			win.queue_draw?.();
			stopFrames = onFrame(win, () => {
				frames += 1;
				if (frames >= 2) {
					stopFrames = null;
					openIfDesired();
					return false;
				}
				win.queue_draw?.();
				return true;
			});
			fallbackTimer = setTimeout(openIfDesired, 55);
		};

		scope.connect(win, 'map', scheduleOpen);
		if (win.get_mapped?.()) scheduleOpen();
		scope.add(clearHandles);
		return () => scope.dispose();
	}

	function dispose(): void {
		clearTimerMap(unmountTimers);
		clearTimerMap(hotspotDwellTimers);
		clearTimerMap(hotspotGraceTimers);
		clearTimerMap(leaveTimers);
		desiredByMonitor.clear();
		pointerInside.clear();
		hotspotSwipeCache.clear();
	}

	return {
		get revealedByMonitor() { return revealedByMonitor; },
		get focusedByMonitor() { return focusedByMonitor; },
		get mountedByMonitor() { return mountedByMonitor; },
		get revealerOpenByMonitor() { return revealerOpenByMonitor; },
		isPointerInside: (monKey) => Boolean(pointerInside.get(monKey)),
		isRevealed,
		shouldShow,
		setRevealed,
		setFocused,
		clearAllRevealed,
		revealFromEdge,
		handleHotspotEnter,
		cancelHotspotDwell,
		attachHotspotSwipe,
		handleSurfaceEnter,
		handleSurfaceLeave,
		cancelSurfaceLeave,
		handleFocusEnter,
		handleFocusLeave,
		maybeClearStickyReveal,
		syncMonitors,
		attachWindowReveal,
		dispose
	};
}
