/**
 * Shared LRU Async Gaussian-Blurred Backdrop Cache (`src/ui/lib/blurred-backdrop-cache.ts`).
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
import {
	computeCoverDecodeSize,
	createAsyncSemaphore,
	createLruCache,
	decodeImageFileAtScaleAsync,
	normalizeImageFilePath
} from './thumbnail-cache.ts';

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

const blurCache = createLruCache<CachedBlurEntry>({
	maxEntries: MAX_BLUR_CACHE_ENTRIES,
	onEvict: (entry) => releaseImage(entry.handle)
});
const textureCache = createLruCache<CachedBlurTextureEntry>({
	maxEntries: MAX_BLUR_CACHE_ENTRIES,
	onEvict: (entry) => releasePaintable(entry.handle)
});
const decodeSlot = createAsyncSemaphore(1);
const inFlightBlur = new Map<string, Promise<any | null>>();
const inFlightBlurTexture = new Map<string, Promise<any | null>>();

let cacheEpoch = 0;

function normalizeTargetDims(targetW: number, targetH: number, blurRadius: number): { w: number; h: number } {
	const rawW = Math.max(1, Math.round(targetW));
	const rawH = Math.max(1, Math.round(targetH));
	if (blurRadius > 0 && rawW > MAX_BLURRED_TARGET_WIDTH) {
		const scale = MAX_BLURRED_TARGET_WIDTH / rawW;
		return { w: MAX_BLURRED_TARGET_WIDTH, h: Math.max(1, Math.round(rawH * scale)) };
	}
	const longest = Math.max(rawW, rawH);
	if (blurRadius <= 0 && longest > MAX_UNBLURRED_TARGET_EDGE) {
		const scale = MAX_UNBLURRED_TARGET_EDGE / longest;
		return { w: Math.max(1, Math.round(rawW * scale)), h: Math.max(1, Math.round(rawH * scale)) };
	}
	return { w: rawW, h: rawH };
}

/** Evicts all cached blurred wallpaper backdrops & GPU textures (callable on memory pressure). */
export function evictBlurCache(): void {
	cacheEpoch += 1;
	blurCache.clear();
	textureCache.clear();
}

export function blurCacheKey(filePath: string, targetW: number, targetH: number, blurRadius: number): string {
	const normalized = normalizeImageFilePath(filePath);
	const { w, h } = normalizeTargetDims(targetW, targetH, blurRadius);
	return `${normalized}@${w}x${h}@r${blurRadius}`;
}

export function peekBlurCache(key: string): any | null {
	return blurCache.peek(key)?.pb ?? null;
}

/** Separable multi-pass box blur over an RGB/RGBA Uint8Array (Central Limit Theorem -> Gaussian). */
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
					const xL = x - r < 0 ? 0 : x - r;
					const xR = x + r + 1 >= w ? w - 1 : x + r + 1;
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
					const yT = y - r < 0 ? 0 : y - r;
					const yB = y + r + 1 >= h ? h - 1 : y + r + 1;
					sum += tmp[yB * rowstride + colOff + c] - tmp[yT * rowstride + colOff + c];
				}
			}
		}
	}

	return out;
}

export async function loadBlurredPixbufAsync(
	filePath: string,
	targetW: number,
	targetH: number,
	blurRadius: number
): Promise<any | null> {
	if (!filePath || targetW <= 0 || targetH <= 0) return null;
	const normalized = normalizeImageFilePath(filePath);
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
			const { decodeW, decodeH } = await computeCoverDecodeSize(
				GdkPixbuf,
				normalized,
				blurRadius <= 0 ? effW : workW,
				blurRadius <= 0 ? effH : workH,
				true
			);

			const src = await decodeSlot.run(() => decodeImageFileAtScaleAsync(normalized, decodeW, decodeH, true));
			if (!src) return null;
			const sw = Number(src.get_width?.() ?? 0);
			const sh = Number(src.get_height?.() ?? 0);
			if (sw <= 0 || sh <= 0) return null;

			const srcAspect = sw / sh;
			const cropW = srcAspect > targetAspect ? Math.round(sh * targetAspect) : sw;
			const cropH = srcAspect > targetAspect ? sh : Math.round(sw / targetAspect);
			const cropX = srcAspect > targetAspect ? Math.floor((sw - cropW) / 2) : 0;
			const cropY = srcAspect > targetAspect ? 0 : Math.floor((sh - cropH) / 2);
			const cropped = src.new_subpixbuf(cropX, cropY, Math.max(1, cropW), Math.max(1, cropH));
			const bilinear = GdkPixbuf.InterpType?.BILINEAR ?? 2;

			if (blurRadius <= 0) {
				const cw = Number(cropped?.get_width?.() ?? cropW);
				const ch = Number(cropped?.get_height?.() ?? cropH);
				const detached =
					cw > effW || ch > effH
						? (cropped.scale_simple?.(effW, effH, bilinear) ?? cropped.copy?.() ?? cropped)
						: (cropped.copy?.() ?? cropped);
				if (epoch === cacheEpoch) blurCache.set(key, { pb: detached, handle: wrapImageHandle(detached) });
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
					const blurredBytes = gaussianBoxBlur(pixels, workW, workH, channels, rowstride, blurRadius, isLightBlur ? 2 : 3);
					blurredSmall = GdkPixbuf.Pixbuf.new_from_bytes(
						GLib.Bytes.new(blurredBytes),
						GdkPixbuf.Colorspace.RGB,
						hasAlpha,
						8,
						workW,
						workH,
						rowstride
					);
				}
			} catch {
				const tinyW = isLightBlur ? 180 : 72;
				const tiny = cropped.scale_simple(tinyW, Math.max(40, Math.round(tinyW / targetAspect)), bilinear);
				blurredSmall = tiny?.scale_simple(workW, workH, bilinear) ?? small;
			}

			if (epoch === cacheEpoch) blurCache.set(key, { pb: blurredSmall, handle: wrapImageHandle(blurredSmall) });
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
export function preloadBlurredBackdrop(filePath: string, targetW: number, targetH: number, blurRadius = 2): void {
	if (!filePath || targetW <= 0 || targetH <= 0) return;
	void loadBlurredPixbufAsync(filePath, targetW, targetH, blurRadius);
}

export function peekBlurTextureCache(filePath: string, targetW: number, targetH: number, blurRadius = 14): any | null {
	if (!filePath || targetW <= 0 || targetH <= 0) return null;
	return textureCache.peek(blurCacheKey(filePath, targetW, targetH, blurRadius))?.tex ?? null;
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
				textureCache.set(key, { tex, handle: wrapPaintableHandle(tex) });
				// GPU texture now owns the pixels; free the redundant CPU pixbuf copy
				blurCache.delete(key);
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
