/**
 * Shadow tree nodes backing the Svelte 5 custom renderer.
 *
 * Svelte expects a full DOM-like node graph (fragments, elements, text nodes, comment anchors)
 * with exact sibling/parent/child pointers. GTK4 has no comment nodes, no raw text nodes in
 * containers, and heterogeneous container APIs. Keeping a lightweight doubly-linked shadow tree
 * guarantees O(1) traversal (`getFirstChild`, `getNextSibling`, `getParent`), exact handling of
 * Svelte's template whitespace text nodes, and accurate sibling-relative insertion into GTK4.
 */

import type {
	ContainerKind,
	FixedPlacement,
	GridPlacement,
	GtkWidgetLike,
	NotebookChildMeta,
	ShadowNodeType,
	SignalBinding,
	StackChildMeta,
	WidgetDefinition
} from './types.js';

let nextInlineStyleId = 1;

export abstract class GtkBaseNode {
	abstract readonly nodeType: ShadowNodeType;
	parent: GtkParentNode | null = null;
	prevSibling: GtkChildNode | null = null;
	nextSibling: GtkChildNode | null = null;
}

export abstract class GtkContainerNode extends GtkBaseNode {
	firstChild: GtkChildNode | null = null;
	lastChild: GtkChildNode | null = null;

	/** Iterate all direct shadow children in order. */
	*children(): Generator<GtkChildNode> {
		let cur = this.firstChild;
		while (cur !== null) {
			const next = cur.nextSibling;
			yield cur;
			cur = next;
		}
	}
}

export class GtkFragmentNode extends GtkContainerNode {
	readonly nodeType = 'fragment' as const;
}

export class GtkCommentNode extends GtkBaseNode {
	readonly nodeType = 'comment' as const;
	data: string;

	constructor(data = '') {
		super();
		this.data = data;
	}
}

export class GtkTextNode extends GtkBaseNode {
	readonly nodeType = 'text' as const;
	data: string;
	/** Lazily materialized Gtk.Label if this text node lives directly inside a non-text container. */
	widget: GtkWidgetLike | null = null;
	/** Whether `widget` is currently attached to a GTK parent. */
	attached = false;

	constructor(data = '') {
		super();
		this.data = data;
	}
}

export class GtkElementNode extends GtkContainerNode {
	readonly nodeType = 'element' as const;
	readonly tag: string;
	readonly widget: GtkWidgetLike;
	readonly def: WidgetDefinition;
	readonly containerKind: ContainerKind;

	/** Raw attribute store for `getAttribute` / `hasAttribute` compliance. */
	readonly attributes = new Map<string, any>();

	/** User-supplied CSS classes (from `class` / `css-classes`). */
	userClasses: string[] = [];

	/** Last raw string passed to `class`/`className` for fast unchanged-string skip. */
	lastClassRaw: string | null = null;

	/** CSS classes currently applied to the widget by svelte-gjs (diffed to avoid clobbering GTK/attachment classes). */
	appliedClasses: string[] = [];

	/** Active CSS class ID if this element has non-fast inline `style="..."` or `style:*`. */
	inlineStyleClass: string | null = null;

	/** Cached combined effective classes to avoid redundant array spreads when unchanged. */
	private cachedEffectiveUserClasses: string[] | null = null;
	private cachedEffectiveInlineClass: string | null = null;
	private cachedEffectiveResult: string[] | null = null;

	/** Active signal / EventController bindings for cleanup on removeEventListener or teardown. */
	readonly listeners: SignalBinding[] = [];

	/** Setup callback cleanup returned from `setup={(w) => () => ...}`. */
	setupCleanup: (() => void) | null = null;
	setupRan = false;

	/** Structural child metadata used by parent containers (CenterBox, Grid, Fixed, Stack, etc.). */
	slot: string | null = null;
	grid: GridPlacement = {};
	fixed: FixedPlacement | null = null;
	stack: StackChildMeta = {};
	notebook: NotebookChildMeta = {};

	/** Whether this element is currently attached to its GTK parent. */
	attached = false;

	/** Whether this element is a virtual root (e.g. Application root or mount host). */
	readonly isRoot: boolean;

	/** Optional Gtk.Application / Adw.Application reference when `isRoot` is true. */
	app: any = null;

	/** True when an explicit `label` attribute was set (takes priority over implicit text children). */
	hasExplicitLabel = false;

	/** Track whether `visible` was explicitly set by user (for top-level Window auto-present). */
	explicitVisible: boolean | undefined = undefined;

	/** True when the user explicitly supplied a `cursor` attribute (overrides automatic pointer cursors). */
	hasExplicitCursor = false;

	/** True when a `click`/`clicked` listener is attached (enables automatic pointer cursor on clickable boxes). */
	hasInteractiveClick = false;

	constructor(
		tag: string,
		widget: GtkWidgetLike,
		def: WidgetDefinition,
		options?: { isRoot?: boolean; app?: any }
	) {
		super();
		this.tag = tag;
		this.widget = widget;
		this.def = def;
		this.containerKind = def.container ?? 'leaf';
		this.isRoot = options?.isRoot ?? false;
		this.app = options?.app ?? null;
	}

	ensureInlineStyleClass(): string {
		if (!this.inlineStyleClass) {
			this.inlineStyleClass = `svelte-gjs-inline-${nextInlineStyleId++}`;
		}
		return this.inlineStyleClass;
	}

	/** Combined CSS classes (user classes + inline style class if active). */
	getEffectiveClasses(): string[] {
		if (!this.inlineStyleClass) return this.userClasses;
		if (
			this.cachedEffectiveResult &&
			this.cachedEffectiveUserClasses === this.userClasses &&
			this.cachedEffectiveInlineClass === this.inlineStyleClass
		) {
			return this.cachedEffectiveResult;
		}
		const res = this.userClasses.includes(this.inlineStyleClass)
			? this.userClasses
			: [...this.userClasses, this.inlineStyleClass];
		this.cachedEffectiveUserClasses = this.userClasses;
		this.cachedEffectiveInlineClass = this.inlineStyleClass;
		this.cachedEffectiveResult = res;
		return res;
	}
}

export type GtkParentNode = GtkElementNode | GtkFragmentNode;
export type GtkChildNode = GtkElementNode | GtkTextNode | GtkCommentNode;
export type GtkAnyNode = GtkFragmentNode | GtkChildNode;

/**
 * Unlinks a child node from its current shadow parent (does NOT touch GTK widgets).
 */
export function unlinkShadowNode(node: GtkChildNode): GtkParentNode | null {
	const parent = node.parent;
	if (!parent) return null;

	if (node.prevSibling) {
		node.prevSibling.nextSibling = node.nextSibling;
	} else {
		parent.firstChild = node.nextSibling;
	}

	if (node.nextSibling) {
		node.nextSibling.prevSibling = node.prevSibling;
	} else {
		parent.lastChild = node.prevSibling;
	}

	node.parent = null;
	node.prevSibling = null;
	node.nextSibling = null;
	return parent;
}

/**
 * Inserts a child node into `parent` before `anchor` (or appends at end if `anchor === null`).
 * Assumes `node` is already unlinked.
 */
export function linkShadowNode(
	parent: GtkParentNode,
	node: GtkChildNode,
	anchor: GtkChildNode | null
): void {
	node.parent = parent;

	if (anchor === null) {
		// Append to end
		const last = parent.lastChild;
		if (last) {
			last.nextSibling = node;
			node.prevSibling = last;
			parent.lastChild = node;
		} else {
			parent.firstChild = node;
			parent.lastChild = node;
		}
		node.nextSibling = null;
	} else {
		// Insert before anchor
		const prev = anchor.prevSibling;
		node.prevSibling = prev;
		node.nextSibling = anchor;
		anchor.prevSibling = node;
		if (prev) {
			prev.nextSibling = node;
		} else {
			parent.firstChild = node;
		}
	}
}

/**
 * Returns the realized GTK widget for a shadow node, if any.
 */
export function getRealizedWidget(node: GtkChildNode): GtkWidgetLike | null {
	if (node.nodeType === 'element') return node.widget;
	if (node.nodeType === 'text') return node.widget;
	return null;
}

/**
 * Walks backwards from `node` in its shadow parent to find the nearest preceding
 * sibling that has an attached GTK widget. Used by `Gtk.Box.insert_child_after`.
 */
function isPopoverNode(node: GtkChildNode): boolean {
	return (
		node.nodeType === 'element' &&
		(node.tag === 'popover' || node.tag === 'popovermenu' || node.tag === 'popover-menu')
	);
}

export function findPrevAttachedWidget(node: GtkChildNode): GtkWidgetLike | null {
	let cur = node.prevSibling;
	while (cur !== null) {
		if (cur.nodeType === 'element' && cur.attached && !isPopoverNode(cur)) {
			return cur.widget;
		}
		if (cur.nodeType === 'text' && cur.attached && cur.widget) {
			return cur.widget;
		}
		cur = cur.prevSibling;
	}
	return null;
}

/**
 * Counts how many attached GTK widgets precede `node` in its shadow parent.
 * Used by index-based containers (`Gtk.FlowBox`, `Gtk.ListBox`, `Gtk.Notebook`).
 */
export function findWidgetIndex(node: GtkChildNode): number {
	let idx = 0;
	let cur = node.parent?.firstChild ?? null;
	while (cur !== null && cur !== node) {
		if (
			(cur.nodeType === 'element' && cur.attached && !isPopoverNode(cur)) ||
			(cur.nodeType === 'text' && cur.attached && cur.widget)
		) {
			idx++;
		}
		cur = cur.nextSibling;
	}
	return idx;
}

/**
 * Returns true if `element` has at least one non-popover `GtkElementNode` direct child.
 */
export function hasElementChild(element: GtkElementNode): boolean {
	let cur = element.firstChild;
	while (cur !== null) {
		if (cur.nodeType === 'element' && !isPopoverNode(cur)) return true;
		cur = cur.nextSibling;
	}
	return false;
}

/**
 * Concatenates all direct `GtkTextNode` children of an element.
 */
export function collectChildText(element: GtkElementNode): string {
	let result = '';
	let cur = element.firstChild;
	while (cur !== null) {
		if (cur.nodeType === 'text') {
			result += cur.data;
		}
		cur = cur.nextSibling;
	}
	return result;
}
