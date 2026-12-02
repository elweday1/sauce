/**
 * Native GTK4 / Wayland Cross-Application OS Drag-and-Drop (`nativeDragSource`, `nativeDropTarget`).
 *
 * Wraps `Gtk.DragSource` and `Gtk.DropTarget` into clean Svelte 5 `{@attach}` attachments so
 * desktop apps and Wayland shells can drag files (`Gdk.FileList` / `Gio.File`), URI lists, and
 * text seamlessly between `svelte-gjs` windows and external apps (Nautilus, Firefox, VS Code, etc.).
 */

import { getGI } from '../runtime/gi.js';
import { SignalScope } from '../runtime/signal-scope.js';
import { setup, type GtkAttachment } from '../attachments/index.js';

export type NativeDragAction = 'copy' | 'move' | 'link' | 'all';

export interface NativeDropPayload {
	/** Decoded local file paths (when files or `file://` URIs are dropped). */
	files: string[];
	/** Raw string text (when text or URI list is dropped). */
	text: string | null;
	/** Underlying GJS value from `Gtk.DropTarget`. */
	raw: unknown;
}

export interface NativeDropTargetOptions {
	/** Accepted payload kinds (default `['files', 'text']`). */
	accept?: readonly ('files' | 'text')[];
	/** Accepted drag action (default `'copy'`). */
	action?: NativeDragAction;
	/** CSS class toggled while a valid OS drag hovers over the widget (default `'dnd-drop-over'`). */
	hoverClass?: string;
	onEnter?: (x: number, y: number) => void;
	onMotion?: (x: number, y: number) => void;
	onLeave?: () => void;
	/** Called when the user drops data onto the widget; return `false` to reject. */
	onDrop: (payload: NativeDropPayload, x: number, y: number) => boolean | void;
}

export interface NativeDragSourceOptions {
	/** Allowed drag actions (default `'copy'`). */
	action?: NativeDragAction;
	/** Returns local file paths to drag to other apps (creates a `Gdk.FileList` / `Gio.File` provider). */
	getFiles?: () => string[];
	/** Returns plain text to drag to other apps. */
	getText?: () => string | null;
	/** Optional GTK icon name shown under the cursor while dragging. */
	iconName?: string;
	onDragBegin?: () => void;
	onDragEnd?: (deleted: boolean) => void;
}

function resolveGdkAction(Gdk: any, action: NativeDragAction): number {
	const DA = Gdk?.DragAction;
	if (!DA) return 0;
	switch (action) {
		case 'move':
			return DA.MOVE;
		case 'link':
			return DA.LINK;
		case 'all':
			return DA.COPY | DA.MOVE | DA.LINK;
		case 'copy':
		default:
			return DA.COPY;
	}
}

function decodeDropValue(value: any): NativeDropPayload {
	const files: string[] = [];
	let text: string | null = null;

	if (typeof value === 'string') {
		text = value;
		// Parse text/uri-list lines if present
		for (const line of value.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (trimmed.startsWith('file://')) {
				try {
					files.push(decodeURIComponent(trimmed.slice(7)));
				} catch {
					files.push(trimmed.slice(7));
				}
			}
		}
		return { files, text, raw: value };
	}

	if (value && typeof value.get_files === 'function') {
		try {
			const list = value.get_files();
			if (Array.isArray(list)) {
				for (const f of list) {
					const p = f?.get_path?.() ?? f?.get_uri?.();
					if (p) files.push(String(p));
				}
			}
		} catch {
			// ignore
		}
	} else if (value && typeof value.get_path === 'function') {
		const p = value.get_path() ?? value.get_uri?.();
		if (p) files.push(String(p));
	}

	return { files, text, raw: value };
}

/**
 * Svelte 5 `{@attach}` that turns any GTK4 widget into a native OS drop target
 * (accepting files from file managers, text from browsers/editors, etc.).
 */
export function nativeDropTarget(options: NativeDropTargetOptions): GtkAttachment {
	const accept = options.accept ?? ['files', 'text'];
	const hoverClass = options.hoverClass ?? 'dnd-drop-over';

	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		const Gio = getGI('Gio', '2.0');
		const GObject = getGI('GObject', '2.0');
		if (!Gtk?.DropTarget || !Gdk) return;

		const action = resolveGdkAction(Gdk, options.action ?? 'copy');
		const gtypes: any[] = [];
		if (accept.includes('files')) {
			if (Gdk.FileList?.$gtype) gtypes.push(Gdk.FileList.$gtype);
			if (Gio?.File?.$gtype) gtypes.push(Gio.File.$gtype);
		}
		if (accept.includes('text') && GObject?.TYPE_STRING) {
			gtypes.push(GObject.TYPE_STRING);
		}
		if (gtypes.length === 0) return;

		const scope = new SignalScope();
		const target = Gtk.DropTarget.new(gtypes[0], action);
		if (gtypes.length > 1 && typeof target.set_gtypes === 'function') {
			target.set_gtypes(gtypes);
		}

		scope.connect(target, 'enter', (_t: any, x: number, y: number) => {
			if (hoverClass) widget.add_css_class?.(hoverClass);
			options.onEnter?.(x, y);
			return action;
		});

		scope.connect(target, 'motion', (_t: any, x: number, y: number) => {
			options.onMotion?.(x, y);
			return action;
		});

		scope.connect(target, 'leave', () => {
			if (hoverClass) widget.remove_css_class?.(hoverClass);
			options.onLeave?.();
		});

		scope.connect(target, 'drop', (_t: any, value: any, x: number, y: number) => {
			if (hoverClass) widget.remove_css_class?.(hoverClass);
			const payload = decodeDropValue(value);
			const res = options.onDrop(payload, x, y);
			return res !== false;
		});

		widget.add_controller(target);
		scope.add(() => {
			if (hoverClass) widget.remove_css_class?.(hoverClass);
			widget.remove_controller?.(target);
		});
		return () => scope.dispose();
	});
}

/**
 * Svelte 5 `{@attach}` that turns any GTK4 widget into a native OS drag source
 * (dragging files or text out to other Wayland/Linux desktop apps).
 */
export function nativeDragSource(options: NativeDragSourceOptions): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		const Gio = getGI('Gio', '2.0');
		if (!Gtk?.DragSource || !Gdk) return;

		const scope = new SignalScope();
		const source = new Gtk.DragSource();
		source.set_actions(resolveGdkAction(Gdk, options.action ?? 'copy'));

		scope.connect(source, 'prepare', () => {
			const files = options.getFiles?.() ?? [];
			if (files.length > 0 && Gio?.File && Gdk.ContentProvider) {
				try {
					const gfiles = files.map((p) =>
						p.startsWith('file://') ? Gio.File.new_for_uri(p) : Gio.File.new_for_path(p)
					);
					if (gfiles.length === 1 && typeof Gdk.ContentProvider.new_for_value === 'function') {
						return Gdk.ContentProvider.new_for_value(gfiles[0]);
					}
					if (Gdk.FileList?.new_from_array && typeof Gdk.ContentProvider.new_for_value === 'function') {
						return Gdk.ContentProvider.new_for_value(Gdk.FileList.new_from_array(gfiles));
					}
				} catch {
					// fall through to text/uri-list
				}
			}

			const text = options.getText?.();
			if (typeof text === 'string' && text.length > 0 && Gdk.ContentProvider?.new_for_value) {
				try {
					return Gdk.ContentProvider.new_for_value(text);
				} catch {
					return null;
				}
			}
			return null;
		});

		scope.connect(source, 'drag-begin', () => {
			if (options.iconName && Gtk.IconTheme) {
				try {
					const display = widget.get_display?.() ?? Gdk.Display.get_default?.();
					const theme = display ? Gtk.IconTheme.get_for_display(display) : null;
					const scale = Math.max(1, Number(widget.get_scale_factor?.() ?? 1));
					const paintable = theme?.lookup_icon(
						options.iconName,
						null,
						32,
						scale,
						Gtk.TextDirection.NONE,
						0
					);
					if (paintable) source.set_icon(paintable, 16, 16);
				} catch {
					// ignore
				}
			}
			options.onDragBegin?.();
		});

		scope.connect(source, 'drag-end', (_s: any, _drag: any, deleteData: boolean) => {
			options.onDragEnd?.(Boolean(deleteData));
		});

		widget.add_controller(source);
		scope.add(() => widget.remove_controller?.(source));
		return () => scope.dispose();
	});
}
