/**
 * 4-level contextual menu builders for the unified Niri Workspace & Window Dock:
 * 1. Single Window Menu (per-window Niri `--id` / `--window-id` actions)
 * 2. Consolidated App Group Menu (instance picker + group actions + launch new)
 * 3. Workspace Menu (focus, reorder, center columns, close all in workspace)
 * 4. Generic Niri Compositor Menu (overview, hotkeys, reload config, cast, screenshots)
 */

import { copyToClipboard } from 'svelte-gjs';
import { truncate, type ContextMenuItem } from '../../shell/index.js';
import {
	niri,
	resolveAppInfo,
	type NiriWindow,
	type NiriWorkspace
} from '../../services/niri.svelte.ts';
import type { AppWindowGroup } from '../../lib/workspace-dock.js';

function workspaceLabel(ws: NiriWorkspace): string {
	return ws.name ? `WS ${ws.idx} · ${ws.name}` : `Workspace ${ws.idx}`;
}

export function buildSingleWindowMenu(
	win: NiriWindow,
	workspaces: readonly NiriWorkspace[]
): ContextMenuItem[] {
	const info = resolveAppInfo(win.app_id);
	const ws = workspaces.find((w) => w.id === win.workspace_id);
	const otherWorkspaces = workspaces.filter((w) => w.id !== win.workspace_id).slice(0, 5);
	const header = ws
		? `${truncate(info.displayName || 'Window', 16)} · WS ${ws.idx}`
		: truncate(info.displayName || 'Window', 22);

	const items: ContextMenuItem[] = [{ id: 'hdr', label: header, section: true }];

	if (!win.is_focused) {
		items.push({
			id: 'focus',
			label: 'Focus Window',
			icon: 'open_in_new',
			action: () => niri.focusWindow(win.id)
		});
	}

	items.push(
		{
			id: 'float',
			label: win.is_floating ? 'Tile Window' : 'Float Window',
			icon: 'picture_in_picture_alt',
			checked: win.is_floating,
			action: () => niri.toggleFloating(win.id)
		},
		{
			id: 'max',
			label: 'Maximize Column',
			icon: 'open_in_full',
			action: () => niri.maximizeColumn(win.id)
		},
		{
			id: 'center',
			label: 'Center Column',
			icon: 'align_horizontal_center',
			action: () => niri.centerColumn(win.id)
		},
		{
			id: 'tabbed',
			label: 'Toggle Tabbed Column',
			icon: 'tab',
			action: () => niri.toggleColumnTabbedDisplay(win.id)
		},
		{
			id: 'full',
			label: 'Toggle Fullscreen',
			icon: 'fullscreen',
			action: () => niri.toggleFullscreen(win.id)
		}
	);

	if (otherWorkspaces.length > 0) {
		items.push({ id: 'sep-ws', label: '', separator: true });
		for (const target of otherWorkspaces) {
			items.push({
				id: `mv-ws-${target.id}`,
				label: `Move to ${workspaceLabel(target)}`,
				icon: 'drive_file_move',
				action: () => niri.moveWindowToWorkspace(target.idx, win.id, false)
			});
		}
	}

	items.push(
		{ id: 'sep-util', label: '', separator: true },
		{
			id: 'cast',
			label: 'Set as Dynamic Cast Target',
			icon: 'cast',
			action: () => niri.setDynamicCastWindow(win.id)
		},
		{
			id: 'copy',
			label: 'Copy Window Title',
			icon: 'content_copy',
			action: () => copyToClipboard(win.title || info.displayName)
		},
		{
			id: 'close',
			label: 'Close Window',
			icon: 'close',
			danger: true,
			action: () => niri.closeWindowById(win.id)
		}
	);

	return items;
}

export function buildAppGroupMenu(
	group: AppWindowGroup,
	ws: NiriWorkspace,
	workspaces: readonly NiriWorkspace[]
): ContextMenuItem[] {
	const info = resolveAppInfo(group.appId);
	const appLabel = info.displayName || group.appId || 'App';
	const otherWorkspaces = workspaces.filter((w) => w.id !== ws.id).slice(0, 4);
	const ids = group.windows.map((w) => w.id);

	const items: ContextMenuItem[] = [
		{ id: 'hdr', label: `${truncate(appLabel, 15)} · ${group.count} (WS ${ws.idx})`, section: true }
	];

	// Every instance in this consolidated group for instant jump
	for (const w of group.windows.slice(0, 8)) {
		const col = w.layout?.pos_in_scrolling_layout?.[0];
		const suffix = w.is_floating ? ' · Float' : col ? ` · Col ${col}` : '';
		const rawTitle = (w.title || appLabel).trim();
		items.push({
			id: `inst-${w.id}`,
			label: `${truncate(rawTitle, 22)}${suffix}`,
			icon: w.is_focused ? 'radio_button_checked' : 'web_asset',
			checked: w.is_focused,
			action: () => niri.focusWindow(w.id)
		});
	}

	items.push({ id: 'sep-app', label: '', separator: true });

	if (group.appId) {
		items.push({
			id: 'new-win',
			label: `New ${truncate(appLabel, 14)} Window`,
			icon: 'add_box',
			action: () => niri.launchApp(group.appId)
		});
	}

	if (group.focusedWindow) {
		const fw = group.focusedWindow;
		items.push(
			{
				id: 'fw-float',
				label: fw.is_floating ? 'Tile Active Window' : 'Float Active Window',
				icon: 'picture_in_picture_alt',
				checked: fw.is_floating,
				action: () => niri.toggleFloating(fw.id)
			},
			{
				id: 'fw-tab',
				label: 'Toggle Tabbed Column',
				icon: 'tab',
				action: () => niri.toggleColumnTabbedDisplay(fw.id)
			}
		);
	}

	if (otherWorkspaces.length > 0) {
		items.push({ id: 'sep-mv', label: '', separator: true });
		for (const target of otherWorkspaces) {
			items.push({
				id: `mv-all-${target.id}`,
				label: `Move All ${group.count} to ${workspaceLabel(target)}`,
				icon: 'drive_file_move',
				action: () => niri.moveWindowsToWorkspace(ids, target.idx)
			});
		}
	}

	items.push(
		{ id: 'sep-close', label: '', separator: true },
		{
			id: 'close-all',
			label: `Close All ${group.count} ${truncate(appLabel, 12)}`,
			icon: 'delete_sweep',
			danger: true,
			action: () => niri.closeWindows(ids)
		}
	);

	return items;
}

export function buildWorkspaceMenu(
	ws: NiriWorkspace,
	wsWindows: readonly NiriWindow[],
	workspaces: readonly NiriWorkspace[]
): ContextMenuItem[] {
	const countText =
		wsWindows.length === 0 ? 'Empty' : `${wsWindows.length} window${wsWindows.length === 1 ? '' : 's'}`;
	const items: ContextMenuItem[] = [
		{ id: 'hdr', label: `${workspaceLabel(ws)} · ${countText}`, section: true },
		{
			id: 'focus-ws',
			label: 'Focus Workspace',
			icon: 'workspaces',
			checked: ws.is_focused || ws.is_active,
			action: () => niri.focusWorkspace(ws.idx)
		},
		{
			id: 'center-vis',
			label: 'Center Visible Columns',
			icon: 'align_horizontal_center',
			action: () => {
				if (!ws.is_focused) niri.focusWorkspace(ws.idx);
				niri.centerVisibleColumns();
			}
		},
		{
			id: 'ws-up',
			label: 'Move Workspace Up',
			icon: 'arrow_upward',
			disabled: ws.idx <= 1,
			action: () => niri.moveWorkspaceUp(ws.idx)
		},
		{
			id: 'ws-down',
			label: 'Move Workspace Down',
			icon: 'arrow_downward',
			disabled: ws.idx >= workspaces.length,
			action: () => niri.moveWorkspaceDown(ws.idx)
		},
		{ id: 'sep-niri', label: '', separator: true },
		{
			id: 'ov',
			label: 'Toggle Niri Overview',
			icon: 'view_carousel',
			action: () => niri.toggleOverview()
		},
		{
			id: 'float-focus',
			label: 'Switch Float / Tile Focus',
			icon: 'layers',
			action: () => niri.switchFocusBetweenFloatingAndTiling()
		}
	];

	if (wsWindows.length > 0) {
		items.push(
			{ id: 'sep-danger', label: '', separator: true },
			{
				id: 'close-ws',
				label: `Close All ${wsWindows.length} Window${wsWindows.length === 1 ? '' : 's'}`,
				icon: 'delete_sweep',
				danger: true,
				action: () => niri.closeWindows(wsWindows.map((w) => w.id))
			}
		);
	}

	return items;
}

export function buildNiriMenu(workspaces: readonly NiriWorkspace[]): ContextMenuItem[] {
	return [
		{ id: 'hdr-niri', label: 'Niri Compositor', section: true },
		{
			id: 'ov',
			label: 'Toggle Overview',
			icon: 'view_carousel',
			checked: niri.overviewOpen,
			action: () => niri.toggleOverview()
		},
		{
			id: 'prev-win',
			label: 'Focus Previous Window',
			icon: 'history',
			action: () => niri.focusWindowPrevious()
		},
		{
			id: 'float-tile',
			label: 'Switch Float / Tile Focus',
			icon: 'layers',
			action: () => niri.switchFocusBetweenFloatingAndTiling()
		},
		{
			id: 'center-vis',
			label: 'Center Visible Columns',
			icon: 'align_horizontal_center',
			action: () => niri.centerVisibleColumns()
		},
		{ id: 'sep-ws', label: '', separator: true },
		...workspaces.map((ws) => ({
			id: `jump-${ws.id}`,
			label: workspaceLabel(ws),
			icon: 'workspaces',
			checked: ws.is_focused || ws.is_active,
			action: () => niri.focusWorkspace(ws.idx)
		})),
		{ id: 'sep-tools', label: '', separator: true },
		{
			id: 'hotkeys',
			label: 'Show Hotkey Overlay',
			icon: 'keyboard',
			action: () => niri.showHotkeyOverlay()
		},
		{
			id: 'clear-cast',
			label: 'Clear Dynamic Cast',
			icon: 'cast_connected',
			action: () => niri.clearDynamicCastTarget()
		},
		{
			id: 'reload-niri',
			label: 'Reload Niri Config',
			icon: 'refresh',
			action: () => niri.reloadConfig()
		}
	];
}
