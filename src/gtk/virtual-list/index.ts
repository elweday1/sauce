/**
 * Virtualized `Gtk.ListView` recycling adapter (`Gtk.SignalListItemFactory` + `Gtk.StringList`).
 *
 * Renders 10,000+ rows in O(1) memory at native refresh rate by recycling a small pool
 * of visible GTK4 row widgets instead of instantiating every item upfront.
 */

import { getGI } from '../runtime/gi.js';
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
	/** Callback when selection changes (only when `selection: 'single'`). */
	onSelect?: (item: T | null, index: number) => void;
}

interface VirtualListState {
	store: any;
	items: readonly any[];
	options: VirtualListOptions<any>;
	factory: any;
	selectionModel: any;
	boundListItems: Set<any>;
	scope: SignalScope;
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
		let state = stateByView.get(view);

		if (!state) {
			const scope = new SignalScope();
			const store = new Gtk.StringList();
			const factory = new Gtk.SignalListItemFactory();
			const boundListItems = new Set<any>();

			const selectionModel =
				options.selection === 'single' && Gtk.SingleSelection
					? new Gtk.SingleSelection({ model: store })
					: Gtk.NoSelection
						? new Gtk.NoSelection({ model: store })
						: store;

			const dispose = () => {
				if (stateByView.get(view) !== state) return;
				stateByView.delete(view);
				boundListItems.clear();
				scope.dispose();
				try {
					view.set_model?.(null);
					view.set_factory?.(null);
				} catch {
					// View may already be mid-disposal
				}
			};

			state = {
				store,
				items: currentItems,
				options,
				factory,
				selectionModel,
				boundListItems,
				scope,
				pendingTeardown: false,
				dispose
			};
			stateByView.set(view, state);

			scope.connect(factory, 'setup', (_f: any, listItem: any) => {
				const st = stateByView.get(view);
				if (!st) return;
				try {
					const row = st.options.createRow();
					listItem.set_child(row);
				} catch (err) {
					console.error('[svelte-gjs/virtual-list] createRow failed:', err);
				}
			});

			scope.connect(factory, 'bind', (_f: any, listItem: any) => {
				const st = stateByView.get(view);
				if (!st) return;
				st.boundListItems.add(listItem);
				const pos = listItem.get_position?.() ?? -1;
				const row = listItem.get_child?.();
				if (row && pos >= 0 && pos < st.items.length) {
					try {
						st.options.bindRow(row, st.items[pos], pos);
					} catch (err) {
						console.error('[svelte-gjs/virtual-list] bindRow failed:', err);
					}
				}
			});

			scope.connect(factory, 'unbind', (_f: any, listItem: any) => {
				const st = stateByView.get(view);
				if (!st) return;
				st.boundListItems.delete(listItem);
				const row = listItem.get_child?.();
				if (row && st.options.unbindRow) {
					try {
						st.options.unbindRow(row);
					} catch {
						// ignore
					}
				}
			});

			scope.connect(factory, 'teardown', (_f: any, listItem: any) => {
				const st = stateByView.get(view);
				st?.boundListItems.delete(listItem);
				const row = listItem.get_child?.();
				if (row && st?.options.teardownRow) {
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

			if (options.selection === 'single' && typeof selectionModel.connect === 'function') {
				scope.connect(selectionModel, 'notify::selected', () => {
					const st = stateByView.get(view);
					if (!st || !st.options.onSelect) return;
					const idx = selectionModel.get_selected?.() ?? -1;
					const item = idx >= 0 && idx < st.items.length ? st.items[idx] : null;
					st.options.onSelect(item, idx);
				});
			}

			view.set_factory?.(factory);
			view.set_model?.(selectionModel);
		} else {
			state.pendingTeardown = false;
		}

		const prevItems = state.items;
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

		// Re-bind ONLY the currently visible/bound rows whose backing item changed
		const overlapLen = Math.min(oldLen, newLen);
		if (overlapLen > 0 && state.boundListItems.size > 0) {
			for (const listItem of state.boundListItems) {
				const pos = listItem.get_position?.() ?? -1;
				if (pos >= 0 && pos < overlapLen && prevItems[pos] !== currentItems[pos]) {
					const row = listItem.get_child?.();
					if (row) {
						try {
							state.options.bindRow(row, currentItems[pos], pos);
						} catch (err) {
							console.error('[svelte-gjs/virtual-list] bindRow failed:', err);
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
