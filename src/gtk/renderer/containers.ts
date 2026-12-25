/**
 * GTK4 & Libadwaita container adapters.
 *
 * Translates shadow-tree child insertions, removals, and sibling reorderings
 * into the exact native GTK4 / Adwaita container API calls.
 */

import { getGI } from '../runtime/gi.js';
import {
	findPrevAttachedWidget,
	findWidgetIndex,
	type GtkChildNode,
	type GtkElementNode
} from './nodes.js';
import type { GtkWidgetLike } from './types.js';

function isInstanceOf(obj: any, ctor: any): boolean {
	if (!obj || !ctor) return false;
	try {
		return obj instanceof ctor;
	} catch {
		return false;
	}
}

function getSlot(childNode: GtkChildNode): string | null {
	return childNode.nodeType === 'element' ? childNode.slot : null;
}

/**
 * Counts preceding realized element children that match the same slot (or have no slot).
 */
function findElementPosition(parentNode: GtkElementNode, target: GtkChildNode): number {
	let idx = 0;
	let cur = parentNode.firstChild;
	while (cur !== null && cur !== target) {
		if (cur.nodeType === 'element' || (cur.nodeType === 'text' && cur.widget)) {
			idx++;
		}
		cur = cur.nextSibling;
	}
	return idx;
}

/**
 * Attaches `childWidget` to `parentNode.widget` according to `parentNode.containerKind`.
 */
export function attachChildWidget(
	parentNode: GtkElementNode,
	childNode: GtkChildNode,
	childWidget: GtkWidgetLike
): void {
	const parent = parentNode.widget;
	const kind = parentNode.containerKind;
	const slot = getSlot(childNode);

	// Popover attached to any non-MenuButton/SplitButton widget (or `type="context"` on MenuButton/SplitButton)
	// uses GTK4's `popover.set_parent(parent)` directly (enables right-click context menus anywhere!).
	const isPopoverChild =
		childNode.nodeType === 'element' &&
		(childNode.tag === 'popover' || childNode.tag === 'popovermenu' || childNode.tag === 'popover-menu');
	if (isPopoverChild && kind !== 'root' && (kind !== 'menubutton' || slot === 'context')) {
		if (typeof childWidget.set_parent === 'function' && childWidget.get_parent?.() !== parent) {
			childWidget.set_parent(parent);
		}
		return;
	}

	switch (kind) {
		case 'root': {
			// Virtual root: top-level Gtk.Window / Adw.Window children
			if (parentNode.app && typeof childWidget.set_application === 'function') {
				if (!childWidget.application) {
					childWidget.set_application(parentNode.app);
				}
			}
			// Auto-present top-level windows unless user explicitly set visible={false}
			// Guard in_destruction() to prevent Wayland Error 71 ("window shown after destroyed").
			const explicitVisible =
				childNode.nodeType === 'element' ? childNode.explicitVisible : undefined;
			const destroying =
				typeof childWidget.in_destruction === 'function' && Boolean(childWidget.in_destruction());
			if (!destroying && explicitVisible !== false && typeof childWidget.present === 'function') {
				childWidget.present();
			}
			return;
		}

		case 'box': {
			const prev = findPrevAttachedWidget(childNode);
			if (typeof parent.insert_child_after === 'function') {
				parent.insert_child_after(childWidget, prev);
			} else if (typeof parent.append === 'function') {
				parent.append(childWidget);
			}
			return;
		}

		case 'single': {
			if (typeof parent.set_child === 'function') {
				parent.set_child(childWidget);
			}
			return;
		}

		case 'window': {
			if (slot === 'titlebar' && typeof parent.set_titlebar === 'function') {
				parent.set_titlebar(childWidget);
			} else if (typeof parent.set_child === 'function') {
				parent.set_child(childWidget);
			}
			return;
		}

		case 'adw-window': {
			// Adw.Window / Adw.ApplicationWindow MUST use set_content(), NOT set_child()!
			if (typeof parent.set_content === 'function') {
				parent.set_content(childWidget);
			} else if (typeof parent.set_child === 'function') {
				parent.set_child(childWidget);
			}
			return;
		}

		case 'centerbox': {
			if (slot === 'start') {
				parent.set_start_widget(childWidget);
			} else if (slot === 'center') {
				parent.set_center_widget(childWidget);
			} else if (slot === 'end') {
				parent.set_end_widget(childWidget);
			} else {
				const pos = findElementPosition(parentNode, childNode);
				if (pos === 0) parent.set_start_widget(childWidget);
				else if (pos === 1) parent.set_center_widget(childWidget);
				else parent.set_end_widget(childWidget);
			}
			return;
		}

		case 'paned': {
			if (slot === 'start') {
				parent.set_start_child(childWidget);
			} else if (slot === 'end') {
				parent.set_end_child(childWidget);
			} else {
				const pos = findElementPosition(parentNode, childNode);
				if (pos === 0) parent.set_start_child(childWidget);
				else parent.set_end_child(childWidget);
			}
			return;
		}

		case 'headerbar': {
			if (slot === 'title') {
				parent.set_title_widget(childWidget);
			} else if (slot === 'end') {
				parent.pack_end(childWidget);
			} else {
				parent.pack_start(childWidget);
			}
			return;
		}

		case 'actionbar': {
			if (slot === 'center') {
				parent.set_center_widget(childWidget);
			} else if (slot === 'end') {
				parent.pack_end(childWidget);
			} else {
				parent.pack_start(childWidget);
			}
			return;
		}

		case 'grid': {
			const meta = childNode.nodeType === 'element' ? childNode.grid : {};
			const pos = findElementPosition(parentNode, childNode);
			const col = meta.col ?? pos;
			const row = meta.row ?? 0;
			const colspan = meta.colspan ?? 1;
			const rowspan = meta.rowspan ?? 1;
			parent.attach(childWidget, col, row, colspan, rowspan);
			return;
		}

		case 'fixed': {
			const pos = childNode.nodeType === 'element' ? childNode.fixed : null;
			parent.put(childWidget, pos?.x ?? 0, pos?.y ?? 0);
			return;
		}

		case 'overlay': {
			if (slot === 'overlay') {
				parent.add_overlay(childWidget);
			} else if (slot === 'child' || !parent.get_child?.()) {
				parent.set_child(childWidget);
			} else {
				parent.add_overlay(childWidget);
			}
			return;
		}

		case 'flowbox':
		case 'listbox': {
			const idx = findWidgetIndex(childNode);
			parent.insert(childWidget, idx);
			return;
		}

		case 'stack': {
			const meta = childNode.nodeType === 'element' ? childNode.stack : {};
			const name = meta.name ?? `page-${findElementPosition(parentNode, childNode)}`;
			if (meta.title && typeof parent.add_titled === 'function') {
				parent.add_titled(childWidget, name, meta.title);
			} else if (typeof parent.add_named === 'function') {
				parent.add_named(childWidget, name);
			} else if (typeof parent.add_child === 'function') {
				parent.add_child(childWidget);
			}
			return;
		}

		case 'viewstack': {
			const meta = childNode.nodeType === 'element' ? childNode.stack : {};
			const name = meta.name ?? `page-${findElementPosition(parentNode, childNode)}`;
			if (meta.title && meta.iconName && typeof parent.add_titled_with_icon === 'function') {
				parent.add_titled_with_icon(childWidget, name, meta.title, meta.iconName);
			} else if (meta.title && typeof parent.add_titled === 'function') {
				parent.add_titled(childWidget, name, meta.title);
			} else if (typeof parent.add_named === 'function') {
				parent.add_named(childWidget, name);
			} else if (typeof parent.add === 'function') {
				parent.add(childWidget);
			}
			return;
		}

		case 'notebook': {
			const Gtk = getGI('Gtk', '4.0');
			const meta = childNode.nodeType === 'element' ? childNode.notebook : {};
			const title = meta.title ?? `Tab ${findWidgetIndex(childNode) + 1}`;
			const tabLabel = Gtk ? new Gtk.Label({ label: title }) : { label: title };
			const idx = findWidgetIndex(childNode);
			if (typeof parent.insert_page === 'function') {
				parent.insert_page(childWidget, tabLabel, idx);
			} else if (typeof parent.append_page === 'function') {
				parent.append_page(childWidget, tabLabel);
			}
			return;
		}

		case 'menubutton': {
			const Gtk = getGI('Gtk', '4.0');
			if (
				slot === 'popover' ||
				(Gtk?.Popover && isInstanceOf(childWidget, Gtk.Popover)) ||
				(childNode.nodeType === 'element' &&
					(childNode.tag === 'popover' ||
						childNode.tag === 'popovermenu' ||
						childNode.tag === 'popover-menu'))
			) {
				parent.set_popover(childWidget);
			} else if (typeof parent.set_child === 'function') {
				parent.set_child(childWidget);
			}
			return;
		}

		case 'popovermenu': {
			// Gtk.PopoverMenu uses add_child(widget, id) for custom menu widgets instead of set_child()
			const customId =
				slot ??
				(childNode.nodeType === 'element'
					? (childNode.getAttr('id') ?? childNode.getAttr('name'))
					: null) ??
				childWidget.get_name?.() ??
				`child-${findElementPosition(parentNode, childNode)}`;
			if (typeof parent.add_child === 'function') {
				parent.add_child(childWidget, String(customId));
			}
			return;
		}

		case 'bottom-sheet': {
			// Adw.BottomSheet supports `type="sheet"` (set_sheet), `type="bottom-bar"` (set_bottom_bar), default (set_content)
			if (slot === 'sheet' && typeof parent.set_sheet === 'function') {
				parent.set_sheet(childWidget);
			} else if (
				(slot === 'bottom-bar' || slot === 'bottom_bar') &&
				typeof parent.set_bottom_bar === 'function'
			) {
				parent.set_bottom_bar(childWidget);
			} else if (typeof parent.set_content === 'function') {
				parent.set_content(childWidget);
			}
			return;
		}

		case 'expander':
		case 'frame': {
			if (slot === 'label' && typeof parent.set_label_widget === 'function') {
				parent.set_label_widget(childWidget);
			} else if (typeof parent.set_child === 'function') {
				parent.set_child(childWidget);
			}
			return;
		}

		case 'toolbarview': {
			if (slot === 'top' && typeof parent.add_top_bar === 'function') {
				parent.add_top_bar(childWidget);
			} else if (slot === 'bottom' && typeof parent.add_bottom_bar === 'function') {
				parent.add_bottom_bar(childWidget);
			} else if (typeof parent.set_content === 'function') {
				parent.set_content(childWidget);
			}
			return;
		}

		case 'splitview': {
			if (slot === 'sidebar' && typeof parent.set_sidebar === 'function') {
				parent.set_sidebar(childWidget);
			} else if (slot === 'content' && typeof parent.set_content === 'function') {
				parent.set_content(childWidget);
			} else {
				const pos = findElementPosition(parentNode, childNode);
				if (pos === 0 && typeof parent.set_sidebar === 'function') {
					parent.set_sidebar(childWidget);
				} else if (typeof parent.set_content === 'function') {
					parent.set_content(childWidget);
				}
			}
			return;
		}

		case 'preferences-container': {
			// Adw.PreferencesPage, Adw.PreferencesGroup, Adw.Carousel
			if (slot === 'header-suffix' && typeof parent.set_header_suffix === 'function') {
				parent.set_header_suffix(childWidget);
			} else if (typeof parent.add === 'function') {
				parent.add(childWidget);
			} else if (typeof parent.append === 'function') {
				parent.append(childWidget);
			}
			return;
		}

		case 'adw-row': {
			// Adw.ActionRow, Adw.EntryRow, Adw.ExpanderRow, Adw.SwitchRow, etc.
			if (slot === 'prefix' && typeof parent.add_prefix === 'function') {
				parent.add_prefix(childWidget);
			} else if (slot === 'suffix' && typeof parent.add_suffix === 'function') {
				parent.add_suffix(childWidget);
			} else if (slot === 'row' && typeof parent.add_row === 'function') {
				parent.add_row(childWidget);
			} else if (typeof parent.add_row === 'function') {
				parent.add_row(childWidget);
			} else if (typeof parent.add_suffix === 'function') {
				parent.add_suffix(childWidget);
			}
			return;
		}

		case 'text-leaf':
		case 'leaf':
		default: {
			// Graceful fallback if a custom widget exposes append / set_child / add
			if (typeof parent.append === 'function') {
				parent.append(childWidget);
			} else if (typeof parent.set_child === 'function') {
				parent.set_child(childWidget);
			} else if (typeof parent.add === 'function') {
				parent.add(childWidget);
			}
			return;
		}
	}
}

/**
 * Detaches `childWidget` from `parentNode.widget`.
 */
export function detachChildWidget(
	parentNode: GtkElementNode,
	childNode: GtkChildNode,
	childWidget: GtkWidgetLike
): void {
	const parent = parentNode.widget;
	const kind = parentNode.containerKind;
	const slot = getSlot(childNode);

	try {
		const isPopoverChild =
			childNode.nodeType === 'element' &&
			(childNode.tag === 'popover' || childNode.tag === 'popovermenu' || childNode.tag === 'popover-menu');
		if (isPopoverChild && kind !== 'root' && (kind !== 'menubutton' || slot === 'context')) {
			const surfaceless =
				typeof childWidget.get_realized === 'function' &&
				childWidget.get_realized() &&
				typeof childWidget.get_surface === 'function' &&
				childWidget.get_surface() == null;
			if (!surfaceless && typeof childWidget.unparent === 'function' && childWidget.get_parent?.() === parent) {
				childWidget.unparent();
			}
			return;
		}

		switch (kind) {
			case 'root': {
				if (typeof childWidget.in_destruction === 'function' && childWidget.in_destruction()) {
					return;
				}
				const destroyNow = () => {
					if (typeof childWidget.in_destruction === 'function' && childWidget.in_destruction()) {
						return;
					}
					if (typeof childWidget.destroy === 'function') {
						childWidget.destroy();
					} else if (typeof childWidget.close === 'function') {
						childWidget.close();
					}
				};
				if (typeof childWidget.set_visible === 'function') {
					childWidget.set_visible(false);
				} else if (typeof childWidget.hide === 'function') {
					childWidget.hide();
				}
				const GLib = getGI('GLib', '2.0');
				if (typeof GLib?.idle_add === 'function') {
					// sauce-lint-allow core/no-raw-glib-timers: one-shot deferred GtkWindow destroy after unmount (avoids GTK4 crossing-event UAF)
					GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, () => {
						destroyNow();
						return GLib.SOURCE_REMOVE ?? false;
					});
				} else {
					destroyNow();
				}
				return;
			}

			case 'box':
			case 'grid':
			case 'fixed':
			case 'stack':
			case 'viewstack':
			case 'preferences-container': {
				if (parent.in_destruction?.() || childWidget.in_destruction?.()) return;
				if (slot === 'header-suffix' && typeof parent.set_header_suffix === 'function') {
					if (parent.get_header_suffix?.() === childWidget) parent.set_header_suffix(null);
				} else if (typeof parent.remove === 'function') {
					parent.remove(childWidget);
				}
				return;
			}

			case 'flowbox':
			case 'listbox': {
				if (parent.in_destruction?.() || childWidget.in_destruction?.()) return;
				// GTK4 FlowBox/ListBox wraps inserted children inside a FlowBoxChild/ListBoxRow automatically!
				const wrapper = childWidget.get_parent?.();
				if (wrapper && wrapper !== parent && wrapper.get_parent?.() === parent) {
					if (!wrapper.in_destruction?.()) {
						parent.remove(wrapper);
					}
				} else if (typeof parent.remove === 'function') {
					parent.remove(childWidget);
				}
				return;
			}

			case 'single': {
				if (parent.in_destruction?.() || childWidget.in_destruction?.()) return;
				if (parent.get_child?.() === childWidget && typeof parent.set_child === 'function') {
					parent.set_child(null);
				}
				return;
			}

			case 'window': {
				if (parent.in_destruction?.() || childWidget.in_destruction?.()) return;
				if (slot === 'titlebar') {
					if (parent.get_titlebar?.() === childWidget) parent.set_titlebar(null);
				} else if (parent.get_child?.() === childWidget) {
					parent.set_child(null);
				}
				return;
			}

			case 'adw-window': {
				if (parent.in_destruction?.() || childWidget.in_destruction?.()) return;
				if (parent.get_content?.() === childWidget && typeof parent.set_content === 'function') {
					parent.set_content(null);
				}
				return;
			}

			case 'centerbox': {
				if (parent.get_start_widget?.() === childWidget) parent.set_start_widget(null);
				else if (parent.get_center_widget?.() === childWidget) parent.set_center_widget(null);
				else if (parent.get_end_widget?.() === childWidget) parent.set_end_widget(null);
				return;
			}

			case 'paned': {
				if (parent.get_start_child?.() === childWidget) parent.set_start_child(null);
				else if (parent.get_end_child?.() === childWidget) parent.set_end_child(null);
				return;
			}

			case 'headerbar': {
				if (parent.get_title_widget?.() === childWidget) {
					parent.set_title_widget(null);
				} else if (typeof parent.remove === 'function') {
					parent.remove(childWidget);
				}
				return;
			}

			case 'actionbar': {
				if (parent.get_center_widget?.() === childWidget) {
					parent.set_center_widget(null);
				} else if (typeof parent.remove === 'function') {
					parent.remove(childWidget);
				}
				return;
			}

			case 'overlay': {
				if (parent.get_child?.() === childWidget) {
					parent.set_child(null);
				} else if (
					typeof parent.remove_overlay === 'function' &&
					(typeof childWidget.get_parent !== 'function' || childWidget.get_parent() === parent)
				) {
					parent.remove_overlay(childWidget);
				}
				return;
			}

			case 'notebook': {
				const pageNum = parent.page_num?.(childWidget);
				if (typeof pageNum === 'number' && pageNum >= 0) {
					parent.remove_page(pageNum);
				}
				return;
			}

			case 'menubutton': {
				if (parent.get_popover?.() === childWidget) {
					parent.set_popover(null);
				} else if (parent.get_child?.() === childWidget) {
					parent.set_child(null);
				}
				return;
			}

			case 'popovermenu': {
				if (typeof parent.remove_child === 'function' && childWidget.get_parent?.()) {
					parent.remove_child(childWidget);
				}
				return;
			}

			case 'bottom-sheet': {
				if (parent.get_sheet?.() === childWidget && typeof parent.set_sheet === 'function') {
					parent.set_sheet(null);
				} else if (
					parent.get_bottom_bar?.() === childWidget &&
					typeof parent.set_bottom_bar === 'function'
				) {
					parent.set_bottom_bar(null);
				} else if (
					parent.get_content?.() === childWidget &&
					typeof parent.set_content === 'function'
				) {
					parent.set_content(null);
				}
				return;
			}

			case 'expander':
			case 'frame': {
				if (parent.get_label_widget?.() === childWidget) {
					parent.set_label_widget(null);
				} else if (parent.get_child?.() === childWidget) {
					parent.set_child(null);
				}
				return;
			}

			case 'toolbarview': {
				if (parent.get_content?.() === childWidget) {
					parent.set_content(null);
				} else if (typeof parent.remove === 'function') {
					parent.remove(childWidget);
				}
				return;
			}

			case 'splitview': {
				if (parent.get_sidebar?.() === childWidget) parent.set_sidebar(null);
				else if (parent.get_content?.() === childWidget) parent.set_content(null);
				return;
			}

			case 'adw-row': {
				if (typeof parent.remove === 'function') {
					parent.remove(childWidget);
				}
				return;
			}

			default: {
				if (typeof parent.remove === 'function') {
					parent.remove(childWidget);
				} else if (parent.get_child?.() === childWidget && typeof parent.set_child === 'function') {
					parent.set_child(null);
				} else if (typeof childWidget.unparent === 'function') {
					childWidget.unparent();
				}
			}
		}
	} catch {
		// Defensive: widget may already have been unparented during cascade destruction
	}
}

/**
 * Reorders an already-attached child widget within the same parent (used by keyed `{#each}`).
 */
export function reorderChildWidget(
	parentNode: GtkElementNode,
	childNode: GtkChildNode,
	childWidget: GtkWidgetLike
): void {
	const parent = parentNode.widget;
	const kind = parentNode.containerKind;

	if (kind === 'box' && typeof parent.reorder_child_after === 'function') {
		const prev = findPrevAttachedWidget(childNode);
		parent.reorder_child_after(childWidget, prev);
		return;
	}

	if (kind === 'notebook' && typeof parent.reorder_child === 'function') {
		const idx = findWidgetIndex(childNode);
		parent.reorder_child(childWidget, idx);
		return;
	}

	// For containers without an in-place reorder method (FlowBox, ListBox, etc.),
	// detach and re-attach at the new shadow-tree index.
	if (kind === 'flowbox' || kind === 'listbox') {
		detachChildWidget(parentNode, childNode, childWidget);
		attachChildWidget(parentNode, childNode, childWidget);
	}
}
