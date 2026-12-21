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
import type { ActiveModuleHandle, ModuleContext } from '#host';
import type { AudioContract } from './deps.types.ts';
import type { BatteryContract } from './deps.types.ts';
import type { BluetoothContract } from './deps.types.ts';
import type { CompositorContract } from './deps.types.ts';
import type { InputModeContract } from './deps.types.ts';
import type { NetworkContract } from './deps.types.ts';
import type { NightLightContract } from './deps.types.ts';
import type { NotificationsContract } from './deps.types.ts';
import type { SessionContract } from './deps.types.ts';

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

/**
 * Balanced 5-row × 8-column default Control Center layout matching `docs/themes.png`:
 * - Row 1: `displays` (4) + `audio` (4)
 * - Row 2: `audio-input` (4) + `battery` (4)
 * - Row 3: `bluetooth` (4) + `wifi` (4)
 * - Row 4: `disk` (4) + `color-picker` (1) + `capture` (1) + `clipboard` (1) + `wallpaper` (1)
 * - Row 5: `dark-mode` (1) + `night-light` (1) + `keep-awake` (1) + `dnd` (1) + `display-profiles` (4)
 */
export const DEFAULT_CC_TILES: readonly string[] = [
	'displays',
	'audio',
	'audio-input',
	'battery',
	'bluetooth',
	'wifi',
	'disk',
	'color-picker',
	'capture',
	'wallpaper',
	'dark-mode',
	'night-light',
	'keep-awake',
	'dnd',
	'display-profiles'
];

/** Built-in virtual Control Center tiles rendered directly without requiring a separate module registration. */
const VIRTUAL_CC_TILES = new Set(['dnd', 'display-profiles', 'a11y']);

const VIRTUAL_CC_LABELS: Record<string, string> = {
	dnd: 'Do Not Disturb',
	'display-profiles': 'Displays',
	a11y: 'Accessibility'
};

/** Optional tiles kept ready in the Edit Mode "Add Tile" catalog without cluttering the default grid. */
export const DEFAULT_CC_CATALOG_EXTRAS: readonly string[] = [
	'media',
	'vpn',
	'bg-apps',
	'weather',
	'keyboard',
	'sysmon',
	'tray'
];

const BUILTIN_DEFAULT_SPANS: Record<string, CcTileSpan> = {
	displays: 2,
	brightness: 4,
	'display-profiles': 4,
	audio: 2,
	'audio-input': 4,
	battery: 4,
	bluetooth: 4,
	wifi: 4,
	disk: 4,
	storage: 4,
	'color-picker': 1,
	capture: 1,
	clipboard: 1,
	wallpaper: 1,
	'dark-mode': 1,
	'night-light': 1,
	'keep-awake': 1,
	dnd: 1,
	'focus-mode': 1,
	a11y: 4,
	vpn: 4,
	'bg-apps': 4,
	media: 4,
	weather: 4,
	keyboard: 1,
	sysmon: 4,
	tray: 4,
	hardware: 4
};

const BUILTIN_DEFAULT_ROW_SPANS: Record<string, CcTileRowSpan> = {
	displays: 2,
	audio: 2,
	media: 2
};

const VALID_SPANS: readonly CcTileSpan[] = [1, 2, 3, 4, 5, 6, 7, 8];
const VALID_ROW_SPANS: readonly CcTileRowSpan[] = [1, 2, 3, 4];
const SLIDER_TILES = new Set(['displays', 'brightness', 'audio', 'audio-input']);
const TALL_METER_TILES = new Set(['battery', 'disk', 'storage']);

function snapToAllowed<T extends number>(
	raw: number,
	allowed: readonly T[],
	fallback: readonly T[]
): T {
	const list = allowed.length > 0 ? allowed : fallback;
	let best = list[0];
	let bestDiff = Math.abs(raw - best);
	for (const s of list) {
		const d = Math.abs(raw - s);
		if (d < bestDiff) {
			best = s;
			bestDiff = d;
		}
	}
	return best;
}

export function snapCcSpan(raw: number, allowed: readonly CcTileSpan[] = VALID_SPANS): CcTileSpan {
	return snapToAllowed(raw, allowed, VALID_SPANS);
}

export function snapCcRowSpan(
	raw: number,
	allowed: readonly CcTileRowSpan[] = VALID_ROW_SPANS
): CcTileRowSpan {
	return snapToAllowed(raw, allowed, VALID_ROW_SPANS);
}

/**
 * Portrait-safe responsive Control Center grid width clamp:
 * `Math.min(maxWidth, viewportWidth - 24)` with a safe 280px lower floor.
 */
export function computeResponsiveGridWidth(viewportWidth: number, maxWidth = 472): number {
	const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
	const raw = Math.max(280, Math.min(maxWidth, Math.floor(vw - 24)));
	const gapTotal = (CC_GRID_COLS - 1) * 8;
	const colW = Math.max(28, Math.floor((raw - gapTotal) / CC_GRID_COLS));
	return colW * CC_GRID_COLS + gapTotal;
}

function parseTileEntry(
	entry: unknown
): { id: string; span?: CcTileSpan; rowSpan?: CcTileRowSpan } | null {
	if (typeof entry === 'string') {
		const clean = entry.trim();
		return clean ? { id: clean } : null;
	}
	if (entry && typeof entry === 'object') {
		const obj = entry as { id?: unknown; value?: unknown; span?: unknown; rowSpan?: unknown };
		const rawId = typeof obj.id === 'string' ? obj.id : typeof obj.value === 'string' ? obj.value : '';
		const clean = rawId.trim();
		if (!clean) return null;
		const span =
			typeof obj.span === 'number' && Number.isFinite(obj.span)
				? snapCcSpan(obj.span)
				: undefined;
		const rowSpan =
			typeof obj.rowSpan === 'number' && Number.isFinite(obj.rowSpan)
				? snapCcRowSpan(obj.rowSpan)
				: undefined;
		return { id: clean, span, rowSpan };
	}
	return null;
}

export function parseCcConfig(rawInput: Record<string, unknown> = {}): CcConfig {
	const raw = rawInput ?? {};
	const defaultSpans: Record<string, CcTileSpan> = {};
	const defaultRowSpans: Record<string, CcTileRowSpan> = {};
	const rawTiles = raw.tiles;
	const rawCatalog = raw.catalog ?? raw['extra-tiles'];
	let tiles: string[] = [];
	const catalog: string[] = [];
	const seen = new Set<string>();

	if (rawTiles !== undefined) {
		const arr = Array.isArray(rawTiles) ? rawTiles : [rawTiles];
		for (const item of arr) {
			const parsed = parseTileEntry(item);
			if (!parsed || seen.has(parsed.id)) continue;
			seen.add(parsed.id);
			tiles.push(parsed.id);
			if (parsed.span) defaultSpans[parsed.id] = parsed.span;
			if (parsed.rowSpan) defaultRowSpans[parsed.id] = parsed.rowSpan;
		}
	} else {
		tiles = [...DEFAULT_CC_TILES];
		for (const id of tiles) seen.add(id);
	}

	const catalogSource =
		rawCatalog !== undefined
			? Array.isArray(rawCatalog)
				? rawCatalog
				: [rawCatalog]
			: rawTiles === undefined
				? DEFAULT_CC_CATALOG_EXTRAS
				: [];

	for (const item of catalogSource) {
		const parsed = parseTileEntry(item);
		if (!parsed || seen.has(parsed.id)) continue;
		seen.add(parsed.id);
		catalog.push(parsed.id);
		if (parsed.span) defaultSpans[parsed.id] = parsed.span;
		if (parsed.rowSpan) defaultRowSpans[parsed.id] = parsed.rowSpan;
	}

	const rawMaxW = Number(raw.maxWidth ?? raw['max-width']);
	const maxWidth = Number.isFinite(rawMaxW) ? Math.max(320, Math.min(640, rawMaxW)) : 472;

	return { tiles, catalog, defaultSpans, defaultRowSpans, maxWidth };
}

/**
 * Pure `children(config)` resolver for `control-center`:
 * returns the exact configured list of tile & catalog submodule IDs (or default set).
 */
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
				items: DEFAULT_CC_TILES.map((id) => ({
					id,
					span: BUILTIN_DEFAULT_SPANS[id] ?? 4
				})),
				pinnedToBar: [],
				removedIds: []
			},
			debounceMs: 120
		});
	}
	return ccStore;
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

	#undoStack = $state<CcUndoSnapshot[]>([]);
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

	/** Active submodule IDs eligible to render in Control Center or its Add Tile catalog. */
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

	/** All active tile items across all pages. */
	allActiveItems = $derived.by<CcTileItem[]>(() => {
		const allowed = new Set(this.activeConfiguredIds);
		return this.items.filter((item) => allowed.has(item.id));
	});

	/** Total number of Control Center pages (dynamic 1..N). */
	pageCount = $derived.by<number>(() => {
		let maxPage = Math.max(1, this.extraPages);
		for (const item of this.allActiveItems) {
			const needed = (item.page ?? 0) + 1;
			if (needed > maxPage) maxPage = needed;
		}
		return maxPage;
	});

	/** Active tile items currently visible on `activePage` in the 8-column grid. */
	activeItems = $derived.by<CcTileItem[]>(() =>
		this.allActiveItems.filter((item) => (item.page ?? 0) === this.activePage)
	);

	/** Packed 8-column grid coordinates for active tiles on the current page. */
	placed = $derived<PlacedGridItem<string>[]>(placeGridItems(this.activeItems, CC_GRID_COLS));

	/** Returns packed 8-column grid coordinates for any page index (for animated stack transitions). */
	getPlacedForPage(page: number): PlacedGridItem<string>[] {
		const pageItems = this.allActiveItems.filter((item) => (item.page ?? 0) === page);
		return placeGridItems(pageItems, CC_GRID_COLS);
	}

	/** Active tile modules not currently on any page and available in the Add Tile page. */
	availableToAdd = $derived.by<string[]>(() => {
		const visible = new Set(this.allActiveItems.map((i) => i.id));
		return this.activeConfiguredIds.filter((id) => !visible.has(id));
	});

	activeSubpage = $derived<string | null>(
		this.subpageStack.length > 0 ? this.subpageStack[this.subpageStack.length - 1] : null
	);

	canUndo = $derived(this.#undoStack.length > 0);

	resolveModuleHandle(id: string): ActiveModuleHandle | undefined {
		const c = this.ctx;
		if (!c) return undefined;
		return c.getChildModule(id) ?? c.getActiveModules().find((m) => m.id === id);
	}

	getDefaultSpan(id: string): CcTileSpan {
		const cfgSpan = this.config.defaultSpans[id];
		if (cfgSpan) return cfgSpan;
		const builtinSpan = BUILTIN_DEFAULT_SPANS[id];
		if (builtinSpan) return builtinSpan;
		const metaSpan = this.resolveModuleHandle(id)?.def.meta?.defaultSpan;
		if (typeof metaSpan === 'number' && Number.isFinite(metaSpan)) {
			return snapCcSpan(metaSpan);
		}
		return 4;
	}

	getDefaultRowSpan(id: string): CcTileRowSpan {
		const cfgRowSpan = this.config.defaultRowSpans[id];
		if (cfgRowSpan) return cfgRowSpan;
		return BUILTIN_DEFAULT_ROW_SPANS[id] ?? 1;
	}

	getAllowedSpans(id: string): readonly CcTileSpan[] {
		if (id === 'media') return [2, 3, 4, 5, 6, 7, 8];
		return VALID_SPANS;
	}

	getAllowedRowSpans(id: string): readonly CcTileRowSpan[] {
		if (id === 'media' || SLIDER_TILES.has(id) || TALL_METER_TILES.has(id)) return [1, 2, 3, 4];
		return [1, 2];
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
		this.pinnedToBar = Array.isArray(persisted?.pinnedToBar)
			? persisted.pinnedToBar.filter((x): x is string => typeof x === 'string')
			: [];
		this.removedIds = Array.isArray(persisted?.removedIds)
			? persisted.removedIds.filter((x): x is string => typeof x === 'string')
			: [];
		this.items = this.#reconcileItems(persisted?.items, this.removedIds);
		this.#undoStack = [];
	}

	teardown(): void {
		ccStore?.flush?.();
		this.editMode = false;
		this.selectedId = null;
		this.subpageStack = [];
		this.#returnToEditFromAdd = false;
		this.isOpen = false;
		this.lastToast = null;
		this.#undoStack = [];
		this.ctx = null;
		this.compositor = null;
		this.network = null;
		this.bluetooth = null;
		this.audio = null;
		this.battery = null;
		this.nightLight = null;
		this.session = null;
		this.notifications = null;
		this.inputMode = null;
	}

	#autoPaginate(items: CcTileItem[], maxRowsPerPage = 3): CcTileItem[] {
		if (items.length === 0) return items;
		const packed = placeGridItems(items, CC_GRID_COLS);
		const rowById = new Map<string, number>();
		for (const p of packed) {
			rowById.set(p.id, p.row);
		}
		return items.map((item) => {
			const row = rowById.get(item.id) ?? 0;
			const page = Math.max(0, Math.floor(row / Math.max(1, maxRowsPerPage)));
			return { ...item, page };
		});
	}

	#reconcileItems(saved: unknown, removedIds: readonly string[]): CcTileItem[] {
		const configured = this.config.tiles;
		const allowedSet = new Set<string>([...configured, ...this.config.catalog]);
		if (this.ctx) {
			for (const mod of this.ctx.getActiveModules()) {
				if (mod.surfaces?.card || mod.surfaces?.tile) allowedSet.add(mod.id);
			}
		}
		const removedSet = new Set(removedIds);
		let out: CcTileItem[] = [];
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
				const span = Number.isFinite(rawSpan)
					? snapCcSpan(rawSpan, this.getAllowedSpans(id))
					: this.getDefaultSpan(id);
				const rowSpan = Number.isFinite(rawRowSpan)
					? snapCcRowSpan(rawRowSpan, this.getAllowedRowSpans(id))
					: 1;
				const page =
					typeof rec.page === 'number' && Number.isFinite(rec.page) && rec.page >= 0
						? Math.floor(rec.page)
						: undefined;
				if (page !== undefined) hasAnyExplicitPage = true;
				const next: CcTileItem = rowSpan > 1 ? { id, span, rowSpan } : { id, span };
				if (page !== undefined) next.page = page;
				out.push(next);
			}
		}

		for (const id of configured) {
			if (!seen.has(id) && !removedSet.has(id)) {
				seen.add(id);
				const span = this.getDefaultSpan(id);
				const rowSpan = this.getDefaultRowSpan(id);
				const next: CcTileItem = rowSpan > 1 ? { id, span, rowSpan } : { id, span };
				if (hasAnyExplicitPage) {
					const lastPage = out.reduce((acc, item) => Math.max(acc, item.page ?? 0), 0);
					const lastCount = out.filter((item) => (item.page ?? 0) === lastPage).length;
					next.page = lastCount < 6 ? lastPage : lastPage + 1;
				}
				out.push(next);
			}
		}

		if (!hasAnyExplicitPage) {
			out = this.#autoPaginate(out);
		}

		return out;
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
		this.#undoStack = [
			...this.#undoStack.slice(-29),
			{
				items: this.items.map((w) => ({ ...w })),
				removedIds: [...this.removedIds]
			}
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
		this.#returnToEditFromAdd = clean === ADD_SUBPAGE_ID && this.editMode;
		this.inlineExpandedId = null;
		this.editMode = false;
		this.selectedId = null;
		if (this.activeSubpage === clean) return;
		this.subpageStack = [...this.subpageStack, clean];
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
		if (this.inlineExpandedId === clean) {
			this.inlineExpandedId = null;
			return;
		}
		this.editMode = false;
		this.selectedId = null;
		this.inlineExpandedId = clean;
	}

	closeInline(): void {
		this.inlineExpandedId = null;
	}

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

	nextPage(): void {
		this.setPage(this.activePage + 1);
	}

	prevPage(): void {
		this.setPage(this.activePage - 1);
	}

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
		if (switchToPage) {
			this.activePage = cleanPage;
		}
		this.#persist();
		this.#showToast(`Moved ${this.#getTileLabel(id)} to Page ${cleanPage + 1}`, true);
		return true;
	}

	pruneEmptyPages(): void {
		const nonEmptySet = new Set<number>();
		for (const item of this.allActiveItems) {
			nonEmptySet.add(Math.max(0, Math.floor(item.page ?? 0)));
		}
		const nonEmptyPages = Array.from(nonEmptySet).sort((a, b) => a - b);
		if (nonEmptyPages.length === 0) {
			this.extraPages = 0;
			this.activePage = 0;
			return;
		}
		const remap = new Map<number, number>();
		let needsRemap = false;
		for (let i = 0; i < nonEmptyPages.length; i++) {
			const oldIdx = nonEmptyPages[i];
			remap.set(oldIdx, i);
			if (oldIdx !== i) needsRemap = true;
		}
		if (needsRemap) {
			this.items = this.items.map((item) => {
				const oldP = Math.max(0, Math.floor(item.page ?? 0));
				const nextP = remap.get(oldP);
				return nextP !== undefined && nextP !== oldP ? { ...item, page: nextP } : item;
			});
			this.#persist();
		}
		const mappedActive = remap.get(this.activePage);
		this.activePage =
			mappedActive !== undefined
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
		if (this.extraPages > 1) {
			this.extraPages = Math.max(0, this.extraPages - 1);
		}
		if (this.activePage >= this.pageCount) {
			this.activePage = Math.max(0, this.pageCount - 1);
		}
		this.#persist();
		this.#showToast(`Removed empty Page ${cleanIdx + 1}`, true);
		return true;
	}

	resetSubpages(): void {
		this.#returnToEditFromAdd = false;
		this.inlineExpandedId = null;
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

		const targetId = activeIds[clamped];
		const fromFull = this.items.findIndex((i) => i.id === id);
		const toFull = this.items.findIndex((i) => i.id === targetId);
		if (fromFull < 0 || toFull < 0) return false;

		this.#pushUndo();
		const next = [...this.items];
		const [moved] = next.splice(fromFull, 1);
		next.splice(toFull, 0, moved);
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
		this.items = this.items.map((i) => {
			if (i.id !== id) return i;
			const pageProp = i.page !== undefined ? { page: i.page } : {};
			return snappedRowSpan > 1
				? { id: i.id, span: snappedSpan, rowSpan: snappedRowSpan, ...pageProp }
				: { id: i.id, span: snappedSpan, ...pageProp };
		});
		this.#persist();
		return true;
	}

	cycleSpan(id: string): CcTileSpan | null {
		const cur = this.items.find((i) => i.id === id);
		if (!cur) return null;
		const allowed = this.getAllowedSpans(id);
		const idx = allowed.indexOf(cur.span);
		const next = allowed[(idx + 1) % allowed.length];
		this.setSpan(id, next);
		return next;
	}

	removeTile(id: string): boolean {
		if (this.allActiveItems.length <= 1) return false;
		const exists = this.items.some((i) => i.id === id);
		if (!exists) return false;
		this.#pushUndo();
		this.items = this.items.filter((i) => i.id !== id);
		if (!this.removedIds.includes(id)) {
			this.removedIds = [...this.removedIds, id];
		}
		if (this.selectedId === id) this.selectedId = null;
		this.#persist();
		const label = this.#getTileLabel(id);
		this.#showToast(`Removed ${label}`, true);
		return true;
	}

	addTile(id: string): boolean {
		if (this.items.some((i) => i.id === id)) return false;
		this.#pushUndo();
		const span = this.getDefaultSpan(id);
		const rowSpan = this.getDefaultRowSpan(id);
		const pageProp = this.activePage > 0 ? { page: this.activePage } : { page: 0 };
		this.items = [
			...this.items,
			rowSpan > 1 ? { id, span, rowSpan, ...pageProp } : { id, span, ...pageProp }
		];
		if (this.removedIds.includes(id)) {
			this.removedIds = this.removedIds.filter((x) => x !== id);
		}
		if (this.#returnToEditFromAdd || this.editMode) {
			this.selectedId = id;
		}
		this.#persist();
		const label = this.#getTileLabel(id);
		this.#showToast(`Added ${label}`, true);
		return true;
	}

	isPinnedToBar(id: string): boolean {
		return this.pinnedToBar.includes(id);
	}

	pinToBar(id: string): void {
		if (!this.pinnedToBar.includes(id)) {
			this.pinnedToBar = [...this.pinnedToBar, id];
			this.#persist();
		}
		this.ctx?.emit('bar:pin-submodule', { id, section: 'end' });
		const label = this.#getTileLabel(id);
		this.#showToast(`Pinned ${label} to bar`, false);
	}

	unpinFromBar(id: string): void {
		this.pinnedToBar = this.pinnedToBar.filter((x) => x !== id);
		this.#persist();
		this.ctx?.emit('bar:unpin-submodule', { id });
		const label = this.#getTileLabel(id);
		this.#showToast(`Unpinned ${label} from bar`, false);
	}

	togglePinToBar(id: string): boolean {
		if (this.isPinnedToBar(id)) {
			this.unpinFromBar(id);
			return false;
		}
		this.pinToBar(id);
		return true;
	}

	undo(): boolean {
		if (this.#undoStack.length === 0) return false;
		const prev = this.#undoStack[this.#undoStack.length - 1];
		this.#undoStack = this.#undoStack.slice(0, -1);
		this.items = prev.items;
		this.removedIds = prev.removedIds;
		if (this.selectedId && !prev.items.some((i) => i.id === this.selectedId)) {
			this.selectedId = null;
		}
		this.#persist();
		this.lastToast = null;
		return true;
	}

	reset(): void {
		this.#pushUndo();
		const base = this.config.tiles.map((id) => {
			const span = this.getDefaultSpan(id);
			const rowSpan = this.getDefaultRowSpan(id);
			return rowSpan > 1 ? { id, span, rowSpan } : { id, span };
		});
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
