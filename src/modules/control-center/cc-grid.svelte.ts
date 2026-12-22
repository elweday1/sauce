/**
 * Dynamic 8-Column Control Center Grid Store, Lazy Subpage Stack & Responsive Sizing
 * (`src/modules/control-center/cc-grid.svelte.ts`).
 *
 * - ZERO hardcoded tile unions: works with any tile submodule ID configured in `config.kdl`.
 * - Persists user tile order, spans, and pinned-to-bar state with full Undo + Reset.
 * - Filters rendered tiles strictly to active modules (`ctx.getChildModule(id)`).
 */

import { getStateDir, JsonStore } from '#sys/storage';
import { placeGridItems, type PlacedGridItem } from '#ui/gestures';
import {
	createUndoStack,
	moveItemInArray,
	resolveActiveModuleHandle,
	snapGridSpan
} from '#ui';
import type { ActiveModuleHandle, ModuleContext } from '#host';
import type {
	AudioContract,
	BatteryContract,
	BluetoothContract,
	CompositorContract,
	InputModeContract,
	NetworkContract,
	NightLightContract,
	NotificationsContract,
	SessionContract
} from './deps.types.ts';

export const CC_GRID_COLS = 8;
export const ADD_SUBPAGE_ID = '__add__';
export type CcTileSpan = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export type CcTileRowSpan = 1 | 2 | 3 | 4;

export interface CcTileItem {
	id: string;
	span: CcTileSpan;
	rowSpan?: CcTileRowSpan;
	page?: number;
}

export interface CcConfig {
	tiles: string[];
	catalog: string[];
	defaultSpans: Record<string, CcTileSpan>;
	defaultRowSpans: Record<string, CcTileRowSpan>;
	maxWidth: number;
}

export const DEFAULT_CC_TILES: readonly string[] = [
	'displays', 'audio', 'battery', 'bluetooth', 'wifi', 'disk',
	'capture', 'wallpaper', 'dark-mode', 'night-light', 'keep-awake', 'dnd', 'display-profiles'
];

const VIRTUAL_CC_TILES = new Set(['dnd', 'display-profiles', 'a11y']);
const VIRTUAL_CC_LABELS: Record<string, string> = {
	dnd: 'Do Not Disturb',
	'display-profiles': 'Displays',
	a11y: 'Accessibility'
};

export const DEFAULT_CC_CATALOG_EXTRAS: readonly string[] = [
	'media', 'vpn', 'bg-apps', 'weather', 'keyboard', 'sysmon', 'tray'
];

const BUILTIN_DEFAULT_SPANS: Record<string, CcTileSpan> = {
	displays: 2, brightness: 4, 'display-profiles': 4, audio: 2, 'audio-input': 4,
	battery: 4, bluetooth: 4, wifi: 4, disk: 4, storage: 4,
	'color-picker': 1, capture: 1, clipboard: 1, wallpaper: 1,
	'dark-mode': 1, 'night-light': 1, 'keep-awake': 1, dnd: 1, 'focus-mode': 1,
	a11y: 4, vpn: 4, 'bg-apps': 4, media: 4, weather: 4, keyboard: 1, sysmon: 4, tray: 4, hardware: 4
};
const BUILTIN_DEFAULT_ROW_SPANS: Record<string, CcTileRowSpan> = { displays: 2, audio: 2, media: 2 };

const VALID_SPANS: readonly CcTileSpan[] = [1, 2, 3, 4, 5, 6, 7, 8];
const VALID_ROW_SPANS: readonly CcTileRowSpan[] = [1, 2, 3, 4];
const SLIDER_TILES = new Set(['displays', 'brightness', 'audio', 'audio-input']);
const TALL_METER_TILES = new Set(['battery', 'disk', 'storage']);

export const snapCcSpan = (raw: number, allowed: readonly CcTileSpan[] = VALID_SPANS): CcTileSpan =>
	snapGridSpan(raw, allowed, VALID_SPANS);

export const snapCcRowSpan = (
	raw: number,
	allowed: readonly CcTileRowSpan[] = VALID_ROW_SPANS
): CcTileRowSpan => snapGridSpan(raw, allowed, VALID_ROW_SPANS);

/** Portrait-safe responsive Control Center grid width clamp (`Math.min(maxWidth, viewportWidth - 24)`). */
export function computeResponsiveGridWidth(viewportWidth: number, maxWidth = 472): number {
	const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
	const raw = Math.max(280, Math.min(maxWidth, Math.floor(vw - 24)));
	const gapTotal = (CC_GRID_COLS - 1) * 8;
	const colW = Math.max(28, Math.floor((raw - gapTotal) / CC_GRID_COLS));
	return colW * CC_GRID_COLS + gapTotal;
}

function parseTileEntry(entry: unknown): { id: string; span?: CcTileSpan; rowSpan?: CcTileRowSpan } | null {
	if (typeof entry === 'string') {
		const clean = entry.trim();
		return clean ? { id: clean } : null;
	}
	if (!entry || typeof entry !== 'object') return null;
	const obj = entry as { id?: unknown; value?: unknown; span?: unknown; rowSpan?: unknown };
	const clean = (typeof obj.id === 'string' ? obj.id : typeof obj.value === 'string' ? obj.value : '').trim();
	if (!clean) return null;
	return {
		id: clean,
		span: typeof obj.span === 'number' && Number.isFinite(obj.span) ? snapCcSpan(obj.span) : undefined,
		rowSpan: typeof obj.rowSpan === 'number' && Number.isFinite(obj.rowSpan) ? snapCcRowSpan(obj.rowSpan) : undefined
	};
}

export function parseCcConfig(rawInput: Record<string, unknown> = {}): CcConfig {
	const raw = rawInput ?? {};
	const defaultSpans: Record<string, CcTileSpan> = {};
	const defaultRowSpans: Record<string, CcTileRowSpan> = {};
	const rawTiles = raw.tiles;
	const rawCatalog = raw.catalog ?? raw['extra-tiles'];
	const tiles: string[] = [];
	const catalog: string[] = [];
	const seen = new Set<string>();

	const collect = (source: readonly unknown[], target: string[]) => {
		for (const item of source) {
			const parsed = parseTileEntry(item);
			if (!parsed || seen.has(parsed.id)) continue;
			seen.add(parsed.id);
			target.push(parsed.id);
			if (parsed.span) defaultSpans[parsed.id] = parsed.span;
			if (parsed.rowSpan) defaultRowSpans[parsed.id] = parsed.rowSpan;
		}
	};

	if (rawTiles !== undefined) {
		collect(Array.isArray(rawTiles) ? rawTiles : [rawTiles], tiles);
	} else {
		tiles.push(...DEFAULT_CC_TILES);
		for (const id of tiles) seen.add(id);
	}

	const catalogSource =
		rawCatalog !== undefined
			? Array.isArray(rawCatalog) ? rawCatalog : [rawCatalog]
			: rawTiles === undefined ? DEFAULT_CC_CATALOG_EXTRAS : [];
	collect(catalogSource, catalog);

	const rawMaxW = Number(raw.maxWidth ?? raw['max-width']);
	const maxWidth = Number.isFinite(rawMaxW) ? Math.max(320, Math.min(640, rawMaxW)) : 472;
	return { tiles, catalog, defaultSpans, defaultRowSpans, maxWidth };
}

/** Pure `children(config)` resolver for `control-center`. */
export function resolveCcChildren(rawConfig: Record<string, unknown> = {}): readonly string[] {
	const cfg = parseCcConfig(rawConfig);
	return [...cfg.tiles, ...cfg.catalog].filter((id) => !VIRTUAL_CC_TILES.has(id));
}

interface PersistedCcState {
	items: CcTileItem[];
	pinnedToBar: string[];
	removedIds?: string[];
}

interface CcUndoSnapshot {
	items: CcTileItem[];
	removedIds: string[];
}

let ccStore: JsonStore<PersistedCcState> | null = null;

function getCcStore(): JsonStore<PersistedCcState> {
	if (!ccStore) {
		ccStore = new JsonStore<PersistedCcState>({
			path: `${getStateDir('shell')}/control_center_v4.json`,
			defaults: {
				items: DEFAULT_CC_TILES.map((id) => ({ id, span: BUILTIN_DEFAULT_SPANS[id] ?? 4 })),
				pinnedToBar: [],
				removedIds: []
			},
			debounceMs: 120
		});
	}
	return ccStore;
}

function makeTileItem(id: string, span: CcTileSpan, rowSpan: CcTileRowSpan, page?: number): CcTileItem {
	const item: CcTileItem = rowSpan > 1 ? { id, span, rowSpan } : { id, span };
	if (page !== undefined) item.page = page;
	return item;
}

export class CcGridStore {
	config = $state<CcConfig>(parseCcConfig({}));
	items = $state<CcTileItem[]>([]);
	removedIds = $state<string[]>([]);
	pinnedToBar = $state<string[]>([]);
	editMode = $state(false);
	selectedId = $state<string | null>(null);
	subpageStack = $state<string[]>([]);
	inlineExpandedId = $state<string | null>(null);
	activePage = $state(0);
	extraPages = $state(0);
	isOpen = $state(false);
	lastToast = $state<{ id: number; title: string; canUndo: boolean } | null>(null);

	#undo = createUndoStack<CcUndoSnapshot>(30);
	#toastSeq = 0;
	#returnToEditFromAdd = false;

	ctx = $state.raw<ModuleContext<Record<string, unknown>> | null>(null);
	compositor = $state.raw<CompositorContract | null>(null);
	network = $state.raw<NetworkContract | null>(null);
	bluetooth = $state.raw<BluetoothContract | null>(null);
	audio = $state.raw<AudioContract | null>(null);
	battery = $state.raw<BatteryContract | null>(null);
	nightLight = $state.raw<NightLightContract | null>(null);
	session = $state.raw<SessionContract | null>(null);
	notifications = $state.raw<NotificationsContract | null>(null);
	inputMode = $state.raw<InputModeContract | null>(null);

	activeConfiguredIds = $derived.by<string[]>(() => {
		const c = this.ctx;
		const out: string[] = [];
		const seen = new Set<string>();
		const pushEligible = (id: string) => {
			if (seen.has(id)) return;
			if (!c || this.resolveModuleHandle(id) || VIRTUAL_CC_TILES.has(id)) {
				seen.add(id);
				out.push(id);
			}
		};
		for (const id of this.config.tiles) pushEligible(id);
		for (const id of this.config.catalog) pushEligible(id);
		if (c) {
			for (const mod of c.getActiveModules()) {
				if ((mod.surfaces?.card || mod.surfaces?.tile) && !seen.has(mod.id)) {
					seen.add(mod.id);
					out.push(mod.id);
				}
			}
		}
		return out;
	});

	allActiveItems = $derived.by<CcTileItem[]>(() => {
		const allowed = new Set(this.activeConfiguredIds);
		return this.items.filter((item) => allowed.has(item.id));
	});

	pageCount = $derived.by<number>(() => {
		let maxPage = Math.max(1, this.extraPages);
		for (const item of this.allActiveItems) {
			const needed = (item.page ?? 0) + 1;
			if (needed > maxPage) maxPage = needed;
		}
		return maxPage;
	});

	activeItems = $derived.by<CcTileItem[]>(() =>
		this.allActiveItems.filter((item) => (item.page ?? 0) === this.activePage)
	);

	placed = $derived<PlacedGridItem<string>[]>(placeGridItems(this.activeItems, CC_GRID_COLS));

	getPlacedForPage(page: number): PlacedGridItem<string>[] {
		return placeGridItems(
			this.allActiveItems.filter((item) => (item.page ?? 0) === page),
			CC_GRID_COLS
		);
	}

	availableToAdd = $derived.by<string[]>(() => {
		const visible = new Set(this.allActiveItems.map((i) => i.id));
		return this.activeConfiguredIds.filter((id) => !visible.has(id));
	});

	activeSubpage = $derived<string | null>(
		this.subpageStack.length > 0 ? this.subpageStack[this.subpageStack.length - 1] : null
	);

	canUndo = $derived(this.#undo.canUndo);

	resolveModuleHandle(id: string): ActiveModuleHandle | undefined {
		return resolveActiveModuleHandle(this.ctx, id);
	}

	getDefaultSpan(id: string): CcTileSpan {
		const cfgSpan = this.config.defaultSpans[id] ?? BUILTIN_DEFAULT_SPANS[id];
		if (cfgSpan) return cfgSpan;
		const metaSpan = this.resolveModuleHandle(id)?.def.meta?.defaultSpan;
		return typeof metaSpan === 'number' && Number.isFinite(metaSpan) ? snapCcSpan(metaSpan) : 4;
	}

	getDefaultRowSpan(id: string): CcTileRowSpan {
		return this.config.defaultRowSpans[id] ?? BUILTIN_DEFAULT_ROW_SPANS[id] ?? 1;
	}

	getAllowedSpans(id: string): readonly CcTileSpan[] {
		return id === 'media' ? [2, 3, 4, 5, 6, 7, 8] : VALID_SPANS;
	}

	getAllowedRowSpans(id: string): readonly CcTileRowSpan[] {
		return id === 'media' || SLIDER_TILES.has(id) || TALL_METER_TILES.has(id) ? [1, 2, 3, 4] : [1, 2];
	}

	configure(
		rawConfig: Record<string, unknown>,
		ctx: ModuleContext<Record<string, unknown>>,
		deps: {
			compositor?: CompositorContract | null;
			network?: NetworkContract | null;
			bluetooth?: BluetoothContract | null;
			audio?: AudioContract | null;
			battery?: BatteryContract | null;
			nightLight?: NightLightContract | null;
			session?: SessionContract | null;
			notifications?: NotificationsContract | null;
			inputMode?: InputModeContract | null;
		} = {}
	): void {
		this.config = parseCcConfig(rawConfig);
		this.ctx = ctx;
		this.compositor = deps.compositor ?? null;
		this.network = deps.network ?? null;
		this.bluetooth = deps.bluetooth ?? null;
		this.audio = deps.audio ?? null;
		this.battery = deps.battery ?? null;
		this.nightLight = deps.nightLight ?? null;
		this.session = deps.session ?? null;
		this.notifications = deps.notifications ?? null;
		this.inputMode = deps.inputMode ?? null;

		const persisted = getCcStore().current;
		const filterStr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
		this.pinnedToBar = filterStr(persisted?.pinnedToBar);
		this.removedIds = filterStr(persisted?.removedIds);
		this.items = this.#reconcileItems(persisted?.items, this.removedIds);
		this.#undo.clear();
	}

	teardown(): void {
		ccStore?.flush?.();
		this.editMode = false;
		this.selectedId = null;
		this.subpageStack = [];
		this.#returnToEditFromAdd = false;
		this.isOpen = false;
		this.lastToast = null;
		this.#undo.clear();
		this.ctx = this.compositor = this.network = this.bluetooth = this.audio =
			this.battery = this.nightLight = this.session = this.notifications = this.inputMode = null;
	}

	#autoPaginate(items: CcTileItem[], maxRowsPerPage = 3): CcTileItem[] {
		if (items.length === 0) return items;
		const rowById = new Map(placeGridItems(items, CC_GRID_COLS).map((p) => [p.id, p.row]));
		return items.map((item) => ({
			...item,
			page: Math.max(0, Math.floor((rowById.get(item.id) ?? 0) / Math.max(1, maxRowsPerPage)))
		}));
	}

	#reconcileItems(saved: unknown, removedIds: readonly string[]): CcTileItem[] {
		const allowedSet = new Set<string>([...this.config.tiles, ...this.config.catalog]);
		if (this.ctx) {
			for (const mod of this.ctx.getActiveModules()) {
				if (mod.surfaces?.card || mod.surfaces?.tile) allowedSet.add(mod.id);
			}
		}
		const removedSet = new Set(removedIds);
		const out: CcTileItem[] = [];
		const seen = new Set<string>();
		let hasAnyExplicitPage = false;

		if (Array.isArray(saved)) {
			for (const entry of saved) {
				if (!entry || typeof entry !== 'object') continue;
				const rec = entry as { id?: unknown; span?: unknown; rowSpan?: unknown; page?: unknown };
				const id = rec.id;
				if (typeof id !== 'string' || !allowedSet.has(id) || seen.has(id)) continue;
				seen.add(id);
				const rawSpan = Number(rec.span);
				const rawRowSpan = Number(rec.rowSpan);
				const span = Number.isFinite(rawSpan) ? snapCcSpan(rawSpan, this.getAllowedSpans(id)) : this.getDefaultSpan(id);
				const rowSpan = Number.isFinite(rawRowSpan) ? snapCcRowSpan(rawRowSpan, this.getAllowedRowSpans(id)) : 1;
				const page = typeof rec.page === 'number' && Number.isFinite(rec.page) && rec.page >= 0 ? Math.floor(rec.page) : undefined;
				if (page !== undefined) hasAnyExplicitPage = true;
				out.push(makeTileItem(id, span, rowSpan, page));
			}
		}

		for (const id of this.config.tiles) {
			if (seen.has(id) || removedSet.has(id)) continue;
			seen.add(id);
			let page: number | undefined;
			if (hasAnyExplicitPage) {
				const lastPage = out.reduce((acc, item) => Math.max(acc, item.page ?? 0), 0);
				const lastCount = out.filter((item) => (item.page ?? 0) === lastPage).length;
				page = lastCount < 6 ? lastPage : lastPage + 1;
			}
			out.push(makeTileItem(id, this.getDefaultSpan(id), this.getDefaultRowSpan(id), page));
		}

		return hasAnyExplicitPage ? out : this.#autoPaginate(out);
	}

	#persist(): void {
		getCcStore().set({
			items: this.items.map((i) => ({ ...i })),
			pinnedToBar: [...this.pinnedToBar],
			removedIds: [...this.removedIds]
		});
	}

	#getTileLabel(id: string): string {
		return this.resolveModuleHandle(id)?.def.meta?.label ?? VIRTUAL_CC_LABELS[id] ?? id;
	}

	#pushUndo(): void {
		this.#undo.push({
			items: this.items.map((w) => ({ ...w })),
			removedIds: [...this.removedIds]
		});
	}

	#showToast(title: string, canUndo = true): void {
		this.lastToast = { id: ++this.#toastSeq, title, canUndo };
	}

	dismissToast(): void { this.lastToast = null; }

	openSubpage(id: string): void {
		const clean = id.trim();
		if (!clean) return;
		this.#returnToEditFromAdd = clean === ADD_SUBPAGE_ID && this.editMode;
		this.inlineExpandedId = null;
		this.editMode = false;
		this.selectedId = null;
		if (this.activeSubpage !== clean) this.subpageStack = [...this.subpageStack, clean];
	}

	popSubpage(): boolean {
		if (this.subpageStack.length === 0) return false;
		const popped = this.subpageStack[this.subpageStack.length - 1];
		this.subpageStack = this.subpageStack.slice(0, -1);
		if (popped === ADD_SUBPAGE_ID && this.subpageStack.length === 0 && this.#returnToEditFromAdd) {
			this.#returnToEditFromAdd = false;
			this.editMode = true;
		}
		return true;
	}

	toggleInline(id: string): void {
		const clean = id.trim();
		if (!clean) return;
		if (this.inlineExpandedId === clean) { this.inlineExpandedId = null; return; }
		this.editMode = false;
		this.selectedId = null;
		this.inlineExpandedId = clean;
	}

	closeInline(): void { this.inlineExpandedId = null; }

	promoteInlineToSubpage(): void {
		if (!this.inlineExpandedId) return;
		const id = this.inlineExpandedId;
		this.inlineExpandedId = null;
		this.openSubpage(id);
	}

	setPage(idx: number): void {
		const clamped = Math.max(0, Math.min(this.pageCount - 1, Math.floor(idx)));
		if (this.activePage === clamped) return;
		this.inlineExpandedId = null;
		this.selectedId = null;
		this.activePage = clamped;
	}

	nextPage(): void { this.setPage(this.activePage + 1); }
	prevPage(): void { this.setPage(this.activePage - 1); }

	addPage(): void {
		const nextCount = this.pageCount + 1;
		this.extraPages = Math.max(this.extraPages, nextCount);
		this.inlineExpandedId = null;
		this.selectedId = null;
		this.activePage = nextCount - 1;
	}

	moveToPage(id: string, targetPage: number, switchToPage = false): boolean {
		const cur = this.items.find((i) => i.id === id);
		if (!cur) return false;
		const cleanPage = Math.max(0, Math.floor(targetPage));
		if ((cur.page ?? 0) === cleanPage) return false;
		this.#pushUndo();
		this.items = this.items.map((i) => (i.id === id ? { ...i, page: cleanPage } : i));
		if (this.selectedId === id) this.selectedId = null;
		if (switchToPage) this.activePage = cleanPage;
		this.#persist();
		this.#showToast(`Moved ${this.#getTileLabel(id)} to Page ${cleanPage + 1}`, true);
		return true;
	}

	pruneEmptyPages(): void {
		const nonEmptyPages = Array.from(
			new Set(this.allActiveItems.map((item) => Math.max(0, Math.floor(item.page ?? 0))))
		).sort((a, b) => a - b);
		if (nonEmptyPages.length === 0) {
			this.extraPages = 0;
			this.activePage = 0;
			return;
		}
		const remap = new Map<number, number>();
		let needsRemap = false;
		nonEmptyPages.forEach((oldIdx, i) => {
			remap.set(oldIdx, i);
			if (oldIdx !== i) needsRemap = true;
		});
		if (needsRemap) {
			this.items = this.items.map((item) => {
				const oldP = Math.max(0, Math.floor(item.page ?? 0));
				const nextP = remap.get(oldP);
				return nextP !== undefined && nextP !== oldP ? { ...item, page: nextP } : item;
			});
			this.#persist();
		}
		const mappedActive = remap.get(this.activePage);
		this.activePage = mappedActive !== undefined
			? mappedActive
			: Math.min(this.activePage, Math.max(0, nonEmptyPages.length - 1));
		this.extraPages = 0;
	}

	removePage(pageIdx: number): boolean {
		if (this.pageCount <= 1) return false;
		const cleanIdx = Math.max(0, Math.floor(pageIdx));
		if (this.allActiveItems.some((item) => (item.page ?? 0) === cleanIdx)) return false;
		this.#pushUndo();
		this.items = this.items.map((item) => {
			const p = item.page ?? 0;
			return p > cleanIdx ? { ...item, page: p - 1 } : item;
		});
		if (this.extraPages > 1) this.extraPages = Math.max(0, this.extraPages - 1);
		if (this.activePage >= this.pageCount) this.activePage = Math.max(0, this.pageCount - 1);
		this.#persist();
		this.#showToast(`Removed empty Page ${cleanIdx + 1}`, true);
		return true;
	}

	resetSubpages(): void {
		this.#returnToEditFromAdd = false;
		this.inlineExpandedId = null;
		if (this.subpageStack.length > 0) this.subpageStack = [];
	}

	toggleEditMode(force?: boolean): boolean {
		const next = force === undefined ? !this.editMode : Boolean(force);
		this.editMode = next;
		if (next) {
			this.resetSubpages();
		} else {
			this.#returnToEditFromAdd = false;
			this.selectedId = null;
			this.lastToast = null;
			this.pruneEmptyPages();
		}
		return next;
	}

	moveToIndex(id: string, targetActiveIdx: number): boolean {
		const activeIds = this.activeItems.map((i) => i.id);
		const fromActive = activeIds.indexOf(id);
		if (fromActive < 0) return false;
		const clamped = Math.max(0, Math.min(activeIds.length - 1, targetActiveIdx));
		if (fromActive === clamped) return false;
		const fromFull = this.items.findIndex((i) => i.id === id);
		const toFull = this.items.findIndex((i) => i.id === activeIds[clamped]);
		const next = moveItemInArray(this.items, fromFull, toFull);
		if (!next) return false;
		this.#pushUndo();
		this.items = next;
		this.#persist();
		return true;
	}

	setSpan(id: string, span: number): boolean {
		const snapped = snapCcSpan(span, this.getAllowedSpans(id));
		const cur = this.items.find((i) => i.id === id);
		if (!cur || cur.span === snapped) return false;
		this.#pushUndo();
		this.items = this.items.map((i) => (i.id === id ? { ...i, span: snapped } : i));
		this.#persist();
		return true;
	}

	setSpan2D(id: string, span: number, rowSpan: number): boolean {
		const snappedSpan = snapCcSpan(span, this.getAllowedSpans(id));
		const snappedRowSpan = snapCcRowSpan(rowSpan, this.getAllowedRowSpans(id));
		const cur = this.items.find((i) => i.id === id);
		if (!cur || (cur.span === snappedSpan && (cur.rowSpan ?? 1) === snappedRowSpan)) return false;
		this.#pushUndo();
		this.items = this.items.map((i) => (i.id === id ? makeTileItem(i.id, snappedSpan, snappedRowSpan, i.page) : i));
		this.#persist();
		return true;
	}

	cycleSpan(id: string): CcTileSpan | null {
		const cur = this.items.find((i) => i.id === id);
		if (!cur) return null;
		const allowed = this.getAllowedSpans(id);
		const next = allowed[(allowed.indexOf(cur.span) + 1) % allowed.length];
		this.setSpan(id, next);
		return next;
	}

	removeTile(id: string): boolean {
		if (this.allActiveItems.length <= 1 || !this.items.some((i) => i.id === id)) return false;
		this.#pushUndo();
		this.items = this.items.filter((i) => i.id !== id);
		if (!this.removedIds.includes(id)) this.removedIds = [...this.removedIds, id];
		if (this.selectedId === id) this.selectedId = null;
		this.#persist();
		this.#showToast(`Removed ${this.#getTileLabel(id)}`, true);
		return true;
	}

	addTile(id: string): boolean {
		if (this.items.some((i) => i.id === id)) return false;
		this.#pushUndo();
		this.items = [
			...this.items,
			makeTileItem(id, this.getDefaultSpan(id), this.getDefaultRowSpan(id), this.activePage > 0 ? this.activePage : 0)
		];
		if (this.removedIds.includes(id)) this.removedIds = this.removedIds.filter((x) => x !== id);
		if (this.#returnToEditFromAdd || this.editMode) this.selectedId = id;
		this.#persist();
		this.#showToast(`Added ${this.#getTileLabel(id)}`, true);
		return true;
	}

	isPinnedToBar(id: string): boolean { return this.pinnedToBar.includes(id); }

	pinToBar(id: string): void {
		if (!this.pinnedToBar.includes(id)) {
			this.pinnedToBar = [...this.pinnedToBar, id];
			this.#persist();
		}
		this.ctx?.emit('bar:pin-submodule', { id, section: 'end' });
		this.#showToast(`Pinned ${this.#getTileLabel(id)} to bar`, false);
	}

	unpinFromBar(id: string): void {
		this.pinnedToBar = this.pinnedToBar.filter((x) => x !== id);
		this.#persist();
		this.ctx?.emit('bar:unpin-submodule', { id });
		this.#showToast(`Unpinned ${this.#getTileLabel(id)} from bar`, false);
	}

	togglePinToBar(id: string): boolean {
		if (this.isPinnedToBar(id)) { this.unpinFromBar(id); return false; }
		this.pinToBar(id);
		return true;
	}

	undo(): boolean {
		const prev = this.#undo.pop();
		if (!prev) return false;
		this.items = prev.items;
		this.removedIds = prev.removedIds;
		if (this.selectedId && !prev.items.some((i) => i.id === this.selectedId)) this.selectedId = null;
		this.#persist();
		this.lastToast = null;
		return true;
	}

	reset(): void {
		this.#pushUndo();
		const base = this.config.tiles.map((id) =>
			makeTileItem(id, this.getDefaultSpan(id), this.getDefaultRowSpan(id))
		);
		this.items = this.#autoPaginate(base);
		this.removedIds = [];
		this.selectedId = null;
		this.activePage = 0;
		this.extraPages = 0;
		this.#persist();
		this.#showToast('Control Center layout reset', true);
	}
}

export const ccGrid = new CcGridStore();
