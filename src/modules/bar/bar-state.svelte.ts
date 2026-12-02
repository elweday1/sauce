/**
 * Dynamic Bar Configuration, Layout Persistence, Edit Mode Undo & Narrow-Screen Overflow Engine
 * (`src/modules/bar/bar-state.svelte.ts`).
 *
 * ZERO hardcoded submodule switch lists: works with any submodule ID configured in `config.kdl`
 * or dynamically pinned from Control Center.
 */

import { getGI, getStateDir, JsonStore } from '#gtk';
import type { ModuleContext } from '#host';
import type { CompositorContract } from '#modules/niri/types';
import type { InputModeContract } from '#modules/tablet-sensors/types';
import type { SessionContract } from '#modules/logind-idle/types';

export type BarPosition = 'top' | 'bottom' | 'left' | 'right';
export type BarVisibility = 'always' | 'auto-hide' | 'dodge-windows';
export type BarSection = 'start' | 'center' | 'end';

export interface BarConfig {
	position: BarPosition;
	height: number;
	spacing: number;
	floating: boolean;
	margin: number;
	defloatOnMaximize: boolean;
	adaptiveOpacity: boolean;
	visibility: BarVisibility;
	dwellMs: number;
	leaveDelayMs: number;
	idleUnmountMs: number;
	notchWidth: number;
	narrowThresholdPx: number;
	dimInactiveOutputs: boolean;
	start: string[];
	center: string[];
	end: string[];
	centerLeft: string[];
	centerRight: string[];
	pinned: string[];
}

export interface BarLayoutState {
	start: string[];
	center: string[];
	end: string[];
	hidden: string[];
}

export interface OverflowPartition {
	visibleStart: string[];
	visibleCenter: string[];
	visibleEnd: string[];
	overflowIds: string[];
}

const DEFAULT_START = ['launcher-btn', 'workspaces', 'media'];
const DEFAULT_CENTER = ['dash'];
const DEFAULT_END = [
	'prayer',
	'weather',
	'tray',
	'keyboard',
	'sysmon',
	'notifications',
	'battery',
	'control-center',
	'privacy'
];

/** Essential pills stay visible on narrow / portrait displays; higher numbers collapse into overflow first. */
const OVERFLOW_PRIORITY: Record<string, number> = {
	'launcher-btn': 1,
	workspaces: 1,
	dash: 1,
	clock: 1,
	'control-center': 1,
	battery: 2,
	notifications: 2,
	launcher: 2,
	privacy: 2,
	recording: 2,
	audio: 3,
	wifi: 3,
	bluetooth: 4,
	'live-activity': 4,
	'bg-apps': 5,
	'keyboard-layout': 5,
	tray: 5,
	media: 6,
	weather: 6,
	prayer: 6,
	updates: 6,
	memory: 7,
	sysmon: 7,
	'window-title': 8
};

function readOption<T>(raw: Record<string, unknown>, camel: string, kebab: string): T | undefined {
	if (camel in raw && raw[camel] !== undefined) return raw[camel] as T;
	if (kebab in raw && raw[kebab] !== undefined) return raw[kebab] as T;
	return undefined;
}

export function toStringList(raw: unknown): string[] {
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		return trimmed ? [trimmed] : [];
	}
	if (Array.isArray(raw)) {
		const out: string[] = [];
		for (const item of raw) {
			if (typeof item === 'string') {
				const trimmed = item.trim();
				if (trimmed) out.push(trimmed);
			}
		}
		return out;
	}
	return [];
}

function dedupeStrings(items: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of items) {
		const clean = id.trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
	}
	return out;
}

function parsePosition(raw: unknown): BarPosition {
	if (raw === 'top' || raw === 'bottom' || raw === 'left' || raw === 'right') return raw;
	return 'top';
}

function parseVisibility(raw: unknown): BarVisibility {
	if (raw === 'always' || raw === 'auto-hide' || raw === 'dodge-windows') return raw;
	return 'always';
}

function parseNumber(raw: unknown, fallback: number, min: number, max: number): number {
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, n));
}

function parseBoolean(raw: unknown, fallback: boolean): boolean {
	if (typeof raw === 'boolean') return raw;
	if (raw === 'true' || raw === 'on') return true;
	if (raw === 'false' || raw === 'off') return false;
	return fallback;
}

/**
 * Parses `bar` module options from either KDL kebab-case or programmatic camelCase config.
 */
export function parseBarConfig(rawInput: Record<string, unknown> = {}): BarConfig {
	const raw = rawInput ?? {};
	const hasExplicitSections =
		'start' in raw ||
		'center' in raw ||
		'end' in raw ||
		'centerLeft' in raw ||
		'center-left' in raw ||
		'centerRight' in raw ||
		'center-right' in raw;

	const start = hasExplicitSections ? dedupeStrings(toStringList(raw.start)) : [...DEFAULT_START];
	const center = hasExplicitSections
		? dedupeStrings(toStringList(raw.center))
		: [...DEFAULT_CENTER];
	const end = hasExplicitSections ? dedupeStrings(toStringList(raw.end)) : [...DEFAULT_END];
	const centerLeft = dedupeStrings(
		toStringList(readOption(raw, 'centerLeft', 'center-left'))
	);
	const centerRight = dedupeStrings(
		toStringList(readOption(raw, 'centerRight', 'center-right'))
	);
	const pinned = dedupeStrings(toStringList(raw.pinned));

	return {
		position: parsePosition(raw.position),
		height: parseNumber(raw.height, 36, 24, 72),
		spacing: parseNumber(raw.spacing, 4, 0, 24),
		floating: parseBoolean(raw.floating, true),
		margin: parseNumber(raw.margin, 6, 0, 32),
		defloatOnMaximize: parseBoolean(
			readOption(raw, 'defloatOnMaximize', 'defloat-on-maximize'),
			false
		),
		adaptiveOpacity: parseBoolean(
			readOption(raw, 'adaptiveOpacity', 'adaptive-opacity'),
			false
		),
		visibility: parseVisibility(raw.visibility),
		dwellMs: parseNumber(readOption(raw, 'dwellMs', 'dwell-ms'), 150, 0, 1000),
		leaveDelayMs: parseNumber(readOption(raw, 'leaveDelayMs', 'leave-delay-ms'), 320, 0, 2000),
		idleUnmountMs: parseNumber(
			readOption(raw, 'idleUnmountMs', 'idle-unmount-ms'),
			4_000,
			0,
			600_000
		),
		notchWidth: parseNumber(readOption(raw, 'notchWidth', 'notch-width'), 0, 0, 800),
		narrowThresholdPx: parseNumber(
			readOption(raw, 'narrowThresholdPx', 'narrow-threshold-px'),
			1100,
			480,
			2560
		),
		dimInactiveOutputs: parseBoolean(
			readOption(raw, 'dimInactiveOutputs', 'dim-inactive-outputs'),
			true
		),
		start,
		center,
		end,
		centerLeft,
		centerRight,
		pinned
	};
}

/**
 * Pure `children(config)` resolver for the `bar` module:
 * returns ONLY the exact deduplicated union of submodule IDs referenced in config.
 */
export function resolveBarChildren(rawConfig: Record<string, unknown> = {}): readonly string[] {
	const cfg = parseBarConfig(rawConfig);
	return dedupeStrings([
		...cfg.start,
		...cfg.centerLeft,
		...cfg.center,
		...cfg.centerRight,
		...cfg.end,
		...cfg.pinned
	]);
}

function cloneLayout(l: BarLayoutState): BarLayoutState {
	return {
		start: [...l.start],
		center: [...l.center],
		end: [...l.end],
		hidden: [...l.hidden]
	};
}

function defaultLayoutFromConfig(cfg: BarConfig): BarLayoutState {
	const seen = new Set<string>();
	const take = (arr: readonly string[]) => {
		const out: string[] = [];
		for (const id of arr) {
			if (!seen.has(id)) {
				seen.add(id);
				out.push(id);
			}
		}
		return out;
	};
	return {
		start: take(cfg.start),
		center: take([...cfg.centerLeft, ...cfg.center, ...cfg.centerRight]),
		end: take([...cfg.end, ...cfg.pinned]),
		hidden: []
	};
}

function reconcileLayout(
	saved: Partial<BarLayoutState> | null | undefined,
	cfg: BarConfig,
	extraPinned: readonly string[]
): BarLayoutState {
	const base = defaultLayoutFromConfig(cfg);
	const allowed = new Set<string>([
		...base.start,
		...base.center,
		...base.end,
		...extraPinned
	]);

	if (!saved || typeof saved !== 'object') {
		const out = cloneLayout(base);
		for (const id of extraPinned) {
			if (!out.start.includes(id) && !out.center.includes(id) && !out.end.includes(id)) {
				out.end.push(id);
			}
		}
		return out;
	}

	const seen = new Set<string>();
	const pick = (arr: unknown): string[] => {
		if (!Array.isArray(arr)) return [];
		const out: string[] = [];
		for (const v of arr) {
			if (typeof v === 'string' && allowed.has(v) && !seen.has(v)) {
				seen.add(v);
				out.push(v);
			}
		}
		return out;
	};

	const start = pick(saved.start);
	const center = pick(saved.center);
	const end = pick(saved.end);
	const hidden = pick(saved.hidden);

	for (const id of base.start) {
		if (!seen.has(id)) {
			seen.add(id);
			start.push(id);
		}
	}
	for (const id of base.center) {
		if (!seen.has(id)) {
			seen.add(id);
			center.push(id);
		}
	}
	for (const id of [...base.end, ...extraPinned]) {
		if (!seen.has(id)) {
			seen.add(id);
			end.push(id);
		}
	}

	return { start, center, end, hidden };
}

/**
 * Automatically collapses lower-priority secondary pills into an overflow chevron menu
 * based on real measured pill widths (via `get_preferred_size()` / allocated width) so
 * pills never clip on narrow, portrait, or notched displays.
 */
export function computeOverflowPartition(
	layout: BarLayoutState,
	monitorWidth: number,
	orientation: 'portrait' | 'landscape',
	narrowThresholdPx = 1100,
	isVerticalBar = false,
	measuredWidths?: Readonly<Record<string, number>>,
	spacing = 4,
	notchWidth = 0
): OverflowPartition {
	if (isVerticalBar) {
		return {
			visibleStart: [...layout.start],
			visibleCenter: [...layout.center],
			visibleEnd: [...layout.end],
			overflowIds: []
		};
	}

	const effectiveWidth = monitorWidth > 0 ? monitorWidth : 1920;
	const hasMeasured = Boolean(measuredWidths && Object.keys(measuredWidths).length > 0);
	const isNarrow = orientation === 'portrait' || effectiveWidth < narrowThresholdPx;

	const allEntries: Array<{
		id: string;
		section: BarSection;
		order: number;
		priority: number;
		width: number;
	}> = [];
	const fallbackPillWidth = 86;
	let order = 0;
	for (const id of layout.start) {
		const w = measuredWidths?.[id];
		allEntries.push({
			id,
			section: 'start',
			order: order++,
			priority: OVERFLOW_PRIORITY[id] ?? 5,
			width: typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : fallbackPillWidth
		});
	}
	for (const id of layout.center) {
		const w = measuredWidths?.[id];
		allEntries.push({
			id,
			section: 'center',
			order: order++,
			priority: OVERFLOW_PRIORITY[id] ?? 5,
			width: typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : fallbackPillWidth
		});
	}
	for (const id of layout.end) {
		const w = measuredWidths?.[id];
		allEntries.push({
			id,
			section: 'end',
			order: order++,
			priority: OVERFLOW_PRIORITY[id] ?? 5,
			width: typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : fallbackPillWidth
		});
	}

	if (allEntries.length === 0) {
		return {
			visibleStart: [],
			visibleCenter: [],
			visibleEnd: [],
			overflowIds: []
		};
	}

	// Bar chrome: horizontal padding + inter-section gaps + optional display notch cutout
	const chromeReserve = 36 + Math.max(0, notchWidth);
	const availablePx = Math.max(160, effectiveWidth - chromeReserve);
	const totalNeededPx =
		allEntries.reduce((sum, e) => sum + e.width, 0) +
		Math.max(0, allEntries.length - 1) * spacing;

	// If real measurements are available, overflow whenever total width exceeds available width;
	// if no measurements yet, only overflow on narrow/portrait displays when estimated width exceeds budget.
	if (hasMeasured ? totalNeededPx <= availablePx : !isNarrow || totalNeededPx <= availablePx) {
		return {
			visibleStart: [...layout.start],
			visibleCenter: [...layout.center],
			visibleEnd: [...layout.end],
			overflowIds: []
		};
	}

	// Reserve space for the overflow chevron button (~52px + spacing)
	const budgetWithOverflowBtn = Math.max(120, availablePx - (52 + spacing));
	const ranked = [...allEntries].sort((a, b) => a.priority - b.priority || a.order - b.order);
	const keepSet = new Set<string>();
	let usedPx = 0;

	for (const entry of ranked) {
		const addPx = (keepSet.size > 0 ? spacing : 0) + entry.width;
		if (keepSet.size === 0 || usedPx + addPx <= budgetWithOverflowBtn) {
			keepSet.add(entry.id);
			usedPx += addPx;
		}
	}

	const overflowIds = allEntries.filter((e) => !keepSet.has(e.id)).map((e) => e.id);

	return {
		visibleStart: layout.start.filter((id) => keepSet.has(id)),
		visibleCenter: layout.center.filter((id) => keepSet.has(id)),
		visibleEnd: layout.end.filter((id) => keepSet.has(id)),
		overflowIds
	};
}

interface PersistedBarState {
	layout: BarLayoutState | null;
	pinned: string[];
}

const barLayoutStore = new JsonStore<PersistedBarState>({
	path: `${getStateDir('shell')}/bar_layout_v3.json`,
	defaults: {
		layout: null,
		pinned: []
	},
	debounceMs: 120
});

export class BarStateService {
	config = $state<BarConfig>(parseBarConfig({}));
	layout = $state<BarLayoutState>(defaultLayoutFromConfig(parseBarConfig({})));
	pinnedIds = $state<string[]>([]);
	editMode = $state(false);
	#undoStack = $state<BarLayoutState[]>([]);
	lastEditToast = $state<{ id: number; title: string } | null>(null);
	#toastSeq = 0;

	wallpaperLuminance = $state<{ luminance: number; isLight: boolean; edidKey?: string | null }>({
		luminance: 0,
		isLight: false,
		edidKey: null
	});
	#luminanceByOutput = new Map<string, boolean>();

	ctx = $state.raw<ModuleContext<Record<string, unknown>> | null>(null);
	compositor = $state.raw<CompositorContract | null>(null);
	inputMode = $state.raw<InputModeContract | null>(null);
	session = $state.raw<SessionContract | null>(null);

	canUndo = $derived(this.#undoStack.length > 0);
	isVertical = $derived(this.config.position === 'left' || this.config.position === 'right');

	configure(
		rawConfig: Record<string, unknown>,
		ctx: ModuleContext<Record<string, unknown>>,
		deps: {
			compositor?: CompositorContract | null;
			inputMode?: InputModeContract | null;
			session?: SessionContract | null;
		} = {}
	): void {
		const parsed = parseBarConfig(rawConfig);
		this.config = parsed;
		this.ctx = ctx;
		this.compositor = deps.compositor ?? null;
		this.inputMode = deps.inputMode ?? null;
		this.session = deps.session ?? null;

		const persisted = barLayoutStore.current;
		const mergedPinned = dedupeStrings([...parsed.pinned, ...(persisted?.pinned ?? [])]);
		this.pinnedIds = mergedPinned;
		this.layout = reconcileLayout(persisted?.layout, parsed, mergedPinned);
		this.#undoStack = [];
		this.#syncAdaptiveBarWindowClasses();
	}

	setWallpaperLuminance(payload: {
		luminance?: number;
		isLight?: boolean;
		edidKey?: string | null;
	}): void {
		const isLight = Boolean(payload.isLight);
		const luminance = typeof payload.luminance === 'number' && Number.isFinite(payload.luminance)
			? payload.luminance
			: isLight
				? 1
				: 0;
		const edidKey = typeof payload.edidKey === 'string' && payload.edidKey.trim()
			? payload.edidKey.trim()
			: null;
		this.wallpaperLuminance = { luminance, isLight, edidKey };
		if (edidKey) {
			this.#luminanceByOutput.set(edidKey, isLight);
		}
		this.#syncAdaptiveBarWindowClasses();
	}

	#syncAdaptiveBarWindowClasses(): void {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.Window?.list_toplevels) return;
		const LayerShell = getGI('Gtk4LayerShell', '1.0');
		try {
			const toplevels = Gtk.Window.list_toplevels();
			const n = Number(toplevels?.get_n_items?.() ?? 0);
			for (let i = 0; i < n; i++) {
				const win = toplevels.get_item(i);
				if (!win || typeof win.has_css_class !== 'function') continue;
				if (!win.has_css_class('shell-bar-window')) continue;

				if (!this.config.adaptiveOpacity) {
					if (win.has_css_class('light-wallpaper')) {
						win.remove_css_class('light-wallpaper');
					}
					continue;
				}

				let light = this.wallpaperLuminance.isLight;
				if (this.#luminanceByOutput.size > 0 && LayerShell?.get_monitor) {
					try {
						const mon = LayerShell.get_monitor(win);
						const mfr = String(mon?.get_manufacturer?.() ?? '');
						const mdl = String(mon?.get_model?.() ?? '');
						const conn = String(mon?.get_connector?.() ?? '');
						const edidKey = `${mfr}:${mdl}:${conn}`;
						if (this.#luminanceByOutput.has(edidKey)) {
							light = Boolean(this.#luminanceByOutput.get(edidKey));
						} else if (conn && this.#luminanceByOutput.has(conn)) {
							light = Boolean(this.#luminanceByOutput.get(conn));
						} else if (conn) {
							for (const [k, v] of this.#luminanceByOutput.entries()) {
								if (k.endsWith(`:${conn}`)) {
									light = Boolean(v);
									break;
								}
							}
						}
					} catch {
						// fall back to global top-strip luminance
					}
				}

				if (light) {
					if (!win.has_css_class('light-wallpaper')) {
						win.add_css_class('light-wallpaper');
					}
				} else if (win.has_css_class('light-wallpaper')) {
					win.remove_css_class('light-wallpaper');
				}
			}
		} catch {
			// Ignore in headless/non-GTK test environments
		}
	}

	teardown(): void {
		this.editMode = false;
		this.wallpaperLuminance = { luminance: 0, isLight: false, edidKey: null };
		this.#luminanceByOutput.clear();
		const prevAdaptive = this.config.adaptiveOpacity;
		if (prevAdaptive) {
			this.config = { ...this.config, adaptiveOpacity: false };
		}
		this.#syncAdaptiveBarWindowClasses();
		this.ctx = null;
		this.compositor = null;
		this.inputMode = null;
		this.session = null;
	}

	#commit(next: BarLayoutState, pushUndo = true, toastTitle?: string): void {
		if (pushUndo) {
			this.#undoStack = [...this.#undoStack.slice(-29), cloneLayout(this.layout)];
		}
		this.layout = cloneLayout(next);
		barLayoutStore.set({
			layout: cloneLayout(this.layout),
			pinned: [...this.pinnedIds]
		});
		if (toastTitle) {
			this.lastEditToast = { id: ++this.#toastSeq, title: toastTitle };
		}
	}

	dismissToast(): void {
		this.lastEditToast = null;
	}

	findSection(id: string): BarSection | null {
		if (this.layout.start.includes(id)) return 'start';
		if (this.layout.center.includes(id)) return 'center';
		if (this.layout.end.includes(id)) return 'end';
		return null;
	}

	toggleEditMode(force?: boolean): boolean {
		this.editMode = force === undefined ? !this.editMode : Boolean(force);
		if (!this.editMode) this.lastEditToast = null;
		return this.editMode;
	}

	moveStep(id: string, delta: -1 | 1): boolean {
		const sec = this.findSection(id);
		if (!sec) return false;
		const list = [...this.layout[sec]];
		const idx = list.indexOf(id);
		const target = idx + delta;
		if (idx < 0 || target < 0 || target >= list.length) return false;
		const [item] = list.splice(idx, 1);
		list.splice(target, 0, item);
		this.#commit({ ...cloneLayout(this.layout), [sec]: list });
		return true;
	}

	reorderInSection(section: BarSection, id: string, targetIndex: number): boolean {
		const list = [...this.layout[section]];
		const idx = list.indexOf(id);
		if (idx < 0) return false;
		const clamped = Math.max(0, Math.min(list.length - 1, targetIndex));
		if (clamped === idx) return false;
		const [item] = list.splice(idx, 1);
		list.splice(clamped, 0, item);
		this.#commit({ ...cloneLayout(this.layout), [section]: list });
		return true;
	}

	moveToSection(id: string, targetSection: BarSection, targetIndex?: number): boolean {
		const next = cloneLayout(this.layout);
		for (const k of ['start', 'center', 'end', 'hidden'] as const) {
			next[k] = next[k].filter((x) => x !== id);
		}
		const dst = next[targetSection];
		const idx =
			targetIndex === undefined ? dst.length : Math.max(0, Math.min(dst.length, targetIndex));
		dst.splice(idx, 0, id);
		this.#commit(next);
		return true;
	}

	hideWidget(id: string): void {
		const next = cloneLayout(this.layout);
		for (const k of ['start', 'center', 'end', 'hidden'] as const) {
			next[k] = next[k].filter((x) => x !== id);
		}
		next.hidden.push(id);
		this.#commit(next, true, `Hidden ${id} from bar`);
	}

	showWidget(id: string, section: BarSection = 'end'): void {
		this.moveToSection(id, section);
	}

	isPinned(id: string): boolean {
		return (
			this.pinnedIds.includes(id) ||
			this.layout.start.includes(id) ||
			this.layout.center.includes(id) ||
			this.layout.end.includes(id)
		);
	}

	pinSubmodule(id: string, section: BarSection = 'end'): boolean {
		const clean = id.trim();
		if (!clean) return false;
		if (!this.pinnedIds.includes(clean)) {
			this.pinnedIds = [...this.pinnedIds, clean];
		}
		if (!this.findSection(clean)) {
			const next = cloneLayout(this.layout);
			next.hidden = next.hidden.filter((x) => x !== clean);
			next[section].push(clean);
			this.#commit(next, true, `Pinned ${clean} to bar`);
			return true;
		}
		barLayoutStore.set({ layout: cloneLayout(this.layout), pinned: [...this.pinnedIds] });
		return false;
	}

	unpinSubmodule(id: string): boolean {
		const clean = id.trim();
		if (!clean) return false;
		const had = this.pinnedIds.includes(clean) || this.findSection(clean) !== null;
		this.pinnedIds = this.pinnedIds.filter((x) => x !== clean);
		const next = cloneLayout(this.layout);
		for (const k of ['start', 'center', 'end', 'hidden'] as const) {
			next[k] = next[k].filter((x) => x !== clean);
		}
		this.#commit(next, true, `Unpinned ${clean} from bar`);
		return had;
	}

	undo(): boolean {
		if (this.#undoStack.length === 0) return false;
		const prev = this.#undoStack[this.#undoStack.length - 1];
		this.#undoStack = this.#undoStack.slice(0, -1);
		this.#commit(prev, false);
		this.lastEditToast = null;
		return true;
	}

	reset(): void {
		this.pinnedIds = [...this.config.pinned];
		this.#commit(defaultLayoutFromConfig(this.config), true, 'Reset bar layout to defaults');
	}
}

export const barState = new BarStateService();
