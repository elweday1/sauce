<script lang="ts">
	/**
	 * Uniform Workspaces & Window Dock Bar Pill (`src/modules/applets/workspaces/WorkspacesPill.svelte`).
	 *
	 * - Per-monitor workspace chips + grouped app chips with count & floating indicators.
	 * - Non-color-only urgency badge (icon + text + distinct border).
	 * - Scroll wheel + horizontal touch swipe workspace switching.
	 * - Accessible Overview toggle button when `compositor.overview` is present.
	 * - Lazy `ContextMenu` + `contextMenuTrigger` (right-click & touch `longPress`) on windows/groups/workspaces.
	 * - 100% semantic `<button>` controls (ZERO `<box onclick>`).
	 */
	import { onDestroy } from 'svelte';
	import type { CompositorContract, WindowInfo, WorkspaceId, WorkspaceInfo } from './deps.types.ts';
	import { focusTrap } from '#ui/a11y';
	import { swipe } from '#ui/gestures';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext, ServiceKey } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		createWmBusClient,
		getSharedWmBusClient,
		MatIcon,
		truncate,
		type ContextMenuApi,
		type WmBusClient
	} from '#ui';
	import {
		buildDockMenuItems,
		buildGroupMenuItems,
		buildWindowMenuItems,
		buildWorkspaceMenuItems,
		filterWorkspacesForOutput,
		focusAdjacentWorkspace,
		getWorkspacesContext,
		groupWorkspaceWindows,
		pickCycledGroupWindow,
		resolveGroupDisplay,
		resolveWorkspacesOptions,
		selectSmartWorkspaces,
		type AppDisplayInfo,
		type AppWindowGroup,
		type WorkspacesConfig
	} from './index.ts';
	import WorkspacesPanel from './WorkspacesPanel.svelte';

	interface PopoverWidgetLike {
		popup?(): void;
		popdown?(): void;
	}

	let {
		ctx,
		host,
		config,
		output = null,
		monitorConnector = null,
		orientation = 'horizontal',
		active = false,
		compositor: compositorProp = null,
		onOpenPanel,
		onTogglePanel
	}: {
		ctx?: ModuleContext<WorkspacesConfig> | null;
		host?: { registry?: { useOptional<T>(token: ServiceKey): T | undefined } } | null;
		config?: Partial<WorkspacesConfig>;
		output?: string | null;
		monitorConnector?: string | null;
		orientation?: 'horizontal' | 'vertical';
		active?: boolean;
		compositor?: CompositorContract | null;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
	} = $props();

	let cfgRev = $state(0);
	const ownCtx = $derived(getWorkspacesContext());
	const resolvedCtx = $derived(ctx ?? ownCtx);
	const baseConfig = $derived(
		ownCtx?.config ?? (resolvedCtx?.id?.endsWith('workspaces') ? resolvedCtx.config : undefined)
	);
	const opts = $derived.by(() => {
		void cfgRev;
		return resolveWorkspacesOptions(baseConfig, config);
	});
	const effectiveOutput = $derived(output ?? monitorConnector);
	const isVertical = $derived(orientation === 'vertical');

	const directCompositor = $derived(
		compositorProp ??
			ownCtx?.useOptional?.<CompositorContract>('compositor') ??
			resolvedCtx?.useOptional?.<CompositorContract>('compositor') ??
			host?.registry?.useOptional<CompositorContract>('compositor') ??
			null
	);

	let fallbackWmBus = $state<WmBusClient | null>(null);
	$effect(() => {
		const c = resolvedCtx;
		if (directCompositor || !c) {
			fallbackWmBus = null;
			return;
		}
		if (c.scope) {
			fallbackWmBus = getSharedWmBusClient(c) ?? null;
			return;
		}
		const client = createWmBusClient(c);
		fallbackWmBus = client;
		return () => {
			client.dispose();
			if (fallbackWmBus === client) fallbackWmBus = null;
		};
	});

	const compositor = $derived(
		directCompositor ?? (fallbackWmBus as unknown as CompositorContract | null)
	);
	const delegateToggle = $derived(onTogglePanel ?? onOpenPanel);

	let popOpen = $state(false);
	let popoverWidget: PopoverWidgetLike | null = null;
	let dockCtxMenu: ContextMenuApi | null = null;
	const wsCtxMenus = new Map<string, ContextMenuApi>();
	const groupCtxMenus = new Map<string, ContextMenuApi>();

	const isPanelOpen = $derived(Boolean(active || popOpen));

	function fire(promise: Promise<unknown> | undefined): void {
		void promise?.catch(() => {});
	}

	$effect(() => {
		const c = ownCtx ?? resolvedCtx;
		if (!c || typeof c.on !== 'function') return;
		const offSetting = c.on('host:setting-changed', (ev: { moduleId?: string }) => {
			if (ev?.moduleId === 'workspaces' || ev?.moduleId === 'applets/workspaces' || ev?.moduleId === c.id) {
				cfgRev++;
			}
		});
		const offClose = c.on('surface:close-all', () => {
			closePopover();
			dockCtxMenu?.close();
			for (const menu of wsCtxMenus.values()) menu.close();
			for (const menu of groupCtxMenus.values()) menu.close();
		});
		return () => {
			offSetting();
			offClose();
		};
	});

	const workspaces = $derived.by<WorkspaceInfo[]>(() => {
		if (!compositor) return [];
		const list = filterWorkspacesForOutput(compositor.workspaces, effectiveOutput);
		if (list.length > 0) return list;
		return [
			{
				id: 1,
				idx: 1,
				name: null,
				output: effectiveOutput ?? null,
				active: true,
				focused: true,
				urgent: false,
				windowCount: 0
			}
		];
	});

	const smart = $derived(
		selectSmartWorkspaces(
			workspaces,
			compositor?.windows ?? [],
			opts.maxVisible,
			opts.showEmpty
		)
	);

	const windowsByWs = $derived.by(() => {
		const map = new Map<WorkspaceId, WindowInfo[]>();
		for (const w of compositor?.windows ?? []) {
			if (w.workspaceId === null) continue;
			const list = map.get(w.workspaceId);
			if (list) list.push(w);
			else map.set(w.workspaceId, [w]);
		}
		return map;
	});

	const visibleEntries = $derived(
		smart.visible.map((ws) => {
			const wsWindows = windowsByWs.get(ws.id) ?? [];
			const groups = groupWorkspaceWindows(wsWindows);
			const hasUrgent = ws.urgent || wsWindows.some((w) => w.urgent);
			return { ws, wsWindows, groups, hasUrgent };
		})
	);

	const wsMenuAttachCache = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	const groupMenuAttachCache = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	const attachDockMenu = contextMenuTrigger(() => dockCtxMenu);
	const attachPopoverAnim = animatePopover();
	const attachPopoverFocusTrap = focusTrap({
		autoFocus: true,
		restoreFocus: true,
		active: () => popOpen,
		onEscape: () => closePopover()
	});
	const attachWsSwipe = swipe({
		minVelocity: 160,
		onSwipe: (ev) => {
			if (!compositor) return;
			if (ev.direction === 'left' || (isVertical && ev.direction === 'up')) {
				focusAdjacentWorkspace(compositor, workspaces, 1);
			} else if (ev.direction === 'right' || (isVertical && ev.direction === 'down')) {
				focusAdjacentWorkspace(compositor, workspaces, -1);
			}
		}
	});

	onDestroy(() => {
		wsMenuAttachCache.clear();
		groupMenuAttachCache.clear();
		wsCtxMenus.clear();
		groupCtxMenus.clear();
		dockCtxMenu = null;
		popoverWidget = null;
	});

	function getWsMenuTrigger(wsKey: string) {
		let fn = wsMenuAttachCache.get(wsKey);
		if (!fn) {
			fn = contextMenuTrigger(() => wsCtxMenus.get(wsKey));
			wsMenuAttachCache.set(wsKey, fn);
		}
		return fn;
	}

	function getGroupMenuTrigger(menuKey: string) {
		let fn = groupMenuAttachCache.get(menuKey);
		if (!fn) {
			fn = contextMenuTrigger(() => groupCtxMenus.get(menuKey));
			groupMenuAttachCache.set(menuKey, fn);
		}
		return fn;
	}

	$effect(() => {
		const activeWsKeys = new Set<string>();
		const activeGroupKeys = new Set<string>();
		for (const e of visibleEntries) {
			activeWsKeys.add(String(e.ws.id));
			for (const g of e.groups) {
				activeGroupKeys.add(`${String(e.ws.id)}:${g.key}`);
			}
		}
		for (const key of groupMenuAttachCache.keys()) {
			if (!activeGroupKeys.has(key)) {
				groupMenuAttachCache.delete(key);
				groupCtxMenus.delete(key);
			}
		}
		for (const wsKey of wsMenuAttachCache.keys()) {
			if (!activeWsKeys.has(wsKey)) {
				wsMenuAttachCache.delete(wsKey);
				wsCtxMenus.delete(wsKey);
			}
		}
	});

	function openPanelOrPopover() {
		if (delegateToggle) {
			delegateToggle();
			return;
		}
		if (popOpen && popoverWidget) {
			popoverWidget.popdown?.();
		} else {
			popOpen = true;
		}
	}

	function closePopover() {
		if (popoverWidget?.popdown) {
			popoverWidget.popdown();
		} else {
			popOpen = false;
		}
	}

	const attachPopover = setup((widget: PopoverWidgetLike) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) {
				widget.popup?.();
			}
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});

	let lastWheelMs = 0;

	function handleDockWheel(e: { deltaY: number; deltaX?: number; preventDefault?: () => void }): void {
		if (!compositor) return;
		const dy = Number(e.deltaY ?? 0);
		const dx = Number(e.deltaX ?? 0);
		const delta = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
		if (delta === 0) return;
		const now = Date.now();
		if (now - lastWheelMs < 140) return;
		lastWheelMs = now;
		e.preventDefault?.();
		focusAdjacentWorkspace(compositor, workspaces, delta > 0 ? 1 : -1);
	}

	function handleChipWheel(
		group: AppWindowGroup,
		e: { deltaY: number; preventDefault: () => void }
	): boolean {
		if (group.count < 2 || e.deltaY === 0 || !compositor) return false;
		lastWheelMs = Date.now();
		e.preventDefault();
		const next = pickCycledGroupWindow(
			group,
			compositor.focusedWindow?.id ?? null,
			e.deltaY > 0 ? 1 : -1
		);
		fire(compositor.focusWindow(next.id));
		return true;
	}

	function handleWorkspaceClick(ws: WorkspaceInfo, isWsActive: boolean): void {
		if (!compositor) return;
		if (isWsActive) {
			openPanelOrPopover();
		} else {
			fire(compositor.focusWorkspace(ws.id));
		}
	}

	function handleGroupClick(group: AppWindowGroup): void {
		if (!compositor) return;
		if (!group.isFocused) {
			fire(compositor.focusWindow(group.primaryWindow.id));
		} else if (group.count > 1) {
			const next = pickCycledGroupWindow(group, compositor.focusedWindow?.id ?? null, 1);
			fire(compositor.focusWindow(next.id));
		} else {
			openPanelOrPopover();
		}
	}

	function formatFocusedAppLabel(group: AppWindowGroup, info?: AppDisplayInfo): string {
		const resolved = info ?? resolveGroupDisplay(group);
		return truncate(resolved.displayName || group.appId || 'Window', 14);
	}

	function chipTooltip(group: AppWindowGroup, ws: WorkspaceInfo, info?: AppDisplayInfo): string {
		const resolved = info ?? resolveGroupDisplay(group);
		const name = resolved.displayName || group.appId || 'Window';
		const urgentTag = group.isUrgent ? ' [URGENT]' : '';
		if (group.count > 1) {
			const titles = group.windows
				.slice(0, 4)
				.map((w) => `• ${truncate(w.title || name, 36)}`)
				.join('\n');
			return `${name} (${group.count} in WS ${ws.idx})${urgentTag}\n${titles}`;
		}
		const w = group.primaryWindow;
		const titlePart = w.title && w.title !== name ? ` — ${w.title}` : '';
		return `${name}${titlePart} (WS ${ws.idx})${urgentTag}`;
	}
</script>

{#if compositor}
	<box
		class="shell-pill ws-track ws-dock ws-applet-dock"
		class:vertical={isVertical}
		orientation={isVertical ? 'vertical' : 'horizontal'}
		spacing={3}
		valign={isVertical ? 'start' : 'center'}
		halign={isVertical ? 'center' : 'start'}
		accessible-role="navigation"
		aria-label="Workspaces and open applications"
		{@attach attachDockMenu}
		{@attach attachWsSwipe}
		onwheel={handleDockWheel}
	>
		<ContextMenu
			label="Workspaces menu"
			items={() => buildDockMenuItems(workspaces, compositor, openPanelOrPopover)}
			onbind={(api) => (dockCtxMenu = api)}
		/>

		{#if popOpen}
			<popover
				{@attach attachPopoverAnim}
				{@attach attachPopover}
				{@attach attachPopoverFocusTrap}
				autohide={true}
				class="shell-popover ws-applet-popover"
				position={isVertical ? 'right' : 'bottom'}
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<WorkspacesPanel
					ctx={resolvedCtx}
					{host}
					{config}
					output={effectiveOutput}
					compositor={directCompositor}
					active={popOpen}
					presentation="popover"
					onClose={closePopover}
				/>
			</popover>
		{/if}

		{#if opts.showOverviewButton && typeof compositor.overview?.toggle === 'function'}
			<button
				class="ws-icon-btn ws-overview-btn"
				class:active={compositor.overview.isOpen}
				valign="center"
				halign="center"
				focusable
				aria-label={compositor.overview.isOpen ? 'Close workspace overview' : 'Open workspace overview'}
				aria-pressed={compositor.overview.isOpen}
				tooltip={compositor.overview.isOpen ? 'Close Overview' : 'Toggle Workspace Overview'}
				onclick={() => fire(compositor.overview?.toggle())}
			>
				<MatIcon name="view_carousel" size={14} />
			</button>
		{/if}

		{#each visibleEntries as entry (entry.ws.id)}
			{@const wsKey = String(entry.ws.id)}
			{@const isWsActive = entry.ws.focused || entry.ws.active}
			{@const isEmpty = entry.groups.length === 0}
			{#if isEmpty}
				<button
					class="ws-empty-btn"
					class:active={isWsActive}
					class:urgent={entry.hasUrgent}
					hexpand={false}
					vexpand={false}
					valign="center"
					halign="center"
					focusable
					aria-label={`Workspace ${entry.ws.idx}${entry.ws.name ? ` ${entry.ws.name}` : ''}, empty${entry.hasUrgent ? ', urgent' : ''}`}
					aria-pressed={isWsActive}
					tooltip={entry.ws.name
						? `Workspace ${entry.ws.idx} (${entry.ws.name}) · Empty`
						: `Workspace ${entry.ws.idx} · Empty`}
					{@attach getWsMenuTrigger(wsKey)}
					onclick={() => handleWorkspaceClick(entry.ws, isWsActive)}
				>
					<ContextMenu
						label={`Workspace ${entry.ws.idx} actions`}
						items={() => buildWorkspaceMenuItems(entry.ws, entry.wsWindows, compositor)}
						onbind={(api) => wsCtxMenus.set(wsKey, api)}
					/>
					<box spacing={3} valign="center" halign="center">
						<label class="ws-idx-label shell-num" class:active={isWsActive}>{entry.ws.idx}</label>
						{#if entry.hasUrgent}
							<MatIcon name="priority_high" size={11} class="shell-danger-icon" />
						{/if}
					</box>
				</button>
			{:else}
				<box
					class="ws-segment"
					class:vertical={isVertical}
					class:active={isWsActive}
					class:urgent={entry.hasUrgent}
					orientation={isVertical ? 'vertical' : 'horizontal'}
					spacing={2}
					valign="center"
					halign="center"
				>
					<button
						class="ws-idx-btn"
						class:active={isWsActive}
						hexpand={false}
						vexpand={false}
						valign="center"
						halign="center"
						focusable
						aria-label={`Workspace ${entry.ws.idx}${entry.ws.name ? ` ${entry.ws.name}` : ''}, ${entry.wsWindows.length} window${entry.wsWindows.length === 1 ? '' : 's'}${entry.hasUrgent ? ', urgent' : ''}`}
						aria-pressed={isWsActive}
						tooltip={entry.ws.name
							? `Workspace ${entry.ws.idx} (${entry.ws.name}) · ${entry.wsWindows.length} window${entry.wsWindows.length === 1 ? '' : 's'}`
							: `Workspace ${entry.ws.idx} · ${entry.wsWindows.length} window${entry.wsWindows.length === 1 ? '' : 's'}`}
						{@attach getWsMenuTrigger(wsKey)}
						onclick={() => handleWorkspaceClick(entry.ws, isWsActive)}
					>
						<ContextMenu
							label={`Workspace ${entry.ws.idx} actions`}
							items={() => buildWorkspaceMenuItems(entry.ws, entry.wsWindows, compositor)}
							onbind={(api) => wsCtxMenus.set(wsKey, api)}
						/>
						<box spacing={2} valign="center" halign="center">
							<label class="ws-idx-label shell-num" class:active={isWsActive}>{entry.ws.idx}</label>
							{#if entry.hasUrgent}
								<MatIcon name="priority_high" size={11} class="shell-danger-icon" />
							{/if}
						</box>
					</button>

					<box
						class="ws-apps-row"
						orientation={isVertical ? 'vertical' : 'horizontal'}
						spacing={2}
						valign="center"
					>

						{#each entry.groups as group (`${wsKey}:${group.key}`)}
							{@const menuKey = `${wsKey}:${group.key}`}
							{@const info = resolveGroupDisplay(group)}
							<button
								class="ws-app-chip"
								class:focused={group.isFocused}
								class:has-label={opts.showFocusedLabel && !isVertical && group.isFocused}
								class:ws-active={isWsActive}
								class:urgent={group.isUrgent}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-label={`${info.displayName}${group.count > 1 ? `, ${group.count} windows` : ''}${group.isFocused ? ', focused' : ''}${group.isUrgent ? ', urgent attention requested' : ''}`}
								aria-pressed={group.isFocused}
								aria-expanded={group.isFocused && group.count === 1 ? isPanelOpen : undefined}
								tooltip={chipTooltip(group, entry.ws, info)}
								onpointerup={(e: { button: number; preventDefault(): void }) => {
									if (e.button === 1 && group.count === 1 && compositor) {
										e.preventDefault();
										fire(compositor.closeWindow(group.primaryWindow.id));
									}
								}}
								onwheel={(e: { deltaY: number; preventDefault(): void }) => handleChipWheel(group, e)}
								{@attach getGroupMenuTrigger(menuKey)}
								onclick={() => handleGroupClick(group)}
							>
								<ContextMenu
									label={`${info.displayName} window actions`}
									items={() =>
										group.count > 1
											? buildGroupMenuItems(group, entry.ws, workspaces, compositor)
											: buildWindowMenuItems(group.primaryWindow, workspaces, compositor)}
									onbind={(api) => groupCtxMenus.set(menuKey, api)}
								/>
								<box spacing={4} valign="center" halign="center">
									<overlay
										width-request={group.count > 1 ? 19 : 16}
										height-request={group.count > 1 ? 18 : 16}
										valign="center"
										halign="center"
									>
										{#if info.iconName}
											{#if info.iconName.startsWith('/')}
												<box
													class="ws-icon-clip"
													overflow="hidden"
													width-request={16}
													height-request={16}
													valign={group.count > 1 ? 'start' : 'center'}
													halign={group.count > 1 ? 'start' : 'center'}
												>
													<image
														file={info.iconName}
														pixel-size={16}
														accessible-role="presentation"
													/>
												</box>
											{:else}
												<image
													icon-name={info.iconName}
													pixel-size={16}
													accessible-role="presentation"
													halign={group.count > 1 ? 'start' : 'center'}
													valign={group.count > 1 ? 'start' : 'center'}
												/>
											{/if}
										{:else}
											<box
												class="ws-monogram"
												width-request={16}
												height-request={16}
												halign={group.count > 1 ? 'start' : 'center'}
												valign={group.count > 1 ? 'start' : 'center'}
											>
												<label class="ws-monogram-lbl" hexpand vexpand halign="center" valign="center">
													{(info.displayName || 'W').slice(0, 1).toUpperCase()}
												</label>
											</box>
										{/if}

									{#if group.count > 1}
										<label
											type="overlay"
											class="ws-count-badge shell-num"
											class:focused={group.isFocused}
											halign="end"
											valign="end"
										>
											{group.count}
										</label>
									{/if}

									{#if group.hasFloating}
										<box
											type="overlay"
											class="ws-float-dot"
											halign="end"
											valign="start"
											accessible-role="presentation"
										/>
									{/if}
								</overlay>

									{#if opts.showFocusedLabel && !isVertical && group.isFocused}
										<label class="ws-focused-app">{formatFocusedAppLabel(group, info)}</label>
									{/if}

									{#if group.isUrgent}
										<box class="ws-urgent-tag" spacing={2} valign="center">
											<MatIcon name="notifications_active" size={12} class="shell-danger-icon" />
											<label class="ws-urgent-text">!</label>
										</box>
									{/if}
								</box>
							</button>
						{/each}
					</box>
				</box>
			{/if}
		{/each}

		{#if smart.hiddenCount > 0}
			<button
				class="ws-empty-btn ws-overflow-btn"
				valign="center"
				focusable
				aria-label={`${smart.hiddenCount} more workspace${smart.hiddenCount === 1 ? '' : 's'}, open all workspaces`}
				aria-expanded={isPanelOpen}
				tooltip={`${smart.hiddenCount} more workspace${smart.hiddenCount === 1 ? '' : 's'}`}
				{@attach attachDockMenu}
				onclick={openPanelOrPopover}
			>
				<label class="ws-idx-label shell-num">+{smart.hiddenCount}</label>
			</button>
		{/if}
	</box>
{/if}
