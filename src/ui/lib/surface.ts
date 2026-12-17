import {
	bindProp,
	controller,
	createSessionLock,
	getApp,
	getGI,
	getMonitors,
	glist,
	gprop,
	gsignal,
	hover,
	isSessionLockSupported,
	monitorFile,
	MonitorQuery,
	noBlur,
	poll,
	presentDialog,
	ref,
	safeRemoveController,
	setup,
	SignalScope,
	virtualList,
	type EdgeName,
	type ExclusivityMode,
	type GtkAttachment,
	type GtkWidgetLike,
	type KeyboardMode,
	type LayerName,
	type MonitorSnapshot,
	type PollOptions,
	type ReactiveBox,
	type SessionLockCallbacks,
	type SessionLockController,
	type VirtualListOptions,
	type WritableReactiveBox
} from '#gtk';

export {
	bindProp,
	controller,
	createSessionLock,
	getMonitors,
	glist,
	gprop,
	gsignal,
	hover,
	isSessionLockSupported,
	monitorFile,
	MonitorQuery,
	noBlur,
	poll,
	presentDialog,
	ref,
	safeRemoveController,
	setup,
	SignalScope,
	virtualList
};
export type {
	EdgeName,
	ExclusivityMode,
	GtkWidgetLike,
	GtkWidgetLike as UiElementLike,
	KeyboardMode,
	LayerName,
	MonitorSnapshot,
	PollOptions,
	ReactiveBox,
	SessionLockCallbacks,
	SessionLockController,
	VirtualListOptions,
	WritableReactiveBox
};
export type UiAttachment = GtkAttachment;

export interface SurfaceRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayerSurfaceGeometry {
	isLayer: boolean;
	width: number;
	height: number;
	anchors?: {
		top: boolean;
		bottom: boolean;
		left: boolean;
		right: boolean;
	};
	margins?: {
		top: number;
		bottom: number;
		left: number;
		right: number;
	};
}

/**
 * Sets or clears a popover's pointing-to rectangle in parent coordinates.
 */
export function setPopoverPointingTo(popover: any, rect: SurfaceRect | null): void {
	if (!popover || typeof popover.set_pointing_to !== 'function') return;
	try {
		if (rect === null) {
			popover.set_pointing_to(null);
			return;
		}
		const Gdk = getGI('Gdk', '4.0');
		if (!Gdk?.Rectangle) return;
		popover.set_pointing_to(
			new Gdk.Rectangle({
				x: Math.round(rect.x),
				y: Math.round(rect.y),
				width: Math.max(1, Math.round(rect.width)),
				height: Math.max(1, Math.round(rect.height))
			})
		);
	} catch {
		// ignore if pointing rect ctor is unavailable
	}
}

export interface AnchorXdgPopoverOptions {
	/** Optional override parent (e.g. parent `Gtk.Popover` for nested menus or host window). */
	preferredParent?: any;
	/** Optional horizontal offset passed to `popover.set_offset(offsetX, offsetY)`. */
	offsetX?: number;
	/** Optional vertical offset passed to `popover.set_offset(offsetX, offsetY)`. */
	offsetY?: number;
}

/**
 * Resolves the top-level root surface/window for `anchorWidget` so standalone
 * `Gtk.Popover`s can be parented away from `Gtk.Box` containers without shifting buttons.
 */
export function resolveXdgPopoverParent(anchorWidget: any, popover?: any): any | null {
	try {
		const root = anchorWidget?.get_root?.();
		if (root && root !== popover) return root;
	} catch {
		// ignore
	}
	return null;
}

/**
 * Returns true if `widget`'s owning `GtkNative` (or `widget` itself) has a live `GdkSurface`,
 * or if surface introspection methods are absent (e.g. non-GTK mock widgets in unit tests).
 */
export function hasLiveNativeSurface(widget: any): boolean {
	if (!widget || widget.in_destruction?.()) return false;
	try {
		const native = typeof widget.get_native === 'function' ? widget.get_native() : widget;
		if (!native || native.in_destruction?.()) return false;
		if (typeof native.get_surface === 'function') {
			return native.get_surface() != null;
		}
		if (typeof widget.get_surface === 'function') {
			return widget.get_surface() != null;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Returns true if unparenting `popover` will not trigger GTK4's `gtk_popover_unrealize`
 * assertion/SEGV on a realized popover whose `GdkSurface` is already null.
 */
export function canUnparentPopover(popover: any): boolean {
	if (!popover || popover.in_destruction?.()) return false;
	try {
		if (!popover.get_parent?.()) return false;
		if (typeof popover.get_realized === 'function' && popover.get_realized()) {
			if (typeof popover.get_surface === 'function' && popover.get_surface() == null) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Reparents a standalone `Gtk.Popover` (never a `Gtk.MenuButton`-owned popover) onto the
 * resolved top-level parent and sets `pointing-to` bounds against `anchorWidget`.
 */
export function anchorXdgPopover(
	popover: any,
	anchorWidget: any,
	opts: AnchorXdgPopoverOptions = {}
): boolean {
	if (!popover || popover.in_destruction?.()) return false;
	try {
		const Gtk = getGI('Gtk', '4.0');
		const currentParent = popover.get_parent?.() ?? null;
		if (Gtk?.MenuButton && currentParent instanceof Gtk.MenuButton) {
			return false;
		}

		const targetParent =
			(opts.preferredParent && opts.preferredParent !== popover ? opts.preferredParent : null) ??
			resolveXdgPopoverParent(anchorWidget, popover) ??
			currentParent;

		if (targetParent && typeof popover.set_parent === 'function' && currentParent !== targetParent) {
			if (typeof targetParent.get_realized === 'function' && targetParent.get_realized() && !hasLiveNativeSurface(targetParent)) {
				return false;
			}
			if (popover.get_visible?.()) popover.popdown?.();
			if (currentParent) {
				if (!canUnparentPopover(popover)) return false;
				popover.unparent?.();
			}
			popover.set_parent(targetParent);
		}

		const parent = popover.get_parent?.();
		if (
			anchorWidget &&
			parent &&
			parent !== anchorWidget &&
			typeof anchorWidget.compute_bounds === 'function'
		) {
			const res = anchorWidget.compute_bounds(parent);
			const ok = Array.isArray(res) ? Boolean(res[0]) : false;
			const rect = Array.isArray(res) ? res[1] : null;
			if (ok && rect) {
				setPopoverPointingTo(popover, {
					x: Number(rect.get_x?.() ?? rect.origin?.x ?? 0),
					y: Number(rect.get_y?.() ?? rect.origin?.y ?? 0),
					width: Math.max(1, Number(rect.get_width?.() ?? rect.size?.width ?? 1)),
					height: Math.max(1, Number(rect.get_height?.() ?? rect.size?.height ?? 1))
				});
			}
		} else if (!parent || parent === anchorWidget) {
			setPopoverPointingTo(popover, null);
		}

		if (
			typeof popover.set_offset === 'function' &&
			(opts.offsetX !== undefined || opts.offsetY !== undefined)
		) {
			popover.set_offset(Math.round(opts.offsetX ?? 0), Math.round(opts.offsetY ?? 0));
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Measures a widget's natural preferred `(width, height)` before showing or positioning.
 */
export function measureWidgetSize(
	widget: any,
	fallback: { width: number; height: number } = { width: 280, height: 180 }
): { width: number; height: number } {
	if (!widget || typeof widget.measure !== 'function') {
		return fallback;
	}
	try {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.Orientation) return fallback;
		const [minW, natW] = widget.measure(Gtk.Orientation.HORIZONTAL, -1);
		const width = Math.max(
			1,
			Math.ceil(Math.max(Number(minW) || 0, Number(natW) || 0) || fallback.width)
		);
		const [minH, natH] = widget.measure(Gtk.Orientation.VERTICAL, width);
		const height = Math.max(
			1,
			Math.ceil(Math.max(Number(minH) || 0, Number(natH) || 0) || fallback.height)
		);
		return { width, height };
	} catch {
		return fallback;
	}
}

/**
 * Measures a widget's natural vertical height constrained to `forWidth`.
 */
export function measureWidgetHeight(widget: any, forWidth: number): number | null {
	if (!widget || typeof widget.measure !== 'function') return null;
	try {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.Orientation) return null;
		const [minH, natH] = widget.measure(
			Gtk.Orientation.VERTICAL,
			Math.max(80, Math.round(forWidth))
		);
		return Math.ceil(Math.max(Number(minH) || 0, Number(natH) || 0));
	} catch {
		return null;
	}
}

/**
 * Resolves the active monitor handle and logical workarea (`{ x: 0, y: 0, width, height }`)
 * for a window or LayerSurface.
 */
export function getSurfaceMonitorWorkarea(win?: any): {
	monitor: any | null;
	workarea: SurfaceRect;
} {
	const fallback: SurfaceRect = { x: 0, y: 0, width: 1920, height: 1080 };
	try {
		const Gdk = getGI('Gdk', '4.0');
		const LS = getGI('Gtk4LayerShell', '1.0');
		let monitor: any = null;

		if (win && LS?.is_layer_window?.(win)) {
			monitor = LS.get_monitor?.(win) ?? null;
		}
		const display = win?.get_display?.() ?? Gdk?.Display?.get_default?.() ?? null;
		if (!monitor && win && display?.get_monitor_at_surface) {
			const surface = win.get_surface?.();
			if (surface) {
				monitor = display.get_monitor_at_surface(surface);
			}
		}
		if (!monitor && display?.get_monitors) {
			const list = display.get_monitors();
			monitor = list?.get_item?.(0) ?? null;
		}
		if (monitor?.get_geometry) {
			const geo = monitor.get_geometry();
			if (geo && Number(geo.width) > 0 && Number(geo.height) > 0) {
				return {
					monitor,
					workarea: {
						x: 0,
						y: 0,
						width: Number(geo.width),
						height: Number(geo.height)
					}
				};
			}
		}
		return { monitor, workarea: fallback };
	} catch {
		return { monitor: null, workarea: fallback };
	}
}

/**
 * Reads layer-shell anchor/margin configuration and allocated dimensions for a surface window.
 */
export function getLayerSurfaceGeometry(win: any): LayerSurfaceGeometry | null {
	if (!win) return null;
	try {
		const LS = getGI('Gtk4LayerShell', '1.0');
		const width = Math.max(0, Number(win.get_width?.() ?? 0));
		const height = Math.max(0, Number(win.get_height?.() ?? 0));

		if (!LS?.is_layer_window?.(win)) {
			return { isLayer: false, width, height };
		}

		return {
			isLayer: true,
			width,
			height,
			anchors: {
				top: Boolean(LS.get_anchor(win, LS.Edge.TOP)),
				bottom: Boolean(LS.get_anchor(win, LS.Edge.BOTTOM)),
				left: Boolean(LS.get_anchor(win, LS.Edge.LEFT)),
				right: Boolean(LS.get_anchor(win, LS.Edge.RIGHT))
			},
			margins: {
				top: Number(LS.get_margin(win, LS.Edge.TOP) ?? 0),
				bottom: Number(LS.get_margin(win, LS.Edge.BOTTOM) ?? 0),
				left: Number(LS.get_margin(win, LS.Edge.LEFT) ?? 0),
				right: Number(LS.get_margin(win, LS.Edge.RIGHT) ?? 0)
			}
		};
	} catch {
		return null;
	}
}

/**
 * Requests a clean exit for the active UI application instance.
 */
export function quitApp(): void {
	getApp<any>()?.quit?.();
}

/**
 * Sets or clears a named pointer cursor on a widget without exposing `Gdk.Cursor`.
 */
export function setWidgetCursor(widget: any, cursorName: string | null): void {
	const target = widget?.get_native ? widget : null;
	if (!target && typeof widget?.set_cursor !== 'function') return;
	try {
		if (!cursorName) {
			widget.set_cursor?.(null);
			return;
		}
		const Gdk = getGI('Gdk', '4.0');
		const cursor = Gdk?.Cursor?.new_from_name?.(cursorName, null) ?? null;
		widget.set_cursor?.(cursor);
	} catch {
		// ignore outside GJS/GDK
	}
}

/**
 * Applies a 2D GPU translation and optional scale transform to a widget (`Gsk.Transform`).
 */
export function setWidgetTransform(
	widget: any,
	tx: number,
	ty: number,
	scaleX = 1,
	scaleY = scaleX
): void {
	if (!widget || typeof widget.set_transform !== 'function') return;
	try {
		if (tx === 0 && ty === 0 && scaleX === 1 && scaleY === 1) {
			widget.set_transform(null);
			return;
		}
		const Gsk = getGI('Gsk', '4.0');
		const Graphene = getGI('Graphene', '1.0');
		if (!Gsk?.Transform || !Graphene?.Point) return;
		let transform = new Gsk.Transform();
		transform = transform.translate(new Graphene.Point({ x: tx, y: ty }));
		if (scaleX !== 1 || scaleY !== 1) {
			transform = transform.scale(scaleX, scaleY);
		}
		widget.set_transform(transform);
	} catch {
		// ignore outside GJS/GSK
	}
}

export interface FixedChildTransformSpec {
	x?: number;
	y?: number;
	scaleX?: number;
	scaleY?: number;
	originX?: number;
	originY?: number;
}

/**
 * Sets or clears a GPU `Gsk.Transform` on a `Gtk.Fixed` child with an explicit scale origin.
 */
export function setFixedChildTransform(
	fixed: any,
	child: any,
	spec: FixedChildTransformSpec | null
): void {
	if (!fixed || !child || typeof fixed.set_child_transform !== 'function') return;
	try {
		if (!spec) {
			fixed.set_child_transform(child, null);
			return;
		}
		const Gsk = getGI('Gsk', '4.0');
		const Graphene = getGI('Graphene', '1.0');
		if (!Gsk?.Transform || !Graphene?.Point) return;

		const x = Number(spec.x ?? 0);
		const y = Number(spec.y ?? 0);
		const sx = Number(spec.scaleX ?? 1);
		const sy = Number(spec.scaleY ?? sx);
		const ox = Number(spec.originX ?? 0);
		const oy = Number(spec.originY ?? 0);

		const pTo = new Graphene.Point();
		pTo.init(ox + x, oy + y);
		const pBack = new Graphene.Point();
		pBack.init(-ox, -oy);
		const transform = new Gsk.Transform().translate(pTo).scale(sx, sy).translate(pBack);
		fixed.set_child_transform(child, transform);
	} catch {
		// ignore outside GJS/GSK
	}
}

function escapePangoMarkup(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * Attaches a Pango font-family preview item factory + dropdown list factory to a GTK combo/dropdown.
 */
export function attachFontPreviewFactory(widget: any): void {
	if (!widget) return;
	const Gtk = getGI('Gtk', '4.0');
	const Pango = getGI('Pango', '1.0');
	if (!Gtk?.SignalListItemFactory || !Gtk?.Label) return;
	try {
		const makeFactory = () => {
			const factory = new Gtk.SignalListItemFactory();
			factory.connect('setup', (_f: any, listItem: any) => {
				const lbl = new Gtk.Label({ xalign: 0 });
				if (Pango?.EllipsizeMode?.END !== undefined) {
					lbl.set_ellipsize(Pango.EllipsizeMode.END);
				}
				listItem.set_child(lbl);
			});
			factory.connect('bind', (_f: any, listItem: any) => {
				const lbl = listItem.get_child();
				const item = listItem.get_item();
				const text = String(item?.get_string?.() ?? '');
				const safe = escapePangoMarkup(text);
				lbl.set_markup(`<span font_family="${safe}">${safe}</span>`);
			});
			return factory;
		};
		widget.set_factory?.(makeFactory());
		widget.set_list_factory?.(makeFactory());
	} catch {
		// fallback to default factory
	}
}

/**
 * Returns `true` when pointer coordinates `(sx, sy)` inside `rootWidget` hit a `Gtk.Button` descendant.
 */
export function isPointerInsideButton(rootWidget: any, sx: number, sy: number): boolean {
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk || typeof rootWidget?.pick !== 'function') return false;
	try {
		let cur = rootWidget.pick(sx, sy, Gtk.PickFlags.DEFAULT);
		while (cur && cur !== rootWidget) {
			if (Gtk.Button && cur instanceof Gtk.Button) return true;
			cur = cur.get_parent?.();
		}
	} catch {
		// ignore
	}
	return false;
}

/**
 * Returns `true` when pointer coordinates `(sx, sy)` inside `rootWidget` hit any widget
 * carrying one of the specified CSS classes.
 */
export function pickWidgetHasClass(
	rootWidget: any,
	sx: number,
	sy: number,
	classNames: readonly string[]
): boolean {
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk || typeof rootWidget?.pick !== 'function' || classNames.length === 0) return false;
	try {
		let cur = rootWidget.pick(sx, sy, Gtk.PickFlags.DEFAULT);
		while (cur && cur !== rootWidget) {
			for (const cls of classNames) {
				if (cur.has_css_class?.(cls)) return true;
			}
			cur = cur.get_parent?.();
		}
	} catch {
		// ignore
	}
	return false;
}

/**
 * Returns `true` if the currently focused widget in `widget`'s root is an editable text widget.
 */
export function isFocusedEditable(widget: any): boolean {
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk || !widget) return false;
	try {
		const root = widget.get_root?.();
		const focused = root?.get_focus?.();
		if (!focused) return false;
		if (Gtk.Editable && focused instanceof Gtk.Editable) return true;
		if (Gtk.Entry && focused instanceof Gtk.Entry) return true;
		if (Gtk.SearchEntry && focused instanceof Gtk.SearchEntry) return true;
		if (Gtk.PasswordEntry && focused instanceof Gtk.PasswordEntry) return true;
		if (Gtk.TextView && focused instanceof Gtk.TextView) return true;
		if (Gtk.Text && focused instanceof Gtk.Text) return true;
	} catch {
		// ignore
	}
	return false;
}

/**
 * Returns `true` when `widget` currently uses right-to-left layout direction.
 */
export function isWidgetRtl(widget: any): boolean {
	const Gtk = getGI('Gtk', '4.0');
	return Boolean(
		Gtk?.TextDirection?.RTL !== undefined && widget?.get_direction?.() === Gtk.TextDirection.RTL
	);
}

export interface ModifierKeyState {
	readonly shift: boolean;
	readonly ctrl: boolean;
	readonly alt: boolean;
	readonly super: boolean;
	readonly meta: boolean;
	readonly mod4: boolean;
	readonly rawState: number;
}

function decodeGdkMods(Gdk: any, state: number): ModifierKeyState {
	const mt = Gdk?.ModifierType;
	const shift = (state & (mt?.SHIFT_MASK ?? 1 << 0)) !== 0;
	const ctrl = (state & (mt?.CONTROL_MASK ?? 1 << 2)) !== 0;
	const alt = (state & (mt?.ALT_MASK ?? 1 << 3)) !== 0;
	const superHeld = (state & (mt?.SUPER_MASK ?? 1 << 26)) !== 0;
	const meta = (state & (mt?.META_MASK ?? 1 << 28)) !== 0;
	const mod4 = (state & (1 << 6)) !== 0;
	return { shift, ctrl, alt, super: superHeld, meta, mod4, rawState: state };
}

/**
 * Subscribes to capture-phase modifier mask changes on `widget` without exposing GTK/GDK types.
 */
export function watchModifiers(
	widget: any,
	handler: (mods: ModifierKeyState) => boolean | void
): () => void {
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	if (!Gtk?.EventControllerKey || typeof widget?.add_controller !== 'function') return () => {};
	const ctrl = new Gtk.EventControllerKey();
	ctrl.set_propagation_phase?.(Gtk.PropagationPhase?.CAPTURE ?? 1);
	const sigId = ctrl.connect('modifiers', (_c: any, state: number) =>
		Boolean(handler(decodeGdkMods(Gdk, Number(state ?? 0))))
	);
	widget.add_controller(ctrl);
	return () => {
		try {
			ctrl.disconnect(sigId);
		} catch {
			// ignore
		}
		safeRemoveController(widget, ctrl);
	};
}

/**
 * Inhibits Wayland compositor global shortcuts while a key-recording UI is active.
 */
export function inhibitCompositorShortcuts(widget: any): () => void {
	try {
		const root = widget?.get_root?.() ?? widget;
		const surface = root?.get_surface?.();
		if (surface && typeof surface.inhibit_system_shortcuts === 'function') {
			surface.inhibit_system_shortcuts(null);
			return () => {
				try {
					surface.restore_system_shortcuts?.();
				} catch {
					// ignore
				}
			};
		}
	} catch {
		// ignore if unsupported
	}
	return () => {};
}

export interface CapturedKeyEvent {
	readonly keyval: number;
	readonly keyName: string;
	readonly isEscape: boolean;
	readonly mods: ModifierKeyState;
}

/**
 * Attaches a capture-phase key press/release controller on `widget` (or its root) without exposing GTK/GDK.
 */
export function captureKeyController(
	widget: any,
	callbacks: {
		onKeyPressed?: (event: CapturedKeyEvent) => boolean | void;
		onKeyReleased?: (event: CapturedKeyEvent) => void;
	}
): () => void {
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const target = widget?.get_root?.() ?? widget;
	if (!Gtk?.EventControllerKey || typeof target?.add_controller !== 'function') return () => {};

	const ctrl = new Gtk.EventControllerKey();
	ctrl.set_propagation_phase?.(Gtk.PropagationPhase?.CAPTURE ?? 1);
	const escKeyval = Gdk?.KEY_Escape ?? 0xff1b;

	const idPress = ctrl.connect('key-pressed', (_c: any, keyval: number, _kc: number, state: number) => {
		if (!callbacks.onKeyPressed) return false;
		const keyName = String(Gdk?.keyval_name?.(keyval) ?? '').trim();
		return Boolean(
			callbacks.onKeyPressed({
				keyval,
				keyName,
				isEscape: keyval === escKeyval,
				mods: decodeGdkMods(Gdk, Number(state ?? 0))
			})
		);
	});

	const idRelease = ctrl.connect('key-released', (_c: any, keyval: number, _kc: number, state: number) => {
		if (!callbacks.onKeyReleased) return;
		const keyName = String(Gdk?.keyval_name?.(keyval) ?? '').trim();
		callbacks.onKeyReleased({
			keyval,
			keyName,
			isEscape: keyval === escKeyval,
			mods: decodeGdkMods(Gdk, Number(state ?? 0))
		});
	});

	target.add_controller(ctrl);
	return () => {
		try {
			ctrl.disconnect(idPress);
			ctrl.disconnect(idRelease);
		} catch {
			// ignore
		}
		safeRemoveController(target, ctrl);
	};
}
