/**
 * Shared non-blocking `libsoup 3.0` HTTP helpers (`src/gtk/runtime/http.ts`).
 *
 * Eliminates `curl` subprocess forks across modules while enforcing:
 * - Strict `http://` / `https://` scheme allowlist (no `file://` or custom scheme SSRF)
 * - Per-request `Gio.Cancellable` + GLib timeout guard
 * - Hard maximum response byte cap (`maxBytes`)
 * - Atomic temp-file rename for `downloadToFileAsync`
 */

import { getGI } from './gi.js';

export interface HttpFetchOptions {
	/** Per-request timeout in seconds (default `8`). */
	readonly timeoutSec?: number;
	/** Hard upper bound on response body bytes (default `8 MiB`). */
	readonly maxBytes?: number;
	/** Optional external `Gio.Cancellable` to abort the request. */
	readonly cancellable?: any;
	/** Optional HTTP request headers. */
	readonly headers?: Readonly<Record<string, string>>;
}

export interface MultipartField {
	readonly name: string;
	readonly value?: string;
	readonly filePath?: string;
	readonly filename?: string;
	readonly contentType?: string;
}

let sharedSoupSession: any = null;

function getSharedSoupSession(): any | null {
	const Soup = getGI('Soup', '3.0');
	if (!Soup?.Session) return null;
	if (!sharedSoupSession) {
		sharedSoupSession = new Soup.Session();
	}
	return sharedSoupSession;
}

function assertHttpUrl(url: string): void {
	const trimmed = String(url ?? '').trim();
	if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
		throw new Error(`Unsupported URL scheme (only http/https allowed): ${trimmed.slice(0, 64)}`);
	}
}

function extractGBytes(bytes: any): Uint8Array {
	if (!bytes) return new Uint8Array(0);
	if (bytes instanceof Uint8Array) return bytes;
	if (typeof bytes.toArray === 'function') {
		const a = bytes.toArray();
		return a instanceof Uint8Array ? a : new Uint8Array(a);
	}
	if (typeof bytes.get_data === 'function') {
		const a = bytes.get_data();
		return a instanceof Uint8Array ? a : new Uint8Array(a ?? []);
	}
	return new Uint8Array(0);
}

function sendSoupMessageBytes(msg: any, options: HttpFetchOptions = {}): Promise<Uint8Array> {
	const Soup = getGI('Soup', '3.0');
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	const session = getSharedSoupSession();
	if (!session || !Soup?.Message || !GLib) {
		return Promise.reject(new Error('libsoup 3.0 unavailable'));
	}

	const timeoutSec = Math.max(1, options.timeoutSec ?? 8);
	const maxBytes = Math.max(1024, options.maxBytes ?? 8 * 1024 * 1024);

	if (options.headers && msg.request_headers?.append) {
		for (const [k, v] of Object.entries(options.headers)) {
			msg.request_headers.replace?.(k, v) ?? msg.request_headers.append(k, v);
		}
	}

	const ownCancel = Gio?.Cancellable ? new Gio.Cancellable() : null;
	let extCancelId: number | null = null;
	if (options.cancellable && ownCancel) {
		if (options.cancellable.is_cancelled?.()) {
			return Promise.reject(new Error('HTTP request cancelled'));
		}
		if (typeof options.cancellable.connect === 'function') {
			extCancelId = options.cancellable.connect(() => {
				try {
					ownCancel.cancel();
				} catch {
					// ignore
				}
			});
		}
	}

	return new Promise<Uint8Array>((resolve, reject) => {
		let settled = false;
		let timeoutId: number | null = null;

		const cleanup = () => {
			if (timeoutId !== null) {
				try {
					GLib.Source?.remove?.(timeoutId) ?? GLib.source_remove?.(timeoutId);
				} catch {
					// ignore
				}
				timeoutId = null;
			}
			if (extCancelId !== null && options.cancellable?.disconnect) {
				try {
					options.cancellable.disconnect(extCancelId);
				} catch {
					// ignore
				}
				extCancelId = null;
			}
		};

		const fail = (err: unknown) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err instanceof Error ? err : new Error(String(err)));
		};

		const succeed = (data: Uint8Array) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(data);
		};

		if (typeof GLib.timeout_add === 'function' && ownCancel) {
			timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, Math.round(timeoutSec * 1000), () => {
				timeoutId = null;
				try {
					ownCancel.cancel();
				} catch {
					// ignore
				}
				fail(new Error(`HTTP request timed out after ${timeoutSec}s`));
				return GLib.SOURCE_REMOVE ?? false;
			});
		}

		try {
			session.send_and_read_async(
				msg,
				GLib.PRIORITY_DEFAULT ?? 0,
				ownCancel,
				(sess: any, res: any) => {
					try {
						const gbytes = sess.send_and_read_finish(res);
						const status = Number(msg.get_status?.() ?? msg.status_code ?? 0);
						if (status < 200 || status >= 300) {
							fail(new Error(`HTTP ${status || 'error'}`));
							return;
						}
						const arr = extractGBytes(gbytes);
						if (arr.byteLength > maxBytes) {
							fail(new Error(`HTTP response exceeded ${maxBytes} bytes`));
							return;
						}
						succeed(arr);
					} catch (err) {
						fail(err);
					}
				}
			);
		} catch (err) {
			fail(err);
		}
	});
}

/** Fetches raw bytes over HTTP/HTTPS using native `libsoup 3.0`. */
export async function fetchBytesAsync(url: string, options: HttpFetchOptions = {}): Promise<Uint8Array> {
	assertHttpUrl(url);
	const Soup = getGI('Soup', '3.0');
	if (!Soup?.Message) {
		throw new Error('libsoup 3.0 unavailable');
	}
	const msg = Soup.Message.new('GET', url);
	if (!msg) throw new Error('Invalid HTTP URL');
	return sendSoupMessageBytes(msg, options);
}

/** Fetches a UTF-8 string over HTTP/HTTPS using native `libsoup 3.0`. */
export async function fetchTextAsync(url: string, options: HttpFetchOptions = {}): Promise<string> {
	const bytes = await fetchBytesAsync(url, options);
	return new TextDecoder('utf-8').decode(bytes);
}

/** Fetches and parses JSON over HTTP/HTTPS using native `libsoup 3.0`. */
export async function fetchJsonAsync<T = any>(url: string, options: HttpFetchOptions = {}): Promise<T> {
	const text = await fetchTextAsync(url, options);
	return JSON.parse(text) as T;
}

/** Downloads an HTTP/HTTPS resource atomically to `destPath` via `libsoup 3.0`. */
export async function downloadToFileAsync(
	url: string,
	destPath: string,
	options: HttpFetchOptions = {}
): Promise<boolean> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File || !GLib?.Bytes) return false;

	const bytes = await fetchBytesAsync(url, options);
	const tmpPath = `${destPath}.tmp.${Date.now()}.${Math.floor(Math.random() * 10000)}`;
	try {
		const tmpFile = Gio.File.new_for_path(tmpPath);
		await new Promise<void>((resolve, reject) => {
			tmpFile.replace_contents_bytes_async(
				new GLib.Bytes(bytes),
				null,
				false,
				Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2,
				options.cancellable ?? null,
				(f: any, res: any) => {
					try {
						f.replace_contents_finish(res);
						resolve();
					} catch (err) {
						reject(err);
					}
				}
			);
		});
		const dstFile = Gio.File.new_for_path(destPath);
		tmpFile.move(dstFile, Gio.FileCopyFlags?.OVERWRITE ?? 1, null, null);
		return true;
	} catch {
		try {
			Gio.File.new_for_path(tmpPath).delete(null);
		} catch {
			// ignore
		}
		return false;
	}
}

/** Submits a `multipart/form-data` POST over HTTP/HTTPS using native `Soup.Multipart` (zero `curl`). */
export async function postMultipartAsync(
	url: string,
	fields: readonly MultipartField[],
	options: HttpFetchOptions = {}
): Promise<string> {
	assertHttpUrl(url);
	const Soup = getGI('Soup', '3.0');
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Soup?.Multipart || !Soup?.Message?.new_from_multipart || !GLib?.Bytes) {
		throw new Error('libsoup 3.0 Soup.Multipart unavailable');
	}

	const multipart = new Soup.Multipart(Soup.FORM_MIME_TYPE_MULTIPART ?? 'multipart/form-data');
	for (const field of fields) {
		if (field.filePath) {
			const file = Gio?.File?.new_for_path?.(field.filePath);
			if (!file) throw new Error(`Cannot open upload file: ${field.filePath}`);
			const bytes = await new Promise<any>((resolve, reject) => {
				file.load_bytes_async(options.cancellable ?? null, (f: any, res: any) => {
					try {
						const [b] = f.load_bytes_finish(res);
						resolve(b);
					} catch (err) {
						reject(err);
					}
				});
			});
			const fname = field.filename ?? (field.filePath.split('/').pop() || 'upload.bin');
			multipart.append_form_file(
				field.name,
				fname,
				field.contentType ?? 'application/octet-stream',
				bytes
			);
		} else {
			multipart.append_form_string(field.name, field.value ?? '');
		}
	}

	const msg = Soup.Message.new_from_multipart(url, multipart);
	if (!msg) throw new Error('Failed constructing Soup multipart message');
	const respBytes = await sendSoupMessageBytes(msg, options);
	return new TextDecoder('utf-8').decode(respBytes);
}
