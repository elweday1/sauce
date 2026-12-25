/**
 * Native GTK4 / Wayland Cross-Application OS Drag-and-Drop (`nativeDragSource`, `nativeDropTarget`).
 *
 * Wraps `Gtk.DragSource` and `Gtk.DropTarget` into clean Svelte 5 `{@attach}` attachments so
 * desktop apps and Wayland shells can drag files (`Gdk.FileList` / `Gio.File`), URI lists, and
 * text seamlessly between `svelte-gjs` windows and external apps (Nautilus, Firefox, VS Code, etc.).
 */

import { getGI } from '../runtime/gi.js';
import { logGtkWarn } from '../runtime/log.js';
import { safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import { setup, type GtkAttachment } from '../attachments/index.js';

export type NativeDragAction = 'copy' | 'move' | 'link' | 'all';

export interface NativeDropPayload {
	/** Decoded local file paths (when files or `file://` URIs are dropped). */
	files: string[];
	/** Raw string text (when text or URI list is dropped). */
	text: string | null;
	/** Optional HTML fragment (when `readHtml: true` and the sender offers `text/html`). */
	html?: string | null;
	/** Underlying GJS value from `Gtk.DropTarget` or `Gdk.Drop`. */
	raw: unknown;
}

export interface NativeDropTargetOptions {
	/** Accepted payload kinds (default `['files', 'text']`). */
	accept?: readonly ('files' | 'text')[];
	/** Accepted drag action (default `'copy'`). */
	action?: NativeDragAction;
	/** CSS class toggled while a valid OS drag hovers over the widget (default `'dnd-drop-over'`). */
	hoverClass?: string;
	/** Use `Gtk.DropTargetAsync` to also read `text/html` (e.g. real `<img src>` from browser drags). */
	readHtml?: boolean;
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

function pickSingleDropAction(Gdk: any, target: any, allowedMask: number): number {
	const DA = Gdk?.DragAction;
	if (!DA || !allowedMask) return 0;
	let dropActions = 0;
	try {
		dropActions = Number(target?.get_current_drop?.()?.get_actions?.() ?? 0);
	} catch {
		// ignore unavailable drop action mask
	}
	const common = dropActions ? dropActions & allowedMask : allowedMask;
	for (const candidate of [DA.COPY, DA.MOVE, DA.LINK]) {
		if (candidate && (common & candidate) !== 0) return candidate;
	}
	for (const candidate of [DA.COPY, DA.MOVE, DA.LINK]) {
		if (candidate && (allowedMask & candidate) !== 0) return candidate;
	}
	return 0;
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

function decodeMimeBytes(bytes: Uint8Array): string {
	if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
		// UTF-16LE BOM (common in Chromium/Electron text/html drag offers).
		let out = '';
		for (let i = 2; i + 1 < bytes.length; i += 2) {
			const code = bytes[i] | (bytes[i + 1] << 8);
			if (code === 0) continue;
			out += String.fromCharCode(code);
		}
		return out;
	}
	try {
		return new TextDecoder('utf-8').decode(bytes);
	} catch {
		let out = '';
		for (let i = 0; i < bytes.length; i += 1) {
			const ch = bytes[i];
			if (ch !== 0) out += String.fromCharCode(ch);
		}
		return out;
	}
}

function readDropMimeAsync(
	drop: any,
	mimeTypes: string[],
	Gio: any,
	GLib: any
): Promise<string | null> {
	return new Promise((resolve) => {
		try {
			drop.read_async(
				mimeTypes,
				GLib?.PRIORITY_DEFAULT ?? 0,
				null,
				(_source: any, res: any) => {
					let stream: any = null;
					try {
						const out = drop.read_finish(res);
						stream = Array.isArray(out) ? out[0] : out;
					} catch {
						resolve(null);
						return;
					}
					if (!stream) {
						resolve(null);
						return;
					}
					const chunks: Uint8Array[] = [];
					let total = 0;
					const MAX_BYTES = 512 * 1024;
					const readNext = () => {
						stream.read_bytes_async(
							16384,
							GLib?.PRIORITY_DEFAULT ?? 0,
							null,
							(_s: any, r2: any) => {
								try {
									const gbytes = stream.read_bytes_finish(r2);
									const arr: Uint8Array | null = gbytes?.get_data?.() ?? null;
									if (arr && arr.length > 0 && total < MAX_BYTES) {
										chunks.push(arr);
										total += arr.length;
										readNext();
										return;
									}
								} catch {
									// finish with collected bytes
								}
								try {
									stream.close(null);
								} catch {
									// ignore
								}
								if (total === 0) {
									resolve(null);
									return;
								}
								const merged = new Uint8Array(total);
								let off = 0;
								for (const c of chunks) {
									merged.set(c, off);
									off += c.length;
								}
								resolve(decodeMimeBytes(merged));
							}
						);
					};
					void Gio;
					readNext();
				}
			);
		} catch {
			resolve(null);
		}
	});
}

function attachAsyncDropTarget(
	widget: any,
	options: NativeDropTargetOptions,
	hoverClass: string,
	action: number,
	accept: readonly ('files' | 'text')[],
	Gtk: any,
	Gdk: any,
	Gio: any
) {
	const GLib = getGI('GLib', '2.0');
	const mimes: string[] = [];
	if (accept.includes('files')) mimes.push('text/uri-list');
	if (accept.includes('text')) {
		mimes.push('text/html', 'text/plain;charset=utf-8', 'text/plain');
	}
	const formats = Gdk.ContentFormats.new(mimes);
	const target = Gtk.DropTargetAsync.new(formats, action);
	const scope = new SignalScope();

	const pickAction = (drop: any): number => {
		const offered = Number(drop?.get_actions?.() ?? 0);
		const compat = offered & action;
		if (compat & Gdk.DragAction.COPY) return Gdk.DragAction.COPY;
		if (compat & Gdk.DragAction.MOVE) return Gdk.DragAction.MOVE;
		if (compat & Gdk.DragAction.LINK) return Gdk.DragAction.LINK;
		return 0;
	};

	scope.connect(target, 'drag-enter', (_t: any, drop: any, x: number, y: number) => {
		if (hoverClass) widget.add_css_class?.(hoverClass);
		options.onEnter?.(x, y);
		return pickAction(drop);
	});

	scope.connect(target, 'drag-motion', (_t: any, drop: any, x: number, y: number) => {
		options.onMotion?.(x, y);
		return pickAction(drop);
	});

	scope.connect(target, 'drag-leave', () => {
		if (hoverClass) widget.remove_css_class?.(hoverClass);
		options.onLeave?.();
	});

	scope.connect(target, 'drop', (_t: any, drop: any, x: number, y: number) => {
		if (hoverClass) widget.remove_css_class?.(hoverClass);
		const chosen = pickAction(drop);
		const offered = drop?.get_formats?.();
		const hasMime = (m: string) => Boolean(offered?.contain_mime_type?.(m));

		void (async () => {
			const files: string[] = [];
			let text: string | null = null;
			let html: string | null = null;

			if (accept.includes('files') && hasMime('text/uri-list')) {
				const uriRaw = await readDropMimeAsync(drop, ['text/uri-list'], Gio, GLib);
				if (uriRaw) {
					for (const line of uriRaw.split(/\r?\n/)) {
						const t = line.trim();
						if (!t || t.startsWith('#')) continue;
						if (/^file:\/\//i.test(t)) {
							try {
								files.push(decodeURIComponent(t.replace(/^file:\/\//i, '')));
							} catch {
								files.push(t.replace(/^file:\/\//i, ''));
							}
						} else if (t.startsWith('/')) {
							files.push(t);
						} else if (!text) {
							text = t;
						}
					}
				}
			}

			if (accept.includes('text') && hasMime('text/html')) {
				html = await readDropMimeAsync(drop, ['text/html'], Gio, GLib);
			}

			if (accept.includes('text') && (hasMime('text/plain;charset=utf-8') || hasMime('text/plain'))) {
				const plainMimes = ['text/plain;charset=utf-8', 'text/plain'].filter(hasMime);
				const plain = await readDropMimeAsync(drop, plainMimes, Gio, GLib);
				if (plain && plain.trim()) text = plain;
			}

			const accepted = options.onDrop({ files, text, html, raw: drop }, x, y) !== false;
			try {
				drop.finish(accepted ? chosen || Gdk.DragAction.COPY : 0);
			} catch {
				// ignore
			}
		})();

		return true;
	});

	widget.add_controller(target);
	scope.add(() => {
		if (hoverClass) widget.remove_css_class?.(hoverClass);
		safeRemoveController(widget, target);
	});
	return () => scope.dispose();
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
		if (options.readHtml && Gtk.DropTargetAsync && Gdk.ContentFormats) {
			return attachAsyncDropTarget(widget, options, hoverClass, action, accept, Gtk, Gdk, Gio);
		}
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
			return pickSingleDropAction(Gdk, target, action);
		});

		scope.connect(target, 'motion', (_t: any, x: number, y: number) => {
			options.onMotion?.(x, y);
			return pickSingleDropAction(Gdk, target, action);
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
			safeRemoveController(widget, target);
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
		const GLib = getGI('GLib', '2.0');
		const GObject = getGI('GObject', '2.0');
		if (!Gtk?.DragSource || !Gdk) return;

		const scope = new SignalScope();
		const source = new Gtk.DragSource();
		source.set_actions(resolveGdkAction(Gdk, options.action ?? 'copy'));
		source.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);

		let lastDraggedFiles: string[] = [];

		scope.connect(source, 'prepare', () => {
			const files = (options.getFiles?.() ?? []).filter((p): p is string => Boolean(p && p.trim()));
			lastDraggedFiles = files;

			if (files.length > 0 && Gio?.File && Gdk.ContentProvider) {
				const providers: any[] = [];
				const gfiles = files.map((p) =>
					p.startsWith('file://') ? Gio.File.new_for_uri(p) : Gio.File.new_for_path(p)
				);

				// 1. text/uri-list — universally accepted by Wayland/Electron/Chromium/Firefox/Nautilus
				if (GLib?.Bytes && typeof Gdk.ContentProvider.new_for_bytes === 'function') {
					try {
						const uriList = `${gfiles.map((f) => f.get_uri()).join('\r\n')}\r\n`;
						const encoded = new TextEncoder().encode(uriList);
						const pUri = Gdk.ContentProvider.new_for_bytes('text/uri-list', GLib.Bytes.new(encoded));
						if (pUri) providers.push(pUri);
					} catch {
						// ignore
					}
				}

				// 2. Raw image MIME bytes for single image files (PNG/JPEG/WebP)
				if (
					files.length === 1 &&
					GLib?.file_get_contents &&
					GLib?.Bytes &&
					typeof Gdk.ContentProvider.new_for_bytes === 'function'
				) {
					const path = gfiles[0]?.get_path?.() ?? '';
					const lower = path.toLowerCase();
					const mime = lower.endsWith('.png')
						? 'image/png'
						: lower.endsWith('.jpg') || lower.endsWith('.jpeg')
							? 'image/jpeg'
							: lower.endsWith('.webp')
								? 'image/webp'
								: null;
					if (mime && path) {
						try {
							const MAX_DND_IMAGE_BYTES = 25 * 1024 * 1024;
							let sizeOk = false;
							if (typeof gfiles[0]?.query_info === 'function') {
								const info = gfiles[0].query_info(
									'standard::size',
									Gio.FileQueryInfoFlags?.NONE ?? 0,
									null
								);
								const size = Number(info?.get_size?.() ?? -1);
								sizeOk = size > 0 && size <= MAX_DND_IMAGE_BYTES;
							}
							if (sizeOk) {
								const [ok, contents] = GLib.file_get_contents(path);
								if (ok && contents && contents.length > 0 && contents.length <= MAX_DND_IMAGE_BYTES) {
									const pImg = Gdk.ContentProvider.new_for_bytes(mime, GLib.Bytes.new(contents));
									if (pImg) providers.push(pImg);
								}
							}
						} catch {
							// ignore
						}
					}
				}

				// 3. Native GTK4 GFile / GdkFileList boxed GObject.Value for GTK4 drop targets
				if (GObject?.Value && typeof Gdk.ContentProvider.new_for_value === 'function') {
					try {
						if (gfiles.length === 1 && Gio.File.$gtype) {
							const val = new GObject.Value();
							val.init(Gio.File.$gtype);
							val.set_object(gfiles[0]);
							const pFile = Gdk.ContentProvider.new_for_value(val);
							if (pFile) providers.push(pFile);
						} else if (Gdk.FileList?.new_from_array && Gdk.FileList.$gtype) {
							const val = new GObject.Value();
							val.init(Gdk.FileList.$gtype);
							val.set_boxed(Gdk.FileList.new_from_array(gfiles));
							const pList = Gdk.ContentProvider.new_for_value(val);
							if (pList) providers.push(pList);
						}
					} catch {
						// ignore — text/uri-list & image/* providers still cover all apps
					}
				}

				if (providers.length === 1) return providers[0];
				if (providers.length > 1 && typeof Gdk.ContentProvider.new_union === 'function') {
					try {
						return Gdk.ContentProvider.new_union(providers);
					} catch (err) {
						logGtkWarn('nativeDragSource', 'new_union failed:', err);
						return providers[0];
					}
				}
				if (providers.length > 0) return providers[0];
			}

			const text = options.getText?.();
			if (typeof text === 'string' && text.length > 0 && Gdk.ContentProvider) {
				if (GLib?.Bytes && typeof Gdk.ContentProvider.new_for_bytes === 'function') {
					try {
						const encoded = new TextEncoder().encode(text);
						return Gdk.ContentProvider.new_for_bytes('text/plain;charset=utf-8', GLib.Bytes.new(encoded));
					} catch {
						// fall through
					}
				}
				if (typeof Gdk.ContentProvider.new_for_value === 'function') {
					try {
						return Gdk.ContentProvider.new_for_value(text);
					} catch {
						return null;
					}
				}
			}
			return null;
		});

		scope.connect(source, 'drag-begin', () => {
			let iconSet = false;
			// Use live widget paintable (e.g. crisp screenshot thumbnail) when dragging an image file
			if (lastDraggedFiles.length === 1 && Gtk.WidgetPaintable) {
				const lower = lastDraggedFiles[0].toLowerCase();
				if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg') || lower.endsWith('.webp')) {
					try {
						const paintable = Gtk.WidgetPaintable.new(widget);
						if (paintable) {
							source.set_icon(paintable, 24, 24);
							iconSet = true;
						}
					} catch {
						// fall back to iconName
					}
				}
			}
			if (!iconSet && options.iconName && Gtk.IconTheme) {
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
		scope.add(() => safeRemoveController(widget, source));
		return () => scope.dispose();
	});
}

export interface NativeDragHoverOptions {
	/** CSS class toggled while any OS drag hovers over the widget (default `'dnd-spring-hover'`). */
	hoverClass?: string;
	/** Optional spring-load dwell duration in milliseconds before firing `onDwell`. */
	dwellMs?: number;
	/** Guard evaluated on enter/dwell; return `false` to skip highlighting & spring-loading. */
	enabled?: () => boolean;
	onEnter?: (x: number, y: number) => void;
	onMotion?: (x: number, y: number) => void;
	onLeave?: () => void;
	/** Fired once after hovering continuously for `dwellMs` milliseconds. */
	onDwell?: () => void;
}

/**
 * Spring-loaded OS drag hover observer (`Gtk.DropControllerMotion`).
 *
 * Fires on ANY incoming Wayland `wl_data_device` drag regardless of MIME type (files, URLs,
 * images, browser tabs, etc.) without advertising drop acceptance.
 */
export function nativeDragHover(options: NativeDragHoverOptions): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk');
		if (!Gtk?.DropControllerMotion) return;

		const scope = new SignalScope();
		const motion = new Gtk.DropControllerMotion();
		const hoverClass = options.hoverClass ?? 'dnd-spring-hover';
		const dwellMs = options.dwellMs ?? 380;
		let dwellTimer: (() => void) | null = null;
		let active = false;

		const clearDwell = () => {
			if (dwellTimer !== null) {
				dwellTimer();
				dwellTimer = null;
			}
		};

		const setHover = (next: boolean) => {
			if (active === next) return;
			active = next;
			try {
				if (next) widget.add_css_class?.(hoverClass);
				else widget.remove_css_class?.(hoverClass);
			} catch {
				// ignore disposed widget
			}
		};

		scope.connect(motion, 'enter', (_c: any, x: number, y: number) => {
			if (options.enabled && !options.enabled()) return;
			setHover(true);
			options.onEnter?.(x, y);
			clearDwell();
			if (options.onDwell && dwellMs >= 0) {
				dwellTimer = scope.timeout(dwellMs, () => {
					dwellTimer = null;
					if (!active) return;
					if (options.enabled && !options.enabled()) {
						setHover(false);
						return;
					}
					setHover(false);
					options.onDwell?.();
				});
			}
		});

		scope.connect(motion, 'motion', (_c: any, x: number, y: number) => {
			if (!active) return;
			options.onMotion?.(x, y);
		});

		scope.connect(motion, 'leave', () => {
			clearDwell();
			if (active) {
				setHover(false);
				options.onLeave?.();
			}
		});

		widget.add_controller(motion);
		scope.add(() => {
			clearDwell();
			setHover(false);
			safeRemoveController(widget, motion);
		});
		return () => scope.dispose();
	});
}
