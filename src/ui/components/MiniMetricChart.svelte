<script lang="ts">
	/**
	 * Theme-Adaptive Cairo Bezier Area Sparkline (`src/ui/MiniMetricChart.svelte`).
	 *
	 * - Uses ESM `import Cairo from 'cairo'` (fixing legacy `imports?.cairo`).
	 * - Reads widget foreground & accent colors via `widget.get_color()` so charts stay crisp
	 *   on dark glass, `paper` light theme, and `high-contrast` AAA.
	 */
	import Cairo from 'cairo';
	import { desktopStyle, setup } from '#gtk';
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';

	let {
		values = [],
		maximum = 100,
		color,
		height = 24,
		label = 'Metric trend'
	}: {
		values: number[];
		maximum?: number;
		color?: Rgb01;
		height?: number;
		label?: string;
	} = $props();

	let area: any = null;

	const ariaSummary = $derived.by(() => {
		if (!values || values.length === 0) return label;
		const latest = values[values.length - 1];
		return `${label}: ${Math.round(latest)}${maximum === 100 ? '%' : ''}`;
	});

	function draw(widget: any, cr: any, w: number, h: number) {
		if (!values || values.length < 2 || w <= 4 || h <= 4) return;
		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const [r, g, b] = pal.highContrast ? pal.primary : (color ?? pal.secondary);

		const maxVal = maximum > 0 ? maximum : Math.max(1, ...values);
		const n = values.length;
		const padR = 4;
		const padY = 3;
		const usableW = Math.max(2, w - padR);
		const usableH = Math.max(2, h - padY * 2);
		const stepX = usableW / (n - 1);

		const pts: Array<{ x: number; y: number }> = [];
		for (let i = 0; i < n; i++) {
			const v = Math.max(0, Math.min(1, values[i] / maxVal));
			pts.push({
				x: i * stepX,
				y: h - padY - v * usableH
			});
		}

		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const glowAmt = desktopStyle.getToken<number>('material.glow', 0.25);

		const traceCurve = () => {
			cr.moveTo(pts[0].x, pts[0].y);
			if (corner === 'sharp' || corner === 'crisp') {
				for (let i = 1; i < n; i++) {
					cr.lineTo(pts[i].x, pts[i].y);
				}
			} else {
				for (let i = 0; i < n - 1; i++) {
					const p0 = pts[i];
					const p1 = pts[i + 1];
					const midX = (p0.x + p1.x) * 0.5;
					cr.curveTo(midX, p0.y, midX, p1.y, p1.x, p1.y);
				}
			}
		};

		cr.save();

		// Subtle theme-adaptive baseline sampled from widget.get_color()
		cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.35 : pal.isLight ? 0.14 : 0.1);
		cr.setLineWidth(1);
		cr.moveTo(0, h - 0.5);
		cr.lineTo(w, h - 0.5);
		cr.stroke();

		// Soft vertical gradient fill under smooth curve
		cr.newPath();
		traceCurve();
		cr.lineTo(pts[n - 1].x, h);
		cr.lineTo(pts[0].x, h);
		cr.closePath();
		try {
			const grad = new Cairo.LinearGradient(0, 0, 0, h);
			grad.addColorStopRGBA(0, r, g, b, pal.highContrast ? 0.32 : pal.isLight ? 0.28 : 0.34);
			grad.addColorStopRGBA(1, r, g, b, 0.02);
			cr.setSource(grad);
		} catch {
			cr.setSourceRGBA(r, g, b, 0.22);
		}
		cr.fill();

		// Crisp smooth Bezier top stroke
		cr.newPath();
		traceCurve();
		cr.setSourceRGBA(r, g, b, pal.highContrast ? 1.0 : 0.96);
		cr.setLineWidth(pal.highContrast ? 2.1 : 1.65);
		cr.stroke();

		// Live tip dot at latest sample
		const last = pts[n - 1];
		if (glowAmt > 0.05) {
			cr.newSubPath();
			cr.arc(last.x, last.y, 4.2, 0, Math.PI * 2);
			cr.setSourceRGBA(r, g, b, 0.28);
			cr.fill();
		}

		cr.newSubPath();
		if (corner === 'sharp') {
			cr.rectangle(last.x - 2, last.y - 2, 4, 4);
		} else {
			cr.arc(last.x, last.y, 2.2, 0, Math.PI * 2);
		}
		cr.setSourceRGBA(r, g, b, 1.0);
		cr.fill();

		cr.restore();
	}

	let pendingDraw = false;

	const attach = setup((w: any) => {
		area = w;
		w.set_draw_func?.(draw);
		const mapId =
			typeof w.connect === 'function'
				? w.connect('map', () => {
						if (pendingDraw) {
							pendingDraw = false;
							w.queue_draw?.();
						}
					})
				: 0;
		return () => {
			if (mapId && typeof w.disconnect === 'function') {
				try {
					w.disconnect(mapId);
				} catch {
					// ignore destroyed widget
				}
			}
			w.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void values;
		void maximum;
		void color;
		void desktopStyle.themeRevision;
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
	{@attach attach}
	accessible-role="img"
	aria-label={ariaSummary}
	height-request={height}
	hexpand
/>
