/**
 * Shared Async Disk + In-Memory LRU Thumbnail Cache (`src/ui/lib/thumbnail-cache.ts`).
 *
 * Also exports reusable bounded-LRU, concurrency semaphore, and async Gio stream image-decode
 * helpers shared with `blurred-backdrop-cache.ts`.
 */

import { getCacheDir, getGI } from '#gtk';
import { probeImageFileSize, releaseImage, wrapImageHandle, type ImageHandle } from './image.ts';

export interface ThumbnailRequestOptions {
	/** Aspect-fill center crop to exact `(width, height)` dimensions (default `false` = aspect-fit). */
	crop?: boolean;
	/** Optional lightweight bilinear pyramid blur strength (`0` = none). */
	blur?: number;
	/** Optional `Gio.Cancellable` to abort an in-flight decode. */
	cancellable?: any;
	/** Optional standard `AbortSignal` to abort an in-flight decode. */
	signal?: AbortSignal;
}

export interface ThumbnailCacheStats {
	memoryEntries: number;
	maxMemoryEntries: number;
	inFlight: number;
	activeWorkers: number;
	queuedWorkers: number;
	cacheDir: string;
}

export interface AsyncSemaphore {
	run<T>(task: () => Promise<T>): Promise<T>;
	readonly active: number;
	readonly queued: number;
}

/** Creates a FIFO async concurrency semaphore limiting simultaneous work to `maxConcurrent`. */
export function createAsyncSemaphore(maxConcurrent: number): AsyncSemaphore {
	let active = 0;
	const queue: Array<() => void> = [];
	const limit = Math.max(1, Math.round(maxConcurrent));
	return {
		get active() { return active; },
		get queued() { return queue.length; },
		async run<T>(task: () => Promise<T>): Promise<T> {
			if (active >= limit) {
				await new Promise<void>((resolve) => { queue.push(resolve); });
			}
			active++;
			try {
				return await task();
			} finally {
				active = Math.max(0, active - 1);
				const next = queue.shift();
				if (next) next();
			}
		}
	};
}

export interface BoundedLruCache<V> {
	readonly size: number;
	peek(key: string): V | null;
	set(key: string, value: V, bytes?: number): void;
	delete(key: string): boolean;
	clear(): void;
}

/** Creates a Map-backed LRU cache with entry-count and optional byte-budget eviction + dispose hook. */
export function createLruCache<V>(opts: {
	maxEntries: number;
	maxBytes?: number;
	onEvict?: (value: V, key: string) => void;
}): BoundedLruCache<V> {
	const map = new Map<string, { value: V; bytes: number }>();
	let totalBytes = 0;

	return {
		get size() { return map.size; },
		peek(key: string): V | null {
			const entry = map.get(key);
			if (!entry) return null;
			map.delete(key);
			map.set(key, entry);
			return entry.value;
		},
		set(key: string, value: V, bytes = 0): void {
			const prev = map.get(key);
			if (prev) {
				totalBytes = Math.max(0, totalBytes - prev.bytes);
				map.delete(key);
				if (prev.value !== value) opts.onEvict?.(prev.value, key);
			}
			while (
				map.size >= opts.maxEntries ||
				(opts.maxBytes !== undefined && totalBytes + bytes > opts.maxBytes)
			) {
				const oldest = map.entries().next().value as [string, { value: V; bytes: number }] | undefined;
				if (!oldest) break;
				totalBytes = Math.max(0, totalBytes - oldest[1].bytes);
				map.delete(oldest[0]);
				opts.onEvict?.(oldest[1].value, oldest[0]);
			}
			map.set(key, { value, bytes });
			totalBytes += bytes;
		},
		delete(key: string): boolean {
			const entry = map.get(key);
			if (!entry) return false;
			totalBytes = Math.max(0, totalBytes - entry.bytes);
			map.delete(key);
			opts.onEvict?.(entry.value, key);
			return true;
		},
		clear(): void {
			if (opts.onEvict) {
				for (const [k, entry] of map.entries()) opts.onEvict(entry.value, k);
			}
			map.clear();
			totalBytes = 0;
		}
	};
}

/** Normalizes `file://` URIs and trims whitespace into a plain filesystem path. */
export function normalizeImageFilePath(raw: string): string {
	const trimmed = String(raw ?? '').trim();
	if (!trimmed) return '';
	if (trimmed.startsWith('file://')) {
		try {
			return decodeURIComponent(trimmed.slice(7));
		} catch {
			return trimmed.slice(7);
		}
	}
	return trimmed;
}

const MAX_LRU_ENTRIES = 64;
const MAX_LRU_BYTES = 12 * 1024 * 1024; // 12 MiB uncompressed pixbuf RAM cap
const MAX_CACHEABLE_PIXELS = 1_500_000; // Never pin full-res wallpapers in C heap LRU
const MAX_CONCURRENT_DECODES = 3;
const MAX_DISK_CACHE_FILES = 150;
const MAX_DISK_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB on-disk thumbnail cache cap
const DISK_EVICT_MIN_INTERVAL_MS = 30_000;

interface InFlightJob {
	promise: Promise<any | null>;
	internalCancellable: any;
	waiters: Set<symbol>;
}

const memoryLru = createLruCache<{ pb: any; handle: ImageHandle }>({
	maxEntries: MAX_LRU_ENTRIES,
	maxBytes: MAX_LRU_BYTES,
	onEvict: (entry) => releaseImage(entry.handle)
});
const workerPool = createAsyncSemaphore(MAX_CONCURRENT_DECODES);
const inFlight = new Map<string, InFlightJob>();

let cacheDirEnsured = false;
let diskEvictInFlight = false;
let lastDiskEvictMs = 0;

/** Returns the thumbnail disk cache directory path (`${getCacheDir('shell')}/thumbnails`). */
export function getThumbnailCacheDir(): string {
	return `${getCacheDir('shell')}/thumbnails`;
}

function ensureCacheDir(): string {
	const dir = getThumbnailCacheDir();
	if (cacheDirEnsured) return dir;
	const GLib = getGI('GLib', '2.0');
	try {
		GLib?.mkdir_with_parents?.(dir, 0o700);
		GLib?.chmod?.(dir, 0o700);
		cacheDirEnsured = true;
	} catch {
		// ignore in headless/read-only environments
	}
	return dir;
}

function hashCacheKey(input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < input.length; i++) {
		const ch = input.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 0x01000193);
		h2 = Math.imul(h2 ^ ch ^ (i & 0xff), 0x85ebca6b);
	}
	return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function estimatePixbufBytes(pixbuf: any): { pixels: number; bytes: number } {
	const w = Number(pixbuf?.get_width?.() ?? 0);
	const h = Number(pixbuf?.get_height?.() ?? 0);
	const rowstride = Number(pixbuf?.get_rowstride?.() ?? 0);
	const pixels = w > 0 && h > 0 ? w * h : 0;
	return { pixels, bytes: rowstride > 0 && h > 0 ? rowstride * h : pixels * 4 };
}

function touchLru(key: string, pixbuf: any): void {
	const { pixels, bytes } = estimatePixbufBytes(pixbuf);
	if (pixels > MAX_CACHEABLE_PIXELS || bytes > MAX_LRU_BYTES / 2) return;
	memoryLru.set(key, { pb: pixbuf, handle: wrapImageHandle(pixbuf) }, bytes);
}

function queryMtimeAsync(Gio: any, GLib: any, file: any, cancellable: any): Promise<number> {
	return new Promise<number>((resolve) => {
		if (typeof file?.query_info_async !== 'function') { resolve(0); return; }
		try {
			file.query_info_async(
				'time::modified',
				Gio?.FileQueryInfoFlags?.NONE ?? 0,
				GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
				cancellable ?? null,
				(src: any, res: any) => {
					try {
						const info = src.query_info_finish(res);
						const dt = info?.get_modification_date_time?.();
						if (dt && typeof dt.to_unix === 'function') { resolve(Number(dt.to_unix()) || 0); return; }
						resolve(Number(info?.get_attribute_uint64?.('time::modified')) || 0);
					} catch { resolve(0); }
				}
			);
		} catch { resolve(0); }
	});
}

function openFileStreamAsync(GLib: any, file: any, cancellable: any): Promise<any | null> {
	return new Promise<any | null>((resolve) => {
		if (typeof file?.read_async !== 'function') { resolve(null); return; }
		try {
			file.read_async(GLib?.PRIORITY_DEFAULT_IDLE ?? 200, cancellable ?? null, (src: any, res: any) => {
				try { resolve(src.read_finish(res) ?? null); } catch { resolve(null); }
			});
		} catch { resolve(null); }
	});
}

function closeStreamAsync(GLib: any, stream: any): void {
	if (!stream) return;
	try {
		if (typeof stream.close_async === 'function') {
			stream.close_async(GLib?.PRIORITY_DEFAULT_IDLE ?? 200, null, (s: any, res: any) => {
				try { s.close_finish?.(res); } catch { /* ignore */ }
			});
		} else {
			stream.close?.(null);
		}
	} catch { /* ignore */ }
}

/**
 * Computes aspect-fill cover decode dimensions bounded safely by source resolution and memory limits.
 */
export async function computeCoverDecodeSize(
	_GdkPixbuf: any,
	filePath: string,
	targetW: number,
	targetH: number,
	crop: boolean,
	signal?: AbortSignal
): Promise<{ decodeW: number; decodeH: number }> {
	if (!crop) return { decodeW: targetW, decodeH: targetH };
	try {
		const info = await probeImageFileSize(filePath, signal);
		const srcW = Number(info?.width ?? 0);
		const srcH = Number(info?.height ?? 0);
		if (srcW > 0 && srcH > 0) {
			const effScale = Math.min(1, Math.max(targetW / srcW, targetH / srcH));
			return {
				decodeW: Math.max(1, Math.min(7680, Math.ceil(srcW * effScale))),
				decodeH: Math.max(1, Math.min(7680, Math.ceil(srcH * effScale)))
			};
		}
	} catch {
		// Fall back to bounded target estimate when header probing is unavailable
	}
	const cap = Math.max(targetW, targetH) <= 512 ? 1280 : 4096;
	const side = Math.min(cap, Math.max(targetW, targetH) * 2);
	return { decodeW: side, decodeH: side };
}

function decodeStreamAtScaleAsync(
	GdkPixbuf: any,
	stream: any,
	width: number,
	height: number,
	preserveAspectRatio: boolean,
	cancellable: any
): Promise<any | null> {
	return new Promise<any | null>((resolve) => {
		if (typeof GdkPixbuf?.Pixbuf?.new_from_stream_at_scale_async !== 'function') { resolve(null); return; }
		try {
			GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
				stream, width, height, preserveAspectRatio, cancellable ?? null,
				(_src: any, res: any) => {
					try { resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res) ?? null); } catch { resolve(null); }
				}
			);
		} catch { resolve(null); }
	});
}

function decodeStreamExactAsync(GdkPixbuf: any, stream: any, cancellable: any): Promise<any | null> {
	return new Promise<any | null>((resolve) => {
		if (typeof GdkPixbuf?.Pixbuf?.new_from_stream_async !== 'function') { resolve(null); return; }
		try {
			GdkPixbuf.Pixbuf.new_from_stream_async(stream, cancellable ?? null, (_src: any, res: any) => {
				try { resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(res) ?? null); } catch { resolve(null); }
			});
		} catch { resolve(null); }
	});
}

/** Opens `filePath` asynchronously over `Gio` and decodes a scaled `GdkPixbuf.Pixbuf` off the main thread. */
export async function decodeImageFileAtScaleAsync(
	filePath: string,
	decodeW: number,
	decodeH: number,
	preserveAspectRatio = true,
	cancellable: any = null
): Promise<any | null> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	if (!Gio?.File || !GdkPixbuf?.Pixbuf?.new_from_stream_at_scale_async) return null;
	const normalized = normalizeImageFilePath(filePath);
	if (!normalized) return null;
	const stream = await openFileStreamAsync(GLib, Gio.File.new_for_path(normalized), cancellable);
	if (!stream) return null;
	try {
		return await decodeStreamAtScaleAsync(
			GdkPixbuf,
			stream,
			Math.max(1, Math.round(decodeW)),
			Math.max(1, Math.round(decodeH)),
			preserveAspectRatio,
			cancellable
		);
	} finally {
		closeStreamAsync(GLib, stream);
	}
}

function postProcessPixbuf(
	GdkPixbuf: any,
	src: any,
	targetW: number,
	targetH: number,
	crop: boolean,
	blur: number
): any {
	if (!src) return null;
	const sw = Number(src.get_width?.() ?? 0);
	const sh = Number(src.get_height?.() ?? 0);
	if (sw <= 0 || sh <= 0) return null;

	const bilinear = GdkPixbuf.InterpType?.BILINEAR ?? 2;
	let out = src;

	if (crop) {
		const scale = Math.max(targetW / sw, targetH / sh);
		const scaledW = Math.max(targetW, Math.round(sw * scale));
		const scaledH = Math.max(targetH, Math.round(sh * scale));
		const scaled = scaledW === sw && scaledH === sh ? src : src.scale_simple?.(scaledW, scaledH, bilinear);
		if (!scaled) return null;
		const offX = Math.max(0, Math.floor((scaledW - targetW) / 2));
		const offY = Math.max(0, Math.floor((scaledH - targetH) / 2));
		const sub = scaled.new_subpixbuf?.(offX, offY, Math.max(1, Math.min(targetW, scaledW - offX)), Math.max(1, Math.min(targetH, scaledH - offY)));
		out = sub?.copy?.() ?? sub ?? scaled;
	}

	if (blur > 0 && out) {
		const pw = Number(out.get_width?.() ?? targetW);
		const ph = Number(out.get_height?.() ?? targetH);
		const div = Math.max(4, Math.min(28, blur));
		const midW = Math.max(16, Math.round(pw / Math.max(2, div * 0.45)));
		const midH = Math.max(12, Math.round(ph / Math.max(2, div * 0.45)));
		const p1 = out.scale_simple?.(midW, midH, bilinear);
		const p2 = p1?.scale_simple?.(Math.max(8, Math.round(pw / div)), Math.max(6, Math.round(ph / div)), bilinear);
		const p3 = p2?.scale_simple?.(midW, midH, bilinear);
		out = p3?.scale_simple?.(pw, ph, bilinear) ?? out;
	}
	return out;
}

function scheduleDiskCacheEviction(Gio: any, GLib: any, dirPath: string): void {
	if (diskEvictInFlight) return;
	const now = Date.now();
	if (now - lastDiskEvictMs < DISK_EVICT_MIN_INTERVAL_MS || !Gio?.File) return;
	const dir = Gio.File.new_for_path(dirPath);
	if (typeof dir.enumerate_children_async !== 'function') return;

	diskEvictInFlight = true;
	lastDiskEvictMs = now;
	const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;
	const finish = () => { diskEvictInFlight = false; };

	try {
		dir.enumerate_children_async(
			'standard::name,standard::type,standard::size,time::modified',
			Gio.FileQueryInfoFlags?.NONE ?? 0,
			priority,
			null,
			(src: any, res: any) => {
				let enumerator: any = null;
				try { enumerator = src.enumerate_children_finish(res); } catch { finish(); return; }
				if (!enumerator) { finish(); return; }

				const entries: Array<{ name: string; size: number; mtime: number }> = [];
				let totalBytes = 0;

				const nextBatch = () => {
					try {
						enumerator.next_files_async(64, priority, null, (e: any, batchRes: any) => {
							try {
								const list = e.next_files_finish(batchRes);
								if (!Array.isArray(list) || list.length === 0) {
									closeStreamAsync(GLib, enumerator);
									if (entries.length <= MAX_DISK_CACHE_FILES && totalBytes <= MAX_DISK_CACHE_BYTES) {
										finish();
										return;
									}
									entries.sort((a, b) => a.mtime - b.mtime);
									const toDelete: string[] = [];
									let remFiles = entries.length;
									let remBytes = totalBytes;
									for (const item of entries) {
										if (remFiles <= MAX_DISK_CACHE_FILES && remBytes <= MAX_DISK_CACHE_BYTES) break;
										toDelete.push(item.name);
										remFiles--;
										remBytes = Math.max(0, remBytes - item.size);
									}
									if (toDelete.length === 0) { finish(); return; }
									let pending = toDelete.length;
									const stepDone = () => { if (--pending <= 0) finish(); };
									for (const name of toDelete) {
										try {
											const f = Gio.File.new_for_path(`${dirPath}/${name}`);
											if (typeof f.delete_async === 'function') {
												f.delete_async(priority, null, (df: any, delRes: any) => {
													try { df.delete_finish?.(delRes); } catch { /* ignore */ }
													stepDone();
												});
											} else {
												f.delete?.(null);
												stepDone();
											}
										} catch { stepDone(); }
									}
									return;
								}
								for (const info of list) {
									if (info?.get_file_type?.() !== Gio.FileType.REGULAR) continue;
									const name = String(info.get_name?.() ?? '');
									if (!name) continue;
									const size = Math.max(0, Number(info.get_size?.() ?? 0));
									entries.push({ name, size, mtime: Number(info.get_attribute_uint64?.('time::modified') ?? 0) });
									totalBytes += size;
								}
								nextBatch();
							} catch {
								closeStreamAsync(GLib, enumerator);
								finish();
							}
						});
					} catch {
						closeStreamAsync(GLib, enumerator);
						finish();
					}
				};
				nextBatch();
			}
		);
	} catch { finish(); }
}

function writeDiskThumbnailAsync(Gio: any, GLib: any, GdkPixbuf: any, diskPath: string, pixbuf: any): void {
	if (!Gio?.File || !pixbuf) return;
	try {
		const cacheDir = ensureCacheDir();
		const outFile = Gio.File.new_for_path(diskPath);
		const flags = (Gio.FileCreateFlags?.PRIVATE ?? 1) | (Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2);
		const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;
		if (typeof outFile.replace_async !== 'function' || typeof pixbuf.save_to_streamv_async !== 'function') return;
		outFile.replace_async(null, false, flags, priority, null, (f: any, openRes: any) => {
			let stream: any = null;
			try { stream = f.replace_finish(openRes); } catch { return; }
			if (!stream) return;
			try {
				pixbuf.save_to_streamv_async(stream, 'png', [], [], null, (_pb: any, saveRes: any) => {
					try {
						GdkPixbuf?.Pixbuf?.save_to_stream_finish?.(saveRes);
						scheduleDiskCacheEviction(Gio, GLib, cacheDir);
					} catch { /* best-effort */ } finally {
						closeStreamAsync(GLib, stream);
					}
				});
			} catch {
				closeStreamAsync(GLib, stream);
			}
		});
	} catch { /* ignore */ }
}

function awaitInFlightJob(job: InFlightJob, callerCancellable: any, signal?: AbortSignal): Promise<any | null> {
	if (signal?.aborted || callerCancellable?.is_cancelled?.()) return Promise.resolve(null);
	const token = Symbol('thumb-waiter');
	job.waiters.add(token);

	const hasCancellable = Boolean(callerCancellable && typeof callerCancellable.connect === 'function');
	const hasSignal = Boolean(signal);
	if (!hasCancellable && !hasSignal) {
		return job.promise.finally(() => { job.waiters.delete(token); });
	}

	return new Promise<any | null>((resolve) => {
		let settled = false;
		let sigId: number | null = null;

		const cleanup = (fromCancellable = false) => {
			job.waiters.delete(token);
			if (hasSignal) signal?.removeEventListener('abort', onSignalAbort);
			if (sigId !== null) {
				const id = sigId;
				sigId = null;
				const disconnect = () => { try { callerCancellable.disconnect?.(id); } catch { /* ignore */ } };
				// Avoid GLib recursive cancellable_mutex deadlock when called inside 'cancelled'
				if (fromCancellable) {
					// sauce-lint-allow core/no-raw-js-timers: one-shot defer to next mainloop turn to avoid GLib cancellable_mutex deadlock
					setTimeout(disconnect, 0);
				} else {
					disconnect();
				}
			}
		};

		const onCancel = (fromCancellable = false) => {
			if (settled) return;
			settled = true;
			cleanup(fromCancellable);
			if (job.waiters.size === 0) {
				try { job.internalCancellable?.cancel?.(); } catch { /* ignore */ }
			}
			resolve(null);
		};
		const onSignalAbort = () => onCancel(false);

		if (hasSignal) signal!.addEventListener('abort', onSignalAbort, { once: true });
		if (hasCancellable) {
			try { sigId = callerCancellable.connect(() => onCancel(true)); } catch { sigId = null; }
		}
		if (signal?.aborted || callerCancellable?.is_cancelled?.()) { onCancel(false); return; }

		job.promise.then(
			(pb) => { if (!settled) { settled = true; cleanup(); resolve(pb); } },
			() => { if (!settled) { settled = true; cleanup(); resolve(null); } }
		);
	});
}

/**
 * Asynchronously loads and caches a scaled `GdkPixbuf.Pixbuf` thumbnail for `filePath`.
 */
export async function requestThumbnail(
	filePath: string,
	width: number,
	height: number,
	options: ThumbnailRequestOptions = {}
): Promise<any | null> {
	const callerCancellable = options.cancellable ?? null;
	if (options.signal?.aborted || callerCancellable?.is_cancelled?.()) return null;

	const normalized = normalizeImageFilePath(filePath);
	const targetW = Math.max(1, Math.round(width));
	const targetH = Math.max(1, Math.round(height));
	const crop = Boolean(options.crop);
	const blur = Math.max(0, Math.round(options.blur ?? 0));
	if (!normalized || targetW <= 0 || targetH <= 0) return null;

	const baseKey = `${normalized}@${targetW}x${targetH}:${crop ? 'c' : 'f'}:b${blur}`;
	const memHit = memoryLru.peek(baseKey)?.pb ?? null;
	if (memHit) return memHit;

	const existing = inFlight.get(baseKey);
	if (existing) return awaitInFlightJob(existing, callerCancellable, options.signal);

	const Gio = getGI('Gio', '2.0');
	const internalCancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

	const promise = workerPool.run(async (): Promise<any | null> => {
		if (internalCancellable?.is_cancelled?.()) return null;
		const GioLocal = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const GdkPixbuf = getGI('GdkPixbuf', '2.0');
		if (!GioLocal?.File || !GdkPixbuf?.Pixbuf) return null;

		const srcFile = GioLocal.File.new_for_path(normalized);
		const mtime = await queryMtimeAsync(GioLocal, GLib, srcFile, internalCancellable);
		if (internalCancellable?.is_cancelled?.()) return null;

		const diskHash = hashCacheKey(`${normalized}|${mtime}|${targetW}x${targetH}|${crop ? 'c' : 'f'}|b${blur}|v2`);
		const diskPath = `${ensureCacheDir()}/${diskHash}.png`;

		const diskStream = await openFileStreamAsync(GLib, GioLocal.File.new_for_path(diskPath), internalCancellable);
		if (diskStream) {
			try {
				const cachedPb = await decodeStreamExactAsync(GdkPixbuf, diskStream, internalCancellable);
				if (cachedPb) {
					touchLru(baseKey, cachedPb);
					return cachedPb;
				}
			} finally {
				closeStreamAsync(GLib, diskStream);
			}
		}
		if (internalCancellable?.is_cancelled?.()) return null;

		const srcStream = await openFileStreamAsync(GLib, srcFile, internalCancellable);
		if (!srcStream) return null;

		let decoded: any;
		try {
			const { decodeW, decodeH } = await computeCoverDecodeSize(GdkPixbuf, normalized, targetW, targetH, crop, options.signal);
			decoded = await decodeStreamAtScaleAsync(GdkPixbuf, srcStream, decodeW, decodeH, true, internalCancellable);
		} finally {
			closeStreamAsync(GLib, srcStream);
		}
		if (!decoded || internalCancellable?.is_cancelled?.()) return null;

		const finalPb = postProcessPixbuf(GdkPixbuf, decoded, targetW, targetH, crop, blur);
		if (!finalPb) return null;

		touchLru(baseKey, finalPb);
		writeDiskThumbnailAsync(GioLocal, GLib, GdkPixbuf, diskPath, finalPb);
		return finalPb;
	}).finally(() => {
		inFlight.delete(baseKey);
	});

	const job: InFlightJob = { promise, internalCancellable, waiters: new Set() };
	inFlight.set(baseKey, job);
	return awaitInFlightJob(job, callerCancellable, options.signal);
}

/** Typed `#ui/image` wrapper around `requestThumbnail` returning an opaque `ImageHandle`. */
export async function requestThumbnailImage(
	filePath: string,
	width: number,
	height: number,
	options: ThumbnailRequestOptions = {}
): Promise<ImageHandle | null> {
	const pb = await requestThumbnail(filePath, width, height, options);
	return pb ? wrapImageHandle(pb) : null;
}

/** Evicts all in-memory cached thumbnail pixbufs immediately. */
export function evictThumbnailCache(): void {
	memoryLru.clear();
}

/** Returns diagnostic counters for the shared thumbnail cache. */
export function getThumbnailCacheStats(): ThumbnailCacheStats {
	return {
		memoryEntries: memoryLru.size,
		maxMemoryEntries: MAX_LRU_ENTRIES,
		inFlight: inFlight.size,
		activeWorkers: workerPool.active,
		queuedWorkers: workerPool.queued,
		cacheDir: getThumbnailCacheDir()
	};
}
