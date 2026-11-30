<script lang="ts">
	/**
	 * Smooth Cairo Bezier Area Sparkline with vertical alpha gradient & glowing live tip dot.
	 */
	import { setup } from 'svelte-gjs';

	let {
		values = [],
		maximum = 100,
		color = [0.73, 0.82, 0.9] as [number, number, number],
		height = 24
	}: {
		values: number[];
		maximum?: number;
		color?: [number, number, number];
		height?: number;
	} = $props();

	let area: any = null;

	function draw(_w: any, cr: any, w: number, h: number) {
		if (!values || values.length < 2 || w <= 4 || h <= 4) return;
		const cairo = (globalThis as any).imports?.cairo;
		const maxVal = maximum > 0 ? maximum : Math.max(1, ...values);
		const n = values.length;
		const padR = 4;
		const padY = 3;
		const usableW = Math.max(2, w - padR);
		const usableH = Math.max(2, h - padY * 2);
		const stepX = usableW / (n - 1);
		const [r, g, b] = color;

		const pts: Array<{ x: number; y: number }> = [];
		for (let i = 0; i < n; i++) {
			const v = Math.max(0, Math.min(1, values[i] / maxVal));
			pts.push({
				x: i * stepX,
				y: h - padY - v * usableH
			});
		}

		const traceCurve = () => {
			cr.moveTo(pts[0].x, pts[0].y);
			for (let i = 0; i < n - 1; i++) {
				const p0 = pts[i];
				const p1 = pts[i + 1];
				const midX = (p0.x + p1.x) * 0.5;
				cr.curveTo(midX, p0.y, midX, p1.y, p1.x, p1.y);
			}
		};

		cr.save();

		// Soft vertical gradient fill under smooth curve
		cr.newPath();
		traceCurve();
		cr.lineTo(pts[n - 1].x, h);
		cr.lineTo(pts[0].x, h);
		cr.closePath();
		if (cairo?.LinearGradient) {
			const grad = new cairo.LinearGradient(0, 0, 0, h);
			grad.addColorStopRGBA(0, r, g, b, 0.34);
			grad.addColorStopRGBA(1, r, g, b, 0.02);
			cr.setSource(grad);
		} else {
			cr.setSourceRGBA(r, g, b, 0.22);
		}
		cr.fill();

		// Crisp smooth Bezier top stroke
		cr.newPath();
		traceCurve();
		cr.setSourceRGBA(r, g, b, 0.94);
		cr.setLineWidth(1.65);
		cr.stroke();

		// Glowing live tip dot at latest sample
		const last = pts[n - 1];
		cr.newSubPath();
		cr.arc(last.x, last.y, 4.2, 0, Math.PI * 2);
		cr.setSourceRGBA(r, g, b, 0.28);
		cr.fill();

		cr.newSubPath();
		cr.arc(last.x, last.y, 2.1, 0, Math.PI * 2);
		cr.setSourceRGBA(r, g, b, 1.0);
		cr.fill();

		cr.restore();
	}

	const attach = setup((w: any) => {
		area = w;
		w.set_draw_func?.(draw);
		return () => {
			w.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void values;
		void maximum;
		void color;
		area?.queue_draw?.();
	});
</script>

<drawingarea {@attach attach} height-request={height} hexpand />
