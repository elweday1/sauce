/**
 * Uniform Workspaces & Window Dock Applet Module (`src/modules/applets/workspaces/index.ts`).
 *
 * - Strictly consumes ONLY `#modules/niri/types` (`'compositor'`), `#ui`, `#gtk`, and `#host/types`.
 * - ZERO import-time side effects.
 * - Works identically in `bar`, `dash`, `control-center`, or standalone.
 */

import type {
	CompositorContract,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from '#modules/niri/types';
import { getGI } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';
import { truncate, type ContextMenuItem } from '#ui';

export interface WorkspacesConfig {
	maxVisible?: number;
	'max-visible'?: number;
	showOverviewButton?: boolean;
	'show-overview-button'?: boolean;
	showFocusedLabel?: boolean;
	'show-focused-label'?: boolean;
	showEmpty?: boolean;
	'show-empty'?: boolean;
}

export interface ResolvedWorkspacesOptions {
	maxVisible: number;
	showOverviewButton: boolean;
	showFocusedLabel: boolean;
	showEmpty: boolean;
}

function parseBoolOption(raw: unknown, fallback: boolean): boolean {
	if (typeof raw === 'boolean') return raw;
	if (raw === 'true' || raw === 'on') return true;
	if (raw === 'false' || raw === 'off') return false;
	return fallback;
}

function parseIntOption(raw: unknown, fallback: number, min: number, max: number): number {
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, Math.round(n)));
}

/** Resolves camelCase and KDL kebab-case workspace applet options with compact `themes.png` defaults. */
export function resolveWorkspacesOptions(
	base?: Partial<WorkspacesConfig> | null,
	override?: Partial<WorkspacesConfig> | null
): ResolvedWorkspacesOptions {
	const merged: Partial<WorkspacesConfig> = { ...(base ?? {}), ...(override ?? {}) };
	return {
		maxVisible: parseIntOption(merged.maxVisible ?? merged['max-visible'], 3, 1, 12),
		showOverviewButton: parseBoolOption(
			merged.showOverviewButton ?? merged['show-overview-button'],
			false
		),
		showFocusedLabel: parseBoolOption(
			merged.showFocusedLabel ?? merged['show-focused-label'],
			false
		),
		showEmpty: parseBoolOption(merged.showEmpty ?? merged['show-empty'], true)
	};
}

export interface AppDisplayInfo {
	displayName: string;
	iconName: string | null;
}

export interface AppWindowGroup {
	key: string;
	appId: string;
	windows: WindowInfo[];
	count: number;
	isFocused: boolean;
	isUrgent: boolean;
	hasFloating: boolean;
	focusedWindow: WindowInfo | null;
	primaryWindow: WindowInfo;
}

export interface SmartWorkspaceSelection {
	visible: WorkspaceInfo[];
	hiddenCount: number;
}

let activeCtx: ModuleContext<WorkspacesConfig> | null = null;
const appInfoCache = new Map<string, AppDisplayInfo>();

export function getWorkspacesContext(): ModuleContext<WorkspacesConfig> | null {
	return activeCtx;
}

export function normalizeAppKey(appId: string | null | undefined): string {
	return (appId ?? '').trim().toLowerCase() || '__unknown__';
}

function prettifyAppId(appId: string): string {
	const cleaned = appId.trim();
	if (!cleaned) return 'Window';
	const segments = cleaned.split('.');
	const tail = segments[segments.length - 1] || cleaned;
	return tail
		.replace(/[-_]+/g, ' ')
		.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Lazily resolves display name and theme/file icon for a Wayland `appId` via `Gio.DesktopAppInfo`. */
export function resolveAppDisplay(appId: string | null | undefined): AppDisplayInfo {
	const key = normalizeAppKey(appId);
	const cached = appInfoCache.get(key);
	if (cached) return cached;

	const raw = (appId ?? '').trim();
	let displayName = prettifyAppId(raw);
	let iconName: string | null = null;

	if (raw) {
		try {
			const GioUnix = getGI('GioUnix', '2.0');
			const DesktopAppInfo = GioUnix?.DesktopAppInfo ?? getGI('Gio', '2.0')?.DesktopAppInfo;
			if (DesktopAppInfo) {
				const candidates = [
					raw.endsWith('.desktop') ? raw : `${raw}.desktop`,
					`${raw.toLowerCase()}.desktop`
				];
				let desktopInfo: any = null;
				for (const cand of candidates) {
					try {
						desktopInfo = DesktopAppInfo.new(cand);
						if (desktopInfo) break;
					} catch {
						// try next candidate
					}
				}
				if (!desktopInfo && typeof DesktopAppInfo.search === 'function') {
					const matches = DesktopAppInfo.search(raw);
					const firstId = matches?.[0]?.[0];
					if (firstId) {
						try {
							desktopInfo = DesktopAppInfo.new(firstId);
						} catch {
							// ignore
						}
					}
				}
				if (desktopInfo) {
					const name = desktopInfo.get_display_name?.() ?? desktopInfo.get_name?.();
					if (typeof name === 'string' && name.trim()) {
						displayName = name.trim();
					}
					const gicon = desktopInfo.get_icon?.();
					if (gicon) {
						if (typeof gicon.get_names === 'function') {
							const names = gicon.get_names();
							if (Array.isArray(names) && names.length > 0 && names[0]) {
								iconName = String(names[0]);
							}
						} else if (typeof gicon.get_file === 'function') {
							const path = gicon.get_file()?.get_path?.();
							if (path) iconName = String(path);
						} else if (typeof gicon.to_string === 'function') {
							const s = String(gicon.to_string());
							if (s && !s.startsWith('. ')) iconName = s;
						}
					}
				}
			}
		} catch {
			// Fallback to prettified appId
		}
	}

	const info: AppDisplayInfo = { displayName, iconName };
	appInfoCache.set(key, info);
	return info;
}

/** Filters compositor workspaces for a given monitor connector (or all workspaces if unmatched). */
export function filterWorkspacesForOutput(
	workspaces: readonly WorkspaceInfo[],
	output: string | null | undefined
): WorkspaceInfo[] {
	const sorted = [...workspaces].sort((a, b) => a.idx - b.idx);
	if (!output) return sorted;
	const matching = sorted.filter((w) => w.output === output);
	return matching.length > 0 ? matching : sorted;
}

/** Groups windows inside a workspace by normalized `appId`, preserving compositor order. */
export function groupWorkspaceWindows(windows: readonly WindowInfo[]): AppWindowGroup[] {
	const groups = new Map<string, AppWindowGroup>();
	for (const win of windows) {
		const key = normalizeAppKey(win.appId);
		const existing = groups.get(key);
		if (!existing) {
			groups.set(key, {
				key,
				appId: win.appId,
				windows: [win],
				count: 1,
				isFocused: win.focused,
				isUrgent: win.urgent,
				hasFloating: win.floating,
				focusedWindow: win.focused ? win : null,
				primaryWindow: win
			});
		} else {
			existing.windows.push(win);
			existing.count += 1;
			if (win.focused) {
				existing.isFocused = true;
				existing.focusedWindow = win;
				existing.primaryWindow = win;
			}
			if (win.urgent) existing.isUrgent = true;
			if (win.floating) existing.hasFloating = true;
		}
	}
	return [...groups.values()];
}

/** Cycles through windows inside a consolidated app group. */
export function pickCycledGroupWindow(
	group: AppWindowGroup,
	focusedId: WindowId | null,
	direction: 1 | -1
): WindowInfo {
	const list = group.windows;
	if (list.length <= 1) return group.primaryWindow;
	const curIdx = list.findIndex((w) => w.id === focusedId);
	if (curIdx < 0) return group.primaryWindow;
	const nextIdx = (curIdx + direction + list.length) % list.length;
	return list[nextIdx] ?? group.primaryWindow;
}

/** Selects up to `maxVisible` highest-priority workspaces (focused, active, urgent, occupied, adjacent). */
export function selectSmartWorkspaces(
	workspaces: readonly WorkspaceInfo[],
	windows: readonly WindowInfo[],
	maxVisible = 3,
	showEmpty = true
): SmartWorkspaceSelection {
	const sorted = [...workspaces].sort((a, b) => a.idx - b.idx);
	const occupiedIds = new Set<WorkspaceId>();
	const urgentIds = new Set<WorkspaceId>();

	for (const win of windows) {
		if (win.workspaceId !== null) {
			occupiedIds.add(win.workspaceId);
			if (win.urgent) urgentIds.add(win.workspaceId);
		}
	}

	const eligible = showEmpty
		? sorted
		: sorted.filter((ws) => ws.focused || ws.active || ws.urgent || urgentIds.has(ws.id) || occupiedIds.has(ws.id));
	const pool = eligible.length > 0 ? eligible : sorted;

	if (pool.length <= maxVisible) {
		return { visible: pool, hiddenCount: Math.max(0, sorted.length - pool.length) };
	}

	const activeIdx = Math.max(
		0,
		pool.findIndex((ws) => ws.focused || ws.active)
	);
	const activeWs = pool[activeIdx];
	const chosen = new Set<WorkspaceId>();

	if (activeWs) chosen.add(activeWs.id);

	// Always include urgent workspaces first
	for (const ws of pool) {
		if (chosen.size >= maxVisible) break;
		if (ws.urgent || urgentIds.has(ws.id)) chosen.add(ws.id);
	}

	// Next prefer occupied workspaces nearest to active
	const byDist = [...pool].sort(
		(a, b) => Math.abs(a.idx - (activeWs?.idx ?? 1)) - Math.abs(b.idx - (activeWs?.idx ?? 1))
	);
	for (const ws of byDist) {
		if (chosen.size >= maxVisible) break;
		if (occupiedIds.has(ws.id) || ws.windowCount > 0) chosen.add(ws.id);
	}

	// Fill remaining slots with closest workspaces
	for (const ws of byDist) {
		if (chosen.size >= maxVisible) break;
		chosen.add(ws.id);
	}

	const visible = pool.filter((ws) => chosen.has(ws.id));
	return { visible, hiddenCount: Math.max(0, sorted.length - visible.length) };
}

/** Shifts focus by `+1` or `-1` across the monitor's workspace list. */
export function focusAdjacentWorkspace(
	compositor: CompositorContract,
	workspaces: readonly WorkspaceInfo[],
	delta: 1 | -1
): void {
	if (workspaces.length <= 1) return;
	const sorted = [...workspaces].sort((a, b) => a.idx - b.idx);
	const curIdx = sorted.findIndex((w) => w.focused || w.active);
	const base = curIdx >= 0 ? curIdx : 0;
	const nextIdx = Math.max(0, Math.min(sorted.length - 1, base + delta));
	const target = sorted[nextIdx];
	if (target && nextIdx !== base) {
		void compositor.focusWorkspace(target.id);
	}
}

/** Builds a lazy context menu for a single window (Focus, Move to Workspace, Float, Fullscreen, Close). */
export function buildWindowMenuItems(
	win: WindowInfo,
	workspaces: readonly WorkspaceInfo[],
	compositor: CompositorContract
): ContextMenuItem[] {
	const info = resolveAppDisplay(win.appId);
	const items: ContextMenuItem[] = [
		{ id: 'hdr-win', label: truncate(win.title || info.displayName, 26), section: true },
		{
			id: 'focus',
			label: 'Focus Window',
			icon: 'center_focus_strong',
			checked: win.focused,
			action: () => void compositor.focusWindow(win.id)
		},
		{
			id: 'float',
			label: win.floating ? 'Tile Window' : 'Float Window',
			icon: 'picture_in_picture_alt',
			checked: win.floating,
			action: () => void compositor.toggleWindowFloating(win.id)
		},
		{
			id: 'fullscreen',
			label: win.fullscreen ? 'Exit Fullscreen' : 'Fullscreen',
			icon: win.fullscreen ? 'fullscreen_exit' : 'fullscreen',
			checked: win.fullscreen,
			action: () => void compositor.toggleWindowFullscreen(win.id)
		}
	];

	if (workspaces.length > 1) {
		items.push({ id: 'sep-move', label: '', separator: true });
		items.push({ id: 'hdr-move', label: 'Move to Workspace', section: true });
		for (const ws of workspaces) {
			const isHere = win.workspaceId === ws.id;
			items.push({
				id: `move-${String(ws.id)}`,
				label: ws.name ? `Workspace ${ws.idx} · ${ws.name}` : `Workspace ${ws.idx}`,
				icon: 'drive_file_move',
				checked: isHere,
				disabled: isHere,
				action: () => void compositor.moveWindowToWorkspace(win.id, ws.id)
			});
		}
	}

	if (compositor.screencast) {
		items.push({ id: 'sep-cast', label: '', separator: true });
		items.push({
			id: 'cast-win',
			label: 'Cast This Window',
			icon: 'cast',
			action: () => void compositor.screencast?.setDynamicCastWindow(win.id)
		});
	}

	items.push({ id: 'sep-close', label: '', separator: true });
	items.push({
		id: 'close',
		label: 'Close Window',
		icon: 'close',
		danger: true,
		action: () => void compositor.closeWindow(win.id)
	});

	return items;
}

/** Builds a lazy context menu for a grouped multi-window app chip. */
export function buildGroupMenuItems(
	group: AppWindowGroup,
	ws: WorkspaceInfo,
	workspaces: readonly WorkspaceInfo[],
	compositor: CompositorContract
): ContextMenuItem[] {
	const info = resolveAppDisplay(group.appId);
	const items: ContextMenuItem[] = [
		{ id: 'hdr-grp', label: `${truncate(info.displayName, 20)} (${group.count})`, section: true }
	];

	for (const w of group.windows) {
		items.push({
			id: `focus-${String(w.id)}`,
			label: truncate(w.title || info.displayName, 26),
			icon: w.focused ? 'radio_button_checked' : 'web_asset',
			checked: w.focused,
			action: () => void compositor.focusWindow(w.id)
		});
	}

	if (workspaces.length > 1) {
		items.push({ id: 'sep-mv', label: '', separator: true });
		items.push({ id: 'hdr-mv', label: 'Move All to Workspace', section: true });
		for (const target of workspaces) {
			if (target.id === ws.id) continue;
			items.push({
				id: `mvall-${String(target.id)}`,
				label: target.name ? `Workspace ${target.idx} · ${target.name}` : `Workspace ${target.idx}`,
				icon: 'drive_file_move',
				action: () => {
					for (const w of group.windows) {
						void compositor.moveWindowToWorkspace(w.id, target.id);
					}
				}
			});
		}
	}

	items.push({ id: 'sep-cl', label: '', separator: true });
	items.push({
		id: 'close-all',
		label: `Close All ${group.count} Windows`,
		icon: 'delete_sweep',
		danger: true,
		action: () => {
			for (const w of group.windows) {
				void compositor.closeWindow(w.id);
			}
		}
	});

	return items;
}

/** Builds a lazy context menu for a workspace chip. */
export function buildWorkspaceMenuItems(
	ws: WorkspaceInfo,
	wsWindows: readonly WindowInfo[],
	compositor: CompositorContract
): ContextMenuItem[] {
	const items: ContextMenuItem[] = [
		{
			id: 'hdr-ws',
			label: ws.name ? `Workspace ${ws.idx} · ${ws.name}` : `Workspace ${ws.idx}`,
			section: true
		},
		{
			id: 'focus-ws',
			label: 'Switch to Workspace',
			icon: 'workspaces',
			checked: ws.focused || ws.active,
			action: () => void compositor.focusWorkspace(ws.id)
		}
	];

	if (compositor.overview) {
		items.push({
			id: 'overview',
			label: compositor.overview.isOpen ? 'Close Overview' : 'Toggle Overview',
			icon: 'view_carousel',
			checked: compositor.overview.isOpen,
			action: () => void compositor.overview?.toggle()
		});
	}

	if (wsWindows.length > 0) {
		items.push({ id: 'sep-ws', label: '', separator: true });
		items.push({
			id: 'close-ws',
			label: `Close All ${wsWindows.length} Window${wsWindows.length === 1 ? '' : 's'}`,
			icon: 'delete_sweep',
			danger: true,
			action: () => {
				for (const w of wsWindows) {
					void compositor.closeWindow(w.id);
				}
			}
		});
	}

	return items;
}

/** Builds the 4th-level generic dock / compositor context menu (Overview, All Workspaces, Quick Switch). */
export function buildDockMenuItems(
	workspaces: readonly WorkspaceInfo[],
	compositor: CompositorContract,
	onOpenAll?: () => void
): ContextMenuItem[] {
	const items: ContextMenuItem[] = [
		{ id: 'hdr-dock', label: 'Workspaces', section: true }
	];

	if (compositor.overview) {
		items.push({
			id: 'dock-overview',
			label: compositor.overview.isOpen ? 'Close Overview' : 'Toggle Overview',
			icon: 'view_carousel',
			checked: compositor.overview.isOpen,
			action: () => void compositor.overview?.toggle()
		});
	}

	if (onOpenAll) {
		items.push({
			id: 'dock-all',
			label: 'Manage All Workspaces…',
			icon: 'workspaces',
			action: () => onOpenAll()
		});
	}

	if (workspaces.length > 0) {
		items.push({ id: 'sep-dock-ws', label: '', separator: true });
		items.push({ id: 'hdr-dock-ws', label: 'Switch Workspace', section: true });
		for (const ws of workspaces.slice(0, 9)) {
			items.push({
				id: `dock-ws-${String(ws.id)}`,
				label: ws.name ? `Workspace ${ws.idx} · ${ws.name}` : `Workspace ${ws.idx}`,
				icon: ws.focused || ws.active ? 'radio_button_checked' : 'workspaces',
				checked: ws.focused || ws.active,
				action: () => void compositor.focusWorkspace(ws.id)
			});
		}
	}

	return items;
}

export const workspacesModule: ModuleBehavior<WorkspacesConfig> = {
	surfaces: {
		pill: () => import('./WorkspacesPill.svelte').then((m) => m.default),
		panel: () => import('./WorkspacesPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	start(ctx) {
		activeCtx = ctx;
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
			appInfoCache.clear();
		});
	}
};

export default workspacesModule;
