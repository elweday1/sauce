/**
 * Svelte 5 Custom Renderer (`svelte/renderer`) for GJS + GTK4 + Libadwaita.
 *
 * Implements the full `Renderer` specification with:
 * - Doubly-linked shadow tree for O(1) traversal and comment/whitespace anchor accuracy
 * - Fragment flattening and in-place node reordering (keyed `{#each}`)
 * - Smart text node handling (widget `.label` sync vs lazy container `Gtk.Label`)
 * - Leak-free recursive teardown of GObject signals, EventControllers, inline CSS, and setup hooks
 */

import '../runtime/polyfills.js';
import { createRenderer } from 'svelte/renderer';
// eslint-disable-next-line svelte/no-svelte-internal -- live active_effect binding for hoisted drop-in ESM bridge
import { active_effect } from 'svelte/internal/client';
import { getGI } from '../runtime/gi.js';
import { logGtkError } from '../runtime/log.js';
import { getOrigPopoverPopdown } from './disposers.js';
import { gtkBackend } from './gtk-backend.js';
import { CLASS_ATTR_KEYS, normalizeStaticGtkProp } from './hoist-transform.js';
import {
	applyBatchedFallbackProps,
	parseClassList,
	syncCssClasses,
	syncDefaultInteractiveCursor
} from './properties.js';
import { resolveWidgetDefinition } from './widgets.js';
import {
	collectChildText,
	GtkCommentNode,
	GtkElementNode,
	GtkFragmentNode,
	GtkTextNode,
	hasElementChild,
	linkShadowNode,
	setElementMaterializeHooks,
	unlinkShadowNode,
	type GtkAnyNode,
	type GtkChildNode,
	type GtkParentNode
} from './nodes.js';
import type { ContainerKind, GtkBackend, GtkWidgetLike, WidgetDefinition } from './types.js';

setElementMaterializeHooks(
	(el) => {
		if (el.userClasses.length > 0 || el.inlineStyleClass) {
			syncCssClasses(el);
		}
		syncDefaultInteractiveCursor(el);
	},
	applyBatchedFallbackProps
);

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

	const first = element.firstChild;
	const raw =
		first && first === element.lastChild && first.nodeType === 'text'
			? first.data
			: collectChildText(element);
	// Preserve inner spaces, trim leading/trailing template indentation newlines cleanly
	const cleaned = raw.includes('\n') ? raw.replace(/^\s*\n\s*|\s*\n\s*$/g, '') : raw;

	if (!element.isMaterialized && textMode === 'label') {
		(element.pendingCtorProps ??= {}).label = cleaned;
		return;
	}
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
		if (node.hasListeners) {
			for (const binding of [...node.listeners]) {
				try {
					binding.cleanup();
				} catch {
					// ignore
				}
			}
			node.listeners.length = 0;
		}

		// Run setup cleanup if any
		if (node.setupCleanup) {
			const fn = node.setupCleanup;
			node.setupCleanup = null;
			try {
				fn();
			} catch (err) {
				logGtkError('svelte-gjs', 'Error in setup cleanup:', err);
			}
		}

		// Skip native GTK teardown if element was never materialized
		if (node.isMaterialized) {
			// Close & unparent GTK4 Popovers cleanly before parent widgets can be GC-finalized
			if (node.tag === 'popover' || node.tag === 'popovermenu' || node.tag === 'popover-menu') {
				try {
					if (node.widget?.get_visible?.() && node.widget?.get_parent?.()) {
						const origPopdown = getOrigPopoverPopdown(node.widget);
						if (typeof origPopdown === 'function') {
							origPopdown();
						} else {
							node.widget?.popdown?.();
						}
					}
					const surfaceless =
						typeof node.widget?.get_realized === 'function' &&
						node.widget.get_realized() &&
						typeof node.widget?.get_surface === 'function' &&
						node.widget.get_surface() == null;
					if (!surfaceless && typeof node.widget?.unparent === 'function' && node.widget?.get_parent?.()) {
						node.widget.unparent();
					}
				} catch {
					// ignore
				}
			}

			// Dispose inline styles / widget resources
			activeBackend.disposeWidget(node, node.widget);
		}
		node.pendingCtorProps = null;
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

interface StaticPropPlan {
	readonly tag: string;
	readonly lowerTag: string;
	readonly def: WidgetDefinition;
	readonly ctorProps: Record<string, any> | null;
	readonly hasExplicitLabel: boolean;
	readonly hasExplicitVisible: boolean;
	readonly explicitVisible: boolean;
	readonly stackName: string | undefined;
	readonly extraClasses: string[] | null;
	readonly fallbackEntries: ReadonlyArray<readonly [string, any]> | null;
	readonly needsGiRetry: boolean;
}

const ENUM_PROP_KEYS = new Set([
	'orientation',
	'halign',
	'valign',
	'overflow',
	'ellipsize',
	'wrap_mode',
	'justify',
	'hscrollbar_policy',
	'vscrollbar_policy'
]);

const lowerTagCache = new Map<string, string>();
const defaultsPlanCache = new WeakMap<WidgetDefinition, StaticPropPlan>();
const staticPropsPlanCache = new WeakMap<object, StaticPropPlan | Map<string, StaticPropPlan>>();

function getLowerTag(tag: string): string {
	let lower = lowerTagCache.get(tag);
	if (lower === undefined) {
		lower = tag.toLowerCase();
		if (lowerTagCache.size < 512) lowerTagCache.set(tag, lower);
	}
	return lower;
}

function resolveStaticCtorEnum(snakeKey: string, value: string): number | undefined {
	const key = value.trim().toUpperCase().replace(/-/g, '_');
	const Gtk = getGI('Gtk', '4.0');
	const Pango = getGI('Pango', '1.0');
	switch (snakeKey) {
		case 'orientation':
			return Gtk?.Orientation && key in Gtk.Orientation ? Gtk.Orientation[key] : undefined;
		case 'halign':
		case 'valign':
			return Gtk?.Align && key in Gtk.Align ? Gtk.Align[key] : undefined;
		case 'overflow':
			return Gtk?.Overflow && key in Gtk.Overflow ? Gtk.Overflow[key] : undefined;
		case 'ellipsize':
			return Pango?.EllipsizeMode && key in Pango.EllipsizeMode ? Pango.EllipsizeMode[key] : undefined;
		case 'wrap_mode':
			return Pango?.WrapMode && key in Pango.WrapMode ? Pango.WrapMode[key] : undefined;
		case 'justify':
			return Gtk?.Justification && key in Gtk.Justification ? Gtk.Justification[key] : undefined;
		case 'hscrollbar_policy':
		case 'vscrollbar_policy':
			return Gtk?.PolicyType && key in Gtk.PolicyType ? Gtk.PolicyType[key] : undefined;
		default:
			return undefined;
	}
}

function compileStaticPropPlan(
	tag: string,
	def: WidgetDefinition,
	staticProps: Readonly<Record<string, any>> | null
): StaticPropPlan {
	const lowerTag = getLowerTag(tag);
	let ctorProps: Record<string, any> | null = null;
	let fallbackEntries: Array<[string, any]> | null = null;
	let extraClasses: string[] | null = null;
	let hasExplicitLabel = false;
	let hasExplicitVisible = false;
	let explicitVisible = true;
	let stackName: string | undefined = undefined;
	let needsGiRetry = false;

	const processEntry = (rawKey: string, value: any) => {
		if (CLASS_ATTR_KEYS.has(rawKey)) {
			extraClasses = parseClassList(value);
			return;
		}
		if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
			(fallbackEntries ??= []).push([rawKey, value]);
			return;
		}
		const norm = normalizeStaticGtkProp(lowerTag, rawKey, value);
		if (!norm) {
			(fallbackEntries ??= []).push([rawKey, value]);
			return;
		}
		if (norm.kind === 'class') {
			extraClasses = norm.classes;
			return;
		}
		for (let i = 0; i < norm.entries.length; i++) {
			const [targetKey, normVal] = norm.entries[i];
			if (targetKey === 'label') hasExplicitLabel = true;
			else if (targetKey === 'visible') {
				hasExplicitVisible = true;
				explicitVisible = Boolean(normVal);
			} else if (targetKey === 'name' && stackName === undefined) {
				stackName = String(normVal);
			}

			if (ENUM_PROP_KEYS.has(targetKey) && typeof normVal === 'string') {
				const resolved = resolveStaticCtorEnum(targetKey, normVal);
				if (typeof resolved === 'number') {
					(ctorProps ??= {})[targetKey] = resolved;
				} else {
					(fallbackEntries ??= []).push([rawKey, value]);
					if (!getGI('Gtk', '4.0')) needsGiRetry = true;
				}
			} else {
				(ctorProps ??= {})[targetKey] = normVal;
			}
		}
	};

	if (def.defaults) {
		for (const [k, v] of Object.entries(def.defaults)) {
			processEntry(k, v);
		}
	}
	if (staticProps !== null) {
		for (const [k, v] of Object.entries(staticProps)) {
			processEntry(k, v);
		}
	}

	return {
		tag,
		lowerTag,
		def,
		ctorProps,
		hasExplicitLabel,
		hasExplicitVisible,
		explicitVisible,
		stackName,
		extraClasses,
		fallbackEntries,
		needsGiRetry
	};
}

function getStaticPropPlan(
	tag: string,
	def: WidgetDefinition,
	staticProps: Readonly<Record<string, any>> | null
): StaticPropPlan | null {
	if (staticProps === null) {
		if (!def.defaults) return null;
		const hit = defaultsPlanCache.get(def);
		if (hit && hit.tag === tag && (!hit.needsGiRetry || !getGI('Gtk', '4.0'))) {
			return hit;
		}
		const plan = compileStaticPropPlan(tag, def, null);
		defaultsPlanCache.set(def, plan);
		return plan;
	}

	const cached = staticPropsPlanCache.get(staticProps);
	if (cached) {
		if (!(cached instanceof Map)) {
			if (
				cached.tag === tag &&
				cached.def === def &&
				(!cached.needsGiRetry || !getGI('Gtk', '4.0'))
			) {
				return cached;
			}
			const plan = compileStaticPropPlan(tag, def, staticProps);
			if (cached.tag === tag && cached.def === def) {
				staticPropsPlanCache.set(staticProps, plan);
			} else {
				const map = new Map<string, StaticPropPlan>();
				map.set(cached.tag, cached);
				map.set(tag, plan);
				staticPropsPlanCache.set(staticProps, map);
			}
			return plan;
		}
		const hit = cached.get(tag);
		if (hit && hit.def === def && (!hit.needsGiRetry || !getGI('Gtk', '4.0'))) {
			return hit;
		}
		const plan = compileStaticPropPlan(tag, def, staticProps);
		cached.set(tag, plan);
		return plan;
	}

	const plan = compileStaticPropPlan(tag, def, staticProps);
	staticPropsPlanCache.set(staticProps, plan);
	return plan;
}

/**
 * Fast-path element creation with pre-hoisted static constructor properties and parsed CSS classes.
 * Seeds `pendingCtorProps` and `userClasses` directly without per-attribute coercion/split loops,
 * while preserving full parity with `createElement` + `setAttribute` and falling back cleanly for
 * any non-constructor or immediate/materialized properties.
 */
export function createStaticElement(
	tag: string,
	staticProps?: Readonly<Record<string, any>> | null,
	staticClasses?: readonly string[] | null
): GtkElementNode {
	let def: WidgetDefinition;
	let widget: GtkWidgetLike | null;
	let createDeferred: ((props?: Record<string, any>) => GtkWidgetLike) | undefined;

	if (activeBackend === gtkBackend) {
		def = resolveWidgetDefinition(tag);
		if (def.deferrable && !def.setProp && !def.isWindow) {
			widget = null;
			createDeferred = def.create;
		} else {
			widget = def.create();
			createDeferred = undefined;
		}
	} else {
		const res = activeBackend.createWidget(tag);
		def = res.def;
		widget = res.widget ?? null;
		createDeferred = res.createDeferred;
	}

	const plan = getStaticPropPlan(tag, def, staticProps ?? null);
	const lowerTag = plan ? plan.lowerTag : getLowerTag(tag);
	const node = new GtkElementNode(lowerTag, widget, def, createDeferred);

	const classes =
		staticClasses && staticClasses.length > 0
			? (staticClasses as string[])
			: plan?.extraClasses && plan.extraClasses.length > 0
				? plan.extraClasses
				: null;
	if (classes !== null) {
		node.userClasses = classes;
	}
	if (staticProps != null) {
		node.setStaticAttrs(staticProps);
	}
	if (plan !== null) {
		if (plan.hasExplicitLabel) node.hasExplicitLabel = true;
		if (plan.hasExplicitVisible) node.explicitVisible = plan.explicitVisible;
		if (plan.stackName !== undefined && node.stack.name === undefined) {
			node.stack.name = plan.stackName;
		}
	}

	if (!node.isMaterialized) {
		if (plan !== null) {
			if (plan.ctorProps !== null) {
				node.pendingCtorProps = { ...plan.ctorProps };
			}
			if (plan.fallbackEntries !== null) {
				for (let i = 0; i < plan.fallbackEntries.length; i++) {
					const [k, v] = plan.fallbackEntries[i];
					activeBackend.setWidgetProperty(node, k, v);
				}
			}
		}
		return node;
	}

	// Materialized widget path (non-deferrable windows, custom widgets, or mock backends)
	if (activeBackend !== gtkBackend) {
		if (def.defaults) {
			for (const [k, v] of Object.entries(def.defaults)) {
				activeBackend.setWidgetProperty(node, k, v);
			}
		}
		if (staticProps != null) {
			for (const [k, v] of Object.entries(staticProps)) {
				activeBackend.setWidgetProperty(node, k, v);
			}
		}
		if (classes !== null) {
			syncCssClasses(node);
		}
		syncDefaultInteractiveCursor(node);
		return node;
	}

	if (plan !== null) {
		if (plan.ctorProps !== null) {
			applyBatchedFallbackProps(node, plan.ctorProps);
		}
		if (plan.fallbackEntries !== null) {
			for (let i = 0; i < plan.fallbackEntries.length; i++) {
				const [k, v] = plan.fallbackEntries[i];
				activeBackend.setWidgetProperty(node, k, v);
			}
		}
	}
	if (node.userClasses.length > 0 || node.inlineStyleClass) {
		syncCssClasses(node);
	}
	syncDefaultInteractiveCursor(node);
	return node;
}

export interface SvelteGtkNodes {
	fragment: GtkFragmentNode;
	element: GtkElementNode;
	text: GtkTextNode;
	comment: GtkCommentNode;
}

const baseRenderer = createRenderer<SvelteGtkNodes>({
	createFragment() {
		return new GtkFragmentNode();
	},

	createElement(name: string) {
		const res = activeBackend.createWidget(name);
		const node = new GtkElementNode(name.toLowerCase(), res.widget ?? null, res.def, res.createDeferred);
		// Apply widget definition defaults (e.g. `<vbox>` -> orientation: 'vertical')
		if (res.def.defaults) {
			for (const [k, v] of Object.entries(res.def.defaults)) {
				activeBackend.setWidgetProperty(node, k, v);
			}
		}
		if (node.isMaterialized) {
			syncDefaultInteractiveCursor(node);
		}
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
		if (!element.hasAttr(name)) return null;
		const val = element.getAttr(name);
		return val === undefined ? null : val;
	},

	hasAttribute(element: GtkElementNode, name: string) {
		return element.hasAttr(name);
	},

	setAttribute(element: GtkElementNode, key: string, value: any) {
		if (!element.setAttrIfChanged(key, value)) {
			return;
		}
		activeBackend.setWidgetProperty(element, key, value);
	},

	removeAttribute(element: GtkElementNode, name: string) {
		element.deleteAttr(name);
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

		const isRootChild = parent.nodeType === 'element' && parent.containerKind === 'root';
		// Capture attached state BEFORE teardownSubtree() clears `node.attached = false`,
		// otherwise root `<window>` children are never detached/hidden/destroyed!
		const wasAttached =
			(node.nodeType === 'element' || node.nodeType === 'text') && node.attached;
		if (isRootChild) {
			// Teardown popovers, signals, and setup cleanups while GtkNative is still alive
			teardownSubtree(node);
		}

		// Detach from GTK widget parent
		if (parent.nodeType === 'element') {
			if (node.nodeType === 'element' && wasAttached) {
				activeBackend.detachChild(parent, node, node.widget);
				node.attached = false;
			} else if (node.nodeType === 'text' && wasAttached && node.widget) {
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

		if (!isRootChild) {
			// Recursively clean up signals, controllers, inline CSS, and setup hooks
			teardownSubtree(node);
		}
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
		if (!target.hasListeners) return;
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

/**
 * Assigns hoisted static root nodes onto Svelte's live `active_effect` when `effect.nodes` is unset.
 * Required when Svelte-compiled drop-in modules import `svelte/internal/client` through a static ESM
 * bridge shim whose snapshotted `active_effect` binding remains permanently `null`.
 */
export function assignStaticNodes(start: any, end: any = null): void {
	if (active_effect != null && (active_effect as any).nodes === null) {
		(active_effect as any).nodes = { start, end, a: null, t: null };
	}
}

export const renderer: typeof baseRenderer & {
	createStaticElement: typeof createStaticElement;
	assignStaticNodes: typeof assignStaticNodes;
} = Object.assign(baseRenderer, { createStaticElement, assignStaticNodes });

export default renderer;
