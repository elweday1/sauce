/**
 * Ergonomic `Promise`-based Native GTK4 & Libadwaita Dialogs & Toasts (`svelte-gjs/dialogs`).
 *
 * Turns GTK4's `GAsyncResult` callback ceremony into clean `await` calls:
 * - `openFile`, `saveFile`, `pickFolder` (`Gtk.FileDialog` + XDG Desktop Portal automatically)
 * - `pickColor` (`Gtk.ColorDialog` -> `{ r, g, b, a, hex, rgba }`)
 * - `alert`, `confirm`, `choose`, `prompt` (`Adw.AlertDialog` with automatic `Gtk.AlertDialog` fallback)
 * - `createToastController` (`Adw.ToastOverlay` `{@attach toasts.overlay}`)
 */

import { getGI } from '../runtime/gi.js';
import { SignalScope } from '../runtime/signal-scope.js';
import { setup, type GtkAttachment } from '../attachments/index.js';

export interface FileFilterSpec {
	name: string;
	patterns?: readonly string[];
	mimeTypes?: readonly string[];
}

export interface OpenFileOptions {
	title?: string;
	acceptLabel?: string;
	initialFolder?: string;
	filters?: readonly FileFilterSpec[];
	multiple?: boolean;
	parent?: any;
}

export interface SaveFileOptions {
	title?: string;
	acceptLabel?: string;
	initialFolder?: string;
	initialName?: string;
	filters?: readonly FileFilterSpec[];
	parent?: any;
}

export interface PickFolderOptions {
	title?: string;
	acceptLabel?: string;
	initialFolder?: string;
	multiple?: boolean;
	parent?: any;
}

export interface PickColorOptions {
	title?: string;
	/** Hex string (`#rrggbb` or `#rrggbbaa`) or CSS color string. */
	initialColor?: string;
	withAlpha?: boolean;
	parent?: any;
}

export interface PickedColor {
	r: number;
	g: number;
	b: number;
	a: number;
	hex: string;
	rgba: string;
}

export interface ToastOptions {
	timeout?: number;
	actionLabel?: string;
	onAction?: () => void;
	priority?: 'normal' | 'high';
}

export interface ToastController {
	/** `{@attach toasts.overlay}` on an `<toastoverlay>` (`Adw.ToastOverlay`). */
	readonly overlay: GtkAttachment;
	show(title: string, options?: ToastOptions): void;
	dismissAll(): void;
}

function resolveParentWindow(explicitParent?: any): any {
	if (explicitParent) return explicitParent;
	try {
		const Gio = getGI('Gio', '2.0');
		const app = Gio?.Application?.get_default?.();
		return app?.get_active_window?.() ?? app?.get_windows?.()?.[0] ?? null;
	} catch {
		return null;
	}
}

function isUserDismissal(err: unknown): boolean {
	const msg = String((err as any)?.message ?? err ?? '');
	return /dismiss|cancel|aborted/i.test(msg);
}

function buildFilterList(Gtk: any, Gio: any, filters?: readonly FileFilterSpec[]): any {
	if (!filters || filters.length === 0 || !Gtk?.FileFilter || !Gio?.ListStore) return null;
	const store = Gio.ListStore.new(Gtk.FileFilter.$gtype);
	for (const spec of filters) {
		const f = new Gtk.FileFilter();
		f.set_name(spec.name);
		for (const p of spec.patterns ?? []) f.add_pattern(p);
		for (const m of spec.mimeTypes ?? []) f.add_mime_type(m);
		store.append(f);
	}
	return store;
}

/** Pure helper converting normalized RGBA `[0..1]` components into `PickedColor`. */
export function formatPickedColor(r: number, g: number, b: number, a = 1): PickedColor {
	const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
	const rr = clamp01(r);
	const gg = clamp01(g);
	const bb = clamp01(b);
	const aa = clamp01(a);
	const byte = (v: number) => Math.round(v * 255);
	const hex2 = (v: number) => byte(v).toString(16).padStart(2, '0');
	const hex =
		aa < 0.999
			? `#${hex2(rr)}${hex2(gg)}${hex2(bb)}${hex2(aa)}`
			: `#${hex2(rr)}${hex2(gg)}${hex2(bb)}`;
	const rgba = `rgba(${byte(rr)}, ${byte(gg)}, ${byte(bb)}, ${Number(aa.toFixed(3))})`;
	return { r: rr, g: gg, b: bb, a: aa, hex, rgba };
}

/** Opens a native file chooser dialog (`Gtk.FileDialog`). Resolves to selected paths or `null` if cancelled. */
export function openFile(options: OpenFileOptions = {}): Promise<string[] | null> {
	const Gtk = getGI('Gtk', '4.0');
	const Gio = getGI('Gio', '2.0');
	if (!Gtk?.FileDialog) return Promise.resolve(null);

	const dialog = new Gtk.FileDialog();
	if (options.title) dialog.set_title(options.title);
	if (options.acceptLabel) dialog.set_accept_label(options.acceptLabel);
	if (options.initialFolder && Gio?.File) {
		dialog.set_initial_folder(Gio.File.new_for_path(options.initialFolder));
	}
	const filterList = buildFilterList(Gtk, Gio, options.filters);
	if (filterList) dialog.set_filters(filterList);

	const parent = resolveParentWindow(options.parent);

	return new Promise<string[] | null>((resolve, reject) => {
		if (options.multiple) {
			dialog.open_multiple(parent, null, (src: any, res: any) => {
				try {
					const list = src.open_multiple_finish(res);
					const paths: string[] = [];
					const n = list?.get_n_items?.() ?? 0;
					for (let i = 0; i < n; i++) {
						const item = list.get_item(i);
						const p = item?.get_path?.() ?? item?.get_uri?.();
						if (p) paths.push(String(p));
					}
					resolve(paths);
				} catch (err) {
					if (isUserDismissal(err)) resolve(null);
					else reject(err);
				}
			});
		} else {
			dialog.open(parent, null, (src: any, res: any) => {
				try {
					const file = src.open_finish(res);
					const p = file?.get_path?.() ?? file?.get_uri?.();
					resolve(p ? [String(p)] : null);
				} catch (err) {
					if (isUserDismissal(err)) resolve(null);
					else reject(err);
				}
			});
		}
	});
}

/** Opens a native save-file dialog (`Gtk.FileDialog.save`). Resolves to chosen path or `null` if cancelled. */
export function saveFile(options: SaveFileOptions = {}): Promise<string | null> {
	const Gtk = getGI('Gtk', '4.0');
	const Gio = getGI('Gio', '2.0');
	if (!Gtk?.FileDialog) return Promise.resolve(null);

	const dialog = new Gtk.FileDialog();
	if (options.title) dialog.set_title(options.title);
	if (options.acceptLabel) dialog.set_accept_label(options.acceptLabel);
	if (options.initialName) dialog.set_initial_name(options.initialName);
	if (options.initialFolder && Gio?.File) {
		dialog.set_initial_folder(Gio.File.new_for_path(options.initialFolder));
	}
	const filterList = buildFilterList(Gtk, Gio, options.filters);
	if (filterList) dialog.set_filters(filterList);

	const parent = resolveParentWindow(options.parent);

	return new Promise<string | null>((resolve, reject) => {
		dialog.save(parent, null, (src: any, res: any) => {
			try {
				const file = src.save_finish(res);
				resolve(file?.get_path?.() ?? file?.get_uri?.() ?? null);
			} catch (err) {
				if (isUserDismissal(err)) resolve(null);
				else reject(err);
			}
		});
	});
}

/** Opens a native folder picker dialog (`Gtk.FileDialog.select_folder`). */
export function pickFolder(options: PickFolderOptions = {}): Promise<string[] | null> {
	const Gtk = getGI('Gtk', '4.0');
	const Gio = getGI('Gio', '2.0');
	if (!Gtk?.FileDialog) return Promise.resolve(null);

	const dialog = new Gtk.FileDialog();
	if (options.title) dialog.set_title(options.title);
	if (options.acceptLabel) dialog.set_accept_label(options.acceptLabel);
	if (options.initialFolder && Gio?.File) {
		dialog.set_initial_folder(Gio.File.new_for_path(options.initialFolder));
	}

	const parent = resolveParentWindow(options.parent);

	return new Promise<string[] | null>((resolve, reject) => {
		if (options.multiple && typeof dialog.select_multiple_folders === 'function') {
			dialog.select_multiple_folders(parent, null, (src: any, res: any) => {
				try {
					const list = src.select_multiple_folders_finish(res);
					const out: string[] = [];
					const n = list?.get_n_items?.() ?? 0;
					for (let i = 0; i < n; i++) {
						const p = list.get_item(i)?.get_path?.();
						if (p) out.push(String(p));
					}
					resolve(out);
				} catch (err) {
					if (isUserDismissal(err)) resolve(null);
					else reject(err);
				}
			});
		} else {
			dialog.select_folder(parent, null, (src: any, res: any) => {
				try {
					const file = src.select_folder_finish(res);
					const p = file?.get_path?.() ?? file?.get_uri?.();
					resolve(p ? [String(p)] : null);
				} catch (err) {
					if (isUserDismissal(err)) resolve(null);
					else reject(err);
				}
			});
		}
	});
}

/** Opens a native color picker (`Gtk.ColorDialog`). Resolves to `{ r, g, b, a, hex, rgba }` or `null`. */
export function pickColor(options: PickColorOptions = {}): Promise<PickedColor | null> {
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	if (!Gtk?.ColorDialog || !Gdk?.RGBA) return Promise.resolve(null);

	const dialog = new Gtk.ColorDialog();
	if (options.title) dialog.set_title(options.title);
	dialog.set_with_alpha(Boolean(options.withAlpha));

	let initialRgba: any = null;
	if (options.initialColor) {
		const parsed = new Gdk.RGBA();
		if (parsed.parse(options.initialColor)) initialRgba = parsed;
	}

	const parent = resolveParentWindow(options.parent);

	return new Promise<PickedColor | null>((resolve, reject) => {
		dialog.choose_rgba(parent, initialRgba, null, (src: any, res: any) => {
			try {
				const rgba = src.choose_rgba_finish(res);
				if (!rgba) {
					resolve(null);
					return;
				}
				resolve(formatPickedColor(rgba.red, rgba.green, rgba.blue, rgba.alpha));
			} catch (err) {
				if (isUserDismissal(err)) resolve(null);
				else reject(err);
			}
		});
	});
}

/** Presents a multi-choice native dialog (`Adw.AlertDialog`, falling back to `Gtk.AlertDialog`). */
export function createToastController(): ToastController {
	let overlayWidget: any = null;
	const activeToasts = new Map<any, SignalScope>();

	const disposeToast = (toast: any) => {
		const scope = activeToasts.get(toast);
		if (scope) {
			activeToasts.delete(toast);
			scope.dispose();
		}
	};

	const overlay: GtkAttachment = setup((widget: any) => {
		overlayWidget = widget;
		return () => {
			if (overlayWidget === widget) overlayWidget = null;
			for (const [, scope] of [...activeToasts]) {
				scope.dispose();
			}
			activeToasts.clear();
		};
	});

	function show(title: string, options: ToastOptions = {}): void {
		const Adw = getGI('Adw', '1');
		if (!overlayWidget || !Adw?.Toast) return;

		const toast = new Adw.Toast({
			title,
			timeout: options.timeout ?? 4
		});
		const toastScope = new SignalScope();
		if (options.priority === 'high' && Adw.ToastPriority?.HIGH !== undefined) {
			toast.set_priority(Adw.ToastPriority.HIGH);
		}
		if (options.actionLabel) {
			toast.set_button_label(options.actionLabel);
			if (options.onAction) {
				toastScope.connect(toast, 'button-clicked', () => options.onAction?.());
			}
		}
		activeToasts.set(toast, toastScope);
		toastScope.connect(toast, 'dismissed', () => disposeToast(toast));
		overlayWidget.add_toast?.(toast);
	}

	function dismissAll(): void {
		for (const [toast, scope] of [...activeToasts]) {
			activeToasts.delete(toast);
			scope.dispose();
			try {
				toast.dismiss?.();
			} catch {
				// ignore
			}
		}
		activeToasts.clear();
	}

	return { overlay, show, dismissAll };
}
