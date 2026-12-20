<script lang="ts">
	import {
		applyA11yToWindow,
		clearGskSnapshotFunc,
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		gskFillRoundedRect,
		hexToRgb01,
		LiveThumbFrame,
		MatIcon,
		resolveWindowDecoration,
		setGskSnapshotFunc,
		type ContextMenuApi,
		type Rgb01,
		type WmBusClient,
		type WmColumnInfo,
		type WmColumnTab
	} from '#ui';
	import { dragGesture } from '#ui/gestures';
	import { animatePopover } from '#ui/motion';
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

	const chromeTitle = $derived(
		`shell-column-chrome:${col.columnId}:${cfg.edge}:${cfg.height}:${cfg.gap}`
	);
	const colWidth = $derived(
		typeof col.width === 'number' && Number.isFinite(col.width) && col.width > 0
			? Math.round(col.width)
			: null
	);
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

	const TAB_MAX_W = 210;
	const TAB_MIN_W = 84;
	const PINNED_W = 34;

	const pinnedTabs = $derived(col.tabs.filter((t) => t.pinned));
	const regularTabs = $derived(col.tabs.filter((t) => !t.pinned));
	const regularTabWidth = $derived.by(() => {
		const count = regularTabs.length;
		if (count === 0 || colWidth === null) return TAB_MAX_W;
		const chromePad = 12 + (col.isTabLocked ? 28 : 0);
		const pinnedUsed = pinnedTabs.length > 0 ? pinnedTabs.length * (PINNED_W + 3) + 10 : 0;
		const avail = Math.max(TAB_MIN_W, colWidth - chromePad - pinnedUsed - (count - 1) * 3);
		return Math.max(TAB_MIN_W, Math.min(TAB_MAX_W, Math.floor(avail / count)));
	});
	const tabsReachRightEdge = $derived.by(() => {
		if (colWidth === null || col.isTabLocked) return false;
		const chromePad = 12;
		const pinnedUsed = pinnedTabs.length > 0 ? pinnedTabs.length * (PINNED_W + 2) - 2 : 0;
		const regCount = regularTabs.length;
		const regUsed = regCount > 0 ? regCount * regularTabWidth + (regCount - 1) * 3 : 0;
		const sepUsed = pinnedTabs.length > 0 && regCount > 0 ? 11 : 0;
		const used = pinnedUsed + sepUsed + regUsed;
		return colWidth - chromePad - used <= 16;
	});
	const activeTargetId = $derived(col.activeWindowId ?? col.tabs[0]?.id);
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
	let scrollWidget: any = null;
	let stripWidget: any = null;
	let lastWheelAt = 0;

	let hoveredTabId: number | null = null;
	let previewTabId = $state<number | null>(null);
	let openMenuTabId = $state<number | null>(null);
	let draggingTabId = $state<number | null>(null);
	let tearOffTabId = $state<number | null>(null);

	let previewShowTimer: ReturnType<typeof setTimeout> | null = null;
	let previewHideTimer: ReturnType<typeof setTimeout> | null = null;
	let menuLeaveTimer: ReturnType<typeof setTimeout> | null = null;

	const attachChromeWindow = setup((win: any) => {
		applyA11yToWindow(win);
	});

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

	const attachPreviewPopAnim = animatePopover({ openDurationMs: 110, closeDurationMs: 0 });
	const attachPreviewPopover = setup((widget: any) => {
		const yOff = cfg.edge === 'bottom' ? -6 : 6;
		try {
			widget?.set_offset?.(0, yOff);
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

	function getSlotBoundsInStrip(id: number): { x: number; w: number } | null {
		try {
			const strip = stripWidget;
			const slot = tabSlotWidgets.get(id);
			if (!strip || !slot || typeof slot.compute_bounds !== 'function') return null;
			const res = slot.compute_bounds(strip);
			const ok = Array.isArray(res) ? Boolean(res[0]) : false;
			const rect = Array.isArray(res) ? res[1] : null;
			if (!ok || !rect) return null;
			const x = Number(rect.origin?.x ?? rect.get_x?.() ?? 0);
			const w = Number(rect.size?.width ?? rect.get_width?.() ?? 0);
			if (!Number.isFinite(x) || !Number.isFinite(w) || w <= 0) return null;
			return { x, w };
		} catch {
			return null;
		}
	}

	$effect(() => {
		const targetId = col.activeWindowId;
		void col.tabs.length;
		if (targetId == null) return;
		const tid = setTimeout(() => {
			try {
				const scroller = scrollWidget;
				if (!scroller) return;
				const hadj = scroller.get_hadjustment?.();
				if (!hadj) return;
				const upper = Number(hadj.get_upper?.() ?? 0);
				const page = Number(hadj.get_page_size?.() ?? 0);
				if (!Number.isFinite(upper) || !Number.isFinite(page) || upper <= page + 1) return;

				const bounds = getSlotBoundsInStrip(targetId);
				if (!bounds) return;

				const cur = Number(hadj.get_value?.() ?? 0);
				if (!Number.isFinite(cur)) return;

				const maxVal = Math.max(0, upper - page);
				if (bounds.x < cur + 8) {
					hadj.set_value?.(Math.max(0, Math.min(maxVal, bounds.x - 8)));
				} else if (bounds.x + bounds.w > cur + page - 8) {
					hadj.set_value?.(Math.max(0, Math.min(maxVal, bounds.x + bounds.w - page + 8)));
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
			tabSlotWidgets.clear();
			scrollWidget = null;
			stripWidget = null;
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
		if (key === 'ArrowLeft' || key === 'ArrowRight') {
			const tabs = col.tabs;
			if (tabs.length < 2) return false;
			const curIdx = tabs.findIndex((t) => t.id === tab.id);
			if (curIdx < 0) return false;
			const step = key === 'ArrowRight' ? 1 : -1;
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
					if (tabId !== col.activeWindowId) {
						void wm.focusWindow(tabId);
					}
				},
				onMove: (dx, dy) => {
					if (handedOffDrag) return;
					const group = isPinnedGroup ? pinnedTabs : regularTabs;
					const currentIdx = group.findIndex((t) => t.id === tabId);
					const step = isPinnedGroup ? PINNED_W + 2 : regularTabWidth + 3;
					const totalDx =
						startIdx >= 0 && currentIdx >= 0 ? dx + (currentIdx - startIdx) * step : dx;

					if (!didDrag && Math.hypot(totalDx, dy) < 8) return;

					didDrag = true;
					draggingTabId = tabId;

					const vDelta = cfg.edge === 'bottom' ? -dy : dy;
					if (col.tabs.length > 1 && vDelta > 42 && vDelta > Math.abs(totalDx) * 1.4) {
						tearOff = true;
						if (typeof wm.startTabDrag === 'function') {
							handedOffDrag = true;
							draggingTabId = null;
							tearOffTabId = null;
							void wm.startTabDrag(tabId);
							return;
						}
						tearOffTabId = tabId;
						return;
					}
					if (tearOffTabId !== null) tearOffTabId = null;
					tearOff = false;

					const now = Date.now();
					if (group.length <= 1 || startIdx < 0 || currentIdx < 0 || now - lastSwapAt < 110) {
						return;
					}

					const targetIdx = Math.max(
						0,
						Math.min(group.length - 1, startIdx + Math.round(totalDx / step))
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
</script>

{#snippet renderTab(tab: WmColumnTab, compactPinned: boolean, isFirst: boolean, isLastEdge: boolean)}
	{@const isActive = tab.id === col.activeWindowId}
	{@const isFocused = tab.focused}
	{@const tabIndex = tabIndexById.get(tab.id) ?? 0}
	{@const winTarget = { id: tab.id, title: tab.title, appId: tab.appId }}
	{@const winDecor = resolveWindowDecoration(winTarget)}
	{@const resolvedIcon =
		cfg.showIcons || compactPinned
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

	<box
		class="tab-slot"
		orientation="horizontal"
		spacing={0}
		hexpand={false}
		valign="fill"
		{@attach getTabSlotAttach(tab.id)}
	>
		<overlay class="tab-pill-overlay" hexpand={false} valign="fill">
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
					position={cfg.edge === 'bottom' ? 'top' : 'bottom'}
					onpointerenter={cancelPreviewHide}
					onpointerleave={() => schedulePreviewHide(tab.id)}
					{@attach attachPreviewPopAnim}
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
								{#if tabAudio || tab.pinned || tab.urgent}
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
										{#if tab.urgent}
											<box class="tab-preview-chip urgent" valign="center">
												<MatIcon name="priority_high" size={11} />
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
						'pinned-compact': compactPinned,
						first: isFirst,
						'last-edge': isLastEdge,
						active: isActive,
						focused: isFocused,
						'has-theme-color': Boolean(themeAccent),
						urgent: tab.urgent,
						pinned: tab.pinned,
						dragging: isDragging,
						'tear-off': isTearOff
					}
				]}
				orientation="horizontal"
				spacing={2}
				width-request={compactPinned ? PINNED_W : regularTabWidth}
				hexpand={false}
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
						? 'Release to expel into new column'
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
					{@attach getMenuTrigger(tab.id)}
				>

					{#if compactPinned}
						<overlay class="tab-pinned-icon-box" halign="center" valign="center">
							{#if winDecor.loading}
								<MatIcon name="progress_activity" size={13} class="tab-loading-icon shell-spin" />
							{:else if resolvedIcon?.kind === 'file'}
								<CoverImage file={resolvedIcon.value} width={16} height={16} radius={4} />
							{:else if resolvedIcon?.kind === 'name'}
								<image class="tab-icon" icon-name={resolvedIcon.value} pixel-size={15} halign="center" valign="center" />
							{:else}
								<MatIcon name={resolvedIcon?.value ?? 'web_asset'} size={14} class="tab-icon-glyph" />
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
							<box type="overlay" class="tab-pin-dot" halign="end" valign="end" can-target={false} />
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
									<CoverImage file={resolvedIcon.value} width={16} height={16} radius={4} />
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

				{#if !compactPinned}
					{#if isTearOff}
						<MatIcon name="open_in_new" size={12} class="tab-tearoff-icon" />
					{/if}
					{#if tabAudio && canToggleAudio}
						<button
							class={['tab-audio-btn', { muted: tabAudio.muted }]}
							width-request={24}
							height-request={24}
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
							width-request={22}
							height-request={22}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable={true}
							tooltip="Close tab (Middle-click)"
							aria-label={`Close ${fullTitle}`}
							onclick={() => void wm.closeWindow(tab.id)}
						>
							<MatIcon name="close" size={12} />
						</button>
					{/if}
				{/if}
			</box>

			{#if themeAccent}
				<gsk-canvas
					type="overlay"
					class={['tab-theme-bar', { compact: compactPinned }]}
					height-request={3}
					halign="fill"
					valign={cfg.edge === 'bottom' ? 'end' : 'start'}
					can-target={false}
					{@attach attachThemeBarSwatch(themeAccent)}
				/>
			{/if}
		</overlay>
	</box>
{/snippet}

<window
	class="shell-column-chrome-window"
	title={chromeTitle}
	decorated={false}
	resizable={colWidth === null}
	default-width={colWidth ?? undefined}
	default-height={cfg.height}
	oncloserequest={() => true}
	{@attach attachChromeWindow}
>
	<box
		class={[
			'shell-surface-chrome',
			'tab-chrome-shell',
			`edge-${cfg.edge}`,
			{
				docked: cfg.gap === 0,
				focused: col.isFocusedColumn,
				unfocused: !col.isFocusedColumn,
				locked: col.isTabLocked,
				'dragging-active': draggingTabId !== null,
				'tear-off-active': tearOffTabId !== null
			}
		]}
		orientation="horizontal"
		spacing={4}
		width-request={colWidth ?? -1}
		height-request={cfg.height}
		hexpand={true}
		valign="fill"
		onwheel={handleWheel}
		onpointerleave={() => schedulePreviewHide()}
	>
		<scrolledwindow
			class="tab-strip-scroll"
			hscrollbar-policy="external"
			vscrollbar-policy="never"
			hexpand={true}
			valign="fill"
			min-content-width={0}
			propagate-natural-width={false}
			propagate-natural-height={false}
			{@attach attachScroll}
		>
			<box
				class="tab-strip"
				orientation="horizontal"
				spacing={2}
				hexpand={true}
				valign="fill"
				{@attach attachStrip}
			>
				{#if pinnedTabs.length > 0}
					<box
						class="tab-strip-pinned"
						orientation="horizontal"
						spacing={2}
						hexpand={false}
						valign="fill"
					>
						{#each pinnedTabs as tab, pIdx (tab.id)}
							{@render renderTab(
								tab,
								true,
								pIdx === 0,
								regularTabs.length === 0 && pIdx === pinnedTabs.length - 1 && tabsReachRightEdge
							)}
						{/each}
					</box>
					{#if regularTabs.length > 0}
						<box class="tab-pinned-sep" hexpand={false} can-target={false} valign="center" />
					{/if}
				{/if}

				{#if regularTabs.length > 0}
					<box
						class="tab-strip-regular"
						orientation="horizontal"
						spacing={3}
						homogeneous={false}
						hexpand={false}
						valign="fill"
					>
						{#each regularTabs as tab, rIdx (tab.id)}
							{@render renderTab(
								tab,
								false,
								pinnedTabs.length === 0 && rIdx === 0,
								rIdx === regularTabs.length - 1 && tabsReachRightEdge
							)}
						{/each}
					</box>
				{/if}
			</box>
		</scrolledwindow>

		{#if col.isTabLocked}
			<button
				class="tab-action-btn locked"
				width-request={24}
				height-request={24}
				hexpand={false}
				vexpand={false}
				valign="center"
				focusable={true}
				tooltip="Column stacking locked (click to unlock)"
				aria-label="Unlock column auto-stacking"
				aria-pressed={true}
				onclick={activateColumnLock}
			>
				<MatIcon name="lock" size={13} />
			</button>
		{/if}
	</box>
</window>
