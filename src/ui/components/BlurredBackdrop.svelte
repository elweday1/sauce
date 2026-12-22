<script module lang="ts">
	export { evictBlurCache, preloadBlurredBackdrop } from '../lib/blurred-backdrop-cache.ts';
</script>

<script lang="ts">
	/**
	 * Async Gaussian-Blurred Wallpaper Backdrop (`src/ui/BlurredBackdrop.svelte`).
	 *
	 * - Uses ESM `import Cairo from 'cairo'` and shared LRU cache (`blurred-backdrop-cache.ts`).
	 * - Decodes wallpapers asynchronously via `Gio.File.read_async` +
	 *   `GdkPixbuf.Pixbuf.new_from_stream_at_scale_async` with zero main-thread stutter.
	 */
	import Cairo from 'cairo';
	import { getGI, setup, SignalScope } from '#gtk';
	import {
		blurCacheKey,
		loadBlurredPixbufAsync,
		peekBlurCache
	} from '../lib/blurred-backdrop-cache.ts';

	let {
		file = '',
		path = '',
		width = 1707,
		height = 1067,
		scale,
		blurRadius = 6,
		dim = 0.34,
		vignette = true
	}: {
		file?: string;
		path?: string;
		width?: number;
		height?: number;
		scale?: number;
		blurRadius?: number;
		dim?: number;
		vignette?: boolean;
	} = $props();

	const resolvedFile = $derived(file || path || '');

	let area: any = null;
	let displayPb: any = null;
	let requestedKey = '';
	let loadSeq = 0;

	function ensureLoaded(srcPath: string, w: number, h: number, radius: number) {
		if (!srcPath || w <= 0 || h <= 0) return;
		const key = blurCacheKey(srcPath, w, h, radius);
		const syncHit = peekBlurCache(key);
		if (syncHit) {
			displayPb = syncHit;
			requestedKey = key;
			return;
		}
		if (key === requestedKey) return;
		requestedKey = key;
		const seq = ++loadSeq;

		void loadBlurredPixbufAsync(srcPath, w, h, radius).then((pb) => {
			if (seq !== loadSeq || !area) return;
			if (pb) {
				displayPb = pb;
				area.queue_draw?.();
			}
		});
	}

	function resolveEffectiveScale(widget: any): number {
		if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0) return scale;
		try {
			const surfaceScale = Number(widget?.get_native?.()?.get_surface?.()?.get_scale?.());
			if (Number.isFinite(surfaceScale) && surfaceScale > 0) return surfaceScale;
			const intScale = Number(widget?.get_scale_factor?.());
			if (Number.isFinite(intScale) && intScale > 0) return intScale;
		} catch {
			// fallback
		}
		return 1;
	}

	function draw(widget: any, cr: any, allocW: number, allocH: number) {
		const Gdk = getGI('Gdk', '4.0');
		const w = Math.max(1, Math.round(allocW));
		const h = Math.max(1, Math.round(allocH));
		const effScale = resolveEffectiveScale(widget);
		const physW = Math.min(3840, Math.max(1, Math.round(w * effScale)));
		const physH = Math.min(2160, Math.max(1, Math.round(h * effScale)));

		if (resolvedFile) {
			ensureLoaded(resolvedFile, physW, physH, blurRadius);
		}
		const pb = displayPb;

		if (pb && typeof Gdk?.cairo_set_source_pixbuf === 'function') {
			const pw = Math.max(1, Number(pb.get_width?.() ?? physW));
			const ph = Math.max(1, Number(pb.get_height?.() ?? physH));
			cr.save();
			cr.scale(w / pw, h / ph);
			Gdk.cairo_set_source_pixbuf(cr, pb, 0, 0);
			const pat = cr.getSource?.();
			if (pat && typeof pat.setFilter === 'function') {
				const filter =
					blurRadius <= 0
						? ((Cairo as any)?.Filter?.BEST ?? 5)
						: ((Cairo as any)?.Filter?.BILINEAR ?? 4);
				try {
					pat.setFilter(filter);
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

		if (dim > 0) {
			cr.setSourceRGBA(0.03, 0.04, 0.07, Math.max(0, Math.min(0.85, dim)));
			cr.paint();
		}

		if (vignette) {
			try {
				const LinearGradient = (Cairo as any)?.LinearGradient;
				if (typeof LinearGradient === 'function') {
					// Cinematic top + bottom editorial scrim: keeps middle artwork open & luminous
					// while ensuring effortless legibility for the upper clock and lower auth dock.
					const vGrad = new LinearGradient(0, 0, 0, h);
					vGrad.addColorStopRGBA(0.0, 0.025, 0.032, 0.055, 0.36);
					vGrad.addColorStopRGBA(0.24, 0.025, 0.032, 0.055, 0.06);
					vGrad.addColorStopRGBA(0.62, 0.025, 0.032, 0.055, 0.0);
					vGrad.addColorStopRGBA(0.82, 0.02, 0.026, 0.048, 0.28);
					vGrad.addColorStopRGBA(1.0, 0.015, 0.02, 0.04, 0.56);
					cr.setSource(vGrad);
					cr.paint();
				}
				const RadialGradient = (Cairo as any)?.RadialGradient;
				if (typeof RadialGradient === 'function') {
					const cx = w * 0.5;
					const cy = h * 0.48;
					const innerR = Math.min(w, h) * 0.28;
					const outerR = Math.hypot(w, h) * 0.62;
					const grad = new RadialGradient(cx, cy, innerR, cx, cy, outerR);
					grad.addColorStopRGBA(0, 0.02, 0.025, 0.045, 0.0);
					grad.addColorStopRGBA(0.7, 0.02, 0.025, 0.045, 0.10);
					grad.addColorStopRGBA(1, 0.015, 0.02, 0.04, 0.32);
					cr.setSource(grad);
					cr.paint();
				}
			} catch {
				// ignore if gradients unavailable
			}
		}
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
			displayPb = null;
			requestedKey = '';
		};
	});

	$effect(() => {
		const src = resolvedFile;
		void scale;
		void blurRadius;
		void dim;
		void vignette;
		if (!src) {
			loadSeq++;
			displayPb = null;
			requestedKey = '';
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

<drawingarea
	{@attach attachCanvas}
	accessible-role="presentation"
	width-request={width}
	height-request={height}
	hexpand
	vexpand
/>
