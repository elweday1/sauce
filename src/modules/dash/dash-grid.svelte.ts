/**
 * Customizable Dashboard Grid Store (`src/modules/dash/dash-grid.svelte.ts`).
 * Persists layout via `createShellStore('dash_layout.json', ...)` with zero import-time side effects.
 */

import type { JsonStore } from '#sys/storage';
import { placeGridItems, type PlacedGridItem } from '#ui/gestures';
// Leaf import (not the `#ui` barrel): this store is bundled for plain Node in tests and must stay GTK-free.
import { hasSurface } from '#ui/lib/surface-families.ts';
import type { ModuleContext } from '#host';
import { createShellStore } from '#host/state-store';

export const DASH_GRID_COLS = 8;
export const DASH_ROW_HEIGHT = 68;
export const DASH_COL_GAP = 8;
export const DASH_ROW_GAP = 8;
export const DASH_ADD_SUBPAGE_ID = '__add__';

export type DashWidgetId =
	| 'clock' | 'today-summary' | 'featured' | 'calendar' | 'timer' | 'stopwatch' | 'media' | 'battery' | 'world-clocks'
	| (string & {});

export interface DashWidgetDef {
	readonly id: DashWidgetId; readonly label: string; readonly description: string; readonly icon: string;
	readonly defaultSpan: number; readonly defaultRowSpan: number;
	readonly allowedSpans: readonly number[]; readonly allowedRowSpans: readonly number[];
}

export interface DashWidgetItem { id: DashWidgetId; span: number; rowSpan: number; }

const def = (
	id: DashWidgetId, label: string, description: string, icon: string,
	defaultSpan: number, defaultRowSpan: number, allowedSpans: readonly number[], allowedRowSpans: readonly number[]
): DashWidgetDef => ({ id, label, description, icon, defaultSpan, defaultRowSpan, allowedSpans, allowedRowSpans });

const range = (min: number, max: number): readonly number[] =>
	Array.from({ length: max - min + 1 }, (_, i) => min + i);

const ALL_SPANS_2_8 = range(2, 8);
const ALL_ROWS_1_3 = range(1, 3);
const ALL_ROWS_1_4 = range(1, 4);

export const DASH_WIDGET_CATALOG: readonly DashWidgetDef[] = Object.freeze([
	def('clock', 'Clock & Next Meeting', 'Hero live clock, full date, screen time, and upcoming meeting countdown', 'schedule', 5, 2, ALL_SPANS_2_8, ALL_ROWS_1_3),
	def('today-summary', 'System & Alerts Glance', 'Battery status, unread notifications, DND toggle, and power state', 'dashboard', 3, 2, ALL_SPANS_2_8, ALL_ROWS_1_3),
	def('featured', 'Featured Card', 'Live countdown and schedule card from active calendar sources', 'auto_awesome', 8, 2, ALL_SPANS_2_8, ALL_ROWS_1_4),
	def('calendar', 'Calendar', 'Month calendar grid with pluggable sources and day agenda', 'calendar_month', 5, 5, range(4, 8), range(3, 6)),
	def('timer', 'Timer & Pomodoro', 'Square countdown gauge with quick presets and 25m Pomodoro cycles', 'timer', 3, 3, ALL_SPANS_2_8, ALL_ROWS_1_4),
	def('media', 'Media Player', 'Compact active playback controls with cover art and track details', 'music_note', 3, 2, ALL_SPANS_2_8, ALL_ROWS_1_3),
	def('world-clocks', 'World Clocks', 'Pinned global cities with live local time and sky conditions', 'public', 8, 2, ALL_SPANS_2_8, ALL_ROWS_1_4),
	def('stopwatch', 'Stopwatch', 'Precision stopwatch with lap splits and instant controls', 'av_timer', 3, 3, ALL_SPANS_2_8, ALL_ROWS_1_4),
	def('battery', 'Battery & Power', 'Charge percentage, power draw in Watts, and estimated time remaining', 'battery_full', 3, 1, ALL_SPANS_2_8, ALL_ROWS_1_3)
]);

const WIDGET_MAP = new Map<string, DashWidgetDef>(DASH_WIDGET_CATALOG.map((d) => [d.id, d]));

export const DEFAULT_DASH_LAYOUT: readonly DashWidgetItem[] = Object.freeze([
	{ id: 'clock', span: 5, rowSpan: 2 },
	{ id: 'today-summary', span: 3, rowSpan: 2 },
	{ id: 'calendar', span: 5, rowSpan: 5 },
	{ id: 'timer', span: 3, rowSpan: 3 },
	{ id: 'media', span: 3, rowSpan: 2 },
	{ id: 'world-clocks', span: 8, rowSpan: 2 }
]);

export function isDashWidgetId(id: string): id is DashWidgetId { return WIDGET_MAP.has(id); }
export function getDashWidgetDef(id: string): DashWidgetDef | undefined { return WIDGET_MAP.get(id); }

export function computeDashGridWidth(monitorWidth: number): number {
	const vw = Number.isFinite(monitorWidth) && monitorWidth > 0 ? monitorWidth : 1280;
	return Math.min(600, Math.max(360, Math.floor(vw - 28)));
}

export function snapAllowedNumber(raw: number, allowed: readonly number[], fallback: number): number {
	if (!Number.isFinite(raw) || allowed.length === 0) return fallback;
	let best = allowed[0], bestDiff = Math.abs(raw - best);
	for (let i = 1; i < allowed.length; i++) {
		const diff = Math.abs(raw - allowed[i]);
		if (diff < bestDiff) { best = allowed[i]; bestDiff = diff; }
	}
	return best;
}

export function computeRowSpanHeight(rowSpan: number): number {
	const clamped = Math.max(1, Math.round(rowSpan));
	return clamped * DASH_ROW_HEIGHT + (clamped - 1) * DASH_ROW_GAP;
}

interface PersistedDashLayout { items: DashWidgetItem[]; }
const cloneDefaultItems = (): DashWidgetItem[] => DEFAULT_DASH_LAYOUT.map((item) => ({ ...item }));

function sanitizePersistedItems(raw: unknown): DashWidgetItem[] {
	if (!Array.isArray(raw)) return cloneDefaultItems();
	const out: DashWidgetItem[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const obj = entry as { id?: unknown; span?: unknown; rowSpan?: unknown };
		if (typeof obj.id !== 'string' || !isDashWidgetId(obj.id) || seen.has(obj.id)) continue;
		const d = WIDGET_MAP.get(obj.id)!;
		seen.add(obj.id);
		out.push({ id: d.id, span: snapAllowedNumber(Number(obj.span), d.allowedSpans, d.defaultSpan), rowSpan: snapAllowedNumber(Number(obj.rowSpan), d.allowedRowSpans, d.defaultRowSpan) });
	}
	return out.length > 0 ? out : cloneDefaultItems();
}

export class DashGridStore {
	items = $state<DashWidgetItem[]>(cloneDefaultItems());
	editMode = $state(false);
	selectedId = $state<DashWidgetId | null>(null);
	subpageStack = $state<string[]>([]);
	#undoStack = $state<DashWidgetItem[][]>([]);
	#store: JsonStore<PersistedDashLayout> | null = null;
	#initialized = false;
	ctx = $state.raw<ModuleContext | null>(null);

	bindContext(ctx: ModuleContext | null): void { this.ctx = ctx; }

	placed = $derived<PlacedGridItem<DashWidgetId>[]>(placeGridItems(this.items, DASH_GRID_COLS));
	hasUndo = $derived(this.#undoStack.length > 0);
	canUndo = $derived(this.#undoStack.length > 0);
	activeSubpage = $derived<string | null>(this.subpageStack.length > 0 ? this.subpageStack[this.subpageStack.length - 1] : null);

	catalog = $derived.by<readonly DashWidgetDef[]>(() => {
		const out: DashWidgetDef[] = [...DASH_WIDGET_CATALOG];
		const known = new Set<string>(DASH_WIDGET_CATALOG.map((d) => d.id));
		if (this.ctx) {
			for (const mod of this.ctx.getActiveModules()) {
				if (known.has(mod.id) || !hasSurface(mod, 'card')) continue;
				known.add(mod.id);
				out.push(def(mod.id, mod.def.meta?.label || mod.id, mod.def.meta?.description || `Portable ${mod.id} card`, mod.def.meta?.icon || 'widgets', snapAllowedNumber(Number(mod.def.meta?.defaultSpan), ALL_SPANS_2_8, 4), 2, ALL_SPANS_2_8, ALL_ROWS_1_4));
			}
		}
		return out;
	});

	availableToAdd = $derived.by<DashWidgetDef[]>(() => {
		const present = new Set<string>(this.items.map((w) => w.id));
		return this.catalog.filter((d) => !present.has(d.id));
	});

	getWidgetDef(id: string): DashWidgetDef | undefined { return this.catalog.find((d) => d.id === id); }
	getAllowedSpans(id: string): readonly number[] { return this.getWidgetDef(id)?.allowedSpans ?? [3, 4, 5, 6, 8]; }
	getAllowedRowSpans(id: string): readonly number[] { return this.getWidgetDef(id)?.allowedRowSpans ?? [1, 2]; }
	getDefaultSpan(id: string): number { return this.getWidgetDef(id)?.defaultSpan ?? 4; }
	getDefaultRowSpan(id: string): number { return this.getWidgetDef(id)?.defaultRowSpan ?? 2; }

	#ensureStore(): JsonStore<PersistedDashLayout> {
		if (!this.#store) {
			this.#store = createShellStore<PersistedDashLayout>(
				'dash_layout.json',
				{ items: cloneDefaultItems() },
				{
					version: 3,
					migrate: () => ({ items: cloneDefaultItems() }),
					debounceMs: 120
				}
			);
		}
		return this.#store;
	}

	ensureInitialized(): void {
		if (this.#initialized) return;
		this.#initialized = true;
		this.items = sanitizePersistedItems(this.#ensureStore().current?.items);
		this.#undoStack = [];
	}

	teardown(): void {
		this.editMode = false; this.selectedId = null; this.subpageStack = []; this.ctx = null;
		this.#store?.destroy(); this.#store = null; this.#initialized = false;
	}

	#persist(): void { this.#ensureStore().set({ items: this.items.map((item) => ({ ...item })) }); }
	#pushUndo(): void { this.#undoStack = [...this.#undoStack.slice(-29), this.items.map((item) => ({ ...item }))]; }

	openSubpage(id: string): void {
		const clean = id.trim();
		if (!clean || this.activeSubpage === clean) return;
		this.editMode = false; this.selectedId = null;
		this.subpageStack = [...this.subpageStack, clean];
	}
	popSubpage(): boolean {
		if (this.subpageStack.length === 0) return false;
		this.subpageStack = this.subpageStack.slice(0, -1);
		return true;
	}
	resetSubpages(): void { if (this.subpageStack.length > 0) this.subpageStack = []; }

	toggleEditMode(force?: boolean): boolean {
		const next = force === undefined ? !this.editMode : Boolean(force);
		this.editMode = next;
		if (next) this.resetSubpages(); else this.selectedId = null;
		return next;
	}

	moveToIndex(id: DashWidgetId, targetIndex: number): boolean {
		const fromIdx = this.items.findIndex((i) => i.id === id);
		const clamped = fromIdx < 0 ? -1 : Math.max(0, Math.min(this.items.length - 1, targetIndex));
		if (fromIdx < 0 || fromIdx === clamped) return false;
		this.#pushUndo();
		const next = [...this.items];
		const [moved] = next.splice(fromIdx, 1);
		next.splice(clamped, 0, moved);
		this.items = next; this.#persist();
		return true;
	}

	moveWidget(id: DashWidgetId, delta: number): boolean {
		const fromIdx = this.items.findIndex((i) => i.id === id);
		return fromIdx < 0 ? false : this.moveToIndex(id, fromIdx + Math.trunc(delta));
	}

	addWidget(id: DashWidgetId): boolean {
		const d = this.getWidgetDef(id);
		if (!d || this.items.some((i) => i.id === id)) return false;
		this.#pushUndo();
		this.items = [...this.items, { id: d.id, span: d.defaultSpan, rowSpan: d.defaultRowSpan }];
		this.#persist();
		return true;
	}

	removeWidget(id: DashWidgetId): boolean {
		if (this.items.length <= 1 || !this.items.some((i) => i.id === id)) return false;
		this.#pushUndo();
		this.items = this.items.filter((i) => i.id !== id);
		if (this.selectedId === id) this.selectedId = null;
		this.#persist();
		return true;
	}

	toggleWidget(id: DashWidgetId): boolean {
		return this.items.some((i) => i.id === id) ? this.removeWidget(id) : this.addWidget(id);
	}

	setSpan(id: DashWidgetId, span: number): boolean {
		const idx = this.items.findIndex((i) => i.id === id);
		if (idx < 0) return false;
		const defEntry = this.getWidgetDef(id);
		const snapped = snapAllowedNumber(span, defEntry?.allowedSpans ?? [3, 4, 5, 6, 8], this.items[idx].span);
		if (snapped === this.items[idx].span) return false;
		this.#pushUndo();
		this.items = this.items.map((item) => (item.id === id ? { ...item, span: snapped } : item));
		this.#persist();
		return true;
	}

	setSpan2D(id: DashWidgetId, span: number, rowSpan: number): boolean {
		const idx = this.items.findIndex((i) => i.id === id);
		if (idx < 0) return false;
		const defEntry = this.getWidgetDef(id);
		const snappedSpan = snapAllowedNumber(span, defEntry?.allowedSpans ?? [3, 4, 5, 6, 8], this.items[idx].span);
		const snappedRow = snapAllowedNumber(rowSpan, defEntry?.allowedRowSpans ?? [1, 2], this.items[idx].rowSpan);
		if (snappedSpan === this.items[idx].span && snappedRow === this.items[idx].rowSpan) return false;
		this.#pushUndo();
		this.items = this.items.map((item) =>
			item.id === id ? { ...item, span: snappedSpan, rowSpan: snappedRow } : item
		);
		this.#persist();
		return true;
	}

	undo(): boolean {
		if (this.#undoStack.length === 0) return false;
		const prev = this.#undoStack[this.#undoStack.length - 1];
		this.#undoStack = this.#undoStack.slice(0, -1);
		this.items = prev.map((item) => ({ ...item }));
		this.#persist();
		return true;
	}

	reset(): void {
		this.#pushUndo();
		this.items = cloneDefaultItems();
		this.selectedId = null;
		this.#persist();
	}
}

export const dashGrid = new DashGridStore();
