/**
 * 8-column Control Center customizable grid layout engine:
 * - Audio Output merges Volume slider + Output device selector (`audioOutput`).
 * - Audio Input merges Mic slider + Input device selector (`audioInput`).
 * - Every quick tool (`colorPicker`, `screenshot`, `clipboard`, `wallpaper`) and
 *   quick toggle (`darkMode`, `nightMode`, `idleInhibitor`, `dnd`) is its own
 *   independent resizable tile (default `1/8`, draggable up to `2/8`, `4/8`, `6/8`, `8/8`).
 * - Supports live drag-anchor resizing, live spring-animated reordering, undo & reset.
 * - Automatic persistence to `~/.local/state/shell/control_center.json`.
 */

import { getStateDir, JsonStore } from 'svelte-gjs/storage';
import {
	CC_TOTAL_COLS,
	computeDropIndex,
	placeWidgets,
	type CcSlotSpan,
	type CcWidgetId,
	type CcWidgetItem,
	type DropRect,
	type PlacedCcWidget
} from '../lib/cc-grid-math.js';

export {
	CC_TOTAL_COLS,
	computeDropIndex,
	placeWidgets,
	type CcSlotSpan,
	type CcWidgetId,
	type CcWidgetItem,
	type DropRect,
	type PlacedCcWidget
};

export interface CcWidgetMeta {
	id: CcWidgetId;
	label: string;
	shortLabel: string;
	icon: string;
	defaultSpan: CcSlotSpan;
	allowedSpans: CcSlotSpan[];
}

export const CC_WIDGET_CATALOG: CcWidgetMeta[] = [
	{ id: 'brightness', label: 'Displays & Brightness', shortLabel: 'Display', icon: 'brightness_6', defaultSpan: 8, allowedSpans: [2, 4, 6, 8] },
	{ id: 'audioOutput', label: 'Audio Output', shortLabel: 'Output', icon: 'volume_up', defaultSpan: 4, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'audioInput', label: 'Audio Input', shortLabel: 'Input', icon: 'mic', defaultSpan: 4, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'wifi', label: 'Wi-Fi', shortLabel: 'Wi-Fi', icon: 'wifi', defaultSpan: 4, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'bluetooth', label: 'Bluetooth', shortLabel: 'Bluetooth', icon: 'bluetooth', defaultSpan: 4, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'battery', label: 'Battery', shortLabel: 'Battery', icon: 'battery_full', defaultSpan: 4, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'diskUsage', label: 'Storage', shortLabel: 'Storage', icon: 'hard_drive', defaultSpan: 4, allowedSpans: [1, 2, 4, 6, 8] },
	// Individual Quick Tools (no slider, no expand menu)
	{ id: 'colorPicker', label: 'Color Picker', shortLabel: 'Color', icon: 'colorize', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'screenshot', label: 'Screenshot', shortLabel: 'Capture', icon: 'screenshot_region', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'clipboard', label: 'Clipboard', shortLabel: 'Clip', icon: 'content_paste', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'wallpaper', label: 'Next Wallpaper', shortLabel: 'Wall', icon: 'wallpaper', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	// Individual Quick Toggles (no slider, no expand menu)
	{ id: 'darkMode', label: 'Dark Mode', shortLabel: 'Dark', icon: 'dark_mode', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'nightMode', label: 'Night Mode', shortLabel: 'Night', icon: 'nightlight', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'idleInhibitor', label: 'Keep Awake', shortLabel: 'Awake', icon: 'coffee', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'dnd', label: 'Do Not Disturb', shortLabel: 'DND', icon: 'do_not_disturb_on', defaultSpan: 1, allowedSpans: [1, 2, 4, 6, 8] },
	// Extra optional tiles in Add Widget catalog
	{ id: 'vpn', label: 'VPN', shortLabel: 'VPN', icon: 'vpn_key', defaultSpan: 4, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'airplaneMode', label: 'Airplane Mode', shortLabel: 'Airplane', icon: 'airplanemode_active', defaultSpan: 2, allowedSpans: [1, 2, 4, 6, 8] },
	{ id: 'notepad', label: 'Notepad', shortLabel: 'Notes', icon: 'edit_note', defaultSpan: 2, allowedSpans: [1, 2, 4, 6, 8] }
];

const DEFAULT_LAYOUT: CcWidgetItem[] = [
	{ id: 'brightness', span: 8 },
	{ id: 'audioOutput', span: 4 },
	{ id: 'audioInput', span: 4 },
	{ id: 'wifi', span: 4 },
	{ id: 'bluetooth', span: 4 },
	{ id: 'battery', span: 4 },
	{ id: 'diskUsage', span: 4 },
	{ id: 'colorPicker', span: 1 },
	{ id: 'screenshot', span: 1 },
	{ id: 'clipboard', span: 1 },
	{ id: 'wallpaper', span: 1 },
	{ id: 'darkMode', span: 1 },
	{ id: 'nightMode', span: 1 },
	{ id: 'idleInhibitor', span: 1 },
	{ id: 'dnd', span: 1 }
];

const META_BY_ID = new Map<CcWidgetId, CcWidgetMeta>(CC_WIDGET_CATALOG.map((m) => [m.id, m]));

export function snapAllowedSpan(id: CcWidgetId, raw: number): CcSlotSpan {
	const meta = META_BY_ID.get(id);
	const allowed = meta?.allowedSpans ?? [4, 8];
	let best = allowed[0];
	let bestDiff = Math.abs(raw - best);
	for (const s of allowed) {
		const d = Math.abs(raw - s);
		if (d < bestDiff) {
			best = s;
			bestDiff = d;
		}
	}
	return best;
}

function sanitizeLayoutItems(rawItems: unknown): CcWidgetItem[] {
	if (!Array.isArray(rawItems) || rawItems.length === 0) {
		return DEFAULT_LAYOUT.map((w) => ({ ...w }));
	}
	const valid: CcWidgetItem[] = [];
	const seen = new Set<string>();
	for (const raw of rawItems) {
		if (!raw || typeof raw !== 'object') continue;
		const id = (raw as { id?: CcWidgetId }).id;
		if (!id || !META_BY_ID.has(id) || seen.has(id)) continue;
		seen.add(id);
		valid.push({ id, span: snapAllowedSpan(id, Number((raw as { span?: number }).span) || 1) });
	}
	return valid.length > 0 ? valid : DEFAULT_LAYOUT.map((w) => ({ ...w }));
}

const layoutStore = new JsonStore<CcWidgetItem[]>({
	path: `${getStateDir('shell')}/control_center.json`,
	defaults: DEFAULT_LAYOUT.map((w) => ({ ...w })),
	version: 4,
	migrate(old) {
		// Smoothly migrate legacy `{ version: 4, items: [...] }` envelopes into `JsonStore`
		const rawList = Array.isArray(old) ? old : Array.isArray(old?.items) ? old.items : [];
		return sanitizeLayoutItems(rawList);
	}
});

function loadInitialLayout(): CcWidgetItem[] {
	return sanitizeLayoutItems(layoutStore.current);
}

function persistLayout(items: CcWidgetItem[]): void {
	layoutStore.set(items.map((w) => ({ ...w })));
}

export class CcLayoutService {
	items = $state<CcWidgetItem[]>(loadInitialLayout());
	#undoStack = $state<CcWidgetItem[][]>([]);
	#dragSnapshotBeforeResize: CcWidgetItem[] | null = null;
	#dragSnapshotBeforeMove: CcWidgetItem[] | null = null;

	placed = $derived(placeWidgets(this.items));
	availableToAdd = $derived.by(() => {
		const active = new Set(this.items.map((w) => w.id));
		return CC_WIDGET_CATALOG.filter((meta) => !active.has(meta.id));
	});
	canUndo = $derived(this.#undoStack.length > 0);

	#pushUndo(snapshot?: CcWidgetItem[]): void {
		const snap = (snapshot ?? this.items).map((w) => ({ ...w }));
		this.#undoStack = [...this.#undoStack.slice(-29), snap];
	}

	getAllowedSpans(id: CcWidgetId): CcSlotSpan[] {
		return META_BY_ID.get(id)?.allowedSpans ?? [4, 8];
	}

	beginSpanDrag(): void {
		this.#dragSnapshotBeforeResize = this.items.map((w) => ({ ...w }));
	}

	setSpanLive(id: CcWidgetId, rawSpan: number): CcSlotSpan {
		const nextSpan = snapAllowedSpan(id, rawSpan);
		const cur = this.items.find((w) => w.id === id);
		if (cur && cur.span !== nextSpan) {
			this.items = this.items.map((w) => (w.id === id ? { ...w, span: nextSpan } : w));
		}
		return nextSpan;
	}

	commitSpanDrag(): void {
		if (this.#dragSnapshotBeforeResize) {
			const changed = this.#dragSnapshotBeforeResize.some(
				(prev, i) => this.items[i]?.span !== prev.span || this.items[i]?.id !== prev.id
			);
			if (changed) {
				this.#pushUndo(this.#dragSnapshotBeforeResize);
				persistLayout(this.items);
			}
			this.#dragSnapshotBeforeResize = null;
		}
	}

	setSpan(id: CcWidgetId, span: CcSlotSpan): void {
		const nextSpan = snapAllowedSpan(id, span);
		const cur = this.items.find((w) => w.id === id);
		if (!cur || cur.span === nextSpan) return;
		this.#pushUndo();
		this.items = this.items.map((w) => (w.id === id ? { ...w, span: nextSpan } : w));
		persistLayout(this.items);
	}

	beginMoveDrag(): void {
		this.#dragSnapshotBeforeMove = this.items.map((w) => ({ ...w }));
	}

	moveByIdLive(dragId: CcWidgetId, targetId: CcWidgetId): boolean {
		if (dragId === targetId) return false;
		const fromIdx = this.items.findIndex((w) => w.id === dragId);
		const toIdx = this.items.findIndex((w) => w.id === targetId);
		if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return false;
		const next = [...this.items];
		const [moved] = next.splice(fromIdx, 1);
		next.splice(toIdx, 0, moved);
		this.items = next;
		return true;
	}

	moveToIndexLive(dragId: CcWidgetId, targetIdx: number): boolean {
		const fromIdx = this.items.findIndex((w) => w.id === dragId);
		if (fromIdx < 0) return false;
		const clamped = Math.max(0, Math.min(this.items.length - 1, targetIdx));
		if (fromIdx === clamped) return false;
		const next = [...this.items];
		const [moved] = next.splice(fromIdx, 1);
		next.splice(clamped, 0, moved);
		this.items = next;
		return true;
	}

	cycleSpan(id: CcWidgetId): CcSlotSpan | null {
		const cur = this.items.find((w) => w.id === id);
		if (!cur) return null;
		const allowed = this.getAllowedSpans(id);
		if (allowed.length <= 1) return cur.span;
		const idx = allowed.indexOf(cur.span);
		const next = allowed[(idx + 1) % allowed.length];
		this.setSpan(id, next);
		return next;
	}

	commitMoveDrag(): void {
		if (this.#dragSnapshotBeforeMove) {
			const changed = this.#dragSnapshotBeforeMove.some(
				(prev, i) => this.items[i]?.id !== prev.id || this.items[i]?.span !== prev.span
			);
			if (changed) {
				this.#pushUndo(this.#dragSnapshotBeforeMove);
				persistLayout(this.items);
			}
			this.#dragSnapshotBeforeMove = null;
		}
	}

	moveById(dragId: CcWidgetId, targetId: CcWidgetId): boolean {
		if (dragId === targetId) return false;
		const fromIdx = this.items.findIndex((w) => w.id === dragId);
		const toIdx = this.items.findIndex((w) => w.id === targetId);
		if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return false;
		this.#pushUndo();
		const next = [...this.items];
		const [moved] = next.splice(fromIdx, 1);
		next.splice(toIdx, 0, moved);
		this.items = next;
		persistLayout(this.items);
		return true;
	}

	removeWidget(id: CcWidgetId): void {
		if (this.items.length <= 1) return;
		this.#pushUndo();
		this.items = this.items.filter((w) => w.id !== id);
		persistLayout(this.items);
	}

	addWidget(id: CcWidgetId): void {
		if (this.items.some((w) => w.id === id)) return;
		const meta = META_BY_ID.get(id);
		this.#pushUndo();
		this.items = [...this.items, { id, span: meta?.defaultSpan ?? 4 }];
		persistLayout(this.items);
	}

	undo(): void {
		if (this.#undoStack.length === 0) return;
		const prev = this.#undoStack[this.#undoStack.length - 1];
		this.#undoStack = this.#undoStack.slice(0, -1);
		this.items = prev;
		persistLayout(this.items);
	}

	reset(): void {
		this.#pushUndo();
		this.items = DEFAULT_LAYOUT.map((w) => ({ ...w }));
		persistLayout(this.items);
	}
}

export const ccLayout = new CcLayoutService();
