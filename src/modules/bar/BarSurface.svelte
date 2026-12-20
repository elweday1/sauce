<script lang="ts">
	/**
	 * Multi-Edge Adaptive Shell Bar Surface (`src/modules/bar/BarSurface.svelte`).
	 *
	 * - Dynamic submodule projection via `ctx.getChildModule(id)` inside `<ShellBoundary>` (ZERO hardcoded switches).
	 * - Single shared lazy `SharedPopoverHost` per monitor (KDE Plasma 6 pattern).
	 * - Multi-edge placement (`top` | `bottom` | `left` | `right`).
	 * - Floating + KDE-style de-floating & adaptive opacity on maximized/tiled windows.
	 * - Auto-hide & dodge-windows with 150 ms edge dwell hysteresis (macOS pattern).
	 * - macOS active-monitor dimming (`.inactive-output` on unfocused outputs).
	 * - Configurable display notch cutout (`notchWidth`) splitting center into flanking zones.
	 * - Automatic narrow-screen / portrait overflow collapsing into a clean overflow popover.
	 * - Tablet-mode propagation, touch pull-down gestures (`barSwipeDown`), accessible `Ctrl+Alt+Tab`
	 *   focus shortcut (NO `<Control>q` shell-kill!), and Bar Edit Mode with Undo.
	 */
	import { untrack } from 'svelte';
	import {
		announce,
		collectFocusableChildren,
		focusTrap,
		rovingTabIndex,
		shortcut
	} from '#ui/a11y';
	import {
		createSortableList,
		swipe,
		type SortableListController
	} from '#ui/gestures';
	import {
		animatePopover,
		isReducedMotion,
		scaleDuration
	} from '#ui/motion';
	import {
		MonitorQuery,
		setup,
		SignalScope
	} from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		getA11yStore,
		MatIcon,
		ShellBoundary,
		UndoToast,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { barPopouts } from './bar-popouts.svelte.ts';
	import {
		barState,
		computeOverflowPartition,
		type BarPosition,
		type BarSection
	} from './bar-state.svelte.ts';
	import { registerBarFocusHandler } from './index.ts';
	import SharedPopoverHost from './SharedPopoverHost.svelte';

	interface MonitorEntry {
		monitor: any;
		key: string;
		connector: string | null;
		edidKey: string | null;
		width: number;
		height: number;
		orientation: 'portrait' | 'landscape';
	}

	let {
		ctx = null
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
	} = $props();

	const activeCtx = $derived(ctx ?? barState.ctx);
	const cfg = $derived(barState.config);
	const activeBarModuleIds = $derived([
		...barState.layout.start,
		...barState.layout.center,
		...barState.layout.end
	]);
	const compositor = $derived(barState.compositor);
	const a11yStore = getA11yStore();
	const isVertical = $derived(cfg.position === 'left' || cfg.position === 'right');
	const isTabletMode = $derived(Boolean(a11yStore.current.largeTargets));
	const DEFAULT_MONITOR_ENTRIES: MonitorEntry[] = [
		{
			monitor: null,
			key: 'default',
			connector: null,
			edidKey: null,
			width: 1920,
			height: 1080,
			orientation: 'landscape'
		}
	];

	const monitorQuery = new MonitorQuery();
	const monitorEntries = $derived.by<MonitorEntry[]>(() => {
		const snaps = monitorQuery.current;
		if (snaps.length === 0) {
			return DEFAULT_MONITOR_ENTRIES;
		}
		return snaps.map((s, idx) => ({
			monitor: s.monitor,
			key: s.connector || s.edidKey || `monitor-${idx}`,
			connector: s.connector || null,
			edidKey: s.edidKey || null,
			width: s.width || 1920,
			height: s.height || 1080,
			orientation: s.orientation
		}));
	});

	// Per-monitor surface & pill anchor widget registries (plain Maps — non-reactive)
	const surfaceWidgets = new Map<string, any>();
	const pillAnchors = new Map<string, Map<string, any>>();
	const editMenus = new Map<string, ContextMenuApi>();
	const hiddenMenus = new Map<string, ContextMenuApi>();
	const overflowPopovers = new Map<string, any>();
	const editDndControllers = new Map<string, { sig: string; ctrl: SortableListController<string> }>();
	const unmountTimers = new Map<string, ReturnType<typeof setTimeout>>();

	// Per-monitor auto-hide / dodge-windows reveal state & paired <revealer> lifecycle
	let revealedByMonitor = $state<Record<string, boolean>>({});
	let mountedByMonitor = $state<Record<string, boolean>>({});
	let revealerOpenByMonitor = $state<Record<string, boolean>>({});
	let overflowOpenByMonitor = $state<Record<string, boolean>>({});
	let focusedByMonitor = $state<Record<string, boolean>>({});
	let pillWidthsByMonitor = $state<Record<string, Record<string, number>>>({});
	let draggingEditIdBySection = $state<Record<string, string | null>>({});
	let selectedEditIdBySection = $state<Record<string, string | null>>({});

	const barRevealTransition = $derived<'slide-down' | 'slide-up' | 'slide-right' | 'slide-left'>(
		cfg.position === 'bottom'
			? 'slide-up'
			: cfg.position === 'left'
				? 'slide-right'
				: cfg.position === 'right'
					? 'slide-left'
					: 'slide-down'
	);

	function cancelUnmountTimer(monitorKey: string): void {
		const t = unmountTimers.get(monitorKey);
		if (!t) return;
		unmountTimers.delete(monitorKey);
		clearTimeout(t);
	}

	function scheduleBarUnmount(monitorKey: string): void {
		cancelUnmountTimer(monitorKey);
		const delay = scaleDuration(230);
		const finish = () => {
			unmountTimers.delete(monitorKey);
			mountedByMonitor = { ...mountedByMonitor, [monitorKey]: false };
		};
		if (delay === 0) {
			finish();
			return;
		}
		unmountTimers.set(monitorKey, setTimeout(finish, delay));
	}

	function splitCompositeBarKey(key: string): [string, string] {
		const sep = key.indexOf('\0');
		if (sep === -1) return [key, ''];
		return [key.slice(0, sep), key.slice(sep + 1)];
	}

	function pruneBarRecord<T>(rec: Record<string, T>, activeKeys: Set<string>): Record<string, T> {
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

	function pruneDetachedMonitors(activeKeys: Set<string>): void {
		for (const key of [...unmountTimers.keys()]) {
			if (!activeKeys.has(key)) cancelUnmountTimer(key);
		}
		for (const key of [...scrubTimers.keys()]) {
			if (!activeKeys.has(key)) cancelHoverScrub(key);
		}
		for (const key of [...hotspotDwellTimers.keys()]) {
			if (!activeKeys.has(key)) cancelHotspotDwell(key);
		}
		for (const key of [...barLeaveTimers.keys()]) {
			if (!activeKeys.has(key)) cancelBarLeave(key);
		}
		for (const [k, entry] of editDndControllers.entries()) {
			const [monKey] = splitCompositeBarKey(k);
			if (!activeKeys.has(monKey)) {
				entry.ctrl.cancel();
				editDndControllers.delete(k);
			}
		}
		for (const m of [
			swipeStartXByMonitor,
			surfaceWidgets,
			pillAnchors,
			overflowPopovers,
			hiddenMenus,
			surfaceAttachCache,
			hotspotAttachCache,
			swipeDownAttachCache,
			barShortcutCache,
			overflowPopoverAttachCache,
			overflowPopoverFocusTrapCache
		] as const) {
			for (const k of m.keys()) {
				if (!activeKeys.has(k)) m.delete(k);
			}
		}
		for (const m of [anchorAttachCache, barRovingCache, editMenus, editMenuAttachCache] as const) {
			for (const k of m.keys()) {
				const [monKey] = splitCompositeBarKey(k);
				if (!activeKeys.has(monKey)) m.delete(k);
			}
		}
		revealedByMonitor = pruneBarRecord(revealedByMonitor, activeKeys);
		mountedByMonitor = pruneBarRecord(mountedByMonitor, activeKeys);
		revealerOpenByMonitor = pruneBarRecord(revealerOpenByMonitor, activeKeys);
		overflowOpenByMonitor = pruneBarRecord(overflowOpenByMonitor, activeKeys);
		focusedByMonitor = pruneBarRecord(focusedByMonitor, activeKeys);
		pillWidthsByMonitor = pruneBarRecord(pillWidthsByMonitor, activeKeys);
	}

	// Drive paired <revealer> enter + exit lifecycle for auto-hide & dodge-windows modes
	$effect(() => {
		const barVis = barPopouts.barVisible;
		const always = cfg.visibility === 'always';
		const entries = monitorEntries;
		const activeKeys = new Set<string>();
		for (const entry of entries) {
			activeKeys.add(entry.key);
		}
		untrack(() => pruneDetachedMonitors(activeKeys));
		for (const entry of entries) {
			const key = entry.key;
			const shouldShow = barVis && (always || isBarRevealed(key, entry.connector));
			untrack(() => {
				if (shouldShow) {
					cancelUnmountTimer(key);
					if (!mountedByMonitor[key]) {
						mountedByMonitor = { ...mountedByMonitor, [key]: true };
						if (always || isReducedMotion()) {
							revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
						} else {
							revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
							queueMicrotask(() => {
								if (barPopouts.barVisible && isBarRevealed(key, entry.connector)) {
									revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
								}
							});
						}
					} else if (!revealerOpenByMonitor[key]) {
						revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
					}
				} else if (mountedByMonitor[key]) {
					if (revealerOpenByMonitor[key]) {
						revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
					}
					scheduleBarUnmount(key);
				}
			});
		}
	});

	$effect(() => {
		if (!barState.editMode) {
			editMenus.clear();
			hiddenMenus.clear();
			editMenuAttachCache.clear();
			for (const { ctrl } of editDndControllers.values()) ctrl.cancel();
			editDndControllers.clear();
		}
	});

	$effect(() => {
		return () => {
			for (const key of [...unmountTimers.keys()]) cancelUnmountTimer(key);
			for (const key of [...scrubTimers.keys()]) cancelHoverScrub(key);
			for (const key of [...hotspotDwellTimers.keys()]) cancelHotspotDwell(key);
			for (const key of [...barLeaveTimers.keys()]) cancelBarLeave(key);
			swipeStartXByMonitor.clear();
			for (const { ctrl } of editDndControllers.values()) ctrl.cancel();
			editDndControllers.clear();
			editMenus.clear();
			hiddenMenus.clear();
			overflowPopovers.clear();
			surfaceWidgets.clear();
			pillAnchors.clear();
			anchorAttachCache.clear();
			surfaceAttachCache.clear();
			hotspotAttachCache.clear();
			swipeDownAttachCache.clear();
			barShortcutCache.clear();
			barRovingCache.clear();
			editMenuAttachCache.clear();
			overflowPopoverAttachCache.clear();
			overflowPopoverFocusTrapCache.clear();
			scrubPending.clear();
			pillLoading.clear();
			pillFailed.clear();
		};
	});

	// Force GTK4 LayerShell windows to shrink/grow immediately when bar height or margin changes
	$effect(() => {
		const _h = cfg.height;
		const _m = cfg.margin;
		const _pos = cfg.position;
		void _h;
		void _m;
		void _pos;
		queueMicrotask(() => {
			for (const surface of surfaceWidgets.values()) {
				try {
					const win = surface?.get_root?.();
					if (win && !win.in_destruction?.()) {
						win.set_default_size?.(1, 1);
						win.queue_resize?.();
					}
					surface?.queue_resize?.();
				} catch {
					// ignore
				}
			}
		});
	});

	function getEditDnd(monitorKey: string, section: BarSection): SortableListController<string> {
		const dndKey = `${monitorKey}\0${section}`;
		const sig = `${isVertical}:${cfg.height}:${cfg.spacing}`;
		const cached = editDndControllers.get(dndKey);
		if (cached && cached.sig === sig) return cached.ctrl;
		if (cached) cached.ctrl.cancel();

		const ctrl = createSortableList<string>({
			orientation: isVertical ? 'vertical' : 'horizontal',
			crossSize: Math.max(28, cfg.height - 6),
			itemSize: isVertical ? 32 : 76,
			getItemSize: (id) => {
				if (isVertical) return 34;
				const measured = pillWidthsByMonitor[monitorKey]?.[id];
				return Math.max(46, Math.round((measured ?? 68) + 28));
			},
			gap: Math.max(2, cfg.spacing),
			dragThreshold: 6,
			liftScale: 1.05,
			enabled: () => barState.editMode && barState.layout[section].length > 1,
			getItems: () => barState.layout[section],
			isIgnoredTarget: (listWidget, sx, sy) => {
				try {
					// Gtk.PickFlags.DEFAULT = 0
					let cur = listWidget.pick?.(sx, sy, 0);
					while (cur && cur !== listWidget) {
						if (cur.has_css_class?.('bar-edit-more-btn')) return true;
						cur = cur.get_parent?.();
					}
				} catch {
					// ignore
				}
				return false;
			},
			getSelectedId: () => selectedEditIdBySection[dndKey] ?? null,
			onSelect: (id) => {
				selectedEditIdBySection = { ...selectedEditIdBySection, [dndKey]: id };
			},
			onDragStart: (id) => {
				draggingEditIdBySection = { ...draggingEditIdBySection, [dndKey]: id };
			},
			onMoveCommit: (id, targetIdx) => {
				barState.reorderInSection(section, id, targetIdx);
				const label = resolveHandle(id)?.def.meta?.label ?? id;
				announce(surfaceWidgets.get(monitorKey), `Moved ${label} to position ${targetIdx + 1}`, 'medium');
			},
			onDragEnd: () => {
				draggingEditIdBySection = { ...draggingEditIdBySection, [dndKey]: null };
			},
			onUndo: () => {
				barState.undo();
			},
			onEscape: () => {
				barState.toggleEditMode(false);
			}
		});
		editDndControllers.set(dndKey, { sig, ctrl });
		return ctrl;
	}

	function handleEditSlotKeyDown(
		monitorKey: string,
		id: string,
		e: {
			key?: string;
			altKey?: boolean;
			shiftKey?: boolean;
			widget?: any;
			preventDefault?: () => void;
		}
	): boolean {
		if (!barState.editMode) return false;
		if (e.key === 'Escape') {
			barState.toggleEditMode(false);
			e.preventDefault?.();
			return true;
		}
		if (!e.altKey && !e.shiftKey) return false;
		// Gtk.TextDirection.RTL = 2
		const isRtl = e.widget?.get_direction?.() === 2;
		let delta: -1 | 1 | 0 = 0;
		if (isVertical) {
			if (e.key === 'ArrowUp') delta = -1;
			else if (e.key === 'ArrowDown') delta = 1;
		} else {
			if (e.key === 'ArrowLeft') delta = isRtl ? 1 : -1;
			else if (e.key === 'ArrowRight') delta = isRtl ? -1 : 1;
		}
		if (delta === 0) return false;
		if (barState.moveStep(id, delta)) {
			const label = resolveHandle(id)?.def.meta?.label ?? id;
			announce(
				surfaceWidgets.get(monitorKey),
				`Moved ${label} ${delta < 0 ? 'earlier' : 'later'}`,
				'medium'
			);
		}
		e.preventDefault?.();
		return true;
	}

	// Lazy pill component cache keyed by submodule ID
	let loadedPills = $state<Record<string, any>>({});
	const pillLoading = new Set<string>();
	const pillFailed = new Set<string>();

	function resolveHandle(id: string): ActiveModuleHandle | undefined {
		const c = activeCtx;
		if (!c) return undefined;
		return c.getChildModule(id) ?? c.getActiveModules().find((m) => m.id === id);
	}

	function ensurePillLoaded(id: string): void {
		if (loadedPills[id] || pillLoading.has(id) || pillFailed.has(id)) return;
		const handle = resolveHandle(id);
		const loader = handle?.surfaces?.inline ?? handle?.surfaces?.pill;
		if (!loader) return;
		pillLoading.add(id);
		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				pillLoading.delete(id);
				const comp = mod?.default ?? mod;
				if (comp) {
					loadedPills = { ...loadedPills, [id]: comp };
				}
			})
			.catch((err) => {
				pillLoading.delete(id);
				pillFailed.add(id);
				console.error(`[shell:bar] Failed loading pill surface for "${id}":`, err);
			});
	}

	// Trigger lazy loading ONLY for submodule IDs currently present in the bar layout,
	// and prune stale caches when modules are removed or unloaded.
	$effect(() => {
		const c = activeCtx;
		const ids = activeBarModuleIds;
		const activeSet = new Set(ids);
		for (let i = 0; i < ids.length; i++) {
			ensurePillLoaded(ids[i]);
		}
		untrack(() => {
			for (const k of pillLoading) {
				if (!activeSet.has(k)) pillLoading.delete(k);
			}
			for (const k of pillFailed) {
				if (!activeSet.has(k)) pillFailed.delete(k);
			}
			for (const k of anchorAttachCache.keys()) {
				const [, modId] = splitCompositeBarKey(k);
				if (!activeSet.has(modId)) anchorAttachCache.delete(k);
			}
			for (const k of editMenuAttachCache.keys()) {
				const [, modId] = splitCompositeBarKey(k);
				if (!activeSet.has(modId)) editMenuAttachCache.delete(k);
			}
			for (const k of editMenus.keys()) {
				if (!activeSet.has(splitCompositeBarKey(k)[1])) editMenus.delete(k);
			}
			const installedSet = c
				? new Set(c.getActiveModules().map((m) => m.id))
				: activeSet;
			let dirtyPills = false;
			for (const k of Object.keys(loadedPills)) {
				if (!installedSet.has(k)) {
					dirtyPills = true;
					break;
				}
			}
			if (dirtyPills) {
				const next: Record<string, any> = {};
				for (const k of Object.keys(loadedPills)) {
					if (installedSet.has(k)) next[k] = loadedPills[k];
				}
				loadedPills = next;
			}
		});
	});

	$effect(() => {
		const c = activeCtx;
		if (!c) return;
		return c.on('host:module-reloaded', (ev: any) => {
			const id =
				typeof ev?.id === 'string'
					? ev.id
					: typeof ev?.moduleId === 'string'
						? ev.moduleId
						: '';
			if (!id) return;
			pillLoading.delete(id);
			pillFailed.delete(id);
			if (loadedPills[id]) {
				const next = { ...loadedPills };
				delete next[id];
				loadedPills = next;
			}
			if (activeBarModuleIds.includes(id)) {
				ensurePillLoaded(id);
			}
		});
	});

	function getAnchorFor(monitorKey: string, id: string): any {
		return pillAnchors.get(monitorKey)?.get(id) ?? null;
	}

	function measurePillWidth(monitorKey: string, id: string, widget: any): void {
		if (!widget) return;
		let w = 0;
		try {
			const allocW = Number(widget.get_allocated_width?.() ?? widget.get_width?.() ?? 0);
			if (Number.isFinite(allocW) && allocW > 4) w = allocW;
		} catch {
			// ignore
		}
		if (w <= 4 && typeof widget.get_preferred_size === 'function') {
			try {
				const pref = widget.get_preferred_size();
				const natW = Number(pref?.[1]?.width ?? pref?.[0]?.width ?? 0);
				if (Number.isFinite(natW) && natW > 4) w = natW;
			} catch {
				// ignore
			}
		}
		if (w <= 4) return;
		const rounded = Math.round(w);
		const curMap = pillWidthsByMonitor[monitorKey];
		const prev = curMap?.[id] ?? 0;
		if (Math.abs(prev - rounded) > 2) {
			pillWidthsByMonitor = {
				...pillWidthsByMonitor,
				[monitorKey]: { ...(curMap ?? {}), [id]: rounded }
			};
		}
	}

	const anchorAttachCache = new Map<string, ReturnType<typeof setup>>();

	function registerAnchor(monitorKey: string, id: string) {
		const cacheKey = `${monitorKey}\0${id}`;
		const existing = anchorAttachCache.get(cacheKey);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			let byId = pillAnchors.get(monitorKey);
			if (!byId) {
				byId = new Map();
				pillAnchors.set(monitorKey, byId);
			}
			byId.set(id, widget);

			const scope = new SignalScope();
			const scheduleMeasure = () => {
				scope.idle(() => {
					measurePillWidth(monitorKey, id, widget);
				});
			};

			if (typeof widget.connect === 'function') {
				scope.connect(widget, 'map', scheduleMeasure);
			}
			if (widget.get_mapped?.()) {
				scheduleMeasure();
			}

			return () => {
				scope.dispose();
				const cur = pillAnchors.get(monitorKey);
				if (cur && cur.get(id) === widget) {
					cur.delete(id);
					if (cur.size === 0) pillAnchors.delete(monitorKey);
				}
			};
		});
		anchorAttachCache.set(cacheKey, fn);
		return fn;
	}

	const surfaceAttachCache = new Map<string, ReturnType<typeof setup>>();
	const hotspotAttachCache = new Map<string, ReturnType<typeof setup>>();
	const swipeDownAttachCache = new Map<string, ReturnType<typeof setup>>();
	const barShortcutCache = new Map<string, ReturnType<typeof shortcut>>();
	const barRovingCache = new Map<string, ReturnType<typeof rovingTabIndex>>();
	const editMenuAttachCache = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	const overflowPopoverAttachCache = new Map<string, ReturnType<typeof setup>>();
	const overflowPopoverFocusTrapCache = new Map<string, ReturnType<typeof focusTrap>>();
	const attachOverflowPopoverAnim = animatePopover();

	const overflowPopoverPos = $derived(
		cfg.position === 'bottom'
			? 'top'
			: cfg.position === 'left'
				? 'right'
				: cfg.position === 'right'
					? 'left'
					: 'bottom'
	);

	function attachOverflowPopoverFocusTrap(monitorKey: string) {
		let fn = overflowPopoverFocusTrapCache.get(monitorKey);
		if (!fn) {
			fn = focusTrap({
				autoFocus: true,
				restoreFocus: true,
				active: () => Boolean(overflowOpenByMonitor[monitorKey]),
				onEscape: () => {
					try {
						overflowPopovers.get(monitorKey)?.popdown?.();
					} catch {
						// ignore
					}
				}
			});
			overflowPopoverFocusTrapCache.set(monitorKey, fn);
		}
		return fn;
	}

	function attachOverflowPopover(monitorKey: string) {
		let fn = overflowPopoverAttachCache.get(monitorKey);
		if (!fn) {
			fn = setup((pop: any) => {
				overflowPopovers.set(monitorKey, pop);
				return () => {
					if (overflowPopovers.get(monitorKey) === pop) {
						overflowPopovers.delete(monitorKey);
					}
				};
			});
			overflowPopoverAttachCache.set(monitorKey, fn);
		}
		return fn;
	}

	function attachBarShortcut(monitorKey: string) {
		let fn = barShortcutCache.get(monitorKey);
		if (!fn) {
			fn = shortcut('<Control><Alt>Tab', () => focusBarSurface(monitorKey));
			barShortcutCache.set(monitorKey, fn);
		}
		return fn;
	}

	function attachBarRoving(monitorKey: string, vertical: boolean) {
		const key = `${monitorKey}\0${vertical ? 'v' : 'h'}`;
		let fn = barRovingCache.get(key);
		if (!fn) {
			fn = rovingTabIndex({
				orientation: vertical ? 'vertical' : 'horizontal',
				wrap: true
			});
			barRovingCache.set(key, fn);
		}
		return fn;
	}

	function attachEditSlotMenu(menuKey: string) {
		let fn = editMenuAttachCache.get(menuKey);
		if (!fn) {
			fn = contextMenuTrigger(() => editMenus.get(menuKey));
			editMenuAttachCache.set(menuKey, fn);
		}
		return fn;
	}

	/**
	 * macOS menu-bar style hover-scrubbing: while a bar popover is open in `SharedPopoverHost`,
	 * sweeping the pointer over an adjacent pill that declares `surfaces.panel` switches the
	 * shared popover smoothly to that pill. Uses CAPTURE-phase motion on the bar surface so
	 * events are seen even while the popover's `autohide` GTK grab is active.
	 */
	const scrubPending = new Map<string, { id: string; anchor: any }>();
	const scrubTimers = new Map<string, ReturnType<typeof setTimeout>>();

	function cancelHoverScrub(monitorKey: string): void {
		scrubPending.delete(monitorKey);
		const t = scrubTimers.get(monitorKey);
		if (t) {
			clearTimeout(t);
			scrubTimers.delete(monitorKey);
		}
	}

	function handleSurfacePointerMoveCapture(monitorKey: string, x: number, y: number): void {
		if (barState.editMode || !barPopouts.hasAnyOpen(monitorKey)) {
			cancelHoverScrub(monitorKey);
			return;
		}
		const surface = surfaceWidgets.get(monitorKey);
		const anchors = pillAnchors.get(monitorKey);
		if (!surface || !anchors || anchors.size === 0) return;

		let hitId: string | null = null;
		let hitAnchor: any = null;
		for (const [id, anchor] of anchors) {
			if (!anchor?.get_mapped?.()) continue;
			try {
				const res = anchor.compute_bounds?.(surface);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const rect = Array.isArray(res) ? res[1] : null;
				if (!ok || !rect) continue;
				const rx = Number(rect.origin?.x ?? 0);
				const ry = Number(rect.origin?.y ?? 0);
				const rw = Number(rect.size?.width ?? 0);
				const rh = Number(rect.size?.height ?? 0);
				if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) {
					hitId = id;
					hitAnchor = anchor;
					break;
				}
			} catch {
				// ignore detached widget
			}
		}

		if (!hitId || !hitAnchor) {
			cancelHoverScrub(monitorKey);
			return;
		}

		const activeId = barPopouts.activeByMonitor[monitorKey]?.popoutId ?? null;
		if (hitId === activeId) {
			cancelHoverScrub(monitorKey);
			return;
		}
		if (!(resolveHandle(hitId)?.surfaces?.detail ?? resolveHandle(hitId)?.surfaces?.panel)) {
			cancelHoverScrub(monitorKey);
			return;
		}
		if (scrubPending.get(monitorKey)?.id === hitId) return;

		cancelHoverScrub(monitorKey);
		scrubPending.set(monitorKey, { id: hitId, anchor: hitAnchor });
		scrubTimers.set(
			monitorKey,
			setTimeout(() => {
				scrubTimers.delete(monitorKey);
				const pending = scrubPending.get(monitorKey);
				scrubPending.delete(monitorKey);
				if (!pending || barState.editMode || !barPopouts.hasAnyOpen(monitorKey)) return;
				if (barPopouts.activeByMonitor[monitorKey]?.popoutId === pending.id) return;
				barPopouts.open(pending.id, undefined, {
					monitorKey,
					anchorWidget: pending.anchor,
					fromHoverScrub: true
				});
			}, 45)
		);
	}

	let pendingFocusMonitorKey: string | null = null;
	let pendingFocusTimer: ReturnType<typeof setTimeout> | null = null;

	function registerSurface(monitorKey: string) {
		const existing = surfaceAttachCache.get(monitorKey);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			surfaceWidgets.set(monitorKey, widget);
			if (pendingFocusMonitorKey === monitorKey) {
				queueMicrotask(() => {
					if (focusBarSurface(monitorKey)) {
						pendingFocusMonitorKey = null;
					}
				});
			}
			return () => {
				if (surfaceWidgets.get(monitorKey) === widget) {
					surfaceWidgets.delete(monitorKey);
				}
			};
		});
		surfaceAttachCache.set(monitorKey, fn);
		return fn;
	}

	function computeAnchorString(pos: BarPosition): string {
		switch (pos) {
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

	const ZERO_MARGINS = Object.freeze({ top: 0, bottom: 0, left: 0, right: 0 });

	function computeMargins(pos: BarPosition, floating: boolean, defloated: boolean, margin: number) {
		// When `defloatOnMaximize` is enabled on a floating bar, keep layer-shell window anchored flush
		// and animate the floating margins in CSS (`.floating-inset` <-> `.defloated`) at 180Hz!
		if (!floating || defloated || cfg.defloatOnMaximize) {
			return ZERO_MARGINS;
		}
		if (pos === 'top') return { top: margin, bottom: 0, left: margin, right: margin };
		if (pos === 'bottom') return { top: 0, bottom: margin, left: margin, right: margin };
		if (pos === 'left') return { top: margin, bottom: margin, left: margin, right: 0 };
		return { top: margin, bottom: margin, left: 0, right: margin };
	}

	/**
	 * Bottom margin for the undo toast. A bottom bar with `visibility: always` is exclusive, so the
	 * normal-exclusivity toast already sits above it; auto-hiding bars reserve no zone, so clear
	 * their footprint (height + floating margin) explicitly to avoid overlap when revealed.
	 */
	const toastBottomMargin = $derived(
		cfg.position === 'bottom' && cfg.visibility !== 'always'
			? 20 + cfg.height + (cfg.floating ? cfg.margin : 0)
			: 20
	);

	function isOutputMaximized(connector: string | null): boolean {
		if (!compositor || !cfg.defloatOnMaximize) return false;
		const target = connector ?? compositor.focusedOutput?.name ?? '';
		if (!target) return false;
		try {
			if (typeof compositor.hasMaximizedOn === 'function') {
				return Boolean(compositor.hasMaximizedOn(target));
			}
			return Boolean(compositor.hasMaximizedOrTiledOn(target));
		} catch {
			return false;
		}
	}

	function isOutputMaximizedOrTiled(connector: string | null, forDodge = false): boolean {
		if (!compositor) return false;
		if (!forDodge && !cfg.adaptiveOpacity) return false;
		const target = connector ?? compositor.focusedOutput?.name ?? '';
		if (!target) return false;
		try {
			return Boolean(compositor.hasMaximizedOrTiledOn(target));
		} catch {
			return false;
		}
	}

	function isOutputFullscreen(connector: string | null): boolean {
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

	function isOutputFocused(connector: string | null): boolean {
		if (!compositor?.focusedOutput || !connector) return true;
		return compositor.focusedOutput.name === connector;
	}

	function isBarRevealed(monitorKey: string, connector: string | null): boolean {
		if (cfg.visibility === 'always') return true;
		if (barState.editMode) return true;
		if (barPopouts.hasAnyOpen(monitorKey)) return true;
		if (overflowOpenByMonitor[monitorKey]) return true;
		if (focusedByMonitor[monitorKey]) return true;
		if (revealedByMonitor[monitorKey]) return true;
		if (cfg.visibility === 'dodge-windows') {
			return !isOutputMaximizedOrTiled(connector, true);
		}
		return false;
	}

	// Edge hysteresis hotspot attachment (macOS dwell + touch swipe-in gesture for hidden bars!)
	const hotspotDwellTimers = new Map<string, ReturnType<typeof setTimeout>>();

	function cancelHotspotDwell(monitorKey: string): void {
		const t = hotspotDwellTimers.get(monitorKey);
		if (!t) return;
		clearTimeout(t);
		hotspotDwellTimers.delete(monitorKey);
	}

	function handleHotspotPointerEnter(monitorKey: string): void {
		cancelHotspotDwell(monitorKey);
		const delay = Math.max(0, cfg.dwellMs);
		if (delay === 0) {
			revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
			return;
		}
		hotspotDwellTimers.set(
			monitorKey,
			setTimeout(() => {
				hotspotDwellTimers.delete(monitorKey);
				revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
			}, delay)
		);
	}

	function attachEdgeHotspotSwipe(monitorKey: string) {
		const existing = hotspotAttachCache.get(monitorKey);
		if (existing) return existing;
		const fn = swipe({
			touchOnly: true,
			minVelocity: 60,
			onSwipe: (ev) => {
				const wanted =
					cfg.position === 'bottom'
						? 'up'
						: cfg.position === 'left'
							? 'right'
							: cfg.position === 'right'
								? 'left'
								: 'down';
				if (ev.direction === wanted) {
					cancelHotspotDwell(monitorKey);
					revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
				}
			}
		});
		hotspotAttachCache.set(monitorKey, fn);
		return fn;
	}

	// Auto-hide pointer hover & keyboard focus tracker on the bar surface
	const barLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

	function cancelBarLeave(monitorKey: string): void {
		const t = barLeaveTimers.get(monitorKey);
		if (!t) return;
		clearTimeout(t);
		barLeaveTimers.delete(monitorKey);
	}

	function handleBarPointerEnter(monitorKey: string): void {
		cancelBarLeave(monitorKey);
		if (cfg.visibility !== 'always' && !revealedByMonitor[monitorKey]) {
			revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
		}
	}

	function handleBarPointerLeave(monitorKey: string): void {
		if (cfg.visibility === 'always') return;
		cancelBarLeave(monitorKey);
		const hideNow = () => {
			if (
				barPopouts.hasAnyOpen(monitorKey) ||
				overflowOpenByMonitor[monitorKey] ||
				barState.editMode ||
				focusedByMonitor[monitorKey]
			) {
				return;
			}
			revealedByMonitor = { ...revealedByMonitor, [monitorKey]: false };
		};
		const delay = Math.max(0, cfg.leaveDelayMs);
		if (delay === 0) {
			hideNow();
			return;
		}
		barLeaveTimers.set(
			monitorKey,
			setTimeout(() => {
				barLeaveTimers.delete(monitorKey);
				hideNow();
			}, delay)
		);
	}

	function handleBarFocusEnter(monitorKey: string): void {
		cancelBarLeave(monitorKey);
		focusedByMonitor = { ...focusedByMonitor, [monitorKey]: true };
	}

	function handleBarFocusLeave(monitorKey: string): void {
		focusedByMonitor = { ...focusedByMonitor, [monitorKey]: false };
	}

	// Touch swipe-down gesture from the top bar (start->notifications, center->dash, end->control-center; RTL-mirrored)
	const swipeStartXByMonitor = new Map<string, number>();

	function handleBarTouchPointerDown(
		monitorKey: string,
		e: { pointerType?: string; offsetX?: number }
	): void {
		if (e.pointerType === 'touch') {
			swipeStartXByMonitor.set(monitorKey, Number(e.offsetX ?? 0));
		}
	}

	function attachBarSwipeDown(monitorKey: string) {
		const existing = swipeDownAttachCache.get(monitorKey);
		if (existing) return existing;
		const fn = swipe({
			touchOnly: true,
			minVelocity: 80,
			onSwipe: (ev) => {
				const wanted = cfg.position === 'bottom' ? 'up' : 'down';
				if (ev.direction !== wanted) return;
				const widget = surfaceWidgets.get(monitorKey);
				const width = Math.max(1, widget?.get_width?.() ?? 1280);
				const startX = swipeStartXByMonitor.get(monitorKey) ?? width * 0.5;
				const rawRatio = startX / width;
				// Gtk.TextDirection.RTL = 2
				const isRtl = widget?.get_direction?.() === 2;
				const ratio = isRtl ? 1 - rawRatio : rawRatio;
				if (ratio < 0.32) {
					barPopouts.open('notifications', undefined, { monitorKey });
				} else if (ratio > 0.68) {
					barPopouts.open('control-center', undefined, { monitorKey });
				} else {
					barPopouts.open('dash', undefined, { monitorKey });
				}
			}
		});
		swipeDownAttachCache.set(monitorKey, fn);
		return fn;
	}

	// Accessible Ctrl+Alt+Tab / `bar.focus` IPC focus jump onto the bar (NO Ctrl+Q shell-kill shortcut!)
	function focusBarSurface(monitorKey: string): boolean {
		barPopouts.showBar();
		if (cfg.visibility !== 'always') {
			revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
		}
		const surface = surfaceWidgets.get(monitorKey);
		if (!surface) {
			pendingFocusMonitorKey = monitorKey;
			if (pendingFocusTimer) clearTimeout(pendingFocusTimer);
			pendingFocusTimer = setTimeout(() => {
				pendingFocusTimer = null;
				if (pendingFocusMonitorKey === monitorKey) {
					focusBarSurface(monitorKey);
					pendingFocusMonitorKey = null;
				}
			}, 120);
			return false;
		}
		const items = collectFocusableChildren(surface);
		const first = items[0];
		if (first) {
			first.grab_focus?.();
			announce(surface, 'Shell bar focused. Use arrow keys to navigate pills.', 'medium');
			return true;
		}
		return false;
	}

	function resolveFocusMonitorKey(preferred?: string): string | null {
		if (preferred) {
			const match = monitorEntries.find(
				(m) => m.key === preferred || m.connector === preferred
			);
			if (match) return match.key;
		}
		const targetFromPopouts = barPopouts.resolveTargetMonitor(preferred);
		if (targetFromPopouts) return targetFromPopouts;
		const focusedName = compositor?.focusedOutput?.name;
		if (focusedName) {
			const match = monitorEntries.find(
				(m) => m.connector === focusedName || m.key === focusedName
			);
			if (match) return match.key;
		}
		return monitorEntries[0]?.key ?? null;
	}

	$effect(() => {
		const unregisterFocus = registerBarFocusHandler((preferred) => {
			const targetKey = resolveFocusMonitorKey(preferred);
			if (!targetKey) return false;
			return focusBarSurface(targetKey);
		});
		return () => {
			unregisterFocus();
			if (pendingFocusTimer) {
				clearTimeout(pendingFocusTimer);
				pendingFocusTimer = null;
			}
		};
	});

	// Fallback bubble-phase click for non-button pills that declare `surfaces.panel`
	function handleFallbackPanelPointerUp(
		monitorKey: string,
		id: string,
		e: { button?: number; widget?: any }
	): void {
		// GTK button 1 -> W3C button 0
		if (e.button !== 0) return;
		const handle = resolveHandle(id);
		if (!(handle?.surfaces?.detail ?? handle?.surfaces?.panel) || barState.editMode || loadedPills[id]) return;
		const anchorWidget = pillAnchors.get(monitorKey)?.get(id) ?? e.widget;
		barPopouts.toggle(id, undefined, { monitorKey, anchorWidget });
	}

	function splitForNotch(centerIds: readonly string[]): { left: string[]; right: string[] } {
		if (cfg.centerLeft.length > 0 || cfg.centerRight.length > 0) {
			const leftSet = new Set(cfg.centerLeft);
			const rightSet = new Set(cfg.centerRight);
			const left: string[] = [];
			const right: string[] = [];
			const extra: string[] = [];
			for (const id of centerIds) {
				if (leftSet.has(id)) left.push(id);
				else if (rightSet.has(id)) right.push(id);
				else extra.push(id);
			}
			for (const id of extra) {
				if (left.length <= right.length) left.push(id);
				else right.push(id);
			}
			return { left, right };
		}
		const mid = Math.ceil(centerIds.length / 2);
		return {
			left: centerIds.slice(0, mid),
			right: centerIds.slice(mid)
		};
	}

	function buildEditMenuItems(
		id: string,
		section: BarSection,
		index: number,
		sectionLength: number
	): ContextMenuItem[] {
		const meta = resolveHandle(id)?.def.meta;
		const label = meta?.label ?? id;
		const prevIcon = isVertical ? 'arrow_upward' : 'arrow_back';
		const nextIcon = isVertical ? 'arrow_downward' : 'arrow_forward';
		const prevText = isVertical ? 'Move Up' : 'Move Left';
		const nextText = isVertical ? 'Move Down' : 'Move Right';
		return [
			{ id: 'hdr', label, section: true },
			{
				id: 'prev',
				label: prevText,
				icon: prevIcon,
				disabled: index <= 0,
				action: () => barState.moveStep(id, -1)
			},
			{
				id: 'next',
				label: nextText,
				icon: nextIcon,
				disabled: index >= sectionLength - 1,
				action: () => barState.moveStep(id, 1)
			},
			{ id: 'sep1', label: '', separator: true },
			{
				id: 'sec-start',
				label: isVertical ? 'Move to Top Section' : 'Move to Start Section',
				icon: 'align_horizontal_left',
				checked: section === 'start',
				action: () => barState.moveToSection(id, 'start')
			},
			{
				id: 'sec-center',
				label: 'Move to Center Section',
				icon: 'align_horizontal_center',
				checked: section === 'center',
				action: () => barState.moveToSection(id, 'center')
			},
			{
				id: 'sec-end',
				label: isVertical ? 'Move to Bottom Section' : 'Move to End Section',
				icon: 'align_horizontal_right',
				checked: section === 'end',
				action: () => barState.moveToSection(id, 'end')
			},
			{ id: 'sep2', label: '', separator: true },
			{
				id: 'hide',
				label: 'Hide Pill',
				icon: 'visibility_off',
				danger: true,
				action: () => barState.hideWidget(id)
			}
		];
	}
</script>

{#snippet renderPillSlot(
	id: string,
	section: BarSection,
	index: number,
	sectionLength: number,
	entry: MonitorEntry
)}
	{@const handle = resolveHandle(id)}
	{@const meta = handle?.def.meta}
	{@const label = meta?.label ?? id}
	{@const icon = meta?.icon ?? 'widgets'}
	{@const hasPanel = Boolean(handle?.surfaces?.detail ?? handle?.surfaces?.panel)}
	{@const PillComp = loadedPills[id] ?? null}
	{@const isActive = barPopouts.activeByMonitor[entry.key]?.popoutId === id}
	{@const menuKey = `${entry.key}\0${id}`}

	{#if barState.editMode}
		{@const dndKey = `${entry.key}\0${section}`}
		{@const isDragging = draggingEditIdBySection[dndKey] === id}
		<box
			class="bar-edit-slot"
			class:dragging={isDragging}
			orientation={isVertical ? 'vertical' : 'horizontal'}
			spacing={3}
			halign="center"
			valign="center"
			focusable
			aria-label={`${label} (drag to reorder, Alt+Arrow keys to move, right-click for options)`}
			tooltip="Drag to reorder · Alt+Arrows to move · Right-click for options"
			onkeydown={(e) => handleEditSlotKeyDown(entry.key, id, e)}
			{@attach attachEditSlotMenu(menuKey)}
		>
			<ContextMenu
				label={`${label} layout options`}
				items={() => buildEditMenuItems(id, section, index, sectionLength)}
				onbind={(api) => editMenus.set(menuKey, api)}
			/>
			<MatIcon name="drag_indicator" size={14} class="bar-edit-grip" />

			<box can-target={false} valign="center" halign="center">
				<ShellBoundary
					name={label}
					variant="pill"
					onerror={(err) => handle?.ctx?.reportFault?.(err, 'render')}
				>
					{#if PillComp}
						<PillComp
							ctx={activeCtx}
							config={handle?.config ?? {}}
							moduleId={id}
							output={monitorEntries.length > 1 ? entry.connector : null}
							monitorConnector={entry.connector}
							monitorKey={entry.key}
							multiMonitor={monitorEntries.length > 1}
							orientation={isVertical ? 'vertical' : 'horizontal'}
							compact={isVertical || entry.orientation === 'portrait'}
							active={false}
						/>
					{:else}
						<box class="shell-pill bar-fallback-pill" spacing={5} valign="center">
							<MatIcon name={icon} size={15} />
							{#if !isVertical}
								<label>{label}</label>
							{/if}
						</box>
					{/if}
				</ShellBoundary>
			</box>

			<button
				class="shell-micro-btn bar-edit-more-btn"
				focusable
				aria-label={`${label} options`}
				tooltip={`${label} options (move section / hide)`}
				onclick={() => editMenus.get(menuKey)?.open()}
			>
				<MatIcon name="more_vert" size={14} />
			</button>
		</box>
	{:else if handle}
		<box
			class="shell-pill-slot bar-pill-slot"
			class:active={isActive}
			valign="center"
			halign="center"
			onpointerup={(e) => handleFallbackPanelPointerUp(entry.key, id, e)}
			{@attach registerAnchor(entry.key, id)}
		>
			<ShellBoundary
				name={label}
				variant="pill"
				onerror={(err) => handle?.ctx?.reportFault?.(err, 'render')}
			>
				{#if PillComp}
					<PillComp
						ctx={activeCtx}
						config={handle.config ?? {}}
						moduleId={id}
						host={{
							hostId: 'bar',
							orientation: isVertical ? 'vertical' : 'horizontal',
							density: isVertical || entry.orientation === 'portrait' ? 'compact' : 'normal',
							editing: barState.editMode,
							openDetail: (target?: string) => {
								const t = target || id;
								const anchor = getAnchorFor(entry.key, t) ?? getAnchorFor(entry.key, id);
								barPopouts.open(t, undefined, { monitorKey: entry.key, anchorWidget: anchor });
							},
							close: () => barPopouts.close()
						}}
						output={monitorEntries.length > 1 ? entry.connector : null}
						monitorConnector={entry.connector}
						monitorKey={entry.key}
						multiMonitor={monitorEntries.length > 1}
						orientation={isVertical ? 'vertical' : 'horizontal'}
						compact={isVertical || entry.orientation === 'portrait'}
						active={isActive}
						onOpenPanel={(subpage?: string) => {
							if (!hasPanel) return false;
							if (subpage !== undefined) {
								return barPopouts.open(id, subpage, {
									monitorKey: entry.key,
									anchorWidget: getAnchorFor(entry.key, id)
								});
							}
							barPopouts.toggle(id, undefined, {
								monitorKey: entry.key,
								anchorWidget: getAnchorFor(entry.key, id)
							});
							return true;
						}}
						onTogglePanel={(subpage?: string) => {
							if (!hasPanel) return false;
							return barPopouts.toggle(id, subpage, {
								monitorKey: entry.key,
								anchorWidget: getAnchorFor(entry.key, id)
							});
						}}
						onClosePanel={() => barPopouts.close(id, entry.key)}
						onclick={() => {
							if (hasPanel) {
								barPopouts.toggle(id, undefined, {
									monitorKey: entry.key,
									anchorWidget: getAnchorFor(entry.key, id)
								});
							}
						}}
					/>
				{:else}
					<button
						class="shell-pill bar-fallback-pill"
						class:active={isActive}
						focusable
						aria-label={label}
						aria-expanded={hasPanel ? isActive : undefined}
						tooltip={isActive ? undefined : label}
						onclick={() => {
							if (hasPanel) {
								barPopouts.toggle(id, undefined, {
									monitorKey: entry.key,
									anchorWidget: getAnchorFor(entry.key, id)
								});
							}
						}}
					>
						<box spacing={5} valign="center" halign="center">
							<MatIcon name={icon} size={16} class={isActive ? 'shell-primary-icon' : ''} />
							{#if !isVertical}
								<label>{label}</label>
							{/if}
						</box>
					</button>
				{/if}
			</ShellBoundary>
		</box>
	{/if}
{/snippet}

{#snippet renderSortableSection(ids: string[], section: BarSection, entry: MonitorEntry)}
	{#if barState.editMode && ids.length > 1}
		{@const dnd = getEditDnd(entry.key, section)}
		{@const dndKey = `${entry.key}\0${section}`}
		{@const dragId = draggingEditIdBySection[dndKey] ?? null}
		{@const dragLabel = dragId ? (resolveHandle(dragId)?.def.meta?.label ?? dragId) : ''}
		{@const dragIcon = dragId ? (resolveHandle(dragId)?.def.meta?.icon ?? 'widgets') : 'widgets'}
		<overlay class="bar-edit-dnd-wrap" halign="center" valign="center">
			<box
				{@attach dnd.list}
				{@attach dnd.keyboard}
				class="bar-edit-dnd-list"
				class:is-dragging={dragId !== null}
				halign="center"
				valign="center"
			>
				{#each ids as id, idx (id)}
					<box {@attach dnd.item(id)} halign="fill" valign="fill">
						{@render renderPillSlot(id, section, idx, ids.length, entry)}
					</box>
				{/each}
			</box>
			<box type="overlay" {@attach dnd.overlay} can-target={false}>
				<box {@attach dnd.dropShadow} class="bar-edit-drop-shadow" can-target={false} />
				<box
					{@attach dnd.floatingCard}
					class="bar-edit-floating-card"
					spacing={5}
					valign="center"
					halign="center"
					can-target={false}
				>
					{#if dragId}
						<MatIcon name="drag_indicator" size={14} class="bar-edit-grip" />
						<MatIcon name={dragIcon} size={15} />
						{#if !isVertical}
							<label>{dragLabel}</label>
						{/if}
					{/if}
				</box>
			</box>
		</overlay>
	{:else}
		{#each ids as id, idx (id)}
			{@render renderPillSlot(id, section, idx, ids.length, entry)}
		{/each}
	{/if}
{/snippet}

{#each monitorEntries as entry (entry.key)}
	{@const hasMaxOrTiled = isOutputMaximizedOrTiled(entry.connector)}
	{@const hasMaximized = isOutputMaximized(entry.connector)}
	{@const defloated = !cfg.floating || (cfg.defloatOnMaximize && hasMaximized)}
	{@const adaptiveOpaque = cfg.adaptiveOpacity && hasMaxOrTiled}
	{@const inactiveOutput =
		monitorEntries.length > 1 && cfg.dimInactiveOutputs && !isOutputFocused(entry.connector)}
	{@const revealed = isBarRevealed(entry.key, entry.connector)}
	{@const barNeedsOverlay =
		isOutputFullscreen(entry.connector) &&
		(barPopouts.hasAnyOpen(entry.key) ||
			Boolean(overflowOpenByMonitor[entry.key]) ||
			Boolean(focusedByMonitor[entry.key]) ||
			barState.editMode)}
	{@const isBarMounted = Boolean(
		mountedByMonitor[entry.key] ?? (barPopouts.barVisible && (cfg.visibility === 'always' || revealed))
	)}
	{@const isBarRevealerOpen = Boolean(
		revealerOpenByMonitor[entry.key] ?? (barPopouts.barVisible && (cfg.visibility === 'always' || revealed))
	)}
	{@const margins = computeMargins(cfg.position, cfg.floating, defloated, cfg.margin)}
	{@const anchorStr = computeAnchorString(cfg.position)}
	{@const partition = computeOverflowPartition(
		barState.layout,
		entry.width,
		entry.orientation,
		cfg.narrowThresholdPx,
		isVertical,
		pillWidthsByMonitor[entry.key],
		cfg.spacing,
		cfg.notchWidth
	)}
	{@const hasNotch = !isVertical && cfg.notchWidth > 0}
	{@const notchSplit = hasNotch ? splitForNotch(partition.visibleCenter) : null}

	<!-- Edge Dwell Trigger Hotspot (active ONLY when bar is hidden in auto-hide / dodge-windows mode) -->
	{#if barPopouts.barVisible && cfg.visibility !== 'always' && !revealed}
		<window
			class="bar-edge-hotspot no-blur"
			class:tablet-mode={isTabletMode}
			namespace="shell-bar-hotspot"
			layer="top"
			anchor={anchorStr}
			exclusivity="normal"
			keymode="none"
			decorated={false}
			monitor={entry.monitor}
		>
			<box
				class="bar-edge-hotspot-zone"
				hexpand={!isVertical}
				vexpand={isVertical}
				height-request={isVertical ? undefined : isTabletMode ? 12 : 4}
				width-request={isVertical ? (isTabletMode ? 12 : 4) : undefined}
				onpointerenter={() => handleHotspotPointerEnter(entry.key)}
				onpointerleave={() => cancelHotspotDwell(entry.key)}
				{@attach attachEdgeHotspotSwipe(entry.key)}
			/>
		</window>
	{/if}

	{#if isBarMounted}
		<window
			class="shell-bar-window bar-pos-{cfg.position}"
			class:tablet-mode={isTabletMode}
			class:light-wallpaper={barState.isLightWallpaperFor(entry.edidKey, entry.connector)}
			class:vertical={isVertical}
			class:defloated
			class:blur-r-bar={!defloated}
			class:blur-r-0={defloated}
			class:inactive-output={inactiveOutput}
			namespace="shell-bar"
			layer={barNeedsOverlay ? 'overlay' : 'top'}
			anchor={anchorStr}
			exclusive-edge={cfg.position}
			exclusivity={cfg.visibility === 'always' ? 'exclusive' : 'normal'}
			keymode="on-demand"
			layer-margin-top={margins.top}
			layer-margin-bottom={margins.bottom}
			layer-margin-left={margins.left}
			layer-margin-right={margins.right}
			monitor={entry.monitor}
			decorated={false}
			{@attach attachBarShortcut(entry.key)}
		>
			<revealer
				class="bar-revealer"
				transition-type={barRevealTransition}
				transition-duration={scaleDuration(190)}
				reveal-child={isBarRevealerOpen}
			>
			<centerbox
				{@attach registerSurface(entry.key)}
				onpointerenter={() => handleBarPointerEnter(entry.key)}
				onpointerleave={() => handleBarPointerLeave(entry.key)}
				onfocus={() => handleBarFocusEnter(entry.key)}
				onblur={() => handleBarFocusLeave(entry.key)}
				onpointermovecapture={(e) => handleSurfacePointerMoveCapture(entry.key, e.offsetX, e.offsetY)}
				onpointerleavecapture={() => cancelHoverScrub(entry.key)}
				onpointerdown={(e) => handleBarTouchPointerDown(entry.key, e)}
				{@attach attachBarSwipeDown(entry.key)}
				{@attach attachBarRoving(entry.key, isVertical)}
				class="shell-surface-chrome shell-bar-surface blur-target bar-pos-{cfg.position}"
				class:vertical={isVertical}
				class:floating-inset={cfg.floating && cfg.defloatOnMaximize && !defloated}
				class:defloated
				class:blur-r-bar={!defloated}
				class:blur-r-0={defloated}
				class:adaptive-opaque={adaptiveOpaque}
				class:inactive-output={inactiveOutput}
				orientation={isVertical ? 'vertical' : 'horizontal'}
				hexpand={!isVertical}
				vexpand={isVertical}
				height-request={isVertical ? undefined : cfg.height}
				width-request={isVertical ? cfg.height : undefined}
				accessible-role="toolbar"
				aria-label="Desktop shell bar"
			>
				<!-- START SECTION -->
				<box
					type="start"
					class="bar-zone bar-zone-start"
					orientation={isVertical ? 'vertical' : 'horizontal'}
					spacing={cfg.spacing}
					valign={isVertical ? 'start' : 'center'}
					halign={isVertical ? 'center' : 'start'}
				>
					{@render renderSortableSection(partition.visibleStart, 'start', entry)}
				</box>

				<!-- CENTER SECTION (with optional Notch Safe-Area Cutout + Edit Controls) -->
				<box
					type="center"
					class="bar-zone bar-zone-center"
					orientation={isVertical ? 'vertical' : 'horizontal'}
					spacing={cfg.spacing}
					valign="center"
					halign="center"
				>
					{#if hasNotch && notchSplit}
						<box class="bar-notch-flank start" spacing={cfg.spacing} valign="center">
							{#each notchSplit.left as id, idx (id)}
								{@render renderPillSlot(id, 'center', idx, partition.visibleCenter.length, entry)}
							{/each}
						</box>
						<box
							class="bar-notch-cutout"
							width-request={cfg.notchWidth}
							height-request={1}
							can-target={false}
						/>
						<box class="bar-notch-flank end" spacing={cfg.spacing} valign="center">
							{#each notchSplit.right as id, idx (id)}
								{@render renderPillSlot(
									id,
									'center',
									notchSplit.left.length + idx,
									partition.visibleCenter.length,
									entry
								)}
							{/each}
						</box>
					{:else}
						{@render renderSortableSection(partition.visibleCenter, 'center', entry)}
					{/if}

					{#if barState.editMode}
						<box
							class="bar-edit-controls"
							orientation={isVertical ? 'vertical' : 'horizontal'}
							spacing={4}
							valign="center"
							halign="center"
						>
							{#if barState.layout.hidden.length > 0}
								<button
									class="shell-chip sm"
									focusable
									aria-label={`Restore hidden pills (${barState.layout.hidden.length})`}
									tooltip="Restore hidden bar pills"
									onclick={() => hiddenMenus.get(entry.key)?.open()}
								>
									<box spacing={3} valign="center">
										<MatIcon name="add" size={13} />
										<label>{barState.layout.hidden.length}</label>
									</box>
									<ContextMenu
										label="Restore hidden pills"
										items={barState.layout.hidden.map((hid) => {
											const hMeta = resolveHandle(hid)?.def.meta;
											const defSec = hMeta?.defaultSection;
											const targetSec: BarSection =
												defSec === 'start' || defSec === 'center' || defSec === 'end'
													? defSec
													: 'end';
											return {
												id: `show-${hid}`,
												label: `Show ${hMeta?.label ?? hid}`,
												icon: hMeta?.icon ?? 'widgets',
												action: () => barState.showWidget(hid, targetSec)
											};
										})}
										onbind={(api) => hiddenMenus.set(entry.key, api)}
									/>
								</button>
							{/if}

							<button
								class="shell-icon-btn sm"
								focusable
								disabled={!barState.canUndo}
								aria-label="Undo bar layout change"
								tooltip="Undo bar change"
								onclick={() => barState.undo()}
							>
								<MatIcon name="undo" size={14} />
							</button>

							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Reset bar layout to defaults"
								tooltip="Reset bar layout"
								onclick={() => barState.reset()}
							>
								<MatIcon name="restart_alt" size={14} />
							</button>

							<button
								class="shell-chip sm on"
								focusable
								aria-label="Done customizing bar"
								tooltip="Finish bar customization"
								onclick={() => barState.toggleEditMode(false)}
							>
								Done
							</button>
						</box>
					{/if}
				</box>

				<!-- END SECTION (plus Narrow-Screen / Portrait Overflow Chevron) -->
				<box
					type="end"
					class="bar-zone bar-zone-end"
					orientation={isVertical ? 'vertical' : 'horizontal'}
					spacing={cfg.spacing}
					valign={isVertical ? 'end' : 'center'}
					halign={isVertical ? 'center' : 'end'}
				>
					{#if partition.overflowIds.length > 0}
						<menubutton
							class="shell-pill icon-only bar-overflow-btn"
							focusable
							aria-label={`Overflow bar widgets (${partition.overflowIds.length})`}
							tooltip={`${partition.overflowIds.length} collapsed widgets`}
						>
							<box spacing={3} valign="center" halign="center">
								<MatIcon name="expand_more" size={16} />
								<label class="shell-badge shell-num">{partition.overflowIds.length}</label>
							</box>

							<popover
								{@attach attachOverflowPopoverAnim}
								{@attach attachOverflowPopover(entry.key)}
								{@attach attachOverflowPopoverFocusTrap(entry.key)}
								class="shell-popover bar-overflow-popover blur-r-popover"
								position={overflowPopoverPos}
								has-arrow={false}
								onmap={() => {
									overflowOpenByMonitor = { ...overflowOpenByMonitor, [entry.key]: true };
								}}
								onclosed={() => {
									overflowOpenByMonitor = { ...overflowOpenByMonitor, [entry.key]: false };
								}}
							>
								<box orientation="vertical" spacing={6} width-request={240}>
									<label xalign={0} class="shell-section-label">MORE WIDGETS</label>
									{#if overflowOpenByMonitor[entry.key]}
										{#each partition.overflowIds as oid (oid)}
											{@const oHandle = resolveHandle(oid)}
											{@const oMeta = oHandle?.def.meta}
											{@const oLabel = oMeta?.label ?? oid}
											{@const oIcon = oMeta?.icon ?? 'widgets'}
											{@const oHasPanel = Boolean(oHandle?.surfaces?.detail ?? oHandle?.surfaces?.panel)}
											<button
												class="shell-list-btn"
												focusable
												aria-label={oLabel}
												onclick={() => {
													try {
														overflowPopovers.get(entry.key)?.popdown?.();
													} catch {
														// ignore
													}
													overflowOpenByMonitor = {
														...overflowOpenByMonitor,
														[entry.key]: false
													};
													if (oHasPanel) {
														barPopouts.open(oid, undefined, { monitorKey: entry.key });
													}
												}}
											>
												<box hexpand spacing={8} valign="center">
													<MatIcon name={oIcon} size={16} class="shell-primary-icon" />
													<label hexpand xalign={0}>{oLabel}</label>
													{#if oHasPanel}
														<MatIcon name="chevron_right" size={15} class="shell-muted" />
													{/if}
												</box>
											</button>
										{/each}
									{/if}
								</box>
							</popover>
						</menubutton>
					{/if}

					{@render renderSortableSection(partition.visibleEnd, 'end', entry)}
				</box>
			</centerbox>
			</revealer>
		</window>

		<!-- Single Shared Native Popover Host for this Monitor -->
		<SharedPopoverHost
			ctx={activeCtx}
			monitor={entry.monitor}
			monitorKey={entry.key}
			monitorConnector={entry.connector}
			monitorWidth={entry.width}
			monitorHeight={entry.height}
			barPosition={cfg.position}
			barModuleIds={activeBarModuleIds}
			idleUnmountMs={cfg.idleUnmountMs}
			getHostWidget={() => surfaceWidgets.get(entry.key)}
			getAnchorWidget={(id) => getAnchorFor(entry.key, id)}
			getSectionForModule={(id) => barState.findSection(id)}
		/>
	{/if}
{/each}

{#if barState.editMode && barState.lastEditToast}
	<window
		class="bar-toast-window"
		class:tablet-mode={isTabletMode}
		namespace="shell-bar-toast"
		layer="top"
		anchor="bottom"
		exclusivity="normal"
		keymode="none"
		layer-margin-bottom={toastBottomMargin}
		decorated={false}
	>
		<UndoToast
			id={barState.lastEditToast.id}
			title={barState.lastEditToast.title}
			level="info"
			onUndo={barState.canUndo ? () => barState.undo() : undefined}
			onDismiss={() => barState.dismissToast()}
		/>
	</window>
{/if}
