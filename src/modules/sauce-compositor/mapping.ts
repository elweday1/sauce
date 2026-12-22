/** Extracted from index.svelte.ts (pure refactor). */
import type { RawSauceCast, RawSauceOutput, RawSauceWindow, RawSauceWorkspace } from './ipc.ts';
import type {
	BindAction,
	CastSessionInfo,
	OutputInfo,
	OutputMode,
	OutputTransform,
	WindowId,
	WindowInfo,
	WorkspaceInfo
} from './types.ts';
import { readTextSync } from '#sys/fs';
import type { WmColumnInfo, WmColumnTab } from '#ui';

export function normalizeTransform(raw: string | undefined | null): OutputTransform {
	const t = String(raw ?? 'Normal')
		.trim()
		.toLowerCase()
		.replace(/[_\s]+/g, '');
	switch (t) {
		case '90':
		case 'rotated90':
			return '90';
		case '180':
		case 'rotated180':
			return '180';
		case '270':
		case 'rotated270':
			return '270';
		case 'flipped':
			return 'flipped';
		case 'flipped90':
		case 'flipped-90':
			return 'flipped-90';
		case 'flipped180':
		case 'flipped-180':
			return 'flipped-180';
		case 'flipped270':
		case 'flipped-270':
			return 'flipped-270';
		default:
			return 'normal';
	}
}

export function toTransformEnum(transform: OutputTransform): string {
	switch (transform) {
		case 'normal':
			return 'Normal';
		case '90':
			return '90';
		case '180':
			return '180';
		case '270':
			return '270';
		case 'flipped':
			return 'Flipped';
		case 'flipped-90':
			return 'Flipped90';
		case 'flipped-180':
			return 'Flipped180';
		case 'flipped-270':
			return 'Flipped270';
	}
}

let cachedSelfPid: number | null | undefined;
export const ownChildPidCache = new Map<number, boolean>();

export function getSelfPid(): number | null {
	if (cachedSelfPid !== undefined) return cachedSelfPid;
	try {
		const raw = readTextSync('/proc/self/stat');
		const firstSpace = raw.indexOf(' ');
		const pid = Number.parseInt(firstSpace > 0 ? raw.slice(0, firstSpace) : raw, 10);
		cachedSelfPid = Number.isInteger(pid) && pid > 0 ? pid : null;
	} catch {
		cachedSelfPid = null;
	}
	return cachedSelfPid;
}

export function isOwnShellProcessOrChild(pid: number): boolean {
	const selfPid = getSelfPid();
	if (!selfPid || !Number.isInteger(pid) || pid <= 0) return false;
	if (pid === selfPid) return true;
	const cached = ownChildPidCache.get(pid);
	if (cached !== undefined) return cached;
	let isOwn = false;
	try {
		const stat = readTextSync(`/proc/${pid}/stat`);
		const rparen = stat.lastIndexOf(')');
		if (rparen !== -1) {
			const fields = stat
				.slice(rparen + 1)
				.trim()
				.split(/\s+/);
			const ppid = Number.parseInt(fields[1] ?? '', 10);
			isOwn = ppid === selfPid;
		}
	} catch {
		isOwn = false;
	}
	if (ownChildPidCache.size >= 64) {
		const oldest = ownChildPidCache.keys().next().value;
		if (oldest !== undefined) ownChildPidCache.delete(oldest);
	}
	ownChildPidCache.set(pid, isOwn);
	return isOwn;
}

export function isInternalShellCaptureCast(raw: RawSauceCast): boolean {
	return (
		raw.kind === 'ExtImageCopyCapture' &&
		typeof raw.pid === 'number' &&
		raw.pid > 0 &&
		isOwnShellProcessOrChild(raw.pid)
	);
}

export function toCastSessionInfo(raw: RawSauceCast): CastSessionInfo {
	let kind: CastSessionInfo['kind'] = 'nothing';
	let targetId: WindowId | null = null;
	let output: string | null = null;

	if (raw.target && typeof raw.target === 'object') {
		const target = raw.target as { Window?: { id?: unknown }; Output?: { name?: unknown } };
		if (target.Window && typeof target.Window.id === 'number') {
			kind = 'window';
			targetId = target.Window.id;
		} else if (target.Output && typeof target.Output.name === 'string') {
			kind = 'output';
			output = target.Output.name;
		}
	}

	return {
		streamId: raw.stream_id,
		sessionId: raw.session_id,
		kind,
		targetId,
		output,
		isActive: Boolean(raw.is_active),
		isDynamicTarget: Boolean(raw.is_dynamic_target),
		pid: typeof raw.pid === 'number' ? raw.pid : undefined
	};
}

export function rgbFloatsToHex(rgb: readonly number[]): string | null {
	if (!Array.isArray(rgb) || rgb.length < 3) return null;
	const clampByte = (v: number): number => {
		if (!Number.isFinite(v)) return 0;
		const scaled =
			v <= 1.0 && rgb.every((c) => c >= 0 && c <= 1.0) ? Math.round(v * 255) : Math.round(v);
		return Math.max(0, Math.min(255, scaled));
	};
	const r = clampByte(Number(rgb[0]));
	const g = clampByte(Number(rgb[1]));
	const b = clampByte(Number(rgb[2]));
	return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

export function formatBindAction(action: BindAction): { label: string; category: string } {
	if ('Spawn' in action && Array.isArray(action.Spawn)) {
		return { label: `spawn ${action.Spawn.join(' ')}`, category: 'Apps' };
	}
	if ('SpawnSh' in action && typeof action.SpawnSh === 'string') {
		return { label: `spawn-sh ${action.SpawnSh}`, category: 'Apps' };
	}
	if ('Emit' in action && typeof action.Emit === 'string') {
		return { label: `emit ${action.Emit}`, category: 'Shell' };
	}
	if ('Action' in action && action.Action && typeof action.Action === 'object') {
		const name = Object.keys(action.Action)[0] ?? 'Action';
		return { label: name, category: 'Window Manager' };
	}
	return { label: 'custom', category: 'System' };
}

export function parseBindActionFromString(actionStr: string): BindAction {
	const trimmed = actionStr.trim();
	if (trimmed.startsWith('emit ')) {
		return { Emit: trimmed.slice(5).trim() };
	}
	if (trimmed.startsWith('spawn-sh ')) {
		return { SpawnSh: trimmed.slice(9).trim() };
	}
	if (trimmed.startsWith('spawn ')) {
		const parts = trimmed
			.slice(6)
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		return parts.length > 0 ? { Spawn: parts } : { SpawnSh: trimmed };
	}
	// Convert kebab-case or PascalCase action name to Action variant object
	const pascal = trimmed.includes('-')
		? trimmed
				.split('-')
				.filter(Boolean)
				.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
				.join('')
		: trimmed;
	return { Action: { [pascal]: {} } };
}

export function columnsEqual(a: readonly WmColumnInfo[], b: readonly WmColumnInfo[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.columnId !== y.columnId ||
			x.workspaceId !== y.workspaceId ||
			x.output !== y.output ||
			x.colIndex !== y.colIndex ||
			x.width !== y.width ||
			x.isTabbed !== y.isTabbed ||
			x.tabCount !== y.tabCount ||
			x.isTabLocked !== y.isTabLocked ||
			x.tabGroup !== y.tabGroup ||
			x.isActiveWorkspace !== y.isActiveWorkspace ||
			x.isFocusedColumn !== y.isFocusedColumn ||
			x.isFullscreenColumn !== y.isFullscreenColumn ||
			x.activeWindowId !== y.activeWindowId ||
			x.tabs.length !== y.tabs.length
		) {
			return false;
		}
		for (let j = 0; j < x.tabs.length; j++) {
			const tx = x.tabs[j];
			const ty = y.tabs[j];
			if (
				tx.id !== ty.id ||
				tx.title !== ty.title ||
				tx.appId !== ty.appId ||
				tx.iconName !== ty.iconName ||
				tx.rowIndex !== ty.rowIndex ||
				tx.focused !== ty.focused ||
				tx.urgent !== ty.urgent ||
				tx.pinned !== ty.pinned ||
				tx.fullscreen !== ty.fullscreen
			) {
				return false;
			}
		}
	}
	return true;
}

export function boolMapsEqual(a: Record<string, boolean>, b: Record<string, boolean>): boolean {
	if (a === b) return true;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (const k of keysA) {
		if (a[k] !== b[k]) return false;
	}
	return true;
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function castsEqual(a: readonly CastSessionInfo[], b: readonly CastSessionInfo[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.streamId !== y.streamId ||
			x.sessionId !== y.sessionId ||
			x.kind !== y.kind ||
			x.targetId !== y.targetId ||
			x.output !== y.output ||
			x.isActive !== y.isActive ||
			x.isDynamicTarget !== y.isDynamicTarget ||
			x.pid !== y.pid
		) {
			return false;
		}
	}
	return true;
}

export function outputsEqual(a: readonly OutputInfo[], b: readonly OutputInfo[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.name !== y.name ||
			x.make !== y.make ||
			x.model !== y.model ||
			x.serial !== y.serial ||
			x.edidKey !== y.edidKey ||
			x.x !== y.x ||
			x.y !== y.y ||
			x.width !== y.width ||
			x.height !== y.height ||
			x.scale !== y.scale ||
			x.refreshHz !== y.refreshHz ||
			x.transform !== y.transform ||
			x.vrrSupported !== y.vrrSupported ||
			x.vrrEnabled !== y.vrrEnabled ||
			x.focused !== y.focused ||
			x.enabled !== y.enabled ||
			x.modes.length !== y.modes.length
		) {
			return false;
		}
		for (let j = 0; j < x.modes.length; j++) {
			const mx = x.modes[j];
			const my = y.modes[j];
			if (
				mx.width !== my.width ||
				mx.height !== my.height ||
				mx.refreshHz !== my.refreshHz ||
				mx.preferred !== my.preferred ||
				mx.current !== my.current
			) {
				return false;
			}
		}
	}
	return true;
}
export function computeColumns(
	rawWorkspaces: ReadonlyMap<number, RawSauceWorkspace>,
	rawWindows: ReadonlyMap<number, RawSauceWindow>,
	windows: readonly WindowInfo[],
	lastActiveWindowByColId: Map<number, number>
): WmColumnInfo[] {
	const wsById = new Map<number, RawSauceWorkspace>();
	for (const ws of rawWorkspaces.values()) {
		wsById.set(ws.id, ws);
	}
	const winInfoById = new Map<number, WindowInfo>();
	for (const w of windows) {
		winInfoById.set(Number(w.id), w);
	}

	interface PendingCol {
		columnId: number;
		workspaceId: number | null;
		output: string | null;
		colIndex: number;
		isTabbed: boolean;
		tabCount: number;
		isTabLocked: boolean;
		tabGroup: string | null;
		isActiveWorkspace: boolean;
		wsActiveWindowId: number | null;
		tabs: WmColumnTab[];
		tabWidths: Map<number, number>;
	}

	const byCol = new Map<number, PendingCol>();
	for (const raw of rawWindows.values()) {
		if (raw.is_floating || raw.minimized || raw.parent_id != null || raw.is_popup_like) continue;
		const layout = raw.layout;
		const colId = layout?.column_id;
		const pos = layout?.pos_in_scrolling_layout;
		if (
			typeof colId !== 'number' ||
			!Number.isFinite(colId) ||
			!Array.isArray(pos) ||
			pos.length < 2
		) {
			continue;
		}

		const info = winInfoById.get(raw.id);
		const wsId = raw.workspace_id ?? null;
		const ws = typeof wsId === 'number' ? wsById.get(wsId) : undefined;
		const output = info?.output ?? ws?.output ?? null;
		const colIndex = Number(pos[0] ?? 0);
		const rowIndex = Number(pos[1] ?? 0);
		const isActiveWs = Boolean(ws && (ws.is_active || ws.is_focused));
		const wsActiveWinId = typeof ws?.active_window_id === 'number' ? ws.active_window_id : null;
		const rawIcon =
			typeof raw.icon_name === 'string' && raw.icon_name.trim() ? raw.icon_name.trim() : null;
		const rawWidth = Number(layout?.tile_size?.[0] ?? layout?.window_size?.[0]);

		const tab: WmColumnTab = {
			id: raw.id,
			title: info?.title ?? String(raw.title ?? ''),
			appId: info?.appId ?? String(raw.app_id ?? ''),
			iconName: info?.iconName ?? rawIcon,
			rowIndex,
			focused: Boolean(raw.is_focused),
			urgent: Boolean(raw.is_urgent),
			pinned: Boolean(layout?.is_tab_pinned),
			fullscreen: Boolean(info?.fullscreen)
		};

		let col = byCol.get(colId);
		if (!col) {
			col = {
				columnId: colId,
				workspaceId: wsId,
				output,
				colIndex,
				isTabbed: Boolean(layout?.is_tabbed),
				tabCount: Number(layout?.tab_count ?? 1),
				isTabLocked: Boolean(layout?.is_column_tab_locked),
				tabGroup: layout?.tab_group ?? null,
				isActiveWorkspace: isActiveWs,
				wsActiveWindowId: wsActiveWinId,
				tabs: [],
				tabWidths: new Map<number, number>()
			};
			byCol.set(colId, col);
		} else {
			if (layout?.is_tabbed) col.isTabbed = true;
			col.tabCount = Math.max(col.tabCount, Number(layout?.tab_count ?? 1));
			if (layout?.is_column_tab_locked) col.isTabLocked = true;
			if (!col.tabGroup && layout?.tab_group) col.tabGroup = layout.tab_group;
			col.colIndex = Math.min(col.colIndex, colIndex);
		}
		if (Number.isFinite(rawWidth) && rawWidth > 0) {
			col.tabWidths.set(raw.id, Math.round(rawWidth));
		}
		col.tabs.push(tab);
	}

	for (const knownColId of lastActiveWindowByColId.keys()) {
		if (!byCol.has(knownColId)) lastActiveWindowByColId.delete(knownColId);
	}

	const nextCols: WmColumnInfo[] = [];
	for (const col of byCol.values()) {
		col.tabs.sort((a, b) => a.rowIndex - b.rowIndex || a.id - b.id);
		const focusedTab = col.tabs.find((t) => t.focused);
		const wsActiveTab =
			col.wsActiveWindowId !== null
				? col.tabs.find((t) => t.id === col.wsActiveWindowId)
				: undefined;
		const rememberedId = lastActiveWindowByColId.get(col.columnId);
		const rememberedTab =
			rememberedId !== undefined ? col.tabs.find((t) => t.id === rememberedId) : undefined;
		const activeTab = focusedTab ?? wsActiveTab ?? rememberedTab ?? col.tabs[0];
		const activeWindowId = activeTab ? activeTab.id : null;
		if (activeWindowId !== null) {
			lastActiveWindowByColId.set(col.columnId, activeWindowId);
		}
		const colWidth =
			(activeWindowId !== null ? col.tabWidths.get(activeWindowId) : undefined) ??
			(col.tabs[0] ? col.tabWidths.get(col.tabs[0].id) : undefined) ??
			null;

		nextCols.push({
			columnId: col.columnId,
			workspaceId: col.workspaceId,
			output: col.output,
			colIndex: col.colIndex,
			width: colWidth,
			isTabbed: col.isTabbed,
			tabCount: Math.max(col.tabCount, col.tabs.length),
			isTabLocked: col.isTabLocked,
			tabGroup: col.tabGroup,
			isActiveWorkspace: col.isActiveWorkspace,
			isFocusedColumn: Boolean(focusedTab || wsActiveTab),
			isFullscreenColumn: col.tabs.some((t) => t.fullscreen),
			activeWindowId,
			tabs: col.tabs
		});
	}

	nextCols.sort(
		(a, b) =>
			String(a.output ?? '').localeCompare(String(b.output ?? '')) ||
			(a.workspaceId ?? -1) - (b.workspaceId ?? -1) ||
			a.colIndex - b.colIndex ||
			a.columnId - b.columnId
	);
	return nextCols;

}

export function computeOutputLayoutFlags(
	rawWorkspaces: ReadonlyMap<number, RawSauceWorkspace>,
	rawWindows: ReadonlyMap<number, RawSauceWindow>,
	rawOutputs: ReadonlyMap<string, RawSauceOutput>
): { nextMax: Record<string, boolean>; nextMaxOrTiled: Record<string, boolean> } {
	const nextMax: Record<string, boolean> = {};
	const nextMaxOrTiled: Record<string, boolean> = {};

	for (const ws of rawWorkspaces.values()) {
		if (!ws.is_active || !ws.output) continue;
		const outName = ws.output;
		const logical = rawOutputs.get(outName)?.logical ?? null;
		const outW = logical?.width ?? 0;

		if (outW > 0 && typeof ws.active_window_id === 'number') {
			const activeRaw = rawWindows.get(ws.active_window_id);
			if (activeRaw && activeRaw.workspace_id === ws.id) {
				const sz = activeRaw.layout?.tile_size ?? activeRaw.layout?.window_size;
				if (sz && sz.length >= 2 && Number(sz[0]) >= outW - 2) {
					nextMax[outName] = true;
				}
			}
		}

		for (const raw of rawWindows.values()) {
			if (raw.workspace_id !== ws.id) continue;
			if (!raw.is_floating) {
				nextMaxOrTiled[outName] = true;
				break;
			}
			if (logical) {
				const sz = raw.layout?.window_size ?? raw.layout?.tile_size;
				if (sz && sz.length >= 2 && sz[0] >= logical.width - 8 && sz[1] >= logical.height - 80) {
					nextMaxOrTiled[outName] = true;
					break;
				}
			}
		}
	}
	return { nextMax, nextMaxOrTiled };

}

export function buildWindowInfos(
	rawWindows: ReadonlyMap<number, RawSauceWindow>,
	wsOutputById: ReadonlyMap<number, string | null>,
	rawOutputs: ReadonlyMap<string, RawSauceOutput>,
	cache: Map<number, WindowInfo>,
	resolveIcon: (id: number, appId: string, title: string, pid: number | undefined) => string | null | undefined
): { windows: WindowInfo[]; focused: WindowInfo | null } {
	const nextWindows: WindowInfo[] = [];
	const seenWin = new Set<number>();
	let nextFocusedWindow: WindowInfo | null = null;
	for (const w of rawWindows.values()) {
		seenWin.add(w.id);
		const output =
			typeof w.workspace_id === 'number' ? (wsOutputById.get(w.workspace_id) ?? null) : null;
		const logical = output ? rawOutputs.get(output)?.logical : null;
		const tileSz = w.layout?.tile_size;
		const winSz = w.layout?.window_size;
		const coversOutput = (sz?: [number, number]): boolean =>
			Boolean(
				logical &&
					sz &&
					sz.length >= 2 &&
					Number(sz[0]) >= logical.width - 2 &&
					Number(sz[1]) >= logical.height - 2
			);
		const fullscreen =
			typeof w.is_fullscreen === 'boolean'
				? w.is_fullscreen
				: coversOutput(tileSz) || coversOutput(winSz);
		const title = String(w.title ?? '');
		const appId = String(w.app_id ?? '');
		const workspaceId = w.workspace_id ?? null;
		const focused = Boolean(w.is_focused);
		const floating = Boolean(w.is_floating);
		const urgent = Boolean(w.is_urgent);
		const sticky = w.sticky;
		const aboveFullscreen = w.above_fullscreen;
		const minimized = w.minimized;
		const parentId = typeof w.parent_id === 'number' ? w.parent_id : w.parent_id === null ? null : undefined;
		const isModal = w.is_modal;
		const isPopupLike = w.is_popup_like;
		const pid = typeof w.pid === 'number' ? w.pid : undefined;
		const rawIconName =
			typeof w.icon_name === 'string' && w.icon_name.trim() ? w.icon_name.trim() : null;
		const iconName = resolveIcon(w.id, appId, title, pid) ?? rawIconName;
		const prev = cache.get(w.id);
		let winInfo: WindowInfo;
		if (
			prev &&
			prev.title === title &&
			prev.appId === appId &&
			prev.workspaceId === workspaceId &&
			prev.output === output &&
			prev.focused === focused &&
			prev.floating === floating &&
			prev.fullscreen === fullscreen &&
			prev.urgent === urgent &&
			prev.sticky === sticky &&
			prev.aboveFullscreen === aboveFullscreen &&
			prev.minimized === minimized &&
			prev.parentId === parentId &&
			prev.isModal === isModal &&
			prev.isPopupLike === isPopupLike &&
			prev.pid === pid &&
			prev.iconName === iconName
		) {
			winInfo = prev;
		} else {
			winInfo = {
				id: w.id,
				title,
				appId,
				workspaceId,
				output,
				focused,
				floating,
				fullscreen,
				urgent,
				...(sticky !== undefined ? { sticky } : {}),
				...(aboveFullscreen !== undefined ? { aboveFullscreen } : {}),
				...(minimized !== undefined ? { minimized } : {}),
				...(parentId !== undefined ? { parentId } : {}),
				...(isModal !== undefined ? { isModal } : {}),
				...(isPopupLike !== undefined ? { isPopupLike } : {}),
				pid,
				iconName
			};
			cache.set(w.id, winInfo);
		}
		if (winInfo.focused) nextFocusedWindow = winInfo;
		nextWindows.push(winInfo);
	}
	for (const k of cache.keys()) {
		if (!seenWin.has(k)) cache.delete(k);
	}
	return { windows: nextWindows, focused: nextFocusedWindow };

}

export function buildWorkspaceInfos(
	rawWorkspaces: ReadonlyMap<number, RawSauceWorkspace>,
	winCounts: ReadonlyMap<number, number>,
	cache: Map<number, WorkspaceInfo>
): WorkspaceInfo[] {
	const nextWs: WorkspaceInfo[] = [];
	const seenWs = new Set<number>();
	for (const ws of rawWorkspaces.values()) {
		seenWs.add(ws.id);
		const nextCount = winCounts.get(ws.id) ?? 0;
		const nextName = ws.name ?? null;
		const nextOut = ws.output ?? null;
		const nextActive = Boolean(ws.is_active);
		const nextFocused = Boolean(ws.is_focused);
		const nextUrgent = Boolean(ws.is_urgent);
		const nextLayoutMode = ws.layout_mode;
		const nextHidden = ws.hidden;
		const prev = cache.get(ws.id);
		if (
			prev &&
			prev.idx === ws.idx &&
			prev.name === nextName &&
			prev.output === nextOut &&
			prev.active === nextActive &&
			prev.focused === nextFocused &&
			prev.urgent === nextUrgent &&
			prev.windowCount === nextCount &&
			prev.layoutMode === nextLayoutMode &&
			prev.hidden === nextHidden
		) {
			nextWs.push(prev);
		} else {
			const created: WorkspaceInfo = {
				id: ws.id,
				idx: ws.idx,
				name: nextName,
				output: nextOut,
				active: nextActive,
				focused: nextFocused,
				urgent: nextUrgent,
				windowCount: nextCount,
				...(nextLayoutMode !== undefined ? { layoutMode: nextLayoutMode } : {}),
				...(nextHidden !== undefined ? { hidden: nextHidden } : {})
			};
			cache.set(ws.id, created);
			nextWs.push(created);
		}
	}
	for (const k of cache.keys()) {
		if (!seenWs.has(k)) cache.delete(k);
	}
	nextWs.sort(
		(a, b) =>
			String(a.output ?? '').localeCompare(String(b.output ?? '')) ||
			a.idx - b.idx ||
			Number(a.id) - Number(b.id)
	);
	return nextWs;

}

export function buildOutputInfos(
	rawOutputs: ReadonlyMap<string, RawSauceOutput>,
	focusedOut: string | null
): OutputInfo[] {
	const nextOutputs: OutputInfo[] = [];
	for (const raw of rawOutputs.values()) {
		const name = String(raw.name ?? '').trim();
		const make = String(raw.make ?? '').trim();
		const model = String(raw.model ?? '').trim();
		const serial = String(raw.serial ?? '').trim();
		const edidKey = `${make}:${model}:${serial || name}`;
		const rawModes = Array.isArray(raw.modes) ? raw.modes : [];
		const curIdx = typeof raw.current_mode === 'number' ? raw.current_mode : -1;
		const modes: OutputMode[] = rawModes.map((m, idx) => ({
			width: Number(m.width ?? 0),
			height: Number(m.height ?? 0),
			refreshHz: +(Number(m.refresh_rate ?? 60000) / 1000).toFixed(2),
			preferred: Boolean(m.is_preferred),
			current: idx === curIdx
		}));
		const activeMode =
			curIdx >= 0 ? modes[curIdx] : (modes.find((m) => m.preferred) ?? modes[0]);
		const logical = raw.logical ?? null;
		const enabled =
			logical !== null && raw.current_mode !== null && raw.current_mode !== undefined;

		nextOutputs.push({
			name,
			make,
			model,
			serial,
			edidKey,
			x: Number(logical?.x ?? 0),
			y: Number(logical?.y ?? 0),
			width: Number(logical?.width ?? activeMode?.width ?? 0),
			height: Number(logical?.height ?? activeMode?.height ?? 0),
			scale: Number(logical?.scale ?? 1),
			refreshHz: activeMode?.refreshHz ?? 60,
			transform: normalizeTransform(logical?.transform),
			vrrSupported: Boolean(raw.vrr_supported),
			vrrEnabled: Boolean(raw.vrr_enabled),
			focused: Boolean(focusedOut && name === focusedOut),
			enabled,
			modes
		});
	}
	nextOutputs.sort((a, b) => a.x - b.x || a.y - b.y || a.name.localeCompare(b.name));
	return nextOutputs;

}

