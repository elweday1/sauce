/**
 * Property mapping, enum coercion, shorthands, and widget-specific adapters for GTK4/Adw/LayerShell.
 */

import { getGI } from '../runtime/gi.js';
import { logGtkWarn } from '../runtime/log.js';
import { safeRemoveController } from '../runtime/signal-scope.js';
import {
	applyAriaAttribute,
	coerceAccessibleRole,
	isAriaAttribute,
	resetAriaAttribute
} from '../runtime/a11y.js';
import { inlineStyleManager } from '../css/index.js';
import { applyLayerShellProp, isLayerShellProp } from '../layer-shell/index.js';
import { attachChildWidget, detachChildWidget } from './containers.js';
import { registerWidgetDisposer } from './disposers.js';
import type { GtkElementNode } from './nodes.js';
import type { GtkWidgetLike } from './types.js';

const snakeCaseCache = new Map<string, string>();

/** Convert camelCase or kebab-case to snake_case (GJS property convention). */
export function toSnakeCase(name: string): string {
	let cached = snakeCaseCache.get(name);
	if (cached !== undefined) return cached;
	cached = name
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replace(/-/g, '_')
		.toLowerCase();
	if (snakeCaseCache.size < 512) snakeCaseCache.set(name, cached);
	return cached;
}

/** Convert camelCase or snake_case to kebab-case (GParamSpec convention). */
export function toKebabCase(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/_/g, '-')
		.toLowerCase();
}

function normalizeEnumKey(value: string): string {
	return value.trim().toUpperCase().replace(/-/g, '_');
}

interface ManagedTooltipState {
	text: string | null;
	suppressed: boolean;
	boundRoot: object | null;
	notifyRootSigId: number;
	teardownRegistered: boolean;
}

interface RootTooltipManager {
	suppressed: Set<GtkElementNode>;
	clickCtrl: any | null;
	clickSigId: number;
	motionCtrl: any | null;
	motionMoveId: number;
	motionLeaveId: number;
}

const managedTooltipStates = new WeakMap<GtkElementNode, ManagedTooltipState>();
const tooltipWidgetToNode = new WeakMap<object, GtkElementNode>();
const registeredTooltipRoots = new WeakSet<object>();
const rootTooltipManagers = new WeakMap<object, RootTooltipManager>();

function safeDisconnectSignal(obj: any, id: number): void {
	if (!obj || !id || typeof obj.disconnect !== 'function') return;
	try {
		const GObject = getGI('GObject', '2.0');
		if (
			typeof GObject?.signal_handler_is_connected === 'function' &&
			typeof obj === 'object' &&
			GObject?.Object &&
			obj instanceof GObject.Object &&
			!GObject.signal_handler_is_connected(obj, id)
		) {
			return;
		}
		obj.disconnect(id);
	} catch {
		// ignore destroyed widget/controller
	}
}

registerWidgetDisposer((widget, node) => {
	// Clean up child tooltip state & pending notify::root signal so unmounted widgets are never re-armed
	const childState = managedTooltipStates.get(node);
	if (childState) {
		managedTooltipStates.delete(node);
		tooltipWidgetToNode.delete(widget);
		disconnectNotifyRoot(widget, childState);
		const boundRoot = childState.boundRoot;
		childState.boundRoot = null;
		childState.suppressed = false;
		if (boundRoot) {
			const parentMgr = rootTooltipManagers.get(boundRoot);
			if (parentMgr) {
				parentMgr.suppressed.delete(node);
				if (parentMgr.suppressed.size === 0) {
					detachRootRearmMotion(boundRoot, parentMgr);
				}
			}
		}
	}

	const mgr = rootTooltipManagers.get(widget);
	if (!mgr) return;
	rootTooltipManagers.delete(widget);
	registeredTooltipRoots.delete(widget);
	mgr.suppressed.clear();
	detachRootRearmMotion(widget, mgr);
	if (mgr.clickCtrl) {
		const ctrl = mgr.clickCtrl;
		const sigId = mgr.clickSigId;
		mgr.clickCtrl = null;
		mgr.clickSigId = 0;
		safeDisconnectSignal(ctrl, sigId);
		safeRemoveController(widget, ctrl);
	}
});

interface PendingImageFileLoad {
	token: number;
	cancellable: any | null;
}

/** Per-widget generation/cancellation guard for async `<picture file=...>` / `<image file=...>` loads. */
const pendingImageFileLoads = new WeakMap<object, PendingImageFileLoad>();
let imageFileLoadSeq = 0;

function cancelPendingImageFileLoad(widget: object): void {
	const prev = pendingImageFileLoads.get(widget);
	if (!prev) return;
	pendingImageFileLoads.delete(widget);
	try {
		prev.cancellable?.cancel?.();
	} catch {
		// ignore
	}
}

registerWidgetDisposer((widget) => cancelPendingImageFileLoad(widget));

/** SVG, symbolic and non-absolute (icon-name-like) values stay on the synchronous GTK fast path. */
function needsSyncImageFile(value: string): boolean {
	if (!value.startsWith('/') && !value.startsWith('file://')) return true;
	return /\.svgz?$|symbolic(\.png)?$/i.test(value);
}

/**
 * Decodes a raster file off the main thread (`Gio.File.read_async` + `GdkPixbuf.Pixbuf.new_from_stream_async`)
 * and applies the resulting texture if this is still the widget's latest `file` assignment.
 * Returns `false` when async APIs are unavailable so the caller can fall back to the sync path.
 */
function startImageFileLoadAsync(widget: any, tag: string, rawPath: string): boolean {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	const Gdk = getGI('Gdk', '4.0');
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	if (
		!Gio?.File?.new_for_path ||
		typeof GdkPixbuf?.Pixbuf?.new_from_stream_async !== 'function' ||
		typeof Gdk?.Texture?.new_for_pixbuf !== 'function'
	) {
		return false;
	}
	const applyTexture =
		tag === 'picture'
			? typeof widget.set_paintable === 'function'
				? (tex: any) => widget.set_paintable(tex)
				: null
			: typeof widget.set_from_paintable === 'function'
				? (tex: any) => widget.set_from_paintable(tex)
				: null;
	if (!applyTexture) return false;

	let path = rawPath;
	if (path.startsWith('file://')) {
		try {
			path = decodeURIComponent(path.slice(7));
		} catch {
			path = path.slice(7);
		}
	}

	const token = ++imageFileLoadSeq;
	const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
	pendingImageFileLoads.set(widget, { token, cancellable });
	const isCurrent = (): boolean => {
		if (pendingImageFileLoads.get(widget)?.token !== token) return false;
		try {
			return !widget.in_destruction?.();
		} catch {
			return false;
		}
	};
	const finish = (): void => {
		if (pendingImageFileLoads.get(widget)?.token === token) pendingImageFileLoads.delete(widget);
	};
	const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;
	const closeStream = (stream: any): void => {
		if (!stream) return;
		try {
			if (typeof stream.close_async === 'function') {
				stream.close_async(priority, null, (s: any, res: any) => {
					try {
						s.close_finish?.(res);
					} catch {
						// ignore
					}
				});
			} else {
				stream.close?.(null);
			}
		} catch {
			// ignore
		}
	};

	try {
		Gio.File.new_for_path(path).read_async(priority, cancellable, (f: any, openRes: any) => {
			let stream: any = null;
			try {
				stream = f.read_finish(openRes);
			} catch {
				finish();
				return;
			}
			if (!stream || !isCurrent()) {
				closeStream(stream);
				finish();
				return;
			}
			try {
				GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, (_s: any, decodeRes: any) => {
					let pixbuf: any;
					try {
						pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(decodeRes);
					} catch {
						pixbuf = null;
					}
					closeStream(stream);
					try {
						if (pixbuf && isCurrent()) {
							const tex = Gdk.Texture.new_for_pixbuf(pixbuf);
							if (tex) applyTexture(tex);
						}
					} catch {
						// widget may have been finalized mid-decode
					} finally {
						finish();
					}
				});
			} catch {
				closeStream(stream);
				finish();
			}
		});
	} catch {
		finish();
		return false;
	}
	return true;
}

function setNativeTooltipText(widget: any, text: string | null): void {
	if (typeof widget.set_tooltip_text === 'function') {
		widget.set_tooltip_text(text);
	} else {
		widget.tooltip_text = text;
	}
}

function getTooltipNativeRoot(widget: any): object | null {
	try {
		return (
			(typeof widget.get_native === 'function' ? widget.get_native() : null) ??
			(typeof widget.get_root === 'function' ? widget.get_root() : null) ??
			null
		);
	} catch {
		return null;
	}
}

function isWidgetOrAncestor(leaf: any, candidate: any): boolean {
	let cur = leaf;
	while (cur) {
		if (cur === candidate) return true;
		cur = typeof cur.get_parent === 'function' ? cur.get_parent() : null;
	}
	return false;
}

function detachRootRearmMotion(root: any, mgr: RootTooltipManager): void {
	const ctrl = mgr.motionCtrl;
	if (!ctrl) return;
	mgr.motionCtrl = null;
	const moveId = mgr.motionMoveId;
	const leaveId = mgr.motionLeaveId;
	mgr.motionMoveId = 0;
	mgr.motionLeaveId = 0;
	try {
		if (moveId) ctrl.disconnect?.(moveId);
		if (leaveId) ctrl.disconnect?.(leaveId);
		safeRemoveController(root, ctrl);
	} catch {
		// ignore destroyed root/controller
	}
}

function rearmTooltipNode(node: GtkElementNode, mgr?: RootTooltipManager): void {
	const st = managedTooltipStates.get(node);
	if (!st || !st.suppressed) {
		mgr?.suppressed.delete(node);
		return;
	}
	st.suppressed = false;
	mgr?.suppressed.delete(node);
	if (st.text != null && node.isMaterialized && node.widget && !node.widget.in_destruction?.()) {
		try {
			setNativeTooltipText(node.widget, st.text);
		} catch {
			// ignore destroyed widget
		}
	}
}

function ensureRootRearmMotion(root: any, mgr: RootTooltipManager, Gtk: any): void {
	if (mgr.motionCtrl || !Gtk?.EventControllerMotion || typeof root.add_controller !== 'function') {
		return;
	}
	try {
		const motion = new Gtk.EventControllerMotion();
		mgr.motionCtrl = motion;
		mgr.motionLeaveId = motion.connect('leave', () => {
			if (mgr.suppressed.size > 0) {
				for (const supNode of Array.from(mgr.suppressed)) {
					rearmTooltipNode(supNode, mgr);
				}
			}
			detachRootRearmMotion(root, mgr);
		});
		mgr.motionMoveId = motion.connect('motion', (_c: any, mx: number, my: number) => {
			if (mgr.suppressed.size === 0) {
				detachRootRearmMotion(root, mgr);
				return;
			}
			let hovered: any;
			try {
				hovered = typeof root.pick === 'function' ? root.pick(mx, my, Gtk.PickFlags?.DEFAULT ?? 0) : null;
			} catch {
				hovered = null;
			}
			for (const supNode of Array.from(mgr.suppressed)) {
				if (!supNode.widget || !isWidgetOrAncestor(hovered, supNode.widget)) {
					rearmTooltipNode(supNode, mgr);
				}
			}
			if (mgr.suppressed.size === 0) {
				detachRootRearmMotion(root, mgr);
			}
		});
		root.add_controller(motion);
	} catch {
		mgr.motionCtrl = null;
		mgr.motionMoveId = 0;
		mgr.motionLeaveId = 0;
	}
}

function registerRootTooltipHandler(root: any): RootTooltipManager | null {
	if (!root) return null;
	if (registeredTooltipRoots.has(root)) {
		return rootTooltipManagers.get(root) ?? null;
	}
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk || !Gtk.GestureClick || typeof root.add_controller !== 'function') {
		return null;
	}
	registeredTooltipRoots.add(root);
	const mgr: RootTooltipManager = {
		suppressed: new Set<GtkElementNode>(),
		clickCtrl: null,
		clickSigId: 0,
		motionCtrl: null,
		motionMoveId: 0,
		motionLeaveId: 0
	};
	rootTooltipManagers.set(root, mgr);

	try {
		const click = new Gtk.GestureClick({ button: 0 });
		if (Gtk.PropagationPhase?.CAPTURE !== undefined) {
			click.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
		}
		mgr.clickCtrl = click;
		mgr.clickSigId = click.connect('pressed', (_g: any, _n: number, x: number, y: number) => {
			let cur: any;
			try {
				cur = typeof root.pick === 'function' ? root.pick(x, y, Gtk.PickFlags?.DEFAULT ?? 0) : null;
			} catch {
				cur = null;
			}
			while (cur) {
				const hitNode = tooltipWidgetToNode.get(cur);
				if (hitNode) {
					const hitState = managedTooltipStates.get(hitNode);
					if (hitState && hitState.text != null) {
						hitState.suppressed = true;
						mgr.suppressed.add(hitNode);
						try {
							setNativeTooltipText(cur, null);
						} catch {
							// ignore
						}
					}
				}
				cur = typeof cur.get_parent === 'function' ? cur.get_parent() : null;
			}
			if (mgr.suppressed.size > 0) {
				ensureRootRearmMotion(root, mgr, Gtk);
			}
		});
		root.add_controller(click);
	} catch {
		// headless / mock root
	}
	return mgr;
}

function disconnectNotifyRoot(widget: any, state: ManagedTooltipState): void {
	if (state.notifyRootSigId) {
		safeDisconnectSignal(widget, state.notifyRootSigId);
	}
	state.notifyRootSigId = 0;
}

function ensureRootTooltipHandler(node: GtkElementNode, state: ManagedTooltipState): void {
	const widget = node.widget;
	if (!widget) return;
	const root = getTooltipNativeRoot(widget);
	if (root) {
		disconnectNotifyRoot(widget, state);
		if (state.boundRoot !== root && state.boundRoot) {
			rootTooltipManagers.get(state.boundRoot)?.suppressed.delete(node);
		}
		state.boundRoot = root;
		registerRootTooltipHandler(root);
		return;
	}
	if (!state.notifyRootSigId && typeof widget.connect === 'function') {
		try {
			state.notifyRootSigId = widget.connect('notify::root', () => {
				const cur = managedTooltipStates.get(node);
				if (!cur) return;
				const nextRoot = getTooltipNativeRoot(widget);
				if (!nextRoot) return;
				disconnectNotifyRoot(widget, cur);
				cur.boundRoot = nextRoot;
				registerRootTooltipHandler(nextRoot);
			});
		} catch {
			state.notifyRootSigId = 0;
		}
	}
}

/**
 * Sets a widget's native GTK tooltip (`set_tooltip_text`) and shares a single capture-phase
 * `Gtk.GestureClick` per `Gtk.Root`/`Gtk.Native` (tracked via `WeakSet`) to suppress active
 * tooltips immediately on click and re-arm once the pointer leaves the clicked widget.
 */
function applyManagedTooltip(node: GtkElementNode, text: string | null): void {
	const widget = node.widget;
	if (!widget) return;

	let state = managedTooltipStates.get(node);
	if (!state) {
		if (text == null) {
			if (widget.tooltip_text != null) {
				setNativeTooltipText(widget, null);
			}
			return;
		}
		state = {
			text,
			suppressed: false,
			boundRoot: null,
			notifyRootSigId: 0,
			teardownRegistered: false
		};
		managedTooltipStates.set(node, state);
		tooltipWidgetToNode.set(widget, node);

		if (!state.teardownRegistered) {
			state.teardownRegistered = true;
			node.listeners.push({
				type: '__managed-tooltip__',
				handler: () => {},
				cleanup: () => {
					const cur = managedTooltipStates.get(node);
					managedTooltipStates.delete(node);
					tooltipWidgetToNode.delete(widget);
					if (!cur) return;
					disconnectNotifyRoot(widget, cur);
					if (cur.boundRoot) {
						const mgr = rootTooltipManagers.get(cur.boundRoot);
						if (mgr) {
							mgr.suppressed.delete(node);
							if (mgr.suppressed.size === 0) {
								detachRootRearmMotion(cur.boundRoot, mgr);
							}
						}
						cur.boundRoot = null;
					}
				}
			});
		}

		ensureRootTooltipHandler(node, state);
		setNativeTooltipText(widget, text);
		return;
	}

	if (text == null) {
		state.text = null;
		state.suppressed = false;
		disconnectNotifyRoot(widget, state);
		if (state.boundRoot) {
			const mgr = rootTooltipManagers.get(state.boundRoot);
			if (mgr) {
				mgr.suppressed.delete(node);
				if (mgr.suppressed.size === 0) {
					detachRootRearmMotion(state.boundRoot, mgr);
				}
			}
		}
		if (widget.tooltip_text != null) {
			setNativeTooltipText(widget, null);
		}
		return;
	}

	if (!state.boundRoot) {
		ensureRootTooltipHandler(node, state);
	}
	if (state.text === text) {
		return;
	}
	state.text = text;
	if (!state.suppressed) {
		setNativeTooltipText(widget, text);
	}
}

/**
 * Coerces friendly string enum values to native GTK4 / Pango / Gdk enums.
 */
export const INTERACTIVE_CURSOR_TAGS = new Set([
	'button',
	'menubutton',
	'togglebutton',
	'checkbutton',
	'switch',
	'linkbutton',
	'scale',
	'dropdown',
	'comboboxtext',
	'calendar',
	'adw-splitbutton',
	'adw-split-button',
	'adw-actionrow',
	'adw-switchrow',
	'adw-comborow',
	'adw-expanderrow'
]);

const CURSOR_CACHE_MAX = 32;
const cursorCache = new Map<string, any>();

function getNamedCursor(name: string): any {
	if (!name) return null;
	if (cursorCache.has(name)) return cursorCache.get(name);
	const Gdk = getGI('Gdk', '4.0');
	if (!Gdk?.Cursor?.new_from_name) return null;
	try {
		const c = Gdk.Cursor.new_from_name(name, null);
		if (c) {
			if (cursorCache.size >= CURSOR_CACHE_MAX) {
				const oldest = cursorCache.keys().next().value;
				if (oldest !== undefined) cursorCache.delete(oldest);
			}
			cursorCache.set(name, c);
		}
		return c ?? null;
	} catch {
		return null;
	}
}

/**
 * Automatically applies a native `'pointer'` cursor to interactive GTK4 widgets
 * (`<button>`, `<menubutton>`, `<switch>`, `<scale>`, clickable `<box>`, etc.)
 * and clears it when `disabled` / `sensitive={false}` — unless the caller set
 * an explicit `cursor="..."` attribute.
 */
export function syncDefaultInteractiveCursor(node: GtkElementNode): void {
	if (node.hasExplicitCursor) return;
	const widget = node.widget;
	if (!widget || typeof widget.set_cursor !== 'function') return;
	const isInteractive = INTERACTIVE_CURSOR_TAGS.has(node.tag) || node.hasInteractiveClick;
	if (!isInteractive) return;
	const isSensitive =
		typeof widget.get_sensitive === 'function'
			? Boolean(widget.get_sensitive())
			: widget.sensitive !== false;
	const nextCursor = isSensitive ? getNamedCursor('pointer') : null;
	try {
		widget.set_cursor(nextCursor);
		// Gtk.MenuButton renders an internal Gtk.ToggleButton child; keep its cursor synced too
		if (node.tag === 'menubutton') {
			widget.get_first_child?.()?.set_cursor?.(nextCursor);
		}
	} catch {
		// ignore in mock environments
	}
}

function coerceInputHints(Gtk: any, value: any): any {
	const hintsEnum = Gtk?.InputHints;
	if (!hintsEnum) return value;
	const tokens = Array.isArray(value)
		? value.flatMap((v) => String(v).split(/[\s,|]+/))
		: typeof value === 'string'
			? value.split(/[\s,|]+/)
			: [];
	let mask = 0;
	let matched = false;
	for (const raw of tokens) {
		const k = normalizeEnumKey(raw);
		if (!k) continue;
		if (k in hintsEnum) {
			mask |= hintsEnum[k];
			matched = true;
		}
	}
	return matched ? mask : value;
}

const staticEnumCache = new Map<string, number>();

function resolveStaticEnumValue(snakeKey: string, value: string): any {
	const cacheKey = `${snakeKey}\0${value}`;
	const hit = staticEnumCache.get(cacheKey);
	if (hit !== undefined) return hit;

	if (snakeKey === 'accessible_role') {
		const role = coerceAccessibleRole(value);
		if (typeof role === 'number' && staticEnumCache.size < 512) {
			staticEnumCache.set(cacheKey, role);
		}
		return role;
	}

	const Gtk = getGI('Gtk', '4.0');
	const Pango = getGI('Pango', '1.0');
	const Adw = getGI('Adw', '1');
	const key = normalizeEnumKey(value);
	let resolved: any = value;

	switch (snakeKey) {
		case 'orientation':
			if (Gtk?.Orientation && key in Gtk.Orientation) resolved = Gtk.Orientation[key];
			break;

		case 'halign':
		case 'valign':
			if (Gtk?.Align && key in Gtk.Align) resolved = Gtk.Align[key];
			break;

		case 'ellipsize':
			if (Pango?.EllipsizeMode && key in Pango.EllipsizeMode) resolved = Pango.EllipsizeMode[key];
			break;

		case 'wrap_mode':
			if (Pango?.WrapMode && key in Pango.WrapMode) resolved = Pango.WrapMode[key];
			break;

		case 'justify':
			if (Gtk?.Justification && key in Gtk.Justification) resolved = Gtk.Justification[key];
			break;

		case 'hscrollbar_policy':
		case 'vscrollbar_policy':
			if (Gtk?.PolicyType && key in Gtk.PolicyType) resolved = Gtk.PolicyType[key];
			break;

		case 'selection_mode':
			if (Gtk?.SelectionMode && key in Gtk.SelectionMode) resolved = Gtk.SelectionMode[key];
			break;

		case 'content_fit':
			if (Gtk?.ContentFit && key in Gtk.ContentFit) resolved = Gtk.ContentFit[key];
			break;

		case 'baseline_position':
			if (Gtk?.BaselinePosition && key in Gtk.BaselinePosition) resolved = Gtk.BaselinePosition[key];
			break;

		case 'overflow':
			if (Gtk?.Overflow && key in Gtk.Overflow) resolved = Gtk.Overflow[key];
			break;

		case 'position':
			if (Gtk?.PositionType && key in Gtk.PositionType) resolved = Gtk.PositionType[key];
			break;

		case 'input_purpose':
			if (Gtk?.InputPurpose && key in Gtk.InputPurpose) resolved = Gtk.InputPurpose[key];
			break;

		case 'icon_size':
			if (Gtk?.IconSize && key in Gtk.IconSize) resolved = Gtk.IconSize[key];
			break;

		case 'graphics_offload_enabled':
			if (Gtk?.GraphicsOffloadEnabled && key in Gtk.GraphicsOffloadEnabled) {
				resolved = Gtk.GraphicsOffloadEnabled[key];
			}
			break;

		case 'toolbar_style':
		case 'top_bar_style':
		case 'bottom_bar_style':
			if (Adw?.ToolbarStyle && key in Adw.ToolbarStyle) resolved = Adw.ToolbarStyle[key];
			break;

		case 'color_scheme':
			if (Adw?.ColorScheme && key in Adw.ColorScheme) resolved = Adw.ColorScheme[key];
			break;

		case 'length_unit':
		case 'unit':
			if (Adw?.LengthUnit && key in Adw.LengthUnit) resolved = Adw.LengthUnit[key];
			break;

		case 'arrow_type':
			if (Gtk?.ArrowType && key in Gtk.ArrowType) resolved = Gtk.ArrowType[key];
			break;

		case 'corner_type':
		case 'window_placement':
			if (Gtk?.CornerType && key in Gtk.CornerType) resolved = Gtk.CornerType[key];
			break;
	}

	if (typeof resolved === 'number' && staticEnumCache.size < 512) {
		staticEnumCache.set(cacheKey, resolved);
	}
	return resolved;
}

function coerceEnumValue(widget: GtkWidgetLike | null, snakeKey: string, value: any): any {
	if (snakeKey === 'input_hints' && (typeof value === 'string' || Array.isArray(value))) {
		return coerceInputHints(getGI('Gtk', '4.0'), value);
	}
	if (typeof value !== 'string') return value;

	if (snakeKey === 'transition_type') {
		const Gtk = getGI('Gtk', '4.0');
		const key = normalizeEnumKey(value);
		if (Gtk?.Revealer && widget instanceof Gtk.Revealer) {
			if (Gtk.RevealerTransitionType && key in Gtk.RevealerTransitionType) {
				return Gtk.RevealerTransitionType[key];
			}
		}
		if (Gtk?.Stack && widget instanceof Gtk.Stack) {
			if (Gtk.StackTransitionType && key in Gtk.StackTransitionType) {
				return Gtk.StackTransitionType[key];
			}
		}
		return value;
	}

	if (snakeKey === 'cursor') {
		return getNamedCursor(value);
	}

	return resolveStaticEnumValue(snakeKey, value);
}

/**
 * Ensures a Gtk.Range / Gtk.Scale / Gtk.SpinButton has a Gtk.Adjustment and updates it cleanly.
 */
function ensureAdjustment(widget: GtkWidgetLike): any {
	let adj = widget.get_adjustment?.() ?? widget.adjustment;
	if (!adj) {
		const Gtk = getGI('Gtk', '4.0');
		if (Gtk?.Adjustment) {
			adj = new Gtk.Adjustment({
				lower: 0,
				upper: 100,
				step_increment: 1,
				page_increment: 10,
				value: 0
			});
			widget.set_adjustment?.(adj);
		}
	}
	return adj;
}

/**
 * Applies CSS classes to a widget by diffing against previously managed classes,
 * preserving GTK built-in classes (e.g. `.text-button`) and classes added by
 * attachments (`blurTarget`, `animatePopover`, etc.).
 */
function stringArraysEqual(a: string[], b: string[]): boolean {
	if (a === b) return true;
	const len = a.length;
	if (len !== b.length) return false;
	for (let i = 0; i < len; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

export function syncCssClasses(node: GtkElementNode): void {
	const next = node.getEffectiveClasses();
	const prev = node.appliedClasses;
	if (stringArraysEqual(prev, next)) return;

	const widget = node.widget;
	if (typeof widget.add_css_class === 'function' && typeof widget.remove_css_class === 'function') {
		const prevLen = prev.length;
		const nextLen = next.length;

		if (prevLen === 0) {
			for (let i = 0; i < nextLen; i++) {
				widget.add_css_class(next[i]);
			}
		} else if (nextLen === 0) {
			for (let i = 0; i < prevLen; i++) {
				widget.remove_css_class(prev[i]);
			}
		} else if (prevLen + nextLen <= 12) {
			for (let i = 0; i < prevLen; i++) {
				const cls = prev[i];
				if (next.indexOf(cls) === -1) {
					widget.remove_css_class(cls);
				}
			}
			for (let i = 0; i < nextLen; i++) {
				const cls = next[i];
				if (prev.indexOf(cls) === -1) {
					widget.add_css_class(cls);
				}
			}
		} else {
			const nextSet = new Set(next);
			for (let i = 0; i < prevLen; i++) {
				const cls = prev[i];
				if (!nextSet.has(cls)) {
					widget.remove_css_class(cls);
				}
			}
			const prevSet = new Set(prev);
			for (let i = 0; i < nextLen; i++) {
				const cls = next[i];
				if (!prevSet.has(cls)) {
					widget.add_css_class(cls);
				}
			}
		}
		node.appliedClasses = next.slice();
	} else if (typeof widget.set_css_classes === 'function') {
		widget.set_css_classes(next);
		node.appliedClasses = next.slice();
	} else {
		widget.css_classes = next;
		node.appliedClasses = next.slice();
	}
}

const EMPTY_CLASS_LIST: string[] = [];
const classListCache = new Map<string, string[]>();

/**
 * Parses class input (string or string[]) into class tokens (caches repeated string class lists).
 */
export function parseClassList(value: any): string[] {
	if (value == null || value === false) return EMPTY_CLASS_LIST;
	if (typeof value === 'string') {
		const hit = classListCache.get(value);
		if (hit !== undefined) return hit;
		const trimmed = value.trim();
		const res = !trimmed
			? EMPTY_CLASS_LIST
			: trimmed.includes(' ') || trimmed.includes('\t') || trimmed.includes('\n')
				? trimmed.split(/\s+/)
				: [trimmed];
		if (classListCache.size < 256) classListCache.set(value, res);
		return res;
	}
	if (Array.isArray(value)) {
		const out: string[] = [];
		for (let i = 0; i < value.length; i++) {
			const v = value[i];
			if (typeof v !== 'string') continue;
			const trimmed = v.trim();
			if (!trimmed) continue;
			if (trimmed.includes(' ') || trimmed.includes('\t') || trimmed.includes('\n')) {
				const parts = trimmed.split(/\s+/);
				for (let j = 0; j < parts.length; j++) {
					if (parts[j]) out.push(parts[j]);
				}
			} else {
				out.push(trimmed);
			}
		}
		return out;
	}
	return EMPTY_CLASS_LIST;
}

function coerceBoolAttr(value: any): boolean {
	// Svelte compiles boolean HTML attributes (e.g. `<button disabled>` or `checked={true}`) as `''`
	if (value === '') return true;
	if (value === 'false' || value === '0') return false;
	return Boolean(value);
}

type DeferredPropKind =
	| { readonly kind: 'bool'; readonly target?: string; readonly invert?: boolean }
	| { readonly kind: 'num'; readonly target?: string }
	| { readonly kind: 'int'; readonly target?: string }
	| { readonly kind: 'str'; readonly target?: string }
	| { readonly kind: 'enum'; readonly target?: string }
	| { readonly kind: 'opacity' }
	| { readonly kind: 'visible' }
	| { readonly kind: 'label' }
	| { readonly kind: 'name' }
	| { readonly kind: 'margin'; readonly targets: readonly string[] }
	| { readonly kind: 'expand' }
	| { readonly kind: 'revealer_duration' };

const UNIVERSAL_DEFERRED_PROPS: Readonly<Record<string, DeferredPropKind>> = {
	margin: { kind: 'margin', targets: ['margin_top', 'margin_bottom', 'margin_start', 'margin_end'] },
	margin_x: { kind: 'margin', targets: ['margin_start', 'margin_end'] },
	margin_y: { kind: 'margin', targets: ['margin_top', 'margin_bottom'] },
	margin_top: { kind: 'int' },
	margin_bottom: { kind: 'int' },
	margin_start: { kind: 'int' },
	margin_end: { kind: 'int' },
	width_request: { kind: 'int' },
	height_request: { kind: 'int' },
	opacity: { kind: 'opacity' },
	disabled: { kind: 'bool', target: 'sensitive', invert: true },
	sensitive: { kind: 'bool', target: 'sensitive' },
	visible: { kind: 'visible' },
	id: { kind: 'name' },
	name: { kind: 'name' },
	expand: { kind: 'expand' },
	hexpand: { kind: 'bool' },
	vexpand: { kind: 'bool' },
	focusable: { kind: 'bool' },
	can_focus: { kind: 'bool' },
	can_target: { kind: 'bool' },
	halign: { kind: 'enum' },
	valign: { kind: 'enum' },
	overflow: { kind: 'enum' }
};

const TAG_DEFERRED_PROPS: Readonly<Record<string, Readonly<Record<string, DeferredPropKind>>>> = {
	box: { orientation: { kind: 'enum' }, spacing: { kind: 'int' }, homogeneous: { kind: 'bool' } },
	hbox: { orientation: { kind: 'enum' }, spacing: { kind: 'int' }, homogeneous: { kind: 'bool' } },
	vbox: { orientation: { kind: 'enum' }, spacing: { kind: 'int' }, homogeneous: { kind: 'bool' } },
	label: {
		label: { kind: 'label' },
		xalign: { kind: 'num' },
		yalign: { kind: 'num' },
		ellipsize: { kind: 'enum' },
		wrap: { kind: 'bool' },
		wrap_mode: { kind: 'enum' },
		justify: { kind: 'enum' },
		lines: { kind: 'int' },
		width_chars: { kind: 'int' },
		max_width_chars: { kind: 'int' },
		selectable: { kind: 'bool' }
	},
	button: { label: { kind: 'label' }, has_frame: { kind: 'bool' } },
	togglebutton: {
		label: { kind: 'label' },
		has_frame: { kind: 'bool' },
		active: { kind: 'bool', target: 'active' },
		checked: { kind: 'bool', target: 'active' }
	},
	checkbutton: {
		label: { kind: 'label' },
		active: { kind: 'bool', target: 'active' },
		checked: { kind: 'bool', target: 'active' }
	},
	menubutton: {
		label: { kind: 'label' },
		has_frame: { kind: 'bool' },
		icon_name: { kind: 'str' }
	},
	image: { icon_name: { kind: 'str' }, pixel_size: { kind: 'int' } },
	scrolledwindow: {
		hscrollbar_policy: { kind: 'enum' },
		vscrollbar_policy: { kind: 'enum' },
		propagate_natural_width: { kind: 'bool' },
		propagate_natural_height: { kind: 'bool' },
		min_content_width: { kind: 'int' },
		max_content_width: { kind: 'int' },
		min_content_height: { kind: 'int' },
		max_content_height: { kind: 'int' },
		has_frame: { kind: 'bool' }
	},
	grid: {
		column_spacing: { kind: 'int' },
		row_spacing: { kind: 'int' },
		column_homogeneous: { kind: 'bool' },
		row_homogeneous: { kind: 'bool' }
	},
	revealer: {
		reveal_child: { kind: 'bool' },
		transition_duration: { kind: 'revealer_duration' }
	},
	levelbar: {
		min: { kind: 'num', target: 'min_value' },
		min_value: { kind: 'num' },
		max: { kind: 'num', target: 'max_value' },
		max_value: { kind: 'num' },
		value: { kind: 'num' }
	}
};

function queueCtorProp(node: GtkElementNode, key: string, val: any): void {
	if (!node.pendingCtorProps) node.pendingCtorProps = {};
	node.pendingCtorProps[key] = val;
}

function tryQueueDeferredProperty(node: GtkElementNode, rawKey: string, value: any): boolean {
	switch (rawKey) {
		case 'class':
		case 'className':
		case 'css-classes':
		case 'cssClasses':
		case 'css_classes': {
			if (typeof value === 'string') {
				if (node.lastClassRaw === value) return true;
				node.lastClassRaw = value;
			} else {
				node.lastClassRaw = null;
			}
			const nextClasses = parseClassList(value);
			if (!stringArraysEqual(node.userClasses, nextClasses)) {
				node.userClasses = nextClasses;
			}
			return true;
		}
		case 'type':
		case 'area':
		case 'place':
		case 'slot':
			node.slot = value != null ? String(value) : null;
			return true;
		case 'col':
		case 'column':
			node.grid.col = Number(value);
			return true;
		case 'row':
			node.grid.row = Number(value);
			return true;
		case 'colspan':
		case 'grid-width':
			node.grid.colspan = Number(value);
			return true;
		case 'rowspan':
		case 'grid-height':
			node.grid.rowspan = Number(value);
			return true;
		case 'stack-name':
			node.stack.name = value != null ? String(value) : undefined;
			return true;
		case 'tab-title':
		case 'stack-title': {
			const nextTitle = value != null ? String(value) : undefined;
			node.stack.title = nextTitle;
			node.notebook.title = nextTitle;
			return true;
		}
		case 'stack-icon':
			node.stack.iconName = value != null ? String(value) : undefined;
			return true;
	}

	// 3. Construct-safe GObject properties
	const snakeKey = toSnakeCase(rawKey);
	const spec = TAG_DEFERRED_PROPS[node.tag]?.[snakeKey] ?? UNIVERSAL_DEFERRED_PROPS[snakeKey];
	if (!spec) return false;

	const targetKey = 'target' in spec && spec.target ? spec.target : snakeKey;

	switch (spec.kind) {
		case 'bool': {
			const b = coerceBoolAttr(value);
			queueCtorProp(node, targetKey, spec.invert ? !b : b);
			return true;
		}
		case 'num': {
			const n = Number(value);
			if (!Number.isFinite(n)) return false;
			queueCtorProp(node, targetKey, n);
			return true;
		}
		case 'int': {
			const n = Number(value);
			if (!Number.isFinite(n)) return false;
			queueCtorProp(node, targetKey, Math.round(n));
			return true;
		}
		case 'str':
			if (value == null) return false;
			queueCtorProp(node, targetKey, String(value));
			return true;
		case 'enum': {
			const coerced = coerceEnumValue(null, snakeKey, value);
			if (typeof coerced !== 'number') return false;
			queueCtorProp(node, targetKey, coerced);
			return true;
		}
		case 'opacity': {
			const n = Number(value);
			if (!Number.isFinite(n)) return false;
			queueCtorProp(node, 'opacity', Math.max(0, Math.min(1, n)));
			return true;
		}
		case 'visible': {
			const vis = coerceBoolAttr(value);
			node.explicitVisible = vis;
			queueCtorProp(node, 'visible', vis);
			return true;
		}
		case 'label':
			node.hasExplicitLabel = value != null;
			if (value == null) return false;
			queueCtorProp(node, 'label', String(value));
			return true;
		case 'name': {
			const str = String(value ?? '');
			if (node.stack.name === undefined) {
				node.stack.name = value != null ? String(value) : undefined;
			}
			queueCtorProp(node, 'name', str);
			return true;
		}
		case 'margin': {
			const n = Math.round(Number(value) || 0);
			for (const t of spec.targets) queueCtorProp(node, t, n);
			return true;
		}
		case 'expand': {
			const b = coerceBoolAttr(value);
			queueCtorProp(node, 'hexpand', b);
			queueCtorProp(node, 'vexpand', b);
			return true;
		}
		case 'revealer_duration': {
			const raw = Math.round(Number(value) || 0);
			queueCtorProp(node, 'transition_duration', raw <= 0 ? 1 : raw);
			return true;
		}
	}
}

export function applyBatchedFallbackProps(node: GtkElementNode, props: Record<string, any>): void {
	for (const [k, v] of Object.entries(props)) {
		setGtkProperty(node, k, v);
	}
}

/**
 * Applies an attribute/property to a `GtkElementNode` and its underlying GTK widget.
 */
export function setGtkProperty(node: GtkElementNode, rawKey: string, value: any): void {
	if (!node.isMaterialized && tryQueueDeferredProperty(node, rawKey, value)) {
		return;
	}

	const widget = node.widget;

	// 1. Custom widget-level property hook takes first priority
	if (node.def.setProp && node.def.setProp(widget, rawKey, value, node)) {
		return;
	}

	// 2. CSS class handling (`class`, `className`, `css-classes`, `cssClasses`, `css_classes`)
	if (
		rawKey === 'class' ||
		rawKey === 'className' ||
		rawKey === 'css-classes' ||
		rawKey === 'cssClasses' ||
		rawKey === 'css_classes'
	) {
		if (typeof value === 'string') {
			if (node.lastClassRaw === value) return;
			node.lastClassRaw = value;
		} else {
			node.lastClassRaw = null;
		}
		const nextClasses = parseClassList(value);
		if (stringArraysEqual(node.userClasses, nextClasses)) return;
		node.userClasses = nextClasses;
		syncCssClasses(node);
		return;
	}

	// 3. Inline CSS style handling (`style`, `style:*` compiled by Svelte into `style` attribute)
	//    Fast-paths pure `opacity` directly onto `widget.set_opacity()` with zero CssProvider churn.
	if (rawKey === 'style') {
		const cssText = typeof value === 'string' ? value.trim() : '';
		const nextClass = inlineStyleManager.acquire(cssText, node.inlineStyleClass, widget);
		if (nextClass !== node.inlineStyleClass) {
			node.inlineStyleClass = nextClass;
			syncCssClasses(node);
		}
		return;
	}

	// 3b. Accessibility (`accessible-role`, `aria-*`) and RTL (`dir`)
	if (isAriaAttribute(rawKey)) {
		if (applyAriaAttribute(widget, rawKey, value)) {
			return;
		}
	}

	// 4. Inline `setup={(widget) => () => cleanup()}` hook
	if (rawKey === 'setup') {
		if (typeof value === 'function' && !node.setupRan) {
			node.setupRan = true;
			const cleanup = value(widget, node);
			if (typeof cleanup === 'function') {
				node.setupCleanup = cleanup;
			}
		}
		return;
	}

	// 5. Structural child metadata for containers (CenterBox, Paned, HeaderBar, Grid, Fixed, Stack, Notebook)
	// Note: Svelte reserves `slot="..."` for component slots, so `type`, `area`, and `place` are primary!
	if (rawKey === 'type' || rawKey === 'area' || rawKey === 'place' || rawKey === 'slot') {
		const nextSlot = value != null ? String(value) : null;
		const changed = node.slot !== nextSlot;
		if (changed && node.attached && node.parent?.nodeType === 'element') {
			// Detach under old slot, update slot, re-attach under new slot
			detachChildWidget(node.parent, node, widget);
			node.slot = nextSlot;
			attachChildWidget(node.parent, node, widget);
		} else {
			node.slot = nextSlot;
		}
		return;
	}
	if (
		rawKey === 'col' ||
		rawKey === 'column' ||
		rawKey === 'row' ||
		rawKey === 'colspan' ||
		rawKey === 'grid-width' ||
		rawKey === 'rowspan' ||
		rawKey === 'grid-height'
	) {
		const num = Number(value);
		const prev = { ...node.grid };
		if (rawKey === 'col' || rawKey === 'column') node.grid.col = num;
		else if (rawKey === 'row') node.grid.row = num;
		else if (rawKey === 'colspan' || rawKey === 'grid-width') node.grid.colspan = num;
		else if (rawKey === 'rowspan' || rawKey === 'grid-height') node.grid.rowspan = num;

		const changed =
			prev.col !== node.grid.col ||
			prev.row !== node.grid.row ||
			prev.colspan !== node.grid.colspan ||
			prev.rowspan !== node.grid.rowspan;
		if (changed && node.attached && node.parent?.nodeType === 'element' && node.parent.containerKind === 'grid') {
			const layoutChild = node.parent.widget?.get_layout_manager?.()?.get_layout_child?.(widget);
			if (layoutChild && 'column' in layoutChild && 'row' in layoutChild) {
				// Update Gtk.GridLayoutChild IN-PLACE without unparenting (preserves focus & active gestures!)
				// CRITICAL: never assign `undefined` to column_span / row_span (GJS coerces undefined -> 0, collapsing tiles!)
				layoutChild.column = node.grid.col ?? 0;
				layoutChild.row = node.grid.row ?? 0;
				layoutChild.column_span = Math.max(1, node.grid.colspan ?? 1);
				layoutChild.row_span = Math.max(1, node.grid.rowspan ?? 1);
			} else {
				detachChildWidget(node.parent, node, widget);
				attachChildWidget(node.parent, node, widget);
			}
		}
		return;
	}
	if (rawKey === 'x' || rawKey === 'y') {
		if (node.parent?.nodeType === 'element' && node.parent.containerKind === 'fixed') {
			node.fixed = {
				x: rawKey === 'x' ? Number(value) : (node.fixed?.x ?? 0),
				y: rawKey === 'y' ? Number(value) : (node.fixed?.y ?? 0)
			};
			if (node.attached && typeof node.parent.widget.move === 'function') {
				node.parent.widget.move(widget, node.fixed.x, node.fixed.y);
			}
			return;
		}
		if (rawKey === 'x' || rawKey === 'y') {
			node.fixed = {
				x: rawKey === 'x' ? Number(value) : (node.fixed?.x ?? 0),
				y: rawKey === 'y' ? Number(value) : (node.fixed?.y ?? 0)
			};
			// Fall through only if the widget itself has an x/y property (e.g. non-Fixed)
			if (!(rawKey in widget)) return;
		}
	}
	if (rawKey === 'stack-name' || (rawKey === 'name' && isStackParent(node))) {
		const nextName = value != null ? String(value) : undefined;
		const changed = node.stack.name !== nextName;
		node.stack.name = nextName;
		if (changed && node.attached && node.parent?.nodeType === 'element' && isStackParent(node)) {
			detachChildWidget(node.parent, node, widget);
			attachChildWidget(node.parent, node, widget);
		}
		if (rawKey === 'stack-name') return;
	}
	if (rawKey === 'tab-title' || rawKey === 'stack-title') {
		const nextTitle = value != null ? String(value) : undefined;
		const changed = node.stack.title !== nextTitle || node.notebook.title !== nextTitle;
		node.stack.title = nextTitle;
		node.notebook.title = nextTitle;
		if (changed && node.attached && node.parent?.nodeType === 'element') {
			if (node.parent.containerKind === 'notebook') {
				if (typeof node.parent.widget.set_tab_label_text === 'function') {
					node.parent.widget.set_tab_label_text(widget, nextTitle ?? '');
				} else {
					detachChildWidget(node.parent, node, widget);
					attachChildWidget(node.parent, node, widget);
				}
			} else if (isStackParent(node)) {
				const page = node.parent.widget.get_page?.(widget);
				if (page && 'title' in page) {
					page.title = nextTitle ?? '';
				} else {
					detachChildWidget(node.parent, node, widget);
					attachChildWidget(node.parent, node, widget);
				}
			}
		}
		return;
	}
	if (rawKey === 'stack-icon') {
		const nextIcon = value != null ? String(value) : undefined;
		const changed = node.stack.iconName !== nextIcon;
		node.stack.iconName = nextIcon;
		if (changed && node.attached && node.parent?.nodeType === 'element' && isStackParent(node)) {
			const page = node.parent.widget.get_page?.(widget);
			if (page && 'icon_name' in page) {
				page.icon_name = nextIcon ?? '';
			} else {
				detachChildWidget(node.parent, node, widget);
				attachChildWidget(node.parent, node, widget);
			}
		}
		return;
	}
	// If `title` is used on a direct child of Stack/ViewStack/Notebook and the widget has no title property
	if (rawKey === 'title' && !(rawKey in widget)) {
		node.stack.title = value != null ? String(value) : undefined;
		node.notebook.title = value != null ? String(value) : undefined;
		return;
	}

	// 6. Margin shorthands (`margin`, `margin-x`/`marginX`, `margin-y`/`marginY`)
	const snakeKey = toSnakeCase(rawKey);
	if (snakeKey === 'margin') {
		const n = Number(value) || 0;
		widget.margin_top = n;
		widget.margin_bottom = n;
		widget.margin_start = n;
		widget.margin_end = n;
		return;
	}
	if (snakeKey === 'margin_x') {
		const n = Number(value) || 0;
		widget.margin_start = n;
		widget.margin_end = n;
		return;
	}
	if (snakeKey === 'margin_y') {
		const n = Number(value) || 0;
		widget.margin_top = n;
		widget.margin_bottom = n;
		return;
	}

	// 7. Web-friendly aliases (`disabled`, `sensitive`, `cursor`, `visible`, `id`, `expand`, `tooltip`)
	if (snakeKey === 'disabled') {
		widget.sensitive = !coerceBoolAttr(value);
		syncDefaultInteractiveCursor(node);
		return;
	}
	if (snakeKey === 'sensitive') {
		widget.sensitive = coerceBoolAttr(value);
		syncDefaultInteractiveCursor(node);
		return;
	}
	if (snakeKey === 'cursor') {
		const str = typeof value === 'string' ? value.trim() : '';
		node.hasExplicitCursor = Boolean(str);
		if (str) {
			const c = getNamedCursor(str);
			if (typeof widget.set_cursor === 'function') {
				widget.set_cursor(c);
			} else {
				widget.cursor = c;
			}
		} else {
			if (typeof widget.set_cursor === 'function') {
				widget.set_cursor(null);
			} else {
				widget.cursor = null;
			}
			syncDefaultInteractiveCursor(node);
		}
		return;
	}
	if (snakeKey === 'visible') {
		const vis = coerceBoolAttr(value);
		node.explicitVisible = vis;
		if (typeof widget.in_destruction === 'function' && widget.in_destruction()) {
			return;
		}
		if (typeof widget.set_visible === 'function') {
			widget.set_visible(vis);
		} else {
			widget.visible = vis;
		}
		return;
	}
	if (snakeKey === 'id' || snakeKey === 'name') {
		if (node.stack.name === undefined) {
			node.stack.name = value != null ? String(value) : undefined;
		}
		if (typeof widget.set_name === 'function') {
			widget.set_name(String(value ?? ''));
		} else {
			widget.name = String(value ?? '');
		}
		return;
	}
	if (snakeKey === 'expand') {
		const b = coerceBoolAttr(value);
		widget.hexpand = b;
		widget.vexpand = b;
		return;
	}
	if (snakeKey === 'tooltip' || snakeKey === 'tooltip_text') {
		applyManagedTooltip(node, value == null ? null : String(value));
		return;
	}
	if (snakeKey === 'label') {
		node.hasExplicitLabel = value != null;
	}

	// 8. Gtk4LayerShell properties on windows (`layer`, `anchor`, `exclusivity`, `keymode`, `namespace`, `monitor`, `layer-margin-*`)
	if (node.def.isWindow && isLayerShellProp(snakeKey)) {
		if (applyLayerShellProp(widget, snakeKey, value)) {
			return;
		}
	}

	// 9. Widget-specific ergonomic adapters
	if (applyWidgetSpecificProperty(node, widget, snakeKey, value)) {
		return;
	}

	// 10. Generic GObject property assignment with enum coercion
	const coerced = coerceEnumValue(widget, snakeKey, value);
	applyRawProperty(widget, snakeKey, rawKey, coerced);
}

function isStackParent(node: GtkElementNode): boolean {
	return (
		node.parent?.nodeType === 'element' &&
		(node.parent.containerKind === 'stack' || node.parent.containerKind === 'viewstack')
	);
}

const pendingStackVisibleChild = new WeakMap<object, string>();

function applyWidgetSpecificProperty(
	node: GtkElementNode,
	widget: GtkWidgetLike,
	snakeKey: string,
	value: any
): boolean {
	const tag = node.tag;

	// Gtk.Stack / Adw.ViewStack: defer visible_child_name when Svelte hasn't flushed newly mounted children yet
	if ((tag === 'stack' || tag === 'viewstack') && snakeKey === 'visible_child_name') {
		const name = value == null ? '' : String(value);
		if (!name) return true;
		if (typeof widget.get_child_by_name === 'function' && !widget.get_child_by_name(name)) {
			pendingStackVisibleChild.set(widget, name);
			queueMicrotask(() => {
				if (pendingStackVisibleChild.get(widget) !== name) return;
				pendingStackVisibleChild.delete(widget);
				try {
					if (widget.get_child_by_name?.(name)) {
						widget.set_visible_child_name?.(name);
					}
				} catch {
					// ignore disposed stack
				}
			});
			return true;
		}
		pendingStackVisibleChild.delete(widget);
		if (typeof widget.set_visible_child_name === 'function') {
			widget.set_visible_child_name(name);
		} else {
			widget.visible_child_name = name;
		}
		return true;
	}

	// Scale / SpinButton adjustment props: min, max, step, page_size, value
	if (tag === 'scale' || tag === 'spinbutton' || tag === 'adw-spinrow') {
		if (snakeKey === 'min' || snakeKey === 'lower') {
			const adj = ensureAdjustment(widget);
			if (adj) adj.lower = Number(value);
			return true;
		}
		if (snakeKey === 'max' || snakeKey === 'upper') {
			const adj = ensureAdjustment(widget);
			if (adj) adj.upper = Number(value);
			return true;
		}
		if (snakeKey === 'step' || snakeKey === 'step_increment') {
			const adj = ensureAdjustment(widget);
			if (adj) adj.step_increment = Number(value);
			return true;
		}
		if (snakeKey === 'page_increment' || snakeKey === 'page_size') {
			const adj = ensureAdjustment(widget);
			if (adj) adj[snakeKey] = Number(value);
			return true;
		}
		if (snakeKey === 'value') {
			const num = Number(value);
			if (Number.isNaN(num)) return true;
			const cur = typeof widget.get_value === 'function' ? widget.get_value() : widget.value;
			if (cur !== num) {
				if (typeof widget.set_value === 'function') {
					widget.set_value(num);
				} else {
					widget.value = num;
				}
			}
			return true;
		}
	}

	// Entry / SearchEntry / PasswordEntry / Adw.EntryRow: cursor-safe text/value
	if (
		tag === 'entry' ||
		tag === 'searchentry' ||
		tag === 'passwordentry' ||
		tag === 'adw-entryrow' ||
		tag === 'adw-passwordentryrow'
	) {
		if (snakeKey === 'value' || snakeKey === 'text') {
			const str = value == null ? '' : String(value);
			const cur = typeof widget.get_text === 'function' ? widget.get_text() : widget.text;
			if (cur !== str) {
				if (typeof widget.set_text === 'function') {
					widget.set_text(str);
				} else {
					widget.text = str;
				}
			}
			return true;
		}
	}

	// TextView: text prop syncs Gtk.TextBuffer without unnecessary resets
	if (tag === 'textview' && (snakeKey === 'text' || snakeKey === 'value')) {
		const str = value == null ? '' : String(value);
		const buf = widget.get_buffer?.();
		if (buf) {
			if (buf.text !== str) {
				buf.set_text(str, -1);
			}
		}
		return true;
	}

	// Label: markup prop
	if (tag === 'label' && snakeKey === 'markup') {
		node.hasExplicitLabel = true;
		if (typeof widget.set_markup === 'function') {
			widget.set_markup(String(value ?? ''));
		} else {
			widget.label = String(value ?? '');
		}
		return true;
	}

	// Revealer: prevent GTK4 GtkRevealer stalls when transition-duration === 0 (instant motion).
	// NOTE: Switching to Gtk.RevealerTransitionType.NONE causes GTK4 GtkRevealer to still reserve
	// its child's full height-request when reveal_child=false (e.g. Launcher compact mode).
	// Clamping to 1ms preserves exact collapse geometry while snapping instantaneously in 1 frame.
	if (tag === 'revealer' && snakeKey === 'transition_duration') {
		const raw = Math.round(Number(value) || 0);
		const dur = raw <= 0 ? 1 : raw;
		if (typeof widget.set_transition_duration === 'function') {
			widget.set_transition_duration(dur);
		} else {
			widget.transition_duration = dur;
		}
		return true;
	}

	// ProgressBar: value alias for fraction
	if (tag === 'progressbar' && (snakeKey === 'value' || snakeKey === 'fraction')) {
		const frac = Math.max(0, Math.min(1, Number(value) || 0));
		if (typeof widget.set_fraction === 'function') {
			widget.set_fraction(frac);
		} else {
			widget.fraction = frac;
		}
		return true;
	}

	// LevelBar: value / min / max
	if (tag === 'levelbar') {
		if (snakeKey === 'min') {
			widget.min_value = Number(value);
			return true;
		}
		if (snakeKey === 'max') {
			widget.max_value = Number(value);
			return true;
		}
	}

	// Switch / CheckButton / ToggleButton / Adw.SwitchRow: checked alias for active
	if (
		(tag === 'switch' ||
			tag === 'checkbutton' ||
			tag === 'togglebutton' ||
			tag === 'adw-switchrow') &&
		(snakeKey === 'checked' || snakeKey === 'active')
	) {
		const bool = coerceBoolAttr(value);
		if (widget.active !== bool) {
			if (typeof widget.set_active === 'function') {
				widget.set_active(bool);
			} else {
				widget.active = bool;
			}
		}
		return true;
	}

	// Adw rows/groups: escape bare `&` in plain-text title/subtitle (Adw parses Pango markup by default)
	if (
		tag.startsWith('adw-') &&
		(snakeKey === 'title' || snakeKey === 'subtitle' || snakeKey === 'description') &&
		typeof value === 'string' &&
		value.includes('&')
	) {
		const escaped = value.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g, '&amp;');
		const setter = `set_${snakeKey}`;
		if (typeof widget[setter] === 'function') {
			widget[setter](escaped);
			return true;
		}
		widget[snakeKey] = escaped;
		return true;
	}

	// Adw.SwitchRow / Adw.SpinRow / Adw.EntryRow: guard programmatic sync against notify loops
	if (tag === 'adw-switchrow' && snakeKey === 'active') {
		const next = Boolean(value);
		const cur = typeof widget.get_active === 'function' ? Boolean(widget.get_active()) : Boolean(widget.active);
		if (cur !== next) {
			(widget as any).__sauceUpdatingModel = true;
			try {
				if (typeof widget.set_active === 'function') widget.set_active(next);
				else widget.active = next;
			} finally {
				(widget as any).__sauceUpdatingModel = false;
			}
		}
		return true;
	}
	if (tag === 'adw-spinrow' && snakeKey === 'value') {
		const next = Number(value);
		if (!Number.isNaN(next)) {
			const cur = typeof widget.get_value === 'function' ? Number(widget.get_value()) : Number(widget.value);
			if (Math.abs(cur - next) > 1e-9) {
				(widget as any).__sauceUpdatingModel = true;
				try {
					if (typeof widget.set_value === 'function') widget.set_value(next);
					else widget.value = next;
				} finally {
					(widget as any).__sauceUpdatingModel = false;
				}
			}
		}
		return true;
	}
	if (tag === 'adw-entryrow' && snakeKey === 'text') {
		const next = String(value ?? '');
		const cur = typeof widget.get_text === 'function' ? String(widget.get_text() ?? '') : String(widget.text ?? '');
		if (cur !== next) {
			(widget as any).__sauceUpdatingModel = true;
			try {
				if (typeof widget.set_text === 'function') widget.set_text(next);
				else widget.text = next;
			} finally {
				(widget as any).__sauceUpdatingModel = false;
			}
		}
		return true;
	}

	// DropDown / Adw.ComboRow: `items={['One', 'Two']}` shorthand + `selected-index` / `index`
	if (tag === 'dropdown' || tag === 'adw-comborow') {
		if (snakeKey === 'items') {
			const Gtk = getGI('Gtk', '4.0');
			const list = Array.isArray(value) ? value.map(String) : [];
			const prevItems = (widget as any).__sauceItems as string[] | undefined;
			if (
				prevItems &&
				prevItems.length === list.length &&
				prevItems.every((s, i) => s === list[i])
			) {
				return true;
			}
			(widget as any).__sauceItems = list;
			const prevSelected =
				typeof widget.get_selected === 'function' ? Number(widget.get_selected()) : 0;
			(widget as any).__sauceUpdatingModel = true;
			try {
				if (Gtk?.StringList) {
					const model = Gtk.StringList.new(list);
					if (typeof widget.set_model === 'function') {
						widget.set_model(model);
					} else {
						widget.model = model;
					}
				} else {
					widget.items = list;
				}
				if (
					!Number.isNaN(prevSelected) &&
					prevSelected >= 0 &&
					prevSelected < list.length &&
					typeof widget.set_selected === 'function'
				) {
					widget.set_selected(prevSelected);
				}
			} finally {
				(widget as any).__sauceUpdatingModel = false;
			}
			return true;
		}
		if (snakeKey === 'selected_index' || snakeKey === 'active_index' || snakeKey === 'index') {
			const idx = Number(value);
			if (!Number.isNaN(idx)) {
				const cur =
					typeof widget.get_selected === 'function' ? Number(widget.get_selected()) : -1;
				if (cur !== idx) {
					(widget as any).__sauceUpdatingModel = true;
					try {
						if (typeof widget.set_selected === 'function') {
							widget.set_selected(idx);
						} else {
							widget.selected = idx;
						}
					} finally {
						(widget as any).__sauceUpdatingModel = false;
					}
				}
			}
			return true;
		}
	}

	// DrawingArea: `draw={(area, cr, width, height) => ...}`
	if (tag === 'drawingarea' && snakeKey === 'draw') {
		if (typeof widget.set_draw_func === 'function') {
			widget.set_draw_func(typeof value === 'function' ? value : null);
			widget.queue_draw?.();
		} else {
			widget.draw = value;
		}
		return true;
	}

	// StackSwitcher / StackSidebar / Adw.ViewSwitcher: bind `stack` widget directly
	if (
		(tag === 'stackswitcher' || tag === 'stacksidebar' || tag === 'adw-viewswitcher' || tag === 'adw-viewswitcherbar') &&
		snakeKey === 'stack'
	) {
		const stackWidget = value?.widget ?? value ?? null;
		if (typeof widget.set_stack === 'function') {
			widget.set_stack(stackWidget);
		} else {
			widget.stack = stackWidget;
		}
		return true;
	}

	// Window / ApplicationWindow: default_width / default_height / width / height
	if (node.def.isWindow) {
		if (snakeKey === 'width') {
			widget.default_width = Number(value);
			return true;
		}
		if (snakeKey === 'height') {
			widget.default_height = Number(value);
			return true;
		}
	}

	// Picture / Image: allow string file paths on `file` prop
	if ((tag === 'picture' || tag === 'image') && snakeKey === 'file' && typeof value === 'string') {
		// A newer assignment always supersedes any in-flight async decode for this widget.
		cancelPendingImageFileLoad(widget);
		// Arbitrary raster paths decode asynchronously (GTK's sync `set_file()` / `set_from_file()` runs
		// glycin on the main thread). SVG / symbolic / relative (icon-name-like) values keep the sync fast path.
		if (value && !needsSyncImageFile(value) && startImageFileLoadAsync(widget, tag, value)) {
			return true;
		}
		const Gio = getGI('Gio', '2.0');
		if (Gio?.File?.new_for_path && typeof widget.set_file === 'function') {
			widget.set_file(value ? Gio.File.new_for_path(value) : null);
			return true;
		}
		if (typeof widget.set_from_file === 'function') {
			widget.set_from_file(value || null);
			return true;
		}
	}

	// Grid: call set_column_spacing / set_row_spacing directly to avoid GJS GITypeInfo property warning
	if (tag === 'grid') {
		if (snakeKey === 'column_spacing' && typeof widget.set_column_spacing === 'function') {
			widget.set_column_spacing(Number(value) || 0);
			return true;
		}
		if (snakeKey === 'row_spacing' && typeof widget.set_row_spacing === 'function') {
			widget.set_row_spacing(Number(value) || 0);
			return true;
		}
	}

	// Spinner: spinning prop
	if (tag === 'spinner' && snakeKey === 'spinning') {
		if (typeof widget.set_spinning === 'function') {
			widget.set_spinning(Boolean(value));
		} else {
			widget.spinning = Boolean(value);
		}
		return true;
	}

	// PopoverMenu: `menu-model` prop
	if ((tag === 'popovermenu' || tag === 'popover-menu') && snakeKey === 'menu_model') {
		if (typeof widget.set_menu_model === 'function') {
			widget.set_menu_model(value ?? null);
		} else {
			widget.menu_model = value ?? null;
		}
		return true;
	}

	// GraphicsOffload: `enabled` / `graphics-offload-enabled` prop (supports boolean or enum string)
	if (
		(tag === 'graphics-offload' || tag === 'graphicsoffload') &&
		(snakeKey === 'enabled' || snakeKey === 'graphics_offload_enabled')
	) {
		const Gtk = getGI('Gtk', '4.0');
		let resolved = value;
		if (typeof value === 'boolean' && Gtk?.GraphicsOffloadEnabled) {
			resolved = value
				? Gtk.GraphicsOffloadEnabled.ENABLED
				: Gtk.GraphicsOffloadEnabled.DISABLED;
		} else if (typeof value === 'string' && Gtk?.GraphicsOffloadEnabled) {
			const k = normalizeEnumKey(value);
			if (k in Gtk.GraphicsOffloadEnabled) {
				resolved = Gtk.GraphicsOffloadEnabled[k];
			} else {
				resolved = coerceBoolAttr(value)
					? Gtk.GraphicsOffloadEnabled.ENABLED
					: Gtk.GraphicsOffloadEnabled.DISABLED;
			}
		}
		if (typeof widget.set_enabled === 'function') {
			widget.set_enabled(resolved);
		} else {
			widget.enabled = resolved;
		}
		return true;
	}

	return false;
}

function applyRawProperty(
	widget: GtkWidgetLike,
	snakeKey: string,
	rawKey: string,
	value: any
): void {
	const setterName = `set_${snakeKey}`;

	// Try explicit property assignment first
	if (snakeKey in widget) {
		try {
			// CRITICAL: Svelte compiles bare boolean attributes (`<box hexpand>`, `<grid column-homogeneous>`,
			// `<box homogeneous>`, `<label wrap>`) to `""`. In GJS, assigning `""` to a GObject boolean
			// property evaluates `Boolean("") === false`! Coerce via `coerceBoolAttr` when target is boolean.
			let finalVal = value;
			if (typeof value === 'string' && typeof widget[snakeKey] === 'boolean') {
				finalVal = coerceBoolAttr(value);
			}
			widget[snakeKey] = finalVal;
			return;
		} catch {
			// Fall through to setter method
		}
	}

	if (typeof widget[setterName] === 'function' && widget[setterName].length <= 1) {
		try {
			widget[setterName](value);
			return;
		} catch {
			// Fall through
		}
	}

	// Last resort: try rawKey directly (useful for JS/mock properties or custom GObject properties)
	try {
		widget[rawKey] = value;
	} catch (err) {
		logGtkWarn('svelte-gjs', `Unable to set property "${rawKey}" (${snakeKey}) on widget:`, err);
	}
}

/**
 * Removes/resets an attribute on a `GtkElementNode`.
 */
export function removeGtkProperty(node: GtkElementNode, rawKey: string): void {
	if (!node.isMaterialized) {
		if (
			rawKey === 'class' ||
			rawKey === 'className' ||
			rawKey === 'css-classes' ||
			rawKey === 'cssClasses' ||
			rawKey === 'css_classes'
		) {
			node.lastClassRaw = null;
			node.userClasses = [];
			return;
		}
		const snake = toSnakeCase(rawKey);
		if (node.pendingCtorProps) {
			if (snake === 'margin') {
				delete node.pendingCtorProps.margin_top;
				delete node.pendingCtorProps.margin_bottom;
				delete node.pendingCtorProps.margin_start;
				delete node.pendingCtorProps.margin_end;
				return;
			}
			if (snake === 'margin_x') {
				delete node.pendingCtorProps.margin_start;
				delete node.pendingCtorProps.margin_end;
				return;
			}
			if (snake === 'margin_y') {
				delete node.pendingCtorProps.margin_top;
				delete node.pendingCtorProps.margin_bottom;
				return;
			}
			if (snake === 'expand') {
				delete node.pendingCtorProps.hexpand;
				delete node.pendingCtorProps.vexpand;
				return;
			}
			if (snake === 'disabled') {
				delete node.pendingCtorProps.sensitive;
				return;
			}
			if (snake === 'label') node.hasExplicitLabel = false;
			if (snake in node.pendingCtorProps) {
				delete node.pendingCtorProps[snake];
				return;
			}
		}
	}

	const widget = node.widget;

	if (
		rawKey === 'class' ||
		rawKey === 'className' ||
		rawKey === 'css-classes' ||
		rawKey === 'cssClasses' ||
		rawKey === 'css_classes'
	) {
		node.lastClassRaw = null;
		if (node.userClasses.length === 0) return;
		node.userClasses = [];
		syncCssClasses(node);
		return;
	}

	if (rawKey === 'style') {
		const nextClass = inlineStyleManager.acquire(null, node.inlineStyleClass, widget);
		if (nextClass !== node.inlineStyleClass) {
			node.inlineStyleClass = nextClass;
			syncCssClasses(node);
		}
		return;
	}

	if (isAriaAttribute(rawKey)) {
		if (resetAriaAttribute(widget, rawKey)) {
			return;
		}
	}

	const snakeKey = toSnakeCase(rawKey);

	if (snakeKey === 'tooltip' || snakeKey === 'tooltip_text') {
		applyManagedTooltip(node, null);
		return;
	}

	if (snakeKey === 'disabled' || snakeKey === 'sensitive') {
		widget.sensitive = true;
		syncDefaultInteractiveCursor(node);
		return;
	}

	if (snakeKey === 'cursor') {
		node.hasExplicitCursor = false;
		if (typeof widget.set_cursor === 'function') {
			widget.set_cursor(null);
		} else {
			widget.cursor = null;
		}
		syncDefaultInteractiveCursor(node);
		return;
	}

	if ((node.tag === 'popovermenu' || node.tag === 'popover-menu') && snakeKey === 'menu_model') {
		if (typeof widget.set_menu_model === 'function') {
			widget.set_menu_model(null);
		} else {
			widget.menu_model = null;
		}
		return;
	}

	if (
		snakeKey === 'checked' &&
		(node.tag === 'switch' ||
			node.tag === 'checkbutton' ||
			node.tag === 'togglebutton' ||
			node.tag === 'adw-switchrow')
	) {
		if (typeof widget.set_active === 'function') {
			widget.set_active(false);
		} else {
			widget.active = false;
		}
		return;
	}

	if (snakeKey === 'label') {
		node.hasExplicitLabel = false;
	}

	if (snakeKey === 'margin') {
		widget.margin_top = 0;
		widget.margin_bottom = 0;
		widget.margin_start = 0;
		widget.margin_end = 0;
		return;
	}
	if (snakeKey === 'margin_x') {
		widget.margin_start = 0;
		widget.margin_end = 0;
		return;
	}
	if (snakeKey === 'margin_y') {
		widget.margin_top = 0;
		widget.margin_bottom = 0;
		return;
	}

	// Try restoring GObject default value via GParamSpec if available
	try {
		const GObject = getGI('GObject', '2.0');
		if (GObject?.Object?.find_property && widget?.constructor) {
			const pspec = GObject.Object.find_property.call(widget.constructor, toKebabCase(rawKey));
			if (pspec && typeof pspec.get_default_value === 'function') {
				const defVal = pspec.get_default_value();
				if (snakeKey in widget) {
					widget[snakeKey] = defVal;
					return;
				}
			}
		}
	} catch {
		// Fall through to null/undefined reset
	}

	if (snakeKey in widget) {
		try {
			widget[snakeKey] = null;
		} catch {
			// Some numeric/boolean GObject properties reject null; ignore safely
		}
	}
}
