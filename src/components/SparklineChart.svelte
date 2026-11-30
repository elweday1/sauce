<script lang="ts">
	/**
	 * Live Cairo Dual-Series Sparkline Chart (RAM% + CPU%) with smooth cubic-bezier curves,
	 * vertical translucent gradient fills, crisp scale labels, and glowing active tip markers.
	 */
	import Cairo from 'cairo';
	import { setup } from 'svelte-gjs';
	import { hexToRgb } from 'svelte-gjs/theme';
	import { themeService } from '../services/theme.svelte.ts';

	let {
		ramHistory = [],
		cpuHistory = []
	}: {
		ramHistory: number[];
		cpuHistory: number[];
	} = $props();

	let area: any = null;

	function plotSeries(
		cr: any,
		data: number[],
		width: number,
		height: number,
		color: [number, number, number],
		fillAlphaTop: number
	) {
		if (data.length < 2) return;
		const padLeft = 4;
		const padRight = 28;
		const padY = 8;
		const plotW = Math.max(10, width - padLeft - padRight);
		const plotH = Math.max(10, height - padY * 2);
		const stepX = plotW / (data.length - 1);

		const pts: Array<[number, number]> = data.map((v, idx) => [
			padLeft + idx * stepX,
			padY + plotH * (1 - Math.max(0, Math.min(100, v)) / 100)
		]);

		const traceCurve = () => {
			cr.moveTo(pts[0][0], pts[0][1]);
			for (let i = 0; i < pts.length - 1; i++) {
				const [x0, y0] = pts[i];
				const [x1, y1] = pts[i + 1];
				const mx = (x0 + x1) / 2;
				cr.curveTo(mx, y0, mx, y1, x1, y1);
			}
		};

		// Area fill beneath curve
		cr.save();
		traceCurve();
		cr.lineTo(pts[pts.length - 1][0], height);
		cr.lineTo(pts[0][0], height);
		cr.closePath();

		try {
			const grad = new Cairo.LinearGradient(0, padY, 0, height);
			grad.addColorStopRGBA(0, color[0], color[1], color[2], fillAlphaTop);
			grad.addColorStopRGBA(1, color[0], color[1], color[2], 0.02);
			cr.setSource(grad);
		} catch {
			cr.setSourceRGBA(color[0], color[1], color[2], fillAlphaTop * 0.5);
		}
		cr.fill();
		cr.restore();

		// Smooth anti-aliased stroke
		cr.save();
		traceCurve();
		cr.setSourceRGBA(color[0], color[1], color[2], 0.96);
		cr.setLineWidth(2.0);
		cr.setLineCap(1);
		cr.setLineJoin(1);
		cr.stroke();
		cr.restore();

		// Glowing active tip dot on latest sample
		const [lx, ly] = pts[pts.length - 1];
		cr.save();
		cr.arc(lx, ly, 4.8, 0, Math.PI * 2);
		cr.setSourceRGBA(color[0], color[1], color[2], 0.28);
		cr.fill();
		cr.arc(lx, ly, 2.4, 0, Math.PI * 2);
		cr.setSourceRGBA(color[0], color[1], color[2], 1.0);
		cr.fill();
		cr.restore();
	}

	function draw(_w: any, cr: any, width: number, height: number) {
		const padY = 8;
		const plotH = Math.max(10, height - padY * 2);

		// Subtle horizontal reference gridlines + scale labels (100%, 50%)
		cr.save();
		cr.setLineWidth(0.75);
		cr.selectFontFace('Adwaita Mono', 0, 0);
		cr.setFontSize(8.5);
		const light = themeService.isLight;
		const pal = themeService.config.palette;
		const pRgb = hexToRgb(pal.primary);
		const sRgb = hexToRgb(pal.secondary);
		for (const pct of [100, 50]) {
			const y = Math.round(padY + plotH * (1 - pct / 100)) + 0.5;
			cr.setSourceRGBA(light ? 0 : 1, light ? 0 : 1, light ? 0 : 1, light ? 0.08 : 0.065);
			cr.moveTo(4, y);
			cr.lineTo(width - 28, y);
			cr.stroke();

			cr.setSourceRGBA(light ? 0.1 : 1, light ? 0.1 : 1, light ? 0.1 : 1, light ? 0.45 : 0.28);
			cr.moveTo(width - 24, y + 3);
			cr.showText(`${pct}%`);
		}
		cr.restore();

		plotSeries(cr, cpuHistory, width, height, [pRgb.r / 255, pRgb.g / 255, pRgb.b / 255], 0.26);
		plotSeries(cr, ramHistory, width, height, [sRgb.r / 255, sRgb.g / 255, sRgb.b / 255], 0.36);
	}

	const attachDraw = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		return () => {
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void ramHistory.length;
		void ramHistory[ramHistory.length - 1];
		void cpuHistory[cpuHistory.length - 1];
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachDraw}
	class="dms-sparkline"
	width-request={276}
	height-request={76}
	hexpand
/>
