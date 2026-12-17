/**
 * Real GTK4 / GJS implementation of `GtkBackend`.
 */

import { getGI } from '../runtime/gi.js';
import { inlineStyleManager } from '../css/index.js';
import { attachChildWidget, detachChildWidget, reorderChildWidget } from './containers.js';
import { addGtkEventListener } from './events.js';
import { removeGtkProperty, setGtkProperty, syncCssClasses } from './properties.js';
import { resolveWidgetDefinition } from './widgets.js';
import { runWidgetDisposers } from './disposers.js';
import { clearGskSnapshotFunc } from './gsk-surface.js';
import type { GtkChildNode, GtkElementNode } from './nodes.js';
import type { GtkBackend, GtkWidgetLike } from './types.js';

export { registerWidgetDisposer, type WidgetDisposerFn } from './disposers.js';

export const gtkBackend: GtkBackend = {
	createWidget(tag: string) {
		const def = resolveWidgetDefinition(tag);
		if (def.deferrable && !def.setProp && !def.isWindow) {
			return { def, createDeferred: def.create };
		}
		const widget = def.create();
		return { widget, def };
	},

	createTextLabel(text: string): GtkWidgetLike {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.Label) {
			return { _tag: 'label', label: text };
		}
		return new Gtk.Label({ label: text, xalign: 0 });
	},

	setWidgetText(widget: GtkWidgetLike, text: string, mode: 'label' | 'markup' | 'buffer'): void {
		if (mode === 'buffer') {
			const buf = widget.get_buffer?.();
			if (buf) {
				if (buf.text !== text) buf.set_text(text, -1);
			}
			return;
		}
		if (mode === 'markup' && typeof widget.set_markup === 'function') {
			widget.set_markup(text);
			return;
		}
		if (typeof widget.set_label === 'function') {
			widget.set_label(text);
		} else {
			widget.label = text;
		}
	},

	setCssClasses(widget: GtkWidgetLike, classes: string[]): void {
		if (typeof widget.set_css_classes === 'function') {
			widget.set_css_classes(classes);
		} else {
			widget.css_classes = classes;
		}
	},

	setInlineStyle(classId: string, cssDeclarations: string | null): void {
		inlineStyleManager.set(classId, cssDeclarations);
	},

	setWidgetProperty(node: GtkElementNode, key: string, value: any): void {
		setGtkProperty(node, key, value);
	},

	removeWidgetProperty(node: GtkElementNode, key: string): void {
		removeGtkProperty(node, key);
	},

	addWidgetEventListener(
		node: GtkElementNode,
		type: string,
		handler: (...args: any[]) => any,
		options?: any
	): () => void {
		return addGtkEventListener(node, type, handler, options);
	},

	attachChild(parentNode: GtkElementNode, childNode: GtkChildNode, childWidget: GtkWidgetLike): void {
		attachChildWidget(parentNode, childNode, childWidget);
	},

	detachChild(parentNode: GtkElementNode, childNode: GtkChildNode, childWidget: GtkWidgetLike): void {
		detachChildWidget(parentNode, childNode, childWidget);
	},

	reorderChild(parentNode: GtkElementNode, childNode: GtkChildNode, childWidget: GtkWidgetLike): void {
		reorderChildWidget(parentNode, childNode, childWidget);
	},

	disposeWidget(node: GtkElementNode, widget: GtkWidgetLike): void {
		runWidgetDisposers(widget, node);
		clearGskSnapshotFunc(widget);
		// Release DrawingArea Cairo closures to prevent GJS closure/widget reference cycles
		if (typeof widget?.set_draw_func === 'function') {
			try {
				widget.set_draw_func(null);
			} catch {
				// ignore
			}
		}
		inlineStyleManager.applyFastProperties(null, widget);
		if (node.inlineStyleClass) {
			inlineStyleManager.set(node.inlineStyleClass, null);
			node.inlineStyleClass = null;
			syncCssClasses(node);
		}
	}
};
