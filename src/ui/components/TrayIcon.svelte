<script module lang="ts">
	import { getGI } from '#gtk';

	/**
	 * Module-level WeakMap caching scaled `GdkPixbuf` instances per `(sourcePixbuf, targetPx)`.
	 * Eliminates per-frame `pixbuf.scale_simple()` allocations while letting GC reclaim entries
	 * automatically once a tray item updates or leaves the bar.
	 */
	const scaledPixbufCache = new WeakMap<object, Map<number, any>>();

	/** Shared bounded LRU cache for file-backed tray icons keyed by `${file}@${targetPx}`. */
	const MAX_FILE_ICON_CACHE = 64;
	const fileIconCache = new Map<string, any>();

	function getScaledFromPixbuf(src: any, targetPx: number): any {
		if (!src || typeof src !== 'object' || targetPx <= 0) return null;
		let bySize = scaledPixbufCache.get(src);
		if (bySize?.has(targetPx)) {
			return bySize.get(targetPx);
		}
		try {
			const GdkPixbuf = getGI('GdkPixbuf', '2.0');
			const sw = Number(src.get_width?.() ?? 0);
			const sh = Number(src.get_height?.() ?? 0);
			if (sw <= 0 || sh <= 0) return null;

			let result = src;
			if (sw !== targetPx || sh !== targetPx) {
				const scale = Math.min(targetPx / sw, targetPx / sh);
				const outW = Math.max(1, Math.round(sw * scale));
				const outH = Math.max(1, Math.round(sh * scale));
				result =
					src.scale_simple?.(outW, outH, GdkPixbuf?.InterpType?.BILINEAR ?? 2) ?? src;
			}
			if (!bySize) {
				bySize = new Map<number, any>();
				scaledPixbufCache.set(src, bySize);
			}
			if (bySize.size >= 8) {
				const first = bySize.keys().next().value;
				if (first !== undefined) bySize.delete(first);
			}
			bySize.set(targetPx, result);
			return result;
		} catch {
			return null;
		}
	}

	function peekFileIcon(key: string): any | null {
		if (!fileIconCache.has(key)) return null;
		const pb = fileIconCache.get(key);
		fileIconCache.delete(key);
		fileIconCache.set(key, pb);
		return pb;
	}

	function putFileIcon(key: string, pb: any): void {
		if (fileIconCache.has(key)) fileIconCache.delete(key);
		while (fileIconCache.size >= MAX_FILE_ICON_CACHE) {
			const oldest = fileIconCache.keys().next().value;
			if (oldest === undefined) break;
			fileIconCache.delete(oldest);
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
	import { setup } from '#gtk';
	import MatIcon from './MatIcon.svelte';
	import { requestThumbnail } from '../lib/thumbnail-cache.ts';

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
	let loadedFilePb: any = null;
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

		void requestThumbnail(filePath, targetPx, targetPx, { crop: false }).then((pb) => {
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
		const Gdk = getGI('Gdk', '4.0');
		if (typeof Gdk?.cairo_set_source_pixbuf !== 'function') return;

		const dpr = Math.max(1, Math.ceil(widget?.get_scale_factor?.() || 1));
		const logicalTarget = Math.max(1, Math.round(Math.min(allocW, allocH)));
		const targetPx = logicalTarget * dpr;

		let pb: any = null;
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

		const pw = Math.max(1, Number(pb.get_width?.() ?? targetPx));
		const ph = Math.max(1, Number(pb.get_height?.() ?? targetPx));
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
		Gdk.cairo_set_source_pixbuf(cr, pb, 0, 0);
		cr.paint();
		cr.restore();
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		return () => {
			loadSeq++;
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
		area?.queue_draw?.();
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
