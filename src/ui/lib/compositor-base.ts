/**
 * Shared Pure-TypeScript Compositor Infrastructure (`src/ui/lib/compositor-base.ts`).
 *
 * Consolidates shared plumbing across Wayland compositor provider modules
 * (`sauce-compositor`, `niri`, `hyprland`) while preserving strict layering:
 * - Zero `#modules/*` imports, zero GTK/GI imports, zero Svelte runes.
 * - Composable helpers: `installWmEventBusBridge`, `createClamshellWatcher`,
 *   `createBrowserIconResolver`, `recomputeOutputLayoutFlags`,
 *   `recomputeWindowOutputLayoutFlags`, `recomputeColumns`, `createNiriProtocolStore`,
 *   `createNiriCoreFacets`, `createNiriActionDispatchers`, `createUnixLineStream`.
 */

import type { EventHandle, ModuleContext } from '#host';
import { createDbusClient, type DbusClient } from '#sys/dbus';

function computeBackoffMs(attempt: number, baseMs = 500, maxMs = 15_000): number {
	const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt)));
	return Math.round(exp * (0.85 + Math.random() * 0.3));
}
import { existsSync, readTextSync } from '#sys/fs';
import { connectUnix, type UnixSocket } from '#sys/socket';
import { boolMapsEqual } from '#sys/util';
import type { WmColumnInfo, WmColumnTab } from './wm-bus.svelte.ts';

/* ---------- Structural Compositor Types (Zero `#modules/*` Coupling) ---------- */

export type BaseWorkspaceId = number | string;
export type BaseWindowId = number | string;
export type BaseOutputTransform =
	| 'normal'
	| '90'
	| '180'
	| '270'
	| 'flipped'
	| 'flipped-90'
	| 'flipped-180'
	| 'flipped-270';

export interface BaseOutputMode {
	readonly width: number;
	readonly height: number;
	readonly refreshHz: number;
	readonly preferred: boolean;
	readonly current: boolean;
}

export interface BaseOutputInfo {
	readonly name: string;
	readonly make: string;
	readonly model: string;
	readonly serial: string;
	readonly edidKey: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly scale: number;
	readonly refreshHz: number;
	readonly transform: BaseOutputTransform;
	readonly vrrSupported: boolean;
	readonly vrrEnabled: boolean;
	readonly focused: boolean;
	readonly enabled: boolean;
	readonly modes: BaseOutputMode[];
}

export interface BaseWorkspaceInfo<TLayoutMode extends string = string> {
	readonly id: BaseWorkspaceId;
	readonly idx: number;
	readonly name: string | null;
	readonly output: string | null;
	readonly active: boolean;
	readonly focused: boolean;
	readonly urgent: boolean;
	readonly windowCount: number;
	readonly layoutMode?: TLayoutMode;
	readonly hidden?: boolean;
}

export interface BaseWindowInfo {
	readonly id: BaseWindowId;
	readonly title: string;
	readonly appId: string;
	readonly workspaceId: BaseWorkspaceId | null;
	readonly output: string | null;
	readonly focused: boolean;
	readonly floating: boolean;
	readonly fullscreen: boolean;
	readonly urgent: boolean;
	readonly sticky?: boolean;
	readonly aboveFullscreen?: boolean;
	readonly minimized?: boolean;
	readonly parentId?: BaseWindowId | null;
	readonly isModal?: boolean;
	readonly isPopupLike?: boolean;
	readonly pid?: number;
	readonly iconName?: string | null;
}

export interface BaseCastSessionInfo {
	readonly streamId: number;
	readonly sessionId?: number;
	readonly kind: 'window' | 'output' | 'nothing';
	readonly targetId: BaseWindowId | null;
	readonly output: string | null;
	readonly isActive: boolean;
	readonly isDynamicTarget: boolean;
	readonly pid?: number;
}

export interface BaseVisibleWindowRect {
	readonly id: string;
	readonly title: string;
	readonly appId: string;
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
	readonly floating?: boolean;
	readonly focused?: boolean;
}

export interface BaseOriginRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface NiriProtocolWorkspace<TLayoutMode extends string = string> {
	id: number;
	idx: number;
	name: string | null;
	output: string | null;
	is_urgent: boolean;
	is_active: boolean;
	is_focused: boolean;
	active_window_id: number | null;
	hidden?: boolean;
	layout_mode?: TLayoutMode;
}

export interface NiriProtocolWindowLayout {
	pos_in_scrolling_layout?: [number, number] | null;
	tile_size?: [number, number];
	window_size?: [number, number];
	tile_pos_in_workspace_view?: [number, number] | null;
	window_offset_in_tile?: [number, number];
	column_id?: number | null;
	is_tabbed?: boolean;
	tab_count?: number;
	is_tab_pinned?: boolean;
	is_column_tab_locked?: boolean;
	tab_group?: string | null;
}

export interface NiriProtocolWindow {
	id: number;
	title: string | null;
	app_id: string | null;
	pid?: number | null;
	workspace_id: number | null;
	is_focused: boolean;
	is_floating: boolean;
	is_urgent: boolean;
	is_fullscreen?: boolean;
	sticky?: boolean;
	above_fullscreen?: boolean;
	minimized?: boolean;
	parent_id?: number | null;
	is_modal?: boolean;
	is_popup_like?: boolean;
	icon_name?: string | null;
	layout?: NiriProtocolWindowLayout;
}

export interface NiriProtocolOutput {
	name: string;
	make?: string | null;
	model?: string | null;
	serial?: string | null;
	modes?: Array<{ width: number; height: number; refresh_rate: number; is_preferred?: boolean }>;
	current_mode?: number | null;
	vrr_supported?: boolean;
	vrr_enabled?: boolean;
	logical?: { x: number; y: number; width: number; height: number; scale: number; transform: string } | null;
}

export interface NiriProtocolCast {
	stream_id: number;
	session_id?: number;
	kind?: string;
	target?:
		| 'Nothing'
		| { Window?: { id: number }; Output?: { name: string }; Nothing?: Record<string, never> }
		| Record<string, unknown>;
	is_dynamic_target?: boolean;
	is_active?: boolean;
	pid?: number | null;
}

export interface DisposerLike {
	add(fn: () => void): unknown;
}

export interface TimeoutScopeLike extends DisposerLike {
	timeout(ms: number, fn: () => void): () => void;
}

/** Reactive effect runner supplied by `.svelte.ts` callers so this module stays pure TS. */
export type ReactiveEffectRunner = (setup: (watch: (fn: () => void) => void) => void) => () => void;

export interface WindowIconProvider {
	readonly connected: boolean;
	readonly tabs: readonly unknown[];
	findTabForWindow(win: {
		id?: string | number | null;
		appId?: string | null;
		title?: string | null;
		pid?: number | null;
	}): { readonly iconPath?: string | null } | null;
}

/** Reactive property binding exposed by a Niri-protocol provider class (`.svelte.ts`). */
export interface NiriProtocolStateSink<TLayoutMode extends string = never> {
	outputs: BaseOutputInfo[];
	workspaces: BaseWorkspaceInfo<TLayoutMode>[];
	windows: BaseWindowInfo[];
	columns: WmColumnInfo[];
	focusedOutputName: string;
	readonly focusedOutput: BaseOutputInfo | null;
	focusedWindow: BaseWindowInfo | null;
	isFullscreen: boolean;
	overviewOpen: boolean;
	touchpadEnabled: boolean | undefined;
	keyboardLayoutNames: string[];
	keyboardLayoutIdx: number;
	casts: BaseCastSessionInfo[];
	maximizedByOutput: Record<string, boolean>;
	maxOrTiledByOutput: Record<string, boolean>;
}

/* ---------- Transform, PID, Cast & Equality Utilities ---------- */

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';
const INTERNAL_PANEL_RE = /^(eDP|LVDS|DSI)/i;

const NIRI_TRANSFORM_FROM: Record<string, BaseOutputTransform> = {
	'90': '90',
	rotated90: '90',
	'180': '180',
	rotated180: '180',
	'270': '270',
	rotated270: '270',
	flipped: 'flipped',
	flipped90: 'flipped-90',
	'flipped-90': 'flipped-90',
	flipped180: 'flipped-180',
	'flipped-180': 'flipped-180',
	flipped270: 'flipped-270',
	'flipped-270': 'flipped-270'
};

const NIRI_TRANSFORM_TO: Record<BaseOutputTransform, string> = {
	normal: 'Normal',
	'90': '90',
	'180': '180',
	'270': '270',
	flipped: 'Flipped',
	'flipped-90': 'Flipped90',
	'flipped-180': 'Flipped180',
	'flipped-270': 'Flipped270'
};

export function normalizeNiriTransform(raw: string | undefined | null): BaseOutputTransform {
	const key = String(raw ?? 'Normal').trim().toLowerCase().replace(/[_\s]+/g, '');
	return NIRI_TRANSFORM_FROM[key] ?? 'normal';
}

export function toNiriTransformEnum(transform: BaseOutputTransform): string {
	return NIRI_TRANSFORM_TO[transform];
}

let cachedSelfPid: number | null | undefined;
const ownChildPidCache = new Map<number, boolean>();

function getSelfPid(): number | null {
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

function isOwnShellProcessOrChild(pid: number): boolean {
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
			const ppid = Number.parseInt(stat.slice(rparen + 1).trim().split(/\s+/)[1] ?? '', 10);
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

/**
 * Returns `true` for Niri-protocol `ExtImageCopyCapture` casts spawned by the shell itself
 * (or its child helpers), while keeping PipeWire shares and third-party captures visible.
 */
export function isInternalShellCaptureCast(
	raw: NiriProtocolCast,
	checkOwnPid: (pid: number) => boolean = isOwnShellProcessOrChild
): boolean {
	return (
		raw.kind === 'ExtImageCopyCapture' &&
		typeof raw.pid === 'number' &&
		raw.pid > 0 &&
		checkOwnPid(raw.pid)
	);
}

export function toCastSessionInfo(raw: NiriProtocolCast): BaseCastSessionInfo {
	let kind: BaseCastSessionInfo['kind'] = 'nothing';
	let targetId: BaseWindowId | null = null;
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

export function shallowRefArraysEqual<T>(a: readonly T[], b: readonly T[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	return shallowRefArraysEqual(a, b);
}

export function columnsEqual(a: readonly WmColumnInfo[], b: readonly WmColumnInfo[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.columnId !== y.columnId || x.workspaceId !== y.workspaceId || x.output !== y.output ||
			x.colIndex !== y.colIndex || x.width !== y.width || x.isTabbed !== y.isTabbed ||
			x.tabCount !== y.tabCount || x.isTabLocked !== y.isTabLocked || x.tabGroup !== y.tabGroup ||
			x.isActiveWorkspace !== y.isActiveWorkspace || x.isFocusedColumn !== y.isFocusedColumn ||
			x.isFullscreenColumn !== y.isFullscreenColumn || x.activeWindowId !== y.activeWindowId ||
			x.tabs.length !== y.tabs.length
		) {
			return false;
		}
		for (let j = 0; j < x.tabs.length; j++) {
			const tx = x.tabs[j];
			const ty = y.tabs[j];
			if (
				tx.id !== ty.id || tx.title !== ty.title || tx.appId !== ty.appId ||
				tx.iconName !== ty.iconName || tx.rowIndex !== ty.rowIndex || tx.focused !== ty.focused ||
				tx.urgent !== ty.urgent || tx.pinned !== ty.pinned || tx.fullscreen !== ty.fullscreen
			) {
				return false;
			}
		}
	}
	return true;
}

export function castsEqual(a: readonly BaseCastSessionInfo[], b: readonly BaseCastSessionInfo[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.streamId !== y.streamId || x.sessionId !== y.sessionId || x.kind !== y.kind ||
			x.targetId !== y.targetId || x.output !== y.output || x.isActive !== y.isActive ||
			x.isDynamicTarget !== y.isDynamicTarget || x.pid !== y.pid
		) {
			return false;
		}
	}
	return true;
}

export function outputsEqual(a: readonly BaseOutputInfo[], b: readonly BaseOutputInfo[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.name !== y.name || x.make !== y.make || x.model !== y.model || x.serial !== y.serial ||
			x.edidKey !== y.edidKey || x.x !== y.x || x.y !== y.y || x.width !== y.width ||
			x.height !== y.height || x.scale !== y.scale || x.refreshHz !== y.refreshHz ||
			x.transform !== y.transform || x.vrrSupported !== y.vrrSupported ||
			x.vrrEnabled !== y.vrrEnabled || x.focused !== y.focused || x.enabled !== y.enabled ||
			x.modes.length !== y.modes.length
		) {
			return false;
		}
		for (let j = 0; j < x.modes.length; j++) {
			const mx = x.modes[j];
			const my = y.modes[j];
			if (
				mx.width !== my.width || mx.height !== my.height || mx.refreshHz !== my.refreshHz ||
				mx.preferred !== my.preferred || mx.current !== my.current
			) {
				return false;
			}
		}
	}
	return true;
}

/* ---------- Output Layout Flags, Columns & Entity Builders ---------- */

export function recomputeOutputLayoutFlags(
	rawWorkspaces: ReadonlyMap<number, NiriProtocolWorkspace>,
	rawWindows: ReadonlyMap<number, NiriProtocolWindow>,
	rawOutputs: ReadonlyMap<string, NiriProtocolOutput>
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

export function recomputeWindowOutputLayoutFlags(
	outputs: readonly Pick<BaseOutputInfo, 'name'>[],
	windows: readonly Pick<BaseWindowInfo, 'output' | 'workspaceId' | 'fullscreen' | 'floating'>[],
	activeWorkspaceByOutput: ReadonlyMap<string, BaseWorkspaceId>,
	fallbackActiveWorkspaceId: BaseWorkspaceId | null
): { nextMax: Record<string, boolean>; nextMaxOrTiled: Record<string, boolean> } {
	const nextMax: Record<string, boolean> = {};
	const nextMaxOrTiled: Record<string, boolean> = {};

	for (const out of outputs) {
		if (!out.name) continue;
		const activeWsId = activeWorkspaceByOutput.get(out.name) ?? fallbackActiveWorkspaceId;
		if (activeWsId === null) continue;
		for (const w of windows) {
			if (w.output !== out.name || w.workspaceId !== activeWsId) continue;
			if (w.fullscreen) {
				nextMax[out.name] = true;
				nextMaxOrTiled[out.name] = true;
				break;
			}
			if (!w.floating) nextMaxOrTiled[out.name] = true;
		}
	}
	return { nextMax, nextMaxOrTiled };
}

export function recomputeColumns(
	rawWorkspaces: ReadonlyMap<number, NiriProtocolWorkspace>,
	rawWindows: ReadonlyMap<number, NiriProtocolWindow>,
	windows: readonly BaseWindowInfo[],
	lastActiveWindowByColId: Map<number, number>
): WmColumnInfo[] {
	const winInfoById = new Map<number, BaseWindowInfo>();
	for (const w of windows) winInfoById.set(Number(w.id), w);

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
		if (typeof colId !== 'number' || !Number.isFinite(colId) || !Array.isArray(pos) || pos.length < 2) {
			continue;
		}

		const info = winInfoById.get(raw.id);
		const wsId = raw.workspace_id ?? null;
		const ws = typeof wsId === 'number' ? rawWorkspaces.get(wsId) : undefined;
		const colIndex = Number(pos[0] ?? 0);
		const rawIcon = typeof raw.icon_name === 'string' && raw.icon_name.trim() ? raw.icon_name.trim() : null;
		const rawWidth = Number(layout?.tile_size?.[0] ?? layout?.window_size?.[0]);

		const tab: WmColumnTab = {
			id: raw.id,
			title: info?.title ?? String(raw.title ?? ''),
			appId: info?.appId ?? String(raw.app_id ?? ''),
			iconName: info?.iconName ?? rawIcon,
			rowIndex: Number(pos[1] ?? 0),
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
				output: info?.output ?? ws?.output ?? null,
				colIndex,
				isTabbed: Boolean(layout?.is_tabbed),
				tabCount: Number(layout?.tab_count ?? 1),
				isTabLocked: Boolean(layout?.is_column_tab_locked),
				tabGroup: layout?.tab_group ?? null,
				isActiveWorkspace: Boolean(ws && (ws.is_active || ws.is_focused)),
				wsActiveWindowId: typeof ws?.active_window_id === 'number' ? ws.active_window_id : null,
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
		if (Number.isFinite(rawWidth) && rawWidth > 0) col.tabWidths.set(raw.id, Math.round(rawWidth));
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
			col.wsActiveWindowId !== null ? col.tabs.find((t) => t.id === col.wsActiveWindowId) : undefined;
		const rememberedId = lastActiveWindowByColId.get(col.columnId);
		const rememberedTab =
			rememberedId !== undefined ? col.tabs.find((t) => t.id === rememberedId) : undefined;
		const activeTab = focusedTab ?? wsActiveTab ?? rememberedTab ?? col.tabs[0];
		const activeWindowId = activeTab ? activeTab.id : null;
		if (activeWindowId !== null) lastActiveWindowByColId.set(col.columnId, activeWindowId);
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

export function buildNiriOutputInfos(
	rawOutputs: ReadonlyMap<string, NiriProtocolOutput>,
	focusedOut: string | null
): BaseOutputInfo[] {
	const nextOutputs: BaseOutputInfo[] = [];
	for (const raw of rawOutputs.values()) {
		const name = String(raw.name ?? '').trim();
		const make = String(raw.make ?? '').trim();
		const model = String(raw.model ?? '').trim();
		const serial = String(raw.serial ?? '').trim();
		const rawModes = Array.isArray(raw.modes) ? raw.modes : [];
		const curIdx = typeof raw.current_mode === 'number' ? raw.current_mode : -1;
		const modes: BaseOutputMode[] = rawModes.map((m, idx) => ({
			width: Number(m.width ?? 0),
			height: Number(m.height ?? 0),
			refreshHz: +(Number(m.refresh_rate ?? 60000) / 1000).toFixed(2),
			preferred: Boolean(m.is_preferred),
			current: idx === curIdx
		}));
		const activeMode = curIdx >= 0 ? modes[curIdx] : (modes.find((m) => m.preferred) ?? modes[0]);
		const logical = raw.logical ?? null;

		nextOutputs.push({
			name,
			make,
			model,
			serial,
			edidKey: `${make}:${model}:${serial || name}`,
			x: Number(logical?.x ?? 0),
			y: Number(logical?.y ?? 0),
			width: Number(logical?.width ?? activeMode?.width ?? 0),
			height: Number(logical?.height ?? activeMode?.height ?? 0),
			scale: Number(logical?.scale ?? 1),
			refreshHz: activeMode?.refreshHz ?? 60,
			transform: normalizeNiriTransform(logical?.transform),
			vrrSupported: Boolean(raw.vrr_supported),
			vrrEnabled: Boolean(raw.vrr_enabled),
			focused: Boolean(focusedOut && name === focusedOut),
			enabled: logical !== null && raw.current_mode !== null && raw.current_mode !== undefined,
			modes
		});
	}
	nextOutputs.sort((a, b) => a.x - b.x || a.y - b.y || a.name.localeCompare(b.name));
	return nextOutputs;
}

export function buildNiriWorkspaceInfos<TLayoutMode extends string = never>(
	rawWorkspaces: ReadonlyMap<number, NiriProtocolWorkspace<TLayoutMode>>,
	winCounts: ReadonlyMap<number, number>,
	cache: Map<number, BaseWorkspaceInfo<TLayoutMode>>
): BaseWorkspaceInfo<TLayoutMode>[] {
	const nextWs: BaseWorkspaceInfo<TLayoutMode>[] = [];
	const seenWs = new Set<number>();
	for (const ws of rawWorkspaces.values()) {
		seenWs.add(ws.id);
		const windowCount = winCounts.get(ws.id) ?? 0;
		const name = ws.name ?? null;
		const output = ws.output ?? null;
		const active = Boolean(ws.is_active);
		const focused = Boolean(ws.is_focused);
		const urgent = Boolean(ws.is_urgent);
		const layoutMode = ws.layout_mode;
		const hidden = ws.hidden;
		const prev = cache.get(ws.id);
		if (
			prev && prev.idx === ws.idx && prev.name === name && prev.output === output &&
			prev.active === active && prev.focused === focused && prev.urgent === urgent &&
			prev.windowCount === windowCount && prev.layoutMode === layoutMode && prev.hidden === hidden
		) {
			nextWs.push(prev);
		} else {
			const created: BaseWorkspaceInfo<TLayoutMode> = {
				id: ws.id,
				idx: ws.idx,
				name,
				output,
				active,
				focused,
				urgent,
				windowCount,
				...(layoutMode !== undefined ? { layoutMode } : {}),
				...(hidden !== undefined ? { hidden } : {})
			};
			cache.set(ws.id, created);
			nextWs.push(created);
		}
	}
	for (const k of cache.keys()) if (!seenWs.has(k)) cache.delete(k);
	nextWs.sort(
		(a, b) =>
			String(a.output ?? '').localeCompare(String(b.output ?? '')) ||
			a.idx - b.idx ||
			Number(a.id) - Number(b.id)
	);
	return nextWs;
}

export function buildNiriWindowInfos(
	rawWindows: ReadonlyMap<number, NiriProtocolWindow>,
	wsOutputById: ReadonlyMap<number, string | null>,
	rawOutputs: ReadonlyMap<string, NiriProtocolOutput>,
	cache: Map<number, BaseWindowInfo>,
	resolveIcon: (id: number, appId: string, title: string, pid: number | undefined) => string | null | undefined
): { windows: BaseWindowInfo[]; focused: BaseWindowInfo | null } {
	const nextWindows: BaseWindowInfo[] = [];
	const seenWin = new Set<number>();
	let nextFocusedWindow: BaseWindowInfo | null = null;
	for (const w of rawWindows.values()) {
		seenWin.add(w.id);
		const output = typeof w.workspace_id === 'number' ? (wsOutputById.get(w.workspace_id) ?? null) : null;
		const logical = output ? rawOutputs.get(output)?.logical : null;
		const coversOutput = (sz?: [number, number]): boolean =>
			Boolean(logical && sz && sz.length >= 2 && Number(sz[0]) >= logical.width - 2 && Number(sz[1]) >= logical.height - 2);
		const fullscreen =
			typeof w.is_fullscreen === 'boolean'
				? w.is_fullscreen
				: coversOutput(w.layout?.tile_size) || coversOutput(w.layout?.window_size);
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
		const rawIconName = typeof w.icon_name === 'string' && w.icon_name.trim() ? w.icon_name.trim() : null;
		const iconName = resolveIcon(w.id, appId, title, pid) ?? rawIconName;
		const prev = cache.get(w.id);
		let winInfo: BaseWindowInfo;
		if (
			prev && prev.title === title && prev.appId === appId && prev.workspaceId === workspaceId &&
			prev.output === output && prev.focused === focused && prev.floating === floating &&
			prev.fullscreen === fullscreen && prev.urgent === urgent && prev.sticky === sticky &&
			prev.aboveFullscreen === aboveFullscreen && prev.minimized === minimized &&
			prev.parentId === parentId && prev.isModal === isModal && prev.isPopupLike === isPopupLike &&
			prev.pid === pid && prev.iconName === iconName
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
	for (const k of cache.keys()) if (!seenWin.has(k)) cache.delete(k);
	return { windows: nextWindows, focused: nextFocusedWindow };
}

export async function computeNiriVisibleWindowRects(
	output: string,
	rawWorkspaces: ReadonlyMap<number, NiriProtocolWorkspace>,
	rawOutputs: ReadonlyMap<string, NiriProtocolOutput>,
	rawWindows: ReadonlyMap<number, NiriProtocolWindow>,
	fetchFreshWindows?: () => Promise<NiriProtocolWindow[] | null>
): Promise<BaseVisibleWindowRect[]> {
	const targetOut = String(output ?? '').trim();
	const activeWsIds = new Set<number>();
	for (const ws of rawWorkspaces.values()) {
		if (ws.is_active && (!targetOut || ws.output === targetOut)) activeWsIds.add(ws.id);
	}
	if (activeWsIds.size === 0) return [];

	const logical = targetOut ? rawOutputs.get(targetOut)?.logical : null;
	const maxW = logical?.width && logical.width > 0 ? logical.width : 10000;
	const maxH = logical?.height && logical.height > 0 ? logical.height : 10000;

	let rawList: NiriProtocolWindow[] = [...rawWindows.values()];
	if (fetchFreshWindows) {
		try {
			const fetched = await fetchFreshWindows();
			if (Array.isArray(fetched) && fetched.length > 0) rawList = fetched;
		} catch {
			// fallback to cached EventStream map
		}
	}

	const rects: Array<BaseVisibleWindowRect & { _rank: number }> = [];
	for (const win of rawList) {
		if (win.workspace_id === null || !activeWsIds.has(win.workspace_id)) continue;
		const pos = win.layout?.tile_pos_in_workspace_view;
		const sz = win.layout?.window_size;
		if (!Array.isArray(pos) || pos.length < 2 || !Array.isArray(sz) || sz.length < 2) continue;
		const off = win.layout?.window_offset_in_tile;
		const x0 = Number(pos[0]) + (Array.isArray(off) ? Number(off[0]) || 0 : 0);
		const y0 = Number(pos[1]) + (Array.isArray(off) ? Number(off[1]) || 0 : 0);
		const w0 = Number(sz[0]);
		const h0 = Number(sz[1]);
		if (!Number.isFinite(x0) || !Number.isFinite(y0) || w0 <= 0 || h0 <= 0) continue;

		const left = Math.max(0, Math.round(x0));
		const top = Math.max(0, Math.round(y0));
		const w = Math.min(maxW, Math.round(x0 + w0)) - left;
		const h = Math.min(maxH, Math.round(y0 + h0)) - top;
		if (w < 16 || h < 16) continue;

		rects.push({
			id: String(win.id),
			title: win.title?.trim() || '',
			appId: win.app_id?.trim() || '',
			x: left,
			y: top,
			w,
			h,
			floating: Boolean(win.is_floating),
			focused: Boolean(win.is_focused),
			_rank: (win.is_floating ? 2 : 0) + (win.is_focused ? 1 : 0)
		});
	}
	rects.sort((a, b) => b._rank - a._rank);
	return rects.map(({ _rank: _discard, ...rest }) => rest);
}

export function resolveNiriWorkspaceReference(
	rawWorkspaces: ReadonlyMap<number, NiriProtocolWorkspace>,
	idOrIdx: BaseWorkspaceId
): Record<string, unknown> {
	if (typeof idOrIdx === 'string') {
		const trimmed = idOrIdx.trim();
		if ([...rawWorkspaces.values()].some((w) => w.name === trimmed)) return { Name: trimmed };
		if (/^\d+$/.test(trimmed)) {
			const num = Number(trimmed);
			return rawWorkspaces.has(num) ? { Id: num } : { Index: num };
		}
		return { Name: trimmed };
	}
	return rawWorkspaces.has(idOrIdx) ? { Id: idOrIdx } : { Index: idOrIdx };
}

/* ---------- Clamshell Lid Watcher (UPower D-Bus) ---------- */

export interface ClamshellWatcher {
	start(): Promise<void>;
	applyPolicy(): Promise<void>;
	onOutputsUpdated(): void;
	dispose(): void;
}

export function createClamshellWatcher(opts: {
	isStarted: () => boolean;
	getOutputs: () => readonly Pick<BaseOutputInfo, 'name' | 'enabled'>[];
	setOutputEnabled: (name: string, enabled: boolean) => Promise<void>;
}): ClamshellWatcher {
	let upowerClient: DbusClient | null = null;
	let lidIsClosed = false;
	const blankedOutputs = new Set<string>();

	const applyPolicy = async (): Promise<void> => {
		const outputs = opts.getOutputs();
		if (!opts.isStarted() || outputs.length === 0) return;
		const internalOutputs = outputs.filter((o) => INTERNAL_PANEL_RE.test(o.name));
		if (internalOutputs.length === 0) return;
		const externalConnected = outputs.some((o) => !INTERNAL_PANEL_RE.test(o.name));

		if (lidIsClosed) {
			if (!externalConnected) return;
			for (const internal of internalOutputs) {
				if (internal.enabled && !blankedOutputs.has(internal.name)) {
					blankedOutputs.add(internal.name);
					try {
						await opts.setOutputEnabled(internal.name, false);
					} catch {
						blankedOutputs.delete(internal.name);
					}
				}
			}
		} else if (blankedOutputs.size > 0) {
			const toRestore = [...blankedOutputs];
			blankedOutputs.clear();
			for (const name of toRestore) {
				await opts.setOutputEnabled(name, true).catch(() => {});
			}
		}
	};

	return {
		async start(): Promise<void> {
			if (!opts.isStarted() || upowerClient) return;
			const client = createDbusClient({
				bus: 'system',
				name: UPOWER_BUS,
				path: UPOWER_PATH,
				iface: UPOWER_IFACE
			});
			upowerClient = client;

			client.watchProps((changed) => {
				if (!opts.isStarted() || !('LidIsClosed' in changed)) return;
				const closed = Boolean(changed.LidIsClosed);
				if (closed !== lidIsClosed) {
					lidIsClosed = closed;
					void applyPolicy();
				}
			});

			try {
				const props = await client.getAllProps();
				if (!opts.isStarted() || upowerClient !== client) return;
				if (props && 'LidIsClosed' in props) {
					lidIsClosed = Boolean(props.LidIsClosed);
					if (lidIsClosed) void applyPolicy();
				}
			} catch {
				// UPower unavailable
			}
		},
		applyPolicy,
		onOutputsUpdated(): void {
			if (lidIsClosed && blankedOutputs.size === 0) void applyPolicy();
		},
		dispose(): void {
			blankedOutputs.clear();
			if (upowerClient) {
				upowerClient.dispose();
				upowerClient = null;
			}
		}
	};
}

/* ---------- Dynamic Window Icon Resolver ---------- */

export interface BrowserIconResolver {
	watch(scope: DisposerLike, onTabsChanged: () => void): void;
	resolve(id: number, appId: string, title: string, pid: number | undefined): string | null;
}

export function createBrowserIconResolver(opts: {
	ctx: Pick<ModuleContext, 'on'>;
	isStarted: () => boolean;
	getProvider: () => WindowIconProvider | null | undefined;
	getRevision: () => number;
	bumpRevision: () => void;
	runEffects: ReactiveEffectRunner;
}): BrowserIconResolver {
	return {
		watch(scope, onTabsChanged) {
			const unsubHost = opts.ctx.on?.('host:started', () => {
				if (opts.isStarted()) opts.bumpRevision();
			});
			if (unsubHost) scope.add(unsubHost);
			scope.add(
				opts.runEffects((watch) => {
					watch(() => {
						void opts.getRevision();
						const provider = opts.getProvider();
						if (!provider?.connected) return;
						void provider.tabs;
						onTabsChanged();
					});
				})
			);
		},
		resolve(id, appId, title, pid) {
			const provider = opts.getProvider();
			if (!provider?.connected) return null;
			const iconPath = provider.findTabForWindow({ id, appId, title, pid })?.iconPath?.trim();
			return iconPath && existsSync(iconPath) ? iconPath : null;
		}
	};
}

/* ---------- Unified WM Event-Bus Bridge (`wm:*` Topics & Intents) ---------- */

export interface WmEventBusBridgeOptions {
	ctx: Pick<ModuleContext, 'register' | 'on' | 'emit'>;
	scope: DisposerLike;
	backend: string;
	overviewSupported?: boolean;
	containerChromeSupported?: boolean;
	runEffects?: ReactiveEffectRunner;
	getWorkspaces: () => readonly BaseWorkspaceInfo<any>[];
	getActiveWorkspaceId?: () => BaseWorkspaceId | null;
	getWindows: () => readonly BaseWindowInfo[];
	getFocusedWindow: () => BaseWindowInfo | null;
	getOutputs: () => readonly BaseOutputInfo[];
	getFocusedOutput: () => BaseOutputInfo | null;
	getColumns?: () => readonly WmColumnInfo[];
	getIsFullscreen: () => boolean;
	getOverviewOpen?: () => boolean;
	getKeyboardLayouts?: () => readonly string[];
	getKeyboardLayoutIdx?: () => number;
	getScreencastCasts?: () => readonly BaseCastSessionInfo[];
	getMaximizedByOutput: () => Record<string, boolean>;
	getMaxOrTiledByOutput: () => Record<string, boolean>;
	getGamingMode?: () => boolean;
	focusWorkspace: (idOrIdx: BaseWorkspaceId) => Promise<void>;
	focusWindow: (id: BaseWindowId) => Promise<void>;
	closeWindow: (id: BaseWindowId) => Promise<void>;
	moveWindowToWorkspace: (windowId: BaseWindowId, workspaceIdOrIdx: BaseWorkspaceId) => Promise<void>;
	toggleWindowFloating: (id?: BaseWindowId) => Promise<void>;
	toggleWindowFullscreen: (id?: BaseWindowId) => Promise<void>;
	minimizeWindow?: (
		id?: BaseWindowId,
		targetRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	) => Promise<void>;
	unminimizeWindow?: (
		id: BaseWindowId,
		originRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	) => Promise<void>;
	setOutputsPower: (on: boolean) => Promise<void>;
	overview?: { open(): Promise<void>; close(): Promise<void>; toggle(): Promise<void> };
	keyboardLayouts?: { switchNext(): Promise<void>; switchTo(idx: number): Promise<void> };
	outputConfig?: {
		setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void>;
		setScale(output: string, scale: number): Promise<void>;
		setTransform(output: string, transform: BaseOutputTransform): Promise<void>;
		setVrr(output: string, enabled: boolean, onDemand?: boolean): Promise<void>;
		setPosition(output: string, x: number, y: number): Promise<void>;
		setEnabled(output: string, enabled: boolean): Promise<void>;
	};
	screencast?: { clearDynamicCast(): Promise<void>; stopCast?(sessionId: number): Promise<void> };
	launchOrigins?: {
		registerLaunchOrigin(opts: {
			token?: string;
			appId?: string;
			output?: string;
			rect: BaseOriginRect;
			ttlMs?: number;
		}): Promise<void>;
		setAppOrigin(appId: string, rect: BaseOriginRect, output?: string): Promise<void>;
		clearAppOrigin(appId: string, output?: string): Promise<void>;
	};
	session?: { quit(): Promise<void> };
	sendNiriAction?: (action: Record<string, unknown>) => Promise<void>;
	startTabDrag?: (id?: BaseWindowId) => Promise<void>;
	setWindowSticky?: (sticky: boolean, id?: BaseWindowId) => Promise<void>;
	toggleWindowAboveFullscreen?: (id?: BaseWindowId) => Promise<void>;
}

export interface WmEventBusBridge {
	publish(): void;
	publishState(): void;
	resetActiveMonitor(): void;
}

const NIRI_WINDOW_TARGETED_TOPICS: ReadonlyArray<readonly [string, string]> = [
	['wm:toggle-column-tab-lock', 'ToggleColumnTabLock'],
	['wm:toggle-window-tab-pin', 'ToggleWindowTabPin'],
	['wm:close-other-tabs', 'CloseOtherTabs'],
	['wm:move-tab-left', 'MoveTabLeft'],
	['wm:move-tab-right', 'MoveTabRight'],
	['wm:consume-window-into-column', 'ConsumeWindowIntoColumn'],
	['wm:expel-all-tabs', 'ExpelAllTabs'],
	['wm:toggle-column-tabbed-display', 'ToggleColumnTabbedDisplay'],
	['wm:switch-preset-column-width', 'SwitchPresetColumnWidth'],
	['wm:maximize-column', 'MaximizeColumn'],
	['wm:move-column-left', 'MoveColumnLeft'],
	['wm:move-column-right', 'MoveColumnRight']
];

export function installWmEventBusBridge(opts: WmEventBusBridgeOptions): WmEventBusBridge | null {
	const { ctx, scope, backend } = opts;
	if (!ctx.register || !ctx.on) return null;

	const reg = (topic: string, suffix: string) =>
		ctx.register!(topic, { id: `${backend}-${suffix}`, retain: true, singleton: true });
	const on = <T = void>(topic: string, fn: (p: T) => void) => scope.add(ctx.on!(topic, fn));
	const run = (p: Promise<void> | undefined) => {
		void p?.catch(() => {});
	};

	const emitWorkspaces = reg('wm:workspaces', 'workspaces');
	const emitWindows = reg('wm:windows', 'windows');
	const emitColumns = opts.getColumns ? reg('wm:columns', 'columns') : null;
	const emitOutputs = reg('wm:outputs', 'outputs');
	const emitState = reg('wm:state', 'state');

	const resolveActiveWsId = (list: readonly BaseWorkspaceInfo<any>[]): BaseWorkspaceId | null =>
		opts.getActiveWorkspaceId
			? opts.getActiveWorkspaceId()
			: (list.find((w) => w.focused)?.id ?? list.find((w) => w.active)?.id ?? null);

	const buildStatePayload = () => {
		const screencastCasts = opts.getScreencastCasts?.() ?? [];
		const gamingMode = opts.getGamingMode ? Boolean(opts.getGamingMode()) : undefined;
		return {
			backend,
			isFullscreen: opts.getIsFullscreen(),
			overviewOpen: Boolean(opts.getOverviewOpen?.()),
			overviewSupported: Boolean(opts.overviewSupported),
			...(opts.containerChromeSupported ? { containerChromeSupported: true } : {}),
			keyboardLayouts: opts.getKeyboardLayouts?.() ?? [],
			keyboardLayoutIdx: opts.getKeyboardLayoutIdx?.() ?? 0,
			screencasting: Boolean(screencastCasts.some((c) => c.isActive)),
			screencastCasts,
			maximizedByOutput: opts.getMaximizedByOutput(),
			maxOrTiledByOutput: opts.getMaxOrTiledByOutput(),
			...(gamingMode !== undefined ? { gamingMode } : {})
		};
	};

	const initWorkspaces = opts.getWorkspaces();
	const initActiveWsId = resolveActiveWsId(initWorkspaces);
	const initWindows = opts.getWindows();
	const initFocusedWin = opts.getFocusedWindow();
	const initColumns = opts.getColumns ? opts.getColumns() : null;
	const initOverview = Boolean(opts.getOverviewOpen?.());
	const initOutputs = opts.getOutputs();
	const initFocusedOut = opts.getFocusedOutput();
	const initState = buildStatePayload();

	const wsHandle = emitWorkspaces({ workspaces: initWorkspaces, activeWorkspaceId: initActiveWsId }) as EventHandle<Record<string, unknown>>;
	const winHandle = emitWindows({ windows: initWindows, focusedWindow: initFocusedWin }) as EventHandle<Record<string, unknown>>;
	const colHandle = emitColumns ? (emitColumns({ columns: initColumns, overviewOpen: initOverview }) as EventHandle<Record<string, unknown>>) : null;
	const outHandle = emitOutputs({ outputs: initOutputs, focusedOutput: initFocusedOut }) as EventHandle<Record<string, unknown>>;
	const stateHandle = emitState(initState) as EventHandle<Record<string, unknown>>;

	let stopEffects: (() => void) | null = null;
	if (opts.runEffects) {
		let lastWsList = initWorkspaces;
		let lastActiveWsId = initActiveWsId;
		let lastWindows = initWindows;
		let lastFocusedWin = initFocusedWin;
		let lastColumns = initColumns;
		let lastOverview = initOverview;
		let lastOutputs = initOutputs;
		let lastFocusedOut = initFocusedOut;
		let lastState = initState;

		stopEffects = opts.runEffects((watch) => {
			watch(() => {
				const list = opts.getWorkspaces();
				const active = resolveActiveWsId(list);
				if (list === lastWsList && active === lastActiveWsId) return;
				lastWsList = list;
				lastActiveWsId = active;
				wsHandle.emit({ workspaces: list, activeWorkspaceId: active });
			});
			watch(() => {
				const list = opts.getWindows();
				const focused = opts.getFocusedWindow();
				if (list === lastWindows && focused === lastFocusedWin) return;
				lastWindows = list;
				lastFocusedWin = focused;
				winHandle.emit({ windows: list, focusedWindow: focused });
			});
			if (opts.getColumns && colHandle) {
				const getCols = opts.getColumns;
				watch(() => {
					const cols = getCols();
					const overview = Boolean(opts.getOverviewOpen?.());
					if (cols === lastColumns && overview === lastOverview) return;
					lastColumns = cols;
					lastOverview = overview;
					colHandle.emit({ columns: cols, overviewOpen: overview });
				});
			}
			watch(() => {
				const outs = opts.getOutputs();
				const focused = opts.getFocusedOutput();
				if (outs === lastOutputs && focused === lastFocusedOut) return;
				lastOutputs = outs;
				lastFocusedOut = focused;
				outHandle.emit({ outputs: outs, focusedOutput: focused });
			});
			watch(() => {
				const next = buildStatePayload();
				if (
					next.isFullscreen === lastState.isFullscreen &&
					next.overviewOpen === lastState.overviewOpen &&
					next.keyboardLayoutIdx === lastState.keyboardLayoutIdx &&
					next.screencasting === lastState.screencasting &&
					next.gamingMode === lastState.gamingMode &&
					stringArraysEqual(next.keyboardLayouts, lastState.keyboardLayouts) &&
					castsEqual(next.screencastCasts, lastState.screencastCasts) &&
					boolMapsEqual(next.maximizedByOutput, lastState.maximizedByOutput) &&
					boolMapsEqual(next.maxOrTiledByOutput, lastState.maxOrTiledByOutput)
				) {
					return;
				}
				lastState = next;
				stateHandle.emit(next);
			});
		});
	}

	let lastEmittedActiveMonitor: string | null = null;
	scope.add(() => {
		stopEffects?.();
		for (const h of [wsHandle, winHandle, colHandle, outHandle, stateHandle]) h?.dispose?.('stopped');
		for (const e of [emitWorkspaces, emitWindows, emitColumns, emitOutputs, emitState]) e?.dispose?.();
		lastEmittedActiveMonitor = null;
	});

	if (opts.sendNiriAction) {
		const sendNiriAction = opts.sendNiriAction;
		const sendTargeted = async (action: Record<string, unknown>, windowId?: BaseWindowId) => {
			if (windowId !== undefined && windowId !== null) {
				const numId = Number(windowId);
				if (Number.isFinite(numId) && Number(opts.getFocusedWindow()?.id) !== numId) {
					await opts.focusWindow(numId);
				}
			}
			await sendNiriAction(action);
		};
		for (const [topic, actionKey] of NIRI_WINDOW_TARGETED_TOPICS) {
			on<{ windowId?: BaseWindowId }>(topic, (p) => run(sendTargeted({ [actionKey]: {} }, p?.windowId)));
		}
		on<{ windowId?: BaseWindowId }>('wm:expel-window', (p) => {
			const numId = p?.windowId !== undefined && p?.windowId !== null ? Number(p.windowId) : NaN;
			run(sendNiriAction({ ConsumeOrExpelWindowRight: { id: Number.isFinite(numId) ? numId : null } }));
		});
	}

	if (opts.startTabDrag) {
		const startTabDrag = opts.startTabDrag;
		on<{ windowId?: BaseWindowId }>('wm:start-tab-drag', (p) => run(startTabDrag(p?.windowId)));
	}
	on<{ id?: BaseWorkspaceId }>('wm:focus-workspace', (p) => {
		if (p?.id !== undefined) run(opts.focusWorkspace(p.id));
	});
	on<{ id?: BaseWindowId }>('wm:focus-window', (p) => {
		if (p?.id !== undefined) run(opts.focusWindow(p.id));
	});
	on<{ id?: BaseWindowId }>('wm:close-window', (p) => {
		if (p?.id !== undefined) run(opts.closeWindow(p.id));
	});
	on<{ windowId?: BaseWindowId; workspaceId?: BaseWorkspaceId }>('wm:move-window-to-workspace', (p) => {
		if (p?.windowId !== undefined && p?.workspaceId !== undefined) {
			run(opts.moveWindowToWorkspace(p.windowId, p.workspaceId));
		}
	});
	on<{ id?: BaseWindowId }>('wm:toggle-floating', (p) => run(opts.toggleWindowFloating(p?.id)));
	on<{ id?: BaseWindowId }>('wm:toggle-fullscreen', (p) => run(opts.toggleWindowFullscreen(p?.id)));
	if (opts.minimizeWindow) {
		const minimizeWindow = opts.minimizeWindow;
		on<{
			id?: BaseWindowId;
			targetRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
		}>('wm:minimize-window', (p) => run(minimizeWindow(p?.id, p?.targetRect)));
	}
	if (opts.unminimizeWindow) {
		const unminimizeWindow = opts.unminimizeWindow;
		on<{
			id?: BaseWindowId;
			originRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
		}>('wm:unminimize-window', (p) => {
			if (p?.id !== undefined) run(unminimizeWindow(p.id, p.originRect));
		});
	}
	on<{ on?: boolean }>('wm:outputs-power', (p) => {
		if (typeof p?.on === 'boolean') run(opts.setOutputsPower(p.on));
	});
	if (opts.overview) {
		const ov = opts.overview;
		on<{ open?: boolean }>('wm:toggle-overview', (p) =>
			run(p?.open === true ? ov.open() : p?.open === false ? ov.close() : ov.toggle())
		);
	}
	if (opts.keyboardLayouts) {
		const kb = opts.keyboardLayouts;
		on<{ index?: number }>('wm:switch-keyboard', (p) =>
			run(typeof p?.index === 'number' ? kb.switchTo(p.index) : kb.switchNext())
		);
	}
	if (opts.session) {
		const session = opts.session;
		on('wm:quit', () => run(session.quit()));
	}
	if (opts.launchOrigins) {
		const lo = opts.launchOrigins;
		on<{ token?: string; appId?: string; output?: string; rect?: BaseOriginRect; ttlMs?: number }>(
			'wm:register-launch-origin',
			(p) => {
				if (p?.rect) run(lo.registerLaunchOrigin({ token: p.token, appId: p.appId, output: p.output, rect: p.rect, ttlMs: p.ttlMs }));
			}
		);
		on<{ appId?: string; rect?: BaseOriginRect; output?: string }>('wm:set-app-origin', (p) => {
			if (p?.appId && p?.rect) run(lo.setAppOrigin(p.appId, p.rect, p.output));
		});
		on<{ appId?: string; output?: string }>('wm:clear-app-origin', (p) => {
			if (p?.appId) run(lo.clearAppOrigin(p.appId, p.output));
		});
	}
	if (opts.outputConfig) {
		const oc = opts.outputConfig;
		on<{
			output?: string;
			scale?: number;
			mode?: { width: number; height: number; refreshHz?: number };
			position?: { x: number; y: number };
			transform?: BaseOutputTransform;
			vrr?: boolean;
			vrrOnDemand?: boolean;
			enabled?: boolean;
		}>('wm:configure-output', (p) => {
			if (!p?.output) return;
			if (typeof p.scale === 'number') run(oc.setScale(p.output, p.scale));
			if (p.mode) run(oc.setMode(p.output, p.mode.width, p.mode.height, p.mode.refreshHz));
			if (p.position && typeof p.position.x === 'number' && typeof p.position.y === 'number') {
				run(oc.setPosition(p.output, Math.round(p.position.x), Math.round(p.position.y)));
			}
			if (p.transform) run(oc.setTransform(p.output, p.transform));
			if (typeof p.vrr === 'boolean') run(oc.setVrr(p.output, p.vrr, Boolean(p.vrrOnDemand)));
			if (typeof p.enabled === 'boolean') run(oc.setEnabled(p.output, p.enabled));
		});
	}
	if (opts.setWindowSticky) {
		const setSticky = opts.setWindowSticky;
		on<{ id?: BaseWindowId; sticky?: boolean }>('wm:set-window-sticky', (p) => {
			if (typeof p?.sticky === 'boolean') run(setSticky(p.sticky, p.id));
		});
	}
	if (opts.toggleWindowAboveFullscreen) {
		const toggleAbove = opts.toggleWindowAboveFullscreen;
		on<{ id?: BaseWindowId }>('wm:toggle-window-above-fullscreen', (p) => run(toggleAbove(p?.id)));
	}
	if (opts.screencast) {
		const sc = opts.screencast;
		on<{ sessionId?: number; clearDynamic?: boolean }>('wm:stop-cast', (p) => {
			if (p?.clearDynamic) run(sc.clearDynamicCast());
			else if (typeof p?.sessionId === 'number') run(sc.stopCast?.(p.sessionId));
		});
	}

	return {
		publish() {
			const workspaces = opts.getWorkspaces();
			wsHandle?.emit?.({ workspaces, activeWorkspaceId: resolveActiveWsId(workspaces) });
			winHandle?.emit?.({ windows: opts.getWindows(), focusedWindow: opts.getFocusedWindow() });
			if (opts.getColumns && colHandle) {
				colHandle.emit?.({ columns: opts.getColumns(), overviewOpen: Boolean(opts.getOverviewOpen?.()) });
			}
			outHandle?.emit?.({ outputs: opts.getOutputs(), focusedOutput: opts.getFocusedOutput() });
			stateHandle?.emit?.(buildStatePayload());

			const nextConnector = opts.getFocusedOutput()?.name ?? null;
			if (nextConnector !== lastEmittedActiveMonitor) {
				lastEmittedActiveMonitor = nextConnector;
				ctx.emit('host:active-monitor', { connector: nextConnector });
			}
		},
		publishState() {
			stateHandle?.emit?.(buildStatePayload());
		},
		resetActiveMonitor() {
			lastEmittedActiveMonitor = null;
		}
	};
}

/* ---------- Niri-Protocol EventStream Store (Staging + Reducer + 16ms Flush) ---------- */

export interface NiriProtocolStore<TLayoutMode extends string = never> {
	readonly rawWorkspaces: Map<number, NiriProtocolWorkspace<TLayoutMode>>;
	readonly rawWindows: Map<number, NiriProtocolWindow>;
	readonly rawOutputs: Map<string, NiriProtocolOutput>;
	readonly rawCasts: Map<number, NiriProtocolCast>;
	ingestEvent(ev: Record<string, any>): boolean;
	setRawOutputs(map: Record<string, unknown>): void;
	markWindowsDirty(): void;
	markWorkspacesDirty(): void;
	scheduleFlush(): void;
	scheduleOutputsRefresh(delayMs?: number): void;
	resolveWorkspaceReference(idOrIdx: BaseWorkspaceId): Record<string, unknown>;
	listVisibleWindowRects(
		output: string,
		fetchFreshWindows?: () => Promise<NiriProtocolWindow[] | null>
	): Promise<BaseVisibleWindowRect[]>;
	reset(): void;
}

const sameLayoutPair = (a?: [number, number], b?: [number, number]): boolean =>
	!a && !b ? true : !a || !b ? false : Math.abs(Number(a[0]) - Number(b[0])) < 0.5 && Math.abs(Number(a[1]) - Number(b[1])) < 0.5;

const sameLayoutPos = (a?: [number, number] | null, b?: [number, number] | null): boolean =>
	!a && !b ? true : !a || !b ? false : Number(a[0]) === Number(b[0]) && Number(a[1]) === Number(b[1]);

export function createNiriProtocolStore<TLayoutMode extends string = never>(opts: {
	ctx: Pick<ModuleContext, 'emit'>;
	isStarted: () => boolean;
	scheduleTimeout: (ms: number, fn: () => void) => () => void;
	sink: NiriProtocolStateSink<TLayoutMode>;
	resolveWindowIcon: (id: number, appId: string, title: string, pid: number | undefined) => string | null;
	onOutputsUpdated: () => void;
	fetchOutputs: () => Promise<void>;
	onConfigLoaded: () => void;
}): NiriProtocolStore<TLayoutMode> {
	const { sink } = opts;
	const rawWorkspaces = new Map<number, NiriProtocolWorkspace<TLayoutMode>>();
	const rawWindows = new Map<number, NiriProtocolWindow>();
	const rawOutputs = new Map<string, NiriProtocolOutput>();
	const rawCasts = new Map<number, NiriProtocolCast>();
	const windowInfoCache = new Map<number, BaseWindowInfo>();
	const workspaceInfoCache = new Map<number, BaseWorkspaceInfo<TLayoutMode>>();
	const lastActiveWindowByColId = new Map<number, number>();

	let dirtyWorkspaces = false;
	let dirtyWindows = false;
	let dirtyColumns = false;
	let dirtyOutputs = false;
	let dirtyCasts = false;
	let dirtyLayoutFlags = false;
	let cancelFlushTimer: (() => void) | null = null;
	let cancelOutputsRefreshTimer: (() => void) | null = null;
	let lastEmittedActiveMonitor: string | null = null;

	const scheduleOutputsRefresh = (delayMs = 60): void => {
		if (!opts.isStarted()) return;
		if (cancelOutputsRefreshTimer) {
			cancelOutputsRefreshTimer();
			cancelOutputsRefreshTimer = null;
		}
		cancelOutputsRefreshTimer = opts.scheduleTimeout(delayMs, () => {
			cancelOutputsRefreshTimer = null;
			if (opts.isStarted()) void opts.fetchOutputs();
		});
	};

	const flush = (): void => {
		const wsOutputById = new Map<number, string | null>();
		const winCounts = new Map<number, number>();
		let activeFocusedOut = sink.focusedOutputName;

		for (const ws of rawWorkspaces.values()) {
			wsOutputById.set(ws.id, ws.output ?? null);
			if (ws.is_focused && ws.output) activeFocusedOut = ws.output;
		}
		if (!activeFocusedOut) {
			for (const ws of rawWorkspaces.values()) {
				if (ws.is_active && ws.output) {
					activeFocusedOut = ws.output;
					break;
				}
			}
		}
		if (activeFocusedOut !== sink.focusedOutputName) {
			sink.focusedOutputName = activeFocusedOut;
			dirtyOutputs = true;
		}

		if (dirtyWorkspaces || dirtyWindows) {
			for (const w of rawWindows.values()) {
				if (typeof w.workspace_id === 'number') {
					winCounts.set(w.workspace_id, (winCounts.get(w.workspace_id) ?? 0) + 1);
				}
			}
		}

		const outputsDirty = dirtyOutputs;
		if (outputsDirty) {
			dirtyOutputs = false;
			const nextOutputs = buildNiriOutputInfos(rawOutputs, activeFocusedOut);
			if (!outputsEqual(sink.outputs, nextOutputs)) sink.outputs = nextOutputs;
			opts.onOutputsUpdated();
		}

		const shouldRecomputeLayoutFlags = dirtyLayoutFlags || outputsDirty || dirtyWorkspaces || dirtyWindows;
		const shouldRecomputeColumns = dirtyColumns || outputsDirty || dirtyWorkspaces || dirtyWindows;
		dirtyLayoutFlags = false;
		dirtyColumns = false;

		if (dirtyWorkspaces) {
			dirtyWorkspaces = false;
			const nextWs = buildNiriWorkspaceInfos(rawWorkspaces, winCounts, workspaceInfoCache);
			if (!shallowRefArraysEqual(sink.workspaces, nextWs)) sink.workspaces = nextWs;
		}

		if (dirtyWindows) {
			dirtyWindows = false;
			const { windows: nextWindows, focused: nextFocusedWindow } = buildNiriWindowInfos(
				rawWindows,
				wsOutputById,
				rawOutputs,
				windowInfoCache,
				opts.resolveWindowIcon
			);
			if (!shallowRefArraysEqual(sink.windows, nextWindows)) {
				sink.windows = nextWindows;
				if (sink.focusedWindow !== nextFocusedWindow) sink.focusedWindow = nextFocusedWindow;
				const nextFullscreen = Boolean(nextFocusedWindow?.fullscreen);
				if (sink.isFullscreen !== nextFullscreen) sink.isFullscreen = nextFullscreen;
			}
		}

		if (shouldRecomputeColumns) {
			const nextCols = recomputeColumns(rawWorkspaces, rawWindows, sink.windows, lastActiveWindowByColId);
			if (!columnsEqual(sink.columns, nextCols)) sink.columns = nextCols;
		}

		if (shouldRecomputeLayoutFlags) {
			const { nextMax, nextMaxOrTiled } = recomputeOutputLayoutFlags(rawWorkspaces, rawWindows, rawOutputs);
			if (!boolMapsEqual(sink.maximizedByOutput, nextMax)) sink.maximizedByOutput = nextMax;
			if (!boolMapsEqual(sink.maxOrTiledByOutput, nextMaxOrTiled)) sink.maxOrTiledByOutput = nextMaxOrTiled;
		}

		if (dirtyCasts) {
			dirtyCasts = false;
			const nextCasts = [...rawCasts.values()].filter((c) => !isInternalShellCaptureCast(c)).map(toCastSessionInfo);
			if (!castsEqual(sink.casts, nextCasts)) sink.casts = nextCasts;
		}

		const nextConnector = sink.focusedOutput?.name ?? null;
		if (nextConnector !== lastEmittedActiveMonitor) {
			lastEmittedActiveMonitor = nextConnector;
			opts.ctx.emit('host:active-monitor', { connector: nextConnector });
		}
	};

	const scheduleFlush = (): void => {
		if (cancelFlushTimer || !opts.isStarted()) return;
		cancelFlushTimer = opts.scheduleTimeout(16, () => {
			cancelFlushTimer = null;
			flush();
		});
	};

	return {
		rawWorkspaces,
		rawWindows,
		rawOutputs,
		rawCasts,
		scheduleOutputsRefresh,
		scheduleFlush,

		ingestEvent(ev: Record<string, any>): boolean {
			if (Array.isArray(ev.WorkspacesChanged?.workspaces)) {
				rawWorkspaces.clear();
				const wsOutputs = new Set<string>();
				let hasUnknownOutput = false;
				for (const ws of ev.WorkspacesChanged.workspaces as NiriProtocolWorkspace<TLayoutMode>[]) {
					if (ws && typeof ws.id === 'number') {
						rawWorkspaces.set(ws.id, ws);
						if (ws.output) {
							wsOutputs.add(ws.output);
							if (rawOutputs.size > 0 && !rawOutputs.has(ws.output)) hasUnknownOutput = true;
						}
					}
				}
				let missingKnownOutput = false;
				if (!hasUnknownOutput && rawOutputs.size > 0 && wsOutputs.size > 0) {
					for (const [outName, rawOut] of rawOutputs) {
						if (rawOut.logical != null && rawOut.current_mode != null && !wsOutputs.has(outName)) {
							missingKnownOutput = true;
							break;
						}
					}
				}
				if (hasUnknownOutput || missingKnownOutput) scheduleOutputsRefresh(40);
				dirtyWorkspaces = dirtyOutputs = dirtyWindows = true;
				scheduleFlush();
				return true;
			}

			if (ev.WorkspaceActivated) {
				const { id, focused } = ev.WorkspaceActivated as { id: number; focused: boolean };
				const target = rawWorkspaces.get(id);
				for (const [wsId, ws] of rawWorkspaces) {
					const sameOut = target && ws.output === target.output;
					const nextActive = wsId === id ? true : sameOut ? false : ws.is_active;
					const nextFocused = focused ? wsId === id : ws.is_focused;
					if (ws.is_active !== nextActive || ws.is_focused !== nextFocused) {
						rawWorkspaces.set(wsId, { ...ws, is_active: nextActive, is_focused: nextFocused });
					}
				}
				dirtyWorkspaces = dirtyOutputs = dirtyWindows = true;
				scheduleFlush();
				return true;
			}

			if (ev.WorkspaceActiveWindowChanged) {
				const { workspace_id, active_window_id } = ev.WorkspaceActiveWindowChanged as {
					workspace_id: number;
					active_window_id: number | null;
				};
				const ws = rawWorkspaces.get(workspace_id);
				if (ws && ws.active_window_id !== active_window_id) {
					rawWorkspaces.set(workspace_id, { ...ws, active_window_id });
					dirtyLayoutFlags = dirtyColumns = true;
					scheduleFlush();
				}
				return true;
			}

			if (ev.WorkspaceUrgencyChanged) {
				const { id, urgent } = ev.WorkspaceUrgencyChanged as { id: number; urgent: boolean };
				const ws = rawWorkspaces.get(id);
				if (ws) {
					rawWorkspaces.set(id, { ...ws, is_urgent: Boolean(urgent) });
					dirtyWorkspaces = true;
					scheduleFlush();
				}
				return true;
			}

			if (Array.isArray(ev.WindowsChanged?.windows)) {
				rawWindows.clear();
				for (const w of ev.WindowsChanged.windows as NiriProtocolWindow[]) {
					if (w && typeof w.id === 'number') rawWindows.set(w.id, w);
				}
				dirtyWindows = dirtyWorkspaces = true;
				scheduleFlush();
				return true;
			}

			if (ev.WindowOpenedOrChanged?.window) {
				const win = ev.WindowOpenedOrChanged.window as NiriProtocolWindow;
				if (win.is_focused) {
					for (const [id, existing] of rawWindows) {
						if (id !== win.id && existing.is_focused) {
							rawWindows.set(id, { ...existing, is_focused: false });
						}
					}
				}
				rawWindows.set(win.id, win);
				dirtyWindows = dirtyWorkspaces = true;
				scheduleFlush();
				return true;
			}

			if (ev.WindowClosed) {
				if (rawWindows.delete((ev.WindowClosed as { id: number }).id)) {
					dirtyWindows = dirtyWorkspaces = true;
					scheduleFlush();
				}
				return true;
			}

			if (ev.WindowFocusChanged) {
				const { id } = ev.WindowFocusChanged as { id: number | null };
				let changed = false;
				for (const [winId, win] of rawWindows) {
					const shouldFocus = id !== null && winId === id;
					if (win.is_focused !== shouldFocus) {
						rawWindows.set(winId, { ...win, is_focused: shouldFocus });
						changed = true;
					}
				}
				if (changed) {
					dirtyWindows = dirtyLayoutFlags = true;
					scheduleFlush();
				}
				return true;
			}

			if (ev.WindowUrgencyChanged) {
				const { id, urgent } = ev.WindowUrgencyChanged as { id: number; urgent: boolean };
				const win = rawWindows.get(id);
				if (win && win.is_urgent !== Boolean(urgent)) {
					rawWindows.set(id, { ...win, is_urgent: Boolean(urgent) });
					dirtyWindows = true;
					scheduleFlush();
				}
				return true;
			}

			if (ev.SystemBell) {
				const rawId = (ev.SystemBell as { window_id?: number | null }).window_id;
				opts.ctx.emit?.('wm:system-bell', {
					windowId: typeof rawId === 'number' && Number.isFinite(rawId) ? rawId : null
				});
				return true;
			}

			if (Array.isArray(ev.WindowLayoutsChanged?.changes)) {
				let sizeChanged = false;
				let columnChanged = false;
				for (const pair of ev.WindowLayoutsChanged.changes as Array<[number, NiriProtocolWindowLayout]>) {
					if (!Array.isArray(pair) || pair.length < 2) continue;
					const winId = Number(pair[0]);
					const existing = rawWindows.get(winId);
					if (!existing) continue;
					const prev = existing.layout;
					const next = pair[1];
					const winSizeChanged =
						!sameLayoutPair(prev?.tile_size, next?.tile_size) ||
						!sameLayoutPair(prev?.window_size, next?.window_size);
					const winColChanged =
						!sameLayoutPos(prev?.pos_in_scrolling_layout, next?.pos_in_scrolling_layout) ||
						(prev?.column_id ?? null) !== (next?.column_id ?? null) ||
						Boolean(prev?.is_tabbed) !== Boolean(next?.is_tabbed) ||
						(prev?.tab_count ?? 1) !== (next?.tab_count ?? 1) ||
						Boolean(prev?.is_tab_pinned) !== Boolean(next?.is_tab_pinned) ||
						Boolean(prev?.is_column_tab_locked) !== Boolean(next?.is_column_tab_locked) ||
						(prev?.tab_group ?? null) !== (next?.tab_group ?? null);
					if (winSizeChanged) sizeChanged = true;
					if (winColChanged) columnChanged = true;
					if (winSizeChanged || winColChanged) rawWindows.set(winId, { ...existing, layout: next });
					else existing.layout = next;
				}
				if (sizeChanged) dirtyWindows = dirtyLayoutFlags = true;
				if (sizeChanged || columnChanged) {
					dirtyColumns = true;
					scheduleFlush();
				}
				return true;
			}

			if (ev.OverviewOpenedOrClosed) {
				sink.overviewOpen = Boolean(ev.OverviewOpenedOrClosed.is_open);
				return true;
			}

			if (ev.TouchpadToggled && typeof ev.TouchpadToggled.on === 'boolean') {
				sink.touchpadEnabled = ev.TouchpadToggled.on;
				return true;
			}

			if (ev.KeyboardLayoutsChanged?.keyboard_layouts) {
				const kl = ev.KeyboardLayoutsChanged.keyboard_layouts;
				if (Array.isArray(kl.names)) sink.keyboardLayoutNames = kl.names.map(String);
				if (typeof kl.current_idx === 'number') sink.keyboardLayoutIdx = kl.current_idx;
				return true;
			}

			if (ev.KeyboardLayoutSwitched) {
				const idx = Number(ev.KeyboardLayoutSwitched.idx ?? 0);
				if (Number.isFinite(idx)) {
					sink.keyboardLayoutIdx = idx;
					const layoutName = sink.keyboardLayoutNames[idx] ?? '';
					opts.ctx.emit('compositor:keyboard-layout-switched', { idx, name: layoutName });
					if (layoutName) {
						opts.ctx.emit('toast', {
							id: 'keyboard-layout',
							kind: 'info',
							icon: 'language',
							title: 'Keyboard Layout',
							displayText: layoutName,
							durationMs: 1400
						});
					}
				}
				return true;
			}

			if (Array.isArray(ev.CastsChanged?.casts)) {
				rawCasts.clear();
				for (const cast of ev.CastsChanged.casts as NiriProtocolCast[]) {
					if (cast && typeof cast.stream_id === 'number') rawCasts.set(cast.stream_id, cast);
				}
				dirtyCasts = true;
				scheduleFlush();
				return true;
			}

			if (ev.CastStartedOrChanged?.cast) {
				const cast = ev.CastStartedOrChanged.cast as NiriProtocolCast;
				if (typeof cast.stream_id === 'number') {
					rawCasts.set(cast.stream_id, cast);
					dirtyCasts = true;
					scheduleFlush();
				}
				return true;
			}

			if (ev.CastStopped) {
				const streamId = Number(ev.CastStopped.stream_id);
				const prev = rawCasts.get(streamId);
				if (rawCasts.delete(streamId)) {
					if (typeof prev?.pid === 'number') ownChildPidCache.delete(prev.pid);
					dirtyCasts = true;
					scheduleFlush();
				}
				return true;
			}

			if (ev.ConfigLoaded) {
				opts.onConfigLoaded();
				opts.ctx.emit('compositor:refresh-config', {});
				return true;
			}

			return false;
		},

		setRawOutputs(map) {
			rawOutputs.clear();
			for (const [key, val] of Object.entries(map)) {
				if (val && typeof val === 'object') {
					const out = val as NiriProtocolOutput;
					rawOutputs.set(out.name || key, out);
				}
			}
			dirtyOutputs = dirtyWindows = true;
			scheduleFlush();
		},

		markWindowsDirty() {
			dirtyWindows = true;
			scheduleFlush();
		},

		markWorkspacesDirty() {
			dirtyWorkspaces = true;
			scheduleFlush();
		},

		resolveWorkspaceReference(idOrIdx) {
			return resolveNiriWorkspaceReference(rawWorkspaces, idOrIdx);
		},

		listVisibleWindowRects(output, fetchFreshWindows) {
			return computeNiriVisibleWindowRects(output, rawWorkspaces, rawOutputs, rawWindows, fetchFreshWindows);
		},

		reset() {
			lastEmittedActiveMonitor = null;
			windowInfoCache.clear();
			workspaceInfoCache.clear();
			ownChildPidCache.clear();
			dirtyWorkspaces = dirtyWindows = dirtyColumns = dirtyOutputs = dirtyCasts = dirtyLayoutFlags = false;
			if (cancelFlushTimer) {
				cancelFlushTimer();
				cancelFlushTimer = null;
			}
			if (cancelOutputsRefreshTimer) {
				cancelOutputsRefreshTimer();
				cancelOutputsRefreshTimer = null;
			}
		}
	};
}

/* ---------- Shared Niri-Protocol Facets & Action Dispatchers ---------- */

const toFiniteWindowId = (id: BaseWindowId | undefined): number | null => {
	if (id === undefined) return null;
	const n = Number(id);
	return Number.isFinite(n) ? n : null;
};

export function createNiriCoreFacets(opts: {
	sendAction: (action: Record<string, unknown>) => Promise<void>;
	sendOutputAction: (output: string, action: unknown) => Promise<void>;
	sendRequest: (payload: Record<string, unknown>) => Promise<unknown>;
	sink: Pick<NiriProtocolStateSink<any>, 'overviewOpen' | 'keyboardLayoutNames' | 'keyboardLayoutIdx' | 'casts'>;
	onLaunchOriginError?: (op: string, err: unknown, appId?: string) => void;
}) {
	const { sink } = opts;
	return {
		overview: {
			get isOpen(): boolean {
				return sink.overviewOpen;
			},
			toggle: () => opts.sendAction({ ToggleOverview: {} }),
			open: () => opts.sendAction({ OpenOverview: {} }),
			close: () => opts.sendAction({ CloseOverview: {} })
		},
		keyboardLayouts: {
			get names(): string[] {
				return sink.keyboardLayoutNames;
			},
			get currentIdx(): number {
				return sink.keyboardLayoutIdx;
			},
			get currentName(): string {
				return sink.keyboardLayoutNames[sink.keyboardLayoutIdx] ?? sink.keyboardLayoutNames[0] ?? '';
			},
			switchNext: () => opts.sendAction({ SwitchLayout: { layout: 'Next' } }),
			switchTo: (idx: number) =>
				opts.sendAction({ SwitchLayout: { layout: { Index: Math.max(0, Math.round(idx)) } } })
		},
		outputConfig: {
			setMode: (output: string, width: number, height: number, refreshHz?: number) =>
				opts.sendOutputAction(output, {
					Mode: {
						mode: {
							Specific: {
								width: Math.round(width),
								height: Math.round(height),
								refresh: typeof refreshHz === 'number' && Number.isFinite(refreshHz) ? refreshHz : null
							}
						}
					}
				}),
			setScale: (output: string, scale: number) =>
				opts.sendOutputAction(output, {
					Scale: { scale: { Specific: Math.max(0.25, Math.min(4.0, Number(scale))) } }
				}),
			setTransform: (output: string, transform: BaseOutputTransform) =>
				opts.sendOutputAction(output, { Transform: { transform: toNiriTransformEnum(transform) } }),
			setVrr: (output: string, enabled: boolean, onDemand = false) =>
				opts.sendOutputAction(output, {
					Vrr: { vrr: { vrr: Boolean(enabled), on_demand: Boolean(enabled && onDemand) } }
				}),
			setPosition: (output: string, x: number, y: number) =>
				opts.sendOutputAction(output, {
					Position: { position: { Specific: { x: Math.round(x), y: Math.round(y) } } }
				}),
			setEnabled: (output: string, enabled: boolean) =>
				opts.sendOutputAction(output, enabled ? 'On' : 'Off')
		},
		screencast: {
			get casts(): BaseCastSessionInfo[] {
				return sink.casts;
			},
			setDynamicCastWindow: (id?: BaseWindowId) =>
				opts.sendAction({ SetDynamicCastWindow: { id: toFiniteWindowId(id) } }),
			setDynamicCastOutput: (name?: string) =>
				opts.sendAction({ SetDynamicCastMonitor: { output: name && name.trim() ? name.trim() : null } }),
			clearDynamicCast: () => opts.sendAction({ ClearDynamicCastTarget: {} }),
			async stopCast(sessionId: number): Promise<void> {
				const numericId = Number(sessionId);
				if (Number.isFinite(numericId)) await opts.sendAction({ StopCast: { session_id: numericId } });
			}
		},
		launchOrigins: {
			async registerLaunchOrigin(req: {
				token?: string;
				appId?: string;
				output?: string;
				rect: BaseOriginRect;
				ttlMs?: number;
			}): Promise<void> {
				try {
					await opts.sendRequest({
						RegisterLaunchOrigin: {
							token: req.token ?? null,
							app_id: req.appId ?? null,
							output: req.output ?? null,
							rect: {
								x: req.rect.x,
								y: req.rect.y,
								width: Math.max(1, req.rect.width),
								height: Math.max(1, req.rect.height)
							},
							ttl_ms: req.ttlMs ?? 5000
						}
					});
				} catch (err) {
					opts.onLaunchOriginError?.('registerLaunchOrigin', err);
				}
			},
			async setAppOrigin(appId: string, rect: BaseOriginRect, output?: string): Promise<void> {
				if (!appId) return;
				try {
					await opts.sendRequest({
						SetAppOrigin: {
							app_id: appId,
							output: output ?? null,
							rect: {
								x: rect.x,
								y: rect.y,
								width: Math.max(1, rect.width),
								height: Math.max(1, rect.height)
							}
						}
					});
				} catch (err) {
					opts.onLaunchOriginError?.('setAppOrigin', err, appId);
				}
			},
			async clearAppOrigin(appId: string, output?: string): Promise<void> {
				if (!appId) return;
				try {
					await opts.sendRequest({ ClearAppOrigin: { app_id: appId, output: output ?? null } });
				} catch (err) {
					opts.onLaunchOriginError?.('clearAppOrigin', err, appId);
				}
			}
		}
	};
}

export interface NiriActionDispatchers {
	focusWorkspace(idOrIdx: BaseWorkspaceId): Promise<void>;
	focusWindow(id: BaseWindowId): Promise<void>;
	closeWindow(id: BaseWindowId): Promise<void>;
	moveWindowToWorkspace(windowId: BaseWindowId, workspaceIdOrIdx: BaseWorkspaceId): Promise<void>;
	toggleWindowFloating(id?: BaseWindowId): Promise<void>;
	setWindowFloating(id: BaseWindowId, floating: boolean): Promise<void>;
	moveFloatingWindow(id: BaseWindowId, x: number, y: number): Promise<void>;
	setWindowSize(id: BaseWindowId, width?: number, height?: number): Promise<void>;
	toggleWindowFullscreen(id?: BaseWindowId): Promise<void>;
	setOutputsPower(on: boolean): Promise<void>;
}

export function createNiriActionDispatchers(
	sendAction: (action: Record<string, unknown>) => Promise<void>,
	resolveWorkspaceReference: (idOrIdx: BaseWorkspaceId) => Record<string, unknown>
): NiriActionDispatchers {
	return {
		focusWorkspace: (idOrIdx) => sendAction({ FocusWorkspace: { reference: resolveWorkspaceReference(idOrIdx) } }),
		async focusWindow(id) {
			const numId = toFiniteWindowId(id);
			if (numId !== null) await sendAction({ FocusWindow: { id: numId } });
		},
		async closeWindow(id) {
			const numId = toFiniteWindowId(id);
			if (numId !== null) await sendAction({ CloseWindow: { id: numId } });
		},
		async moveWindowToWorkspace(windowId, workspaceIdOrIdx) {
			const numId = toFiniteWindowId(windowId);
			if (numId !== null) {
				await sendAction({
					MoveWindowToWorkspace: {
						window_id: numId,
						reference: resolveWorkspaceReference(workspaceIdOrIdx),
						focus: false
					}
				});
			}
		},
		async toggleWindowFloating(id) {
			if (id !== undefined) {
				const numId = toFiniteWindowId(id);
				if (numId !== null) await sendAction({ ToggleWindowFloating: { id: numId } });
				return;
			}
			await sendAction({ ToggleWindowFloating: { id: null } });
		},
		async setWindowFloating(id, floating) {
			const numId = toFiniteWindowId(id);
			if (numId !== null) {
				await sendAction(floating ? { MoveWindowToFloating: { id: numId } } : { MoveWindowToTiling: { id: numId } });
			}
		},
		async moveFloatingWindow(id, x, y) {
			const numId = toFiniteWindowId(id);
			if (numId !== null) {
				await sendAction({
					MoveFloatingWindow: { id: numId, x: { SetFixed: Math.round(x) }, y: { SetFixed: Math.round(y) } }
				});
			}
		},
		async setWindowSize(id, width, height) {
			const numId = toFiniteWindowId(id);
			if (numId === null) return;
			if (typeof width === 'number' && Number.isFinite(width)) {
				await sendAction({ SetWindowWidth: { id: numId, change: { SetFixed: Math.round(width) } } });
			}
			if (typeof height === 'number' && Number.isFinite(height)) {
				await sendAction({ SetWindowHeight: { id: numId, change: { SetFixed: Math.round(height) } } });
			}
		},
		async toggleWindowFullscreen(id) {
			if (id !== undefined) {
				const numId = toFiniteWindowId(id);
				if (numId !== null) await sendAction({ FullscreenWindow: { id: numId } });
				return;
			}
			await sendAction({ FullscreenWindow: { id: null } });
		},
		setOutputsPower: (on) => sendAction(on ? { PowerOnMonitors: {} } : { PowerOffMonitors: {} })
	};
}

/* ---------- Reconnecting Unix Line Stream ---------- */

export interface UnixLineStream {
	connect(): void;
	close(): void;
}

export function createUnixLineStream(opts: {
	isStarted: () => boolean;
	resolveSocketPath: () => string | null;
	scope: TimeoutScopeLike;
	handshakeLine?: string;
	skipHandshakeReplySubstr?: string;
	onConnect?: () => void;
	onLine: (line: string) => void;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
}): UnixLineStream {
	let streamSock: UnixSocket | null = null;
	let streamAbort: AbortController | null = null;
	let cancelReconnectTimer: (() => void) | null = null;
	let reconnectAttempt = 0;

	const close = (): void => {
		if (cancelReconnectTimer) {
			cancelReconnectTimer();
			cancelReconnectTimer = null;
		}
		try {
			streamAbort?.abort();
		} catch {
			// ignore
		}
		streamAbort = null;
		try {
			streamSock?.close();
		} catch {
			// ignore
		}
		streamSock = null;
	};

	const scheduleReconnect = (): void => {
		if (!opts.isStarted() || cancelReconnectTimer) return;
		close();
		const delay = computeBackoffMs(reconnectAttempt++, opts.baseBackoffMs ?? 500, opts.maxBackoffMs ?? 8000);
		cancelReconnectTimer = opts.scope.timeout(delay, () => {
			cancelReconnectTimer = null;
			if (opts.isStarted()) connect();
		});
	};

	const connect = (): void => {
		if (!opts.isStarted()) return;
		const sockPath = opts.resolveSocketPath();
		if (!sockPath) return;

		close();
		const ac = new AbortController();
		streamAbort = ac;

		void (async () => {
			let sock: UnixSocket | null = null;
			try {
				sock = await connectUnix(sockPath, { signal: ac.signal });
				if (!opts.isStarted() || ac.signal.aborted || streamAbort !== ac) {
					sock.close();
					return;
				}
				streamSock = sock;

				if (opts.handshakeLine !== undefined) {
					await sock.writeLine(opts.handshakeLine);
					if (!opts.isStarted() || ac.signal.aborted || streamAbort !== ac) return;
					let gotHandshake = false;
					for await (const line of sock.lines(ac.signal)) {
						if (!opts.isStarted() || ac.signal.aborted || streamAbort !== ac) return;
						if (!gotHandshake) {
							gotHandshake = true;
							reconnectAttempt = 0;
							opts.onConnect?.();
							if (opts.skipHandshakeReplySubstr && line.includes(opts.skipHandshakeReplySubstr)) continue;
						}
						opts.onLine(line);
					}
				} else {
					reconnectAttempt = 0;
					opts.onConnect?.();
					for await (const line of sock.lines(ac.signal)) {
						if (!opts.isStarted() || ac.signal.aborted || streamAbort !== ac) return;
						opts.onLine(line);
					}
				}

				if (opts.isStarted() && !ac.signal.aborted && streamAbort === ac) scheduleReconnect();
			} catch {
				if (opts.isStarted() && !ac.signal.aborted && streamAbort === ac) scheduleReconnect();
			} finally {
				if (sock && streamSock !== sock) {
					try {
						sock.close();
					} catch {
						// ignore
					}
				}
			}
		})();
	};

	return { connect, close };
}
