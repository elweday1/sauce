<script lang="ts">
	import {
		applyA11yToWindow,
		ContextMenu,
		contextMenuTrigger,
		LiveThumbFrame,
		MatIcon,
		type ContextMenuApi,
		type WmBusClient,
		type WmColumnInfo,
		type WmColumnTab
	} from '#ui';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { AudioContract, WindowThumbsContract } from './deps.types.ts';
	import {
		buildColumnMenuItems,
		buildTabMenuItems,
		findTabAudioStream,
		formatTabSubtitle,
		formatTabTitle,
		resolveTabIcon,
		type TabBarConfig
	} from './tab-helpers.ts';

	interface TabDragState {
		tabId: number;
		startX: number | null;
		startY: number | null;
		lastStepX: number | null;
		didDrag: boolean;
		tearOff: boolean;
	}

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
	const pinnedTabs = $derived(col.tabs.filter((t) => t.pinned));
	const regularTabs = $derived(col.tabs.filter((t) => !t.pinned));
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
	let colMenuApi: ContextMenuApi | null = null;
	let scrollWidget: any = null;
	let stripWidget: any = null;
	let lastWheelAt = 0;

	let hoveredTabId = $state<number | null>(null);
	let previewTabId = $state<number | null>(null);
	let draggingTabId = $state<number | null>(null);
	let tearOffTabId = $state<number | null>(null);
	let dragState: TabDragState | null = null;
	let suppressClickTabId: number | null = null;

	let previewShowTimer: ReturnType<typeof setTimeout> | null = null;
	let previewHideTimer: ReturnType<typeof setTimeout> | null = null;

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

	const attachPreviewPopAnim = animatePopover({ openDurationMs: 145, closeDurationMs: 95 });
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
		if (!cfg.showPreviews || !thumbs || draggingTabId !== null || isActive) {
			if (previewShowTimer !== null) {
				clearTimeout(previewShowTimer);
				previewShowTimer = null;
			}
			if (isActive) previewTabId = null;
			return;
		}
		thumbs.requestCaptureWindow(tab.id);
		if (previewTabId !== null) {
			if (previewTabId !== tab.id) previewTabId = tab.id;
			return;
		}
		if (previewShowTimer !== null) {
			clearTimeout(previewShowTimer);
		}
		previewShowTimer = setTimeout(() => {
			previewShowTimer = null;
			if (draggingTabId === null && hoveredTabId === tab.id) {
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
		if (previewTabId !== null && (!activeIds.has(previewTabId) || previewTabId === col.activeWindowId)) {
			closePreview();
		}
	});

	$effect(() => {
		const targetId = col.activeWindowId;
		void col.tabs.length;
		if (targetId == null) return;
		const tid = setTimeout(() => {
			try {
				const scroller = scrollWidget;
				const strip = stripWidget;
				const activeWidget = tabSlotWidgets.get(targetId);
				if (!scroller || !strip || !activeWidget || typeof activeWidget.compute_bounds !== 'function') {
					return;
				}
				const hadj = scroller.get_hadjustment?.();
				if (!hadj) return;
				const upper = Number(hadj.get_upper?.() ?? 0);
				const page = Number(hadj.get_page_size?.() ?? 0);
				if (!Number.isFinite(upper) || !Number.isFinite(page) || upper <= page + 1) return;

				const res = activeWidget.compute_bounds(strip);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const rect = Array.isArray(res) ? res[1] : null;
				if (!ok || !rect) return;

				const x = Number(rect.origin?.x ?? rect.get_x?.() ?? 0);
				const w = Number(rect.size?.width ?? rect.get_width?.() ?? 0);
				const cur = Number(hadj.get_value?.() ?? 0);
				if (!Number.isFinite(x) || !Number.isFinite(w) || !Number.isFinite(cur)) return;

				const maxVal = Math.max(0, upper - page);
				if (x < cur + 8) {
					hadj.set_value?.(Math.max(0, Math.min(maxVal, x - 8)));
				} else if (x + w > cur + page - 8) {
					hadj.set_value?.(Math.max(0, Math.min(maxVal, x + w - page + 8)));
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
			menuTriggerCache.clear();
			menuApis.clear();
			tabSlotAttachCache.clear();
			tabSlotWidgets.clear();
			scrollWidget = null;
			stripWidget = null;
			colMenuApi = null;
			dragState = null;
		};
	});

	function getMenuTrigger(tabId: number): ReturnType<typeof contextMenuTrigger> {
		let trigger = menuTriggerCache.get(tabId);
		if (!trigger) {
			trigger = contextMenuTrigger(() => {
				closePreview();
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

		const curIdx = tabs.findIndex((t) => t.id === col.activeWindowId);
		const baseIdx = curIdx >= 0 ? curIdx : 0;
		const step = delta > 0 ? 1 : -1;
		const nextIdx = (baseIdx + step + tabs.length) % tabs.length;
		const target = tabs[nextIdx];
		if (target) {
			void wm.focusWindow(target.id);
		}
	}

	function handleTabPointerDown(tab: WmColumnTab, e: { button?: number }): void {
		if (e.button !== 0) return;
		closePreview();
		dragState = {
			tabId: tab.id,
			startX: null,
			startY: null,
			lastStepX: null,
			didDrag: false,
			tearOff: false
		};
	}

	function handleTabPointerUp(tab: WmColumnTab, e: { button?: number }): void {
		if (e.button === 1 && !tab.pinned) {
			closePreview();
			void wm.closeWindow(tab.id);
		}
	}

	function handleChromePointerMove(e: { offsetX?: number; offsetY?: number; buttons?: number }): void {
		if (!dragState) return;
		if (typeof e.buttons === 'number' && (e.buttons & 1) === 0) {
			dragState = null;
			draggingTabId = null;
			tearOffTabId = null;
			return;
		}
		const x = Number(e.offsetX ?? 0);
		const y = Number(e.offsetY ?? 0);
		if (dragState.startX === null || dragState.startY === null || dragState.lastStepX === null) {
			dragState.startX = x;
			dragState.startY = y;
			dragState.lastStepX = x;
			return;
		}

		const vDelta = cfg.edge === 'bottom' ? dragState.startY - y : y - dragState.startY;
		if (col.tabs.length > 1 && vDelta > 38) {
			dragState.tearOff = true;
			dragState.didDrag = true;
			tearOffTabId = dragState.tabId;
			draggingTabId = dragState.tabId;
			return;
		}

		if (tearOffTabId !== null) tearOffTabId = null;
		dragState.tearOff = false;

		if (col.tabs.length > 1 && Math.abs(x - dragState.lastStepX) >= 38) {
			const dir = x > dragState.lastStepX ? 1 : -1;
			dragState.didDrag = true;
			draggingTabId = dragState.tabId;
			dragState.lastStepX = x;
			void (dir > 0 ? wm.moveTabRight(dragState.tabId) : wm.moveTabLeft(dragState.tabId));
		}
	}

	function finishTabDrag(e: { button?: number }): void {
		if (!dragState) return;
		if (e.button !== undefined && e.button !== 0) return;
		const finished = dragState;
		dragState = null;
		draggingTabId = null;
		tearOffTabId = null;

		if (finished.tearOff && col.tabs.length > 1) {
			suppressClickTabId = finished.tabId;
			void wm.expelWindow(finished.tabId);
		} else if (finished.didDrag) {
			suppressClickTabId = finished.tabId;
			setTimeout(() => {
				if (suppressClickTabId === finished.tabId) {
					suppressClickTabId = null;
				}
			}, 90);
		}
	}

	function activateColumnLock(): void {
		if (activeTargetId !== undefined) {
			void wm.toggleColumnTabLock(activeTargetId);
		}
	}
</script>

{#snippet renderTab(tab: WmColumnTab, compactPinned: boolean, showDivider: boolean)}
	{@const isActive = tab.id === col.activeWindowId}
	{@const isFocused = tab.focused}
	{@const tabIndex = tabIndexById.get(tab.id) ?? 0}
	{@const resolvedIcon = cfg.showIcons || compactPinned ? resolveTabIcon(tab) : null}
	{@const tabAudio = findTabAudioStream(tab, col.tabs, audio)}
	{@const displayTitle = formatTabTitle(tab)}
	{@const subtitle = formatTabSubtitle(tab)}
	{@const fullTitle = tab.title || subtitle || 'Untitled window'}
	{@const isDragging = draggingTabId === tab.id}
	{@const isTearOff = tearOffTabId === tab.id}
	{@const showPreview = cfg.showPreviews && thumbs !== null && previewTabId === tab.id && !draggingTabId}

	<box
		class="tab-slot"
		orientation="horizontal"
		spacing={0}
		hexpand={!compactPinned}
		valign="fill"
		{@attach getTabSlotAttach(tab.id)}
	>
		{#if !compactPinned && showDivider}
			<box
				class={['tab-divider', { hidden: isActive || hoveredTabId === tab.id }]}
				hexpand={false}
				can-target={false}
				valign="center"
			/>
		{/if}

		<overlay class="tab-pill-overlay" hexpand={!compactPinned} valign="fill">
			{#if showPreview}
				{@const thumbTex = thumbs?.getThumbTexture(tab) ?? null}
				{@const thumbFallback = resolvedIcon?.kind === 'mat' ? resolvedIcon.value : 'web_asset'}
				{@const thumbIconName =
					resolvedIcon?.kind === 'name' || resolvedIcon?.kind === 'file' ? resolvedIcon.value : null}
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
								{subtitle}{tabAudio ? (tabAudio.muted ? ' · Muted' : ' · Playing') : ''}
							</label>
						</box>
					</box>
				</popover>
			{/if}

			<box
				class={[
					'tab-pill',
					{
						'pinned-compact': compactPinned,
						active: isActive,
						focused: isFocused,
						urgent: tab.urgent,
						pinned: tab.pinned,
						dragging: isDragging,
						'tear-off': isTearOff
					}
				]}
				orientation="horizontal"
				spacing={2}
				width-request={compactPinned ? 34 : undefined}
				hexpand={!compactPinned}
				valign="fill"
			>
				<button
					class="tab-main-btn"
					hexpand={!compactPinned}
					valign="fill"
					focusable={false}
					tooltip={isTearOff
						? 'Release to expel into new column'
						: fullTitle !== displayTitle
							? `${fullTitle}\n(${subtitle})`
							: fullTitle}
					aria-label={fullTitle}
					aria-current={isActive ? 'true' : undefined}
					onpointerenter={() => handleTabPointerEnter(tab, isActive)}
					onpointerleave={() => handleTabPointerLeave(tab.id)}
					onpointerdown={(e: { button?: number }) => handleTabPointerDown(tab, e)}
					onpointerup={(e: { button?: number }) => handleTabPointerUp(tab, e)}
					onclick={() => {
						if (suppressClickTabId === tab.id) {
							suppressClickTabId = null;
							return;
						}
						void wm.focusWindow(tab.id);
					}}
					{@attach getMenuTrigger(tab.id)}
				>
					<ContextMenu
						items={() => buildTabMenuItems(wm, col, tab, tabIndex, tabAudio, audio)}
						minWidth={218}
						label={`Tab actions for ${fullTitle}`}
						onbind={(api) => {
							if (api) menuApis.set(tab.id, api);
							else menuApis.delete(tab.id);
						}}
					/>

					{#if compactPinned}
						<overlay class="tab-pinned-icon-box" halign="center" valign="center">
							{#if resolvedIcon?.kind === 'file'}
								<image class="tab-icon" file={resolvedIcon.value} pixel-size={15} halign="center" valign="center" />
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
							{#if resolvedIcon}
								{#if resolvedIcon.kind === 'file'}
									<image class="tab-icon" file={resolvedIcon.value} pixel-size={15} valign="center" />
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
						</box>
					{/if}
				</button>

				{#if !compactPinned}
					{#if tabAudio && audio}
						<button
							class={['tab-audio-btn', { muted: tabAudio.muted }]}
							width-request={20}
							height-request={20}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable={false}
							tooltip={tabAudio.muted ? `Unmute ${displayTitle}` : `Mute ${displayTitle}`}
							aria-label={tabAudio.muted ? `Unmute ${displayTitle}` : `Mute ${displayTitle}`}
							onclick={() => void audio.toggleStreamMute(tabAudio.id)}
						>
							<MatIcon name={tabAudio.muted ? 'volume_off' : 'volume_up'} size={12} />
						</button>
					{/if}

					{#if cfg.showCloseButton && (col.tabs.length <= 6 || isActive)}
						<button
							class="tab-close-btn"
							width-request={18}
							height-request={18}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable={false}
							tooltip="Close tab (Middle-click)"
							aria-label={`Close ${fullTitle}`}
							onclick={() => void wm.closeWindow(tab.id)}
						>
							<MatIcon name="close" size={12} />
						</button>
					{/if}
				{/if}
			</box>

			{#if isActive}
				<box
					type="overlay"
					class={['tab-accent-bar', { focused: col.isFocusedColumn }]}
					halign="fill"
					valign={cfg.edge === 'bottom' ? 'start' : 'end'}
					can-target={false}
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
			'blur-target',
			'blur-r-bar',
			'tab-chrome-shell',
			`edge-${cfg.edge}`,
			{
				focused: col.isFocusedColumn,
				unfocused: !col.isFocusedColumn,
				locked: col.isTabLocked,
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
		onpointermove={handleChromePointerMove}
		onpointerup={finishTabDrag}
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
						{#each pinnedTabs as tab (tab.id)}
							{@render renderTab(tab, true, false)}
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
						spacing={0}
						homogeneous={true}
						hexpand={true}
						valign="fill"
					>
						{#each regularTabs as tab, rIdx (tab.id)}
							{@const prevTab = rIdx > 0 ? regularTabs[rIdx - 1] : null}
							{@const showDivider =
								prevTab !== null &&
								prevTab.id !== col.activeWindowId &&
								hoveredTabId !== prevTab.id}
							{@render renderTab(tab, false, showDivider)}
						{/each}
					</box>
				{/if}
			</box>
		</scrolledwindow>

		{#if cfg.showColumnActions}
			<box class="tab-actions-sep" hexpand={false} can-target={false} valign="center" />
			<box class="tab-actions-group" orientation="horizontal" spacing={2} hexpand={false} halign="end" valign="center">
				{#if col.isTabLocked}
					<button
						class="tab-action-btn locked"
						width-request={24}
						height-request={24}
						hexpand={false}
						vexpand={false}
						valign="center"
						focusable={false}
						tooltip="Column stacking locked (click to unlock)"
						aria-label="Unlock column auto-stacking"
						aria-pressed={true}
						onclick={activateColumnLock}
					>
						<MatIcon name="lock" size={13} />
					</button>
				{/if}

				<button
					class="tab-action-btn"
					width-request={24}
					height-request={24}
					hexpand={false}
					vexpand={false}
					valign="center"
					focusable={false}
					tooltip="Absorb window to the right into tabs"
					aria-label="Absorb window to the right into tabs"
					onclick={() => activeTargetId !== undefined && void wm.consumeWindowIntoColumn(activeTargetId)}
				>
					<MatIcon name="add" size={14} />
				</button>

				<button
					class="tab-action-btn"
					width-request={24}
					height-request={24}
					hexpand={false}
					vexpand={false}
					valign="center"
					focusable={false}
					tooltip="Cycle column width (Right-click: Maximize)"
					aria-label="Cycle column width"
					onclick={() => activeTargetId !== undefined && void wm.switchPresetColumnWidth(activeTargetId)}
					onrightclick={() => activeTargetId !== undefined && void wm.maximizeColumn(activeTargetId)}
				>
					<MatIcon name="aspect_ratio" size={13} />
				</button>

				<button
					class="tab-action-btn tab-menu-btn"
					height-request={24}
					hexpand={false}
					vexpand={false}
					valign="center"
					focusable={false}
					tooltip="Column actions"
					aria-label="Column actions"
					onclick={() => colMenuApi?.open()}
				>
					<ContextMenu
						items={() => buildColumnMenuItems(wm, col)}
						minWidth={224}
						label="Column actions"
						onbind={(api) => (colMenuApi = api)}
					/>
					<box spacing={3} hexpand={false} halign="center" valign="center">
						{#if col.tabs.length >= 4}
							<label class="tab-count-chip shell-num" hexpand={false}>{col.tabs.length}</label>
						{/if}
						<MatIcon name="more_horiz" size={14} />
					</box>
				</button>
			</box>
		{:else if col.tabs.length > 1 || col.isTabLocked}
			<button
				class={['tab-action-btn', { locked: col.isTabLocked }]}
				width-request={24}
				height-request={24}
				hexpand={false}
				vexpand={false}
				valign="center"
				focusable={false}
				tooltip={col.isTabLocked ? 'Unlock column auto-stacking' : 'Lock column auto-stacking'}
				aria-label={col.isTabLocked ? 'Unlock column auto-stacking' : 'Lock column auto-stacking'}
				aria-pressed={col.isTabLocked}
				onclick={activateColumnLock}
			>
				<MatIcon name={col.isTabLocked ? 'lock' : 'lock_open'} size={13} />
			</button>
		{/if}
	</box>
</window>
