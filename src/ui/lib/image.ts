import { getGI, isGjsEnvironment } from '#gtk';
import { bindAbortToCancellable, throwIfAborted } from '../../sys/abort.ts';

declare const IMAGE_BRAND: unique symbol;
export type ImageHandle = { readonly [IMAGE_BRAND]: true };

declare const PAINTABLE_BRAND: unique symbol;
export type PaintableHandle = { readonly [PAINTABLE_BRAND]: true };

export interface ImageLoadOptions {
	maxWidth?: number;
	maxHeight?: number;
	signal?: AbortSignal;
}

export interface ImageSize {
	readonly width: number;
	readonly height: number;
}

export interface SampledPixel {
	readonly r: number;
	readonly g: number;
	readonly b: number;
	readonly hex: string;
}

export interface ImageScaleOptions {
	fit?: 'contain' | 'cover' | 'fill';
}

export interface ImageSaveOptions {
	mode?: number;
	signal?: AbortSignal;
}

export interface DmabufTextureSpec {
	width: number;
	height: number;
	fourcc: number;
	modifierLo: number;
	modifierHi: number;
	fds: readonly number[];
	offsets: readonly number[];
	strides: readonly number[];
	premultiplied?: boolean;
}

export interface ImageAdapter {
	loadImage(path: string, opts?: ImageLoadOptions): Promise<ImageHandle>;
	imageFromBytes(bytes: Uint8Array, opts?: ImageLoadOptions): Promise<ImageHandle>;
	imageFromRgbaBytes?(
		rgba: Uint8Array,
		width: number,
		height: number,
		rowstride?: number
	): ImageHandle | null;
	scaleImage(img: ImageHandle, width: number, height: number, opts?: ImageScaleOptions): ImageHandle;
	cropImage?(img: ImageHandle, x: number, y: number, width: number, height: number): ImageHandle;
	getImageSize(img: ImageHandle): ImageSize;
	probeImageFileSize?(path: string, signal?: AbortSignal): Promise<ImageSize | null>;
	saveImagePng(img: ImageHandle, path: string, opts?: ImageSaveOptions): Promise<void>;
	compositeImageToPng?(
		img: ImageHandle,
		destPath: string,
		drawOverlay: (cr: any, width: number, height: number) => void,
		opts?: ImageSaveOptions
	): Promise<void>;
	imageToPaintable?(img: ImageHandle): PaintableHandle | null;
	loadPaintable?(path: string, signal?: AbortSignal): Promise<PaintableHandle | null>;
	paintableFromRgbBytes?(
		rgb: Uint8Array,
		width: number,
		height: number,
		rowstride?: number
	): PaintableHandle | null;
	paintableFromRgbaBytes?(
		rgba: Uint8Array,
		width: number,
		height: number,
		rowstride?: number
	): PaintableHandle | null;
	supportsDmabufTexture?(): boolean;
	paintableFromDmabuf?(spec: DmabufTextureSpec): PaintableHandle | null;
	drawToCairo(cr: any, img: ImageHandle, x: number, y: number, w?: number, h?: number): void;
	samplePixel?(img: ImageHandle, x: number, y: number): SampledPixel | null;
	drawZoomed?(
		cr: any,
		img: ImageHandle,
		srcX: number,
		srcY: number,
		dstX: number,
		dstY: number,
		dstSize: number,
		zoom: number
	): boolean;
	releaseImage(img: ImageHandle): void;
	releasePaintable?(paintable: PaintableHandle): void;
}

const handleToNative = new WeakMap<object, any>();
const paintableToNative = new WeakMap<object, any>();

/** Header bytes read for async dimension probing (covers PNG/GIF/BMP/WebP immediately, JPEG SOF in practice). */
const IMAGE_HEADER_PROBE_BYTES = 64 * 1024;
/** Cumulative released native pixel bytes that triggers an immediate (rate-limited) GC. */
const NATIVE_RELEASE_GC_BYTES = 32 * 1024 * 1024;
/** Cumulative released pixbuf/texture count that triggers an immediate (rate-limited) GC. */
const NATIVE_RELEASE_GC_COUNT = 64;
/** Cumulative released DMABUF textures that triggers an immediate (rate-limited) GC. */
const DMABUF_RELEASE_GC_COUNT = 12;
const NATIVE_RELEASE_GC_MIN_INTERVAL_MS = 250;
/** Debounced idle sweep delay after the last release. */
const NATIVE_RELEASE_SWEEP_DELAY_MS = 150;
/** Skip the debounced sweep for trivially small releases (icons) to avoid pointless full GCs. */
const NATIVE_RELEASE_SWEEP_MIN_BYTES = 256 * 1024;

const u16be = (b: Uint8Array, o: number): number => (b[o] << 8) | b[o + 1];
const u16le = (b: Uint8Array, o: number): number => b[o] | (b[o + 1] << 8);
const u24le = (b: Uint8Array, o: number): number => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const u32be = (b: Uint8Array, o: number): number =>
	((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u32le = (b: Uint8Array, o: number): number =>
	(b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const ascii = (b: Uint8Array, o: number, s: string): boolean => {
	if (o + s.length > b.length) return false;
	for (let i = 0; i < s.length; i++) if (b[o + i] !== s.charCodeAt(i)) return false;
	return true;
};

/** Returns true when `b` starts with a PNG/JPEG/GIF/BMP/WebP signature. */
export function hasKnownImageMagic(b: Uint8Array): boolean {
	if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 'PNG')) return true;
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
	if (ascii(b, 0, 'GIF8') || ascii(b, 0, 'BM')) return true;
	return ascii(b, 0, 'RIFF') && b.length >= 12 && ascii(b, 8, 'WEBP');
}

/**
 * Pure-JS image header dimension parser (PNG, JPEG, WebP, GIF, BMP). Returns `null` when the format is
 * unrecognised or `b` does not yet contain the dimension fields. Ignores EXIF orientation (like
 * `GdkPixbuf.Pixbuf.get_file_info`).
 */
export function parseImageHeaderSize(b: Uint8Array): ImageSize | null {
	const ok = (width: number, height: number): ImageSize | null =>
		Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
	const n = b.length;

	// PNG: signature + IHDR
	if (n >= 24 && b[0] === 0x89 && ascii(b, 1, 'PNG') && ascii(b, 12, 'IHDR')) {
		return ok(u32be(b, 16), u32be(b, 20));
	}
	// GIF87a / GIF89a
	if (n >= 10 && ascii(b, 0, 'GIF8')) {
		return ok(u16le(b, 6), u16le(b, 8));
	}
	// BMP
	if (n >= 26 && b[0] === 0x42 && b[1] === 0x4d) {
		const dibSize = u32le(b, 14);
		if (dibSize === 12) return ok(u16le(b, 18), u16le(b, 20));
		const w = u32le(b, 18) | 0;
		const h = u32le(b, 22) | 0;
		return ok(Math.abs(w), Math.abs(h));
	}
	// WebP (RIFF....WEBP + VP8 / VP8L / VP8X)
	if (n >= 30 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) {
		if (ascii(b, 12, 'VP8X')) return ok(1 + u24le(b, 24), 1 + u24le(b, 27));
		if (ascii(b, 12, 'VP8L') && b[20] === 0x2f) {
			const bits = u32le(b, 21);
			return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
		}
		if (ascii(b, 12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
			return ok(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff);
		}
		return null;
	}
	// JPEG: walk markers until a Start-Of-Frame segment
	if (n >= 4 && b[0] === 0xff && b[1] === 0xd8) {
		let p = 2;
		while (p + 4 <= n) {
			if (b[p] !== 0xff) {
				p++;
				continue;
			}
			let marker = b[p + 1];
			while (marker === 0xff && p + 2 < n) {
				p++;
				marker = b[p + 1];
			}
			if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x00) {
				p += 2;
				continue;
			}
			if (marker === 0xd9 || marker === 0xda) return null;
			const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
			if (isSof) {
				if (p + 9 > n) return null;
				return ok(u16be(b, p + 7), u16be(b, p + 5));
			}
			const len = u16be(b, p + 2);
			if (len < 2) return null;
			p += 2 + len;
		}
	}
	return null;
}

export function wrapImageHandle(native: any): ImageHandle {
	const handle = {} as ImageHandle;
	handleToNative.set(handle, native);
	return handle;
}

export function unwrapImageHandle(handle: ImageHandle): any {
	return handleToNative.get(handle) ?? null;
}

export function wrapPaintableHandle(native: any): PaintableHandle {
	const handle = {} as PaintableHandle;
	paintableToNative.set(handle, native);
	return handle;
}

export function unwrapPaintableHandle(handle: PaintableHandle): any {
	return paintableToNative.get(handle) ?? null;
}

function createGjsImageAdapter(): ImageAdapter {
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	const Gdk = getGI('Gdk', '4.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');

	let scratchDmabufPic: any = null;
	let dmabufBridgeVerified = false;
	let gcFn: (() => void) | null = null;
	let nativeIdleSweepTimer: ReturnType<typeof setTimeout> | null = null;
	let nativeReleasedBytes = 0;
	let nativeReleasedCount = 0;
	let dmabufReleasedSinceGc = 0;
	let lastNativeGcMs = 0;
	const dmabufHandles = new WeakSet<PaintableHandle>();

	void import('system')
		.then((m) => {
			gcFn = typeof m?.default?.gc === 'function' ? () => m.default.gc() : null;
		})
		.catch(() => {});

	const estimateNativeBytes = (native: any): number => {
		if (!native) return 0;
		try {
			const w = Number(native.get_width?.() ?? 0);
			const h = Number(native.get_height?.() ?? 0);
			if (!(w > 0) || !(h > 0)) return 0;
			const stride = Number(native.get_rowstride?.() ?? 0);
			return stride > 0 ? stride * h : w * h * 4;
		} catch {
			return 0;
		}
	};

	const runNativeGc = () => {
		if (nativeIdleSweepTimer !== null) {
			clearTimeout(nativeIdleSweepTimer);
			nativeIdleSweepTimer = null;
		}
		nativeReleasedBytes = 0;
		nativeReleasedCount = 0;
		dmabufReleasedSinceGc = 0;
		lastNativeGcMs = Date.now();
		gcFn?.();
	};

	/**
	 * Tracks cumulative native pixel memory (pixbufs, textures, DMABUF) dropped by releases. GJS only
	 * frees the C-side allocation when the JS wrapper is collected, which the GC may not schedule
	 * until much later because the wrapper itself is tiny; force a debounced collection instead.
	 */
	const noteNativeRelease = (native: any, isDmabuf: boolean) => {
		const bytes = estimateNativeBytes(native);
		if (bytes <= 0 && !isDmabuf) return;
		nativeReleasedBytes += bytes;
		nativeReleasedCount += 1;
		if (isDmabuf) dmabufReleasedSinceGc += 1;
		const overThreshold =
			nativeReleasedBytes >= NATIVE_RELEASE_GC_BYTES ||
			nativeReleasedCount >= NATIVE_RELEASE_GC_COUNT ||
			dmabufReleasedSinceGc >= DMABUF_RELEASE_GC_COUNT;
		if (overThreshold && Date.now() - lastNativeGcMs >= NATIVE_RELEASE_GC_MIN_INTERVAL_MS) {
			runNativeGc();
			return;
		}
		if (nativeIdleSweepTimer === null) {
			nativeIdleSweepTimer = setTimeout(() => {
				nativeIdleSweepTimer = null;
				if (nativeReleasedBytes >= NATIVE_RELEASE_SWEEP_MIN_BYTES || dmabufReleasedSinceGc > 0) {
					runNativeGc();
				} else {
					nativeReleasedBytes = 0;
					nativeReleasedCount = 0;
				}
			}, NATIVE_RELEASE_SWEEP_DELAY_MS);
		}
	};

	const closeDmabufFds = (fds: readonly number[]) => {
		for (const fd of fds) {
			if (!Number.isFinite(fd) || fd < 0) continue;
			try {
				GLib?.close?.(fd);
			} catch {
				// ignore
			}
		}
	};

	const ensureDmabufBridge = (): boolean => {
		if (!Gtk?.Picture || !Gdk?.DmabufTextureBuilder || !Gdk?.Display?.get_default?.()) {
			return false;
		}
		if (!scratchDmabufPic) {
			scratchDmabufPic = new Gtk.Picture();
		}
		if (dmabufBridgeVerified) return true;
		try {
			scratchDmabufPic.set_alternative_text?.('__sauce_dmabuf_ping__');
			scratchDmabufPic.mnemonic_activate?.(false);
			if (scratchDmabufPic.get_alternative_text?.() === '__sauce_dmabuf_pong__') {
				dmabufBridgeVerified = true;
			}
			scratchDmabufPic.set_alternative_text?.(null);
		} catch {
			// ignore
		}
		return dmabufBridgeVerified;
	};

	const ensurePixbuf = (img: ImageHandle) => {
		const pb = unwrapImageHandle(img);
		if (!pb) throw new Error('[#ui/image] Invalid or released ImageHandle');
		return pb;
	};

	const computeTargetSize = (
		srcW: number,
		srcH: number,
		dstW: number,
		dstH: number,
		fit: 'contain' | 'cover' | 'fill' = 'contain'
	) => {
		if (fit === 'fill' || srcW <= 0 || srcH <= 0) {
			return { w: Math.max(1, Math.round(dstW)), h: Math.max(1, Math.round(dstH)) };
		}
		const sx = dstW / srcW;
		const sy = dstH / srcH;
		const factor = fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
		return {
			w: Math.max(1, Math.round(srcW * factor)),
			h: Math.max(1, Math.round(srcH * factor))
		};
	};

	const adapter: ImageAdapter = {
		async loadImage(filePath, opts) {
			throwIfAborted(opts?.signal, filePath);
			if (!GdkPixbuf?.Pixbuf) throw new Error('[#ui/image] GdkPixbuf unavailable');

			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			try {
				if (Gio?.File?.new_for_path && typeof GdkPixbuf.Pixbuf.new_from_stream_at_scale_async === 'function') {
					const file = Gio.File.new_for_path(filePath);
					const stream = await new Promise<any>((resolve, reject) => {
						file.read_async(GLib?.PRIORITY_DEFAULT ?? 0, cancellable, (f: any, res: any) => {
							try {
								resolve(f.read_finish(res));
							} catch (e) {
								reject(e);
							}
						});
					});
					try {
						const pb = await new Promise<any>((resolve, reject) => {
							if (opts?.maxWidth || opts?.maxHeight) {
								GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
									stream,
									opts.maxWidth ?? -1,
									opts.maxHeight ?? -1,
									true,
									cancellable,
									(_s: any, res: any) => {
										try {
											resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
										} catch (e) {
											reject(e);
										}
									}
								);
							} else {
								GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, (_s: any, res: any) => {
									try {
										resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
									} catch (e) {
										reject(e);
									}
								});
							}
						});
						return wrapImageHandle(pb);
					} finally {
						try {
							stream.close?.(null);
						} catch {
							// ignore
						}
					}
				}

				const pb =
					opts?.maxWidth || opts?.maxHeight
						? GdkPixbuf.Pixbuf.new_from_file_at_scale(
								filePath,
								opts.maxWidth ?? -1,
								opts.maxHeight ?? -1,
								true
							)
						: GdkPixbuf.Pixbuf.new_from_file(filePath);
				return wrapImageHandle(pb);
			} finally {
				dispose();
			}
		},

		async imageFromBytes(bytes, opts) {
			throwIfAborted(opts?.signal);
			if (!GdkPixbuf?.Pixbuf || !Gio?.MemoryInputStream || !GLib?.Bytes) {
				throw new Error('[#ui/image] GdkPixbuf/MemoryInputStream unavailable');
			}
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
			const stream = Gio.MemoryInputStream.new_from_bytes(new GLib.Bytes(bytes));
			try {
				const pb = await new Promise<any>((resolve, reject) => {
					if (opts?.maxWidth || opts?.maxHeight) {
						GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
							stream,
							opts.maxWidth ?? -1,
							opts.maxHeight ?? -1,
							true,
							cancellable,
							(_s: any, res: any) => {
								try {
									resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
								} catch (e) {
									reject(e);
								}
							}
						);
					} else {
						GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable, (_s: any, res: any) => {
							try {
								resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res));
							} catch (e) {
								reject(e);
							}
						});
					}
				});
				return wrapImageHandle(pb);
			} finally {
				dispose();
				try {
					stream.close?.(null);
				} catch {
					// ignore
				}
			}
		},

		imageFromRgbaBytes(rgba, width, height, rowstride) {
			if (!GdkPixbuf?.Pixbuf?.new_from_bytes || !GLib?.Bytes) return null;
			try {
				const w = Math.max(1, Math.round(width));
				const h = Math.max(1, Math.round(height));
				const stride = rowstride ?? w * 4;
				const gbytes = GLib.Bytes.new ? GLib.Bytes.new(rgba) : new GLib.Bytes(rgba);
				const pb = GdkPixbuf.Pixbuf.new_from_bytes(
					gbytes,
					GdkPixbuf.Colorspace?.RGB ?? 0,
					true,
					8,
					w,
					h,
					stride
				);
				return pb ? wrapImageHandle(pb) : null;
			} catch {
				return null;
			}
		},

		scaleImage(img, width, height, opts) {
			const pb = ensurePixbuf(img);
			const srcW = Number(pb.get_width?.() ?? 0);
			const srcH = Number(pb.get_height?.() ?? 0);
			const { w, h } = computeTargetSize(srcW, srcH, width, height, opts?.fit);
			const scaled = pb.scale_simple(
				w,
				h,
				GdkPixbuf?.InterpType?.BILINEAR ?? 2
			);
			return wrapImageHandle(scaled);
		},

		cropImage(img, x, y, width, height) {
			const pb = ensurePixbuf(img);
			const srcW = Math.max(1, Number(pb.get_width?.() ?? 1));
			const srcH = Math.max(1, Number(pb.get_height?.() ?? 1));
			const cx = Math.max(0, Math.min(srcW - 1, Math.round(x)));
			const cy = Math.max(0, Math.min(srcH - 1, Math.round(y)));
			const cw = Math.max(1, Math.min(srcW - cx, Math.round(width)));
			const ch = Math.max(1, Math.min(srcH - cy, Math.round(height)));
			const sub = pb.new_subpixbuf(cx, cy, cw, ch);
			const detached = sub?.copy?.() ?? sub;
			return wrapImageHandle(detached);
		},

		getImageSize(img) {
			const pb = ensurePixbuf(img);
			return {
				width: Number(pb.get_width?.() ?? 0),
				height: Number(pb.get_height?.() ?? 0)
			};
		},

		async probeImageFileSize(filePath, signal) {
			if (!filePath || !Gio?.File?.new_for_path) return null;
			let normalized = String(filePath).trim();
			if (!normalized) return null;
			if (normalized.startsWith('file://')) {
				try {
					normalized = decodeURIComponent(normalized.slice(7));
				} catch {
					normalized = normalized.slice(7);
				}
			}
			if (signal?.aborted) return null;

			// Pure-JS header parse over the first 64 KiB via async Gio stream: never enters
			// GdkPixbuf/glycin on the GTK main thread (no sandboxed loader spawn + blocking wait).
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;
			let stream: any = null;
			try {
				const file = Gio.File.new_for_path(normalized);
				if (typeof file.read_async !== 'function') return null;
				stream = await new Promise<any>((resolve, reject) => {
					file.read_async(priority, cancellable, (f: any, res: any) => {
						try {
							resolve(f.read_finish(res));
						} catch (e) {
							reject(e);
						}
					});
				});
				if (!stream || typeof stream.read_bytes_async !== 'function') return null;

				const buf = new Uint8Array(IMAGE_HEADER_PROBE_BYTES);
				let total = 0;
				while (total < IMAGE_HEADER_PROBE_BYTES) {
					const gbytes = await new Promise<any>((resolve, reject) => {
						stream.read_bytes_async(
							IMAGE_HEADER_PROBE_BYTES - total,
							priority,
							cancellable,
							(s: any, res: any) => {
								try {
									resolve(s.read_bytes_finish(res));
								} catch (e) {
									reject(e);
								}
							}
						);
					});
					const chunk: Uint8Array | null = gbytes?.get_data?.() ?? gbytes?.toArray?.() ?? null;
					if (!chunk || chunk.length === 0) break;
					const take = Math.min(chunk.length, IMAGE_HEADER_PROBE_BYTES - total);
					buf.set(take === chunk.length ? chunk : chunk.subarray(0, take), total);
					total += take;
					const head = buf.subarray(0, total);
					const size = parseImageHeaderSize(head);
					if (size) return size;
					if (total >= 16 && !hasKnownImageMagic(head)) break;
				}
				return parseImageHeaderSize(buf.subarray(0, total));
			} catch {
				return null;
			} finally {
				dispose();
				if (stream) {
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
				}
			}
		},

		async saveImagePng(img, destPath, opts) {
			throwIfAborted(opts?.signal, destPath);
			const pb = ensurePixbuf(img);
			const mode = opts?.mode;
			const privateMode = mode !== undefined && (mode & 0o077) === 0;
			const priority = GLib?.PRIORITY_DEFAULT ?? 0;
			const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);

			const applyMode = () => {
				if (mode === undefined || !Gio?.File?.new_for_path) return;
				try {
					Gio.File.new_for_path(destPath).set_attribute_uint32?.(
						'unix::mode',
						mode,
						Gio.FileQueryInfoFlags?.NONE ?? 0,
						null
					);
				} catch {
					// ignore unsupported filesystem
				}
			};

			try {
				if (Gio?.File?.new_for_path && typeof pb.save_to_streamv_async === 'function') {
					const dstFile = Gio.File.new_for_path(destPath);
					if (typeof dstFile.replace_async === 'function') {
						const flags =
							(privateMode ? (Gio.FileCreateFlags?.PRIVATE ?? 1) : (Gio.FileCreateFlags?.NONE ?? 0)) |
							(Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);
						const outStream = await new Promise<any>((resolve, reject) => {
							dstFile.replace_async(null, false, flags, priority, cancellable, (f: any, res: any) => {
								try {
									resolve(f.replace_finish(res));
								} catch (err) {
									reject(err);
								}
							});
						});
						try {
							await new Promise<void>((resolve, reject) => {
								pb.save_to_streamv_async(outStream, 'png', [], [], cancellable, (_p: any, res: any) => {
									try {
										GdkPixbuf.Pixbuf.save_to_stream_finish(res);
										resolve();
									} catch (err) {
										reject(err);
									}
								});
							});
							applyMode();
							return;
						} finally {
							try {
								outStream?.close?.(null);
							} catch {
								// ignore
							}
						}
					}
				}
				pb.savev(destPath, 'png', [], []);
				applyMode();
			} finally {
				dispose();
			}
		},

		async compositeImageToPng(img, destPath, drawOverlay, opts) {
			throwIfAborted(opts?.signal, destPath);
			const pb = ensurePixbuf(img);
			const srcW = Math.max(1, Number(pb.get_width?.() ?? 1));
			const srcH = Math.max(1, Number(pb.get_height?.() ?? 1));
			const cairoSpec = 'cairo';
			const CairoMod = await import(cairoSpec);
			const Cairo = (CairoMod as any)?.default ?? CairoMod;
			const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, srcW, srcH);
			const cr = new Cairo.Context(surface);
			try {
				Gdk?.cairo_set_source_pixbuf?.(cr, pb, 0, 0);
				cr.paint();
				cr.save?.();
				try {
					drawOverlay(cr, srcW, srcH);
				} finally {
					cr.restore?.();
				}
				surface.writeToPNG(destPath);
				if (opts?.mode !== undefined && Gio?.File?.new_for_path) {
					try {
						Gio.File.new_for_path(destPath).set_attribute_uint32?.(
							'unix::mode',
							opts.mode,
							Gio.FileQueryInfoFlags?.NONE ?? 0,
							null
						);
					} catch {
						// ignore unsupported filesystem
					}
				}
			} finally {
				try {
					cr.$dispose?.();
				} catch {
					// ignore
				}
				try {
					surface.finish?.();
				} catch {
					// ignore
				}
			}
		},

		imageToPaintable(img) {
			const pb = unwrapImageHandle(img);
			if (!pb || !Gdk?.Texture?.new_for_pixbuf) return null;
			try {
				const tex = Gdk.Texture.new_for_pixbuf(pb);
				return tex ? wrapPaintableHandle(tex) : null;
			} catch {
				return null;
			}
		},

		async loadPaintable(filePath, signal) {
			throwIfAborted(signal, filePath);
			if (!Gdk?.Texture?.new_for_pixbuf) return null;
			// Async stream decode on a GIO worker thread (never `Gdk.Texture.new_from_bytes()` /
			// sync `load_contents()` which run glycin on the GTK main thread), then wrap the pixbuf.
			let img: ImageHandle | null = null;
			try {
				img = await adapter.loadImage(filePath, { signal });
				if (signal?.aborted) return null;
				return adapter.imageToPaintable?.(img) ?? null;
			} catch {
				return null;
			} finally {
				if (img) adapter.releaseImage(img);
			}
		},

		paintableFromRgbBytes(rgb, width, height, rowstride) {
			if (!Gdk?.MemoryTexture?.new || !GLib?.Bytes) return null;
			try {
				const w = Math.max(1, Math.round(width));
				const h = Math.max(1, Math.round(height));
				const stride = rowstride ?? w * 3;
				const gbytes = GLib.Bytes.new ? GLib.Bytes.new(rgb) : new GLib.Bytes(rgb);
				const fmt = Gdk.MemoryFormat?.R8G8B8 ?? 5;
				const tex = Gdk.MemoryTexture.new(w, h, fmt, gbytes, stride);
				return tex ? wrapPaintableHandle(tex) : null;
			} catch {
				return null;
			}
		},

		paintableFromRgbaBytes(rgba, width, height, rowstride) {
			if (!Gdk?.MemoryTexture?.new || !GLib?.Bytes) return null;
			try {
				const w = Math.max(1, Math.round(width));
				const h = Math.max(1, Math.round(height));
				const stride = rowstride ?? w * 4;
				const gbytes = GLib.Bytes.new ? GLib.Bytes.new(rgba) : new GLib.Bytes(rgba);
				const fmt = Gdk.MemoryFormat?.R8G8B8A8 ?? 2;
				const tex = Gdk.MemoryTexture.new(w, h, fmt, gbytes, stride);
				return tex ? wrapPaintableHandle(tex) : null;
			} catch {
				return null;
			}
		},

		supportsDmabufTexture() {
			return ensureDmabufBridge();
		},

		paintableFromDmabuf(spec) {
			const nPlanes = spec.fds.length;
			if (
				!ensureDmabufBridge() ||
				nPlanes <= 0 ||
				nPlanes > 4 ||
				spec.offsets.length < nPlanes ||
				spec.strides.length < nPlanes
			) {
				closeDmabufFds(spec.fds);
				return null;
			}

			const w = Math.max(1, Math.trunc(spec.width));
			const h = Math.max(1, Math.trunc(spec.height));
			const fourcc = Math.trunc(spec.fourcc) >>> 0;
			const modHi = Math.trunc(spec.modifierHi) >>> 0;
			const modLo = Math.trunc(spec.modifierLo) >>> 0;
			const premult = (spec.premultiplied ?? true) ? 1 : 0;

			const planes: string[] = [];
			for (let i = 0; i < nPlanes; i++) {
				planes.push(
					`${Math.trunc(spec.fds[i])},${Math.trunc(spec.strides[i]) >>> 0},${Math.trunc(spec.offsets[i]) >>> 0}`
				);
			}
			const cmd = `__sauce_dmabuf_build__:${w},${h},${fourcc},${modHi},${modLo},${premult},${nPlanes},${planes.join(',')}`;

			try {
				scratchDmabufPic.set_alternative_text?.(cmd);
				scratchDmabufPic.mnemonic_activate?.(false);
				const tex = scratchDmabufPic.get_paintable?.() ?? null;
				scratchDmabufPic.set_paintable?.(null);
				if (!tex) return null;
				const handle = wrapPaintableHandle(tex);
				dmabufHandles.add(handle);
				return handle;
			} catch {
				// If C emission hook didn't run and clear alternative_text, we still own the FDs
				if (scratchDmabufPic.get_alternative_text?.() === cmd) {
					closeDmabufFds(spec.fds);
				}
				scratchDmabufPic.set_alternative_text?.(null);
				scratchDmabufPic.set_paintable?.(null);
				return null;
			}
		},

		drawToCairo(cr, img, x, y, w, h) {
			const pb = ensurePixbuf(img);
			const srcW = Math.max(1, Number(pb.get_width?.() ?? 1));
			const srcH = Math.max(1, Number(pb.get_height?.() ?? 1));
			cr.save?.();
			try {
				if (w !== undefined && h !== undefined && (w !== srcW || h !== srcH)) {
					cr.translate(x, y);
					cr.scale(w / srcW, h / srcH);
					Gdk?.cairo_set_source_pixbuf?.(cr, pb, 0, 0);
					cr.rectangle(0, 0, srcW, srcH);
					cr.fill();
				} else {
					Gdk?.cairo_set_source_pixbuf?.(cr, pb, x, y);
					cr.rectangle(x, y, srcW, srcH);
					cr.fill();
				}
			} finally {
				cr.restore?.();
			}
		},

		samplePixel(img, x, y) {
			const pb = unwrapImageHandle(img);
			if (!pb) return null;
			const w = Number(pb.get_width?.() ?? 0);
			const h = Number(pb.get_height?.() ?? 0);
			if (w <= 0 || h <= 0) return null;
			const px = Math.max(0, Math.min(w - 1, Math.round(x)));
			const py = Math.max(0, Math.min(h - 1, Math.round(y)));
			const ch = Math.max(3, Number(pb.get_n_channels?.() ?? 3));
			const stride = Math.max(w * ch, Number(pb.get_rowstride?.() ?? w * ch));
			const gbytes = pb.read_pixel_bytes?.();
			const raw = gbytes?.get_data?.() ?? pb.get_pixels?.();
			if (!raw) return null;
			const idx = py * stride + px * ch;
			if (idx + 2 >= raw.length) return null;
			const r = Number(raw[idx]) & 0xff;
			const g = Number(raw[idx + 1]) & 0xff;
			const b = Number(raw[idx + 2]) & 0xff;
			const hex = `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`.toUpperCase();
			return { r, g, b, hex };
		},

		drawZoomed(cr, img, srcX, srcY, dstX, dstY, dstSize, zoom) {
			const pb = unwrapImageHandle(img);
			if (!pb || !Gdk?.cairo_set_source_pixbuf) return false;
			const z = Math.max(1, zoom);
			cr.save?.();
			try {
				cr.rectangle(dstX, dstY, dstSize, dstSize);
				cr.clip();
				cr.translate(dstX + dstSize / 2, dstY + dstSize / 2);
				cr.scale(z, z);
				cr.translate(-Math.trunc(srcX) - 0.5, -Math.trunc(srcY) - 0.5);
				Gdk.cairo_set_source_pixbuf(cr, pb, 0, 0);
				cr.getSource?.()?.setFilter?.(3); // Cairo.Filter.NEAREST
				cr.paint();
				return true;
			} finally {
				cr.restore?.();
			}
		},

		releaseImage(img) {
			noteNativeRelease(handleToNative.get(img), false);
			handleToNative.delete(img);
		},

		releasePaintable(paintable) {
			const native = paintableToNative.get(paintable);
			paintableToNative.delete(paintable);
			noteNativeRelease(native, dmabufHandles.delete(paintable));
		}
	};
	return adapter;
}

function createNoopImageAdapter(): ImageAdapter {
	const unavail = () => {
		throw new Error('[#ui/image] No image adapter configured outside GJS');
	};
	return {
		loadImage: async () => unavail(),
		imageFromBytes: async () => unavail(),
		imageFromRgbaBytes: () => null,
		scaleImage: () => unavail(),
		cropImage: () => unavail(),
		getImageSize: () => ({ width: 0, height: 0 }),
		probeImageFileSize: async () => null,
		saveImagePng: async () => unavail(),
		compositeImageToPng: async () => unavail(),
		imageToPaintable: () => null,
		loadPaintable: async () => null,
		paintableFromRgbBytes: () => null,
		paintableFromRgbaBytes: () => null,
		supportsDmabufTexture: () => false,
		paintableFromDmabuf: () => null,
		drawToCairo: () => {},
		samplePixel: () => null,
		drawZoomed: () => false,
		releaseImage(img) {
			handleToNative.delete(img);
		},
		releasePaintable(paintable) {
			paintableToNative.delete(paintable);
		}
	};
}

let customAdapter: ImageAdapter | null = null;
let defaultAdapter: ImageAdapter | null = null;

function getAdapter(): ImageAdapter {
	if (customAdapter) return customAdapter;
	if (!defaultAdapter) {
		defaultAdapter = isGjsEnvironment() ? createGjsImageAdapter() : createNoopImageAdapter();
	}
	return defaultAdapter;
}

export function setImageAdapter(adapter: ImageAdapter): void {
	customAdapter = adapter;
}

export function resetImageAdapter(): void {
	customAdapter = null;
	defaultAdapter = null;
}

export const loadImage = (path: string, opts?: ImageLoadOptions) => getAdapter().loadImage(path, opts);
export const imageFromBytes = (bytes: Uint8Array, opts?: ImageLoadOptions) =>
	getAdapter().imageFromBytes(bytes, opts);
export const imageFromRgbaBytes = (
	rgba: Uint8Array,
	width: number,
	height: number,
	rowstride?: number
) => getAdapter().imageFromRgbaBytes?.(rgba, width, height, rowstride) ?? null;
export const scaleImage = (img: ImageHandle, width: number, height: number, opts?: ImageScaleOptions) =>
	getAdapter().scaleImage(img, width, height, opts);
export const cropImage = (img: ImageHandle, x: number, y: number, width: number, height: number) =>
	getAdapter().cropImage ? getAdapter().cropImage!(img, x, y, width, height) : img;
export const getImageSize = (img: ImageHandle) => getAdapter().getImageSize(img);
/** Async header-only dimension probe (pure JS over first 64 KiB; never decodes via glycin). */
export const probeImageFileSize = (path: string, signal?: AbortSignal): Promise<ImageSize | null> =>
	getAdapter().probeImageFileSize?.(path, signal) ?? Promise.resolve(null);
export const saveImagePng = (img: ImageHandle, path: string, opts?: ImageSaveOptions) =>
	getAdapter().saveImagePng(img, path, opts);
export const compositeImageToPng = (
	img: ImageHandle,
	destPath: string,
	drawOverlay: (cr: any, width: number, height: number) => void,
	opts?: ImageSaveOptions
) => {
	const adapter = getAdapter();
	if (adapter.compositeImageToPng) {
		return adapter.compositeImageToPng(img, destPath, drawOverlay, opts);
	}
	return Promise.reject(new Error('[#ui/image] compositeImageToPng unsupported by active image adapter'));
};
export const imageToPaintable = (img: ImageHandle): PaintableHandle | null =>
	getAdapter().imageToPaintable?.(img) ?? null;
export const loadPaintable = (path: string, signal?: AbortSignal): Promise<PaintableHandle | null> =>
	getAdapter().loadPaintable?.(path, signal) ?? Promise.resolve(null);
export const paintableFromRgbBytes = (
	rgb: Uint8Array,
	width: number,
	height: number,
	rowstride?: number
): PaintableHandle | null => getAdapter().paintableFromRgbBytes?.(rgb, width, height, rowstride) ?? null;
export const paintableFromRgbaBytes = (
	rgba: Uint8Array,
	width: number,
	height: number,
	rowstride?: number
): PaintableHandle | null => getAdapter().paintableFromRgbaBytes?.(rgba, width, height, rowstride) ?? null;
export const supportsDmabufTexture = (): boolean => getAdapter().supportsDmabufTexture?.() ?? false;
export const paintableFromDmabuf = (spec: DmabufTextureSpec): PaintableHandle | null =>
	getAdapter().paintableFromDmabuf?.(spec) ?? null;
export const drawImageToCairo = (
	cr: any,
	img: ImageHandle,
	x: number,
	y: number,
	w?: number,
	h?: number
) => getAdapter().drawToCairo(cr, img, x, y, w, h);
export const sampleImagePixel = (img: ImageHandle, x: number, y: number): SampledPixel | null =>
	getAdapter().samplePixel?.(img, x, y) ?? null;
export const drawImageZoomed = (
	cr: any,
	img: ImageHandle,
	srcX: number,
	srcY: number,
	dstX: number,
	dstY: number,
	dstSize: number,
	zoom: number
): boolean => getAdapter().drawZoomed?.(cr, img, srcX, srcY, dstX, dstY, dstSize, zoom) ?? false;
export const releaseImage = (img: ImageHandle) => getAdapter().releaseImage(img);
export const releasePaintable = (paintable: PaintableHandle) => {
	getAdapter().releasePaintable?.(paintable);
	paintableToNative.delete(paintable);
};

/**
 * Creates a backend cancellation token (`Gio.Cancellable`) for async image/thumbnail loads.
 */
export function createImageCancellable(): any {
	const Gio = getGI('Gio', '2.0');
	return Gio?.Cancellable ? new Gio.Cancellable() : null;
}

/**
 * Paints a decoded native pixbuf onto a Cairo context scaled to `destW × destH`.
 * Returns `true` if painted, or `false` if unavailable.
 */
export function paintPixbufToCairo(
	cr: any,
	pixbuf: any,
	destW: number,
	destH: number,
	filter: 'best' | 'bilinear' = 'best'
): boolean {
	if (!pixbuf) return false;
	const Gdk = getGI('Gdk', '4.0');
	if (typeof Gdk?.cairo_set_source_pixbuf !== 'function') return false;
	const pw = Math.max(1, Number(pixbuf.get_width?.() ?? destW));
	const ph = Math.max(1, Number(pixbuf.get_height?.() ?? destH));
	cr.save();
	cr.scale(destW / pw, destH / ph);
	Gdk.cairo_set_source_pixbuf(cr, pixbuf, 0, 0);
	const pat = cr.getSource?.();
	if (pat && typeof pat.setFilter === 'function') {
		try {
			pat.setFilter(filter === 'bilinear' ? 4 : 2);
		} catch {
			// ignore
		}
	}
	cr.paint();
	cr.restore();
	return true;
}
