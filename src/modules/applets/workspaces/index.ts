/**
 * Uniform Workspaces & Window Dock Applet Module (`src/modules/applets/workspaces/index.ts`).
 *
 * - Strictly consumes ONLY local `./deps.types.ts` (`'compositor'`), `#ui`, `#gtk`, and `#host`.
 * - ZERO import-time side effects.
 * - Works identically in `bar`, `dash`, `control-center`, or standalone.
 */

import type {
	CompositorContract,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from './deps.types.ts';
import { apps } from '#sys/desktop';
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

interface CachedDesktopInfo extends AppDisplayInfo {
	matchedDesktop: boolean;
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

const MAX_APP_INFO_CACHE = 256;

let activeCtx: ModuleContext<WorkspacesConfig> | null = null;
const appInfoCache = new Map<string, CachedDesktopInfo>();

function fireAndForget(promise: Promise<unknown> | undefined): void {
	void promise?.catch(() => {});
}

export function getWorkspacesContext(): ModuleContext<WorkspacesConfig> | null {
	return activeCtx;
}

export function normalizeAppKey(appId: string | null | undefined): string {
	return (appId ?? '').trim().toLowerCase() || '__unknown__';
}

function prettifySegment(raw: string): string {
	return raw
		.replace(/[-_]+/g, ' ')
		.trim()
		.replace(/\b\w/g, (ch) => ch.toUpperCase()) || 'Window';
}

function extractTitleBrand(title: string | undefined): string | null {
	const t = (title ?? '').trim();
	if (!t) return null;
	const parts = t.split(/\s+(?:\||-|—)\s+/).map((p) => p.trim()).filter(Boolean);
	if (parts.length > 1) {
		const tail = parts[parts.length - 1];
		if (tail.length >= 2 && tail.length <= 28) return tail;
	}
	return t.length <= 24 ? t : null;
}

function prettifyAppId(appId: string, title?: string): string {
	const cleaned = appId.trim();
	if (!cleaned) return extractTitleBrand(title) ?? 'Window';

	const pwaMatch = /^(?:chrome|chromium|brave|msedge|vivaldi|helium)-(.+?)-Default$/i.exec(cleaned);
	if (pwaMatch) {
		const rawHost = pwaMatch[1].replace(/_+$/, '');
		if (/^[a-p]{32}$/i.test(rawHost)) {
			return extractTitleBrand(title) ?? 'Web App';
		}
		const brand = extractTitleBrand(title);
		if (brand) return brand;
		if (rawHost.includes('.')) {
			const host = rawHost.replace(/^www\./i, '');
			const labels = host.split('.').filter(Boolean);
			const primary =
				labels.length >= 2 && labels[0].toLowerCase() === 'music'
					? `${labels[1]} ${labels[0]}`
					: (labels[0] ?? host);
			return prettifySegment(primary);
		}
		return prettifySegment(rawHost);
	}

	const segments = cleaned.split('.');
	const tail = segments[segments.length - 1] || cleaned;
	return prettifySegment(tail);
}

function lookupDesktopEntry(appId: string | null | undefined): CachedDesktopInfo {
	const key = normalizeAppKey(appId);
	const cached = appInfoCache.get(key);
	if (cached) return cached;

	const raw = (appId ?? '').trim();
	let displayName = prettifyAppId(raw);
	let iconName: string | null = null;
	let matchedDesktop = false;

	if (raw) {
		try {
			const candidates = [
				raw.endsWith('.desktop') ? raw : `${raw}.desktop`,
				`${raw.toLowerCase()}.desktop`
			];
			let desktopInfo = null;
			for (const cand of candidates) {
				desktopInfo = apps.find(cand);
				if (desktopInfo) break;
			}
			if (!desktopInfo) {
				desktopInfo = apps.search?.(raw)?.[0] ?? null;
			}
			if (desktopInfo) {
				matchedDesktop = true;
				if (desktopInfo.name.trim()) {
					displayName = desktopInfo.name.trim();
				}
				const candidateIcon =
					desktopInfo.iconNames?.[0] ??
					desktopInfo.iconPath ??
					desktopInfo.icon ??
					null;
				if (candidateIcon && !candidateIcon.startsWith('. ')) {
					iconName = candidateIcon;
				}
			}
		} catch {
			// Fallback to prettified appId
		}
	}

	const info: CachedDesktopInfo = { displayName, iconName, matchedDesktop };
	if (appInfoCache.size >= MAX_APP_INFO_CACHE) {
		const oldestKey = appInfoCache.keys().next().value;
		if (oldestKey !== undefined) appInfoCache.delete(oldestKey);
	}
	appInfoCache.set(key, info);
	return info;
}

/** Lazily resolves display name and theme/file icon for a Wayland `appId` via `#sys/desktop`. */
export function resolveAppDisplay(appId: string | null | undefined): AppDisplayInfo {
	const { displayName, iconName } = lookupDesktopEntry(appId);
	return { displayName, iconName };
}

/** Resolves display name & icon for a compositor window, preferring live toplevel/PWA icons. */
export function resolveWindowDisplay(
	win: Pick<WindowInfo, 'appId' | 'title' | 'iconName'>
): AppDisplayInfo {
	const entry = lookupDesktopEntry(win.appId);
	const liveIcon =
		typeof win.iconName === 'string' && win.iconName.trim() ? win.iconName.trim() : null;
	const displayName = entry.matchedDesktop
		? entry.displayName
		: prettifyAppId(win.appId || '', win.title);
	// Prefer live compositor image files (e.g. xdg-toplevel-icon PNGs, browser favicons),
	// but let an exact `.desktop` file icon beat a compositor-guessed bare theme name.
	const iconName =
		liveIcon?.startsWith('/')
			? liveIcon
			: entry.matchedDesktop && entry.iconName?.startsWith('/')
				? entry.iconName
				: (liveIcon ?? entry.iconName);
	return {
		displayName,
		iconName
	};
}

/** Resolves display metadata for a consolidated workspace app group. */
export function resolveGroupDisplay(group: AppWindowGroup): AppDisplayInfo {
	const target = group.focusedWindow ?? group.primaryWindow;
	const targetIcon =
		typeof target.iconName === 'string' && target.iconName.trim() ? target.iconName.trim() : null;
	const fallbackLiveIcon =
		targetIcon ??
		group.windows.find((w) => typeof w.iconName === 'string' && w.iconName.trim())?.iconName?.trim() ??
		null;
	return resolveWindowDisplay({
		appId: target.appId,
		title: target.title,
		iconName: fallbackLiveIcon
	});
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
		const hasAppId = (win.appId ?? '').trim().length > 0;
		const key = hasAppId ? normalizeAppKey(win.appId) : `__win_${String(win.id)}`;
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
	const limit = Number.isFinite(maxVisible) ? Math.max(1, Math.floor(maxVisible)) : 3;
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
		: sorted.filter(
				(ws) =>
					ws.focused ||
					ws.active ||
					ws.urgent ||
					ws.windowCount > 0 ||
					urgentIds.has(ws.id) ||
					occupiedIds.has(ws.id)
			);
	const pool = eligible.length > 0 ? eligible : sorted;

	if (pool.length <= limit) {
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
		if (chosen.size >= limit) break;
		if (ws.urgent || urgentIds.has(ws.id)) chosen.add(ws.id);
	}

	// Next prefer occupied workspaces nearest to active
	const byDist = [...pool].sort(
		(a, b) =>
			Math.abs(a.idx - (activeWs?.idx ?? 1)) - Math.abs(b.idx - (activeWs?.idx ?? 1)) ||
			a.idx - b.idx
	);
	for (const ws of byDist) {
		if (chosen.size >= limit) break;
		if (occupiedIds.has(ws.id) || ws.windowCount > 0) chosen.add(ws.id);
	}

	// Fill remaining slots with closest workspaces
	for (const ws of byDist) {
		if (chosen.size >= limit) break;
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
		fireAndForget(compositor.focusWorkspace(target.id));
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
			action: () => fireAndForget(compositor.focusWindow(win.id))
		},
		{
			id: 'float',
			label: win.floating ? 'Tile Window' : 'Float Window',
			icon: 'picture_in_picture_alt',
			checked: win.floating,
			action: () => fireAndForget(compositor.toggleWindowFloating(win.id))
		},
		{
			id: 'fullscreen',
			label: win.fullscreen ? 'Exit Fullscreen' : 'Fullscreen',
			icon: win.fullscreen ? 'fullscreen_exit' : 'fullscreen',
			checked: win.fullscreen,
			action: () => fireAndForget(compositor.toggleWindowFullscreen(win.id))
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
				action: () => fireAndForget(compositor.moveWindowToWorkspace(win.id, ws.id))
			});
		}
	}

	if (typeof compositor.screencast?.setDynamicCastWindow === 'function') {
		items.push({ id: 'sep-cast', label: '', separator: true });
		items.push({
			id: 'cast-win',
			label: 'Cast This Window',
			icon: 'cast',
			action: () => fireAndForget(compositor.screencast?.setDynamicCastWindow?.(win.id))
		});
	}

	items.push({ id: 'sep-close', label: '', separator: true });
	items.push({
		id: 'close',
		label: 'Close Window',
		icon: 'close',
		danger: true,
		action: () => fireAndForget(compositor.closeWindow(win.id))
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
			action: () => fireAndForget(compositor.focusWindow(w.id))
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
						fireAndForget(compositor.moveWindowToWorkspace(w.id, target.id));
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
				fireAndForget(compositor.closeWindow(w.id));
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
			action: () => fireAndForget(compositor.focusWorkspace(ws.id))
		}
	];

	if (typeof compositor.overview?.toggle === 'function') {
		items.push({
			id: 'overview',
			label: compositor.overview.isOpen ? 'Close Overview' : 'Toggle Overview',
			icon: 'view_carousel',
			checked: compositor.overview.isOpen,
			action: () => fireAndForget(compositor.overview?.toggle())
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
					fireAndForget(compositor.closeWindow(w.id));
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

	if (typeof compositor.overview?.toggle === 'function') {
		items.push({
			id: 'dock-overview',
			label: compositor.overview.isOpen ? 'Close Overview' : 'Toggle Overview',
			icon: 'view_carousel',
			checked: compositor.overview.isOpen,
			action: () => fireAndForget(compositor.overview?.toggle())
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
				action: () => fireAndForget(compositor.focusWorkspace(ws.id))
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
