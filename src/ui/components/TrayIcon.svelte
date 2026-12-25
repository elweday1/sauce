<script module lang="ts">
	import {
		drawImageToCairo,
		getImageSize,
		releaseImage,
		scaleImage,
		unwrapImageHandle,
		wrapImageHandle,
		type ImageHandle
	} from '../lib/image.ts';

	const legacyImageCache = new WeakMap<object, ImageHandle>();
	const scaledPixbufCache = new WeakMap<object, Map<number, ImageHandle>>();

	/** Shared bounded LRU cache for file-backed tray icons keyed by `${file}@${targetPx}`. */
	const MAX_FILE_ICON_CACHE = 64;
	const fileIconCache = new Map<string, ImageHandle>();

	function toImageHandle(raw: unknown): ImageHandle | null {
		if (!raw || typeof raw !== 'object') return null;
		if (unwrapImageHandle(raw as ImageHandle)) return raw as ImageHandle;
		let wrapped = legacyImageCache.get(raw);
		if (!wrapped) {
			wrapped = wrapImageHandle(raw);
			legacyImageCache.set(raw, wrapped);
		}
		return wrapped;
	}

	function getScaledFromPixbuf(raw: any, targetPx: number): ImageHandle | null {
		if (!raw || typeof raw !== 'object' || targetPx <= 0) return null;
		const src = toImageHandle(raw);
		if (!src) return null;
		let bySize = scaledPixbufCache.get(src);
		if (bySize?.has(targetPx)) {
			return bySize.get(targetPx) ?? null;
		}
		try {
			const { width: sw, height: sh } = getImageSize(src);
			if (sw <= 0 || sh <= 0) return null;

			let result = src;
			if (sw !== targetPx || sh !== targetPx) {
				const scale = Math.min(targetPx / sw, targetPx / sh);
				const outW = Math.max(1, Math.round(sw * scale));
				const outH = Math.max(1, Math.round(sh * scale));
				result = scaleImage(src, outW, outH, { fit: 'fill' });
			}
			if (!bySize) {
				bySize = new Map<number, ImageHandle>();
				scaledPixbufCache.set(src, bySize);
			}
			if (bySize.size >= 8) {
				const first = bySize.keys().next().value;
				if (first !== undefined) {
					const evicted = bySize.get(first);
					bySize.delete(first);
					if (evicted && evicted !== src) releaseImage(evicted);
				}
			}
			bySize.set(targetPx, result);
			return result;
		} catch {
			return null;
		}
	}

	function peekFileIcon(key: string): ImageHandle | null {
		if (!fileIconCache.has(key)) return null;
		const pb = fileIconCache.get(key) ?? null;
		fileIconCache.delete(key);
		if (pb) fileIconCache.set(key, pb);
		return pb;
	}

	function putFileIcon(key: string, pb: ImageHandle): void {
		const prev = fileIconCache.get(key);
		if (prev !== undefined) {
			fileIconCache.delete(key);
			if (prev !== pb) releaseImage(prev);
		}
		while (fileIconCache.size >= MAX_FILE_ICON_CACHE) {
			const oldest = fileIconCache.keys().next().value;
			if (oldest === undefined) break;
			const evicted = fileIconCache.get(oldest);
			fileIconCache.delete(oldest);
			if (evicted && evicted !== pb) releaseImage(evicted);
		}
		fileIconCache.set(key, pb);
	}
</script>

<script lang="ts">
	/**
	 * Cached System Tray / App Icon (`src/ui/TrayIcon.svelte`).
	 *
	 * - Eliminates per-frame `pixbuf.scale_simple()` thrashing using a `WeakMap<object, Map<number, any>>`
	 *   keyed by `(pixbuf, targetPx)`.
	 * - Uses a shared file-icon LRU cache + async `requestThumbnail()` for file-backed icons.
	 * - Accessible: `accessible-role={label ? 'img' : 'presentation'}` so decorative tray icons
	 *   never speak duplicate labels inside already-labeled tray buttons.
	 */
	import { setup, SignalScope } from '../lib/surface.ts';
	import MatIcon from './Icon.svelte';
	import { requestThumbnailImage } from '../lib/thumbnail-cache.ts';

	let {
		pixbuf = null,
		file = null,
		iconName = null,
		fallbackMatIcon = 'apps',
		size = 17,
		radius = 3,
		label
	}: {
		pixbuf?: any;
		file?: string | null;
		iconName?: string | null;
		fallbackMatIcon?: string;
		size?: number;
		radius?: number;
		label?: string;
	} = $props();

	const accessibleLabel = $derived(label?.trim() ? label.trim() : undefined);

	let area: any = null;
	let loadedFileKey = '';
	let requestedFileKey = '';
	let loadedFilePb: ImageHandle | null = null;
	let loadSeq = 0;

	function ensureFileLoaded(filePath: string, targetPx: number) {
		const key = `${filePath}@${targetPx}`;
		const cached = peekFileIcon(key);
		if (cached) {
			loadedFileKey = key;
			requestedFileKey = key;
			loadedFilePb = cached;
			return;
		}
		if (key === requestedFileKey) return;
		requestedFileKey = key;
		const seq = ++loadSeq;

		void requestThumbnailImage(filePath, targetPx, targetPx, { crop: false }).then((pb) => {
			if (pb) putFileIcon(key, pb);
			if (seq !== loadSeq || !area) return;
			loadedFileKey = key;
			loadedFilePb = pb;
			area.queue_draw?.();
		});
	}

	function roundedRect(cr: any, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function draw(widget: any, cr: any, allocW: number, allocH: number) {
		const dpr = Math.max(1, Math.ceil(widget?.get_scale_factor?.() || 1));
		const logicalTarget = Math.max(1, Math.round(Math.min(allocW, allocH)));
		const targetPx = logicalTarget * dpr;

		let pb: ImageHandle | null = null;
		if (pixbuf) {
			pb = getScaledFromPixbuf(pixbuf, targetPx);
		} else if (file) {
			const desiredKey = `${file}@${targetPx}`;
			if (desiredKey !== loadedFileKey) {
				ensureFileLoaded(file, targetPx);
			}
			pb = loadedFilePb;
		}
		if (!pb) return;

		const sz = getImageSize(pb);
		const pw = Math.max(1, sz.width || targetPx);
		const ph = Math.max(1, sz.height || targetPx);
		const drawW = pw / dpr;
		const drawH = ph / dpr;
		const ox = Math.floor((allocW - drawW) / 2);
		const oy = Math.floor((allocH - drawH) / 2);

		cr.save();
		if (radius > 0) {
			roundedRect(cr, ox, oy, drawW, drawH, radius);
			cr.clip();
		}
		cr.translate(ox, oy);
		cr.scale(1 / dpr, 1 / dpr);
		drawImageToCairo(cr, pb, 0, 0);
		cr.restore();
	}

	let pendingDraw = false;

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => {
			if (pendingDraw) {
				pendingDraw = false;
				widget.queue_draw?.();
			}
		});
		return () => {
			loadSeq++;
			scope.dispose();
			widget.set_draw_func?.(null);
			area = null;
			loadedFilePb = null;
			loadedFileKey = '';
			requestedFileKey = '';
		};
	});

	$effect(() => {
		void pixbuf;
		void file;
		void size;
		if (!file) {
			loadSeq++;
			loadedFilePb = null;
			loadedFileKey = '';
			requestedFileKey = '';
		}
		const w = area;
		if (!w) return;
		if (typeof w.get_mapped === 'function' && !w.get_mapped()) {
			pendingDraw = true;
			return;
		}
		pendingDraw = false;
		w.queue_draw?.();
	});
</script>

{#if pixbuf || file}
	<drawingarea
		{@attach attachCanvas}
		accessible-role={accessibleLabel ? 'img' : 'presentation'}
		aria-label={accessibleLabel}
		width-request={size}
		height-request={size}
		halign="center"
		valign="center"
	/>
{:else if iconName}
	<image
		icon-name={iconName}
		pixel-size={size}
		accessible-role={accessibleLabel ? 'img' : 'presentation'}
		aria-label={accessibleLabel}
		halign="center"
		valign="center"
	/>
{:else}
	<MatIcon name={fallbackMatIcon} {size} label={accessibleLabel} class="shell-primary-icon" />
{/if}
