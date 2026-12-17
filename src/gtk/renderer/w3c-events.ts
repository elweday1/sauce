/**
 * W3C / DOM-Normalized Event System & Opaque Widget Handles (`src/gtk/renderer/w3c-events.ts`).
 *
 * Translates GTK4/GDK4 signals and controllers into standard Web/Svelte event objects
 * without exposing GDK keyvals, bitmasks, or raw toolkit widgets to module consumers.
 * Legacy fields (`widget`, `keyval`, `keycode`, `state`, `x`, `y`, `dx`, `dy`) are
 * attached during incremental migration so existing callers continue working unchanged.
 */

export type Unsubscribe = () => void;

export interface BoxRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

declare const WIDGET_BRAND: unique symbol;

export interface WidgetHandle {
	readonly [WIDGET_BRAND]: true;
	getBounds(relativeTo?: WidgetHandle): BoxRect | null;
	focus(): void;
	readonly focused: boolean;
}

export type KeyName =
	| 'Escape'
	| 'Enter'
	| 'Tab'
	| ' '
	| 'Backspace'
	| 'Delete'
	| 'Insert'
	| 'ArrowUp'
	| 'ArrowDown'
	| 'ArrowLeft'
	| 'ArrowRight'
	| 'Home'
	| 'End'
	| 'PageUp'
	| 'PageDown'
	| 'ContextMenu'
	| 'Shift'
	| 'Control'
	| 'Alt'
	| 'Meta'
	| 'F1'
	| 'F2'
	| 'F3'
	| 'F4'
	| 'F5'
	| 'F6'
	| 'F7'
	| 'F8'
	| 'F9'
	| 'F10'
	| 'F11'
	| 'F12'
	| (string & {});

export type MouseButton = 0 | 1 | 2;

export interface ModifierState {
	readonly ctrlKey: boolean;
	readonly shiftKey: boolean;
	readonly altKey: boolean;
	readonly metaKey: boolean;
}

export interface UIEvent {
	readonly target: WidgetHandle;
	readonly currentTarget: WidgetHandle;
	readonly timeStamp: number;
	readonly defaultPrevented: boolean;
	readonly propagationStopped: boolean;
	preventDefault(): void;
	stopPropagation(): void;
	/** @deprecated Internal migration bridge; avoid in new modules. */
	readonly widget?: any;
}

export interface MouseEvent extends UIEvent, ModifierState {
	readonly button: MouseButton;
	readonly buttons: number;
	readonly clientX: number;
	readonly clientY: number;
	readonly offsetX: number;
	readonly offsetY: number;
	readonly detail: number;
	/** @deprecated Alias for `offsetX`. */
	readonly x: number;
	/** @deprecated Alias for `offsetY`. */
	readonly y: number;
	/** @deprecated Alias for `detail`. */
	readonly nPress: number;
}

export interface PointerEvent extends MouseEvent {
	readonly pointerId: number;
	readonly pointerType: 'mouse' | 'touch' | 'pen';
	readonly movementX: number;
	readonly movementY: number;
	readonly pressure: number;
	readonly tiltX: number;
	readonly tiltY: number;
}

export interface ContextMenuEvent extends MouseEvent {
	readonly source: 'mouse' | 'keyboard' | 'touch';
}

export interface KeyboardEvent extends UIEvent, ModifierState {
	readonly key: KeyName;
	readonly code: string;
	readonly repeat: boolean;
	/** @deprecated Legacy GDK keyval; prefer `key`. */
	readonly keyval: number;
	/** @deprecated Legacy hardware keycode. */
	readonly keycode: number;
	/** @deprecated Legacy GDK modifier bitmask; prefer `ctrlKey`/`shiftKey`/`altKey`/`metaKey`. */
	readonly state: number;
}

export interface WheelEvent extends UIEvent, ModifierState {
	readonly deltaX: number;
	readonly deltaY: number;
	readonly deltaMode: 'pixel' | 'line' | 'page';
	/** @deprecated Alias for `deltaX`. */
	readonly dx: number;
	/** @deprecated Alias for `deltaY`. */
	readonly dy: number;
	readonly unit?: unknown;
}

export interface FocusEvent extends UIEvent {
	readonly relatedTarget: WidgetHandle | null;
}

export interface ResizeEvent extends UIEvent {
	readonly rect: BoxRect;
}

const widgetToHandle = new WeakMap<object, WidgetHandle>();
const handleToWidget = new WeakMap<object, any>();

export function unwrapWidgetHandle(handle: WidgetHandle | any): any {
	if (!handle || typeof handle !== 'object') return null;
	return handleToWidget.get(handle) ?? handle;
}

function readWidgetBounds(widget: any, targetWidget?: any): BoxRect | null {
	if (!widget) return null;
	const target = targetWidget ?? widget.get_root?.() ?? widget;
	try {
		if (typeof widget.compute_bounds === 'function' && target) {
			const res = widget.compute_bounds(target);
			const ok = Array.isArray(res) ? Boolean(res[0]) : false;
			const rect = Array.isArray(res) ? res[1] : null;
			if (ok && rect) {
				return {
					x: Number(rect.origin?.x ?? rect.get_x?.() ?? 0),
					y: Number(rect.origin?.y ?? rect.get_y?.() ?? 0),
					width: Math.max(0, Number(rect.size?.width ?? rect.get_width?.() ?? 0)),
					height: Math.max(0, Number(rect.size?.height ?? rect.get_height?.() ?? 0))
				};
			}
		}
		if (!targetWidget) {
			const w = Number(widget.get_width?.() ?? 0);
			const h = Number(widget.get_height?.() ?? 0);
			if (w > 0 || h > 0) {
				return { x: 0, y: 0, width: Math.max(0, w), height: Math.max(0, h) };
			}
		}
	} catch {
		// ignore measurement errors
	}
	return null;
}

export function createWidgetHandle(widget: any): WidgetHandle {
	if (widget && typeof widget === 'object') {
		const cached = widgetToHandle.get(widget);
		if (cached) return cached;
	}
	const handle: WidgetHandle = {
		getBounds(relativeTo?: WidgetHandle): BoxRect | null {
			const target = relativeTo ? unwrapWidgetHandle(relativeTo) : undefined;
			return readWidgetBounds(widget, target);
		},
		focus(): void {
			try {
				widget?.grab_focus?.();
			} catch {
				// ignore
			}
		},
		get focused(): boolean {
			try {
				const hf = widget?.has_focus;
				return Boolean(typeof hf === 'function' ? hf.call(widget) : hf);
			} catch {
				return false;
			}
		}
	} as WidgetHandle;

	if (widget && typeof widget === 'object') {
		widgetToHandle.set(widget, handle);
		handleToWidget.set(handle, widget);
	}
	return handle;
}

const GDK_KEY_MAP: Record<string, KeyName> = {
	Escape: 'Escape',
	Return: 'Enter',
	KP_Enter: 'Enter',
	ISO_Enter: 'Enter',
	Tab: 'Tab',
	ISO_Left_Tab: 'Tab',
	KP_Tab: 'Tab',
	space: ' ',
	KP_Space: ' ',
	BackSpace: 'Backspace',
	Delete: 'Delete',
	KP_Delete: 'Delete',
	Insert: 'Insert',
	KP_Insert: 'Insert',
	Up: 'ArrowUp',
	KP_Up: 'ArrowUp',
	Down: 'ArrowDown',
	KP_Down: 'ArrowDown',
	Left: 'ArrowLeft',
	KP_Left: 'ArrowLeft',
	Right: 'ArrowRight',
	KP_Right: 'ArrowRight',
	Home: 'Home',
	KP_Home: 'Home',
	End: 'End',
	KP_End: 'End',
	Page_Up: 'PageUp',
	Prior: 'PageUp',
	KP_Page_Up: 'PageUp',
	KP_Prior: 'PageUp',
	Page_Down: 'PageDown',
	Next: 'PageDown',
	KP_Page_Down: 'PageDown',
	KP_Next: 'PageDown',
	Menu: 'ContextMenu',
	Shift_L: 'Shift',
	Shift_R: 'Shift',
	Control_L: 'Control',
	Control_R: 'Control',
	Alt_L: 'Alt',
	Alt_R: 'Alt',
	Meta_L: 'Meta',
	Meta_R: 'Meta',
	Super_L: 'Meta',
	Super_R: 'Meta'
};

export function normalizeGdkKey(keyval: number, rawName?: string | null, Gdk?: any): KeyName {
	const name =
		rawName !== undefined
			? rawName
			: typeof Gdk?.keyval_name === 'function'
				? (Gdk.keyval_name(keyval) as string | null)
				: null;

	if (name) {
		if (name in GDK_KEY_MAP) {
			return GDK_KEY_MAP[name];
		}
		if (/^F([1-9]|1[0-2])$/.test(name)) {
			return name as KeyName;
		}
		if (name.length === 1) {
			return name;
		}
		if (typeof Gdk?.keyval_to_unicode === 'function') {
			const cp = Number(Gdk.keyval_to_unicode(keyval));
			if (cp >= 32) {
				return String.fromCodePoint(cp);
			}
		}
		return name;
	}

	// Numeric fallback when GDK is unavailable
	if (keyval === 0xff1b) return 'Escape';
	if (keyval === 0xff0d || keyval === 0xff8d) return 'Enter';
	if (keyval === 0xff09 || keyval === 0xfe20) return 'Tab';
	if (keyval === 0x0020) return ' ';
	if (keyval === 0xff08) return 'Backspace';
	if (keyval === 0xffff) return 'Delete';
	if (keyval === 0xff52) return 'ArrowUp';
	if (keyval === 0xff54) return 'ArrowDown';
	if (keyval === 0xff51) return 'ArrowLeft';
	if (keyval === 0xff53) return 'ArrowRight';
	if (keyval === 0xff50) return 'Home';
	if (keyval === 0xff57) return 'End';
	if (keyval === 0xff55) return 'PageUp';
	if (keyval === 0xff56) return 'PageDown';
	if (keyval === 0xff67) return 'ContextMenu';
	if (keyval >= 0xffbe && keyval <= 0xffc9) return `F${keyval - 0xffbe + 1}` as KeyName;
	if (keyval >= 32 && keyval < 127) return String.fromCharCode(keyval);
	return String(keyval);
}

export function extractModifiers(state: number, Gdk?: any): ModifierState {
	const M = Gdk?.ModifierType;
	return {
		shiftKey: (state & (M?.SHIFT_MASK ?? 1 << 0)) !== 0,
		ctrlKey: (state & (M?.CONTROL_MASK ?? 1 << 2)) !== 0,
		altKey: (state & (M?.ALT_MASK ?? 1 << 3)) !== 0,
		metaKey: (state & (M?.SUPER_MASK ?? 1 << 26)) !== 0
	};
}

export function mapGtkButton(gtkButton: number): MouseButton {
	if (gtkButton === 2) return 1;
	if (gtkButton === 3) return 2;
	return 0;
}

function resolveClientCoords(widget: any, offsetX: number, offsetY: number): { clientX: number; clientY: number } {
	const bounds = readWidgetBounds(widget);
	if (bounds) {
		return {
			clientX: bounds.x + offsetX,
			clientY: bounds.y + offsetY
		};
	}
	return { clientX: offsetX, clientY: offsetY };
}

function defineLazyClientCoords<T extends object>(
	eventObj: T,
	widget: any,
	offsetX: number,
	offsetY: number
): T & { readonly clientX: number; readonly clientY: number } {
	let cached: { clientX: number; clientY: number } | null = null;
	const getCoords = () => {
		if (!cached) {
			cached = resolveClientCoords(widget, offsetX, offsetY);
		}
		return cached;
	};
	return Object.defineProperties(eventObj, {
		clientX: {
			enumerable: true,
			configurable: true,
			get() {
				return getCoords().clientX;
			}
		},
		clientY: {
			enumerable: true,
			configurable: true,
			get() {
				return getCoords().clientY;
			}
		}
	}) as T & { readonly clientX: number; readonly clientY: number };
}

function finalizeEvent<T extends Record<string, unknown>>(widget: any, fields: T): UIEvent & T {
	const handle = createWidgetHandle(widget);
	let defaultPrevented = false;
	let propagationStopped = false;
	return {
		...fields,
		target: handle,
		currentTarget: handle,
		timeStamp: typeof performance !== 'undefined' ? performance.now() : Date.now(),
		get defaultPrevented() {
			return defaultPrevented;
		},
		get propagationStopped() {
			return propagationStopped;
		},
		preventDefault() {
			defaultPrevented = true;
		},
		stopPropagation() {
			propagationStopped = true;
		},
		widget
	} as UIEvent & T;
}

function buildMouseFields(
	opts: {
		gtkButton?: number;
		buttons?: number;
		offsetX?: number;
		offsetY?: number;
		nPress?: number;
		state?: number;
		Gdk?: any;
	} = {}
) {
	const offsetX = opts.offsetX ?? 0;
	const offsetY = opts.offsetY ?? 0;
	const button = mapGtkButton(opts.gtkButton ?? 1);
	const mods = extractModifiers(opts.state ?? 0, opts.Gdk);
	const detail = opts.nPress ?? 1;
	return {
		...mods,
		button,
		buttons: opts.buttons ?? (1 << button),
		offsetX,
		offsetY,
		detail,
		x: offsetX,
		y: offsetY,
		nPress: detail
	};
}

export function makeMouseEvent(
	widget: any,
	opts: {
		gtkButton?: number;
		buttons?: number;
		offsetX?: number;
		offsetY?: number;
		nPress?: number;
		state?: number;
		Gdk?: any;
	} = {}
): MouseEvent {
	const offsetX = opts.offsetX ?? 0;
	const offsetY = opts.offsetY ?? 0;
	return defineLazyClientCoords(finalizeEvent(widget, buildMouseFields(opts)), widget, offsetX, offsetY);
}

export function makePointerEvent(
	widget: any,
	opts: {
		pointerId?: number;
		pointerType?: 'mouse' | 'touch' | 'pen';
		gtkButton?: number;
		buttons?: number;
		offsetX?: number;
		offsetY?: number;
		movementX?: number;
		movementY?: number;
		pressure?: number;
		tiltX?: number;
		tiltY?: number;
		nPress?: number;
		state?: number;
		Gdk?: any;
	} = {}
): PointerEvent {
	const offsetX = opts.offsetX ?? 0;
	const offsetY = opts.offsetY ?? 0;
	return defineLazyClientCoords(
		finalizeEvent(widget, {
			...buildMouseFields(opts),
			pointerId: opts.pointerId ?? 1,
			pointerType: opts.pointerType ?? 'mouse',
			movementX: opts.movementX ?? 0,
			movementY: opts.movementY ?? 0,
			pressure: opts.pressure ?? (opts.gtkButton ? 0.5 : 0),
			tiltX: opts.tiltX ?? 0,
			tiltY: opts.tiltY ?? 0
		}),
		widget,
		offsetX,
		offsetY
	);
}

export function makeContextMenuEvent(
	widget: any,
	opts: {
		source: 'mouse' | 'keyboard' | 'touch';
		offsetX?: number;
		offsetY?: number;
		state?: number;
		Gdk?: any;
	}
): ContextMenuEvent {
	const offsetX = opts.offsetX ?? 0;
	const offsetY = opts.offsetY ?? 0;
	return defineLazyClientCoords(
		finalizeEvent(widget, {
			...buildMouseFields({
				gtkButton: opts.source === 'mouse' ? 3 : 1,
				buttons: opts.source === 'mouse' ? 2 : 0,
				offsetX,
				offsetY,
				state: opts.state,
				Gdk: opts.Gdk
			}),
			source: opts.source
		}),
		widget,
		offsetX,
		offsetY
	);
}

export function makeKeyboardEvent(
	widget: any,
	opts: {
		keyval: number;
		keycode?: number;
		state?: number;
		rawName?: string | null;
		repeat?: boolean;
		Gdk?: any;
	}
): KeyboardEvent {
	const rawName =
		opts.rawName !== undefined
			? opts.rawName
			: typeof opts.Gdk?.keyval_name === 'function'
				? (opts.Gdk.keyval_name(opts.keyval) as string | null)
				: null;
	const key = normalizeGdkKey(opts.keyval, rawName, opts.Gdk);
	const mods = extractModifiers(opts.state ?? 0, opts.Gdk);
	return finalizeEvent(widget, {
		...mods,
		key,
		code: rawName ?? String(opts.keycode ?? opts.keyval),
		repeat: Boolean(opts.repeat),
		keyval: opts.keyval,
		keycode: opts.keycode ?? 0,
		state: opts.state ?? 0
	});
}

export function makeWheelEvent(
	widget: any,
	opts: {
		deltaX: number;
		deltaY: number;
		deltaMode?: 'pixel' | 'line' | 'page';
		state?: number;
		unit?: unknown;
		Gdk?: any;
	}
): WheelEvent {
	const mods = extractModifiers(opts.state ?? 0, opts.Gdk);
	return finalizeEvent(widget, {
		...mods,
		deltaX: opts.deltaX,
		deltaY: opts.deltaY,
		deltaMode: opts.deltaMode ?? 'pixel',
		dx: opts.deltaX,
		dy: opts.deltaY,
		unit: opts.unit
	});
}

export function makeFocusEvent(widget: any, relatedTarget: WidgetHandle | null = null): FocusEvent {
	return finalizeEvent(widget, { relatedTarget });
}

export function makeResizeEvent(widget: any, rect: BoxRect): ResizeEvent {
	return finalizeEvent(widget, { rect });
}
