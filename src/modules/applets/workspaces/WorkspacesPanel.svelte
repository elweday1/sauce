<script lang="ts">
	/**
	 * Uniform Workspaces & Window Management Panel (`src/modules/applets/workspaces/WorkspacesPanel.svelte`).
	 *
	 * Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + optional `onBack`.
	 */
	import type { CompositorContract, WindowId, WorkspaceId } from '#modules/niri/types';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		MatIcon,
		PopoverHeader,
		SegmentedControl,
		type SegmentOption
	} from '#ui';
	import {
		buildWindowMenuItems,
		filterWorkspacesForOutput,
		getWorkspacesContext,
		resolveAppDisplay,
		type WorkspacesConfig
	} from './index.ts';

	let {
		ctx,
		host,
		output = null,
		monitorConnector = null,
		presentation = 'popover',
		onBack,
		onback,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<WorkspacesConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<WorkspacesConfig>;
		output?: string | null;
		monitorConnector?: string | null;
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWorkspacesContext());
	const compositor = $derived<CompositorContract | undefined>(
		resolvedCtx?.useOptional<CompositorContract>('compositor') ?? host?.registry?.useOptional<CompositorContract>('compositor')
	);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);
	const effectiveOutput = $derived(output ?? monitorConnector);

	const workspaces = $derived(
		compositor ? filterWorkspacesForOutput(compositor.workspaces, effectiveOutput) : []
	);
	const windows = $derived(compositor?.windows ?? []);
	const focusedWin = $derived(compositor?.focusedWindow ?? null);
	const focusedInfo = $derived(focusedWin ? resolveAppDisplay(focusedWin.appId) : null);
	const focusedWs = $derived(
		focusedWin ? workspaces.find((w) => w.id === focusedWin.workspaceId) ?? null : null
	);

	const wsSegmentOptions = $derived<Array<SegmentOption<string>>>(
		workspaces.map((ws) => ({
			id: String(ws.id),
			label: ws.name ? `${ws.idx} · ${ws.name}` : String(ws.idx),
			active: focusedWin ? ws.id === focusedWin.workspaceId : ws.focused || ws.active
		}))
	);

	const workspacesWithWindows = $derived(
		workspaces.map((ws) => {
			const wsWindows = windows.filter((w) => w.workspaceId === ws.id);
			const hasUrgent = ws.urgent || wsWindows.some((w) => w.urgent);
			return { ws, windows: wsWindows, hasUrgent };
		})
	);

	function jumpToWindow(id: WindowId) {
		if (!compositor) return;
		void compositor.focusWindow(id);
		if (presentation === 'popover') handleClose?.();
	}

	function jumpToWorkspace(id: WorkspaceId) {
		if (!compositor) return;
		void compositor.focusWorkspace(id);
		if (presentation === 'popover') handleClose?.();
	}

	function moveFocusedToWorkspace(idStr: string) {
		if (!compositor || !focusedWin) return;
		const target = workspaces.find((w) => String(w.id) === idStr);
		if (target) {
			void compositor.moveWindowToWorkspace(focusedWin.id, target.id);
		}
	}
</script>

<box
	class="ws-panel ws-panel-{presentation}"
	orientation="vertical"
	spacing={10}
	width-request={presentation === 'popover' ? 356 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Workspaces and Windows"
>
	<PopoverHeader
		title="Workspaces"
		subtitle={`${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'} · ${windows.length} window${windows.length === 1 ? '' : 's'}`}
		icon="workspaces"
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if compositor?.overview}
				<button
					class="shell-chip sm"
					class:on={compositor.overview.isOpen}
					focusable
					aria-pressed={compositor.overview.isOpen}
					aria-label="Toggle workspace overview"
					onclick={() => {
						void compositor.overview?.toggle();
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
	</PopoverHeader>

	{#if !compositor}
		<box class="shell-card" orientation="vertical" spacing={6} halign="center" margin={14}>
			<MatIcon name="workspaces" size={24} class="shell-muted" />
			<label class="shell-pop-sub">No Wayland compositor provider connected</label>
		</box>
	{:else}
		{#if focusedWin && focusedInfo}
			<box class="shell-card" orientation="vertical" spacing={8}>
				<box spacing={10} valign="center">
					{#if focusedInfo.iconName}
						{#if focusedInfo.iconName.startsWith('/')}
							<image file={focusedInfo.iconName} pixel-size={26} accessible-role="presentation" />
						{:else}
							<image icon-name={focusedInfo.iconName} pixel-size={26} accessible-role="presentation" />
						{/if}
					{:else}
						<box class="cc-icon-badge" width-request={30} height-request={30} hexpand={false} vexpand={false} halign="center" valign="center">
							<MatIcon name="web_asset" size={18} center class="shell-primary-icon" />
						</box>
					{/if}
					<box orientation="vertical" spacing={1} hexpand>
						<label xalign={0} class="shell-pop-title" ellipsize="end" max-width-chars={24}>
							{focusedWin.title || focusedInfo.displayName}
						</label>
						<label xalign={0} class="shell-pop-sub shell-num">
							{focusedInfo.displayName}{focusedWs ? ` · WS ${focusedWs.idx}` : ''}{focusedWin.floating ? ' · Floating' : ''}{focusedWin.fullscreen ? ' · Fullscreen' : ''}
						</label>
					</box>
					<button
						class="shell-icon-btn sm danger"
						focusable
						aria-label={`Close ${focusedInfo.displayName}`}
						tooltip="Close Active Window"
						onclick={() => void compositor.closeWindow(focusedWin.id)}
					>
						<MatIcon name="close" size={15} />
					</button>
				</box>

				<grid column-homogeneous column-spacing={5}>
					<button
						col={0}
						row={0}
						class="shell-chip sm"
						class:on={focusedWin.floating}
						focusable
						aria-pressed={focusedWin.floating}
						aria-label={focusedWin.floating ? 'Tile active window' : 'Float active window'}
						onclick={() => void compositor.toggleWindowFloating(focusedWin.id)}
					>
						<box spacing={4} halign="center" valign="center">
							<MatIcon name="picture_in_picture_alt" size={14} />
							<label>{focusedWin.floating ? 'Tile' : 'Float'}</label>
						</box>
					</button>
					<button
						col={1}
						row={0}
						class="shell-chip sm"
						class:on={focusedWin.fullscreen}
						focusable
						aria-pressed={focusedWin.fullscreen}
						aria-label={focusedWin.fullscreen ? 'Exit fullscreen' : 'Fullscreen active window'}
						onclick={() => void compositor.toggleWindowFullscreen(focusedWin.id)}
					>
						<box spacing={4} halign="center" valign="center">
							<MatIcon name={focusedWin.fullscreen ? 'fullscreen_exit' : 'fullscreen'} size={14} />
							<label>Full</label>
						</box>
					</button>
					{#if compositor.screencast}
						<button
							col={2}
							row={0}
							class="shell-chip sm"
							focusable
							aria-label="Cast active window"
							onclick={() => void compositor.screencast?.setDynamicCastWindow(focusedWin.id)}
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

		<scrolledwindow
			vexpand={presentation !== 'popover' && presentation !== 'subpage'}
			max-content-height={presentation === 'popover' || presentation === 'subpage' ? 300 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={6} valign="start">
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
								onclick={() => jumpToWorkspace(entry.ws.id)}
							>
								<box spacing={6} valign="center">
									<label
										class="shell-badge shell-num"
										class:accent={entry.ws.focused || entry.ws.active}
									>
										{entry.ws.idx}
									</label>
									<label class="shell-pop-sub">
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
										aria-label={`Close all windows in Workspace ${entry.ws.idx}`}
										tooltip={`Close all windows in Workspace ${entry.ws.idx}`}
										onclick={() => {
											for (const w of entry.windows) void compositor.closeWindow(w.id);
										}}
									>
										<MatIcon name="close" size={13} />
									</button>
								{/if}
							</box>
						</centerbox>

						{#each entry.windows as ow (ow.id)}
							{@const info = resolveAppDisplay(ow.appId)}
							<ActionRow
								selected={ow.focused}
								label={`${ow.title || info.displayName}${ow.urgent ? ', urgent' : ''}`}
								tooltip={`${info.displayName} — ${ow.title || 'Window'}`}
								menuItems={buildWindowMenuItems(ow, workspaces, compositor)}
								onclick={() => jumpToWindow(ow.id)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										{#if info.iconName}
											{#if info.iconName.startsWith('/')}
												<image file={info.iconName} pixel-size={16} accessible-role="presentation" />
											{:else}
												<image icon-name={info.iconName} pixel-size={16} accessible-role="presentation" />
											{/if}
										{:else}
											<MatIcon name="web_asset" size={15} class="shell-primary-icon" />
										{/if}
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
			</box>
		</scrolledwindow>
	{/if}
</box>
