<script lang="ts">
	/**
	 * Ultra-Sharp HiDPI Rounded Cover-Art Surface rendered via Cairo + `GdkPixbuf`.
	 *
	 * - Renders at full physical HiDPI resolution (`>= 2×` supersampled) using
	 *   `GdkPixbuf.InterpType.HYPER` so album covers look razor-sharp on 1.5×/2× displays.
	 * - Never uses `Gtk.Picture` (preventing unconstrained bar/popover natural-size blowups).
	 * - Optional built-in Cairo gradient scrim (`scrim="bottom" | "full"`) for Cover-as-UI layouts
	 *   where controls & metadata float cleanly directly on top of the artwork.
	 */
	import { getGI, setup } from 'svelte-gjs';

	let {
		file = null,
		width = 18,
		height = 18,
		radius = 4,
		scrim = 'none',
		blur = 0,
		hexpand = false,
		vexpand = false
	}: {
		file: string | null;
		width?: number;
		height?: number;
		radius?: number;
		scrim?: 'none' | 'bottom' | 'full';
		blur?: number;
		hexpand?: boolean;
		vexpand?: boolean;
	} = $props();

	let area: any = null;
	let cachedKey = '';
	let cachedPixbuf: any = null;

	function loadScaledPixbuf(path: string, targetW: number, targetH: number, blurAmt: number): any {
		const key = `${path}@${targetW}x${targetH}@b${blurAmt}`;
		if (key === cachedKey) return cachedPixbuf;
		cachedKey = key;
		cachedPixbuf = null;
		if (!path || targetW <= 0 || targetH <= 0) return null;

		try {
			const GdkPixbuf = getGI('GdkPixbuf', '2.0');
			if (!GdkPixbuf?.Pixbuf?.new_from_file) return null;
			// Pre-scale during decode so 4K wallpapers rendered into small tiles never allocate 50MB buffers
			const decodeDim = Math.max(256, Math.round(Math.max(targetW, targetH) * 1.6));
			const src =
				typeof GdkPixbuf.Pixbuf.new_from_file_at_scale === 'function'
					? GdkPixbuf.Pixbuf.new_from_file_at_scale(path, decodeDim, decodeDim, true)
					: GdkPixbuf.Pixbuf.new_from_file(path);
			if (!src) return null;
			const sw = src.get_width();
			const sh = src.get_height();
			if (sw <= 0 || sh <= 0) return null;

			// Aspect-fill (cover) center crop at physical pixel dimensions
			const scale = Math.max(targetW / sw, targetH / sh);
			const scaledW = Math.max(targetW, Math.round(sw * scale));
			const scaledH = Math.max(targetH, Math.round(sh * scale));
			const bilinear = GdkPixbuf.InterpType?.BILINEAR ?? 2;
			// InterpType.HYPER (3) for crisp covers/thumbnails; BILINEAR (2) for blurred/huge backdrops
			const isHuge = targetW * targetH > 2_000_000;
			const interp =
				isHuge || blurAmt > 0
					? bilinear
					: (GdkPixbuf.InterpType?.HYPER ?? bilinear);
			const scaled = src.scale_simple(scaledW, scaledH, interp);
			if (!scaled) return null;

			const offX = Math.max(0, Math.floor((scaledW - targetW) / 2));
			const offY = Math.max(0, Math.floor((scaledH - targetH) / 2));
			const cropped = scaled.new_subpixbuf(
				offX,
				offY,
				Math.min(targetW, scaledW - offX),
				Math.min(targetH, scaledH - offY)
			);
			if (!cropped) return null;

			if (blurAmt > 0) {
				// Fast silky two-stage bilinear pyramid blur (zero CPU spike, lush frosted album wash!)
				const div = Math.max(4, Math.min(28, blurAmt));
				const tinyW = Math.max(8, Math.round(targetW / div));
				const tinyH = Math.max(6, Math.round(targetH / div));
				const midW = Math.max(16, Math.round(targetW / Math.max(2, div * 0.45)));
				const midH = Math.max(12, Math.round(targetH / Math.max(2, div * 0.45)));
				const p1 = cropped.scale_simple(midW, midH, bilinear);
				const p2 = p1?.scale_simple(tinyW, tinyH, bilinear);
				const p3 = p2?.scale_simple(midW, midH, bilinear);
				cachedPixbuf = p3?.scale_simple(targetW, targetH, bilinear) ?? cropped;
			} else {
				cachedPixbuf = cropped;
			}
			return cachedPixbuf;
		} catch {
			return null;
		}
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
		const cairo = (globalThis as any).imports?.cairo;
		const w = Math.max(1, Math.round(allocW));
		const h = Math.max(1, Math.round(allocH));
		const dpr = w * h > 1_000_000 ? 1 : Math.max(2, Math.ceil(widget?.get_scale_factor?.() || 2));

		cr.save();
		roundedRect(cr, 0, 0, w, h, radius);
		cr.clip();

		if (file) {
			const pb = loadScaledPixbuf(file, w * dpr, h * dpr, blur);
			if (pb && typeof Gdk?.cairo_set_source_pixbuf === 'function') {
				cr.save();
				cr.scale(1 / dpr, 1 / dpr);
				Gdk.cairo_set_source_pixbuf(cr, pb, 0, 0);
				cr.paint();
				cr.restore();
			}
		} else {
			// Subtle fallback backdrop when no cover file is available
			cr.setSourceRGBA(0.16, 0.18, 0.23, 0.9);
			cr.paint();
		}

		// Optional smooth vertical gradient scrim for Cover-as-UI legibility
		if (scrim === 'bottom') {
			if (cairo?.LinearGradient) {
				const grad = new cairo.LinearGradient(0, 0, 0, h);
				grad.addColorStopRGBA(0.0, 0.04, 0.05, 0.08, 0.24);
				grad.addColorStopRGBA(0.28, 0.04, 0.05, 0.08, 0.04);
				grad.addColorStopRGBA(0.52, 0.05, 0.06, 0.09, 0.42);
				grad.addColorStopRGBA(0.76, 0.05, 0.06, 0.09, 0.78);
				grad.addColorStopRGBA(1.0, 0.05, 0.06, 0.09, 0.92);
				cr.setSource(grad);
				cr.paint();
			} else {
				// Pure Cairo fallback without LinearGradient helper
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
			widget.set_draw_func?.(null);
			area = null;
			cachedPixbuf = null;
			cachedKey = '';
		};
	});

	$effect(() => {
		void file;
		void width;
		void height;
		void radius;
		void scrim;
		void blur;
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachCanvas}
	width-request={width}
	height-request={height}
	{hexpand}
	{vexpand}
	halign={hexpand ? 'fill' : 'center'}
	valign={vexpand ? 'fill' : 'center'}
/>
