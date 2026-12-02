/**
 * Pure spatial ordering, per-workspace app consolidation, and Smart Workspaces selection
 * for the unified Niri Workspace & Window Dock (`src/modules/applets/workspaces/workspace-dock.ts`).
 */

export interface NiriWorkspace {
	id: number;
	idx: number;
	name: string | null;
	output: string | null;
	is_urgent: boolean;
	is_active: boolean;
	is_focused: boolean;
	active_window_id: number | null;
}

export interface NiriWindowLayout {
	pos_in_scrolling_layout?: [number, number] | null;
	tile_size?: [number, number];
	window_size?: [number, number];
}

export interface NiriWindow {
	id: number;
	title: string;
	app_id: string;
	pid?: number;
	workspace_id: number | null;
	is_focused: boolean;
	is_floating: boolean;
	is_urgent: boolean;
	layout?: NiriWindowLayout;
	focus_timestamp?: { secs: number; nanos: number } | null;
}

export interface AppWindowGroup {
	/** Stable per-workspace group key (normalized app_id or fallback window id). */
	key: string;
	appId: string;
	windows: NiriWindow[];
	count: number;
	focusedWindow: NiriWindow | null;
	/** Focused instance if present, otherwise most-recently-focused, otherwise first. */
	primaryWindow: NiriWindow;
	isFocused: boolean;
	isUrgent: boolean;
	hasFloating: boolean;
	/** Spatial column index (0-based/1-based from Niri scrolling layout, Infinity for floating). */
	colPos: number;
	rowPos: number;
}

export interface SmartWorkspacesResult {
	visible: NiriWorkspace[];
	hidden: NiriWorkspace[];
	hiddenCount: number;
}

function focusTimestampScore(win: NiriWindow): number {
	const ts = win.focus_timestamp;
	if (!ts) return 0;
	return (Number(ts.secs) || 0) * 1e9 + (Number(ts.nanos) || 0);
}

function windowSpatialPos(win: NiriWindow): [number, number] {
	if (win.is_floating) return [Number.POSITIVE_INFINITY, win.id];
	const pos = win.layout?.pos_in_scrolling_layout;
	if (Array.isArray(pos) && pos.length >= 2) {
		const col = Number(pos[0]);
		const row = Number(pos[1]);
		if (Number.isFinite(col) && Number.isFinite(row)) return [col, row];
	}
	return [Number.MAX_SAFE_INTEGER - 1, win.id];
}

/**
 * Orders windows inside a workspace left-to-right, top-to-bottom matching Niri's scrolling ribbon,
 * with floating windows placed cleanly at the end.
 */
export function sortWorkspaceWindows(windows: readonly NiriWindow[]): NiriWindow[] {
	return [...windows].sort((a, b) => {
		const [ac, ar] = windowSpatialPos(a);
		const [bc, br] = windowSpatialPos(b);
		if (ac !== bc) return ac - bc;
		if (ar !== br) return ar - br;
		return a.id - b.id;
	});
}

export function normalizeAppKey(win: NiriWindow): string {
	const raw = (win.app_id || '').trim().toLowerCase();
	return raw || `__win_${win.id}`;
}

/**
 * Consolidates windows sharing the same `app_id` inside a single workspace into compact groups
 * with count badges, preserving Niri's spatial left-to-right order of each group's first window.
 */
export function groupWorkspaceWindows(windows: readonly NiriWindow[]): AppWindowGroup[] {
	const sorted = sortWorkspaceWindows(windows);
	const byKey = new Map<string, NiriWindow[]>();
	for (const w of sorted) {
		const key = normalizeAppKey(w);
		const list = byKey.get(key);
		if (list) list.push(w);
		else byKey.set(key, [w]);
	}

	const groups: AppWindowGroup[] = [];
	for (const [key, list] of byKey.entries()) {
		const focusedWindow = list.find((w) => w.is_focused) ?? null;
		let primaryWindow = focusedWindow ?? list[0];
		if (!focusedWindow && list.length > 1) {
			let bestTs = -1;
			for (const w of list) {
				const ts = focusTimestampScore(w);
				if (ts > bestTs) {
					bestTs = ts;
					primaryWindow = w;
				}
			}
		}
		const [colPos, rowPos] = windowSpatialPos(list[0]);
		groups.push({
			key,
			appId: list[0].app_id || '',
			windows: list,
			count: list.length,
			focusedWindow,
			primaryWindow,
			isFocused: focusedWindow !== null,
			isUrgent: list.some((w) => w.is_urgent),
			hasFloating: list.some((w) => w.is_floating),
			colPos,
			rowPos
		});
	}

	groups.sort((a, b) => {
		if (a.colPos !== b.colPos) return a.colPos - b.colPos;
		if (a.rowPos !== b.rowPos) return a.rowPos - b.rowPos;
		return a.primaryWindow.id - b.primaryWindow.id;
	});

	return groups;
}

/**
 * Cycles to the next/previous window inside a consolidated app group (for scroll-wheel cycling).
 */
export function pickCycledGroupWindow(
	group: AppWindowGroup,
	currentFocusedId: number | null,
	delta: 1 | -1
): NiriWindow {
	if (group.windows.length <= 1) return group.primaryWindow;
	const curIdx =
		currentFocusedId !== null ? group.windows.findIndex((w) => w.id === currentFocusedId) : -1;
	if (curIdx < 0) return group.primaryWindow;
	const nextIdx = (curIdx + delta + group.windows.length) % group.windows.length;
	return group.windows[nextIdx];
}

/**
 * Smart Workspaces selector: displays at most `maxVisible` (default 3) workspaces on the bar
 * while ALWAYS preserving:
 * 1. The active/focused workspace
 * 2. Any urgent workspaces
 * 3. Occupied workspaces nearest to the active workspace
 * 4. Remaining nearest empty workspaces (up to `maxVisible`)
 *
 * Output `visible` is always sorted ascending by workspace `idx`.
 */
export function selectSmartWorkspaces(
	workspaces: readonly NiriWorkspace[],
	windows: readonly NiriWindow[],
	maxVisible = 3
): SmartWorkspacesResult {
	const sorted = [...workspaces].sort((a, b) => a.idx - b.idx);
	if (sorted.length <= maxVisible) {
		return { visible: sorted, hidden: [], hiddenCount: 0 };
	}

	const occupiedIds = new Set<number>();
	for (const w of windows) {
		if (w.workspace_id != null) occupiedIds.add(w.workspace_id);
	}

	const active = sorted.find((w) => w.is_focused) ?? sorted.find((w) => w.is_active) ?? sorted[0];
	const activeIdx = active ? active.idx : 1;

	const chosen = new Set<number>();
	const tryAdd = (ws: NiriWorkspace) => {
		if (chosen.size < maxVisible) chosen.add(ws.id);
	};

	// 1. Active/focused workspace
	if (active) tryAdd(active);

	// 2. Urgent workspaces
	for (const ws of sorted) {
		if (ws.is_urgent) tryAdd(ws);
	}

	// 3. Nearest occupied workspaces to active
	const occupied = sorted
		.filter((ws) => !chosen.has(ws.id) && (occupiedIds.has(ws.id) || ws.active_window_id != null))
		.sort((a, b) => Math.abs(a.idx - activeIdx) - Math.abs(b.idx - activeIdx) || a.idx - b.idx);
	for (const ws of occupied) tryAdd(ws);

	// 4. Nearest remaining (empty) workspaces
	const remaining = sorted
		.filter((ws) => !chosen.has(ws.id))
		.sort((a, b) => Math.abs(a.idx - activeIdx) - Math.abs(b.idx - activeIdx) || a.idx - b.idx);
	for (const ws of remaining) tryAdd(ws);

	const visible = sorted.filter((ws) => chosen.has(ws.id));
	const hidden = sorted.filter((ws) => !chosen.has(ws.id));
	return { visible, hidden, hiddenCount: hidden.length };
}
