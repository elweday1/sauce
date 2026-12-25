/**
 * Virtualized `Gtk.ListView` recycling adapter (`Gtk.SignalListItemFactory` + `Gtk.StringList`).
 *
 * Renders 10,000+ rows in O(1) memory at native refresh rate by recycling a small pool
 * of visible GTK4 row widgets instead of instantiating every item upfront.
 */

import { getGI } from '../runtime/gi.js';
import { logGtkError } from '../runtime/log.js';
import { SignalScope } from '../runtime/signal-scope.js';
import { registerWidgetDisposer } from '../renderer/disposers.js';
import type { GtkElementNode } from '../renderer/nodes.js';
import type { GtkAttachment } from '../attachments/index.js';

export interface VirtualListOptions<T> {
	/** Reactive getter returning the current item array (tracked inside Svelte's attach effect!). */
	items: () => readonly T[];
	/** Called once per recycled row slot to construct the GTK4 row widget tree. */
	createRow: () => any;
	/** Called whenever a recycled row slot is bound to an item at `index`. */
	bindRow: (rowWidget: any, item: T, index: number) => void;
	/** Optional cleanup when a row slot is unbound before recycling. */
	unbindRow?: (rowWidget: any) => void;
	/** Optional cleanup when a recycled row widget is permanently torn down. */
	teardownRow?: (rowWidget: any) => void;
	/** Selection mode: `'none'` (default) or `'single'`. */
	selection?: 'none' | 'single';
	/** Optional reactive getter returning the selected index (`-1` for unselected). */
	selectedIndex?: () => number | undefined;
	/** Callback when selection changes (only when `selection: 'single'`). */
	onSelect?: (item: T | null, index: number) => void;
	/** Callback when a row is activated via double-click, Enter, or single-click-activate. */
	onActivate?: (item: T, index: number) => void;
}

export interface ScrollToIndexOptions {
	/** Focus the target item when scrolling (GTK 4.12+ `Gtk.ListScrollFlags.FOCUS`). */
	focus?: boolean;
	/** Select the target item when scrolling (GTK 4.12+ `Gtk.ListScrollFlags.SELECT`). */
	select?: boolean;
}

interface BoundItemRecord {
	pos: number;
	item: any;
}

interface VirtualListState {
	store: any;
	items: readonly any[];
	options: VirtualListOptions<any>;
	factory: any;
	selectionMode: 'none' | 'single';
	selectionModel: any;
	selectionScope: SignalScope;
	boundItems: Map<any, BoundItemRecord>;
	createdRows: Set<any>;
	scope: SignalScope;
	syncingSelection: boolean;
	pendingTeardown: boolean;
	dispose: () => void;
}

/**
 * Module-scoped state keyed per `Gtk.ListView` instance so reactive `items()` updates
 * reuse the existing model, factory, recycled rows, scroll offset, and selection cleanly.
 */
const stateByView = new WeakMap<object, VirtualListState>();

registerWidgetDisposer((widget) => {
	const st = stateByView.get(widget);
	if (st) {
		st.pendingTeardown = false;
		st.dispose();
	}
});

function getListItemPosition(listItem: any): number {
	const pos =
		typeof listItem?.get_position === 'function' ? listItem.get_position() : listItem?.position;
	return typeof pos === 'number' && Number.isFinite(pos) ? pos : -1;
}

function getListItemChild(listItem: any): any {
	return typeof listItem?.get_child === 'function' ? listItem.get_child() : listItem?.child;
}

function createSelectionModel(
	Gtk: any,
	store: any,
	mode: 'none' | 'single',
	allowUnselect: boolean
): any {
	if (mode === 'single' && Gtk.SingleSelection) {
		const model = new Gtk.SingleSelection(
			allowUnselect ? { model: store, can_unselect: true, autoselect: false } : { model: store }
		);
		if (allowUnselect) {
			try {
				model.set_autoselect?.(false);
				model.set_can_unselect?.(true);
			} catch {
				// Ignore mocks without setter methods
			}
		}
		return model;
	}
	return Gtk.NoSelection ? new Gtk.NoSelection({ model: store }) : store;
}

function wireSelectionSignals(
	view: any,
	selectionModel: any,
	mode: 'none' | 'single',
	selectionScope: SignalScope
): void {
	if (mode !== 'single' || typeof selectionModel?.connect !== 'function') return;
	selectionScope.connect(selectionModel, 'notify::selected', () => {
		const st = stateByView.get(view);
		if (!st || st.syncingSelection || !st.options.onSelect) return;
		const rawIdx =
			typeof selectionModel.get_selected === 'function'
				? selectionModel.get_selected()
				: selectionModel.selected;
		const idx =
			typeof rawIdx === 'number' &&
			Number.isFinite(rawIdx) &&
			rawIdx >= 0 &&
			rawIdx < st.items.length
				? rawIdx
				: -1;
		const item = idx >= 0 ? st.items[idx] : null;
		st.options.onSelect(item, idx);
	});
}

/**
 * Scrolls a `Gtk.ListView` (or its shadow `GtkElementNode`) to `index`.
 * Uses GTK 4.12+ `Gtk.ListView.scroll_to()` when available and falls back safely to
 * proportional `Gtk.Adjustment` scrolling on older GTK4 builds or headless mocks.
 */
export function scrollToIndex(
	viewOrNode: any,
	index: number,
	options?: ScrollToIndexOptions
): void {
	const view: any = viewOrNode?.widget ?? viewOrNode;
	if (!view || typeof index !== 'number' || !Number.isFinite(index)) return;

	const st = stateByView.get(view);
	const modelCount = st
		? st.items.length
		: (view.get_model?.()?.get_n_items?.() ?? -1);
	if (modelCount === 0) return;

	const clamped =
		modelCount > 0
			? Math.max(0, Math.min(modelCount - 1, Math.floor(index)))
			: Math.max(0, Math.floor(index));

	if (typeof view.scroll_to === 'function') {
		const Gtk = getGI('Gtk', '4.0');
		const LS = Gtk?.ListScrollFlags;
		let flags = LS?.NONE ?? 0;
		if (options?.focus) flags |= LS?.FOCUS ?? 1;
		if (options?.select) flags |= LS?.SELECT ?? 2;
		try {
			view.scroll_to(clamped, flags, null);
			return;
		} catch {
			// Fall through to adjustment-based fallback
		}
	}

	try {
		const vadj =
			view.get_vadjustment?.() ??
			view.get_parent?.()?.get_vadjustment?.() ??
			null;
		if (!vadj || typeof vadj.set_value !== 'function') return;
		const total = modelCount > 0 ? modelCount : 0;
		if (total <= 0) return;

		const lower = Number(vadj.get_lower?.() ?? 0);
		const upper = Number(vadj.get_upper?.() ?? 0);
		const pageSize = Number(vadj.get_page_size?.() ?? 0);
		if (!Number.isFinite(upper) || !Number.isFinite(lower) || upper <= lower) return;

		const rowHeight = (upper - lower) / total;
		const targetTop = lower + clamped * rowHeight;
		const targetBottom = targetTop + rowHeight;
		const cur = Number(vadj.get_value?.() ?? lower);
		const maxVal = Math.max(lower, upper - pageSize);

		if (pageSize > 0) {
			if (targetTop < cur) {
				vadj.set_value(Math.max(lower, targetTop));
			} else if (targetBottom > cur + pageSize) {
				vadj.set_value(Math.min(maxVal, targetBottom - pageSize));
			}
		} else {
			vadj.set_value(Math.min(maxVal, Math.max(lower, targetTop)));
		}
	} catch {
		// Ignore safely in headless mock environments without scroll adjustments
	}
}

/**
 * Svelte 5 `{@attach virtualList({...})}` attachment for `<listview>`.
 *
 * ```svelte
 * <scrolledwindow vexpand>
 *   <listview {@attach virtualList({
 *     items: () => packages,
 *     createRow: () => new Gtk.Label({ xalign: 0 }),
 *     bindRow: (lbl, pkg) => lbl.set_label(pkg.name)
 *   })} />
 * </scrolledwindow>
 * ```
 */
export function virtualList<T>(options: VirtualListOptions<T>): GtkAttachment {
	return (node: GtkElementNode) => {
		const view: any = node?.widget ?? node;
		if (!view) return;

		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.SignalListItemFactory || !Gtk?.StringList) return;

		const currentItems = options.items() ?? [];
		const nextSelectionMode: 'none' | 'single' = options.selection === 'single' ? 'single' : 'none';
		const hasSelectedIndexGetter = typeof options.selectedIndex === 'function';
		let state = stateByView.get(view);

		if (!state) {
			const scope = new SignalScope();
			const selectionScope = new SignalScope();
			const store = new Gtk.StringList();
			const factory = new Gtk.SignalListItemFactory();
			const boundItems = new Map<any, BoundItemRecord>();
			const createdRows = new Set<any>();
			const selectionModel = createSelectionModel(
				Gtk,
				store,
				nextSelectionMode,
				hasSelectedIndexGetter
			);

			const dispose = () => {
				const st = state;
				if (!st || stateByView.get(view) !== st) return;
				// Detach model & factory first while `state` and `scope` remain live so GTK4
				// emits `unbind` and `teardown` cleanly on every pooled GtkListItem.
				try {
					view.set_model?.(null);
					view.set_factory?.(null);
				} catch {
					// View may already be mid-disposal
				}
				// Ensure teardownRow runs for any live row slots even if the view/mock
				// was disposed without emitting SignalListItemFactory::teardown.
				if (st.createdRows.size > 0) {
					for (const row of Array.from(st.createdRows)) {
						st.createdRows.delete(row);
						if (st.options.teardownRow) {
							try {
								st.options.teardownRow(row);
							} catch {
								// ignore
							}
						}
					}
				}
				stateByView.delete(view);
				boundItems.clear();
				selectionScope.dispose();
				scope.dispose();
			};

			state = {
				store,
				items: currentItems,
				options,
				factory,
				selectionMode: nextSelectionMode,
				selectionModel,
				selectionScope,
				boundItems,
				createdRows,
				scope,
				syncingSelection: false,
				pendingTeardown: false,
				dispose
			};
			stateByView.set(view, state);

			scope.connect(factory, 'setup', (_f: any, listItem: any) => {
				const st = stateByView.get(view);
				if (!st) return;
				try {
					const row = st.options.createRow();
					if (row) {
						st.createdRows.add(row);
					}
					listItem.set_child?.(row);
				} catch (err) {
					logGtkError('svelte-gjs/virtual-list', 'createRow failed:', err);
				}
			});

			scope.connect(factory, 'bind', (_f: any, listItem: any) => {
				const st = stateByView.get(view);
				if (!st) return;
				const pos = getListItemPosition(listItem);
				const row = getListItemChild(listItem);
				if (row && pos >= 0 && pos < st.items.length) {
					const item = st.items[pos];
					st.boundItems.set(listItem, { pos, item });
					try {
						st.options.bindRow(row, item, pos);
					} catch (err) {
						logGtkError('svelte-gjs/virtual-list', 'bindRow failed:', err);
					}
				}
			});

			scope.connect(factory, 'unbind', (_f: any, listItem: any) => {
				const st = stateByView.get(view);
				if (!st) return;
				st.boundItems.delete(listItem);
				const row = getListItemChild(listItem);
				if (row && st.options.unbindRow) {
					try {
						st.options.unbindRow(row);
					} catch {
						// ignore
					}
				}
			});

			scope.connect(factory, 'teardown', (_f: any, listItem: any) => {
				const st = stateByView.get(view) ?? state;
				if (!st) return;
				st.boundItems.delete(listItem);
				const row = getListItemChild(listItem);
				if (row && st.createdRows.delete(row) && st.options.teardownRow) {
					try {
						st.options.teardownRow(row);
					} catch {
						// ignore
					}
				}
				try {
					listItem.set_child?.(null);
				} catch {
					// ignore
				}
			});

			wireSelectionSignals(view, selectionModel, nextSelectionMode, selectionScope);

			if (typeof view.connect === 'function') {
				scope.connect(view, 'activate', (_v: any, pos: number) => {
					const st = stateByView.get(view);
					if (!st || !st.options.onActivate) return;
					if (typeof pos === 'number' && Number.isFinite(pos) && pos >= 0 && pos < st.items.length) {
						st.options.onActivate(st.items[pos], pos);
					}
				});
			}

			view.set_factory?.(factory);
			view.set_model?.(selectionModel);
		} else {
			state.pendingTeardown = false;
			if (state.selectionMode !== nextSelectionMode) {
				state.selectionScope.dispose();
				state.selectionScope = new SignalScope();
				state.selectionMode = nextSelectionMode;
				state.selectionModel = createSelectionModel(
					Gtk,
					state.store,
					nextSelectionMode,
					hasSelectedIndexGetter
				);
				wireSelectionSignals(view, state.selectionModel, nextSelectionMode, state.selectionScope);
				view.set_model?.(state.selectionModel);
			}
		}

		state.options = options;
		state.items = currentItems;

		// Minimal tail add/remove diffing: preserves existing row widgets, scroll offset, & selection!
		const oldLen = state.store.get_n_items?.() ?? 0;
		const newLen = currentItems.length;

		if (newLen > oldLen) {
			const added: string[] = new Array(newLen - oldLen);
			for (let i = oldLen; i < newLen; i++) {
				added[i - oldLen] = String(i);
			}
			if (typeof state.store.splice === 'function') {
				state.store.splice(oldLen, 0, added);
			} else {
				for (const k of added) state.store.append?.(k);
			}
		} else if (newLen < oldLen) {
			if (typeof state.store.splice === 'function') {
				state.store.splice(newLen, oldLen - newLen, []);
			} else {
				for (let i = oldLen - 1; i >= newLen; i--) {
					state.store.remove?.(i);
				}
			}
		}

		// Sync reactive selectedIndex if provided (in `'single'` selection mode)
		if (state.selectionMode === 'single' && options.selectedIndex) {
			const rawSelected = options.selectedIndex();
			if (rawSelected !== undefined) {
				const invalidPos = Gtk.INVALID_LIST_POSITION ?? -1;
				const desired =
					typeof rawSelected === 'number' &&
					Number.isFinite(rawSelected) &&
					rawSelected >= 0 &&
					rawSelected < newLen
						? Math.floor(rawSelected)
						: invalidPos;
				const curSelected =
					typeof state.selectionModel.get_selected === 'function'
						? state.selectionModel.get_selected()
						: state.selectionModel.selected;
				if (curSelected !== desired) {
					state.syncingSelection = true;
					try {
						if (typeof state.selectionModel.set_selected === 'function') {
							state.selectionModel.set_selected(desired);
						} else {
							state.selectionModel.selected = desired;
						}
					} finally {
						state.syncingSelection = false;
					}
				}
			}
		}

		// Re-bind ONLY the currently visible/bound rows whose backing item or position changed
		if (newLen > 0 && state.boundItems.size > 0) {
			for (const [listItem, prevBound] of state.boundItems.entries()) {
				const pos = getListItemPosition(listItem);
				if (pos >= 0 && pos < newLen) {
					const nextItem = currentItems[pos];
					if (prevBound.pos !== pos || !Object.is(prevBound.item, nextItem)) {
						const row = getListItemChild(listItem);
						prevBound.pos = pos;
						prevBound.item = nextItem;
						if (row) {
							try {
								state.options.bindRow(row, nextItem, pos);
							} catch (err) {
								logGtkError('svelte-gjs/virtual-list', 'bindRow failed:', err);
							}
						}
					}
				}
			}
		}

		// Defer disposal by one microtask so reactive `items()` re-runs clear `pendingTeardown`
		// synchronously while genuine unmount/detach disposes cleanly (non-window widgets lack
		// `GtkWidget::destroy` in GTK4).
		const currentState = state;
		return () => {
			currentState.pendingTeardown = true;
			queueMicrotask(() => {
				if (currentState.pendingTeardown) {
					currentState.dispose();
				}
			});
		};
	};
}
