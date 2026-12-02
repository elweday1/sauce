<script lang="ts">
	/**
	 * Async HiDPI Rounded Cover-Art Surface rendered via Cairo + `requestThumbnail()` (`src/ui/CoverImage.svelte`).
	 *
	 * - Accepts BOTH `file` and `path` props (`file ?? path ?? null`) preventing prop mismatch bugs.
	 * - Loads & caches scaled/cropped thumbnails asynchronously via `src/ui/thumbnail-cache.ts`
	 *   (ZERO synchronous 4K image decoding on the GTK main thread!).
	 * - Uses ESM `import Cairo from 'cairo'` for crisp gradient scrims (`scrim="bottom" | "full"`).
	 * - Never uses `Gtk.Picture` (preventing unconstrained bar/popover natural-size blowups).
	 */
	import Cairo from 'cairo';
	import { getGI, setup } from '#gtk';
	import { requestThumbnail } from '../lib/thumbnail-cache.ts';

	let {
		file = null,
		path = null,
		width = 18,
		height = 18,
		radius = 4,
		scrim = 'none',
		blur = 0,
		hexpand = false,
		vexpand = false,
		label,
		type
	}: {
		file?: string | null;
		path?: string | null;
		width?: number;
		height?: number;
		radius?: number;
		scrim?: 'none' | 'bottom' | 'full';
		blur?: number;
		hexpand?: boolean;
		vexpand?: boolean;
		label?: string;
		type?: 'start' | 'center' | 'end' | 'child' | 'overlay' | 'label';
	} = $props();

	const resolvedFile = $derived(file ?? path ?? null);
	const accessibleLabel = $derived(label?.trim() ? label.trim() : undefined);

	let area: any = null;
	let loadedKey = '';
	let requestedKey = '';
	let loadedPixbuf: any = null;
	let loadSeq = 0;
	let activeCancellable: any = null;

	function cancelActiveLoad() {
		if (!activeCancellable) return;
		const c = activeCancellable;
		activeCancellable = null;
		try {
			c.cancel?.();
		} catch {
			// ignore
		}
	}

	function triggerAsyncLoad(srcPath: string, targetW: number, targetH: number, blurAmt: number) {
		const key = `${srcPath}@${targetW}x${targetH}@b${blurAmt}`;
		if (key === requestedKey || key === loadedKey) return;
		cancelActiveLoad();
		requestedKey = key;
		const seq = ++loadSeq;
		const Gio = getGI('Gio', '2.0');
		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
		activeCancellable = cancellable;

		void requestThumbnail(srcPath, targetW, targetH, {
			crop: true,
			blur: blurAmt,
			cancellable
		}).then((pb) => {
			if (activeCancellable === cancellable) {
				activeCancellable = null;
			}
			if (seq !== loadSeq || !area) return;
			loadedKey = key;
			loadedPixbuf = pb;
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
		const w = Math.max(1, Math.round(allocW));
		const h = Math.max(1, Math.round(allocH));
		const rawScale =
			widget?.get_native?.()?.get_surface?.()?.get_scale?.() ??
			widget?.get_scale_factor?.() ??
			1;
		const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
		const maxEdge = Math.max(w, h);
		const effScale = maxEdge * scale > 2560 ? Math.max(1, 2560 / maxEdge) : scale;
		const targetW = Math.max(1, Math.round(w * effScale));
		const targetH = Math.max(1, Math.round(h * effScale));

		cr.save();
		roundedRect(cr, 0, 0, w, h, radius);
		cr.clip();

		if (resolvedFile) {
			const desiredKey = `${resolvedFile}@${targetW}x${targetH}@b${blur}`;
			if (desiredKey !== loadedKey) {
				triggerAsyncLoad(resolvedFile, targetW, targetH, blur);
			}
			const pb = loadedPixbuf;
			if (pb && typeof Gdk?.cairo_set_source_pixbuf === 'function') {
				const pw = Math.max(1, Number(pb.get_width?.() ?? targetW));
				const ph = Math.max(1, Number(pb.get_height?.() ?? targetH));
				cr.save();
				cr.scale(w / pw, h / ph);
				Gdk.cairo_set_source_pixbuf(cr, pb, 0, 0);
				const pat = cr.getSource?.();
				if (pat && typeof pat.setFilter === 'function') {
					try {
						// Cairo.Filter.BEST = 2 for crisp HiDPI cover-art scaling
						pat.setFilter((Cairo as any)?.Filter?.BEST ?? 2);
					} catch {
						// ignore
					}
				}
				cr.paint();
				cr.restore();
			} else {
				cr.setSourceRGBA(0.16, 0.18, 0.23, 0.9);
				cr.paint();
			}
		} else {
			cr.setSourceRGBA(0.16, 0.18, 0.23, 0.9);
			cr.paint();
		}

		// Optional smooth vertical gradient scrim for Cover-as-UI legibility
		if (scrim === 'bottom') {
			try {
				const grad = new Cairo.LinearGradient(0, 0, 0, h);
				grad.addColorStopRGBA(0.0, 0.04, 0.05, 0.08, 0.24);
				grad.addColorStopRGBA(0.28, 0.04, 0.05, 0.08, 0.04);
				grad.addColorStopRGBA(0.52, 0.05, 0.06, 0.09, 0.42);
				grad.addColorStopRGBA(0.76, 0.05, 0.06, 0.09, 0.78);
				grad.addColorStopRGBA(1.0, 0.05, 0.06, 0.09, 0.92);
				cr.setSource(grad);
				cr.paint();
			} catch {
				cr.setSourceRGBA(0.05, 0.06, 0.09, 0.45);
				cr.rectangle(0, h * 0.42, w, h * 0.58);
				cr.fill();
				cr.setSourceRGBA(0.05, 0.06, 0.09, 0.55);
				cr.rectangle(0, h * 0.62, w, h * 0.38);
				cr.fill();
			}
		} else if (scrim === 'full') {
			cr.setSourceRGBA(0.05, 0.06, 0.09, 0.54);
			cr.paint();
		}

		cr.restore();
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		return () => {
			loadSeq++;
			cancelActiveLoad();
			widget.set_draw_func?.(null);
			area = null;
			loadedPixbuf = null;
			loadedKey = '';
			requestedKey = '';
		};
	});

	let lastSrc: string | null = null;
	let lastW = -1;
	let lastH = -1;
	let lastBlur = -1;

	$effect(() => {
		const src = resolvedFile;
		const w = width;
		const h = height;
		const b = blur;
		void radius;
		void scrim;
		const sourceChanged = src !== lastSrc || w !== lastW || h !== lastH || b !== lastBlur;
		lastSrc = src;
		lastW = w;
		lastH = h;
		lastBlur = b;
		if (!src) {
			loadSeq++;
			cancelActiveLoad();
			loadedPixbuf = null;
			loadedKey = '';
			requestedKey = '';
		} else if (sourceChanged) {
			cancelActiveLoad();
			requestedKey = '';
		}
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{type}
	{@attach attachCanvas}
	accessible-role={accessibleLabel ? 'img' : 'presentation'}
	aria-label={accessibleLabel}
	width-request={width}
	height-request={height}
	{hexpand}
	{vexpand}
	halign={hexpand ? 'fill' : 'center'}
	valign={vexpand ? 'fill' : 'center'}
/>
