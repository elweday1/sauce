<script lang="ts">
	/**
	 * Smooth Wayland App Dock (`src/modules/dock/DockSurface.svelte`).
	 *
	 * - Honors `always`, `dodge-windows`, `auto-hide`, edge-dwell hotspot, and `dock toggle` IPC.
	 * - Uses a fixed-height transparent viewport + GTK4 native `<revealer>` (`slide-up`/`slide-right`/
	 *   `slide-left`) so the dock glides smoothly out of the screen edge with ZERO Wayland surface
	 *   resize jitter and 1:1 pixel-locked native Wayland frosted blur (`blur-target`).
	 * - Keeps `<button.dock-item>` hitboxes 100% stationary while animating only the inner
	 *   `can-target={false}` `.dock-icon-visual`, eliminating hover enter/leave oscillation jitter.
	 */
	import { untrack } from 'svelte';
	import {
		animatePopover,
		announce,
		collectFocusableChildren,
		createSortableList,
		getGI,
		isReducedMotion,
		MonitorQuery,
		nativeDropTarget,
		rovingTabIndex,
		scaleDuration,
		setup,
		SignalScope
	} from '#gtk';
	import type { SortableListController } from '#gtk/dnd';
	import type { ModuleContext } from '#host';
	import {
		applyA11yToWindow,
		ContextMenu,
		contextMenuTrigger,
		LiveThumbFrame,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		dockStore,
		type DockAppEntry,
		type DockPosition
	} from './dock-store.svelte.ts';
	import { MagneticDockWave } from './magnetic-wave.ts';

	interface DockMonitorTarget {
		monitor: any;
		key: string;
		connector: string | null;
	}

	let {
		ctx: _ctx = null
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
	} = $props();

	const cfg = $derived(dockStore.config);
	const compositor = $derived(dockStore.compositor);
	const inputMode = $derived(dockStore.inputMode);
	const thumbs = $derived(dockStore.thumbs);
	const isVertical = $derived(dockStore.isVertical);
	const isTabletMode = $derived(Boolean(inputMode?.tabletMode));

	const revealTransitionType = $derived.by(() => {
		if (cfg.position === 'left') return 'slide-right';
		if (cfg.position === 'right') return 'slide-left';
		return 'slide-up';
	});

	const monitorQuery = new MonitorQuery();
	const monitorTargets = $derived.by<DockMonitorTarget[]>(() => {
		const snaps = monitorQuery.current;
		if (snaps.length === 0) {
			return [{ monitor: null, key: 'default', connector: null }];
		}
		if (cfg.multiMonitor) {
			return snaps.map((s, idx) => ({
				monitor: s.monitor,
				key: s.connector || s.edidKey || `dock-${idx}`,
				connector: s.connector || null
			}));
		}
		const focusedName = compositor?.focusedOutput?.name;
		const matched = focusedName ? snaps.find((s) => s.connector === focusedName) : undefined;
		const chosen = matched ?? snaps[0];
		return [
			{
				monitor: chosen.monitor,
				key: chosen.connector || chosen.edidKey || 'dock-primary',
				connector: chosen.connector || null
			}
		];
	});

	let revealedByMonitor = $state<Record<string, boolean>>({});
	let focusedByMonitor = $state<Record<string, boolean>>({});
	let menuOpenByMonitor = $state<Record<string, boolean>>({});
	let draggingKeyByMonitor = $state<Record<string, string | null>>({});
	let dragOffByMonitor = $state<Record<string, boolean>>({});

	// Smooth `<revealer>` mount & reveal lifecycle per monitor
	let mountedByMonitor = $state<Record<string, boolean>>({});
	let revealOpenByMonitor = $state<Record<string, boolean>>({});
	const desiredByMonitor = new Map<string, boolean>();
	const unmountTimers = new Map<string, ReturnType<typeof setTimeout>>();

	// Smooth zero-jitter hover magnification index per monitor (cleared only when pointer exits dock)
	let hoveredIndexByMonitor = $state<Record<string, number>>({});

	// Live hover window preview popover per monitor (running app entry key)
	let previewKeyByMonitor = $state<Record<string, string | null>>({});
	const previewShowTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const previewHideTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const pointerInsideDock = new Map<string, boolean>();
	const PREVIEW_SHOW_DELAY_MS = 180;
	const PREVIEW_HIDE_DELAY_MS = 220;

	// One-shot launch hop animation by entry key
	let launchingKeys = $state<Record<string, boolean>>({});
	const animTimers = new Map<string, ReturnType<typeof setTimeout>>();

	// Per-monitor surface widgets, magnetic wave controllers & pinned sortable controllers
	const surfaceWidgets = new Map<string, any>();
	const magneticWaves = new Map<string, MagneticDockWave>();
	const itemButtonWidgets = new Map<string, any>();
	const pinDndControllers = new Map<string, { sig: string; ctrl: SortableListController<string> }>();

	// Latest reactive entry + visual index lookup so memoized `{@attach}` handlers never churn
	const latestEntryByKey = new Map<string, DockAppEntry>();
	const latestIdxByKey = new Map<string, number>();

	$effect(() => {
		const pinned = dockStore.pinnedEntries;
		const running = dockStore.runningOnlyEntries;
		latestEntryByKey.clear();
		latestIdxByKey.clear();
		for (let i = 0; i < pinned.length; i++) {
			latestEntryByKey.set(pinned[i].key, pinned[i]);
			latestIdxByKey.set(pinned[i].key, i);
		}
		for (let j = 0; j < running.length; j++) {
			latestEntryByKey.set(running[j].key, running[j]);
			latestIdxByKey.set(running[j].key, pinned.length + j);
		}
	});

	// Memoized stable Svelte `{@attach}` callbacks so reactive window-focus / thumbnail updates
	// NEVER tear down and re-mount controllers, hover timers, drop targets, or wave hooks!
	const dockWindowAttachments = new Map<string, ReturnType<typeof setup>>();
	const attachPreviewPopAnim = animatePopover({ openDurationMs: 165, closeDurationMs: 110 });
	const dockPresenceAttachments = new Map<string, ReturnType<typeof setup>>();
	const edgeHotspotAttachments = new Map<string, ReturnType<typeof setup>>();
	const previewPopoverAttachments = new Map<string, ReturnType<typeof setup>>();
	const rovingAttachments = new Map<string, ReturnType<typeof setup>>();
	const magneticVisualAttachments = new Map<string, ReturnType<typeof setup>>();
	const itemHoverAttachments = new Map<string, ReturnType<typeof setup>>();
	const itemInteractionAttachments = new Map<string, ReturnType<typeof setup>>();
	const itemDropAttachments = new Map<string, ReturnType<typeof setup>>();
	const itemMenuAttachments = new Map<string, ReturnType<typeof setup>>();

	function getMagneticWave(monKey: string): MagneticDockWave {
		let wave = magneticWaves.get(monKey);
		if (!wave) {
			wave = new MagneticDockWave();
			magneticWaves.set(monKey, wave);
		}
		wave.setPosition(cfg.position);
		return wave;
	}

	function attachMagneticVisual(monKey: string, entryKey: string) {
		const cacheKey = `${monKey}:${entryKey}`;
		let fn = magneticVisualAttachments.get(cacheKey);
		if (!fn) {
			fn = setup((visual: any) => {
				const fixed = visual?.get_parent?.();
				const btn =
					itemButtonWidgets.get(cacheKey) ?? fixed?.get_parent?.()?.get_parent?.()?.get_parent?.();
				if (!btn || !fixed || !visual) return;
				return getMagneticWave(monKey).registerItem(entryKey, btn, fixed, visual);
			});
			magneticVisualAttachments.set(cacheKey, fn);
		}
		return fn;
	}
	let pendingFocusMonitorKey: string | null = null;
	let pendingFocusTimer: ReturnType<typeof setTimeout> | null = null;

	const itemMenus = new Map<string, ContextMenuApi>();
	let lastHideSignalSeq = dockStore.hideSignalSeq;
	let lastActiveWorkspaceKey = '';

	const dockItemSize = $derived(Math.max(isTabletMode ? 56 : 50, cfg.iconSize + 18));

	function getPinDnd(monKey: string): SortableListController<string> {
		const sig = `${isVertical}:${dockItemSize}:${cfg.position}`;
		const cached = pinDndControllers.get(monKey);
		if (cached && cached.sig === sig) return cached.ctrl;
		if (cached) cached.ctrl.cancel();

		const ctrl = createSortableList<string>({
			orientation: isVertical ? 'vertical' : 'horizontal',
			crossSize: dockItemSize,
			itemSize: dockItemSize,
			gap: 6,
			dragThreshold: 8,
			liftScale: 1.08,
			enabled: () => dockStore.pinnedEntries.length > 0,
			getItems: () => dockStore.pinnedEntries.map((e) => e.key),
			onDragStart: (key) => {
				draggingKeyByMonitor = { ...draggingKeyByMonitor, [monKey]: key };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: false };
				closePreview(monKey);
				clearHoveredItem(monKey);
			},
			onMoveCommit: (key, targetIdx) => {
				if (dragOffByMonitor[monKey]) return;
				dockStore.movePinned(key, targetIdx);
			},
			onDragEnd: (key) => {
				const shouldUnpin =
					Boolean(dragOffByMonitor[monKey]) &&
					Boolean(surfaceWidgets.get(monKey)?.get_mapped?.());
				draggingKeyByMonitor = { ...draggingKeyByMonitor, [monKey]: null };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: false };
				if (shouldUnpin && dockStore.unpin(key)) {
					announce(surfaceWidgets.get(monKey), 'Unpinned app from dock', 'medium');
				}
			}
		});
		pinDndControllers.set(monKey, { sig, ctrl });
		return ctrl;
	}

	function resolveTargetMonitorKey(preferred?: string): string | null {
		const targets = monitorTargets;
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

	function focusFirstDockItem(monKey: string): boolean {
		const surface = surfaceWidgets.get(monKey);
		if (!surface) return false;
		const items = collectFocusableChildren(surface);
		const first = items[0];
		if (!first) return false;
		try {
			first.grab_focus?.();
			announce(surface, 'Application dock focused. Use arrow keys to navigate apps.', 'medium');
			return true;
		} catch {
			return false;
		}
	}

	function focusDockSurface(preferredKey?: string): boolean {
		const targetKey = resolveTargetMonitorKey(preferredKey);
		if (!targetKey || dockStore.entries.length === 0) return false;
		dockStore.clearSuppressed();
		revealedByMonitor = { ...revealedByMonitor, [targetKey]: true };
		focusedByMonitor = { ...focusedByMonitor, [targetKey]: true };

		if (focusFirstDockItem(targetKey)) {
			pendingFocusMonitorKey = null;
			return true;
		}

		pendingFocusMonitorKey = targetKey;
		if (pendingFocusTimer) clearTimeout(pendingFocusTimer);
		pendingFocusTimer = setTimeout(() => {
			pendingFocusTimer = null;
			if (pendingFocusMonitorKey === targetKey) {
				focusFirstDockItem(targetKey);
				pendingFocusMonitorKey = null;
			}
		}, 120);
		return true;
	}

	function isOutputMaximizedOrTiled(connector: string | null): boolean {
		if (!compositor) return false;
		const target = connector ?? compositor.focusedOutput?.name ?? '';
		if (!target) return false;
		try {
			return Boolean(compositor.hasMaximizedOrTiledOn(target));
		} catch {
			return false;
		}
	}

	function isDockRevealed(monKey: string, connector: string | null): boolean {
		if (!dockStore.visible) return false;
		if (dockStore.forceReveal) return true;
		if (draggingKeyByMonitor[monKey]) return true;
		if (menuOpenByMonitor[monKey]) return true;
		if (previewKeyByMonitor[monKey]) return true;
		if (focusedByMonitor[monKey]) return true;
		if (revealedByMonitor[monKey]) return true;
		if (dockStore.userSuppressed) return false;
		if (cfg.visibility === 'always') return true;
		if (cfg.visibility === 'dodge-windows') {
			return !isOutputMaximizedOrTiled(connector);
		}
		return false;
	}

	function shouldShowDock(monKey: string, connector: string | null): boolean {
		return Boolean(dockStore.entries.length > 0 && isDockRevealed(monKey, connector));
	}

	// React immediately to `dock toggle off` IPC hide requests
	$effect(() => {
		const seq = dockStore.hideSignalSeq;
		if (seq !== lastHideSignalSeq) {
			lastHideSignalSeq = seq;
			untrack(() => {
				revealedByMonitor = {};
				focusedByMonitor = {};
			});
		}
	});

	// Clear manual suppression naturally when switching workspaces
	$effect(() => {
		const activeWs = compositor?.workspaces?.find((ws) => ws.focused || ws.active);
		const key = activeWs ? `${activeWs.output}:${activeWs.id}` : '';
		if (key && lastActiveWorkspaceKey && key !== lastActiveWorkspaceKey) {
			untrack(() => dockStore.clearSuppressed());
		}
		lastActiveWorkspaceKey = key;
	});

	// Sync `<revealer>` reveal / hide / delayed unmount lifecycle
	$effect(() => {
		const targets = monitorTargets;
		const hasEntries = dockStore.entries.length > 0;
		const desired: Record<string, boolean> = {};
		let anyDesired = false;
		for (const t of targets) {
			const want = hasEntries && isDockRevealed(t.key, t.connector);
			desired[t.key] = want;
			if (want) anyDesired = true;
		}

		untrack(() => {
			dockStore.setShownState(anyDesired);
			const reduced = isReducedMotion();

			// Prune removed monitors cleanly
			const activeKeys = new Set(targets.map((t) => t.key));
			for (const k of Object.keys(mountedByMonitor)) {
				if (!activeKeys.has(k)) {
					const t = unmountTimers.get(k);
					if (t) {
						clearTimeout(t);
						unmountTimers.delete(k);
					}
					desiredByMonitor.delete(k);
				}
			}

			for (const [monKey, want] of Object.entries(desired)) {
				desiredByMonitor.set(monKey, want);
				const isMounted = Boolean(mountedByMonitor[monKey]);
				const isOpen = Boolean(revealOpenByMonitor[monKey]);

				if (want) {
					const pendingUnmount = unmountTimers.get(monKey);
					if (pendingUnmount) {
						clearTimeout(pendingUnmount);
						unmountTimers.delete(monKey);
					}
					if (!isMounted) {
						// Mount with revealer closed; `attachDockWindow` flips it open cleanly after `map`
						revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: reduced };
						mountedByMonitor = { ...mountedByMonitor, [monKey]: true };
					} else if (!isOpen) {
						// Interruptible mid-flight reversal if pointer re-enters during slide-out
						revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: true };
					}
				} else if (isMounted) {
					if (hoveredIndexByMonitor[monKey] !== -1) {
						hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: -1 };
					}
					if (reduced) {
						revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: false };
						mountedByMonitor = { ...mountedByMonitor, [monKey]: false };
					} else {
						if (isOpen) {
							revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: false };
						}
						if (!unmountTimers.has(monKey)) {
							unmountTimers.set(
								monKey,
								setTimeout(() => {
									unmountTimers.delete(monKey);
									if (!desiredByMonitor.get(monKey)) {
										mountedByMonitor = { ...mountedByMonitor, [monKey]: false };
										revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: false };
										hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: -1 };
									}
								}, scaleDuration(235))
							);
						}
					}
				}
			}
		});
	});

	// Keep pinned sortable controllers synced ONLY when pinned key order actually changes
	// (never on routine window focus changes!).
	let lastPinnedOrderSig = '';
	$effect(() => {
		const sig = dockStore.pinnedEntries.map((e) => e.key).join('\0');
		if (sig === lastPinnedOrderSig) return;
		lastPinnedOrderSig = sig;
		untrack(() => {
			for (const entry of pinDndControllers.values()) {
				entry.ctrl.sync();
			}
		});
	});

	// Register `dock.focus` handler & cleanup timers on component unmount
	$effect(() => {
		const unregisterFocus = dockStore.registerFocusHandler(focusDockSurface);
		return () => {
			unregisterFocus();
			if (pendingFocusTimer) {
				clearTimeout(pendingFocusTimer);
				pendingFocusTimer = null;
			}
			for (const t of unmountTimers.values()) clearTimeout(t);
			for (const t of animTimers.values()) clearTimeout(t);
			for (const t of previewShowTimers.values()) clearTimeout(t);
			for (const t of previewHideTimers.values()) clearTimeout(t);
			for (const entry of pinDndControllers.values()) entry.ctrl.cancel();
			pinDndControllers.clear();
			unmountTimers.clear();
			animTimers.clear();
			previewShowTimers.clear();
			previewHideTimers.clear();
			dockStore.setShownState(false);
		};
	});

	function setHoveredItem(monKey: string, idx: number): void {
		if (hoveredIndexByMonitor[monKey] !== idx) {
			hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: idx };
		}
	}

	function clearHoveredItem(monKey: string): void {
		if (hoveredIndexByMonitor[monKey] !== -1) {
			hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: -1 };
		}
	}

	function triggerLaunchHop(entry: DockAppEntry): void {
		if (isReducedMotion()) return;
		const key = entry.key;
		const isFreshLaunch = entry.runningCount === 0;
		for (const wave of magneticWaves.values()) {
			wave.triggerBounce(key, isFreshLaunch);
		}
		if (!isFreshLaunch) return;
		const prev = animTimers.get(key);
		if (prev) clearTimeout(prev);

		launchingKeys = { ...launchingKeys, [key]: true };
		animTimers.set(
			key,
			setTimeout(() => {
				animTimers.delete(key);
				const copy = { ...launchingKeys };
				delete copy[key];
				launchingKeys = copy;
			}, scaleDuration(440))
		);
	}

	function cancelPreviewTimers(monKey: string): void {
		const showT = previewShowTimers.get(monKey);
		if (showT) {
			clearTimeout(showT);
			previewShowTimers.delete(monKey);
		}
		const hideT = previewHideTimers.get(monKey);
		if (hideT) {
			clearTimeout(hideT);
			previewHideTimers.delete(monKey);
		}
	}

	function maybeClearStickyReveal(monKey: string): void {
		if (cfg.visibility === 'always') return;
		if (
			pointerInsideDock.get(monKey) ||
			menuOpenByMonitor[monKey] ||
			previewKeyByMonitor[monKey] ||
			focusedByMonitor[monKey] ||
			draggingKeyByMonitor[monKey]
		) {
			return;
		}
		dockStore.clearForceReveal();
		if (revealedByMonitor[monKey]) {
			revealedByMonitor = { ...revealedByMonitor, [monKey]: false };
		}
	}

	function closePreview(monKey: string): void {
		cancelPreviewTimers(monKey);
		if (previewKeyByMonitor[monKey]) {
			previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: null };
		}
		queueMicrotask(() => maybeClearStickyReveal(monKey));
	}

	function requestThumbsForEntry(entry: DockAppEntry): void {
		if (!thumbs || entry.runningCount === 0) return;
		const seen = new Set<string>();
		if (entry.appId) {
			seen.add(entry.appId.toLowerCase());
			thumbs.requestCaptureApp(entry.appId);
		}
		for (const win of entry.windows) {
			const lower = (win.appId ?? '').trim().toLowerCase();
			if (lower && !seen.has(lower)) {
				seen.add(lower);
				thumbs.requestCaptureApp(win.appId);
			}
		}
	}

	function schedulePreviewShow(monKey: string, entry: DockAppEntry): void {
		const hideT = previewHideTimers.get(monKey);
		if (hideT) {
			clearTimeout(hideT);
			previewHideTimers.delete(monKey);
		}
		const showT = previewShowTimers.get(monKey);
		if (showT) {
			clearTimeout(showT);
			previewShowTimers.delete(monKey);
		}

		if (
			entry.runningCount === 0 ||
			menuOpenByMonitor[monKey] ||
			draggingKeyByMonitor[monKey]
		) {
			closePreview(monKey);
			return;
		}

		// If a preview is already open on this monitor, switch immediately with zero flicker
		if (previewKeyByMonitor[monKey]) {
			if (previewKeyByMonitor[monKey] !== entry.key) {
				previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: entry.key };
			}
			requestThumbsForEntry(entry);
			return;
		}

		previewShowTimers.set(
			monKey,
			setTimeout(() => {
				previewShowTimers.delete(monKey);
				if (menuOpenByMonitor[monKey] || draggingKeyByMonitor[monKey]) return;
				previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: entry.key };
				requestThumbsForEntry(entry);
			}, PREVIEW_SHOW_DELAY_MS)
		);
	}

	function schedulePreviewHide(monKey: string): void {
		const showT = previewShowTimers.get(monKey);
		if (showT) {
			clearTimeout(showT);
			previewShowTimers.delete(monKey);
		}
		if (!previewKeyByMonitor[monKey]) return;
		const prevHide = previewHideTimers.get(monKey);
		if (prevHide) clearTimeout(prevHide);
		previewHideTimers.set(
			monKey,
			setTimeout(() => {
				previewHideTimers.delete(monKey);
				if (previewKeyByMonitor[monKey]) {
					previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: null };
				}
				maybeClearStickyReveal(monKey);
			}, PREVIEW_HIDE_DELAY_MS)
		);
	}

	function attachPreviewPopover(monKey: string) {
		const cached = previewPopoverAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			const scope = new SignalScope();

			if (Gtk?.EventControllerMotion && widget?.add_controller) {
				const motion = new Gtk.EventControllerMotion();
				scope.connect(motion, 'enter', () => {
					const hideT = previewHideTimers.get(monKey);
					if (hideT) {
						clearTimeout(hideT);
						previewHideTimers.delete(monKey);
					}
				});
				scope.connect(motion, 'leave', () => {
					schedulePreviewHide(monKey);
				});
				widget.add_controller(motion);
				scope.add(() => widget.remove_controller?.(motion));
			}

			queueMicrotask(() => {
				try {
					widget.popup?.();
				} catch {
					// ignore headless
				}
			});

			return () => {
				scope.dispose();
				try {
					widget.popdown?.();
				} catch {
					// ignore
				}
			};
		});
		previewPopoverAttachments.set(monKey, fn);
		return fn;
	}

	function attachRoving(monKey: string, vertical: boolean) {
		const key = `${monKey}:${vertical ? 'v' : 'h'}`;
		const cached = rovingAttachments.get(key);
		if (cached) return cached;
		const fn = rovingTabIndex({
			orientation: vertical ? 'vertical' : 'horizontal',
			wrap: true
		});
		rovingAttachments.set(key, fn);
		return fn;
	}

	function handleActivate(monKey: string, entry: DockAppEntry): void {
		closePreview(monKey);
		triggerLaunchHop(entry);
		void dockStore.activateEntry(entry);
	}

	function computeHotspotAnchor(pos: DockPosition): string {
		if (pos === 'left') return 'left top bottom';
		if (pos === 'right') return 'right top bottom';
		return 'bottom left right';
	}

	/**
	 * Opens the `<revealer>` strictly AFTER the Wayland LayerShell window maps + 1 frame,
	 * ensuring a silky 180Hz slide-in every time with zero snap or jitter.
	 */
	function attachDockWindow(monKey: string) {
		const cached = dockWindowAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((win: any) => {
			applyA11yToWindow(win);
			const Gtk = getGI('Gtk', '4.0');
			const GLib = getGI('GLib', '2.0');
			const scope = new SignalScope();
			let tickId: number | null = null;
			let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
			let started = false;

			const clearHandles = () => {
				if (tickId !== null) {
					const id = tickId;
					tickId = null;
					try {
						win.remove_tick_callback?.(id);
					} catch {
						// ignore
					}
				}
				if (fallbackTimer !== null) {
					clearTimeout(fallbackTimer);
					fallbackTimer = null;
				}
			};

			const openIfDesired = () => {
				clearHandles();
				if (desiredByMonitor.get(monKey)) {
					revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: true };
				}
				if (pendingFocusMonitorKey === monKey) {
					queueMicrotask(() => {
						if (focusFirstDockItem(monKey)) {
							pendingFocusMonitorKey = null;
						}
					});
				}
			};

			const scheduleOpen = () => {
				if (started) return;
				started = true;
				if (isReducedMotion()) {
					openIfDesired();
					return;
				}
				if (typeof win.add_tick_callback === 'function') {
					let frames = 0;
					win.queue_draw?.();
					tickId = win.add_tick_callback(() => {
						frames += 1;
						if (frames >= 2) {
							tickId = null;
							openIfDesired();
							return GLib?.SOURCE_REMOVE ?? false;
						}
						win.queue_draw?.();
						return GLib?.SOURCE_CONTINUE ?? true;
					});
				}
				fallbackTimer = setTimeout(openIfDesired, 55);
			};

			scope.connect(win, 'map', scheduleOpen);
			if (win.get_mapped?.()) scheduleOpen();

			// Detect dragging a pinned icon off the dock capsule to unpin cleanly
			if (Gtk?.EventControllerMotion && win?.add_controller) {
				const winMotion = new Gtk.EventControllerMotion();
				scope.connect(winMotion, 'motion', (_m: any, x: number, y: number) => {
					if (!draggingKeyByMonitor[monKey]) return;
					const surface = surfaceWidgets.get(monKey);
					let outside = false;
					if (surface && typeof surface.compute_bounds === 'function') {
						try {
							const res = surface.compute_bounds(win);
							const ok = Array.isArray(res) ? Boolean(res[0]) : false;
							const bounds = Array.isArray(res) ? res[1] : null;
							if (ok && bounds) {
								const bx = Number(bounds.origin?.x ?? bounds.get_x?.() ?? 0);
								const by = Number(bounds.origin?.y ?? bounds.get_y?.() ?? 0);
								const bw = Number(bounds.size?.width ?? bounds.get_width?.() ?? 0);
								const pad = 42;
								if (cfg.position === 'bottom') {
									outside = y < by - pad;
								} else if (cfg.position === 'left') {
									outside = x > bx + bw + pad;
								} else if (cfg.position === 'right') {
									outside = x < bx - pad;
								}
							}
						} catch {
							// ignore
						}
					}
					if (Boolean(dragOffByMonitor[monKey]) !== outside) {
						dragOffByMonitor = { ...dragOffByMonitor, [monKey]: outside };
					}
				});
				scope.connect(winMotion, 'leave', () => {
					if (!draggingKeyByMonitor[monKey]) return;
					if (!dragOffByMonitor[monKey]) {
						dragOffByMonitor = { ...dragOffByMonitor, [monKey]: true };
					}
				});
				win.add_controller(winMotion);
				scope.add(() => win.remove_controller?.(winMotion));
			}

			scope.add(clearHandles);
			return () => scope.dispose();
		});
		dockWindowAttachments.set(monKey, fn);
		return fn;
	}

	// Edge dwell hysteresis trigger + touch swipe-in gesture (reveals dodge-windows / auto-hide dock on touchscreens)
	function attachEdgeHotspot(monKey: string) {
		const cached = edgeHotspotAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			const GLib = getGI('GLib', '2.0');
			if (!widget?.add_controller) return;

			const scope = new SignalScope();
			let dwellTimer: number | ReturnType<typeof setTimeout> | null = null;
			let isGlib = false;

			const cancelDwell = () => {
				if (dwellTimer === null) return;
				try {
					if (isGlib) GLib?.source_remove?.(dwellTimer as number);
					else clearTimeout(dwellTimer as ReturnType<typeof setTimeout>);
				} catch {
					// ignore
				}
				dwellTimer = null;
				isGlib = false;
			};

			const revealFromEdge = () => {
				dockStore.clearSuppressed();
				revealedByMonitor = { ...revealedByMonitor, [monKey]: true };
			};

			if (Gtk?.EventControllerMotion) {
				const ctrl = new Gtk.EventControllerMotion();
				const scheduleDwell = () => {
					if (dwellTimer !== null) return;
					const delay = Math.max(0, cfg.dwellMs);
					if (delay === 0) {
						revealFromEdge();
						return;
					}
					if (GLib?.timeout_add) {
						isGlib = true;
						dwellTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, delay, () => {
							dwellTimer = null;
							isGlib = false;
							revealFromEdge();
							return GLib.SOURCE_REMOVE ?? false;
						});
					} else {
						isGlib = false;
						dwellTimer = setTimeout(() => {
							dwellTimer = null;
							revealFromEdge();
						}, delay);
					}
				};
				scope.connect(ctrl, 'enter', scheduleDwell);
				scope.connect(ctrl, 'motion', scheduleDwell);
				scope.connect(ctrl, 'leave', () => cancelDwell());

				widget.add_controller(ctrl);
				scope.add(() => widget.remove_controller?.(ctrl));
			}

			// Touch swipe-up (or swipe-in from left/right edge) gesture for touchscreens
			if (Gtk?.GestureDrag) {
				const drag = new Gtk.GestureDrag();
				drag.set_touch_only?.(true);
				let swiped = false;
				const checkSwipe = (dx: number, dy: number) => {
					if (swiped) return;
					const triggered =
						cfg.position === 'left'
							? dx >= 16 && dx >= Math.abs(dy)
							: cfg.position === 'right'
								? dx <= -16 && Math.abs(dx) >= Math.abs(dy)
								: dy <= -16 && Math.abs(dy) >= Math.abs(dx);
					if (triggered) {
						swiped = true;
						cancelDwell();
						revealFromEdge();
					}
				};
				scope.connect(drag, 'drag-begin', () => {
					swiped = false;
				});
				scope.connect(drag, 'drag-update', (_g: any, dx: number, dy: number) => {
					checkSwipe(dx, dy);
				});
				scope.connect(drag, 'drag-end', (_g: any, dx: number, dy: number) => {
					checkSwipe(dx, dy);
				});
				widget.add_controller(drag);
				scope.add(() => widget.remove_controller?.(drag));
			}

			scope.add(cancelDwell);
			return () => scope.dispose();
		});
		edgeHotspotAttachments.set(monKey, fn);
		return fn;
	}

	function attachDockPresence(monKey: string) {
		const cached = dockPresenceAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			surfaceWidgets.set(monKey, widget);
			const Gtk = getGI('Gtk', '4.0');
			const GLib = getGI('GLib', '2.0');
			if (!widget?.add_controller) {
				return () => {
					if (surfaceWidgets.get(monKey) === widget) surfaceWidgets.delete(monKey);
				};
			}

			const scope = new SignalScope();
			let leaveTimer: number | ReturnType<typeof setTimeout> | null = null;
			let isGlib = false;

			const cancelLeave = () => {
				if (leaveTimer === null) return;
				try {
					if (isGlib) GLib?.source_remove?.(leaveTimer as number);
					else clearTimeout(leaveTimer as ReturnType<typeof setTimeout>);
				} catch {
					// ignore
				}
				leaveTimer = null;
				isGlib = false;
			};

			const wave = getMagneticWave(monKey);
			wave.attachSurface(widget, cfg.position);

			if (Gtk?.EventControllerMotion) {
				const motion = new Gtk.EventControllerMotion();
				scope.connect(motion, 'enter', (_m: any, x: number, y: number) => {
					pointerInsideDock.set(monKey, true);
					cancelLeave();
					if (cfg.visibility !== 'always') {
						revealedByMonitor = { ...revealedByMonitor, [monKey]: true };
					}
					if (!draggingKeyByMonitor[monKey]) {
						wave.setPosition(cfg.position);
						wave.onPointerMotion(x, y);
					}
				});
				scope.connect(motion, 'motion', (_m: any, x: number, y: number) => {
					if (!draggingKeyByMonitor[monKey]) {
						wave.setPosition(cfg.position);
						wave.onPointerMotion(x, y);
					}
				});
				scope.connect(motion, 'leave', () => {
					pointerInsideDock.set(monKey, false);
					clearHoveredItem(monKey);
					wave.onPointerLeave();
					schedulePreviewHide(monKey);
					if (cfg.visibility === 'always') return;
					cancelLeave();
					const hideNow = () => {
						if (
							menuOpenByMonitor[monKey] ||
							previewKeyByMonitor[monKey] ||
							focusedByMonitor[monKey] ||
							draggingKeyByMonitor[monKey]
						) {
							return;
						}
						dockStore.clearForceReveal();
						revealedByMonitor = { ...revealedByMonitor, [monKey]: false };
					};
					const delay = Math.max(0, cfg.leaveDelayMs);
					if (delay === 0) {
						hideNow();
					} else if (GLib?.timeout_add) {
						isGlib = true;
						leaveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, delay, () => {
							leaveTimer = null;
							isGlib = false;
							hideNow();
							return GLib.SOURCE_REMOVE ?? false;
						});
					} else {
						isGlib = false;
						leaveTimer = setTimeout(() => {
							leaveTimer = null;
							hideNow();
						}, delay);
					}
				});
				widget.add_controller(motion);
				scope.add(() => widget.remove_controller?.(motion));
			}

			if (Gtk?.EventControllerFocus) {
				const focusCtrl = new Gtk.EventControllerFocus();
				scope.connect(focusCtrl, 'enter', () => {
					cancelLeave();
					focusedByMonitor = { ...focusedByMonitor, [monKey]: true };
				});
				scope.connect(focusCtrl, 'leave', () => {
					focusedByMonitor = { ...focusedByMonitor, [monKey]: false };
					queueMicrotask(() => maybeClearStickyReveal(monKey));
				});
				widget.add_controller(focusCtrl);
				scope.add(() => widget.remove_controller?.(focusCtrl));
			}

			scope.add(() => {
				cancelLeave();
				wave.dispose();
				if (magneticWaves.get(monKey) === wave) magneticWaves.delete(monKey);
				if (surfaceWidgets.get(monKey) === widget) surfaceWidgets.delete(monKey);
			});
			return () => scope.dispose();
		});
		dockPresenceAttachments.set(monKey, fn);
		return fn;
	}

	// Memoized per-(monKey, entryKey) hover controller; reads latest reactive entry & idx without teardown churn.
	function attachItemHover(monKey: string, entryKey: string) {
		const menuKey = `${monKey}:${entryKey}`;
		const cached = itemHoverAttachments.get(menuKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			itemButtonWidgets.set(menuKey, widget);
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk?.EventControllerMotion || !widget?.add_controller) {
				return () => {
					if (itemButtonWidgets.get(menuKey) === widget) itemButtonWidgets.delete(menuKey);
				};
			}
			const scope = new SignalScope();
			const motion = new Gtk.EventControllerMotion();
			scope.connect(motion, 'enter', () => {
				if (!draggingKeyByMonitor[monKey]) {
					const idx = latestIdxByKey.get(entryKey) ?? -1;
					const cur = latestEntryByKey.get(entryKey);
					if (idx >= 0) setHoveredItem(monKey, idx);
					if (cur) schedulePreviewShow(monKey, cur);
				}
			});
			scope.connect(motion, 'leave', () => {
				schedulePreviewHide(monKey);
			});
			widget.add_controller(motion);
			scope.add(() => widget.remove_controller?.(motion));
			scope.add(() => {
				if (itemButtonWidgets.get(menuKey) === widget) itemButtonWidgets.delete(menuKey);
			});
			return () => scope.dispose();
		});
		itemHoverAttachments.set(menuKey, fn);
		return fn;
	}

	// Memoized middle-click (new window) & discrete scroll-wheel (cycle windows)
	function attachItemInteractions(entryKey: string) {
		const cached = itemInteractionAttachments.get(entryKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk || !widget?.add_controller) return;
			const scope = new SignalScope();

			if (Gtk.GestureClick) {
				const midClick = new Gtk.GestureClick({ button: 2 });
				scope.connect(midClick, 'released', () => {
					const current = latestEntryByKey.get(entryKey);
					if (!current) return;
					triggerLaunchHop(current);
					dockStore.launchApp(current.desktopId ?? current.appId);
				});
				widget.add_controller(midClick);
				scope.add(() => widget.remove_controller?.(midClick));
			}

			if (Gtk.EventControllerScroll) {
				const flags =
					(Gtk.EventControllerScrollFlags?.VERTICAL ?? 2) |
					(Gtk.EventControllerScrollFlags?.DISCRETE ?? 4);
				const scroll = new Gtk.EventControllerScroll({ flags });
				let lastScrollMs = 0;
				scope.connect(scroll, 'scroll', (_ctrl: any, _dx: number, dy: number) => {
					const current = latestEntryByKey.get(entryKey);
					if (!current || current.windows.length === 0 || Math.abs(dy) < 0.05) return false;
					const nowMs = Date.now();
					if (nowMs - lastScrollMs < 120) return true;
					lastScrollMs = nowMs;
					void dockStore.cycleEntryWindows(current, dy > 0 ? 1 : -1);
					return true;
				});
				widget.add_controller(scroll);
				scope.add(() => widget.remove_controller?.(scroll));
			}

			return () => scope.dispose();
		});
		itemInteractionAttachments.set(entryKey, fn);
		return fn;
	}

	function attachItemDrop(monKey: string, entryKey: string) {
		const cacheKey = `${monKey}:${entryKey}`;
		const cached = itemDropAttachments.get(cacheKey);
		if (cached) return cached;
		const fn = nativeDropTarget({
			accept: ['files', 'text'],
			action: 'copy',
			hoverClass: 'dnd-drop-over',
			onEnter: () => {
				if (cfg.visibility !== 'always') {
					revealedByMonitor = { ...revealedByMonitor, [monKey]: true };
				}
			},
			onDrop: (payload) => {
				const current = latestEntryByKey.get(entryKey);
				if (!current) return false;
				const targets =
					payload.files.length > 0
						? payload.files
						: payload.text
							? payload.text
									.split(/\r?\n/)
									.map((line) => line.trim())
									.filter((line) => line.startsWith('/') || /^[a-z][a-z0-9+.-]*:\/\//i.test(line))
							: [];
				if (targets.length === 0) return false;
				triggerLaunchHop(current);
				return dockStore.launchAppWithFiles(current.desktopId ?? current.appId, targets);
			}
		});
		itemDropAttachments.set(cacheKey, fn);
		return fn;
	}

	function attachItemMenu(monKey: string, entryKey: string) {
		const menuKey = `${monKey}:${entryKey}`;
		const cached = itemMenuAttachments.get(menuKey);
		if (cached) return cached;
		const fn = contextMenuTrigger(() => {
			closePreview(monKey);
			menuOpenByMonitor = { ...menuOpenByMonitor, [monKey]: true };
			return itemMenus.get(menuKey);
		});
		itemMenuAttachments.set(menuKey, fn);
		return fn;
	}

	function buildMenuItems(entry: DockAppEntry): ContextMenuItem[] {
		const items: ContextMenuItem[] = [{ id: 'hdr', label: entry.name, section: true }];

		if (entry.windows.length > 1) {
			for (const win of entry.windows.slice(0, 6)) {
				items.push({
					id: `win-${win.id}`,
					label: win.title || entry.name,
					icon: win.focused ? 'radio_button_checked' : 'web_asset',
					checked: win.focused,
					action: () => void dockStore.focusWindow(win)
				});
			}
			items.push({ id: 'sep-wins', label: '', separator: true });
		}

		items.push(
			{
				id: 'new-win',
				label: 'New Window',
				icon: 'open_in_new',
				action: () => dockStore.launchApp(entry.desktopId ?? entry.appId)
			},
			{
				id: 'pin',
				label: entry.pinned ? 'Unpin from Dock' : 'Pin to Dock',
				icon: 'push_pin',
				checked: entry.pinned,
				action: () => dockStore.togglePin(entry.desktopId ?? entry.appId)
			}
		);

		if (entry.runningCount > 0) {
			items.push(
				{ id: 'sep-close', label: '', separator: true },
				{
					id: 'close-all',
					label: entry.runningCount > 1 ? `Close All (${entry.runningCount})` : 'Close Window',
					icon: 'close',
					danger: true,
					action: () => void dockStore.closeAllWindows(entry)
				}
			);
		}

		return items;
	}
</script>

{#snippet renderDockItem(entry: DockAppEntry, monKey: string, visualIdx: number)}
	{@const menuKey = `${monKey}:${entry.key}`}
	{@const dots = Array.from({ length: entry.indicatorDots }, (_, i) => i)}
	{@const hovIdx = hoveredIndexByMonitor[monKey] ?? -1}
	{@const dist = hovIdx >= 0 ? Math.abs(visualIdx - hovIdx) : 99}
	{@const showPreview =
		previewKeyByMonitor[monKey] === entry.key &&
		entry.runningCount > 0 &&
		!menuOpenByMonitor[monKey] &&
		!draggingKeyByMonitor[monKey]}
	<box class="dock-item-wrap" hexpand vexpand>
		<ContextMenu
			label={`${entry.name} options`}
			items={() => buildMenuItems(entry)}
			onbind={(api) => itemMenus.set(menuKey, api)}
			onclose={() => {
				menuOpenByMonitor = { ...menuOpenByMonitor, [monKey]: false };
				queueMicrotask(() => maybeClearStickyReveal(monKey));
			}}
		/>

		{#if showPreview}
			{@const visibleWindows = entry.windows.slice(0, 4)}
			{@const previewW = visibleWindows.length <= 2 ? 228 : 202}
			{@const previewH = visibleWindows.length <= 2 ? 140 : 124}
			<popover
				type="context"
				class="shell-popover dock-preview-popover blur-r-16"
				autohide={false}
				has-arrow={false}
				position={cfg.position === 'left' ? 'right' : cfg.position === 'right' ? 'left' : 'top'}
				{@attach attachPreviewPopAnim}
				{@attach attachPreviewPopover(monKey)}
			>
				<box
					class="dock-preview-strip"
					orientation={isVertical && visibleWindows.length > 1 ? 'vertical' : 'horizontal'}
					spacing={5}
					accessible-role="group"
					aria-label={`${entry.name} open window previews`}
				>
					{#each visibleWindows as win (win.id)}
						{@const thumbTex = thumbs?.getThumbTexture(win) ?? null}
						<overlay
							class="dock-preview-item"
							class:focused={win.focused}
							width-request={previewW}
							height-request={previewH}
						>
							<button
								class="dock-preview-btn"
								class:focused={win.focused}
								focusable
								hexpand
								vexpand
								aria-label={`Focus ${win.title || entry.name}`}
								onclick={() => {
									closePreview(monKey);
									void dockStore.focusWindow(win);
								}}
							>
								<overlay
									class="dock-preview-frame"
									class:has-thumb={Boolean(thumbTex)}
									overflow="hidden"
								>
									<LiveThumbFrame
										class="dock-preview-thumb"
										texture={thumbTex}
										width={previewW}
										height={previewH}
										gicon={entry.gicon}
										iconName={entry.iconName}
										fallbackIconSize={38}
									/>

									<box
										type="overlay"
										class="dock-preview-caption"
										valign="end"
										halign="fill"
										spacing={6}
										can-target={false}
									>
										{#if win.focused}
											<box class="dock-preview-focus-dot" valign="center" />
										{/if}
										<label
											class="dock-preview-title"
											xalign={0}
											hexpand
											ellipsize="end"
											max-width-chars={24}
										>
											{win.title || entry.name}
										</label>
									</box>
								</overlay>
							</button>

							<button
								type="overlay"
								class="dock-preview-close"
								halign="end"
								valign="start"
								margin-top={6}
								margin-end={6}
								focusable
								aria-label={`Close ${win.title || entry.name}`}
								onclick={() => void compositor?.closeWindow(win.id)}
							>
								<MatIcon name="close" size={11} center />
							</button>
						</overlay>
					{/each}
				</box>
			</popover>
		{/if}

		<button
			class="dock-item"
			class:focused={entry.focused}
			class:running={entry.runningCount > 0}
			class:urgent={entry.urgent}
			class:mag-0={dist === 0}
			class:mag-1={dist === 1}
			class:launching={Boolean(launchingKeys[entry.key])}
			hexpand
			vexpand
			focusable
			aria-label={`${entry.name}${entry.runningCount > 0 ? `, ${entry.runningCount} open ${entry.runningCount === 1 ? 'window' : 'windows'}` : ''}${entry.badgeCount > 0 ? `, ${entry.badgeCount} unread` : ''}${entry.progress !== null ? `, ${Math.round(entry.progress * 100)}% progress` : ''}${entry.focused ? ', focused' : ''}${entry.urgent ? ', needs attention' : ''}`}
			tooltip={entry.runningCount > 0 ? undefined : entry.name}
			onclick={() => handleActivate(monKey, entry)}
			{@attach attachItemHover(monKey, entry.key)}
			{@attach attachItemInteractions(entry.key)}
			{@attach attachItemDrop(monKey, entry.key)}
			{@attach attachItemMenu(monKey, entry.key)}
		>
			<overlay halign="center" valign="center">
			<box
				class="dock-item-inner"
				orientation={isVertical ? 'horizontal' : 'vertical'}
				spacing={3}
				halign="center"
				valign="center"
			>
				{#if cfg.position === 'right'}
					<box class="dock-dots vertical" orientation="vertical" spacing={2} valign="center">
						{#each dots as d (d)}
							<box class="dock-dot" class:focused={entry.focused} />
						{/each}
					</box>
				{/if}

				<!-- Visually animated icon layer (`Gtk.Fixed` with `overflow="visible"` + GPU `Gsk.Transform`) -->
				<fixed
					class="dock-icon-fixed"
					overflow="visible"
					width-request={cfg.iconSize}
					height-request={cfg.iconSize}
					can-target={false}
					halign="center"
					valign="center"
				>
					<box
						class="dock-icon-visual"
						can-target={false}
						halign="center"
						valign="center"
						{@attach attachMagneticVisual(monKey, entry.key)}
					>
						{#if entry.gicon}
							<image class="dock-icon-img" gicon={entry.gicon} pixel-size={cfg.iconSize} />
						{:else if entry.iconName}
							<image class="dock-icon-img" icon-name={entry.iconName} pixel-size={cfg.iconSize} />
						{:else}
							<MatIcon name="apps" size={28} />
						{/if}
					</box>
				</fixed>

				{#if cfg.position === 'bottom'}
					<box class="dock-dots horizontal" spacing={3} halign="center">
						{#each dots as d (d)}
							<box class="dock-dot" class:focused={entry.focused} />
						{/each}
					</box>
				{:else if cfg.position === 'left'}
					<box class="dock-dots vertical" orientation="vertical" spacing={2} valign="center">
						{#each dots as d (d)}
							<box class="dock-dot" class:focused={entry.focused} />
						{/each}
					</box>
				{/if}
			</box>

			{#if entry.badgeCount > 0}
				<label
					type="overlay"
					class="dock-count-badge shell-num"
					halign="end"
					valign="start"
					can-target={false}
				>
					{entry.badgeCount > 99 ? '99+' : String(entry.badgeCount)}
				</label>
			{:else if entry.urgent}
				<box
					type="overlay"
					class="dock-urgent-badge"
					halign="end"
					valign="start"
					can-target={false}
				/>
			{/if}

			{#if entry.progress !== null}
				<progressbar
					type="overlay"
					class="dock-progress-bar"
					fraction={entry.progress}
					halign="fill"
					valign="end"
					can-target={false}
				/>
			{/if}
			</overlay>
		</button>
	</box>
{/snippet}

{#each monitorTargets as target (target.key)}
	{@const wantShow = shouldShowDock(target.key, target.connector)}
	{@const isMounted = Boolean(mountedByMonitor[target.key])}
	{@const isRevealerOpen = Boolean(revealOpenByMonitor[target.key])}
	{@const hotspotAnchor = computeHotspotAnchor(cfg.position)}
	{@const pinnedCount = dockStore.pinnedEntries.length}
	{@const showSep =
		cfg.showSeparator && pinnedCount > 0 && dockStore.runningOnlyEntries.length > 0}
	{@const viewportCrossSize = cfg.iconSize + 60 + cfg.margin}

	<!-- Edge Dwell Trigger Hotspot (active whenever dock is hidden in dodge-windows / auto-hide) -->
	{#if dockStore.visible && cfg.visibility !== 'always' && !wantShow && !isMounted}
		<window
			class="dock-edge-hotspot no-blur"
			namespace="shell-dock-hotspot"
			layer="overlay"
			anchor={hotspotAnchor}
			exclusivity="normal"
			keymode="none"
			decorated={false}
			monitor={target.monitor}
		>
			<box
				class="dock-edge-hotspot-zone"
				hexpand={!isVertical}
				vexpand={isVertical}
				height-request={isVertical ? undefined : isTabletMode ? 12 : 6}
				width-request={isVertical ? (isTabletMode ? 12 : 6) : undefined}
				{@attach attachEdgeHotspot(target.key)}
			/>
		</window>
	{/if}

	{#if isMounted && dockStore.entries.length > 0}
		<window
			class="shell-dock-window dock-pos-{cfg.position}"
			class:tablet-mode={isTabletMode}
			class:vertical={isVertical}
			namespace="shell-dock"
			layer={cfg.visibility === 'always' ? 'top' : 'overlay'}
			anchor={cfg.position}
			exclusive-edge={cfg.position}
			exclusivity={cfg.visibility === 'always' ? 'exclusive' : 'normal'}
			keymode="on-demand"
			layer-margin-top={0}
			layer-margin-bottom={0}
			layer-margin-left={0}
			layer-margin-right={0}
			monitor={target.monitor}
			decorated={false}
			{@attach attachDockWindow(target.key)}
		>
			<!-- Fixed cross-axis viewport prevents Wayland surface resize jitter while <revealer> glides -->
			<box
				class="dock-viewport"
				height-request={isVertical ? undefined : viewportCrossSize}
				width-request={isVertical ? viewportCrossSize : undefined}
				halign={cfg.position === 'left' ? 'start' : cfg.position === 'right' ? 'end' : 'center'}
				valign={cfg.position === 'bottom' ? 'end' : 'center'}
			>
				<revealer
					class="dock-revealer"
					transition-type={revealTransitionType}
					transition-duration={scaleDuration(210)}
					reveal-child={isRevealerOpen}
					halign={cfg.position === 'left' ? 'start' : cfg.position === 'right' ? 'end' : 'center'}
					valign={cfg.position === 'bottom' ? 'end' : 'center'}
				>
					<box
						class="dock-stage dock-pos-{cfg.position}"
						margin-bottom={cfg.position === 'bottom' ? cfg.margin : 0}
						margin-left={cfg.position === 'left' ? cfg.margin : 0}
						margin-right={cfg.position === 'right' ? cfg.margin : 0}
						halign="center"
						valign="center"
					>
						<box
							{@attach attachDockPresence(target.key)}
							{@attach attachRoving(target.key, isVertical)}
							class="shell-dock-surface blur-target blur-r-modal dock-pos-{cfg.position}"
							class:vertical={isVertical}
							orientation={isVertical ? 'vertical' : 'horizontal'}
							spacing={6}
							halign="center"
							valign="center"
							accessible-role="toolbar"
							aria-label="Application Dock"
						>
							{#if dockStore.pinnedEntries.length > 0}
								{@const pinDnd = getPinDnd(target.key)}
								{@const dragKey = draggingKeyByMonitor[target.key] ?? null}
								{@const dragOff = Boolean(dragOffByMonitor[target.key])}
								{@const dragEntry = dragKey
									? (dockStore.pinnedEntries.find((e) => e.key === dragKey) ?? null)
									: null}
								{#key `${isVertical}:${dockItemSize}`}
									<overlay class="dock-pinned-dnd-wrap" halign="center" valign="center">
										<box
											{@attach pinDnd.list}
											class="dock-pinned-list"
											class:is-dragging={dragKey !== null}
											halign="center"
											valign="center"
										>
											{#each dockStore.pinnedEntries as entry, i (entry.key)}
												<box
													{@attach pinDnd.item(entry.key)}
													class="dock-pinned-slot"
													class:dragging={dragKey === entry.key}
													halign="fill"
													valign="fill"
												>
													{@render renderDockItem(entry, target.key, i)}
												</box>
											{/each}
										</box>

										<box type="overlay" can-target={false} {@attach pinDnd.overlay}>
											{#if dragKey}
												<box {@attach pinDnd.dropShadow} class="dock-drop-shadow" can-target={false} />
												<box
													{@attach pinDnd.floatingCard}
													class="dock-drag-overlay"
													class:unpin-hint={dragOff}
													halign="center"
													valign="center"
													can-target={false}
												>
													{#if dragEntry}
														<box class="dock-icon-visual" can-target={false} halign="center" valign="center">
															{#if dragEntry.gicon}
																<image class="dock-icon-img" gicon={dragEntry.gicon} pixel-size={cfg.iconSize} />
															{:else if dragEntry.iconName}
																<image class="dock-icon-img" icon-name={dragEntry.iconName} pixel-size={cfg.iconSize} />
															{:else}
																<MatIcon name="apps" size={28} />
															{/if}
														</box>
													{/if}
												</box>
											{/if}
										</box>
									</overlay>
								{/key}
							{/if}

							{#if showSep}
								<separator
									class="dock-separator"
									orientation={isVertical ? 'horizontal' : 'vertical'}
									accessible-role="separator"
								/>
							{/if}

							{#each dockStore.runningOnlyEntries as entry, j (entry.key)}
								{@render renderDockItem(entry, target.key, pinnedCount + j)}
							{/each}
						</box>
					</box>
				</revealer>
			</box>
		</window>
	{/if}
{/each}
