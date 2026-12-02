/**
 * Cross-compositor GTK4 / Wayland clipboard helpers for `svelte-gjs` apps.
 * Uses native `Gdk.Display.get_default().get_clipboard()` (zero subprocesses),
 * falling back to `wl-copy` / `wl-paste` if no default GDK display is initialized.
 */

import { getGI } from './gi.js';
import { connectManaged } from './signal-scope.js';
import { execAsync } from '../reactivity/gobject.js';

function getDefaultClipboard(): any | null {
	try {
		const Gdk = getGI('Gdk', '4.0');
		return Gdk?.Display?.get_default?.()?.get_clipboard?.() ?? null;
	} catch {
		return null;
	}
}

export interface CopyToClipboardOptions {
	/**
	 * Marks clipboard content with `x-kde-passwordManagerHint` (`"secret"`) and
	 * `application/x-kde-passwordManagerHint` via `Gdk.ContentProvider.new_union` so
	 * clipboard managers (including `shell-clipboard`) ignore it without reading a byte.
	 */
	readonly sensitive?: boolean;
}

/**
 * Copies plain text to the default clipboard synchronously via `Gdk.Clipboard`
 * (falling back to `wl-copy` if no default GDK display exists).
 *
 * When `options.sensitive` is `true`, advertises `x-kde-passwordManagerHint` alongside
 * `text/plain;charset=utf-8` via `Gdk.ContentProvider.new_union` so clipboard history
 * daemons skip recording the secret.
 */
export function copyToClipboard(text: string, options?: CopyToClipboardOptions): void {
	if (!text) return;
	const clipboard = getDefaultClipboard();

	if (options?.sensitive) {
		try {
			const Gdk = getGI('Gdk', '4.0');
			const GLib = getGI('GLib', '2.0');
			if (
				clipboard &&
				typeof clipboard.set_content === 'function' &&
				typeof Gdk?.ContentProvider?.new_for_bytes === 'function' &&
				typeof Gdk?.ContentProvider?.new_union === 'function' &&
				GLib?.Bytes
			) {
				const encoder = new TextEncoder();
				const textBytes = encoder.encode(text);
				const secretBytes = encoder.encode('secret');
				const toGBytes = (arr: Uint8Array) =>
					typeof GLib.Bytes.new === 'function' ? GLib.Bytes.new(arr) : new GLib.Bytes(arr);
				try {
					const providers = [
						Gdk.ContentProvider.new_for_bytes('text/plain;charset=utf-8', toGBytes(textBytes)),
						Gdk.ContentProvider.new_for_bytes('text/plain', toGBytes(textBytes)),
						Gdk.ContentProvider.new_for_bytes('x-kde-passwordManagerHint', toGBytes(secretBytes)),
						Gdk.ContentProvider.new_for_bytes(
							'application/x-kde-passwordManagerHint',
							toGBytes(secretBytes)
						)
					].filter(Boolean);
					if (providers.length > 0) {
						const union = Gdk.ContentProvider.new_union(providers);
						if (union && clipboard.set_content(union)) {
							return;
						}
					}
				} finally {
					textBytes.fill(0);
					secretBytes.fill(0);
				}
			}
		} catch {
			// fall through to standard clipboard copy if Gdk.ContentProvider union is unavailable
		}
	}

	try {
		if (clipboard && typeof clipboard.set === 'function') {
			clipboard.set(text);
			return;
		}
	} catch {
		// fall through to wl-copy
	}
	execAsync(['wl-copy', '--', text]).catch(() => {});
}

/**
 * Convenience wrapper that copies a secret (e.g., Wi-Fi passphrase or token) to the
 * clipboard tagged with `x-kde-passwordManagerHint` so clipboard history managers ignore it.
 */
export function copySecretToClipboard(text: string): void {
	copyToClipboard(text, { sensitive: true });
}

/**
 * Asynchronously reads plain text from the default `Gdk.Clipboard`
 * (falling back to `wl-paste --no-newline` if headless / no GDK display).
 */
export function readClipboardText(): Promise<string | null> {
	const clipboard = getDefaultClipboard();
	if (clipboard && typeof clipboard.read_text_async === 'function') {
		return new Promise<string | null>((resolve) => {
			try {
				clipboard.read_text_async(null, (src: any, res: any) => {
					try {
						const text = src.read_text_finish(res);
						resolve(typeof text === 'string' ? text : null);
					} catch {
						resolve(null);
					}
				});
			} catch {
				resolve(null);
			}
		});
	}
	return execAsync(['wl-paste', '--no-newline'])
		.then((out) => (typeof out === 'string' ? out : null))
		.catch(() => null);
}

/**
 * Asynchronously reads a `Gdk.Texture` image from the default `Gdk.Clipboard`.
 * Resolves to `null` if the clipboard holds no image or no GDK display is active.
 */
export function readClipboardTexture(): Promise<any | null> {
	const clipboard = getDefaultClipboard();
	if (!clipboard || typeof clipboard.read_texture_async !== 'function') {
		return Promise.resolve(null);
	}
	return new Promise<any | null>((resolve) => {
		try {
			clipboard.read_texture_async(null, (src: any, res: any) => {
				try {
					resolve(src.read_texture_finish(res) ?? null);
				} catch {
					resolve(null);
				}
			});
		} catch {
			resolve(null);
		}
	});
}

/**
 * Writes a `Gdk.Texture` to the default `Gdk.Clipboard` via `Gdk.ContentProvider`.
 * Resolves to `true` on success or `false` if unavailable / rejected.
 */
export async function writeClipboardTexture(texture: any): Promise<boolean> {
	if (!texture) return false;
	const clipboard = getDefaultClipboard();
	if (!clipboard) return false;

	try {
		const Gdk = getGI('Gdk', '4.0');
		if (
			typeof clipboard.set_content === 'function' &&
			typeof Gdk?.ContentProvider?.new_for_value === 'function'
		) {
			const provider = Gdk.ContentProvider.new_for_value(texture);
			if (provider) {
				return Boolean(clipboard.set_content(provider));
			}
		}
		if (typeof clipboard.set_texture === 'function') {
			clipboard.set_texture(texture);
			return true;
		}
		if (typeof clipboard.set === 'function') {
			clipboard.set(texture);
			return true;
		}
	} catch {
		return false;
	}
	return false;
}

/**
 * Subscribes to `Gdk.Clipboard::changed` via `connectManaged` and returns an idempotent disposer.
 */
export function watchClipboard(onChange: () => void): () => void {
	const clipboard = getDefaultClipboard();
	if (!clipboard) return () => {};
	return connectManaged(clipboard, 'changed', () => {
		onChange();
	});
}
