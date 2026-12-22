/**
 * Shared LRU Async Gaussian-Blurred Backdrop Cache (`src/ui/blurred-backdrop-cache.ts`).
 *
 * Used by `BlurredBackdrop.svelte` and pre-warmed by the Lockscreen controller so
 * lock entrance animations fade straight into the crisp blurred wallpaper with zero flash.
 */

import { getGI } from '#gtk';
import {
	releaseImage,
	releasePaintable,
	wrapImageHandle,
	wrapPaintableHandle,
	type ImageHandle,
	type PaintableHandle
} from './image.ts';
import { computeCoverDecodeSize } from './thumbnail-cache.ts';

const MAX_BLUR_CACHE_ENTRIES = 2;
const MAX_BLURRED_TARGET_WIDTH = 960;
const MAX_UNBLURRED_TARGET_EDGE = 2560;

interface CachedBlurEntry {
	pb: any;
	handle: ImageHandle;
}

interface CachedBlurTextureEntry {
	tex: any;
	handle: PaintableHandle;
}

const blurCache = new Map<string, CachedBlurEntry>();
const textureCache = new Map<string, CachedBlurTextureEntry>();
const inFlightBlur = new Map<string, Promise<any | null>>();
const inFlightBlurTexture = new Map<string, Promise<any | null>>();

let cacheEpoch = 0;
let decodeInFlight = false;
const decodeWaiters: Array<() => void> = [];

async function withBlurDecodeSlot<T>(task: () => Promise<T>): Promise<T> {
	if (decodeInFlight) {
		await new Promise<void>((resolve) => {
			decodeWaiters.push(resolve);
		});
	}
	decodeInFlight = true;
	try {
		return await task();
	} finally {
		decodeInFlight = false;
		const next = decodeWaiters.shift();
		if (next) next();
	}
}

function normalizeBackdropPath(filePath: string): string {
	const raw = String(filePath ?? '').trim();
	if (!raw) return '';
	if (raw.startsWith('file://')) {
		try {
			return decodeURIComponent(raw.slice(7));
		} catch {
			return raw.slice(7);
		}
	}
	return raw;
}

function normalizeTargetDims(
	targetW: number,
	targetH: number,
	blurRadius: number
): { w: number; h: number } {
	const rawW = Math.max(1, Math.round(targetW));
	const rawH = Math.max(1, Math.round(targetH));
	if (blurRadius > 0 && rawW > MAX_BLURRED_TARGET_WIDTH) {
		const scale = MAX_BLURRED_TARGET_WIDTH / rawW;
		return {
			w: MAX_BLURRED_TARGET_WIDTH,
			h: Math.max(1, Math.round(rawH * scale))
		};
	}
	// Unblurred backdrops keep full fidelity but never pin a >2560px CPU pixbuf (e.g. 5K/8K outputs)
	const longest = Math.max(rawW, rawH);
	if (blurRadius <= 0 && longest > MAX_UNBLURRED_TARGET_EDGE) {
		const scale = MAX_UNBLURRED_TARGET_EDGE / longest;
		return {
			w: Math.max(1, Math.round(rawW * scale)),
			h: Math.max(1, Math.round(rawH * scale))
		};
	}
	return { w: rawW, h: rawH };
}

/** Drops the CPU-side pixbuf for `key` once its GPU `Gdk.Texture` copy owns the pixels. */
function dropBlurCpuEntry(key: string): void {
	const entry = blurCache.get(key);
	if (!entry) return;
	blurCache.delete(key);
	releaseImage(entry.handle);
}

/** Evicts all cached blurred wallpaper backdrops & GPU textures (callable on memory pressure). */
export function evictBlurCache(): void {
	cacheEpoch += 1;
	for (const entry of blurCache.values()) {
		releaseImage(entry.handle);
	}
	blurCache.clear();
	for (const entry of textureCache.values()) {
		releasePaintable(entry.handle);
	}
	textureCache.clear();
}

export function blurCacheKey(
	filePath: string,
	targetW: number,
	targetH: number,
	blurRadius: number
): string {
	const normalized = normalizeBackdropPath(filePath);
	const { w, h } = normalizeTargetDims(targetW, targetH, blurRadius);
	return `${normalized}@${w}x${h}@r${blurRadius}`;
}

export function peekBlurCache(key: string): any | null {
	const entry = blurCache.get(key);
	if (!entry) return null;
	blurCache.delete(key);
	blurCache.set(key, entry);
	return entry.pb;
}

function putBlurCache(key: string, pb: any): void {
	const prev = blurCache.get(key);
	if (prev) {
		if (prev.pb !== pb) releaseImage(prev.handle);
		blurCache.delete(key);
	}
	while (blurCache.size >= MAX_BLUR_CACHE_ENTRIES) {
		const oldest = blurCache.entries().next().value as [string, CachedBlurEntry] | undefined;
		if (!oldest) break;
		blurCache.delete(oldest[0]);
		releaseImage(oldest[1].handle);
	}
	blurCache.set(key, { pb, handle: wrapImageHandle(pb) });
}

function putBlurTextureCache(key: string, tex: any): void {
	const prev = textureCache.get(key);
	if (prev) {
		if (prev.tex !== tex) releasePaintable(prev.handle);
		textureCache.delete(key);
	}
	while (textureCache.size >= MAX_BLUR_CACHE_ENTRIES) {
		const oldest = textureCache.entries().next().value as [string, CachedBlurTextureEntry] | undefined;
		if (!oldest) break;
		textureCache.delete(oldest[0]);
		releasePaintable(oldest[1].handle);
	}
	textureCache.set(key, { tex, handle: wrapPaintableHandle(tex) });
}

/**
 * Separable multi-pass box blur over an RGB/RGBA Uint8Array (Central Limit Theorem -> Gaussian).
 */
function gaussianBoxBlur(
	src: Uint8Array,
	w: number,
	h: number,
	channels: number,
	rowstride: number,
	radius: number,
	passes: number
): Uint8Array {
	const out = new Uint8Array(h * rowstride);
	out.set(src);
	const tmp = new Uint8Array(h * rowstride);
	const r = Math.max(1, Math.min(radius, 14));
	const div = 2 * r + 1;

	for (let pass = 0; pass < passes; pass++) {
		for (let y = 0; y < h; y++) {
			const rowOff = y * rowstride;
			for (let c = 0; c < channels; c++) {
				let sum = 0;
				for (let k = -r; k <= r; k++) {
					const x = k < 0 ? 0 : k >= w ? w - 1 : k;
					sum += out[rowOff + x * channels + c];
				}
				for (let x = 0; x < w; x++) {
					tmp[rowOff + x * channels + c] = Math.round(sum / div);
					const left = x - r;
					const right = x + r + 1;
					const xL = left < 0 ? 0 : left;
					const xR = right >= w ? w - 1 : right;
					sum += out[rowOff + xR * channels + c] - out[rowOff + xL * channels + c];
				}
			}
		}

		for (let x = 0; x < w; x++) {
			const colOff = x * channels;
			for (let c = 0; c < channels; c++) {
				let sum = 0;
				for (let k = -r; k <= r; k++) {
					const y = k < 0 ? 0 : k >= h ? h - 1 : k;
					sum += tmp[y * rowstride + colOff + c];
				}
				for (let y = 0; y < h; y++) {
					out[y * rowstride + colOff + c] = Math.round(sum / div);
					const top = y - r;
					const bot = y + r + 1;
					const yT = top < 0 ? 0 : top;
					const yB = bot >= h ? h - 1 : bot;
					sum += tmp[yB * rowstride + colOff + c] - tmp[yT * rowstride + colOff + c];
				}
			}
		}
	}

	return out;
}

function decodeWallpaperAsync(
	filePath: string,
	decodeW: number,
	decodeH: number
): Promise<any | null> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	if (!Gio?.File || !GdkPixbuf?.Pixbuf?.new_from_stream_at_scale_async) {
		return Promise.resolve(null);
	}

	const normalized = filePath.startsWith('file://')
		? decodeURIComponent(filePath.slice(7))
		: filePath;
	const file = Gio.File.new_for_path(normalized);
	const priority = GLib?.PRIORITY_DEFAULT_IDLE ?? 200;
	const targetDecodeW = Math.max(1, Math.round(decodeW));
	const targetDecodeH = Math.max(1, Math.round(decodeH));

	return new Promise<any | null>((resolve) => {
		try {
			file.read_async(priority, null, (srcFile: any, openRes: any) => {
				let stream: any = null;
				try {
					stream = srcFile.read_finish(openRes);
				} catch {
					resolve(null);
					return;
				}
				if (!stream) {
					resolve(null);
					return;
				}
				try {
					GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
						stream,
						targetDecodeW,
						targetDecodeH,
						true,
						null,
						(_pbSrc: any, decRes: any) => {
							try {
								resolve(GdkPixbuf.Pixbuf.new_from_stream_finish(decRes) ?? null);
							} catch {
								resolve(null);
							} finally {
								try {
									stream.close_async?.(priority, null, (s: any, cr: any) => {
										try {
											s.close_finish?.(cr);
										} catch {
											// ignore
										}
									});
								} catch {
									// ignore
								}
							}
						}
					);
				} catch {
					try {
						stream.close_async?.(priority, null, null);
					} catch {
						// ignore
					}
					resolve(null);
				}
			});
		} catch {
			resolve(null);
		}
	});
}

export async function loadBlurredPixbufAsync(
	filePath: string,
	targetW: number,
	targetH: number,
	blurRadius: number
): Promise<any | null> {
	if (!filePath || targetW <= 0 || targetH <= 0) return null;
	const normalized = normalizeBackdropPath(filePath);
	if (!normalized) return null;
	const { w: effW, h: effH } = normalizeTargetDims(targetW, targetH, blurRadius);
	const key = `${normalized}@${effW}x${effH}@r${blurRadius}`;
	const hit = peekBlurCache(key);
	if (hit) return hit;

	const pending = inFlightBlur.get(key);
	if (pending) return pending;

	const epoch = cacheEpoch;
	const task = (async (): Promise<any | null> => {
		try {
			const GdkPixbuf = getGI('GdkPixbuf', '2.0');
			const GLib = getGI('GLib', '2.0');
			if (!GdkPixbuf?.Pixbuf) return null;

			const targetAspect = effW / effH;
			const isLightBlur = blurRadius <= 4;
			const isHeavyFrost = blurRadius >= 12;
			const workW = isLightBlur
				? Math.min(960, Math.max(480, Math.round(effW * 0.75)))
				: isHeavyFrost
					? Math.min(360, Math.max(240, Math.round(effW * 0.25)))
					: Math.min(640, Math.max(360, Math.round(effW * 0.5)));
			const workH = Math.max(120, Math.round(workW / targetAspect));
			const reqW = blurRadius <= 0 ? effW : workW;
			const reqH = blurRadius <= 0 ? effH : workH;
			// `computeCoverDecodeSize` may be sync or async (header probing); `await` handles both.
			const { decodeW, decodeH } = await computeCoverDecodeSize(
				GdkPixbuf,
				normalized,
				reqW,
				reqH,
				true
			);

			const src = await withBlurDecodeSlot(() => decodeWallpaperAsync(normalized, decodeW, decodeH));
			if (!src) return null;
			const sw = Number(src.get_width?.() ?? 0);
			const sh = Number(src.get_height?.() ?? 0);
			if (sw <= 0 || sh <= 0) return null;

			const srcAspect = sw / sh;
			let cropW = sw;
			let cropH = sh;
			let cropX = 0;
			let cropY = 0;
			if (srcAspect > targetAspect) {
				cropW = Math.round(sh * targetAspect);
				cropX = Math.floor((sw - cropW) / 2);
			} else {
				cropH = Math.round(sw / targetAspect);
				cropY = Math.floor((sh - cropH) / 2);
			}
			const cropped = src.new_subpixbuf(cropX, cropY, Math.max(1, cropW), Math.max(1, cropH));
			const bilinear = GdkPixbuf.InterpType?.BILINEAR ?? 2;

			if (blurRadius <= 0) {
				const cw = Number(cropped?.get_width?.() ?? cropW);
				const ch = Number(cropped?.get_height?.() ?? cropH);
				const detached =
					cw > effW || ch > effH
						? (cropped.scale_simple?.(effW, effH, bilinear) ?? cropped.copy?.() ?? cropped)
						: (cropped.copy?.() ?? cropped);
				if (epoch === cacheEpoch) putBlurCache(key, detached);
				return detached;
			}

			const small = cropped.scale_simple(workW, workH, bilinear);
			if (!small) return null;

			let blurredSmall = small;
			try {
				const pixels = small.get_pixels?.();
				const channels = small.get_n_channels?.() ?? 3;
				const rowstride = small.get_rowstride?.() ?? workW * channels;
				const hasAlpha = Boolean(small.get_has_alpha?.());
				if (pixels && pixels.length >= workH * rowstride && GLib?.Bytes?.new) {
					const passes = isLightBlur ? 2 : 3;
					const blurredBytes = gaussianBoxBlur(
						pixels,
						workW,
						workH,
						channels,
						rowstride,
						blurRadius,
						passes
					);
					const gbytes = GLib.Bytes.new(blurredBytes);
					blurredSmall = GdkPixbuf.Pixbuf.new_from_bytes(
						gbytes,
						GdkPixbuf.Colorspace.RGB,
						hasAlpha,
						8,
						workW,
						workH,
						rowstride
					);
				}
			} catch {
				const tiny = cropped.scale_simple(
					isLightBlur ? 180 : 72,
					Math.max(40, Math.round((isLightBlur ? 180 : 72) / targetAspect)),
					bilinear
				);
				blurredSmall = tiny?.scale_simple(workW, workH, bilinear) ?? small;
			}

			if (epoch === cacheEpoch) putBlurCache(key, blurredSmall);
			return blurredSmall;
		} catch {
			return null;
		}
	})().finally(() => {
		inFlightBlur.delete(key);
	});

	inFlightBlur.set(key, task);
	return task;
}

/** Pre-warms the blurred backdrop cache asynchronously so lockscreen fades in with zero flash. */
export function preloadBlurredBackdrop(
	filePath: string,
	targetW: number,
	targetH: number,
	blurRadius = 2
): void {
	if (!filePath || targetW <= 0 || targetH <= 0) return;
	void loadBlurredPixbufAsync(filePath, targetW, targetH, blurRadius);
}

export function peekBlurTextureCache(
	filePath: string,
	targetW: number,
	targetH: number,
	blurRadius = 14
): any | null {
	if (!filePath || targetW <= 0 || targetH <= 0) return null;
	const key = blurCacheKey(filePath, targetW, targetH, blurRadius);
	const entry = textureCache.get(key);
	if (!entry) return null;
	textureCache.delete(key);
	textureCache.set(key, entry);
	return entry.tex;
}

/**
 * Loads (or returns cached) a pre-blurred GPU `Gdk.Texture` for real-time screen-aligned
 * Liquid Glass refraction cards on fullscreen lockscreen / greeter surfaces.
 */
export async function loadBlurredTextureAsync(
	filePath: string,
	targetW: number,
	targetH: number,
	blurRadius = 14
): Promise<any | null> {
	if (!filePath || targetW <= 0 || targetH <= 0) return null;
	const key = blurCacheKey(filePath, targetW, targetH, blurRadius);
	const cached = peekBlurTextureCache(filePath, targetW, targetH, blurRadius);
	if (cached) return cached;

	const pending = inFlightBlurTexture.get(key);
	if (pending) return pending;

	const epoch = cacheEpoch;
	const task = (async (): Promise<any | null> => {
		try {
			const pb = await loadBlurredPixbufAsync(filePath, targetW, targetH, blurRadius);
			if (!pb) return null;
			const Gdk = getGI('Gdk', '4.0');
			if (!Gdk?.Texture?.new_for_pixbuf) return null;
			const tex = Gdk.Texture.new_for_pixbuf(pb);
			if (!tex) return null;
			if (epoch === cacheEpoch) {
				putBlurTextureCache(key, tex);
				// GPU texture now owns the pixels; free the redundant CPU pixbuf copy
				dropBlurCpuEntry(key);
			}
			return tex;
		} catch {
			return null;
		}
	})().finally(() => {
		inFlightBlurTexture.delete(key);
	});

	inFlightBlurTexture.set(key, task);
	return task;
}
