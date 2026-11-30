<script module lang="ts">
	import { getGI } from 'svelte-gjs';

	const blurCache = new Map<string, any>();

	/**
	 * Separable 3-pass box blur over an RGB/RGBA Uint8Array (Central Limit Theorem -> true Gaussian!).
	 * Runs on a ~160px wide downscaled buffer (~16k pixels) in < 3ms ONCE per wallpaper.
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
			// Horizontal pass: out -> tmp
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

			// Vertical pass: tmp -> out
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

	function getOrBuildBlurredPixbuf(
		filePath: string,
		targetW: number,
		targetH: number,
		blurRadius: number
	): any {
		if (!filePath || targetW <= 0 || targetH <= 0) return null;
		const key = `${filePath}@${Math.round(targetW / 2)}x${Math.round(targetH / 2)}@r${blurRadius}`;
		if (blurCache.has(key)) return blurCache.get(key);

		try {
			const GdkPixbuf = getGI('GdkPixbuf', '2.0');
			const GLib = getGI('GLib', '2.0');
			if (!GdkPixbuf?.Pixbuf?.new_from_file) return null;

			// Decode directly at pre-scaled working dimensions (avoids 40-60MB full-res 4K decode!)
			const preDim = 440;
			const src =
				typeof GdkPixbuf.Pixbuf.new_from_file_at_scale === 'function'
					? GdkPixbuf.Pixbuf.new_from_file_at_scale(filePath, preDim, preDim, true)
					: GdkPixbuf.Pixbuf.new_from_file(filePath);
			if (!src) return null;
			const sw = src.get_width();
			const sh = src.get_height();
			if (sw <= 0 || sh <= 0) return null;

			// Aspect-fill crop to exact monitor ratio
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

			// Downscale to 180px working buffer for fast, artifact-free 3-pass Gaussian blur
			const workW = 180;
			const workH = Math.max(80, Math.round(workW / targetAspect));
			const small = cropped.scale_simple(workW, workH, bilinear);
			if (!small) return null;

			let blurredSmall = small;
			try {
				const pixels = small.get_pixels?.();
				const channels = small.get_n_channels?.() ?? 3;
				const rowstride = small.get_rowstride?.() ?? workW * channels;
				const hasAlpha = Boolean(small.get_has_alpha?.());
				if (pixels && pixels.length >= workH * rowstride && GLib?.Bytes?.new) {
					const blurredBytes = gaussianBoxBlur(
						pixels,
						workW,
						workH,
						channels,
						rowstride,
						blurRadius,
						3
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
				// Graceful fallback to multi-pass downscale/upscale if byte buffer API varies
				const tiny = cropped.scale_simple(72, Math.max(40, Math.round(72 / targetAspect)), bilinear);
				blurredSmall = tiny?.scale_simple(workW, workH, bilinear) ?? small;
			}

			// Smoothly upscale to compact texture (Cairo scales blurred imagery cleanly with zero banding)
			const outW = Math.min(560, Math.max(280, Math.round(targetW / 3)));
			const outH = Math.max(160, Math.round(outW / targetAspect));
			const finalPb = blurredSmall.scale_simple(outW, outH, bilinear) ?? blurredSmall;

			// Keep cache tightly bounded to 2 entries to minimize RSS
			while (blurCache.size >= 2) {
				const firstKey = blurCache.keys().next().value;
				if (!firstKey) break;
				blurCache.delete(firstKey);
			}
			blurCache.set(key, finalPb);
			return finalPb;
		} catch {
			return null;
		}
	}
</script>

<script lang="ts">
	import { setup } from 'svelte-gjs';

	let {
		file = '',
		width = 1707,
		height = 1067,
		blurRadius = 6,
		dim = 0.34,
		vignette = true
	}: {
		file?: string;
		width?: number;
		height?: number;
		blurRadius?: number;
		dim?: number;
		vignette?: boolean;
	} = $props();

	let area: any = null;

	function draw(_w: any, cr: any, allocW: number, allocH: number) {
		const Gdk = getGI('Gdk', '4.0');
		const w = Math.max(1, Math.round(allocW));
		const h = Math.max(1, Math.round(allocH));
		const pb = getOrBuildBlurredPixbuf(file, w, h, blurRadius);

		if (pb && typeof Gdk?.cairo_set_source_pixbuf === 'function') {
			const pw = pb.get_width();
			const ph = pb.get_height();
			cr.save();
			cr.scale(w / Math.max(1, pw), h / Math.max(1, ph));
			Gdk.cairo_set_source_pixbuf(cr, pb, 0, 0);
			const pat = cr.getSource?.();
			if (pat && typeof pat.setFilter === 'function') {
				// Cairo.Filter.BILINEAR = 4 (smooth interpolation on upscale)
				try {
					pat.setFilter(4);
				} catch {
					// ignore
				}
			}
			cr.paint();
			cr.restore();
		} else {
			cr.setSourceRGBA(0.07, 0.08, 0.11, 1);
			cr.paint();
		}

		// Subtle uniform atmospheric tint
		if (dim > 0) {
			cr.setSourceRGBA(0.04, 0.05, 0.08, Math.max(0, Math.min(0.85, dim)));
			cr.paint();
		}

		// Soft edge vignette so centered typography & floating glass pop with cinema depth
		if (vignette) {
			try {
				const cairo = (globalThis as any).imports?.cairo;
				if (cairo?.RadialGradient) {
					const cx = w * 0.5;
					const cy = h * 0.46;
					const innerR = Math.min(w, h) * 0.22;
					const outerR = Math.hypot(w, h) * 0.58;
					const grad = new cairo.RadialGradient(cx, cy, innerR, cx, cy, outerR);
					grad.addColorStopRGBA(0, 0.03, 0.04, 0.07, 0.0);
					grad.addColorStopRGBA(0.65, 0.03, 0.04, 0.07, 0.18);
					grad.addColorStopRGBA(1, 0.02, 0.025, 0.045, 0.48);
					cr.setSource(grad);
					cr.paint();
				}
			} catch {
				// ignore if RadialGradient unavailable
			}
		}
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		return () => {
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void file;
		void blurRadius;
		void dim;
		void vignette;
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachCanvas}
	width-request={width}
	height-request={height}
	hexpand
	vexpand
/>
