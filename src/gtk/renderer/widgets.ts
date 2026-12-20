/**
 * Extensible GTK4 + Libadwaita + Custom GObject Widget Registry.
 *
 * Maps Svelte tag names (e.g. `<box>`, `<button>`, `<adw-actionrow>`,
 * or any user-registered widget) to widget factories, container strategies, and text modes.
 */

import { getGI } from '../runtime/gi.js';
import { createGskCanvasWidget } from './gsk-surface.js';
import { createSquircleBoxWidget, setSquircleBoxProp } from './squircle.js';
import type { ContainerKind, WidgetDefinition } from './types.js';

const customRegistry = new Map<string, WidgetDefinition>();
const customNamespaces = new Map<string, any>();
const resolvedDefinitionCache = new Map<string, WidgetDefinition>();

/**
 * Register a custom widget tag (e.g. `registerWidget('code-editor', { create: () => new GtkSource.View(), container: 'leaf' })`).
 */
export function registerWidget(tag: string, definition: WidgetDefinition | (new (...args: any[]) => any)): void {
	const key = tag.toLowerCase();
	resolvedDefinitionCache.delete(key);
	if (typeof definition === 'function') {
		customRegistry.set(key, {
			create: () => new definition(),
			container: 'leaf'
		});
	} else {
		customRegistry.set(key, definition);
	}
}

/**
 * Unregister a custom widget tag.
 */
export function unregisterWidget(tag: string): void {
	const key = tag.toLowerCase();
	customRegistry.delete(key);
	resolvedDefinitionCache.delete(key);
}

/**
 * Register an arbitrary GI namespace prefix so tags like `<gtksource-view>` resolve automatically.
 */
export function registerWidgetNamespace(prefix: string, giModule: any): void {
	customNamespaces.set(prefix.toLowerCase(), giModule);
	resolvedDefinitionCache.clear();
}

/**
 * Convert kebab-case tag suffix to PascalCase GI class name (`action-row` -> `ActionRow`).
 */
function kebabToPascal(str: string): string {
	return str
		.split(/[-_]/)
		.filter(Boolean)
		.map((part) => part[0].toUpperCase() + part.slice(1))
		.join('');
}

/**
 * Finds a class in a GI namespace matching a tag suffix (case-insensitive / kebab-insensitive).
 */
function findClassInNamespace(ns: any, suffix: string): any | null {
	if (!ns) return null;
	const pascal = kebabToPascal(suffix);
	if (typeof ns[pascal] === 'function') return ns[pascal];

	const normalized = suffix.replace(/[-_]/g, '').toLowerCase();
	for (const key of Object.keys(ns)) {
		if (key.toLowerCase() === normalized && typeof ns[key] === 'function') {
			return ns[key];
		}
	}
	return null;
}

interface BuiltinSpec {
	ns: 'Gtk' | 'Adw';
	className: string;
	container: ContainerKind;
	textMode?: 'label' | 'markup' | 'buffer' | 'none';
	isWindow?: boolean;
	defaults?: Record<string, any>;
}

const BUILTIN_WIDGETS: Record<string, BuiltinSpec> = {
	// === GTK4 Windows ===
	window: { ns: 'Gtk', className: 'Window', container: 'window', isWindow: true },
	applicationwindow: { ns: 'Gtk', className: 'ApplicationWindow', container: 'window', isWindow: true },
	'application-window': { ns: 'Gtk', className: 'ApplicationWindow', container: 'window', isWindow: true },

	// === GTK4 Layout Containers ===
	box: { ns: 'Gtk', className: 'Box', container: 'box' },
	vbox: { ns: 'Gtk', className: 'Box', container: 'box', defaults: { orientation: 'vertical' } },
	hbox: { ns: 'Gtk', className: 'Box', container: 'box', defaults: { orientation: 'horizontal' } },
	centerbox: { ns: 'Gtk', className: 'CenterBox', container: 'centerbox' },
	'center-box': { ns: 'Gtk', className: 'CenterBox', container: 'centerbox' },
	grid: { ns: 'Gtk', className: 'Grid', container: 'grid' },
	flowbox: { ns: 'Gtk', className: 'FlowBox', container: 'flowbox' },
	'flow-box': { ns: 'Gtk', className: 'FlowBox', container: 'flowbox' },
	flowboxchild: { ns: 'Gtk', className: 'FlowBoxChild', container: 'single' },
	listbox: { ns: 'Gtk', className: 'ListBox', container: 'listbox' },
	'list-box': { ns: 'Gtk', className: 'ListBox', container: 'listbox' },
	listboxrow: { ns: 'Gtk', className: 'ListBoxRow', container: 'single' },
	'list-box-row': { ns: 'Gtk', className: 'ListBoxRow', container: 'single' },
	listview: { ns: 'Gtk', className: 'ListView', container: 'leaf' },
	'list-view': { ns: 'Gtk', className: 'ListView', container: 'leaf' },
	overlay: { ns: 'Gtk', className: 'Overlay', container: 'overlay' },
	paned: { ns: 'Gtk', className: 'Paned', container: 'paned' },
	fixed: { ns: 'Gtk', className: 'Fixed', container: 'fixed' },
	stack: { ns: 'Gtk', className: 'Stack', container: 'stack' },
	stackswitcher: { ns: 'Gtk', className: 'StackSwitcher', container: 'leaf' },
	'stack-switcher': { ns: 'Gtk', className: 'StackSwitcher', container: 'leaf' },
	stacksidebar: { ns: 'Gtk', className: 'StackSidebar', container: 'leaf' },
	'stack-sidebar': { ns: 'Gtk', className: 'StackSidebar', container: 'leaf' },
	notebook: { ns: 'Gtk', className: 'Notebook', container: 'notebook' },
	scrolledwindow: { ns: 'Gtk', className: 'ScrolledWindow', container: 'single' },
	'scrolled-window': { ns: 'Gtk', className: 'ScrolledWindow', container: 'single' },
	viewport: { ns: 'Gtk', className: 'Viewport', container: 'single' },
	revealer: { ns: 'Gtk', className: 'Revealer', container: 'single' },
	expander: { ns: 'Gtk', className: 'Expander', container: 'expander', textMode: 'label' },
	frame: { ns: 'Gtk', className: 'Frame', container: 'frame', textMode: 'label' },
	aspectframe: { ns: 'Gtk', className: 'AspectFrame', container: 'single' },
	headerbar: { ns: 'Gtk', className: 'HeaderBar', container: 'headerbar' },
	'header-bar': { ns: 'Gtk', className: 'HeaderBar', container: 'headerbar' },
	actionbar: { ns: 'Gtk', className: 'ActionBar', container: 'actionbar' },
	'action-bar': { ns: 'Gtk', className: 'ActionBar', container: 'actionbar' },
	searchbar: { ns: 'Gtk', className: 'SearchBar', container: 'single' },
	'search-bar': { ns: 'Gtk', className: 'SearchBar', container: 'single' },
	popover: { ns: 'Gtk', className: 'Popover', container: 'single' },
	popovermenu: { ns: 'Gtk', className: 'PopoverMenu', container: 'popovermenu' },
	'popover-menu': { ns: 'Gtk', className: 'PopoverMenu', container: 'popovermenu' },
	graphicsoffload: { ns: 'Gtk', className: 'GraphicsOffload', container: 'single' },
	'graphics-offload': { ns: 'Gtk', className: 'GraphicsOffload', container: 'single' },
	windowhandle: { ns: 'Gtk', className: 'WindowHandle', container: 'single' },
	windowcontrols: { ns: 'Gtk', className: 'WindowControls', container: 'leaf' },

	// === GTK4 Display & Interactive Widgets ===
	label: { ns: 'Gtk', className: 'Label', container: 'text-leaf', textMode: 'label' },
	button: { ns: 'Gtk', className: 'Button', container: 'single', textMode: 'label' },
	togglebutton: { ns: 'Gtk', className: 'ToggleButton', container: 'single', textMode: 'label' },
	'toggle-button': { ns: 'Gtk', className: 'ToggleButton', container: 'single', textMode: 'label' },
	checkbutton: { ns: 'Gtk', className: 'CheckButton', container: 'single', textMode: 'label' },
	'check-button': { ns: 'Gtk', className: 'CheckButton', container: 'single', textMode: 'label' },
	linkbutton: { ns: 'Gtk', className: 'LinkButton', container: 'single', textMode: 'label' },
	'link-button': { ns: 'Gtk', className: 'LinkButton', container: 'single', textMode: 'label' },
	menubutton: { ns: 'Gtk', className: 'MenuButton', container: 'menubutton', textMode: 'label' },
	'menu-button': { ns: 'Gtk', className: 'MenuButton', container: 'menubutton', textMode: 'label' },
	switch: { ns: 'Gtk', className: 'Switch', container: 'leaf' },
	entry: { ns: 'Gtk', className: 'Entry', container: 'leaf' },
	searchentry: { ns: 'Gtk', className: 'SearchEntry', container: 'leaf' },
	'search-entry': { ns: 'Gtk', className: 'SearchEntry', container: 'leaf' },
	passwordentry: { ns: 'Gtk', className: 'PasswordEntry', container: 'leaf' },
	'password-entry': { ns: 'Gtk', className: 'PasswordEntry', container: 'leaf' },
	editablelabel: { ns: 'Gtk', className: 'EditableLabel', container: 'leaf' },
	spinbutton: { ns: 'Gtk', className: 'SpinButton', container: 'leaf' },
	'spin-button': { ns: 'Gtk', className: 'SpinButton', container: 'leaf' },
	scale: { ns: 'Gtk', className: 'Scale', container: 'leaf' },
	slider: { ns: 'Gtk', className: 'Scale', container: 'leaf' },
	progressbar: { ns: 'Gtk', className: 'ProgressBar', container: 'leaf' },
	'progress-bar': { ns: 'Gtk', className: 'ProgressBar', container: 'leaf' },
	levelbar: { ns: 'Gtk', className: 'LevelBar', container: 'leaf' },
	'level-bar': { ns: 'Gtk', className: 'LevelBar', container: 'leaf' },
	spinner: { ns: 'Gtk', className: 'Spinner', container: 'leaf' },
	image: { ns: 'Gtk', className: 'Image', container: 'leaf' },
	picture: { ns: 'Gtk', className: 'Picture', container: 'leaf' },
	separator: { ns: 'Gtk', className: 'Separator', container: 'leaf' },
	dropdown: { ns: 'Gtk', className: 'DropDown', container: 'leaf' },
	'drop-down': { ns: 'Gtk', className: 'DropDown', container: 'leaf' },
	textview: { ns: 'Gtk', className: 'TextView', container: 'text-leaf', textMode: 'buffer' },
	'text-view': { ns: 'Gtk', className: 'TextView', container: 'text-leaf', textMode: 'buffer' },
	drawingarea: { ns: 'Gtk', className: 'DrawingArea', container: 'leaf' },
	'drawing-area': { ns: 'Gtk', className: 'DrawingArea', container: 'leaf' },
	calendar: { ns: 'Gtk', className: 'Calendar', container: 'leaf' },
	inscription: { ns: 'Gtk', className: 'Inscription', container: 'leaf' },
	video: { ns: 'Gtk', className: 'Video', container: 'leaf' },

	// === Libadwaita (Adw-1) ===
	'adw-window': { ns: 'Adw', className: 'Window', container: 'adw-window', isWindow: true },
	'adw-applicationwindow': { ns: 'Adw', className: 'ApplicationWindow', container: 'adw-window', isWindow: true },
	'adw-application-window': { ns: 'Adw', className: 'ApplicationWindow', container: 'adw-window', isWindow: true },
	'adw-headerbar': { ns: 'Adw', className: 'HeaderBar', container: 'headerbar' },
	'adw-header-bar': { ns: 'Adw', className: 'HeaderBar', container: 'headerbar' },
	'adw-toolbarview': { ns: 'Adw', className: 'ToolbarView', container: 'toolbarview' },
	'adw-toolbar-view': { ns: 'Adw', className: 'ToolbarView', container: 'toolbarview' },
	'adw-clamp': { ns: 'Adw', className: 'Clamp', container: 'single' },
	'adw-bin': { ns: 'Adw', className: 'Bin', container: 'single' },
	'adw-statuspage': { ns: 'Adw', className: 'StatusPage', container: 'single' },
	'adw-status-page': { ns: 'Adw', className: 'StatusPage', container: 'single' },
	'adw-toastoverlay': { ns: 'Adw', className: 'ToastOverlay', container: 'single' },
	'adw-toast-overlay': { ns: 'Adw', className: 'ToastOverlay', container: 'single' },
	'adw-viewstack': { ns: 'Adw', className: 'ViewStack', container: 'viewstack' },
	'adw-view-stack': { ns: 'Adw', className: 'ViewStack', container: 'viewstack' },
	'adw-viewswitcher': { ns: 'Adw', className: 'ViewSwitcher', container: 'leaf' },
	'adw-view-switcher': { ns: 'Adw', className: 'ViewSwitcher', container: 'leaf' },
	'adw-viewswitcherbar': { ns: 'Adw', className: 'ViewSwitcherBar', container: 'leaf' },
	'adw-overlaysplitview': { ns: 'Adw', className: 'OverlaySplitView', container: 'splitview' },
	'adw-overlay-split-view': { ns: 'Adw', className: 'OverlaySplitView', container: 'splitview' },
	'adw-navigationsplitview': { ns: 'Adw', className: 'NavigationSplitView', container: 'splitview' },
	'adw-navigationview': { ns: 'Adw', className: 'NavigationView', container: 'preferences-container' },
	'adw-navigation-view': { ns: 'Adw', className: 'NavigationView', container: 'preferences-container' },
	'adw-navigationpage': { ns: 'Adw', className: 'NavigationPage', container: 'single' },
	'adw-navigation-page': { ns: 'Adw', className: 'NavigationPage', container: 'single' },
	'adw-dialog': { ns: 'Adw', className: 'Dialog', container: 'single' },
	'adw-alert-dialog': { ns: 'Adw', className: 'AlertDialog', container: 'leaf' },
	'adw-bottom-sheet': { ns: 'Adw', className: 'BottomSheet', container: 'bottom-sheet' },
	'adw-bottomsheet': { ns: 'Adw', className: 'BottomSheet', container: 'bottom-sheet' },
	'adw-breakpoint-bin': { ns: 'Adw', className: 'BreakpointBin', container: 'single' },
	'adw-breakpointbin': { ns: 'Adw', className: 'BreakpointBin', container: 'single' },
	'adw-wrap-box': { ns: 'Adw', className: 'WrapBox', container: 'box' },
	'adw-wrapbox': { ns: 'Adw', className: 'WrapBox', container: 'box' },
	'adw-toggle-group': { ns: 'Adw', className: 'ToggleGroup', container: 'preferences-container' },
	'adw-togglegroup': { ns: 'Adw', className: 'ToggleGroup', container: 'preferences-container' },
	'adw-preferences-dialog': { ns: 'Adw', className: 'PreferencesDialog', container: 'preferences-container' },
	'adw-preferencespage': { ns: 'Adw', className: 'PreferencesPage', container: 'preferences-container' },
	'adw-preferences-page': { ns: 'Adw', className: 'PreferencesPage', container: 'preferences-container' },
	'adw-preferencesgroup': { ns: 'Adw', className: 'PreferencesGroup', container: 'preferences-container' },
	'adw-preferences-group': { ns: 'Adw', className: 'PreferencesGroup', container: 'preferences-container' },
	'adw-actionrow': { ns: 'Adw', className: 'ActionRow', container: 'adw-row' },
	'adw-action-row': { ns: 'Adw', className: 'ActionRow', container: 'adw-row' },
	'adw-entryrow': { ns: 'Adw', className: 'EntryRow', container: 'adw-row' },
	'adw-entry-row': { ns: 'Adw', className: 'EntryRow', container: 'adw-row' },
	'adw-passwordentryrow': { ns: 'Adw', className: 'PasswordEntryRow', container: 'adw-row' },
	'adw-switchrow': { ns: 'Adw', className: 'SwitchRow', container: 'adw-row' },
	'adw-switch-row': { ns: 'Adw', className: 'SwitchRow', container: 'adw-row' },
	'adw-spinrow': { ns: 'Adw', className: 'SpinRow', container: 'adw-row' },
	'adw-spin-row': { ns: 'Adw', className: 'SpinRow', container: 'adw-row' },
	'adw-comborow': { ns: 'Adw', className: 'ComboRow', container: 'adw-row' },
	'adw-combo-row': { ns: 'Adw', className: 'ComboRow', container: 'adw-row' },
	'adw-expanderrow': { ns: 'Adw', className: 'ExpanderRow', container: 'adw-row' },
	'adw-expander-row': { ns: 'Adw', className: 'ExpanderRow', container: 'adw-row' },
	'adw-avatar': { ns: 'Adw', className: 'Avatar', container: 'leaf' },
	'adw-banner': { ns: 'Adw', className: 'Banner', container: 'leaf' },
	'adw-carousel': { ns: 'Adw', className: 'Carousel', container: 'preferences-container' },
	'adw-splitbutton': { ns: 'Adw', className: 'SplitButton', container: 'menubutton', textMode: 'label' },
	'adw-split-button': { ns: 'Adw', className: 'SplitButton', container: 'menubutton', textMode: 'label' },
	'adw-buttoncontent': { ns: 'Adw', className: 'ButtonContent', container: 'leaf' },
	'adw-windowtitle': { ns: 'Adw', className: 'WindowTitle', container: 'leaf' },
	'adw-spinner': { ns: 'Adw', className: 'Spinner', container: 'leaf' }
};

function getNamespaceForSpec(ns: 'Gtk' | 'Adw'): any {
	if (ns === 'Gtk') return getGI('Gtk', '4.0');
	return getGI('Adw', '1');
}

function inferContainerKind(ctor: any): ContainerKind {
	const proto = ctor?.prototype;
	if (!proto) return 'leaf';
	if (typeof proto.insert_child_after === 'function') return 'box';
	if (typeof proto.set_content === 'function' && typeof proto.present === 'function') return 'adw-window';
	if (typeof proto.present === 'function') return 'window';
	if (typeof proto.set_start_widget === 'function' && typeof proto.set_end_widget === 'function') return 'centerbox';
	if (typeof proto.set_child === 'function') return 'single';
	if (typeof proto.add === 'function') return 'preferences-container';
	return 'leaf';
}

/**
 * Resolves a Svelte tag name into a `WidgetDefinition`.
 */
export function resolveWidgetDefinition(tagName: string): WidgetDefinition {
	// Fast path: most tags in Svelte templates are already lowercase and cached
	let defHit = resolvedDefinitionCache.get(tagName);
	if (defHit && !customRegistry.has(tagName)) return defHit;

	const key = tagName.toLowerCase();

	// 1. User-registered widget takes highest priority
	const custom = customRegistry.get(key);
	if (custom) return custom;

	// 2. Cached resolved definition by lowercase tag name
	defHit = resolvedDefinitionCache.get(key);
	if (defHit) return defHit;

	// 2b. Built-in hardware GskRenderNode canvas subclass (`<gsk-canvas>`)
	if (key === 'gsk-canvas' || key === 'gskcanvas') {
		const def: WidgetDefinition = {
			container: 'leaf',
			textMode: 'none',
			deferrable: false,
			create: () => createGskCanvasWidget()
		};
		resolvedDefinitionCache.set(key, def);
		return def;
	}

	// 2c. Hardware G2 squircle mask container (`<squircle-box>`)
	if (key === 'squircle-box' || key === 'squirclebox') {
		const def: WidgetDefinition = {
			container: 'box',
			textMode: 'none',
			deferrable: false,
			create: () => createSquircleBoxWidget(),
			setProp: setSquircleBoxProp
		};
		resolvedDefinitionCache.set(key, def);
		return def;
	}

	// 3. Built-in GTK4 / Adw definitions
	const builtin = BUILTIN_WIDGETS[key];
	if (builtin) {
		let cachedCtor: (new (props?: Record<string, any>) => any) | null = null;
		let cachedAdjCtor: (new (props?: Record<string, any>) => any) | null = null;
		const def: WidgetDefinition = {
			container: builtin.container,
			textMode: builtin.textMode ?? 'none',
			isWindow: builtin.isWindow,
			defaults: builtin.defaults,
			deferrable: !builtin.isWindow,
			create: (props?: Record<string, any>) => {
				let Ctor = cachedCtor;
				if (Ctor === null) {
					const mod = getNamespaceForSpec(builtin.ns);
					if (!mod) {
						throw new Error(
							`[svelte-gjs] Cannot create <${tagName}>: GI namespace "${builtin.ns}" is not loaded.`
						);
					}
					const found = mod[builtin.className] as
						| (new (props?: Record<string, any>) => any)
						| undefined;
					if (!found) {
						throw new Error(
							`[svelte-gjs] Widget class "${builtin.ns}.${builtin.className}" not found for <${tagName}>.`
						);
					}
					Ctor = found;
					cachedCtor = found;
					if (builtin.ns === 'Gtk' && (builtin.className === 'Scale' || builtin.className === 'SpinButton')) {
						cachedAdjCtor = mod.Adjustment;
					}
				}
				// Scale & SpinButton need a default Adjustment so value/min/max work immediately
				if (cachedAdjCtor !== null) {
					const adj = new cachedAdjCtor({
						lower: 0,
						upper: 100,
						step_increment: 1,
						page_increment: 10,
						value: 0
					});
					return new Ctor(props ? { adjustment: adj, ...props } : { adjustment: adj });
				}
				return props ? new Ctor(props) : new Ctor();
			}
		};
		resolvedDefinitionCache.set(key, def);
		return def;
	}

	// 4. Dynamic namespace prefix lookup (e.g. `<gtksource-view>`, `<gtk-calendar>`, `<adw-flap>`)
	const dashIdx = key.indexOf('-');
	if (dashIdx > 0) {
		const prefix = key.slice(0, dashIdx);
		const suffix = key.slice(dashIdx + 1);
		const mod =
			customNamespaces.get(prefix) ??
			(prefix === 'gtk'
				? getGI('Gtk', '4.0')
				: prefix === 'adw'
					? getGI('Adw', '1')
					: null);
		const Ctor = findClassInNamespace(mod, suffix);
		if (Ctor) {
			const def: WidgetDefinition = {
				container: inferContainerKind(Ctor),
				textMode: 'none',
				create: (props?: Record<string, any>) => (props ? new Ctor(props) : new Ctor())
			};
			resolvedDefinitionCache.set(key, def);
			return def;
		}
	}

	// 5. Fallback: search directly in Gtk namespace (e.g. `<ColorDialogButton>`, `<GraphicsOffload>`)
	const Gtk = getGI('Gtk', '4.0');
	const DirectCtor = findClassInNamespace(Gtk, tagName);
	if (DirectCtor) {
		const def: WidgetDefinition = {
			container: inferContainerKind(DirectCtor),
			textMode: 'none',
			create: (props?: Record<string, any>) => (props ? new DirectCtor(props) : new DirectCtor())
		};
		resolvedDefinitionCache.set(key, def);
		return def;
	}

	throw new Error(
		`[svelte-gjs] Unknown widget tag <${tagName}>. Register it via registerWidget("${tagName}", ...) ` +
			`or registerWidgetNamespace(...).`
	);
}
