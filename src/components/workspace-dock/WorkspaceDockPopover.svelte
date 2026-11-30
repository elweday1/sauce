<script lang="ts">
	import {
		ActionRow,
		MatIcon,
		SegmentedControl,
		truncate,
		type SegmentOption
	} from '../../shell/index.js';
	import {
		niri,
		resolveAppInfo,
		type NiriWindow,
		type NiriWorkspace
	} from '../../services/niri.svelte.ts';
	import {
		groupWorkspaceWindows,
		sortWorkspaceWindows,
		type AppWindowGroup
	} from '../../lib/workspace-dock.js';
	import { buildSingleWindowMenu } from './menus.js';

	let {
		workspaces,
		onclose
	}: {
		workspaces: readonly NiriWorkspace[];
		onclose: () => void;
	} = $props();

	const win = $derived(niri.focusedWindow);
	const appInfo = $derived(resolveAppInfo(win?.app_id));
	const activeWs = $derived(workspaces.find((w) => w.id === win?.workspace_id) ?? null);

	const wsOptions = $derived<Array<SegmentOption<string>>>(
		workspaces.map((ws) => ({
			id: String(ws.idx),
			label: String(ws.idx),
			active: ws.id === win?.workspace_id
		}))
	);

	const activeGroup = $derived.by<AppWindowGroup | null>(() => {
		if (!win) return null;
		const sameWs = niri.windows.filter((w) => w.workspace_id === win.workspace_id);
		const groups = groupWorkspaceWindows(sameWs);
		const match = groups.find((g) => g.windows.some((x) => x.id === win.id)) ?? null;
		return match && match.count >= 2 ? match : null;
	});

	const workspacesWithWindows = $derived(
		workspaces.map((ws) => ({
			ws,
			windows: sortWorkspaceWindows(niri.windows.filter((w) => w.workspace_id === ws.id))
		}))
	);

	function jumpToWindow(id: number) {
		niri.focusWindow(id);
		onclose();
	}

	function jumpToWorkspace(idx: number) {
		niri.focusWorkspace(idx);
		onclose();
	}
</script>

<box orientation="vertical" spacing={10} width-request={368}>
	{#if win}
		<!-- Active Window Hero Header -->
		<box spacing={10} valign="center">
			{#if appInfo.iconName}
				{#if appInfo.iconName.startsWith('/')}
					<image file={appInfo.iconName} pixel-size={28} />
				{:else}
					<image icon-name={appInfo.iconName} pixel-size={28} />
				{/if}
			{:else}
				<box class="cc-icon-badge" width-request={32} height-request={32} halign="center" valign="center">
					<MatIcon name="web_asset" size={20} class="dms-primary-icon" />
				</box>
			{/if}
			<box orientation="vertical" spacing={1} hexpand>
				<label xalign={0} class="dms-pop-title" ellipsize="end" max-width-chars={26}>
					{win.title || appInfo.displayName}
				</label>
				<label xalign={0} class="dms-pop-sub dms-num">
					{appInfo.displayName}{activeWs ? ` · WS ${activeWs.idx}` : ''}{win.pid ? ` · PID ${win.pid}` : ''}{win.is_floating ? ' · Float' : ''}
				</label>
			</box>
			{#if win.app_id}
				<button
					class="dms-icon-btn sm"
					tooltip="Launch New {appInfo.displayName} Window"
					onclick={() => niri.launchApp(win.app_id)}
				>
					<MatIcon name="add" size={16} />
				</button>
			{/if}
			<button
				class="dms-icon-btn sm danger"
				tooltip="Close Active Window"
				onclick={() => niri.closeWindowById(win.id)}
			>
				<MatIcon name="close" size={16} />
			</button>
		</box>

		<!-- 2-Row Niri Quick Action Dock -->
		<box orientation="vertical" spacing={6}>
			<grid column-homogeneous column-spacing={5}>
				<button
					col={0}
					row={0}
					class="dms-dock-action"
					class:on={win.is_floating}
					tooltip="Toggle Floating / Tiled"
					onclick={() => niri.toggleFloating(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="picture_in_picture_alt" size={16} />
						<label class="dms-pop-sub">{win.is_floating ? 'Tile' : 'Float'}</label>
					</box>
				</button>
				<button
					col={1}
					row={0}
					class="dms-dock-action"
					tooltip="Maximize Column"
					onclick={() => niri.maximizeColumn(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="open_in_full" size={16} />
						<label class="dms-pop-sub">Max</label>
					</box>
				</button>
				<button
					col={2}
					row={0}
					class="dms-dock-action"
					tooltip="Center Column"
					onclick={() => niri.centerColumn(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="align_horizontal_center" size={16} />
						<label class="dms-pop-sub">Center</label>
					</box>
				</button>
				<button
					col={3}
					row={0}
					class="dms-dock-action"
					tooltip="Toggle Fullscreen"
					onclick={() => niri.toggleFullscreen(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="fullscreen" size={16} />
						<label class="dms-pop-sub">Full</label>
					</box>
				</button>
				<button
					col={4}
					row={0}
					class="dms-dock-action"
					tooltip="Toggle Tabbed Column"
					onclick={() => niri.toggleColumnTabbedDisplay(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="tab" size={16} />
						<label class="dms-pop-sub">Tab</label>
					</box>
				</button>
			</grid>

			<grid column-homogeneous column-spacing={5}>
				<button
					col={0}
					row={0}
					class="dms-dock-action"
					tooltip="Cycle Preset Column Width"
					onclick={() => niri.switchPresetColumnWidth(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="width" size={16} />
						<label class="dms-pop-sub">Width</label>
					</box>
				</button>
				<button
					col={1}
					row={0}
					class="dms-dock-action"
					tooltip="Consume or Expel Window Left"
					onclick={() => niri.consumeOrExpelWindowLeft(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="keyboard_double_arrow_left" size={16} />
						<label class="dms-pop-sub">Left</label>
					</box>
				</button>
				<button
					col={2}
					row={0}
					class="dms-dock-action"
					tooltip="Consume or Expel Window Right"
					onclick={() => niri.consumeOrExpelWindowRight(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="keyboard_double_arrow_right" size={16} />
						<label class="dms-pop-sub">Right</label>
					</box>
				</button>
				<button
					col={3}
					row={0}
					class="dms-dock-action"
					tooltip="Cast This Window (Dynamic Cast)"
					onclick={() => niri.setDynamicCastWindow(win.id)}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="cast" size={16} />
						<label class="dms-pop-sub">Cast</label>
					</box>
				</button>
				<button
					col={4}
					row={0}
					class="dms-dock-action"
					class:on={niri.overviewOpen}
					tooltip="Toggle Niri Overview"
					onclick={() => {
						onclose();
						niri.toggleOverview();
					}}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="view_carousel" size={16} />
						<label class="dms-pop-sub">Over</label>
					</box>
				</button>
			</grid>
		</box>

		{#if workspaces.length > 1}
			<box orientation="vertical" spacing={5}>
				<label xalign={0} class="dms-section-label">MOVE TO WORKSPACE</label>
				<SegmentedControl
					options={wsOptions}
					onchange={(idxStr: string) => niri.moveWindowToWorkspace(Number(idxStr), win.id, true)}
				/>
			</box>
		{/if}

		{#if activeGroup}
			<box orientation="vertical" spacing={5}>
				<centerbox>
					<label type="start" xalign={0} class="dms-section-label">
						{appInfo.displayName.toUpperCase()} INSTANCES ({activeGroup.count})
					</label>
					<button
						type="end"
						class="dms-micro-btn danger"
						tooltip="Close all {activeGroup.count} {appInfo.displayName} windows"
						onclick={() => niri.closeWindows(activeGroup.windows.map((w) => w.id))}
					>
						<MatIcon name="delete_sweep" size={14} />
					</button>
				</centerbox>
				<box class="dms-card compact" orientation="vertical" spacing={2}>
					{#each activeGroup.windows as inst (inst.id)}
						{@const col = inst.layout?.pos_in_scrolling_layout?.[0]}
						<ActionRow
							selected={inst.is_focused}
							tooltip="Click to focus · Right-click for actions"
							menuItems={buildSingleWindowMenu(inst, workspaces)}
							onclick={() => jumpToWindow(inst.id)}
						>
							<centerbox>
								<box type="start" spacing={8} valign="center">
									<MatIcon
										name={inst.is_focused ? 'radio_button_checked' : 'web_asset'}
										size={14}
										class={inst.is_focused ? 'dms-primary-icon' : 'dms-muted'}
									/>
									<label xalign={0} ellipsize="end" max-width-chars={24}>
										{inst.title || appInfo.displayName}
									</label>
								</box>
								<box type="end" spacing={5} valign="center">
									{#if inst.is_floating}
										<label class="dms-badge">Float</label>
									{:else if col}
										<label class="dms-pop-sub dms-num">Col {col}</label>
									{/if}
								</box>
							</centerbox>
						</ActionRow>
					{/each}
				</box>
			</box>
		{/if}
	{:else}
		<centerbox>
			<box type="start" spacing={8} valign="center">
				<MatIcon name="workspaces" size={20} class="dms-primary-icon" />
				<box orientation="vertical" spacing={1}>
					<label xalign={0} class="dms-pop-title">Workspaces</label>
					<label xalign={0} class="dms-pop-sub dms-num">
						{workspaces.length} workspace{workspaces.length === 1 ? '' : 's'} · {niri.windows.length} window{niri.windows.length === 1 ? '' : 's'}
					</label>
				</box>
			</box>
			<button
				type="end"
				class="dms-chip sm"
				class:on={niri.overviewOpen}
				onclick={() => {
					onclose();
					niri.toggleOverview();
				}}
			>
				Overview
			</button>
		</centerbox>
	{/if}

	<!-- All Workspaces & Windows Grouped by Workspace Container -->
	<box orientation="vertical" spacing={5}>
		<label xalign={0} class="dms-section-label">
			ALL WORKSPACES ({workspaces.length} · {niri.windows.length} WINDOWS)
		</label>
		<scrolledwindow
			max-content-height={260}
			propagate-natural-height={true}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={6} valign="start">
				{#each workspacesWithWindows as entry (entry.ws.id)}
					<box
						class="dms-card compact ws-pop-group"
						class:active={entry.ws.is_focused || entry.ws.is_active}
						orientation="vertical"
						spacing={3}
					>
						<centerbox>
							<button
								type="start"
								class="ws-pop-ws-btn"
								onclick={() => jumpToWorkspace(entry.ws.idx)}
							>
								<box spacing={6} valign="center">
									<label
										class="dms-badge dms-num"
										class:accent={entry.ws.is_focused || entry.ws.is_active}
									>
										{entry.ws.idx}
									</label>
									<label class="dms-pop-sub">
										{entry.ws.name ? entry.ws.name : `Workspace ${entry.ws.idx}`}
									</label>
								</box>
							</button>
							<box type="end" spacing={4} valign="center">
								<label class="dms-pop-sub dms-num">
									{entry.windows.length === 0 ? 'Empty' : `${entry.windows.length}`}
								</label>
								{#if entry.windows.length > 0}
									<button
										class="dms-micro-btn danger"
										tooltip="Close all windows in Workspace {entry.ws.idx}"
										onclick={() => niri.closeWindows(entry.windows.map((w) => w.id))}
									>
										<MatIcon name="close" size={13} />
									</button>
								{/if}
							</box>
						</centerbox>

						{#each entry.windows as ow (ow.id)}
							{@const info = resolveAppInfo(ow.app_id)}
							<ActionRow
								selected={ow.is_focused}
								tooltip="{info.displayName} — {ow.title} · Click to focus · Right-click for actions"
								menuItems={buildSingleWindowMenu(ow, workspaces)}
								onclick={() => jumpToWindow(ow.id)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										{#if info.iconName}
											{#if info.iconName.startsWith('/')}
												<image file={info.iconName} pixel-size={16} />
											{:else}
												<image icon-name={info.iconName} pixel-size={16} />
											{/if}
										{:else}
											<MatIcon name="web_asset" size={15} class="dms-primary-icon" />
										{/if}
										<box orientation="vertical" spacing={0}>
											<label xalign={0} ellipsize="end" max-width-chars={24}>
												{ow.title || info.displayName}
											</label>
											{#if ow.title && ow.title.toLowerCase() !== info.displayName.toLowerCase()}
												<label xalign={0} class="dms-pop-sub" ellipsize="end" max-width-chars={24}>
													{info.displayName}{ow.is_floating ? ' · Float' : ''}
												</label>
											{/if}
										</box>
									</box>
									{#if ow.is_focused}
										<label type="end" class="dms-badge accent">Active</label>
									{/if}
								</centerbox>
							</ActionRow>
						{/each}
					</box>
				{/each}
			</box>
		</scrolledwindow>
	</box>

	<!-- Compact Generic Niri Footer Strip -->
	<box spacing={5} halign="center">
		<button
			class="dms-chip sm"
			tooltip="Toggle Niri Overview"
			onclick={() => {
				onclose();
				niri.toggleOverview();
			}}
		>
			<box spacing={4} valign="center">
				<MatIcon name="view_carousel" size={13} />
				<label>Overview</label>
			</box>
		</button>
		<button
			class="dms-chip sm"
			tooltip="Show Niri Hotkey Overlay"
			onclick={() => {
				onclose();
				niri.showHotkeyOverlay();
			}}
		>
			<box spacing={4} valign="center">
				<MatIcon name="keyboard" size={13} />
				<label>Hotkeys</label>
			</box>
		</button>
		<button
			class="dms-chip sm"
			tooltip="Reload Niri config.kdl"
			onclick={() => niri.reloadConfig()}
		>
			<box spacing={4} valign="center">
				<MatIcon name="refresh" size={13} />
				<label>Reload</label>
			</box>
		</button>
		<button
			class="dms-chip sm"
			tooltip="Clear Dynamic Screencast Target"
			onclick={() => niri.clearDynamicCastTarget()}
		>
			<box spacing={4} valign="center">
				<MatIcon name="cast_connected" size={13} />
				<label>Clear Cast</label>
			</box>
		</button>
	</box>
</box>
