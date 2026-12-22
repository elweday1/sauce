<script lang="ts">
	/**
	 * Uniform Workspaces & Window Management Panel (`src/modules/applets/workspaces/WorkspacesPanel.svelte`).
	 *
	 * Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + optional `onBack`.
	 */
	import type {
		CompositorContract,
		WindowId,
		WindowInfo,
		WindowThumbsContract,
		WorkspaceId
	} from './deps.types.ts';
	import type { ModuleContext, PresentationMode, ServiceKey } from '#host/types';
	import {
		ActionRow,
		createWmBusClient,
		EmptyState,
		getSharedWmBusClient,
		LiveThumbFrame,
		MatIcon,
		PanelShell,
		SegmentedControl,
		useDeferredReady,
		type SegmentOption,
		type WmBusClient
	} from '#ui';
	import {
		buildWindowMenuItems,
		filterWorkspacesForOutput,
		getWorkspacesContext,
		resolveWindowDisplay,
		type WorkspacesConfig
	} from './index.ts';

	let {
		ctx,
		host,
		output = null,
		monitorConnector = null,
		presentation = 'popover',
		active = true,
		compositor: compositorProp = null,
		onBack,
		onback,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<WorkspacesConfig> | null;
		host?: { registry?: { useOptional<T>(token: ServiceKey): T | undefined } } | null;
		config?: Partial<WorkspacesConfig>;
		output?: string | null;
		monitorConnector?: string | null;
		presentation?: PresentationMode;
		active?: boolean;
		compositor?: CompositorContract | null;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const ownCtx = $derived(getWorkspacesContext());
	const resolvedCtx = $derived(ctx ?? ownCtx);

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
	const isConnected = $derived(Boolean(directCompositor || fallbackWmBus?.active));
	const thumbs = $derived<WindowThumbsContract | undefined>(
		ownCtx?.useOptional?.<WindowThumbsContract>('window-thumbs') ??
			resolvedCtx?.useOptional?.<WindowThumbsContract>('window-thumbs') ??
			host?.registry?.useOptional<WindowThumbsContract>('window-thumbs')
	);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);
	const effectiveOutput = $derived(output ?? monitorConnector);

	const workspaces = $derived(
		compositor ? filterWorkspacesForOutput(compositor.workspaces, effectiveOutput) : []
	);
	const windows = $derived(compositor?.windows ?? []);
	const focusedWin = $derived(compositor?.focusedWindow ?? null);
	const focusedInfo = $derived(focusedWin ? resolveWindowDisplay(focusedWin) : null);
	const focusedWs = $derived(
		focusedWin ? workspaces.find((w) => w.id === focusedWin.workspaceId) ?? null : null
	);
	const focusedThumbTexture = $derived(
		active && focusedWin && thumbs?.available
			? (void thumbs.version,
				thumbs.getThumbTexture({ id: focusedWin.id, appId: focusedWin.appId, title: focusedWin.title }))
			: null
	);

	$effect(() => {
		const win = focusedWin;
		const t = thumbs;
		if (!active || !win || !t || !t.available) return;
		if (typeof t.startStreamApp === 'function' && win.appId) {
			t.startStreamApp(win.appId);
		} else {
			t.requestCaptureWindow(win.id);
		}
		return () => {
			t.stopStream?.();
		};
	});

	const wsSegmentOptions = $derived<Array<SegmentOption<string>>>(
		workspaces.map((ws) => ({
			id: String(ws.id),
			label: ws.name ? `${ws.idx} · ${ws.name}` : String(ws.idx),
			active: focusedWin ? ws.id === focusedWin.workspaceId : ws.focused || ws.active
		}))
	);

	const windowsByWs = $derived.by(() => {
		const map = new Map<WorkspaceId, WindowInfo[]>();
		for (const w of windows) {
			if (w.workspaceId === null) continue;
			const list = map.get(w.workspaceId);
			if (list) list.push(w);
			else map.set(w.workspaceId, [w]);
		}
		return map;
	});

	const workspacesWithWindows = $derived(
		workspaces.map((ws) => {
			const wsWindows = windowsByWs.get(ws.id) ?? [];
			const hasUrgent = ws.urgent || wsWindows.some((w) => w.urgent);
			return { ws, windows: wsWindows, hasUrgent };
		})
	);

	const visibleWindowCount = $derived(
		effectiveOutput
			? workspacesWithWindows.reduce((sum, entry) => sum + entry.windows.length, 0)
			: windows.length
	);

	// Defer mounting workspace/window rows by 1 frame so popover open animation never drops frames
	const list = useDeferredReady(() => active);

	function fire(promise: Promise<unknown> | undefined): void {
		void promise?.catch(() => {});
	}

	function jumpToWindow(id: WindowId) {
		if (!compositor) return;
		fire(compositor.focusWindow(id));
		if (presentation === 'popover') handleClose?.();
	}

	function jumpToWorkspace(id: WorkspaceId) {
		if (!compositor) return;
		fire(compositor.focusWorkspace(id));
		if (presentation === 'popover') handleClose?.();
	}

	function moveFocusedToWorkspace(idStr: string) {
		if (!compositor || !focusedWin) return;
		const target = workspaces.find((w) => String(w.id) === idStr);
		if (target) {
			fire(compositor.moveWindowToWorkspace(focusedWin.id, target.id));
		}
	}
</script>

{#snippet windowIcon(iconName: string | null | undefined, displayName: string, size: number, boxSize = size)}
	{#if iconName}
		{#if iconName.startsWith('/')}
			<box class="ws-icon-clip" overflow="hidden" width-request={size} height-request={size} valign="center" halign="center">
				<image file={iconName} pixel-size={size} accessible-role="presentation" />
			</box>
		{:else}
			<image icon-name={iconName} pixel-size={size} accessible-role="presentation" />
		{/if}
	{:else}
		<box class="ws-monogram" width-request={boxSize} height-request={boxSize} hexpand={false} vexpand={false} halign="center" valign="center">
			<label class="ws-monogram-lbl" hexpand vexpand halign="center" valign="center">
				{(displayName || 'W').slice(0, 1).toUpperCase()}
			</label>
		</box>
	{/if}
{/snippet}

<PanelShell
	title="Workspaces"
	subtitle={isConnected
		? `${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'} · ${visibleWindowCount} window${visibleWindowCount === 1 ? '' : 's'}`
		: 'Disconnected'}
	icon="workspaces"
	{presentation}
	showBack={Boolean(handleBack)}
	{onBack}
	{onback}
	{onClose}
	{onclose}
	width={356}
	maxBodyHeight={300}
	scrollable={Boolean(compositor && isConnected)}
	scrollVexpand={presentation !== 'popover' && presentation !== 'subpage'}
	class={`ws-panel ws-panel-${presentation}`}
	ariaLabel="Workspaces and Windows"
>
	{#snippet headerActions()}
		{#if isConnected && typeof compositor?.overview?.toggle === 'function'}
			<button
				class="shell-chip sm"
				class:on={compositor.overview.isOpen}
				focusable
				aria-pressed={compositor.overview.isOpen}
				aria-label="Toggle workspace overview"
				tooltip={compositor.overview.isOpen ? 'Close Overview' : 'Toggle Workspace Overview'}
				onclick={() => {
					fire(compositor.overview?.toggle());
					if (presentation === 'popover') handleClose?.();
				}}
			>
				<box spacing={4} valign="center">
					<MatIcon name="view_carousel" size={14} />
					<label>Overview</label>
				</box>
			</button>
		{/if}
	{/snippet}

	{#snippet top()}
		{#if compositor && isConnected && focusedWin && focusedInfo}
			<box class="shell-card" orientation="vertical" spacing={8}>
				<box spacing={10} valign="center">
					{@render windowIcon(focusedInfo.iconName, focusedInfo.displayName, 26, 28)}
					<box orientation="vertical" spacing={1} hexpand>
						<label xalign={0} class="shell-pop-title" ellipsize="end" max-width-chars={24}>
							{focusedWin.title || focusedInfo.displayName}
						</label>
						<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" max-width-chars={28}>
							{focusedInfo.displayName}{focusedWs ? ` · WS ${focusedWs.idx}` : ''}{focusedWin.floating ? ' · Floating' : ''}{focusedWin.fullscreen ? ' · Fullscreen' : ''}
						</label>
					</box>
					<button
						class="shell-icon-btn sm danger"
						focusable
						aria-label={`Close ${focusedInfo.displayName}`}
						tooltip="Close Active Window"
						onclick={() => fire(compositor.closeWindow(focusedWin.id))}
					>
						<MatIcon name="close" size={15} />
					</button>
				</box>

				{#if focusedThumbTexture}
					<box halign="center">
						<LiveThumbFrame
							texture={focusedThumbTexture}
							width={296}
							height={148}
						/>
					</box>
				{/if}

				<grid hexpand column-homogeneous column-spacing={5}>
					<button
						col={0}
						row={0}
						hexpand
						class="shell-chip sm"
						class:on={focusedWin.floating}
						focusable
						aria-pressed={focusedWin.floating}
						aria-label={focusedWin.floating ? 'Tile active window' : 'Float active window'}
						tooltip={focusedWin.floating ? 'Tile active window' : 'Float active window'}
						onclick={() => fire(compositor.toggleWindowFloating(focusedWin.id))}
					>
						<box spacing={4} halign="center" valign="center">
							<MatIcon name="picture_in_picture_alt" size={14} />
							<label>{focusedWin.floating ? 'Tile' : 'Float'}</label>
						</box>
					</button>
					<button
						col={1}
						row={0}
						hexpand
						class="shell-chip sm"
						class:on={focusedWin.fullscreen}
						focusable
						aria-pressed={focusedWin.fullscreen}
						aria-label={focusedWin.fullscreen ? 'Exit fullscreen' : 'Fullscreen active window'}
						tooltip={focusedWin.fullscreen ? 'Exit fullscreen' : 'Toggle fullscreen'}
						onclick={() => fire(compositor.toggleWindowFullscreen(focusedWin.id))}
					>
						<box spacing={4} halign="center" valign="center">
							<MatIcon name={focusedWin.fullscreen ? 'fullscreen_exit' : 'fullscreen'} size={14} />
							<label>Full</label>
						</box>
					</button>
					{#if typeof compositor.screencast?.setDynamicCastWindow === 'function'}
						<button
							col={2}
							row={0}
							hexpand
							class="shell-chip sm"
							focusable
							aria-label="Cast active window"
							tooltip="Cast active window to dynamic screencast"
							onclick={() => fire(compositor.screencast?.setDynamicCastWindow?.(focusedWin.id))}
						>
							<box spacing={4} halign="center" valign="center">
								<MatIcon name="cast" size={14} />
								<label>Cast</label>
							</box>
						</button>
					{/if}
				</grid>

				{#if workspaces.length > 1 && workspaces.length <= 6}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">MOVE TO WORKSPACE</label>
						<SegmentedControl
							label="Move active window to workspace"
							options={wsSegmentOptions}
							onchange={moveFocusedToWorkspace}
						/>
					</box>
				{/if}
			</box>
		{/if}
	{/snippet}

	{#if !compositor || !isConnected}
		<box class="shell-card ws-empty-state" halign="fill" hexpand>
			<EmptyState icon="workspaces" title="No Wayland compositor provider connected" margin={0} />
		</box>
	{:else}
		<box orientation="vertical" spacing={6} valign="start">
			{#if !list.ready}
				<box class="shell-card ws-empty-state" halign="fill" hexpand>
					<EmptyState icon="workspaces" iconSize={20} title="Loading workspaces…" margin={0} />
				</box>
			{:else if workspacesWithWindows.length === 0}
				<box class="shell-card ws-empty-state" halign="fill" hexpand>
					<EmptyState icon="workspaces" iconSize={20} title="No workspaces reported" margin={0} />
				</box>
			{:else}
				{#each workspacesWithWindows as entry (entry.ws.id)}
					<box
						class="shell-card compact ws-pop-group"
						class:active={entry.ws.focused || entry.ws.active}
						class:urgent={entry.hasUrgent}
						orientation="vertical"
						spacing={3}
					>
						<centerbox>
							<button
								type="start"
								class="ws-pop-ws-btn"
								focusable
								aria-label={`Switch to workspace ${entry.ws.idx}${entry.ws.name ? ` ${entry.ws.name}` : ''}`}
								aria-pressed={entry.ws.focused || entry.ws.active}
								tooltip={entry.ws.focused || entry.ws.active
									? `Workspace ${entry.ws.idx} (active)`
									: `Switch to Workspace ${entry.ws.idx}`}
								onclick={() => jumpToWorkspace(entry.ws.id)}
							>
								<box spacing={6} valign="center">
									<label
										class="shell-badge shell-num"
										class:accent={entry.ws.focused || entry.ws.active}
									>
										{entry.ws.idx}
									</label>
									<label class="shell-pop-sub" ellipsize="end" max-width-chars={18}>
										{entry.ws.name ? entry.ws.name : `Workspace ${entry.ws.idx}`}
									</label>
									{#if entry.hasUrgent}
										<box class="shell-badge danger" spacing={3} valign="center">
											<MatIcon name="priority_high" size={12} />
											<label>Urgent</label>
										</box>
									{/if}
								</box>
							</button>
							<box type="end" spacing={4} valign="center">
								<label class="shell-pop-sub shell-num">
									{entry.windows.length === 0 ? 'Empty' : `${entry.windows.length}`}
								</label>
								{#if entry.windows.length > 0}
									<button
										class="shell-micro-btn danger"
										focusable
										aria-label={`Close all ${entry.windows.length} window${entry.windows.length === 1 ? '' : 's'} in Workspace ${entry.ws.idx}`}
										tooltip={`Close all ${entry.windows.length} window${entry.windows.length === 1 ? '' : 's'} in Workspace ${entry.ws.idx}`}
										onclick={() => {
											for (const w of entry.windows) fire(compositor.closeWindow(w.id));
										}}
									>
										<MatIcon name="close" size={13} />
									</button>
								{/if}
							</box>
						</centerbox>

						{#each entry.windows as ow (ow.id)}
							{@const info = resolveWindowDisplay(ow)}
							<ActionRow
								selected={ow.focused}
								label={`${ow.title || info.displayName}${ow.urgent ? ', urgent' : ''}`}
								tooltip={ow.title && ow.title !== info.displayName
									? `${info.displayName} — ${ow.title}`
									: info.displayName}
								menuItems={buildWindowMenuItems(ow, workspaces, compositor)}
								onclick={() => jumpToWindow(ow.id)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										{@render windowIcon(info.iconName, info.displayName, 16)}
										<box orientation="vertical" spacing={0}>
											<label xalign={0} ellipsize="end" max-width-chars={22}>
												{ow.title || info.displayName}
											</label>
											<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={22}>
												{info.displayName}{ow.floating ? ' · Float' : ''}{ow.fullscreen ? ' · Full' : ''}
											</label>
										</box>
									</box>
									<box type="end" spacing={4} valign="center">
										{#if ow.urgent}
											<box class="shell-badge danger" spacing={2} valign="center">
												<MatIcon name="priority_high" size={12} />
												<label>Urgent</label>
											</box>
										{/if}
										{#if ow.focused}
											<label class="shell-badge accent">Active</label>
										{/if}
									</box>
								</centerbox>
							</ActionRow>
						{/each}
					</box>
				{/each}
			{/if}
		</box>
	{/if}
</PanelShell>
