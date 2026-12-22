<script lang="ts">
	/**
	 * Multi-Edge Adaptive Shell Bar Surface (`src/modules/bar/BarSurface.svelte`).
	 *
	 * - Dynamic submodule projection via `ctx.getChildModule(id)` inside `<ShellBoundary>`.
	 * - Single shared lazy `SharedPopoverHost` per monitor.
	 * - Multi-edge placement (`top` | `bottom` | `left` | `right`), floating + de-float on maximize.
	 * - Auto-hide & dodge-windows powered by shared `createEdgeRevealController` (`#ui`).
	 * - Active-monitor dimming, notch cutout, narrow-screen overflow popover, and Bar Edit Mode with Undo.
	 */
	import { untrack } from 'svelte';
	import {
		announce,
		focusTrap,
		rovingTabIndex,
		shortcut
	} from '#ui/a11y';
	import {
		createSortableList,
		swipe,
		type SortableListController
	} from '#ui/gestures';
	import { animatePopover, scaleDuration } from '#ui/motion';
	import { MonitorQuery, setup, SignalScope } from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext } from '#host';
	import {
		clearTimerMap,
		computeEdgeAnchorString,
		ContextMenu,
		contextMenuTrigger,
		createEdgeRevealController,
		createMonitorFocusController,
		getA11yStore,
		getEdgeRevealTransition,
		isOutputFocused,
		isOutputFullscreen,
		isOutputMaximized,
		isOutputMaximizedOrTiled,
		MatIcon,
		memoAttach,
		pruneKeyedMaps,
		pruneMonitorRecord,
		resolveActiveModuleHandle,
		resolveTargetMonitorKey,
		ShellBoundary,
		splitCompositeKey,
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

	let { ctx = null }: { ctx?: ModuleContext<Record<string, unknown>> | null } = $props();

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
	const barRevealTransition = $derived(getEdgeRevealTransition(cfg.position));

	const DEFAULT_MONITOR_ENTRIES: MonitorEntry[] = [
		{ monitor: null, key: 'default', connector: null, edidKey: null, width: 1920, height: 1080, orientation: 'landscape' }
	];
	const ZERO_MARGINS = Object.freeze({ top: 0, bottom: 0, left: 0, right: 0 });

	const monitorQuery = new MonitorQuery();
	const monitorEntries = $derived.by<MonitorEntry[]>(() => {
		const snaps = monitorQuery.current;
		if (snaps.length === 0) return DEFAULT_MONITOR_ENTRIES;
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
	const scrubPending = new Map<string, { id: string; anchor: any }>();
	const scrubTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const swipeStartXByMonitor = new Map<string, number>();

	const anchorAttachCache = new Map<string, ReturnType<typeof setup>>();
	const surfaceAttachCache = new Map<string, ReturnType<typeof setup>>();
	const swipeDownAttachCache = new Map<string, ReturnType<typeof setup>>();
	const barShortcutCache = new Map<string, ReturnType<typeof shortcut>>();
	const barRovingCache = new Map<string, ReturnType<typeof rovingTabIndex>>();
	const editMenuAttachCache = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	const overflowPopoverAttachCache = new Map<string, ReturnType<typeof setup>>();
	const overflowPopoverFocusTrapCache = new Map<string, ReturnType<typeof focusTrap>>();
	const attachOverflowPopoverAnim = animatePopover();

	let overflowOpenByMonitor = $state<Record<string, boolean>>({});
	let pillWidthsByMonitor = $state<Record<string, Record<string, number>>>({});
	let draggingEditIdBySection = $state<Record<string, string | null>>({});
	let selectedEditIdBySection = $state<Record<string, string | null>>({});

	const edgeReveal = createEdgeRevealController({
		getPosition: () => cfg.position,
		getVisibility: () => cfg.visibility,
		getDwellMs: () => cfg.dwellMs,
		getLeaveDelayMs: () => cfg.leaveDelayMs,
		getCompositor: () => compositor,
		isGloballyVisible: () => barPopouts.barVisible,
		isHoldOpen: (monKey) =>
			barState.editMode || barPopouts.hasAnyOpen(monKey) || Boolean(overflowOpenByMonitor[monKey]),
		unmountDelayMs: 230,
		openMode: 'microtask'
	});

	const focusCtrl = createMonitorFocusController({
		getSurface: (monKey) => surfaceWidgets.get(monKey),
		announcement: 'Shell bar focused. Use arrow keys to navigate pills.',
		onBeforeFocus: (monKey) => {
			barPopouts.showBar();
			if (cfg.visibility !== 'always') edgeReveal.setRevealed(monKey, true);
		}
	});

	function cancelHoverScrub(monitorKey: string): void {
		scrubPending.delete(monitorKey);
		const t = scrubTimers.get(monitorKey);
		if (t) {
			clearTimeout(t);
			scrubTimers.delete(monitorKey);
		}
	}

	function pruneDetachedMonitors(activeKeys: Set<string>): void {
		clearTimerMap(scrubTimers, (k) => !activeKeys.has(k));
		for (const [k, entry] of editDndControllers.entries()) {
			if (!activeKeys.has(splitCompositeKey(k)[0])) {
				entry.ctrl.cancel();
				editDndControllers.delete(k);
			}
		}
		pruneKeyedMaps(
			[
				scrubPending,
				swipeStartXByMonitor,
				surfaceWidgets,
				pillAnchors,
				overflowPopovers,
				hiddenMenus,
				surfaceAttachCache,
				swipeDownAttachCache,
				barShortcutCache,
				overflowPopoverAttachCache,
				overflowPopoverFocusTrapCache
			],
			activeKeys
		);
		pruneKeyedMaps([anchorAttachCache, barRovingCache, editMenus, editMenuAttachCache], activeKeys, true);
		overflowOpenByMonitor = pruneMonitorRecord(overflowOpenByMonitor, activeKeys);
		pillWidthsByMonitor = pruneMonitorRecord(pillWidthsByMonitor, activeKeys);
	}

	// Drive paired <revealer> enter + exit lifecycle for auto-hide & dodge-windows modes
	$effect(() => {
		const activeKeys = edgeReveal.syncMonitors(monitorEntries);
		untrack(() => pruneDetachedMonitors(activeKeys));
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

	$effect(() => () => {
		edgeReveal.dispose();
		focusCtrl.dispose();
		clearTimerMap(scrubTimers);
		for (const { ctrl } of editDndControllers.values()) ctrl.cancel();
		editDndControllers.clear();
		for (const m of [
			swipeStartXByMonitor, editMenus, hiddenMenus, overflowPopovers, surfaceWidgets, pillAnchors,
			anchorAttachCache, surfaceAttachCache, swipeDownAttachCache, barShortcutCache, barRovingCache,
			editMenuAttachCache, overflowPopoverAttachCache, overflowPopoverFocusTrapCache, scrubPending,
			pillLoading, pillFailed
		]) {
			m.clear();
		}
	});

	// Force GTK4 LayerShell windows to shrink/grow immediately when bar height or margin changes
	$effect(() => {
		void cfg.height;
		void cfg.margin;
		void cfg.position;
		queueMicrotask(() => {
			for (const surface of surfaceWidgets.values()) {
				try {
					const win = surface?.get_root?.();
					if (win && !win.in_destruction?.()) {
						win.set_default_size?.(1, 1);
						win.queue_resize?.();
					}
					surface?.queue_resize?.();
				} catch { /* ignore */ }
			}
		});
	});

	const resolveHandle = (id: string): ActiveModuleHandle | undefined =>
		resolveActiveModuleHandle(activeCtx, id);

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
			getItemSize: (id) =>
				isVertical ? 34 : Math.max(46, Math.round((pillWidthsByMonitor[monitorKey]?.[id] ?? 68) + 28)),
			gap: Math.max(2, cfg.spacing),
			dragThreshold: 6,
			liftScale: 1.05,
			enabled: () => barState.editMode && barState.layout[section].length > 1,
			getItems: () => barState.layout[section],
			isIgnoredTarget: (listWidget, sx, sy) => {
				try {
					let cur = listWidget.pick?.(sx, sy, 0);
					while (cur && cur !== listWidget) {
						if (cur.has_css_class?.('bar-edit-more-btn')) return true;
						cur = cur.get_parent?.();
					}
				} catch { /* ignore */ }
				return false;
			},
			getSelectedId: () => selectedEditIdBySection[dndKey] ?? null,
			onSelect: (id) => { selectedEditIdBySection = { ...selectedEditIdBySection, [dndKey]: id }; },
			onDragStart: (id) => { draggingEditIdBySection = { ...draggingEditIdBySection, [dndKey]: id }; },
			onMoveCommit: (id, targetIdx) => {
				barState.reorderInSection(section, id, targetIdx);
				const label = resolveHandle(id)?.def.meta?.label ?? id;
				announce(surfaceWidgets.get(monitorKey), `Moved ${label} to position ${targetIdx + 1}`, 'medium');
			},
			onDragEnd: () => { draggingEditIdBySection = { ...draggingEditIdBySection, [dndKey]: null }; },
			onUndo: () => barState.undo(),
			onEscape: () => barState.toggleEditMode(false)
		});
		editDndControllers.set(dndKey, { sig, ctrl });
		return ctrl;
	}

	function handleEditSlotKeyDown(
		monitorKey: string,
		id: string,
		e: { key?: string; altKey?: boolean; shiftKey?: boolean; widget?: any; preventDefault?: () => void }
	): boolean {
		if (!barState.editMode) return false;
		if (e.key === 'Escape') {
			barState.toggleEditMode(false);
			e.preventDefault?.();
			return true;
		}
		if (!e.altKey && !e.shiftKey) return false;
		const isRtl = e.widget?.get_direction?.() === 2;
		const delta: -1 | 1 | 0 = isVertical
			? (e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0)
			: (e.key === 'ArrowLeft' ? (isRtl ? 1 : -1) : e.key === 'ArrowRight' ? (isRtl ? -1 : 1) : 0);
		if (delta === 0) return false;
		if (barState.moveStep(id, delta)) {
			const label = resolveHandle(id)?.def.meta?.label ?? id;
			announce(surfaceWidgets.get(monitorKey), `Moved ${label} ${delta < 0 ? 'earlier' : 'later'}`, 'medium');
		}
		e.preventDefault?.();
		return true;
	}

	// Lazy pill component cache keyed by submodule ID
	let loadedPills = $state<Record<string, any>>({});
	const pillLoading = new Set<string>();
	const pillFailed = new Set<string>();

	function ensurePillLoaded(id: string): void {
		if (loadedPills[id] || pillLoading.has(id) || pillFailed.has(id)) return;
		const loader = resolveHandle(id)?.surfaces?.inline ?? resolveHandle(id)?.surfaces?.pill;
		if (!loader) return;
		pillLoading.add(id);
		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				pillLoading.delete(id);
				const comp = mod?.default ?? mod;
				if (comp) loadedPills = { ...loadedPills, [id]: comp };
			})
			.catch((err) => {
				pillLoading.delete(id);
				pillFailed.add(id);
				console.error(`[shell:bar] Failed loading pill surface for "${id}":`, err);
			});
	}

	$effect(() => {
		const c = activeCtx;
		const ids = activeBarModuleIds;
		const activeSet = new Set(ids);
		for (const id of ids) ensurePillLoaded(id);
		untrack(() => {
			for (const k of pillLoading) if (!activeSet.has(k)) pillLoading.delete(k);
			for (const k of pillFailed) if (!activeSet.has(k)) pillFailed.delete(k);
			for (const m of [anchorAttachCache, editMenuAttachCache, editMenus] as const) {
				for (const k of m.keys()) if (!activeSet.has(splitCompositeKey(k)[1])) m.delete(k);
			}
			const installedSet = c ? new Set(c.getActiveModules().map((m) => m.id)) : activeSet;
			loadedPills = pruneMonitorRecord(loadedPills, installedSet);
		});
	});

	$effect(() => {
		const c = activeCtx;
		if (!c) return;
		return c.on('host:module-reloaded', (ev: any) => {
			const id = typeof ev?.id === 'string' ? ev.id : typeof ev?.moduleId === 'string' ? ev.moduleId : '';
			if (!id) return;
			pillLoading.delete(id);
			pillFailed.delete(id);
			if (loadedPills[id]) {
				const next = { ...loadedPills };
				delete next[id];
				loadedPills = next;
			}
			if (activeBarModuleIds.includes(id)) ensurePillLoaded(id);
		});
	});

	const getAnchorFor = (monitorKey: string, id: string): any => pillAnchors.get(monitorKey)?.get(id) ?? null;

	function measurePillWidth(monitorKey: string, id: string, widget: any): void {
		if (!widget) return;
		let w = 0;
		try {
			const allocW = Number(widget.get_allocated_width?.() ?? widget.get_width?.() ?? 0);
			if (Number.isFinite(allocW) && allocW > 4) w = allocW;
		} catch { /* ignore */ }
		if (w <= 4 && typeof widget.get_preferred_size === 'function') {
			try {
				const pref = widget.get_preferred_size();
				const natW = Number(pref?.[1]?.width ?? pref?.[0]?.width ?? 0);
				if (Number.isFinite(natW) && natW > 4) w = natW;
			} catch { /* ignore */ }
		}
		if (w <= 4) return;
		const rounded = Math.round(w);
		const curMap = pillWidthsByMonitor[monitorKey];
		if (Math.abs((curMap?.[id] ?? 0) - rounded) > 2) {
			pillWidthsByMonitor = { ...pillWidthsByMonitor, [monitorKey]: { ...(curMap ?? {}), [id]: rounded } };
		}
	}

	const registerAnchor = (monitorKey: string, id: string) =>
		memoAttach(anchorAttachCache, `${monitorKey}\0${id}`, () =>
			setup((widget: any) => {
				let byId = pillAnchors.get(monitorKey);
				if (!byId) pillAnchors.set(monitorKey, (byId = new Map()));
				byId.set(id, widget);
				const scope = new SignalScope();
				const scheduleMeasure = () => scope.idle(() => measurePillWidth(monitorKey, id, widget));
				if (typeof widget.connect === 'function') scope.connect(widget, 'map', scheduleMeasure);
				if (widget.get_mapped?.()) scheduleMeasure();
				return () => {
					scope.dispose();
					const cur = pillAnchors.get(monitorKey);
					if (cur && cur.get(id) === widget) {
						cur.delete(id);
						if (cur.size === 0) pillAnchors.delete(monitorKey);
					}
				};
			})
		);

	const overflowPopoverPos = $derived(
		cfg.position === 'bottom' ? 'top' : cfg.position === 'left' ? 'right' : cfg.position === 'right' ? 'left' : 'bottom'
	);

	const attachOverflowPopoverFocusTrap = (monitorKey: string) =>
		memoAttach(overflowPopoverFocusTrapCache, monitorKey, () =>
			focusTrap({
				autoFocus: true,
				restoreFocus: true,
				active: () => Boolean(overflowOpenByMonitor[monitorKey]),
				onEscape: () => { try { overflowPopovers.get(monitorKey)?.popdown?.(); } catch { /* ignore */ } }
			})
		);

	const attachOverflowPopover = (monitorKey: string) =>
		memoAttach(overflowPopoverAttachCache, monitorKey, () =>
			setup((pop: any) => {
				overflowPopovers.set(monitorKey, pop);
				return () => { if (overflowPopovers.get(monitorKey) === pop) overflowPopovers.delete(monitorKey); };
			})
		);

	const attachBarShortcut = (monitorKey: string) =>
		memoAttach(barShortcutCache, monitorKey, () => shortcut('<Control><Alt>Tab', () => focusCtrl.focus(monitorKey)));

	const attachBarRoving = (monitorKey: string, vertical: boolean) =>
		memoAttach(barRovingCache, `${monitorKey}\0${vertical ? 'v' : 'h'}`, () =>
			rovingTabIndex({ orientation: vertical ? 'vertical' : 'horizontal', wrap: true })
		);

	const attachEditSlotMenu = (menuKey: string) =>
		memoAttach(editMenuAttachCache, menuKey, () => contextMenuTrigger(() => editMenus.get(menuKey)));

	const registerSurface = (monitorKey: string) =>
		memoAttach(surfaceAttachCache, monitorKey, () =>
			setup((widget: any) => {
				surfaceWidgets.set(monitorKey, widget);
				focusCtrl.flushPending(monitorKey);
				return () => { if (surfaceWidgets.get(monitorKey) === widget) surfaceWidgets.delete(monitorKey); };
			})
		);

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
				const rect = Array.isArray(res) && res[0] ? res[1] : null;
				if (!rect) continue;
				const rx = Number(rect.origin?.x ?? 0);
				const ry = Number(rect.origin?.y ?? 0);
				if (x >= rx && x <= rx + Number(rect.size?.width ?? 0) && y >= ry && y <= ry + Number(rect.size?.height ?? 0)) {
					hitId = id;
					hitAnchor = anchor;
					break;
				}
			} catch { /* ignore detached */ }
		}

		if (
			!hitId ||
			!hitAnchor ||
			hitId === (barPopouts.activeByMonitor[monitorKey]?.popoutId ?? null) ||
			!(resolveHandle(hitId)?.surfaces?.detail ?? resolveHandle(hitId)?.surfaces?.panel)
		) {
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
				barPopouts.open(pending.id, undefined, { monitorKey, anchorWidget: pending.anchor, fromHoverScrub: true });
			}, 45)
		);
	}

	function computeMargins(pos: BarPosition, floating: boolean, defloated: boolean, margin: number) {
		if (!floating || defloated || cfg.defloatOnMaximize) return ZERO_MARGINS;
		if (pos === 'top') return { top: margin, bottom: 0, left: margin, right: margin };
		if (pos === 'bottom') return { top: 0, bottom: margin, left: margin, right: margin };
		if (pos === 'left') return { top: margin, bottom: margin, left: margin, right: 0 };
		return { top: margin, bottom: margin, left: 0, right: margin };
	}

	const toastBottomMargin = $derived(
		cfg.position === 'bottom' && cfg.visibility !== 'always'
			? 20 + cfg.height + (cfg.floating ? cfg.margin : 0)
			: 20
	);

	function handleBarTouchPointerDown(monitorKey: string, e: { pointerType?: string; offsetX?: number }): void {
		if (e.pointerType === 'touch') swipeStartXByMonitor.set(monitorKey, Number(e.offsetX ?? 0));
	}

	const attachBarSwipeDown = (monitorKey: string) =>
		memoAttach(swipeDownAttachCache, monitorKey, () =>
			swipe({
				touchOnly: true,
				minVelocity: 80,
				onSwipe: (ev) => {
					if (ev.direction !== (cfg.position === 'bottom' ? 'up' : 'down')) return;
					const widget = surfaceWidgets.get(monitorKey);
					const width = Math.max(1, widget?.get_width?.() ?? 1280);
					const rawRatio = (swipeStartXByMonitor.get(monitorKey) ?? width * 0.5) / width;
					const ratio = widget?.get_direction?.() === 2 ? 1 - rawRatio : rawRatio;
					const target = ratio < 0.32 ? 'notifications' : ratio > 0.68 ? 'control-center' : 'dash';
					barPopouts.open(target, undefined, { monitorKey });
				}
			})
		);

	$effect(() =>
		registerBarFocusHandler((preferred) => {
			const targetKey =
				(preferred && monitorEntries.find((m) => m.key === preferred || m.connector === preferred)?.key) ||
				barPopouts.resolveTargetMonitor(preferred) ||
				resolveTargetMonitorKey(monitorEntries, preferred, compositor);
			return targetKey ? focusCtrl.focus(targetKey) : false;
		})
	);

	function handleFallbackPanelPointerUp(monitorKey: string, id: string, e: { button?: number; widget?: any }): void {
		if (e.button !== 0 || barState.editMode || loadedPills[id]) return;
		const handle = resolveHandle(id);
		if (!(handle?.surfaces?.detail ?? handle?.surfaces?.panel)) return;
		barPopouts.toggle(id, undefined, { monitorKey, anchorWidget: getAnchorFor(monitorKey, id) ?? e.widget });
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
			for (const id of extra) (left.length <= right.length ? left : right).push(id);
			return { left, right };
		}
		const mid = Math.ceil(centerIds.length / 2);
		return { left: centerIds.slice(0, mid), right: centerIds.slice(mid) };
	}

	function buildEditMenuItems(id: string, section: BarSection, index: number, sectionLength: number): ContextMenuItem[] {
		const label = resolveHandle(id)?.def.meta?.label ?? id;
		return [
			{ id: 'hdr', label, section: true },
			{ id: 'prev', label: isVertical ? 'Move Up' : 'Move Left', icon: isVertical ? 'arrow_upward' : 'arrow_back', disabled: index <= 0, action: () => barState.moveStep(id, -1) },
			{ id: 'next', label: isVertical ? 'Move Down' : 'Move Right', icon: isVertical ? 'arrow_downward' : 'arrow_forward', disabled: index >= sectionLength - 1, action: () => barState.moveStep(id, 1) },
			{ id: 'sep1', label: '', separator: true },
			{ id: 'sec-start', label: isVertical ? 'Move to Top Section' : 'Move to Start Section', icon: 'align_horizontal_left', checked: section === 'start', action: () => barState.moveToSection(id, 'start') },
			{ id: 'sec-center', label: 'Move to Center Section', icon: 'align_horizontal_center', checked: section === 'center', action: () => barState.moveToSection(id, 'center') },
			{ id: 'sec-end', label: isVertical ? 'Move to Bottom Section' : 'Move to End Section', icon: 'align_horizontal_right', checked: section === 'end', action: () => barState.moveToSection(id, 'end') },
			{ id: 'sep2', label: '', separator: true },
			{ id: 'hide', label: 'Hide Pill', icon: 'visibility_off', danger: true, action: () => barState.hideWidget(id) }
		];
	}
</script>

{#snippet renderPillSlot(id: string, section: BarSection, index: number, sectionLength: number, entry: MonitorEntry)}
	{@const handle = resolveHandle(id)}
	{@const meta = handle?.def.meta}
	{@const label = meta?.label ?? id}
	{@const icon = meta?.icon ?? 'widgets'}
	{@const hasPanel = Boolean(handle?.surfaces?.detail ?? handle?.surfaces?.panel)}
	{@const PillComp = loadedPills[id] ?? null}
	{@const isActive = barPopouts.activeByMonitor[entry.key]?.popoutId === id}
	{@const menuKey = `${entry.key}\0${id}`}
	{@const multiMonitor = monitorEntries.length > 1}
	{@const compact = isVertical || entry.orientation === 'portrait'}

	{#if barState.editMode}
		{@const isDragging = draggingEditIdBySection[`${entry.key}\0${section}`] === id}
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
				<ShellBoundary name={label} variant="pill" onerror={(err) => handle?.ctx?.reportFault?.(err, 'render')}>
					{#if PillComp}
						<PillComp
							ctx={activeCtx}
							config={handle?.config ?? {}}
							moduleId={id}
							output={multiMonitor ? entry.connector : null}
							monitorConnector={entry.connector}
							monitorKey={entry.key}
							{multiMonitor}
							orientation={isVertical ? 'vertical' : 'horizontal'}
							{compact}
							active={false}
						/>
					{:else}
						<box class="shell-pill bar-fallback-pill" spacing={5} valign="center">
							<MatIcon name={icon} size={15} />
							{#if !isVertical}<label>{label}</label>{/if}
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
			<ShellBoundary name={label} variant="pill" onerror={(err) => handle?.ctx?.reportFault?.(err, 'render')}>
				{#if PillComp}
					<PillComp
						ctx={activeCtx}
						config={handle.config ?? {}}
						moduleId={id}
						host={{
							hostId: 'bar',
							orientation: isVertical ? 'vertical' : 'horizontal',
							density: compact ? 'compact' : 'normal',
							editing: barState.editMode,
							openDetail: (target?: string) => {
								const t = target || id;
								barPopouts.open(t, undefined, { monitorKey: entry.key, anchorWidget: getAnchorFor(entry.key, t) ?? getAnchorFor(entry.key, id) });
							},
							close: () => barPopouts.close()
						}}
						output={multiMonitor ? entry.connector : null}
						monitorConnector={entry.connector}
						monitorKey={entry.key}
						{multiMonitor}
						orientation={isVertical ? 'vertical' : 'horizontal'}
						{compact}
						active={isActive}
						onOpenPanel={(subpage?: string) => {
							if (!hasPanel) return false;
							const opts = { monitorKey: entry.key, anchorWidget: getAnchorFor(entry.key, id) };
							if (subpage !== undefined) return barPopouts.open(id, subpage, opts);
							barPopouts.toggle(id, undefined, opts);
							return true;
						}}
						onTogglePanel={(subpage?: string) =>
							hasPanel ? barPopouts.toggle(id, subpage, { monitorKey: entry.key, anchorWidget: getAnchorFor(entry.key, id) }) : false}
						onClosePanel={() => barPopouts.close(id, entry.key)}
						onclick={() => {
							if (hasPanel) barPopouts.toggle(id, undefined, { monitorKey: entry.key, anchorWidget: getAnchorFor(entry.key, id) });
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
							if (hasPanel) barPopouts.toggle(id, undefined, { monitorKey: entry.key, anchorWidget: getAnchorFor(entry.key, id) });
						}}
					>
						<box spacing={5} valign="center" halign="center">
							<MatIcon name={icon} size={16} class={isActive ? 'shell-primary-icon' : ''} />
							{#if !isVertical}<label>{label}</label>{/if}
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
		{@const dragId = draggingEditIdBySection[`${entry.key}\0${section}`] ?? null}
		{@const dragMeta = dragId ? resolveHandle(dragId)?.def.meta : undefined}
		<overlay class="bar-edit-dnd-wrap" halign="center" valign="center">
			<box {@attach dnd.list} {@attach dnd.keyboard} class="bar-edit-dnd-list" class:is-dragging={dragId !== null} halign="center" valign="center">
				{#each ids as id, idx (id)}
					<box {@attach dnd.item(id)} halign="fill" valign="fill">
						{@render renderPillSlot(id, section, idx, ids.length, entry)}
					</box>
				{/each}
			</box>
			<box type="overlay" {@attach dnd.overlay} can-target={false}>
				<box {@attach dnd.dropShadow} class="bar-edit-drop-shadow" can-target={false} />
				<box {@attach dnd.floatingCard} class="bar-edit-floating-card" spacing={5} valign="center" halign="center" can-target={false}>
					{#if dragId}
						<MatIcon name="drag_indicator" size={14} class="bar-edit-grip" />
						<MatIcon name={dragMeta?.icon ?? 'widgets'} size={15} />
						{#if !isVertical}<label>{dragMeta?.label ?? dragId}</label>{/if}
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
	{@const hasMaxOrTiled = cfg.adaptiveOpacity && isOutputMaximizedOrTiled(compositor, entry.connector)}
	{@const hasMaximized = cfg.defloatOnMaximize && isOutputMaximized(compositor, entry.connector)}
	{@const defloated = !cfg.floating || hasMaximized}
	{@const adaptiveOpaque = cfg.adaptiveOpacity && hasMaxOrTiled}
	{@const inactiveOutput = monitorEntries.length > 1 && cfg.dimInactiveOutputs && !isOutputFocused(compositor, entry.connector)}
	{@const revealed = edgeReveal.isRevealed(entry.key, entry.connector)}
	{@const barNeedsOverlay =
		isOutputFullscreen(compositor, entry.connector) &&
		(barPopouts.hasAnyOpen(entry.key) || Boolean(overflowOpenByMonitor[entry.key]) || barState.editMode)}
	{@const fallbackVisible = barPopouts.barVisible && (cfg.visibility === 'always' || revealed)}
	{@const isBarMounted = Boolean(edgeReveal.mountedByMonitor[entry.key] ?? fallbackVisible)}
	{@const isBarRevealerOpen = Boolean(edgeReveal.revealerOpenByMonitor[entry.key] ?? fallbackVisible)}
	{@const margins = computeMargins(cfg.position, cfg.floating, defloated, cfg.margin)}
	{@const anchorStr = computeEdgeAnchorString(cfg.position)}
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
				onpointerenter={() => edgeReveal.handleHotspotEnter(entry.key, true)}
				onpointerleave={() => edgeReveal.cancelHotspotDwell(entry.key)}
				{@attach edgeReveal.attachHotspotSwipe(entry.key)}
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
					onpointerenter={() => edgeReveal.handleSurfaceEnter(entry.key)}
					onpointerleave={() => edgeReveal.handleSurfaceLeave(entry.key)}
					onfocus={() => edgeReveal.handleFocusEnter(entry.key)}
					onblur={() => edgeReveal.handleFocusLeave(entry.key)}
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
							<box class="bar-notch-cutout" width-request={cfg.notchWidth} height-request={1} can-target={false} />
							<box class="bar-notch-flank end" spacing={cfg.spacing} valign="center">
								{#each notchSplit.right as id, idx (id)}
									{@render renderPillSlot(id, 'center', notchSplit.left.length + idx, partition.visibleCenter.length, entry)}
								{/each}
							</box>
						{:else}
							{@render renderSortableSection(partition.visibleCenter, 'center', entry)}
						{/if}

						{#if barState.editMode}
							<box class="bar-edit-controls" orientation={isVertical ? 'vertical' : 'horizontal'} spacing={4} valign="center" halign="center">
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
													defSec === 'start' || defSec === 'center' || defSec === 'end' ? defSec : 'end';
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
								<button class="shell-icon-btn sm" focusable disabled={!barState.canUndo} aria-label="Undo bar layout change" tooltip="Undo bar change" onclick={() => barState.undo()}>
									<MatIcon name="undo" size={14} />
								</button>
								<button class="shell-icon-btn sm" focusable aria-label="Reset bar layout to defaults" tooltip="Reset bar layout" onclick={() => barState.reset()}>
									<MatIcon name="restart_alt" size={14} />
								</button>
								<button class="shell-chip sm on" focusable aria-label="Done customizing bar" tooltip="Finish bar customization" onclick={() => barState.toggleEditMode(false)}>
									Done
								</button>
							</box>
						{/if}
					</box>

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
									onmap={() => { overflowOpenByMonitor = { ...overflowOpenByMonitor, [entry.key]: true }; }}
									onclosed={() => { overflowOpenByMonitor = { ...overflowOpenByMonitor, [entry.key]: false }; }}
								>
									<box orientation="vertical" spacing={6} width-request={240}>
										<label xalign={0} class="shell-section-label">MORE WIDGETS</label>
										{#if overflowOpenByMonitor[entry.key]}
											{#each partition.overflowIds as oid (oid)}
												{@const oHandle = resolveHandle(oid)}
												{@const oMeta = oHandle?.def.meta}
												{@const oLabel = oMeta?.label ?? oid}
												{@const oHasPanel = Boolean(oHandle?.surfaces?.detail ?? oHandle?.surfaces?.panel)}
												<button
													class="shell-list-btn"
													focusable
													aria-label={oLabel}
													onclick={() => {
														try { overflowPopovers.get(entry.key)?.popdown?.(); } catch { /* ignore */ }
														overflowOpenByMonitor = { ...overflowOpenByMonitor, [entry.key]: false };
														if (oHasPanel) barPopouts.open(oid, undefined, { monitorKey: entry.key });
													}}
												>
													<box hexpand spacing={8} valign="center">
														<MatIcon name={oMeta?.icon ?? 'widgets'} size={16} class="shell-primary-icon" />
														<label hexpand xalign={0}>{oLabel}</label>
														{#if oHasPanel}<MatIcon name="chevron_right" size={15} class="shell-muted" />{/if}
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
