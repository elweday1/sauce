/**
 * 2D Customizable Dashboard Grid Store (`src/modules/dash/dash-grid.svelte.ts`).
 *
 * - 8-column × multi-row 2D grid backed by `placeGridItems` from `#ui/gestures`.
 * - Persists widget order, column spans, and row spans to `$XDG_STATE_HOME/shell/dash_layout.json`
 *   via `createShellStore('dash_layout.json', ...)` with full Undo stack and Reset support.
 * - ZERO import-time side effects: storage is initialized lazily on first use / `configure()`.
 * - ZERO coupling to specific applets (Prayer, Weather, etc.); all calendar/source data flows
 *   strictly through the `'calendar'` provider.
 */

import type { JsonStore } from '#sys/storage';
import { placeGridItems, type PlacedGridItem } from '#ui/gestures';
import type { ModuleContext } from '#host';
import { createShellStore } from '#host/state-store';

export const DASH_GRID_COLS = 8;
export const DASH_ROW_HEIGHT = 88;
export const DASH_COL_GAP = 8;
export const DASH_ROW_GAP = 8;
export const DASH_ADD_SUBPAGE_ID = '__add__';

export type DashWidgetId =
	| 'clock'
	| 'today-summary'
	| 'featured'
	| 'calendar'
	| 'timer'
	| 'stopwatch'
	| 'media'
	| 'battery'
	| (string & {});

export interface DashWidgetDef {
	readonly id: DashWidgetId;
	readonly label: string;
	readonly description: string;
	readonly icon: string;
	readonly defaultSpan: number;
	readonly defaultRowSpan: number;
	readonly allowedSpans: readonly number[];
	readonly allowedRowSpans: readonly number[];
}

export interface DashWidgetItem {
	id: DashWidgetId;
	span: number;
	rowSpan: number;
}

export const DASH_WIDGET_CATALOG: readonly DashWidgetDef[] = Object.freeze([
	{
		id: 'clock',
		label: 'Clock & Date',
		description: 'Hero live clock, full date, calendar sub-date, and world clocks at tall height',
		icon: 'schedule',
		defaultSpan: 5,
		defaultRowSpan: 1,
		allowedSpans: [4, 5, 6, 8],
		allowedRowSpans: [1, 2]
	},
	{
		id: 'today-summary',
		label: 'Today Glance',
		description: 'Primary calendar corner badge (e.g. weather forecast) and live battery status',
		icon: 'wb_sunny',
		defaultSpan: 3,
		defaultRowSpan: 1,
		allowedSpans: [3, 4],
		allowedRowSpans: [1, 2]
	},
	{
		id: 'featured',
		label: 'Featured Card',
		description: 'Live countdown and schedule card from active calendar sources',
		icon: 'auto_awesome',
		defaultSpan: 8,
		defaultRowSpan: 1,
		allowedSpans: [3, 4, 5, 6, 7, 8],
		allowedRowSpans: [1, 2, 3]
	},
	{
		id: 'calendar',
		label: 'Calendar',
		description: 'Month, Week & Day calendar with pluggable sources and local .ics event editor',
		icon: 'calendar_month',
		defaultSpan: 8,
		defaultRowSpan: 5,
		allowedSpans: [5, 6, 7, 8],
		allowedRowSpans: [3, 4, 5, 6]
	},
	{
		id: 'timer',
		label: 'Timer & Pomodoro',
		description: 'Countdown timer with quick presets and 25m/5m Pomodoro focus cycles',
		icon: 'timer',
		defaultSpan: 4,
		defaultRowSpan: 2,
		allowedSpans: [3, 4, 5, 6, 7, 8],
		allowedRowSpans: [2, 3]
	},
	{
		id: 'stopwatch',
		label: 'Stopwatch',
		description: 'Precision stopwatch with lap splits and instant controls',
		icon: 'av_timer',
		defaultSpan: 4,
		defaultRowSpan: 2,
		allowedSpans: [3, 4, 5, 6, 7, 8],
		allowedRowSpans: [2, 3]
	},
	{
		id: 'media',
		label: 'Media Player',
		description: 'Compact active playback controls with cover art and track details',
		icon: 'music_note',
		defaultSpan: 8,
		defaultRowSpan: 1,
		allowedSpans: [3, 4, 5, 6, 7, 8],
		allowedRowSpans: [1, 2]
	},
	{
		id: 'battery',
		label: 'Battery & Power',
		description: 'Charge percentage, power draw in Watts, and estimated time remaining',
		icon: 'battery_full',
		defaultSpan: 4,
		defaultRowSpan: 1,
		allowedSpans: [2, 3, 4, 5, 6, 7, 8],
		allowedRowSpans: [1]
	}
]);

const WIDGET_MAP = new Map<string, DashWidgetDef>(
	DASH_WIDGET_CATALOG.map((def) => [def.id, def])
);

export const DEFAULT_DASH_LAYOUT: readonly DashWidgetItem[] = Object.freeze([
	{ id: 'clock', span: 5, rowSpan: 1 },
	{ id: 'today-summary', span: 3, rowSpan: 1 },
	{ id: 'featured', span: 8, rowSpan: 1 },
	{ id: 'calendar', span: 8, rowSpan: 5 }
]);

export function isDashWidgetId(id: string): id is DashWidgetId {
	return WIDGET_MAP.has(id);
}

export function getDashWidgetDef(id: string): DashWidgetDef | undefined {
	return WIDGET_MAP.get(id);
}

/**
 * Responsive dashboard width clamped cleanly to `[360, 520]` against monitor width:
 * `Math.min(520, Math.max(360, monitorWidth - 24))`
 */
export function computeDashGridWidth(monitorWidth: number): number {
	const vw = Number.isFinite(monitorWidth) && monitorWidth > 0 ? monitorWidth : 1280;
	return Math.min(520, Math.max(360, Math.floor(vw - 24)));
}

export function snapAllowedNumber(raw: number, allowed: readonly number[], fallback: number): number {
	if (!Number.isFinite(raw) || allowed.length === 0) return fallback;
	let best = allowed[0];
	let bestDiff = Math.abs(raw - best);
	for (let i = 1; i < allowed.length; i++) {
		const candidate = allowed[i];
		const diff = Math.abs(raw - candidate);
		if (diff < bestDiff) {
			best = candidate;
			bestDiff = diff;
		}
	}
	return best;
}

export function computeRowSpanHeight(rowSpan: number): number {
	const clamped = Math.max(1, Math.round(rowSpan));
	return clamped * DASH_ROW_HEIGHT + (clamped - 1) * DASH_ROW_GAP;
}

interface PersistedDashLayout {
	items: DashWidgetItem[];
}

function cloneDefaultItems(): DashWidgetItem[] {
	return DEFAULT_DASH_LAYOUT.map((item) => ({ ...item }));
}

function sanitizePersistedItems(raw: unknown): DashWidgetItem[] {
	if (!Array.isArray(raw)) return cloneDefaultItems();
	const out: DashWidgetItem[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const obj = entry as { id?: unknown; span?: unknown; rowSpan?: unknown };
		if (typeof obj.id !== 'string' || !isDashWidgetId(obj.id) || seen.has(obj.id)) continue;
		const def = WIDGET_MAP.get(obj.id)!;
		seen.add(obj.id);
		const span = snapAllowedNumber(Number(obj.span), def.allowedSpans, def.defaultSpan);
		const rowSpan = snapAllowedNumber(Number(obj.rowSpan), def.allowedRowSpans, def.defaultRowSpan);
		out.push({ id: def.id, span, rowSpan });
	}
	return out.length > 0 ? out : cloneDefaultItems();
}

export class DashGridStore {
	items = $state<DashWidgetItem[]>(cloneDefaultItems());
	editMode = $state(false);
	selectedId = $state<DashWidgetId | null>(null);
	subpageStack = $state<string[]>([]);
	lastToast = $state<{ id: number; title: string; canUndo: boolean } | null>(null);

	#undoStack = $state<DashWidgetItem[][]>([]);
	#toastSeq = 0;
	#store: JsonStore<PersistedDashLayout> | null = null;
	#initialized = false;
	ctx = $state.raw<ModuleContext | null>(null);

	bindContext(ctx: ModuleContext | null): void {
		this.ctx = ctx;
	}

	/** Packed 2D 8-column grid coordinates for all active dashboard widgets. */
	placed = $derived<PlacedGridItem<DashWidgetId>[]>(placeGridItems(this.items, DASH_GRID_COLS));

	/** Catalog widgets + dynamically discovered active module `card`/`tile` surfaces not yet placed. */
	availableToAdd = $derived.by<DashWidgetDef[]>(() => {
		const present = new Set<string>(this.items.map((w) => w.id));
		const out: DashWidgetDef[] = DASH_WIDGET_CATALOG.filter((def) => !present.has(def.id));
		const known = new Set<string>(DASH_WIDGET_CATALOG.map((d) => d.id));
		const c = this.ctx;
		if (c) {
			for (const mod of c.getActiveModules()) {
				if (present.has(mod.id) || known.has(mod.id)) continue;
				if (!(mod.surfaces?.card || mod.surfaces?.tile)) continue;
				known.add(mod.id);
				const defaultSpan = snapAllowedNumber(Number(mod.def.meta?.defaultSpan), [2, 4, 8], 4);
				out.push({
					id: mod.id,
					label: mod.def.meta?.label || mod.id,
					description: mod.def.meta?.description || `Portable ${mod.id} card`,
					icon: mod.def.meta?.icon || 'widgets',
					defaultSpan,
					defaultRowSpan: 1,
					allowedSpans: [2, 4, 8],
					allowedRowSpans: [1, 2]
				});
			}
		}
		return out;
	});

	getWidgetDef(id: string): DashWidgetDef | undefined {
		const staticDef = WIDGET_MAP.get(id);
		if (staticDef) return staticDef;
		const mod = this.ctx?.getActiveModules().find((m) => m.id === id);
		if (!mod) return undefined;
		return {
			id: mod.id,
			label: mod.def.meta?.label || mod.id,
			description: mod.def.meta?.description || `Portable ${mod.id} card`,
			icon: mod.def.meta?.icon || 'widgets',
			defaultSpan: snapAllowedNumber(Number(mod.def.meta?.defaultSpan), [2, 4, 8], 4),
			defaultRowSpan: 1,
			allowedSpans: [2, 4, 8],
			allowedRowSpans: [1, 2]
		};
	}

	activeSubpage = $derived<string | null>(
		this.subpageStack.length > 0 ? this.subpageStack[this.subpageStack.length - 1] : null
	);

	canUndo = $derived(this.#undoStack.length > 0);

	#ensureStore(): JsonStore<PersistedDashLayout> {
		if (!this.#store) {
			this.#store = createShellStore<PersistedDashLayout>(
				'dash_layout.json',
				{ items: cloneDefaultItems() },
				{ version: 1, debounceMs: 120 }
			);
		}
		return this.#store;
	}

	/** Lazily loads persisted layout from disk once when the Dash module starts or mounts. */
	ensureInitialized(): void {
		if (this.#initialized) return;
		this.#initialized = true;
		const store = this.#ensureStore();
		this.items = sanitizePersistedItems(store.current?.items);
		this.#undoStack = [];
	}

	teardown(): void {
		this.editMode = false;
		this.selectedId = null;
		this.subpageStack = [];
		this.lastToast = null;
		this.ctx = null;
		this.#store?.destroy();
		this.#store = null;
		this.#initialized = false;
	}

	getAllowedSpans(id: string): readonly number[] {
		return this.getWidgetDef(id)?.allowedSpans ?? [2, 3, 4, 5, 6, 7, 8];
	}

	getAllowedRowSpans(id: string): readonly number[] {
		return this.getWidgetDef(id)?.allowedRowSpans ?? [1, 2];
	}

	#persist(): void {
		const store = this.#ensureStore();
		store.set({
			items: this.items.map((item) => ({ ...item }))
		});
	}

	#pushUndo(): void {
		this.#undoStack = [
			...this.#undoStack.slice(-29),
			this.items.map((item) => ({ ...item }))
		];
	}

	#showToast(title: string, canUndo = true): void {
		this.lastToast = { id: ++this.#toastSeq, title, canUndo };
	}

	dismissToast(): void {
		this.lastToast = null;
	}

	openSubpage(id: string): void {
		const clean = id.trim();
		if (!clean) return;
		this.editMode = false;
		this.selectedId = null;
		if (this.activeSubpage === clean) return;
		this.subpageStack = [...this.subpageStack, clean];
	}

	popSubpage(): boolean {
		if (this.subpageStack.length === 0) return false;
		this.subpageStack = this.subpageStack.slice(0, -1);
		return true;
	}

	resetSubpages(): void {
		if (this.subpageStack.length > 0) {
			this.subpageStack = [];
		}
	}

	toggleEditMode(force?: boolean): boolean {
		const next = force === undefined ? !this.editMode : Boolean(force);
		this.editMode = next;
		if (next) {
			this.resetSubpages();
		} else {
			this.selectedId = null;
			this.lastToast = null;
		}
		return next;
	}

	moveToIndex(id: DashWidgetId, targetIndex: number): boolean {
		const fromIdx = this.items.findIndex((i) => i.id === id);
		if (fromIdx < 0) return false;
		const clamped = Math.max(0, Math.min(this.items.length - 1, targetIndex));
		if (fromIdx === clamped) return false;

		this.#pushUndo();
		const next = [...this.items];
		const [moved] = next.splice(fromIdx, 1);
		next.splice(clamped, 0, moved);
		this.items = next;
		this.#persist();
		return true;
	}

	setSize(id: DashWidgetId, span: number, rowSpan?: number): boolean {
		const cur = this.items.find((i) => i.id === id);
		const def = this.getWidgetDef(id);
		if (!cur || !def) return false;

		const nextSpan = snapAllowedNumber(span, def.allowedSpans, cur.span);
		const nextRowSpan =
			rowSpan !== undefined
				? snapAllowedNumber(rowSpan, def.allowedRowSpans, cur.rowSpan)
				: cur.rowSpan;

		if (cur.span === nextSpan && cur.rowSpan === nextRowSpan) return false;

		this.#pushUndo();
		this.items = this.items.map((item) =>
			item.id === id ? { ...item, span: nextSpan, rowSpan: nextRowSpan } : item
		);
		this.#persist();
		return true;
	}

	addWidget(id: DashWidgetId): boolean {
		const def = this.getWidgetDef(id);
		if (!def || this.items.some((i) => i.id === id)) return false;

		this.#pushUndo();
		this.items = [
			...this.items,
			{ id: def.id, span: def.defaultSpan, rowSpan: def.defaultRowSpan }
		];
		this.#persist();
		this.#showToast(`Added ${def.label}`, true);
		return true;
	}

	removeWidget(id: DashWidgetId): boolean {
		if (this.items.length <= 1) return false;
		const def = this.getWidgetDef(id);
		if (!this.items.some((i) => i.id === id)) return false;

		this.#pushUndo();
		this.items = this.items.filter((i) => i.id !== id);
		if (this.selectedId === id) this.selectedId = null;
		this.#persist();
		this.#showToast(`Removed ${def?.label ?? id}`, true);
		return true;
	}

	undo(): boolean {
		if (this.#undoStack.length === 0) return false;
		const prev = this.#undoStack[this.#undoStack.length - 1];
		this.#undoStack = this.#undoStack.slice(0, -1);
		this.items = prev.map((item) => ({ ...item }));
		this.#persist();
		this.lastToast = null;
		return true;
	}

	reset(): void {
		this.#pushUndo();
		this.items = cloneDefaultItems();
		this.selectedId = null;
		this.#persist();
		this.#showToast('Dashboard layout reset', true);
	}
}

export const dashGrid = new DashGridStore();
