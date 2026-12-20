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
	import { desktopStyle, getGI, setup, SignalScope } from '#gtk';
	import { sampleWidgetColor } from '../lib/cairo-colors.ts';
	import { requestThumbnail } from '../lib/thumbnail-cache.ts';

	let {
		file = null,
		path = null,
		width = 18,
		height = 18,
		radius = undefined,
		scrim = 'none',
		blur = 0,
		tint = undefined,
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
		tint?: string | null;
		hexpand?: boolean;
		vexpand?: boolean;
		label?: string;
		type?: 'start' | 'center' | 'end' | 'child' | 'overlay' | 'label';
	} = $props();

	function parseTintCss(value: string): [number, number, number, number] | null {
		const raw = value.trim();
		if (!raw) return null;
		const hex = raw.match(/^#([0-9a-f]{3,8})$/i)?.[1];
		if (hex) {
			const expand = (s: string) =>
				s.length === 1 ? `${s}${s}` : s;
			if (hex.length === 3 || hex.length === 4) {
				return [
					parseInt(expand(hex[0]), 16) / 255,
					parseInt(expand(hex[1]), 16) / 255,
					parseInt(expand(hex[2]), 16) / 255,
					hex.length === 4 ? parseInt(expand(hex[3]), 16) / 255 : 1
				];
			}
			if (hex.length === 6 || hex.length === 8) {
				return [
					parseInt(hex.slice(0, 2), 16) / 255,
					parseInt(hex.slice(2, 4), 16) / 255,
					parseInt(hex.slice(4, 6), 16) / 255,
					hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
				];
			}
			return null;
		}
		const fn = raw.match(/^rgba?\(([^)]+)\)$/i)?.[1];
		if (fn) {
			const parts = fn.split(/[\s,/]+/).filter(Boolean);
			if (parts.length >= 3) {
				const channel = (part: string) =>
					part.endsWith('%')
						? Math.max(0, Math.min(1, Number.parseFloat(part) / 100))
						: Math.max(0, Math.min(1, Number.parseFloat(part) / 255));
				const alpha =
					parts[3] === undefined
						? 1
						: parts[3].endsWith('%')
							? Math.max(0, Math.min(1, Number.parseFloat(parts[3]) / 100))
							: Math.max(0, Math.min(1, Number.parseFloat(parts[3])));
				const out: [number, number, number, number] = [
					channel(parts[0]),
					channel(parts[1]),
					channel(parts[2]),
					Number.isFinite(alpha) ? alpha : 1
				];
				return out.every((n) => Number.isFinite(n)) ? out : null;
			}
		}
		if (raw === 'white') return [1, 1, 1, 1];
		if (raw === 'black') return [0, 0, 0, 1];
		if (raw === 'transparent') return [0, 0, 0, 0];
		return null;
	}

	function resolveTintRgba(
		widget: any,
		raw: string | null | undefined
	): [number, number, number, number] | null {
		if (!raw) return null;
		const value = raw.trim();
		if (value.startsWith('var(')) {
			const fg = sampleWidgetColor(widget, [1, 1, 1, 1]);
			const muted = value.includes('muted') || value.includes('secondary');
			return [fg[0], fg[1], fg[2], muted ? Math.min(fg[3], 0.72) : fg[3]];
		}
		return parseTintCss(value);
	}

	function applyTint(cr: any, widget: any, raw: string | null | undefined) {
		const rgba = resolveTintRgba(widget, raw);
		if (!rgba) return;
		try {
			cr.save();
			cr.setOperator((Cairo as any)?.Operator?.ATOP ?? 12);
			cr.setSourceRGBA(rgba[0], rgba[1], rgba[2], rgba[3]);
			cr.paint();
			cr.restore();
		} catch {
			// ignore tint failures; keep original image visible
		}
	}

	const resolvedFile = $derived(file ?? path ?? null);
	const accessibleLabel = $derived(label?.trim() ? label.trim() : undefined);

	let area: any = null;
	let loadedKey = '';
	let requestedKey = '';
	let loadedPixbuf: any = null;
	let loadSeq = 0;
	let activeCancellable: any = null;
	let resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

	function cancelActiveLoad() {
		if (resizeDebounceTimer !== null) {
			clearTimeout(resizeDebounceTimer);
			resizeDebounceTimer = null;
		}
		if (!activeCancellable) return;
		const c = activeCancellable;
		activeCancellable = null;
		try {
			c.cancel?.();
		} catch {
			// ignore
		}
	}

	function quantizeSize(px: number, step: number, maxPx: number): number {
		const clamped = Math.max(step, Math.min(maxPx, Math.round(px)));
		return Math.max(step, Math.round(clamped / step) * step);
	}

	function runAsyncLoad(srcPath: string, targetW: number, targetH: number, blurAmt: number) {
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
		})
			.then((pb) => {
				if (activeCancellable === cancellable) {
					activeCancellable = null;
				}
				if (seq !== loadSeq || !area) return;
				loadedKey = key;
				loadedPixbuf = pb;
				area.queue_draw?.();
			})
			.catch(() => {
				if (activeCancellable === cancellable) {
					activeCancellable = null;
				}
			});
	}

	function triggerAsyncLoad(srcPath: string, targetW: number, targetH: number, blurAmt: number) {
		const key = `${srcPath}@${targetW}x${targetH}@b${blurAmt}`;
		if (key === requestedKey || key === loadedKey) return;
		// Load immediately on initial mount (no pixbuf yet); debounce live window/stack resize storms by 60ms.
		if (!loadedPixbuf || !loadedKey.startsWith(`${srcPath}@`)) {
			runAsyncLoad(srcPath, targetW, targetH, blurAmt);
			return;
		}
		if (resizeDebounceTimer !== null) {
			clearTimeout(resizeDebounceTimer);
		}
		resizeDebounceTimer = setTimeout(() => {
			resizeDebounceTimer = null;
			runAsyncLoad(srcPath, targetW, targetH, blurAmt);
		}, 60);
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
		try {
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
			// When blurred, decode once at compact quantized prop dimensions (<= 240px) so stack/revealer
			// transitions never trigger per-frame glycin decode storms.
			const targetW =
				blur > 0
					? quantizeSize(Math.max(width, 64), 32, 240)
					: quantizeSize(Math.round(w * effScale), 16, 2560);
			const targetH =
				blur > 0
					? quantizeSize(Math.max(height, 64), 32, 240)
					: quantizeSize(Math.round(h * effScale), 16, 2560);

			const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
			const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
			const baseRadius = radius ?? shapeRadius;
			const effectiveRadius =
				corner === 'sharp'
					? 0
					: corner === 'crisp'
						? Math.min(baseRadius, Math.max(2, Math.min(4, shapeRadius)))
						: baseRadius;

			cr.save();
			roundedRect(cr, 0, 0, w, h, effectiveRadius);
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
					applyTint(cr, widget, tint);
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
		} catch (err) {
			console.error('[CoverImage] draw error:', err);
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
			cancelActiveLoad();
			scope.dispose();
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
	let lastTint: string | null = null;

	$effect(() => {
		const src = resolvedFile;
		const w = width;
		const h = height;
		const b = blur;
		const t = tint ?? null;
		void radius;
		void scrim;
		void desktopStyle.themeRevision;
		const sourceChanged =
			src !== lastSrc || w !== lastW || h !== lastH || b !== lastBlur || t !== lastTint;
		lastSrc = src;
		lastW = w;
		lastH = h;
		lastBlur = b;
		lastTint = t;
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
		const widget = area;
		if (!widget) return;
		if (typeof widget.get_mapped === 'function' && !widget.get_mapped()) {
			pendingDraw = true;
			return;
		}
		pendingDraw = false;
		widget.queue_draw?.();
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
