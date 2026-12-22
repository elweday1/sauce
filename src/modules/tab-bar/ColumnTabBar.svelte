<script lang="ts">
	import {
		clearGskSnapshotFunc,
		ContainerChrome,
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		gskFillRoundedRect,
		hexToRgb01,
		LiveThumbFrame,
		MatIcon,
		resolveWindowDecoration,
		setGskSnapshotFunc,
		type ContainerChromeAnchorInput,
		type ContainerChromeHandle,
		type ContainerChromeMargin,
		type ContextMenuApi,
		type Rgb01,
		type WmBusClient,
		type WmColumnInfo,
		type WmColumnTab
	} from '#ui';
	import { dragGesture, nativeDragHover } from '#ui/gestures';
	import { setup, type UiAttachment } from '#ui/surface';
	import type { AudioContract, WindowThumbsContract } from './deps.types.ts';
	import {
		buildTabMenuItems,
		findTabAudioStream,
		formatTabSubtitle,
		formatTabTitle,
		pickVisibleTabThemeAccent,
		resolveDecoratedTabAudioState,
		resolveEffectiveTabIcon,
		type TabBarConfig
	} from './tab-helpers.ts';

	let {
		col,
		wm,
		cfg,
		audio = null,
		thumbs = null
	}: {
		col: WmColumnInfo;
		wm: WmBusClient;
		cfg: TabBarConfig;
		audio?: AudioContract | null;
		thumbs?: WindowThumbsContract | null;
	} = $props();

	let chromeHandle: ContainerChromeHandle | null = null;
	function bindChromeHandle(handle: ContainerChromeHandle): string {
		chromeHandle = handle;
		return '';
	}

	const isRail = $derived(cfg.mode === 'rail');
	const isPill = $derived(cfg.mode === 'pill');
	const isCorner = $derived(cfg.mode === 'corner');
	const isDocked = $derived(cfg.mode === 'docked');
	const railCompact = $derived(isRail && cfg.railWidth < 110);

	const chromeAnchor = $derived.by<ContainerChromeAnchorInput>(() => {
		if (isRail) return [cfg.railSide, 'top', 'bottom'];
		if (isPill) return [cfg.edge];
		if (isCorner) return [cfg.edge, 'right'];
		return [cfg.edge, 'left', 'right'];
	});

	const chromeExclusive = $derived.by<number>(() => {
		if (isRail) return cfg.railWidth;
		if (isDocked) return cfg.height;
		return 0;
	});

	const chromeMergeFrame = $derived((isDocked || isRail) && cfg.gap === 0);

	const chromeMargin = $derived.by<ContainerChromeMargin>(() => {
		if (isPill || isCorner) return 8;
		if (cfg.gap <= 0) return 0;
		if (isRail) {
			return cfg.railSide === 'left' ? { right: cfg.gap } : { left: cfg.gap };
		}
		return cfg.edge === 'top' ? { bottom: cfg.gap } : { top: cfg.gap };
	});

	const windowBlurClass = $derived.by(() => {
		if (isPill || isCorner) return 'tab-chrome-window blur-r-pill';
		if (chromeMergeFrame) return 'tab-chrome-window blur-r-card';
		return 'tab-chrome-window blur-r-control';
	});

	function parseAccentRgb(raw: string | null | undefined): Rgb01 | null {
		if (!raw) return null;
		const v = raw.trim();
		if (/^#[0-9a-fA-F]{3,8}$/.test(v)) {
			const clean = v.slice(1);
			const full =
				clean.length === 3 || clean.length === 4
					? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
					: clean.slice(0, 6);
			return hexToRgb01(`#${full}`);
		}
		const m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
		if (m) {
			return [
				Math.max(0, Math.min(1, Number(m[1]) / 255)),
				Math.max(0, Math.min(1, Number(m[2]) / 255)),
				Math.max(0, Math.min(1, Number(m[3]) / 255))
			];
		}
		return null;
	}

	function attachThemeBarSwatch(color: string): UiAttachment {
		return setup((widget: any) => {
			const rgb = parseAccentRgb(color);
			setGskSnapshotFunc(widget, (_w: any, snapshot: any, w: number, h: number) => {
				if (!rgb || !snapshot || w <= 0 || h <= 0) return;
				gskFillRoundedRect(snapshot, 0, 0, w, h, Math.min(w, h) * 0.5, rgb, 1);
			});
			return () => clearGskSnapshotFunc(widget);
		});
	}

	const PINNED_W = 32;
	const SCROLL_TAB_W = 136;

	const pinnedTabs = $derived(col.tabs.filter((t) => t.pinned));
	const regularTabs = $derived(col.tabs.filter((t) => !t.pinned));

	// Safari/Zed-style balanced distribution: fill width evenly for 1..5 regular tabs in docked mode,
	// switching seamlessly to horizontal scrolling once 6+ tabs are open.
	const flexFillRegularTabs = $derived(isDocked && regularTabs.length > 0 && regularTabs.length <= 5);
	const pillTabWidth = $derived(
		Math.max(92, Math.min(148, Math.floor(390 / Math.max(1, regularTabs.length))))
	);

	const activeTargetId = $derived(col.activeWindowId ?? col.tabs[0]?.id);
	const activeTab = $derived(col.tabs.find((t) => t.id === activeTargetId) ?? col.tabs[0] ?? null);
	const activeTabIndex = $derived(
		activeTab ? Math.max(0, col.tabs.findIndex((t) => t.id === activeTab.id)) : 0
	);
	const hasAnyBell = $derived(col.tabs.some((t) => t.urgent || wm.bellWindowIds.has(t.id)));
	const tabIndexById = $derived.by(() => {
		const map = new Map<number, number>();
		col.tabs.forEach((t, idx) => map.set(t.id, idx));
		return map;
	});

	const menuApis = new Map<number, ContextMenuApi>();
	const menuTriggerCache = new Map<number, ReturnType<typeof contextMenuTrigger>>();
	const tabSlotWidgets = new Map<number, any>();
	const tabSlotAttachCache = new Map<number, ReturnType<typeof setup>>();
	const tabDragAttachCache = new Map<number, UiAttachment>();
	const tabSpringHoverCache = new Map<number, UiAttachment>();
	let scrollWidget: any = null;
	let stripWidget: any = null;
	let cornerPopoverWidget: any = null;
	let lastWheelAt = 0;
	let lastStripClickAt = 0;

	let hoveredTabId = $state<number | null>(null);
	let previewTabId = $state<number | null>(null);
	let openMenuTabId = $state<number | null>(null);
	let draggingTabId = $state<number | null>(null);
	let tearOffTabId = $state<number | null>(null);
	let cornerOpen = $state(false);

	let previewShowTimer: ReturnType<typeof setTimeout> | null = null;
	let previewHideTimer: ReturnType<typeof setTimeout> | null = null;
	let menuLeaveTimer: ReturnType<typeof setTimeout> | null = null;

	const attachScroll = setup((w: any) => {
		scrollWidget = w;
		return () => {
			if (scrollWidget === w) scrollWidget = null;
		};
	});

	const attachStrip = setup((w: any) => {
		stripWidget = w;
		return () => {
			if (stripWidget === w) stripWidget = null;
		};
	});

	const attachCornerPopover = setup((w: any) => {
		cornerPopoverWidget = w;
		return () => {
			if (cornerPopoverWidget === w) cornerPopoverWidget = null;
		};
	});

	function getTabSlotAttach(tabId: number): ReturnType<typeof setup> {
		let attach = tabSlotAttachCache.get(tabId);
		if (!attach) {
			attach = setup((w: any) => {
				tabSlotWidgets.set(tabId, w);
				return () => {
					if (tabSlotWidgets.get(tabId) === w) tabSlotWidgets.delete(tabId);
				};
			});
			tabSlotAttachCache.set(tabId, attach);
		}
		return attach;
	}

	function getTabSpringHoverAttach(tabId: number): UiAttachment {
		let attach = tabSpringHoverCache.get(tabId);
		if (!attach) {
			attach = nativeDragHover({
				hoverClass: 'dnd-spring-hover',
				dwellMs: 380,
				enabled: () => tabId !== activeTargetId,
				onDwell: () => {
					if (tabId !== activeTargetId) {
						void wm.focusWindow(tabId);
					}
				}
			});
			tabSpringHoverCache.set(tabId, attach);
		}
		return attach;
	}

	const cornerSpringHoverAttach = nativeDragHover({
		hoverClass: 'dnd-spring-hover',
		dwellMs: 320,
		enabled: () => !cornerOpen,
		onDwell: () => {
			if (!cornerOpen) {
				cornerOpen = true;
				try {
					cornerPopoverWidget?.popup?.();
				} catch {
					// ignore
				}
			}
		}
	});

	const attachPreviewPopover = setup((widget: any) => {
		const yOff = isRail ? 0 : cfg.edge === 'bottom' ? -6 : 6;
		const xOff = isRail ? (cfg.railSide === 'left' ? 6 : -6) : 0;
		try {
			widget?.set_offset?.(xOff, yOff);
		} catch {
			// ignore headless
		}
		queueMicrotask(() => {
			try {
				widget?.popup?.();
			} catch {
				// ignore headless
			}
		});
		return () => {
			try {
				widget?.popdown?.();
			} catch {
				// ignore
			}
		};
	});

	const stripMoveDragAttach = dragGesture({
		button: 1,
		onStart: () => {
			closeAllMenus();
			closePreview();
		},
		onMove: (dx, dy) => {
			if (Math.hypot(dx, dy) >= 6) {
				chromeHandle?.startMove(0);
			}
		},
		onEnd: (dx, dy) => {
			if (Math.hypot(dx, dy) < 5) {
				const now = Date.now();
				if (now - lastStripClickAt < 340) {
					lastStripClickAt = 0;
					if (activeTargetId !== undefined) {
						void wm.switchPresetColumnWidth(activeTargetId);
					}
				} else {
					lastStripClickAt = now;
				}
			}
		}
	});

	const cornerDragAttach = dragGesture({
		button: 1,
		onMove: (dx, dy) => {
			if (Math.hypot(dx, dy) >= 6) {
				cornerOpen = false;
				chromeHandle?.startMove(0);
			}
		},
		onEnd: (dx, dy) => {
			if (Math.hypot(dx, dy) < 5) {
				cornerOpen = !cornerOpen;
				try {
					if (cornerOpen) cornerPopoverWidget?.popup?.();
					else cornerPopoverWidget?.popdown?.();
				} catch {
					// ignore headless
				}
			}
		}
	});

	function handleStripPointerUp(e: { button?: number }): void {
		if (e.button === 1 && activeTargetId !== undefined) {
			void wm.toggleColumnTabLock(activeTargetId);
		}
	}

	function cancelMenuLeaveTimer(): void {
		if (menuLeaveTimer !== null) {
			clearTimeout(menuLeaveTimer);
			menuLeaveTimer = null;
		}
	}

	function closeAllMenus(exceptTabId?: number): void {
		cancelMenuLeaveTimer();
		for (const [id, api] of menuApis.entries()) {
			if (exceptTabId !== undefined && id === exceptTabId) continue;
			if (api.isOpen?.()) api.close();
		}
		if (exceptTabId === undefined) {
			openMenuTabId = null;
		}
	}

	function scheduleMenuAutoClose(tabId?: number): void {
		if (openMenuTabId === null || (tabId !== undefined && openMenuTabId !== tabId)) return;
		cancelMenuLeaveTimer();
		menuLeaveTimer = setTimeout(() => {
			menuLeaveTimer = null;
			if (tabId === undefined || openMenuTabId === tabId) {
				closeAllMenus();
			}
		}, 450);
	}

	function cancelPreviewTimers(): void {
		if (previewShowTimer !== null) {
			clearTimeout(previewShowTimer);
			previewShowTimer = null;
		}
		if (previewHideTimer !== null) {
			clearTimeout(previewHideTimer);
			previewHideTimer = null;
		}
	}

	function closePreview(): void {
		cancelPreviewTimers();
		if (previewTabId !== null) {
			previewTabId = null;
		}
	}

	function cancelPreviewHide(): void {
		if (previewHideTimer !== null) {
			clearTimeout(previewHideTimer);
			previewHideTimer = null;
		}
	}

	function schedulePreviewHide(tabId?: number): void {
		if (previewShowTimer !== null) {
			clearTimeout(previewShowTimer);
			previewShowTimer = null;
		}
		if (previewTabId === null || (tabId !== undefined && previewTabId !== tabId)) return;
		cancelPreviewHide();
		previewHideTimer = setTimeout(() => {
			previewHideTimer = null;
			if (tabId === undefined || previewTabId === tabId) {
				previewTabId = null;
			}
		}, 140);
	}

	function handleTabPointerEnter(tab: WmColumnTab, isActive: boolean): void {
		hoveredTabId = tab.id;
		cancelPreviewHide();
		if (!cfg.showPreviews || !thumbs || draggingTabId !== null || openMenuTabId !== null || isActive) {
			if (previewShowTimer !== null) {
				clearTimeout(previewShowTimer);
				previewShowTimer = null;
			}
			if (isActive || openMenuTabId !== null) previewTabId = null;
			return;
		}
		if (previewTabId !== null) {
			if (previewTabId !== tab.id) {
				previewTabId = tab.id;
				thumbs.requestCaptureWindow(tab.id);
			}
			return;
		}
		if (previewShowTimer !== null) {
			clearTimeout(previewShowTimer);
		}
		previewShowTimer = setTimeout(() => {
			previewShowTimer = null;
			if (draggingTabId === null && openMenuTabId === null && hoveredTabId === tab.id) {
				previewTabId = tab.id;
				thumbs.requestCaptureWindow(tab.id);
			}
		}, 320);
	}

	function handleTabPointerLeave(tabId: number): void {
		if (hoveredTabId === tabId) {
			hoveredTabId = null;
		}
		schedulePreviewHide(tabId);
	}

	$effect(() => {
		const activeIds = new Set(col.tabs.map((t) => t.id));
		const activeWinId = col.activeWindowId;
		const focusedCol = col.isFocusedColumn;
		for (const id of menuTriggerCache.keys()) {
			if (!activeIds.has(id)) {
				menuTriggerCache.delete(id);
				menuApis.delete(id);
			}
		}
		for (const id of tabSlotAttachCache.keys()) {
			if (!activeIds.has(id)) {
				tabSlotAttachCache.delete(id);
				tabSlotWidgets.delete(id);
			}
		}
		for (const id of tabDragAttachCache.keys()) {
			if (!activeIds.has(id)) {
				tabDragAttachCache.delete(id);
			}
		}
		for (const id of tabSpringHoverCache.keys()) {
			if (!activeIds.has(id)) {
				tabSpringHoverCache.delete(id);
			}
		}
		if (
			previewTabId !== null &&
			(!activeIds.has(previewTabId) || previewTabId === activeWinId || !focusedCol)
		) {
			closePreview();
		}
		if (openMenuTabId !== null && (!activeIds.has(openMenuTabId) || !focusedCol)) {
			closeAllMenus();
		}
	});

	function getSlotBoundsInStrip(id: number): { pos: number; extent: number } | null {
		try {
			const strip = stripWidget;
			const slot = tabSlotWidgets.get(id);
			if (!strip || !slot || typeof slot.compute_bounds !== 'function') return null;
			const res = slot.compute_bounds(strip);
			const ok = Array.isArray(res) ? Boolean(res[0]) : false;
			const rect = Array.isArray(res) ? res[1] : null;
			if (!ok || !rect) return null;
			const pos = isRail
				? Number(rect.origin?.y ?? rect.get_y?.() ?? 0)
				: Number(rect.origin?.x ?? rect.get_x?.() ?? 0);
			const extent = isRail
				? Number(rect.size?.height ?? rect.get_height?.() ?? 0)
				: Number(rect.size?.width ?? rect.get_width?.() ?? 0);
			if (!Number.isFinite(pos) || !Number.isFinite(extent) || extent <= 0) return null;
			return { pos, extent };
		} catch {
			return null;
		}
	}

	$effect(() => {
		const targetId = col.activeWindowId;
		void col.tabs.length;
		void isRail;
		if (targetId == null || isCorner) return;
		const tid = setTimeout(() => {
			try {
				const scroller = scrollWidget;
				if (!scroller) return;
				const adj = isRail ? scroller.get_vadjustment?.() : scroller.get_hadjustment?.();
				if (!adj) return;
				const upper = Number(adj.get_upper?.() ?? 0);
				const page = Number(adj.get_page_size?.() ?? 0);
				if (!Number.isFinite(upper) || !Number.isFinite(page) || upper <= page + 1) return;

				const bounds = getSlotBoundsInStrip(targetId);
				if (!bounds) return;

				const cur = Number(adj.get_value?.() ?? 0);
				if (!Number.isFinite(cur)) return;

				const maxVal = Math.max(0, upper - page);
				if (bounds.pos < cur + 8) {
					adj.set_value?.(Math.max(0, Math.min(maxVal, bounds.pos - 8)));
				} else if (bounds.pos + bounds.extent > cur + page - 8) {
					adj.set_value?.(Math.max(0, Math.min(maxVal, bounds.pos + bounds.extent - page + 8)));
				}
			} catch {
				// ignore headless mock
			}
		}, 24);
		return () => clearTimeout(tid);
	});

	$effect(() => {
		return () => {
			cancelPreviewTimers();
			cancelMenuLeaveTimer();
			menuTriggerCache.clear();
			menuApis.clear();
			tabSlotAttachCache.clear();
			tabDragAttachCache.clear();
			tabSpringHoverCache.clear();
			tabSlotWidgets.clear();
			scrollWidget = null;
			stripWidget = null;
			cornerPopoverWidget = null;
		};
	});

	function getMenuTrigger(tabId: number): ReturnType<typeof contextMenuTrigger> {
		let trigger = menuTriggerCache.get(tabId);
		if (!trigger) {
			trigger = contextMenuTrigger(() => {
				closeAllMenus(tabId);
				closePreview();
				openMenuTabId = tabId;
				return menuApis.get(tabId);
			});
			menuTriggerCache.set(tabId, trigger);
		}
		return trigger;
	}

	function handleWheel(e: { deltaX?: number; deltaY?: number; preventDefault?: () => void }): void {
		const tabs = col.tabs;
		if (tabs.length < 2) return;
		const delta = Math.abs(e.deltaY ?? 0) >= Math.abs(e.deltaX ?? 0) ? (e.deltaY ?? 0) : (e.deltaX ?? 0);
		if (Math.abs(delta) < 0.01) return;

		e.preventDefault?.();
		const now = Date.now();
		if (now - lastWheelAt < 90) return;
		lastWheelAt = now;
		closeAllMenus();
		closePreview();

		const curIdx = tabs.findIndex((t) => t.id === col.activeWindowId);
		const baseIdx = curIdx >= 0 ? curIdx : 0;
		const step = delta > 0 ? 1 : -1;
		const nextIdx = (baseIdx + step + tabs.length) % tabs.length;
		const target = tabs[nextIdx];
		if (target) {
			void wm.focusWindow(target.id);
		}
	}

	function handleTabPointerUp(tab: WmColumnTab, e: { button?: number }): void {
		if (e.button === 1 && !tab.pinned) {
			closeAllMenus();
			closePreview();
			void wm.closeWindow(tab.id);
		}
	}

	function handleTabKeyDown(
		tab: WmColumnTab,
		e: { key?: string; preventDefault?: () => void }
	): boolean {
		const key = e.key;
		if (key === 'Enter' || key === ' ') {
			e.preventDefault?.();
			closeAllMenus();
			closePreview();
			void wm.focusWindow(tab.id);
			return true;
		}
		if (key === 'Delete' && !tab.pinned) {
			e.preventDefault?.();
			closeAllMenus();
			closePreview();
			void wm.closeWindow(tab.id);
			return true;
		}
		const prevKey = isRail ? 'ArrowUp' : 'ArrowLeft';
		const nextKey = isRail ? 'ArrowDown' : 'ArrowRight';
		if (key === prevKey || key === nextKey) {
			const tabs = col.tabs;
			if (tabs.length < 2) return false;
			const curIdx = tabs.findIndex((t) => t.id === tab.id);
			if (curIdx < 0) return false;
			const step = key === nextKey ? 1 : -1;
			const target = tabs[(curIdx + step + tabs.length) % tabs.length];
			if (target) {
				e.preventDefault?.();
				closeAllMenus();
				closePreview();
				void wm.focusWindow(target.id);
				return true;
			}
		}
		return false;
	}

	function getTabDragAttach(tabId: number): UiAttachment {
		let attach = tabDragAttachCache.get(tabId);
		if (!attach) {
			let startIdx = -1;
			let isPinnedGroup = false;
			let didDrag = false;
			let tearOff = false;
			let handedOffDrag = false;
			let lastSwapAt = 0;
			attach = dragGesture({
				button: 1,
				onStart: () => {
					closeAllMenus();
					closePreview();
					const cur = col.tabs.find((t) => t.id === tabId);
					isPinnedGroup = Boolean(cur?.pinned);
					startIdx = (isPinnedGroup ? pinnedTabs : regularTabs).findIndex((t) => t.id === tabId);
					didDrag = false;
					tearOff = false;
					handedOffDrag = false;
					lastSwapAt = 0;
				},
				onMove: (dx, dy) => {
					if (handedOffDrag) return;
					const group = isPinnedGroup ? pinnedTabs : regularTabs;
					const currentIdx = group.findIndex((t) => t.id === tabId);
					const slotBounds = getSlotBoundsInStrip(tabId);
					const step = slotBounds?.extent ?? (isRail ? 34 : isPinnedGroup ? PINNED_W + 2 : SCROLL_TAB_W);
					const alongDelta = isRail ? dy : dx;
					const perpDelta = isRail
						? cfg.railSide === 'right'
							? -dx
							: dx
						: cfg.edge === 'bottom'
							? -dy
							: dy;
					const totalAlong =
						startIdx >= 0 && currentIdx >= 0 ? alongDelta + (currentIdx - startIdx) * step : alongDelta;

					if (!didDrag && Math.hypot(totalAlong, perpDelta) < 6) return;

					didDrag = true;
					draggingTabId = tabId;

					if (col.tabs.length > 1 && perpDelta > 24 && perpDelta > Math.abs(totalAlong) * 0.85) {
						tearOff = true;
						tearOffTabId = tabId;
						if (chromeHandle?.startMove(tabId)) {
							handedOffDrag = true;
							draggingTabId = null;
							tearOffTabId = null;
						}
						return;
					}
					if (tearOffTabId !== null) tearOffTabId = null;
					tearOff = false;

					const now = Date.now();
					if (group.length <= 1 || startIdx < 0 || currentIdx < 0 || now - lastSwapAt < 60) {
						return;
					}

					const targetIdx = Math.max(
						0,
						Math.min(group.length - 1, startIdx + Math.round(totalAlong / Math.max(24, step)))
					);
					if (targetIdx > currentIdx) {
						lastSwapAt = now;
						void wm.moveTabRight(tabId);
					} else if (targetIdx < currentIdx) {
						lastSwapAt = now;
						void wm.moveTabLeft(tabId);
					}
				},
				onEnd: () => {
					draggingTabId = null;
					tearOffTabId = null;
					if (tearOff && !handedOffDrag && col.tabs.length > 1) {
						void wm.expelWindow(tabId);
					} else if (!didDrag && !handedOffDrag && tabId !== col.activeWindowId) {
						void wm.focusWindow(tabId);
					}
					handedOffDrag = false;
				}
			});
			tabDragAttachCache.set(tabId, attach);
		}
		return attach;
	}

	function activateColumnLock(): void {
		if (activeTargetId !== undefined) {
			void wm.toggleColumnTabLock(activeTargetId);
		}
	}

	function shouldShowDividerAfter(list: readonly WmColumnTab[], idx: number): boolean {
		if (isRail || idx >= list.length - 1) return false;
		const cur = list[idx];
		const next = list[idx + 1];
		if (!cur || !next) return false;
		const activeId = col.activeWindowId;
		if (cur.id === activeId || next.id === activeId) return false;
		if (cur.id === hoveredTabId || next.id === hoveredTabId) return false;
		return true;
	}
</script>

{#snippet renderTab(tab: WmColumnTab, compactPinned: boolean, showTrailingDivider: boolean)}
	{@const isActive = tab.id === col.activeWindowId}
	{@const isFocused = tab.focused}
	{@const hasBell = wm.bellWindowIds.has(tab.id)}
	{@const tabIndex = tabIndexById.get(tab.id) ?? 0}
	{@const winTarget = { id: tab.id, title: tab.title, appId: tab.appId }}
	{@const winDecor = resolveWindowDecoration(winTarget)}
	{@const compactMode = compactPinned || railCompact}
	{@const resolvedIcon =
		cfg.showIcons || compactMode
			? resolveEffectiveTabIcon(tab, winDecor.iconPath)
			: null}
	{@const legacyAudioStream = winDecor.audio?.owned ? null : findTabAudioStream(tab, col.tabs, audio)}
	{@const tabAudio = resolveDecoratedTabAudioState(winDecor.audio, legacyAudioStream)}
	{@const canToggleAudio = Boolean(
		tabAudio &&
			((tabAudio.source === 'decorator' && tabAudio.toggleMute) ||
				(tabAudio.source === 'audio' && audio && legacyAudioStream))
	)}
	{@const themeAccent = isActive ? pickVisibleTabThemeAccent(winDecor.themeColor) : null}
	{@const displayTitle = formatTabTitle(tab)}
	{@const subtitle = formatTabSubtitle(tab)}
	{@const previewSubtitle = winDecor.subtitle || subtitle}
	{@const fullTitle = tab.title || subtitle || 'Untitled window'}
	{@const isDragging = draggingTabId === tab.id}
	{@const isTearOff = tearOffTabId === tab.id}
	{@const showPreview =
		cfg.showPreviews && thumbs !== null && previewTabId === tab.id && !draggingTabId && openMenuTabId === null}
	{@const tabFlex = !compactPinned && (flexFillRegularTabs || isRail)}
	{@const fixedW = isRail
		? -1
		: compactPinned
			? PINNED_W
			: flexFillRegularTabs
				? -1
				: isPill
					? pillTabWidth
					: SCROLL_TAB_W}

	<box
		class="tab-slot"
		orientation="horizontal"
		spacing={0}
		hexpand={tabFlex}
		valign={isRail ? 'center' : 'fill'}
		{@attach getTabSlotAttach(tab.id)}
	>
		<overlay class="tab-pill-overlay" hexpand={tabFlex} valign="fill">
			{#if showPreview}
				{@const thumbTex = thumbs?.getThumbTexture(tab) ?? null}
				{@const thumbFallback = resolvedIcon?.kind === 'mat' ? resolvedIcon.value : 'web_asset'}
				{@const thumbIconName =
					resolvedIcon && (resolvedIcon.kind === 'name' || resolvedIcon.kind === 'file')
						? resolvedIcon.value
						: null}
				<popover
					type="context"
					class="shell-popover tab-preview-popover blur-r-card"
					autohide={false}
					has-arrow={false}
					position={isRail ? (cfg.railSide === 'left' ? 'right' : 'left') : cfg.edge === 'bottom' ? 'top' : 'bottom'}
					onpointerenter={cancelPreviewHide}
					onpointerleave={() => schedulePreviewHide(tab.id)}
					{@attach attachPreviewPopover}
				>
					<button
						class="tab-preview-btn"
						focusable={false}
						aria-label={`Switch to ${fullTitle}`}
						onclick={() => {
							closePreview();
							void wm.focusWindow(tab.id);
						}}
					>
						<box class="tab-preview-card" orientation="vertical" spacing={6} width-request={244}>
							<overlay class="tab-preview-frame" overflow="hidden" width-request={244} height-request={144}>
								<LiveThumbFrame
									class="tab-preview-thumb"
									texture={thumbTex}
									width={244}
									height={144}
									iconName={thumbIconName}
									fallbackIcon={thumbFallback}
									fallbackIconSize={36}
								/>
								{#if tabAudio || tab.pinned || tab.urgent || hasBell}
									<box
										type="overlay"
										class="tab-preview-badges"
										halign="end"
										valign="start"
										spacing={4}
										can-target={false}
									>
										{#if tabAudio}
											<box class={['tab-preview-chip', { muted: tabAudio.muted }]} valign="center">
												<MatIcon name={tabAudio.muted ? 'volume_off' : 'volume_up'} size={11} />
											</box>
										{/if}
										{#if tab.pinned}
											<box class="tab-preview-chip" valign="center">
												<MatIcon name="keep" size={11} />
											</box>
										{/if}
										{#if tab.urgent || hasBell}
											<box class="tab-preview-chip urgent" valign="center">
												<MatIcon name={hasBell ? 'notifications_active' : 'priority_high'} size={11} />
											</box>
										{/if}
									</box>
								{/if}
							</overlay>
							<box orientation="vertical" spacing={1}>
								<label class="tab-preview-title" xalign={0} ellipsize="end" max-width-chars={32}>
									{fullTitle}
								</label>
								<label class="tab-preview-sub" xalign={0} ellipsize="end" max-width-chars={32}>
									{previewSubtitle}{tabAudio ? (tabAudio.muted ? ' · Muted' : ' · Playing') : ''}
								</label>
							</box>
						</box>
					</button>
				</popover>
			{/if}

			<box
				class={[
					'tab-pill',
					{
						'pinned-compact': compactMode,
						'rail-tab': isRail,
						active: isActive,
						focused: isFocused,
						'has-theme-color': Boolean(themeAccent),
						urgent: tab.urgent,
						bell: hasBell,
						pinned: tab.pinned,
						dragging: isDragging,
						'tear-off': isTearOff
					}
				]}
				orientation="horizontal"
				spacing={2}
				width-request={fixedW}
				height-request={isRail ? (railCompact ? 34 : 30) : -1}
				hexpand={tabFlex}
				valign="fill"
				onpointerenter={() => {
					if (openMenuTabId === tab.id) cancelMenuLeaveTimer();
					handleTabPointerEnter(tab, isActive);
				}}
				onpointerleave={() => {
					if (openMenuTabId === tab.id) scheduleMenuAutoClose(tab.id);
					handleTabPointerLeave(tab.id);
				}}
			>
				<ContextMenu
					items={() =>
						buildTabMenuItems(wm, col, tab, tabIndex, legacyAudioStream, audio, winDecor.audio)}
					minWidth={218}
					label={`Tab actions for ${fullTitle}`}
					autohide={false}
					onpointerenter={cancelMenuLeaveTimer}
					onpointerleave={() => scheduleMenuAutoClose(tab.id)}
					onbind={(api) => {
						if (api) menuApis.set(tab.id, api);
						else menuApis.delete(tab.id);
					}}
					onclose={() => {
						cancelMenuLeaveTimer();
						if (openMenuTabId === tab.id) openMenuTabId = null;
					}}
				/>

				<box
					class="tab-main-btn"
					orientation="horizontal"
					hexpand={true}
					valign="fill"
					focusable={true}
					accessible-role="tab"
					cursor="pointer"
					tooltip={isTearOff
						? 'Drag away to tear out tab'
						: cfg.showPreviews && thumbs !== null && !isActive
							? undefined
							: fullTitle !== displayTitle || Boolean(winDecor.subtitle)
								? `${fullTitle}\n(${previewSubtitle})`
								: fullTitle}
					aria-label={fullTitle}
					aria-current={isActive ? 'true' : undefined}
					onpointerup={(e: { button?: number }) => handleTabPointerUp(tab, e)}
					onkeydown={(e: { key?: string; preventDefault?: () => void }) => handleTabKeyDown(tab, e)}
					{@attach getTabDragAttach(tab.id)}
					{@attach getTabSpringHoverAttach(tab.id)}
					{@attach getMenuTrigger(tab.id)}
				>
					{#if compactMode}
						<overlay class="tab-pinned-icon-box" halign="center" valign="center" hexpand={isRail}>
							{#if winDecor.loading}
								<MatIcon name="progress_activity" size={13} class="tab-loading-icon shell-spin" />
							{:else if resolvedIcon?.kind === 'file'}
								<CoverImage file={resolvedIcon.value} width={15} height={15} radius={4} />
							{:else if resolvedIcon?.kind === 'name'}
								<image class="tab-icon" icon-name={resolvedIcon.value} pixel-size={15} halign="center" valign="center" />
							{:else}
								<MatIcon name={resolvedIcon?.value ?? 'web_asset'} size={14} class="tab-icon-glyph" />
							{/if}
							{#if hasBell}
								<box type="overlay" class="tab-bell-dot" halign="start" valign="start" can-target={false} />
							{/if}
							{#if tabAudio}
								<box
									type="overlay"
									class={['tab-pin-audio-dot', { muted: tabAudio.muted }]}
									halign="end"
									valign="start"
									can-target={false}
								/>
							{/if}
							{#if tab.pinned}
								<box type="overlay" class="tab-pin-dot" halign="end" valign="end" can-target={false} />
							{/if}
						</overlay>
					{:else}
						<box
							class="tab-main-inner"
							orientation="horizontal"
							spacing={6}
							hexpand={true}
							valign="center"
						>
							{#if winDecor.loading}
								<MatIcon name="progress_activity" size={13} class="tab-loading-icon shell-spin" />
							{:else if resolvedIcon}
								{#if resolvedIcon.kind === 'file'}
									<CoverImage file={resolvedIcon.value} width={15} height={15} radius={4} />
								{:else if resolvedIcon.kind === 'name'}
									<image class="tab-icon" icon-name={resolvedIcon.value} pixel-size={15} valign="center" />
								{:else}
									<MatIcon name={resolvedIcon.value} size={14} class="tab-icon-glyph" />
								{/if}
							{/if}
							<label
								class="tab-title"
								xalign={0}
								hexpand={true}
								ellipsize="end"
								single-line-mode={true}
								width-chars={1}
								max-width-chars={1}
								valign="center"
							>
								{displayTitle}
							</label>
							{#if hasBell}
								<box class="tab-bell-dot" valign="center" tooltip="Bell alert" />
							{/if}
							{#if winDecor.statusIcon}
								<box
									class="tab-wakelock-box"
									valign="center"
									tooltip={winDecor.statusTooltip ?? undefined}
								>
									<MatIcon name={winDecor.statusIcon} size={12} class="tab-wakelock-icon" />
								</box>
							{/if}
							{#if (winDecor.badgeCount ?? 0) > 0}
								<label class="tab-badge shell-num" valign="center">
									{(winDecor.badgeCount ?? 0) > 99 ? '99+' : String(winDecor.badgeCount)}
								</label>
							{:else if winDecor.badgeDot}
								<box class="tab-badge-dot" valign="center" />
							{/if}
						</box>
					{/if}
				</box>

				{#if !compactMode}
					{#if isTearOff}
						<MatIcon name="open_in_new" size={12} class="tab-tearoff-icon" />
					{/if}
					{#if tabAudio && canToggleAudio}
						<button
							class={['tab-audio-btn', { muted: tabAudio.muted }]}
							width-request={20}
							height-request={20}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable={true}
							tooltip={tabAudio.muted ? `Unmute ${displayTitle}` : `Mute ${displayTitle}`}
							aria-label={tabAudio.muted ? `Unmute ${displayTitle}` : `Mute ${displayTitle}`}
							onclick={() => {
								if (tabAudio.source === 'decorator' && tabAudio.toggleMute) {
									void tabAudio.toggleMute();
								} else if (tabAudio.source === 'audio' && audio && legacyAudioStream) {
									void audio.toggleStreamMute(legacyAudioStream.id);
								}
							}}
						>
							<MatIcon name={tabAudio.muted ? 'volume_off' : 'volume_up'} size={12} />
						</button>
					{/if}

					{#if cfg.showCloseButton && !tab.pinned}
						<button
							class="tab-close-btn"
							width-request={18}
							height-request={18}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable={true}
							tooltip="Close tab (Middle-click)"
							aria-label={`Close ${fullTitle}`}
							onclick={() => void wm.closeWindow(tab.id)}
						>
							<MatIcon name="close" size={11} />
						</button>
					{/if}
				{/if}
			</box>

			{#if themeAccent}
				<gsk-canvas
					type="overlay"
					class={['tab-theme-bar', { compact: compactMode, vertical: isRail }]}
					width-request={isRail ? 2 : -1}
					height-request={isRail ? -1 : 2}
					halign={isRail ? (cfg.railSide === 'right' ? 'end' : 'start') : 'fill'}
					valign={isRail ? 'fill' : cfg.edge === 'bottom' ? 'end' : 'start'}
					can-target={false}
					{@attach attachThemeBarSwatch(themeAccent)}
				/>
			{:else if isActive && isFocused && !isPill}
				<box
					type="overlay"
					class={['tab-active-accent', { vertical: isRail }]}
					width-request={isRail ? 2 : 20}
					height-request={isRail ? 16 : 2}
					halign={isRail ? (cfg.railSide === 'right' ? 'end' : 'start') : 'center'}
					valign={isRail ? 'center' : cfg.edge === 'bottom' ? 'start' : 'end'}
					can-target={false}
				/>
			{/if}
		</overlay>

		{#if showTrailingDivider}
			<box class="tab-divider" valign="center" can-target={false} />
		{/if}
	</box>
{/snippet}

<ContainerChrome
	target={{ columnId: col.columnId }}
	anchor={chromeAnchor}
	margin={chromeMargin}
	exclusive={chromeExclusive}
	mergeFrame={chromeMergeFrame}
	class={windowBlurClass}
>
	{#snippet children(chrome)}
		{bindChromeHandle(chrome)}

		{#if isCorner}
			{@const cornerIcon = activeTab ? resolveEffectiveTabIcon(activeTab, null) : null}
			<box
				class={[
					'shell-surface-chrome',
					'tab-chrome-shell',
					'mode-corner',
					`edge-${cfg.edge}`,
					{
						focused: col.isFocusedColumn,
						unfocused: !col.isFocusedColumn,
						locked: col.isTabLocked,
						bell: hasAnyBell
					}
				]}
				orientation="horizontal"
				spacing={6}
				halign="end"
				valign="center"
				cursor="pointer"
				tooltip={`${col.tabs.length} tabs · Click to switch, wheel to cycle, drag to move`}
				onwheel={handleWheel}
				onpointerup={handleStripPointerUp}
				{@attach cornerDragAttach}
				{@attach cornerSpringHoverAttach}
			>
				{#if cornerIcon?.kind === 'file'}
					<CoverImage file={cornerIcon.value} width={14} height={14} radius={3} />
				{:else if cornerIcon?.kind === 'name'}
					<image class="tab-icon" icon-name={cornerIcon.value} pixel-size={14} valign="center" />
				{:else}
					<MatIcon name={cornerIcon?.value ?? 'tab'} size={13} class="tab-icon-glyph" />
				{/if}
				<label class="tab-corner-count shell-num" valign="center">
					{activeTabIndex + 1}/{col.tabs.length}
				</label>
				{#if hasAnyBell}
					<box class="tab-bell-dot" valign="center" />
				{/if}

				<popover
					type="context"
					class="shell-popover tab-corner-popover blur-r-card"
					autohide={false}
					has-arrow={false}
					position={cfg.edge === 'bottom' ? 'top' : 'bottom'}
					onclosed={() => {
						cornerOpen = false;
					}}
					{@attach attachCornerPopover}
				>
					<box class="tab-corner-menu" orientation="vertical" spacing={2} width-request={240}>
						{#each col.tabs as tab (tab.id)}
							{@const isActive = tab.id === col.activeWindowId}
							{@const hasBell = wm.bellWindowIds.has(tab.id)}
							{@const icon = resolveEffectiveTabIcon(tab, null)}
							<box class={['tab-corner-item', { active: isActive, bell: hasBell }]} orientation="horizontal" spacing={4}>
								<button
									class="tab-corner-item-btn"
									hexpand={true}
									aria-label={`Switch to ${formatTabTitle(tab)}`}
									onclick={() => {
										cornerOpen = false;
										try {
											cornerPopoverWidget?.popdown?.();
										} catch {
											// ignore
										}
										void wm.focusWindow(tab.id);
									}}
									{@attach getTabSpringHoverAttach(tab.id)}
								>
									<box orientation="horizontal" spacing={8} valign="center">
										{#if icon?.kind === 'file'}
											<CoverImage file={icon.value} width={15} height={15} radius={4} />
										{:else if icon?.kind === 'name'}
											<image class="tab-icon" icon-name={icon.value} pixel-size={15} valign="center" />
										{:else}
											<MatIcon name={icon?.value ?? 'web_asset'} size={14} />
										{/if}
										<label class="tab-title" xalign={0} hexpand={true} ellipsize="end" max-width-chars={24}>
											{formatTabTitle(tab)}
										</label>
										{#if hasBell}
											<box class="tab-bell-dot" valign="center" />
										{/if}
									</box>
								</button>
								{#if !tab.pinned}
									<button
										class="tab-close-btn"
										width-request={20}
										height-request={20}
										aria-label={`Close ${formatTabTitle(tab)}`}
										onclick={() => void wm.closeWindow(tab.id)}
									>
										<MatIcon name="close" size={11} />
									</button>
								{/if}
							</box>
						{/each}
					</box>
				</popover>
			</box>
		{:else}
			<box
				class={[
					'shell-surface-chrome',
					'tab-chrome-shell',
					`mode-${cfg.mode}`,
					isRail ? `edge-${cfg.railSide}` : `edge-${cfg.edge}`,
					{
						docked: chromeMergeFrame,
						focused: col.isFocusedColumn,
						unfocused: !col.isFocusedColumn,
						locked: col.isTabLocked,
						'dragging-active': draggingTabId !== null,
						'tear-off-active': tearOffTabId !== null
					}
				]}
				orientation={isRail ? 'vertical' : 'horizontal'}
				spacing={4}
				height-request={isRail ? -1 : cfg.height}
				width-request={isRail ? cfg.railWidth : -1}
				hexpand={!isPill}
				vexpand={isRail}
				valign="fill"
				halign="fill"
				onwheel={handleWheel}
				onpointerleave={() => schedulePreviewHide()}
			>
				{#if isPill}
					<box
						class="tab-drag-grip"
						valign="center"
						halign="center"
						cursor="grab"
						tooltip="Drag to move column · Double-click to cycle width"
						onpointerup={handleStripPointerUp}
						{@attach stripMoveDragAttach}
					>
						<MatIcon name="drag_indicator" size={13} />
					</box>
				{/if}

				<scrolledwindow
					class="tab-strip-scroll"
					hscrollbar-policy={isRail ? 'never' : 'external'}
					vscrollbar-policy={isRail ? 'external' : 'never'}
					hexpand={!isPill}
					vexpand={isRail}
					valign="fill"
					halign="fill"
					min-content-width={0}
					min-content-height={0}
					propagate-natural-width={isPill}
					propagate-natural-height={false}
					{@attach attachScroll}
				>
					<box
						class="tab-strip"
						orientation={isRail ? 'vertical' : 'horizontal'}
						spacing={isRail ? 3 : 2}
						hexpand={!isPill}
						vexpand={isRail}
						valign="fill"
						halign="fill"
						{@attach attachStrip}
					>
						{#if pinnedTabs.length > 0}
							<box
								class="tab-strip-pinned"
								orientation={isRail ? 'vertical' : 'horizontal'}
								spacing={2}
								hexpand={isRail}
								valign={isRail ? 'start' : 'fill'}
							>
								{#each pinnedTabs as tab, pIdx (tab.id)}
									{@render renderTab(tab, true, shouldShowDividerAfter(pinnedTabs, pIdx))}
								{/each}
							</box>
							{#if regularTabs.length > 0}
								<box
									class={['tab-pinned-sep', { vertical: isRail }]}
									hexpand={isRail}
									can-target={false}
									valign="center"
								/>
							{/if}
						{/if}

						{#if regularTabs.length > 0}
							<box
								class="tab-strip-regular"
								orientation={isRail ? 'vertical' : 'horizontal'}
								spacing={isRail ? 3 : 2}
								homogeneous={flexFillRegularTabs}
								hexpand={flexFillRegularTabs || isRail}
								valign={isRail ? 'start' : 'fill'}
							>
								{#each regularTabs as tab, rIdx (tab.id)}
									{@render renderTab(tab, false, shouldShowDividerAfter(regularTabs, rIdx))}
								{/each}
							</box>
						{/if}
					</box>
				</scrolledwindow>

				{#if col.isTabLocked}
					<button
						class="tab-action-btn locked"
						width-request={22}
						height-request={22}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
						focusable={true}
						tooltip="Column stacking locked (click to unlock)"
						aria-label="Unlock column auto-stacking"
						aria-pressed={true}
						onclick={activateColumnLock}
					>
						<MatIcon name="lock" size={12} />
					</button>
				{/if}

				{#if !isPill}
					<box
						class="tab-drag-grip"
						width-request={isRail ? -1 : 22}
						height-request={isRail ? 22 : -1}
						valign="center"
						halign="center"
						cursor="grab"
						tooltip="Drag to move column · Double-click to cycle width · Middle-click to lock tabs"
						onpointerup={handleStripPointerUp}
						{@attach stripMoveDragAttach}
					>
						<MatIcon name="drag_indicator" size={13} />
					</box>
				{/if}
			</box>
		{/if}
	{/snippet}
</ContainerChrome>
