/**
 * Code-First Composable Top Bar Layout Service (`src/services/bar-layout.svelte.ts`).
 *
 * Philosophy:
 * - Bar structure lives in Svelte code (never bloated KDL/settings forms).
 * - Edit `DEFAULT_BAR_LAYOUT` below for permanent code-level customization, OR toggle
 *   interactive Bar Edit Mode (Launcher right-click -> "Customize Top Bar" or
 *   `shell-ipc call bar edit`) to reorder, move across sections, or hide/show pills.
 * - Interactive tweaks persist cleanly to `~/.local/state/shell/bar_layout.json`.
 */

import { getStateDir, JsonStore } from 'svelte-gjs/storage';

export type BarSection = 'start' | 'center' | 'end';

export type BarWidgetId =
	| 'launcher'
	| 'workspaces'
	| 'media'
	| 'clock'
	| 'recording'
	| 'prayer'
	| 'weather'
	| 'tray'
	| 'keyboardLayout'
	| 'memory'
	| 'notifications'
	| 'battery'
	| 'controlCenter'
	| 'privacy';

export interface BarWidgetMeta {
	id: BarWidgetId;
	label: string;
	icon: string;
	defaultSection: BarSection;
}

export interface BarLayoutState {
	start: BarWidgetId[];
	center: BarWidgetId[];
	end: BarWidgetId[];
	hidden: BarWidgetId[];
}

export const BAR_WIDGET_CATALOG: readonly BarWidgetMeta[] = [
	{ id: 'launcher', label: 'Launcher', icon: 'apps', defaultSection: 'start' },
	{ id: 'workspaces', label: 'Workspaces & Windows', icon: 'view_carousel', defaultSection: 'start' },
	{ id: 'media', label: 'Media', icon: 'music_note', defaultSection: 'start' },
	{ id: 'clock', label: 'Clock', icon: 'schedule', defaultSection: 'center' },
	{ id: 'recording', label: 'Recording', icon: 'radio_button_checked', defaultSection: 'end' },
	{ id: 'prayer', label: 'Prayer', icon: 'mosque', defaultSection: 'end' },
	{ id: 'weather', label: 'Weather', icon: 'partly_cloudy_day', defaultSection: 'end' },
	{ id: 'tray', label: 'Tray', icon: 'dock_to_bottom', defaultSection: 'end' },
	{ id: 'keyboardLayout', label: 'Keyboard Layout', icon: 'language', defaultSection: 'end' },
	{ id: 'memory', label: 'Memory', icon: 'memory', defaultSection: 'end' },
	{ id: 'notifications', label: 'Notifications', icon: 'notifications', defaultSection: 'end' },
	{ id: 'battery', label: 'Battery', icon: 'battery_full', defaultSection: 'end' },
	{ id: 'controlCenter', label: 'Control Center', icon: 'tune', defaultSection: 'end' },
	{ id: 'privacy', label: 'Privacy', icon: 'shield', defaultSection: 'end' }
];

const VALID_IDS = new Set<string>(BAR_WIDGET_CATALOG.map((m) => m.id));
const META_BY_ID = new Map<BarWidgetId, BarWidgetMeta>(BAR_WIDGET_CATALOG.map((m) => [m.id, m]));

export const DEFAULT_BAR_LAYOUT: BarLayoutState = {
	start: ['launcher', 'workspaces', 'media'],
	center: ['clock'],
	end: [
		'recording',
		'prayer',
		'weather',
		'tray',
		'keyboardLayout',
		'memory',
		'notifications',
		'battery',
		'controlCenter',
		'privacy'
	],
	hidden: []
};

function cloneLayout(l: BarLayoutState): BarLayoutState {
	return {
		start: [...l.start],
		center: [...l.center],
		end: [...l.end],
		hidden: [...l.hidden]
	};
}

export function sanitizeBarLayout(raw: unknown): BarLayoutState {
	if (!raw || typeof raw !== 'object') return cloneLayout(DEFAULT_BAR_LAYOUT);
	const obj = raw as Partial<Record<keyof BarLayoutState, unknown>>;
	const seen = new Set<BarWidgetId>();
	const pick = (arr: unknown): BarWidgetId[] => {
		if (!Array.isArray(arr)) return [];
		const out: BarWidgetId[] = [];
		for (const v of arr) {
			if (typeof v === 'string' && VALID_IDS.has(v)) {
				const id = v as BarWidgetId;
				if (!seen.has(id)) {
					seen.add(id);
					out.push(id);
				}
			}
		}
		return out;
	};

	const start = pick(obj.start);
	const center = pick(obj.center);
	const end = pick(obj.end);
	const hidden = pick(obj.hidden);

	// Append any newly introduced widgets from catalog to their default section
	for (const meta of BAR_WIDGET_CATALOG) {
		if (!seen.has(meta.id)) {
			seen.add(meta.id);
			if (meta.defaultSection === 'start') start.push(meta.id);
			else if (meta.defaultSection === 'center') center.push(meta.id);
			else end.push(meta.id);
		}
	}

	return { start, center, end, hidden };
}

const barStore = new JsonStore<BarLayoutState>({
	path: `${getStateDir('shell')}/bar_layout.json`,
	defaults: cloneLayout(DEFAULT_BAR_LAYOUT)
});

export class BarLayoutService {
	layout = $state<BarLayoutState>(sanitizeBarLayout(barStore.current));
	editMode = $state(false);
	#undoStack = $state<BarLayoutState[]>([]);

	canUndo = $derived(this.#undoStack.length > 0);
	hiddenWidgets = $derived(
		this.layout.hidden.map((id) => META_BY_ID.get(id)!).filter(Boolean)
	);

	#commit(next: BarLayoutState, pushUndo = true): void {
		if (pushUndo) {
			this.#undoStack = [...this.#undoStack.slice(-19), cloneLayout(this.layout)];
		}
		this.layout = sanitizeBarLayout(next);
		barStore.set(this.layout);
	}

	getMeta(id: BarWidgetId): BarWidgetMeta {
		return META_BY_ID.get(id) ?? { id, label: id, icon: 'widgets', defaultSection: 'end' };
	}

	findSection(id: BarWidgetId): BarSection | null {
		if (this.layout.start.includes(id)) return 'start';
		if (this.layout.center.includes(id)) return 'center';
		if (this.layout.end.includes(id)) return 'end';
		return null;
	}

	toggleEditMode(force?: boolean): boolean {
		this.editMode = force === undefined ? !this.editMode : Boolean(force);
		return this.editMode;
	}

	moveStep(id: BarWidgetId, delta: -1 | 1): boolean {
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

	moveToSection(id: BarWidgetId, targetSection: BarSection, targetIndex?: number): boolean {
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

	hideWidget(id: BarWidgetId): void {
		const next = cloneLayout(this.layout);
		for (const k of ['start', 'center', 'end', 'hidden'] as const) {
			next[k] = next[k].filter((x) => x !== id);
		}
		next.hidden.push(id);
		this.#commit(next);
	}

	showWidget(id: BarWidgetId, section?: BarSection): void {
		const target = section ?? this.getMeta(id).defaultSection;
		this.moveToSection(id, target);
	}

	undo(): boolean {
		if (this.#undoStack.length === 0) return false;
		const prev = this.#undoStack[this.#undoStack.length - 1];
		this.#undoStack = this.#undoStack.slice(0, -1);
		this.#commit(prev, false);
		return true;
	}

	reset(): void {
		this.#commit(cloneLayout(DEFAULT_BAR_LAYOUT));
	}
}

export const barLayout = new BarLayoutService();
