/**
 * Svelte 5 Custom Renderer (`svelte/renderer`) for GJS + GTK4 + Libadwaita + Astal.
 *
 * Implements the full `Renderer` specification with:
 * - Doubly-linked shadow tree for O(1) traversal and comment/whitespace anchor accuracy
 * - Fragment flattening and in-place node reordering (keyed `{#each}`)
 * - Smart text node handling (widget `.label` sync vs lazy container `Gtk.Label`)
 * - Leak-free recursive teardown of GObject signals, EventControllers, inline CSS, and setup hooks
 */

import '../runtime/polyfills.js';
import { createRenderer } from 'svelte/renderer';
import { gtkBackend } from './gtk-backend.js';
import { syncDefaultInteractiveCursor } from './properties.js';
import {
	collectChildText,
	GtkCommentNode,
	GtkElementNode,
	GtkFragmentNode,
	GtkTextNode,
	hasElementChild,
	linkShadowNode,
	unlinkShadowNode,
	type GtkAnyNode,
	type GtkChildNode,
	type GtkParentNode
} from './nodes.js';
import type { ContainerKind, GtkBackend, GtkWidgetLike, WidgetDefinition } from './types.js';

let activeBackend: GtkBackend = gtkBackend;

/**
 * Replaces the active GTK backend (used by headless unit tests to swap in a mock backend).
 */
export function setBackend(backend: GtkBackend): void {
	activeBackend = backend;
}

/**
 * Restores the default real GTK4/GJS backend.
 */
export function resetBackend(): void {
	activeBackend = gtkBackend;
}

export function getBackend(): GtkBackend {
	return activeBackend;
}

/**
 * Creates a virtual root element node wrapping a `Gtk.Application` (for top-level `<window>`s)
 * or an existing GTK container widget (for mounting inside an existing widget).
 */
export function createRootNode(options?: {
	widget?: GtkWidgetLike;
	container?: ContainerKind;
	app?: any;
}): GtkElementNode {
	const isAppRoot = !options?.widget;
	const container: ContainerKind = options?.container ?? (isAppRoot ? 'root' : 'box');
	const widget = options?.widget ?? { _isVirtualRoot: true };
	const def: WidgetDefinition = {
		create: () => widget,
		container,
		textMode: 'none'
	};
	return new GtkElementNode('#root', widget, def, {
		isRoot: true,
		app: options?.app ?? null
	});
}

function isWhitespaceOnly(text: string): boolean {
	return text.trim().length === 0;
}

/**
 * Syncs direct text children onto a text-accepting widget (e.g. `<label>Hello {name}</label>`,
 * `<button>Click {count}</button>`), unless an explicit `label` attribute or element child overrides it.
 */
function syncElementTextContent(element: GtkElementNode): void {
	const textMode = element.def.textMode;
	if (!textMode || textMode === 'none') return;
	if (element.hasExplicitLabel) return;
	if (hasElementChild(element)) return;

	const raw = collectChildText(element);
	// Preserve inner spaces, trim leading/trailing template indentation newlines cleanly
	const cleaned = raw.replace(/^\s*\n\s*|\s*\n\s*$/g, '');
	activeBackend.setWidgetText(element.widget, cleaned, textMode);
}

/**
 * Recursively tears down signals, controllers, inline CSS, and setup cleanups for a detached subtree.
 */
function teardownSubtree(node: GtkChildNode): void {
	if (node.nodeType === 'element') {
		// Recurse children first
		let cur = node.firstChild;
		while (cur !== null) {
			const next = cur.nextSibling;
			teardownSubtree(cur);
			cur = next;
		}

		// Disconnect all GObject signals & remove Gtk.EventControllers
		for (const binding of [...node.listeners]) {
			try {
				binding.cleanup();
			} catch {
				// ignore
			}
		}
		node.listeners.length = 0;

		// Run setup cleanup if any
		if (node.setupCleanup) {
			const fn = node.setupCleanup;
			node.setupCleanup = null;
			try {
				fn();
			} catch (err) {
				console.error('[svelte-gjs] Error in setup cleanup:', err);
			}
		}

		// Close & unparent GTK4 Popovers cleanly before parent widgets can be GC-finalized
		if (node.tag === 'popover' || node.tag === 'popovermenu' || node.tag === 'popover-menu') {
			try {
				if (node.widget?.get_visible?.() && node.widget?.get_parent?.()) {
					const origPopdown = node.widget.__svelteOrigPopdown;
					if (typeof origPopdown === 'function') {
						origPopdown();
					} else {
						node.widget?.popdown?.();
					}
				}
				if (typeof node.widget?.unparent === 'function' && node.widget?.get_parent?.()) {
					node.widget.unparent();
				}
			} catch {
				// ignore
			}
		}

		// Dispose inline styles / widget resources
		activeBackend.disposeWidget(node, node.widget);
		node.attached = false;
	} else if (node.nodeType === 'text') {
		node.attached = false;
	}
}

/**
 * Inserts a single non-fragment child into `parent` before `anchor`,
 * keeping both the shadow tree and the underlying GTK widget hierarchy synchronized.
 */
function insertSingleNode(
	parent: GtkParentNode,
	node: GtkChildNode,
	anchor: GtkChildNode | null
): void {
	if (node === anchor) return;

	const oldParent = node.parent;
	const isSameParent = oldParent === parent;

	// If moving from a different real GTK parent, detach from the old GTK parent first
	if (oldParent && !isSameParent && oldParent.nodeType === 'element') {
		if (node.nodeType === 'element' && node.attached) {
			activeBackend.detachChild(oldParent, node, node.widget);
			node.attached = false;
		} else if (node.nodeType === 'text' && node.attached && node.widget) {
			activeBackend.detachChild(oldParent, node, node.widget);
			node.attached = false;
		}
	}

	// Update shadow tree links
	if (oldParent) {
		unlinkShadowNode(node);
	}
	linkShadowNode(parent, node, anchor);

	// If old parent was a text-bearing element and we moved a text node out, resync it
	if (oldParent && !isSameParent && oldParent.nodeType === 'element' && node.nodeType === 'text') {
		syncElementTextContent(oldParent);
	}

	// Fragments do not have a real GTK parent yet; GTK attachment happens when the fragment is inserted
	if (parent.nodeType !== 'element') {
		return;
	}

	// Comment nodes exist purely as shadow-tree anchors
	if (node.nodeType === 'comment') {
		return;
	}

	// Text node inside a real GTK element
	if (node.nodeType === 'text') {
		const textMode = parent.def.textMode;
		if (textMode && textMode !== 'none') {
			// Text-bearing widget (<label>, <button>, <checkbutton>, <textview>, etc.)
			syncElementTextContent(parent);
			return;
		}

		// General container (<box>, <flowbox>, etc.): skip pure whitespace formatting nodes
		if (isWhitespaceOnly(node.data)) {
			return;
		}

		if (!node.widget) {
			node.widget = activeBackend.createTextLabel(node.data);
		} else {
			activeBackend.setWidgetText(node.widget, node.data, 'label');
		}

		if (isSameParent && node.attached) {
			activeBackend.reorderChild(parent, node, node.widget);
		} else {
			activeBackend.attachChild(parent, node, node.widget);
			node.attached = true;
		}
		return;
	}

	// Element node inside a real GTK element
	if (isSameParent && node.attached) {
		// Keyed `{#each}` reorder within the same GTK container — move without destroying!
		activeBackend.reorderChild(parent, node, node.widget);
	} else {
		// If parent was a button/single widget that previously had text via `.label`,
		// attaching an explicit element child (e.g. `<button><box>...</box></button>`) replaces it cleanly
		activeBackend.attachChild(parent, node, node.widget);
		node.attached = true;
	}
}

export interface SvelteGtkNodes {
	fragment: GtkFragmentNode;
	element: GtkElementNode;
	text: GtkTextNode;
	comment: GtkCommentNode;
}

export const renderer = createRenderer<SvelteGtkNodes>({
	createFragment() {
		return new GtkFragmentNode();
	},

	createElement(name: string) {
		const { widget, def } = activeBackend.createWidget(name);
		const node = new GtkElementNode(name.toLowerCase(), widget, def);
		// Apply widget definition defaults (e.g. `<vbox>` -> orientation: 'vertical')
		if (def.defaults) {
			for (const [k, v] of Object.entries(def.defaults)) {
				activeBackend.setWidgetProperty(node, k, v);
			}
		}
		syncDefaultInteractiveCursor(node);
		return node;
	},

	createText(data: string) {
		return new GtkTextNode(data);
	},

	createComment(data: string) {
		return new GtkCommentNode(data);
	},

	getNodeType(node: GtkAnyNode) {
		return node.nodeType;
	},

	getText(node: GtkTextNode | GtkCommentNode) {
		return node.data;
	},

	setText(node: GtkTextNode, text: string) {
		if (node.data === text) return;
		node.data = text;

		const parent = node.parent;
		if (!parent || parent.nodeType !== 'element') return;

		const textMode = parent.def.textMode;
		if (textMode && textMode !== 'none') {
			syncElementTextContent(parent);
			return;
		}

		// Text node directly inside a general container (<box>, etc.)
		if (node.widget) {
			activeBackend.setWidgetText(node.widget, text, 'label');
		} else if (!isWhitespaceOnly(text)) {
			// Lazily materialize Gtk.Label once text becomes non-empty
			node.widget = activeBackend.createTextLabel(text);
			activeBackend.attachChild(parent, node, node.widget);
			node.attached = true;
		}
	},

	getAttribute(element: GtkElementNode, name: string) {
		if (!element.attributes.has(name)) return null;
		const val = element.attributes.get(name);
		return val === undefined ? null : val;
	},

	hasAttribute(element: GtkElementNode, name: string) {
		return element.attributes.has(name);
	},

	setAttribute(element: GtkElementNode, key: string, value: any) {
		const isPrimitive = value === null || (typeof value !== 'object' && typeof value !== 'function');
		if (isPrimitive && element.attributes.has(key) && element.attributes.get(key) === value) {
			return;
		}
		element.attributes.set(key, value);
		activeBackend.setWidgetProperty(element, key, value);
	},

	removeAttribute(element: GtkElementNode, name: string) {
		element.attributes.delete(name);
		activeBackend.removeWidgetProperty(element, name);
	},

	getFirstChild(node: GtkElementNode | GtkFragmentNode) {
		return node.firstChild;
	},

	getLastChild(node: GtkElementNode | GtkFragmentNode) {
		return node.lastChild;
	},

	getNextSibling(node: GtkChildNode) {
		return node.nextSibling;
	},

	getParent(node: GtkChildNode) {
		return node.parent;
	},

	insert(parent: GtkElementNode | GtkFragmentNode, node: GtkAnyNode, anchor: GtkChildNode | null) {
		if (node.nodeType === 'fragment') {
			// Move all children out of the fragment into `parent` before `anchor`, leaving fragment empty
			let cur = node.firstChild;
			while (cur !== null) {
				const next = cur.nextSibling;
				insertSingleNode(parent, cur, anchor);
				cur = next;
			}
			return;
		}

		insertSingleNode(parent, node, anchor);
	},

	remove(node: GtkChildNode) {
		const parent = node.parent;
		if (!parent) return;

		// Detach from GTK widget parent
		if (parent.nodeType === 'element') {
			if (node.nodeType === 'element' && node.attached) {
				activeBackend.detachChild(parent, node, node.widget);
				node.attached = false;
			} else if (node.nodeType === 'text' && node.attached && node.widget) {
				activeBackend.detachChild(parent, node, node.widget);
				node.attached = false;
			}
		}

		// Unlink from shadow tree
		unlinkShadowNode(node);

		// If removed a text or element child from a text-bearing widget, resync its label
		if (parent.nodeType === 'element' && (node.nodeType === 'text' || node.nodeType === 'element')) {
			syncElementTextContent(parent);
		}

		// Recursively clean up signals, controllers, inline CSS, and setup hooks
		teardownSubtree(node);
	},

	addEventListener(
		target: GtkElementNode,
		type: string,
		handler: (...args: any[]) => any,
		options?: any
	) {
		// Svelte's `on(eventTarget, ...)` (used by `MediaQuery`, `prefersReducedMotion`, etc.)
		// routes through `current_renderer.addEventListener` when called inside a render effect.
		if (!(target instanceof GtkElementNode)) {
			const et = target as any;
			if (typeof et?.addEventListener === 'function') {
				et.addEventListener(type, handler, options);
			}
			return;
		}
		const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
		const cleanup = activeBackend.addWidgetEventListener(target, type, handler, options);
		target.listeners.push({ type, handler, capture, cleanup });
	},

	removeEventListener(
		target: GtkElementNode,
		type: string,
		handler: (...args: any[]) => any,
		options?: any
	) {
		if (!(target instanceof GtkElementNode)) {
			const et = target as any;
			if (typeof et?.removeEventListener === 'function') {
				et.removeEventListener(type, handler, options);
			}
			return;
		}
		const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
		const idx = target.listeners.findIndex(
			(b) => b.type === type && b.handler === handler && Boolean(b.capture) === capture
		);
		if (idx !== -1) {
			const [binding] = target.listeners.splice(idx, 1);
			binding.cleanup();
		}
	}
});

export default renderer;
