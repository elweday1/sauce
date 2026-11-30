<script lang="ts">
	/**
	 * Unified Niri Workspace & Window Dock (`WorkspaceDock.svelte`).
	 *
	 * Merges Workspaces, Focused Window, per-window / per-app-group / per-workspace / Niri
	 * context menus, and the unified Window Action Popover into a single spatial bar island:
	 * - Smart Workspaces: shows up to 3 workspaces on the bar (active, urgent, nearest occupied,
	 *   and compact numbered pills for empty workspaces) + `+N` overflow badge when > 3.
	 * - Per-workspace nested containers grouping windows in Niri's spatial column order.
	 * - Same-app consolidation inside each workspace with crisp count badges (`2`, `3`, ...).
	 * - Focused window expands inline (`Icon · App · Short Title`) while unfocused stay compact icons.
	 * - Left-click: unfocused -> focus MRU instance; already focused -> open unified Action Popover.
	 * - Scroll: on consolidated group -> cycle instances; elsewhere -> switch workspaces.
	 * - Middle-click: close single window directly.
	 * - Right-click: contextual 4-level menus (Window / App Group / Workspace / Generic Niri).
	 */
	import { animatePopover, getGI, setup } from 'svelte-gjs';
	import { horizontalSwipe } from '../lib/gestures.js';
	import {
		ContextMenu,
		MatIcon,
		shouldAutoOpen,
		truncate,
		type ContextMenuApi
	} from '../shell/index.js';
	import {
		niri,
		resolveAppInfo,
		type NiriWorkspace
	} from '../services/niri.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';
	import {
		groupWorkspaceWindows,
		pickCycledGroupWindow,
		selectSmartWorkspaces,
		type AppWindowGroup
	} from '../lib/workspace-dock.js';
	import {
		buildAppGroupMenu,
		buildNiriMenu,
		buildSingleWindowMenu,
		buildWorkspaceMenu
	} from './workspace-dock/menus.js';
	import WorkspaceDockPopover from './workspace-dock/WorkspaceDockPopover.svelte';

	let { output = null }: { output?: string | null } = $props();

	const autoOpen = shouldAutoOpen('window');

	let dockPopover: any = null;
	let niriCtxMenu: ContextMenuApi | null = null;
	const wsCtxMenus = new Map<number, ContextMenuApi>();
	const groupCtxMenus = new Map<string, ContextMenuApi>();

	const workspaces = $derived.by(() => {
		const list = niri.workspacesForOutput(output);
		return list.length > 0
			? list
			: ([
					{
						id: 1,
						idx: 1,
						name: null,
						output: null,
						is_urgent: false,
						is_active: true,
						is_focused: true,
						active_window_id: null
					}
				] as NiriWorkspace[]);
	});

	const smart = $derived(selectSmartWorkspaces(workspaces, niri.windows, 3));

	const visibleEntries = $derived(
		smart.visible.map((ws) => {
			const wsWindows = niri.windows.filter((w) => w.workspace_id === ws.id);
			const groups = groupWorkspaceWindows(wsWindows);
			return { ws, wsWindows, groups };
		})
	);

	const liveGroupByKey = new Map<string, AppWindowGroup>();
	const chipAttachmentCache = new Map<string, ReturnType<typeof setup>>();

	$effect(() => {
		liveGroupByKey.clear();
		for (const e of visibleEntries) {
			for (const g of e.groups) {
				liveGroupByKey.set(`${e.ws.id}:${g.key}`, g);
			}
		}
	});

	const niriMenuItems = $derived(buildNiriMenu(workspaces));

	function openPopover() {
		dockPopover?.popup?.();
	}

	function closePopover() {
		dockPopover?.popdown?.();
	}

	const attachPopover = setup((widget: any) => {
		dockPopover = widget;
		const unregister = popouts.register('workspace-dock', {
			open: () => { if (!widget.get_visible?.()) widget.popup?.(); },
			close: () => widget.popdown?.(),
			isOpen: () => Boolean(widget.get_visible?.())
		});
		const t = autoOpen ? setTimeout(() => widget.popup?.(), 550) : null;
		return () => {
			unregister();
			if (t) clearTimeout(t);
			if (dockPopover === widget) dockPopover = null;
		};
	});

	function getChipAttachment(menuKey: string) {
		let cached = chipAttachmentCache.get(menuKey);
		if (!cached) {
			cached = setup((widget: any) => {
				const Gtk = getGI('Gtk', '4.0');
				if (!Gtk || typeof widget.add_controller !== 'function') return;
				const ctrls: any[] = [];

				// Middle-click -> close single window directly
				const mid = new Gtk.GestureClick({ button: 2 });
				mid.connect('released', () => {
					const grp = liveGroupByKey.get(menuKey);
					if (grp && grp.count === 1) {
						mid.set_state?.(Gtk.EventSequenceState.CLAIMED);
						niri.closeWindowById(grp.primaryWindow.id);
					}
				});
				widget.add_controller(mid);
				ctrls.push(mid);

				// Scroll on a consolidated multi-window group -> cycle through its instances
				const scroll = new Gtk.EventControllerScroll({
					flags: Gtk.EventControllerScrollFlags.VERTICAL | Gtk.EventControllerScrollFlags.DISCRETE
				});
				scroll.connect('scroll', (_c: any, _dx: number, dy: number) => {
					const grp = liveGroupByKey.get(menuKey);
					if (!grp || grp.count < 2 || dy === 0) return false;
					const next = pickCycledGroupWindow(grp, niri.focusedWindow?.id ?? null, dy > 0 ? 1 : -1);
					niri.focusWindow(next.id);
					return true;
				});
				widget.add_controller(scroll);
				ctrls.push(scroll);

				return () => {
					for (const c of ctrls) {
						try {
							widget.remove_controller?.(c);
						} catch {
							// ignore
						}
					}
				};
			});
			chipAttachmentCache.set(menuKey, cached);
		}
		return cached;
	}

	function handleGroupClick(group: AppWindowGroup) {
		if (group.isFocused) {
			openPopover();
		} else {
			niri.focusWindow(group.primaryWindow.id);
		}
	}

	function formatFocusedAppName(group: AppWindowGroup): string {
		const active = group.focusedWindow ?? group.primaryWindow;
		const info = resolveAppInfo(active.app_id);
		return truncate(info.displayName || active.app_id || 'Window', 14);
	}

	function groupTooltip(group: AppWindowGroup, ws: NiriWorkspace): string {
		const info = resolveAppInfo(group.appId);
		const name = info.displayName || group.appId || 'Window';
		if (group.count > 1) {
			const titles = group.windows
				.slice(0, 4)
				.map((w) => `• ${truncate(w.title || name, 36)}`)
				.join('\n');
			const actionHint = group.isFocused
				? 'Click: Actions & Instances · Scroll: Cycle · Right-click: Group Menu'
				: 'Click: Focus Recent · Scroll: Cycle · Right-click: Group Menu';
			return `${name} (${group.count} in WS ${ws.idx})\n${titles}\n${actionHint}`;
		}
		const w = group.primaryWindow;
		const actionHint = group.isFocused
			? 'Click: Window Actions · Middle-click: Close · Right-click: Menu'
			: 'Click: Focus · Middle-click: Close · Right-click: Menu';
		return `${name}${w.title ? ` — ${w.title}` : ''} (WS ${ws.idx})\n${actionHint}`;
	}
</script>

<box
	{@attach horizontalSwipe({
		onLeft: () => niri.focusWorkspaceDelta(1),
		onRight: () => niri.focusWorkspaceDelta(-1),
		thresholdPx: 40
	})}
	class="ws-dock"
	spacing={5}
	valign="center"
	onrightclick={() => niriCtxMenu?.open()}
	onscroll={({ dy }: { dy: number }) => {
		if (dy > 0) niri.focusWorkspaceDelta(1);
		else if (dy < 0) niri.focusWorkspaceDelta(-1);
	}}
>
	<ContextMenu items={niriMenuItems} onbind={(api) => (niriCtxMenu = api)} />
	<popover
		{@attach animatePopover()}
		{@attach attachPopover}
		autohide={!autoOpen}
		class="dms-popover"
		position="bottom" has-arrow={false}
	>
		<WorkspaceDockPopover {workspaces} onclose={closePopover} />
	</popover>

	{#each visibleEntries as entry (entry.ws.id)}
		{@const isWsActive = entry.ws.is_focused || entry.ws.is_active}
		{@const isEmpty = entry.groups.length === 0}
		{#if isEmpty}
			<button
				class="dms-pill icon-only ws-empty-pill"
				class:active={isWsActive}
				class:urgent={entry.ws.is_urgent}
				valign="center"
				tooltip={entry.ws.name
					? `Workspace ${entry.ws.idx} (${entry.ws.name}) · Empty · Click: Focus · Right-click: Menu`
					: `Workspace ${entry.ws.idx} · Empty · Click: Focus · Right-click: Menu`}
				onclick={() => niri.focusWorkspace(entry.ws.idx)}
				onrightclick={() => wsCtxMenus.get(entry.ws.id)?.open()}
			>
				<ContextMenu
					items={buildWorkspaceMenu(entry.ws, entry.wsWindows, workspaces)}
					onbind={(api) => wsCtxMenus.set(entry.ws.id, api)}
				/>
				<label class="ws-idx-label dms-num" class:active={isWsActive}>{entry.ws.idx}</label>
			</button>
		{:else}
			<box
				class="dms-pill ws-group"
				class:active={isWsActive}
				class:urgent={entry.ws.is_urgent}
				spacing={1}
				valign="center"
				onrightclick={() => wsCtxMenus.get(entry.ws.id)?.open()}
			>
				<ContextMenu
					items={buildWorkspaceMenu(entry.ws, entry.wsWindows, workspaces)}
					onbind={(api) => wsCtxMenus.set(entry.ws.id, api)}
				/>

				<!-- Clean numeric workspace trigger -->
				<button
					class="ws-idx-btn"
					class:active={isWsActive}
					valign="center"
					tooltip={entry.ws.name
						? `Workspace ${entry.ws.idx} (${entry.ws.name}) · ${entry.wsWindows.length} windows · Click: Focus · Right-click: Menu`
						: `Workspace ${entry.ws.idx} · ${entry.wsWindows.length} windows · Click: Focus · Right-click: Menu`}
					onclick={() => niri.focusWorkspace(entry.ws.idx)}
					onrightclick={() => wsCtxMenus.get(entry.ws.id)?.open()}
				>
					<label class="ws-idx-label dms-num" class:active={isWsActive}>{entry.ws.idx}</label>
				</button>

				<box class="ws-sep" valign="center" />

				<!-- Consolidated app/window chips inside this workspace -->
				{#each entry.groups as group (`${entry.ws.id}:${group.key}`)}
					{@const menuKey = `${entry.ws.id}:${group.key}`}
					{@const info = resolveAppInfo(group.appId)}
					<button
						class="ws-app-chip"
						class:focused={group.isFocused}
						class:urgent={group.isUrgent}
						valign="center"
						tooltip={groupTooltip(group, entry.ws)}
						{@attach getChipAttachment(menuKey)}
						onclick={() => handleGroupClick(group)}
						onrightclick={() => groupCtxMenus.get(menuKey)?.open()}
					>
						<ContextMenu
							items={group.count > 1
								? buildAppGroupMenu(group, entry.ws, workspaces)
								: buildSingleWindowMenu(group.primaryWindow, workspaces)}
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
											halign={group.count > 1 ? 'start' : 'center'}
											valign={group.count > 1 ? 'start' : 'center'}
										/>
									{:else}
										<image
											icon-name={info.iconName}
											pixel-size={15}
											halign={group.count > 1 ? 'start' : 'center'}
											valign={group.count > 1 ? 'start' : 'center'}
										/>
									{/if}
								{:else}
									<MatIcon
										name="web_asset"
										size={15}
										class={group.isFocused ? 'dms-primary-icon' : 'dms-muted'}
									/>
								{/if}

								{#if group.count > 1}
									<label
										type="overlay"
										class="ws-count-badge dms-num"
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
									/>
								{/if}
							</overlay>

							{#if group.isFocused}
								<label class="dms-focused-app">{formatFocusedAppName(group)}</label>
							{/if}
						</box>
					</button>
				{/each}
			</box>
		{/if}
	{/each}

	{#if smart.hiddenCount > 0}
		<button
			class="dms-pill icon-only ws-overflow-btn"
			valign="center"
			tooltip="{smart.hiddenCount} more workspace{smart.hiddenCount === 1 ? '' : 's'} · Click: All Workspaces · Right-click: Niri Menu"
			onclick={openPopover}
			onrightclick={() => niriCtxMenu?.open()}
		>
			<label class="ws-idx-label dms-num">+{smart.hiddenCount}</label>
		</button>
	{/if}
</box>
