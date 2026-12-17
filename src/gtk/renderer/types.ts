/**
 * Core types for the svelte-gjs shadow tree, widget registry, and container adapters.
 */

export type ShadowNodeType = 'fragment' | 'element' | 'text' | 'comment';

export interface SignalBinding {
	type: string;
	handler: (...args: any[]) => any;
	capture?: boolean;
	cleanup: () => void;
}

export interface GridPlacement {
	col?: number;
	row?: number;
	colspan?: number;
	rowspan?: number;
}

export interface FixedPlacement {
	x: number;
	y: number;
}

export interface StackChildMeta {
	name?: string;
	title?: string;
	iconName?: string;
}

export interface NotebookChildMeta {
	title?: string;
}

/**
 * A minimal structural interface representing a GTK4/GObject widget (real or mocked).
 */
export type GtkWidgetLike = Record<string, any>;

/**
 * Container strategy describing how a parent GTK widget adds, reorders, and removes children.
 */
export type ContainerKind =
	| 'root'
	| 'box'
	| 'single'
	| 'adw-window'
	| 'window'
	| 'centerbox'
	| 'paned'
	| 'headerbar'
	| 'actionbar'
	| 'grid'
	| 'fixed'
	| 'overlay'
	| 'flowbox'
	| 'listbox'
	| 'stack'
	| 'viewstack'
	| 'notebook'
	| 'menubutton'
	| 'popovermenu'
	| 'bottom-sheet'
	| 'expander'
	| 'frame'
	| 'toolbarview'
	| 'splitview'
	| 'preferences-container'
	| 'adw-row'
	| 'text-leaf'
	| 'leaf';

/**
 * Widget registry entry for creating and configuring a GTK4/Adw widget by tag name.
 */
export interface WidgetDefinition {
	/** Factory creating the underlying GTK widget instance. */
	create: (props?: Record<string, any>) => GtkWidgetLike;
	/** How this widget accepts children. */
	container?: ContainerKind;
	/** Whether raw text children inside this tag map to `.label` (or buffer text). */
	textMode?: 'label' | 'markup' | 'buffer' | 'none';
	/** Optional default properties applied right after creation. */
	defaults?: Record<string, any>;
	/** If true, this widget is a top-level window (presented on mount into an Application root). */
	isWindow?: boolean;
	/** Optional custom property handler returning true if handled. */
	setProp?: (widget: GtkWidgetLike, key: string, value: any, node: any) => boolean;
	/** True when `create(props)` safely accepts batched GObject construct properties. */
	deferrable?: boolean;
}

/**
 * Backend driver abstraction separating GTK4/GJS primitives from the pure shadow tree,
 * enabling both real GTK4 execution and fast headless testing.
 */
export interface GtkBackend {
	/** Create a GTK widget by tag name (optionally deferred until first widget access). */
	createWidget(tag: string): {
		widget?: GtkWidgetLike;
		def: WidgetDefinition;
		createDeferred?: (props?: Record<string, any>) => GtkWidgetLike;
	};
	/** Create an implicit Gtk.Label for raw text inside a container. */
	createTextLabel(text: string): GtkWidgetLike;
	/** Update the text on a text-bearing widget (Gtk.Label, Gtk.Button, Gtk.TextView, etc.). */
	setWidgetText(widget: GtkWidgetLike, text: string, mode: 'label' | 'markup' | 'buffer'): void;
	/** Apply CSS classes to a widget. */
	setCssClasses(widget: GtkWidgetLike, classes: string[]): void;
	/** Update inline CSS for a unique class ID (pass null to remove). */
	setInlineStyle(classId: string, cssDeclarations: string | null): void;
	/** Apply a property/attribute to a widget. */
	setWidgetProperty(node: any, key: string, value: any): void;
	/** Reset/remove a property/attribute on a widget. */
	removeWidgetProperty(node: any, key: string): void;
	/** Attach an event listener / GObject signal / Gtk.EventController. Returns cleanup function. */
	addWidgetEventListener(
		node: any,
		type: string,
		handler: (...args: any[]) => any,
		options?: any
	): () => void;
	/** Mount/insert a child widget into a parent container at the right position/slot. */
	attachChild(parentNode: any, childNode: any, childWidget: GtkWidgetLike): void;
	/** Detach a child widget from its parent container. */
	detachChild(parentNode: any, childNode: any, childWidget: GtkWidgetLike): void;
	/** Move an already-attached child widget to a new position within the same parent. */
	reorderChild(parentNode: any, childNode: any, childWidget: GtkWidgetLike): void;
	/** Destroy/dispose a widget when permanently removed from the tree. */
	disposeWidget(node: any, widget: GtkWidgetLike): void;
}
