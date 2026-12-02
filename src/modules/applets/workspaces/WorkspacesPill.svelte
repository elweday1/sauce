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
	import type { CompositorContract, WorkspaceInfo } from '#modules/niri/types';
	import { animatePopover, getGI, setup, SignalScope, swipe } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		truncate,
		type ContextMenuApi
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
		resolveAppDisplay,
		resolveWorkspacesOptions,
		selectSmartWorkspaces,
		type AppWindowGroup,
		type WorkspacesConfig
	} from './index.ts';
	import WorkspacesPanel from './WorkspacesPanel.svelte';

	let {
		ctx,
		host,
		config,
		output = null,
		active = false,
		onOpenPanel,
		onTogglePanel
	}: {
		ctx?: ModuleContext<WorkspacesConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<WorkspacesConfig>;
		output?: string | null;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWorkspacesContext());
	const opts = $derived(resolveWorkspacesOptions(resolvedCtx?.config, config));
	const compositor = $derived<CompositorContract | undefined>(
		resolvedCtx?.useOptional<CompositorContract>('compositor') ?? host?.registry?.useOptional<CompositorContract>('compositor')
	);
	const delegateToggle = $derived(onTogglePanel ?? onOpenPanel);

	let popOpen = $state(false);
	let popoverWidget: any = null;
	let dockCtxMenu: ContextMenuApi | null = null;
	const wsCtxMenus = new Map<string, ContextMenuApi>();
	const groupCtxMenus = new Map<string, ContextMenuApi>();

	const isPanelOpen = $derived(Boolean(active || popOpen));

	const workspaces = $derived.by<WorkspaceInfo[]>(() => {
		if (!compositor) return [];
		const list = filterWorkspacesForOutput(compositor.workspaces, output);
		if (list.length > 0) return list;
		return [
			{
				id: 1,
				idx: 1,
				name: null,
				output: output ?? null,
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

	const visibleEntries = $derived(
		smart.visible.map((ws) => {
			const wsWindows = (compositor?.windows ?? []).filter((w) => w.workspaceId === ws.id);
			const groups = groupWorkspaceWindows(wsWindows);
			const hasUrgent = ws.urgent || wsWindows.some((w) => w.urgent);
			return { ws, wsWindows, groups, hasUrgent };
		})
	);

	const liveGroupByKey = new Map<string, AppWindowGroup>();
	const chipAttachCache = new Map<string, ReturnType<typeof setup>>();
	const wsMenuAttachCache = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	const groupMenuAttachCache = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	const attachDockMenu = contextMenuTrigger(() => dockCtxMenu);
	const attachPopoverAnim = animatePopover();
	const attachWsSwipe = swipe({
		minVelocity: 160,
		onSwipe: (ev) => {
			if (!compositor) return;
			if (ev.direction === 'left') focusAdjacentWorkspace(compositor, workspaces, 1);
			else if (ev.direction === 'right') focusAdjacentWorkspace(compositor, workspaces, -1);
		}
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
		liveGroupByKey.clear();
		const activeWsKeys = new Set<string>();
		for (const e of visibleEntries) {
			activeWsKeys.add(String(e.ws.id));
			for (const g of e.groups) {
				liveGroupByKey.set(`${String(e.ws.id)}:${g.key}`, g);
			}
		}
		for (const key of chipAttachCache.keys()) {
			if (!liveGroupByKey.has(key)) {
				chipAttachCache.delete(key);
				groupMenuAttachCache.delete(key);
			}
		}
		for (const wsKey of wsMenuAttachCache.keys()) {
			if (!activeWsKeys.has(wsKey)) {
				wsMenuAttachCache.delete(wsKey);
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

	const attachPopover = setup((widget: any) => {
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

	function getChipController(menuKey: string) {
		let cached = chipAttachCache.get(menuKey);
		if (!cached) {
			cached = setup((widget: any) => {
				const Gtk = getGI('Gtk', '4.0');
				if (!Gtk || typeof widget.add_controller !== 'function') return;
				const scope = new SignalScope();

				// Middle-click closes single window directly
				const mid = new Gtk.GestureClick({ button: 2 });
				scope.connect(mid, 'released', () => {
					const grp = liveGroupByKey.get(menuKey);
					if (grp && grp.count === 1 && compositor) {
						mid.set_state?.(Gtk.EventSequenceState?.CLAIMED ?? 1);
						void compositor.closeWindow(grp.primaryWindow.id);
					}
				});
				widget.add_controller(mid);
				scope.add(() => widget.remove_controller?.(mid));

				// Discrete scroll on a consolidated multi-window app group cycles instances
				const scroll = new Gtk.EventControllerScroll({
					flags:
						(Gtk.EventControllerScrollFlags?.VERTICAL ?? 1) |
						(Gtk.EventControllerScrollFlags?.DISCRETE ?? 4)
				});
				scope.connect(scroll, 'scroll', (_c: any, _dx: number, dy: number) => {
					const grp = liveGroupByKey.get(menuKey);
					if (!grp || grp.count < 2 || dy === 0 || !compositor) return false;
					const next = pickCycledGroupWindow(
						grp,
						compositor.focusedWindow?.id ?? null,
						dy > 0 ? 1 : -1
					);
					void compositor.focusWindow(next.id);
					return true;
				});
				widget.add_controller(scroll);
				scope.add(() => widget.remove_controller?.(scroll));

				return () => scope.dispose();
			});
			chipAttachCache.set(menuKey, cached);
		}
		return cached;
	}

	function handleGroupClick(group: AppWindowGroup) {
		if (!compositor) return;
		if (group.isFocused) {
			openPanelOrPopover();
		} else {
			void compositor.focusWindow(group.primaryWindow.id);
		}
	}

	function formatFocusedAppLabel(group: AppWindowGroup): string {
		const active = group.focusedWindow ?? group.primaryWindow;
		const info = resolveAppDisplay(active.appId);
		return truncate(info.displayName || active.appId || 'Window', 14);
	}

	function chipTooltip(group: AppWindowGroup, ws: WorkspaceInfo): string {
		const info = resolveAppDisplay(group.appId);
		const name = info.displayName || group.appId || 'Window';
		const urgentTag = group.isUrgent ? ' [URGENT]' : '';
		if (group.count > 1) {
			const titles = group.windows
				.slice(0, 4)
				.map((w) => `• ${truncate(w.title || name, 36)}`)
				.join('\n');
			return `${name} (${group.count} in WS ${ws.idx})${urgentTag}\n${titles}`;
		}
		const w = group.primaryWindow;
		return `${name}${w.title ? ` — ${w.title}` : ''} (WS ${ws.idx})${urgentTag}`;
	}
</script>

{#if compositor}
	<box
		class="ws-dock ws-applet-dock"
		spacing={5}
		valign="center"
		accessible-role="navigation"
		aria-label="Workspaces and open applications"
		{@attach attachDockMenu}
		{@attach attachWsSwipe}
		onscroll={({ dy }: { dy: number }) => {
			if (dy > 0) focusAdjacentWorkspace(compositor, workspaces, 1);
			else if (dy < 0) focusAdjacentWorkspace(compositor, workspaces, -1);
		}}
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
				autohide={true}
				class="shell-popover ws-applet-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<WorkspacesPanel
					ctx={resolvedCtx}
					{host}
					{config}
					{output}
					presentation="popover"
					onClose={closePopover}
				/>
			</popover>
		{/if}

		{#if opts.showOverviewButton && compositor.overview}
			<button
				class="shell-pill icon-only ws-overview-btn"
				class:active={compositor.overview.isOpen}
				valign="center"
				focusable
				aria-label={compositor.overview.isOpen ? 'Close workspace overview' : 'Open workspace overview'}
				aria-pressed={compositor.overview.isOpen}
				tooltip={compositor.overview.isOpen ? 'Close Overview' : 'Toggle Workspace Overview'}
				onclick={() => void compositor.overview?.toggle()}
			>
				<MatIcon name="view_carousel" size={15} />
			</button>
		{/if}

		{#each visibleEntries as entry (entry.ws.id)}
			{@const wsKey = String(entry.ws.id)}
			{@const isWsActive = entry.ws.focused || entry.ws.active}
			{@const isEmpty = entry.groups.length === 0}
			{#if isEmpty}
				<button
					class="shell-pill icon-only ws-empty-pill"
					class:active={isWsActive}
					class:urgent={entry.hasUrgent}
					valign="center"
					focusable
					aria-label={`Workspace ${entry.ws.idx}${entry.ws.name ? ` ${entry.ws.name}` : ''}, empty${entry.hasUrgent ? ', urgent' : ''}`}
					aria-pressed={isWsActive}
					tooltip={entry.ws.name
						? `Workspace ${entry.ws.idx} (${entry.ws.name}) · Empty`
						: `Workspace ${entry.ws.idx} · Empty`}
					{@attach getWsMenuTrigger(wsKey)}
					onclick={() => void compositor.focusWorkspace(entry.ws.id)}
				>
					<ContextMenu
						label={`Workspace ${entry.ws.idx} actions`}
						items={() => buildWorkspaceMenuItems(entry.ws, entry.wsWindows, compositor)}
						onbind={(api) => wsCtxMenus.set(wsKey, api)}
					/>
					<box spacing={3} valign="center" halign="center">
						<label class="ws-idx-label shell-num" class:active={isWsActive}>{entry.ws.idx}</label>
						{#if entry.hasUrgent}
							<MatIcon name="priority_high" size={12} class="shell-danger-icon" />
						{/if}
					</box>
				</button>
			{:else}
				<box
					class="shell-pill ws-group"
					class:active={isWsActive}
					class:urgent={entry.hasUrgent}
					spacing={1}
					valign="center"
					{@attach getWsMenuTrigger(wsKey)}
				>
					<button
						class="ws-idx-btn"
						class:active={isWsActive}
						valign="center"
						focusable
						aria-label={`Workspace ${entry.ws.idx}${entry.ws.name ? ` ${entry.ws.name}` : ''}, ${entry.wsWindows.length} window${entry.wsWindows.length === 1 ? '' : 's'}${entry.hasUrgent ? ', urgent' : ''}`}
						aria-pressed={isWsActive}
						tooltip={entry.ws.name
							? `Workspace ${entry.ws.idx} (${entry.ws.name}) · ${entry.wsWindows.length} windows`
							: `Workspace ${entry.ws.idx} · ${entry.wsWindows.length} windows`}
						{@attach getWsMenuTrigger(wsKey)}
						onclick={() => void compositor.focusWorkspace(entry.ws.id)}
					>
						<ContextMenu
							label={`Workspace ${entry.ws.idx} actions`}
							items={() => buildWorkspaceMenuItems(entry.ws, entry.wsWindows, compositor)}
							onbind={(api) => wsCtxMenus.set(wsKey, api)}
						/>
						<box spacing={2} valign="center">
							<label class="ws-idx-label shell-num" class:active={isWsActive}>{entry.ws.idx}</label>
							{#if entry.hasUrgent}
								<MatIcon name="priority_high" size={12} class="shell-danger-icon" />
							{/if}
						</box>
					</button>

					<box class="ws-sep" valign="center" />

					{#each entry.groups as group (`${wsKey}:${group.key}`)}
						{@const menuKey = `${wsKey}:${group.key}`}
						{@const info = resolveAppDisplay(group.appId)}
						<button
							class="ws-app-chip"
							class:focused={group.isFocused}
							class:urgent={group.isUrgent}
							valign="center"
							focusable
							aria-label={`${info.displayName}${group.count > 1 ? `, ${group.count} windows` : ''}${group.isFocused ? ', focused' : ''}${group.isUrgent ? ', urgent attention requested' : ''}`}
							aria-pressed={group.isFocused}
							aria-expanded={group.isFocused ? isPanelOpen : undefined}
							tooltip={chipTooltip(group, entry.ws)}
							{@attach getChipController(menuKey)}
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
									width-request={group.count > 1 ? 21 : 16}
									height-request={group.count > 1 ? 21 : 16}
									valign="center"
									halign="center"
								>
									{#if info.iconName}
										{#if info.iconName.startsWith('/')}
											<image
												file={info.iconName}
												pixel-size={15}
												accessible-role="presentation"
												halign={group.count > 1 ? 'start' : 'center'}
												valign={group.count > 1 ? 'start' : 'center'}
											/>
										{:else}
											<image
												icon-name={info.iconName}
												pixel-size={15}
												accessible-role="presentation"
												halign={group.count > 1 ? 'start' : 'center'}
												valign={group.count > 1 ? 'start' : 'center'}
											/>
										{/if}
									{:else}
										<MatIcon
											name="web_asset"
											size={15}
											class={group.isFocused ? 'shell-primary-icon' : 'shell-muted'}
										/>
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

								{#if opts.showFocusedLabel && group.isFocused}
									<label class="ws-focused-app">{formatFocusedAppLabel(group)}</label>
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
			{/if}
		{/each}

		{#if smart.hiddenCount > 0}
			<button
				class="shell-pill icon-only ws-overflow-btn"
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
