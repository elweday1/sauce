/**
 * Panels layout store (`src/modules/panels/panels-layout.svelte.ts`).
 *
 * The panel's row is pure data: arbitrary module ids, spacers, and groups (see `panels-layout-ops.ts`).
 * Zero hardcoded widget allowlist — any module providing a `panel-item` slot, a `Glance`, or a
 * `strip`/`pill` surface can be placed here.
 */
import { getStateDir, JsonStore } from '#sys/storage';
import { normalizePanelEntries, PANEL_SPACER, type PanelEntry } from './panels-layout-ops.ts';

export { PANEL_SPACER, type PanelEntry };

export interface PanelInstanceSpec {
	readonly id: string;
	readonly edge: 'top' | 'bottom' | 'left' | 'right';
	readonly surfaceMode: 'islands' | 'continuous';
	readonly height: number;
	readonly marginEdge: number;
	readonly marginSide: number;
	readonly spacing: number;
	readonly reserveSpace: boolean;
	readonly ccGlances: readonly string[];
	readonly items: readonly PanelEntry[];
}

export const DEFAULT_PANEL_ENTRIES: readonly PanelEntry[] = [
	'launcher',
	'media',
	PANEL_SPACER,
	'dock',
	PANEL_SPACER,
	['tray', 'control-center', 'clock', 'notifications']
];

/** Exact top-bar equivalent expressed as a `panels` configuration (minus sunset `workspaces` & `dash`). */
export const TOP_BAR_PANEL_PRESET: PanelInstanceSpec = {
	id: 'top-bar',
	edge: 'top',
	surfaceMode: 'continuous',
	height: 46,
	marginEdge: 1,
	marginSide: 1,
	spacing: 8,
	reserveSpace: true,
	ccGlances: ['wifi', 'audio', 'bluetooth'],
	items: [
		'launcher',
		'media',
		PANEL_SPACER,
		'dock',
		PANEL_SPACER,
		'weather',
		'bg-apps',
		'tray',
		'keyboard',
		'sysmon',
		'battery',
		'control-center',
		['clock', 'notifications'],
		'privacy'
	]
};

export interface PanelsLayout {
	items: PanelEntry[];
}

const defaultLayout = (): PanelsLayout => ({ items: structuredClone([...DEFAULT_PANEL_ENTRIES]) as PanelEntry[] });

export const panelsLayoutStore = new JsonStore<PanelsLayout>({
	path: `${getStateDir('shell')}/panels_layout.json`,
	version: 2,
	defaults: defaultLayout(),
	migrate: () => defaultLayout(),
	debounceMs: 120
});

/** Ids renamed since earlier layouts were saved. */
const RENAMED: Readonly<Record<string, string>> = { time: 'clock', systray: 'tray' };
const rename = (id: string): string => RENAMED[id] ?? id;

const isValidItemId = (id: unknown): id is string =>
	typeof id === 'string' && id.trim().length > 0 && id !== PANEL_SPACER;

/** The saved row, with legacy ids migrated and groups normalised. */
export function panelEntries(): PanelEntry[] {
	const raw = panelsLayoutStore.current?.items;
	if (!Array.isArray(raw)) return defaultLayout().items;
	const clean: PanelEntry[] = raw.flatMap((entry): PanelEntry[] => {
		if (typeof entry === 'string') {
			const id = rename(entry.trim());
			if (!id) return [];
			return [id];
		}
		if (Array.isArray(entry)) {
			const members = entry
				.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
				.map((id) => rename(id.trim()))
				.filter(isValidItemId);
			return [members];
		}
		return [];
	});
	return normalizePanelEntries(clean);
}

export function saveLayout(items: PanelEntry[]): void {
	panelsLayoutStore.set({ items: normalizePanelEntries(items) });
}

export function resetLayout(): void {
	panelsLayoutStore.set(defaultLayout());
}

/** Resolves the owning module id for a panel item id. */
export function itemModuleId(id: string): string {
	return rename(id);
}

/** Module ids referenced by any active panel row (used as the panels host's children). */
export function panelModuleIds(extraRows: ReadonlyArray<readonly PanelEntry[]> = []): string[] {
	const ids = new Set<string>();
	for (const row of [panelEntries(), ...extraRows]) {
		for (const entry of row) {
			for (const id of typeof entry === 'string' ? [entry] : entry) {
				if (id !== PANEL_SPACER) ids.add(itemModuleId(id));
			}
		}
	}
	return [...ids];
}
