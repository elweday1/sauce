/**
 * Dynamic 8-Column Control Center Grid Store, Lazy Subpage Stack & Responsive Sizing
 * (`src/modules/control-center/cc-grid.svelte.ts`).
 *
 * - ZERO hardcoded tile unions: works with any tile submodule ID configured in `config.kdl`.
 * - Persists user tile order, spans, and pinned-to-bar state with full Undo + Reset.
 * - Filters rendered tiles strictly to active modules (`ctx.getChildModule(id)`).
 */

import { getStateDir, JsonStore, placeGridItems, type PlacedGridItem } from '#gtk';
import type { ActiveModuleHandle, ModuleContext } from '#host';
import type { AudioContract } from '#modules/pipewire/types';
import type { BatteryContract } from '#modules/upower/types';
import type { BluetoothContract } from '#modules/bluez/types';
import type { CompositorContract } from '#modules/niri/types';
import type { InputModeContract } from '#modules/tablet-sensors/types';
import type { NetworkContract } from '#modules/nm/types';
import type { NightLightContract } from '#modules/gamma/types';
import type { NotificationsContract } from '#modules/notifications-daemon/types';
import type { SessionContract } from '#modules/logind-idle/types';

export const CC_GRID_COLS = 8;
export type CcTileSpan = 1 | 2 | 4 | 6 | 8;

export interface CcTileItem {
	id: string;
	span: CcTileSpan;
}

export interface CcConfig {
	tiles: string[];
	catalog: string[];
	defaultSpans: Record<string, CcTileSpan>;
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
	'clipboard',
	'wallpaper',
	'dark-mode',
	'night-light',
	'keep-awake',
	'dnd',
	'display-profiles'
];

/** Built-in virtual Control Center tiles rendered directly without requiring a separate module registration. */
const VIRTUAL_CC_TILES = new Set(['dnd', 'display-profiles', 'a11y']);

/** Optional tiles kept ready in the Edit Mode "Add Tile" catalog without cluttering the default grid. */
export const DEFAULT_CC_CATALOG_EXTRAS: readonly string[] = ['vpn', 'bg-apps'];

const BUILTIN_DEFAULT_SPANS: Record<string, CcTileSpan> = {
	displays: 4,
	brightness: 4,
	'display-profiles': 4,
	audio: 4,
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
	media: 8,
	hardware: 4
};

const VALID_SPANS: readonly CcTileSpan[] = [1, 2, 4, 6, 8];

export function snapCcSpan(raw: number, allowed: readonly CcTileSpan[] = VALID_SPANS): CcTileSpan {
	const list = allowed.length > 0 ? allowed : VALID_SPANS;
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

/**
 * Portrait-safe responsive Control Center grid width clamp:
 * `Math.min(maxWidth, viewportWidth - 24)` with a safe 280px lower floor.
 */
export function computeResponsiveGridWidth(viewportWidth: number, maxWidth = 468): number {
	const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
	return Math.max(280, Math.min(maxWidth, Math.floor(vw - 24)));
}

function parseTileEntry(entry: unknown): { id: string; span?: CcTileSpan } | null {
	if (typeof entry === 'string') {
		const clean = entry.trim();
		return clean ? { id: clean } : null;
	}
	if (entry && typeof entry === 'object') {
		const obj = entry as { id?: unknown; value?: unknown; span?: unknown };
		const rawId = typeof obj.id === 'string' ? obj.id : typeof obj.value === 'string' ? obj.value : '';
		const clean = rawId.trim();
		if (!clean) return null;
		const span =
			typeof obj.span === 'number' && Number.isFinite(obj.span)
				? snapCcSpan(obj.span)
				: undefined;
		return { id: clean, span };
	}
	return null;
}

export function parseCcConfig(rawInput: Record<string, unknown> = {}): CcConfig {
	const raw = rawInput ?? {};
	const defaultSpans: Record<string, CcTileSpan> = {};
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
	}

	const rawMaxW = Number(raw.maxWidth ?? raw['max-width']);
	const maxWidth = Number.isFinite(rawMaxW) ? Math.max(320, Math.min(640, rawMaxW)) : 468;

	return { tiles, catalog, defaultSpans, maxWidth };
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

const ccStore = new JsonStore<PersistedCcState>({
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

export class CcGridStore {
	config = $state<CcConfig>(parseCcConfig({}));
	items = $state<CcTileItem[]>([]);
	removedIds = $state<string[]>([]);
	pinnedToBar = $state<string[]>([]);
	editMode = $state(false);
	selectedId = $state<string | null>(null);
	subpageStack = $state<string[]>([]);
	isOpen = $state(false);
	lastToast = $state<{ id: number; title: string; canUndo: boolean } | null>(null);

	#undoStack = $state<CcUndoSnapshot[]>([]);
	#toastSeq = 0;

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
				if (mod.surfaces?.tile && !seen.has(mod.id)) {
					seen.add(mod.id);
					out.push(mod.id);
				}
			}
		}
		return out;
	});

	/** Active tile items currently visible in the 8-column grid. */
	activeItems = $derived.by<CcTileItem[]>(() => {
		const allowed = new Set(this.activeConfiguredIds);
		return this.items.filter((item) => allowed.has(item.id));
	});

	/** Packed 8-column grid coordinates for active tiles. */
	placed = $derived<PlacedGridItem<string>[]>(placeGridItems(this.activeItems, CC_GRID_COLS));

	/** Active tile modules not currently on the grid and available in the Add Tile page. */
	availableToAdd = $derived.by<string[]>(() => {
		const visible = new Set(this.activeItems.map((i) => i.id));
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

	getAllowedSpans(id: string): readonly CcTileSpan[] {
		if (id === 'displays' || id === 'brightness') return [2, 4, 6, 8];
		return VALID_SPANS;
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

		const persisted = ccStore.current;
		this.pinnedToBar = Array.isArray(persisted?.pinnedToBar) ? [...persisted.pinnedToBar] : [];
		this.removedIds = Array.isArray(persisted?.removedIds)
			? persisted.removedIds.filter((x): x is string => typeof x === 'string')
			: [];
		this.items = this.#reconcileItems(persisted?.items, this.removedIds);
		this.#undoStack = [];
	}

	teardown(): void {
		this.editMode = false;
		this.selectedId = null;
		this.subpageStack = [];
		this.isOpen = false;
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

	#reconcileItems(saved: unknown, removedIds: readonly string[]): CcTileItem[] {
		const configured = this.config.tiles;
		const allowedSet = new Set<string>([...configured, ...this.config.catalog]);
		if (this.ctx) {
			for (const mod of this.ctx.getActiveModules()) {
				if (mod.surfaces?.tile) allowedSet.add(mod.id);
			}
		}
		const removedSet = new Set(removedIds);
		const out: CcTileItem[] = [];
		const seen = new Set<string>();

		if (Array.isArray(saved)) {
			for (const entry of saved) {
				if (!entry || typeof entry !== 'object') continue;
				const id = (entry as { id?: unknown }).id;
				if (typeof id !== 'string' || !allowedSet.has(id) || seen.has(id)) continue;
				seen.add(id);
				const rawSpan = Number((entry as { span?: unknown }).span);
				out.push({
					id,
					span: Number.isFinite(rawSpan)
						? snapCcSpan(rawSpan, this.getAllowedSpans(id))
						: this.getDefaultSpan(id)
				});
			}
		}

		for (const id of configured) {
			if (!seen.has(id) && !removedSet.has(id)) {
				seen.add(id);
				out.push({ id, span: this.getDefaultSpan(id) });
			}
		}

		return out;
	}

	#persist(): void {
		ccStore.set({
			items: this.items.map((i) => ({ ...i })),
			pinnedToBar: [...this.pinnedToBar],
			removedIds: [...this.removedIds]
		});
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
		if (this.activeItems.length <= 1) return false;
		const exists = this.items.some((i) => i.id === id);
		if (!exists) return false;
		this.#pushUndo();
		this.items = this.items.filter((i) => i.id !== id);
		if (!this.removedIds.includes(id)) {
			this.removedIds = [...this.removedIds, id];
		}
		if (this.selectedId === id) this.selectedId = null;
		this.#persist();
		const label = this.resolveModuleHandle(id)?.def.meta?.label ?? id;
		this.#showToast(`Removed ${label}`, true);
		return true;
	}

	addTile(id: string): boolean {
		if (this.items.some((i) => i.id === id)) return false;
		this.#pushUndo();
		this.items = [...this.items, { id, span: this.getDefaultSpan(id) }];
		if (this.removedIds.includes(id)) {
			this.removedIds = this.removedIds.filter((x) => x !== id);
		}
		this.#persist();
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
		const label = this.resolveModuleHandle(id)?.def.meta?.label ?? id;
		this.#showToast(`Pinned ${label} to bar`, false);
	}

	unpinFromBar(id: string): void {
		this.pinnedToBar = this.pinnedToBar.filter((x) => x !== id);
		this.#persist();
		this.ctx?.emit('bar:unpin-submodule', { id });
		const label = this.resolveModuleHandle(id)?.def.meta?.label ?? id;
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
		this.#persist();
		this.lastToast = null;
		return true;
	}

	reset(): void {
		this.#pushUndo();
		this.items = this.config.tiles.map((id) => ({
			id,
			span: this.getDefaultSpan(id)
		}));
		this.removedIds = [];
		this.selectedId = null;
		this.#persist();
		this.#showToast('Control Center layout reset', true);
	}
}

export const ccGrid = new CcGridStore();
