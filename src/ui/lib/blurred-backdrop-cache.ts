/**
 * Shared LRU Async Gaussian-Blurred Backdrop Cache (`src/ui/blurred-backdrop-cache.ts`).
 *
 * Used by `BlurredBackdrop.svelte` and pre-warmed by the Lockscreen controller so
 * lock entrance animations fade straight into the crisp blurred wallpaper with zero flash.
 */

import { getGI } from '#gtk';

const MAX_BLUR_CACHE_ENTRIES = 8;
const blurCache = new Map<string, any>();
const textureCache = new Map<string, any>();
const inFlightBlur = new Map<string, Promise<any | null>>();

/** Evicts all cached blurred wallpaper backdrops & GPU textures (callable on memory pressure). */
export function evictBlurCache(): void {
	blurCache.clear();
	textureCache.clear();
}

export function blurCacheKey(
	filePath: string,
	targetW: number,
	targetH: number,
	blurRadius: number
): string {
	return `${filePath}@${Math.round(targetW / 2)}x${Math.round(targetH / 2)}@r${blurRadius}`;
}

export function peekBlurCache(key: string): any | null {
	if (!blurCache.has(key)) return null;
	const pb = blurCache.get(key);
	blurCache.delete(key);
	blurCache.set(key, pb);
	return pb;
}

function putBlurCache(key: string, pb: any): void {
	if (blurCache.has(key)) blurCache.delete(key);
	while (blurCache.size >= MAX_BLUR_CACHE_ENTRIES) {
		const oldest = blurCache.keys().next().value;
		if (oldest === undefined) break;
		blurCache.delete(oldest);
	}
	blurCache.set(key, pb);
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

function decodeWallpaperAsync(filePath: string, preDim: number): Promise<any | null> {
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
						preDim,
						preDim,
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
	const key = blurCacheKey(filePath, targetW, targetH, blurRadius);
	const hit = peekBlurCache(key);
	if (hit) return hit;

	const pending = inFlightBlur.get(key);
	if (pending) return pending;

	const task = (async (): Promise<any | null> => {
		try {
			const GdkPixbuf = getGI('GdkPixbuf', '2.0');
			const GLib = getGI('GLib', '2.0');
			if (!GdkPixbuf?.Pixbuf) return null;

			const isLightBlur = blurRadius <= 4;
			const preDim =
				blurRadius <= 0
					? Math.min(2560, Math.max(targetW, targetH))
					: isLightBlur
						? Math.min(1280, Math.max(840, Math.round(Math.max(targetW, targetH) * 0.72)))
						: 640;
			const src = await decodeWallpaperAsync(filePath, preDim);
			if (!src) return null;
			const sw = Number(src.get_width?.() ?? 0);
			const sh = Number(src.get_height?.() ?? 0);
			if (sw <= 0 || sh <= 0) return null;

			const targetAspect = targetW / targetH;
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
				const detached = cropped.copy?.() ?? cropped;
				putBlurCache(key, detached);
				return detached;
			}

			const workW = isLightBlur ? Math.min(560, Math.max(360, Math.round(targetW / 3))) : 220;
			const workH = Math.max(100, Math.round(workW / targetAspect));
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

			const outW = isLightBlur
				? Math.min(1280, Math.max(640, Math.round(targetW * 0.72)))
				: Math.min(720, Math.max(360, Math.round(targetW * 0.42)));
			const outH = Math.max(160, Math.round(outW / targetAspect));
			const finalPb = blurredSmall.scale_simple(outW, outH, bilinear) ?? blurredSmall;

			putBlurCache(key, finalPb);
			return finalPb;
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
	if (!textureCache.has(key)) return null;
	const tex = textureCache.get(key);
	textureCache.delete(key);
	textureCache.set(key, tex);
	return tex;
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

	const pb = await loadBlurredPixbufAsync(filePath, targetW, targetH, blurRadius);
	if (!pb) return null;
	const Gdk = getGI('Gdk', '4.0');
	if (!Gdk?.Texture?.new_for_pixbuf) return null;
	try {
		const tex = Gdk.Texture.new_for_pixbuf(pb);
		if (!tex) return null;
		if (textureCache.has(key)) textureCache.delete(key);
		while (textureCache.size >= MAX_BLUR_CACHE_ENTRIES) {
			const oldest = textureCache.keys().next().value;
			if (oldest === undefined) break;
			textureCache.delete(oldest);
		}
		textureCache.set(key, tex);
		return tex;
	} catch {
		return null;
	}
}
