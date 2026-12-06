<script lang="ts">
	/**
	 * Theme-Adaptive Cairo Area Sparkline Primitive (`src/kit/KitSparkline.svelte`).
	 * Smooth Bezier curves (or crisp sharp segments under brutalist theme) + live tip readout.
	 */
	import Cairo from 'cairo';
	import { setup } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette, type Rgb01 } from '#ui/theme';

	let {
		values = [],
		maximum = 100,
		height = 48,
		color,
		label = 'Trend',
		unit = '%'
	}: {
		values: number[];
		maximum?: number;
		height?: number;
		color?: Rgb01;
		label?: string;
		unit?: string;
	} = $props();

	let area: any = null;

	const latestVal = $derived(values.length > 0 ? Math.round(values[values.length - 1]) : 0);

	function drawSpark(w: any, cr: any, width: number, h: number): void {
		if (!values || values.length < 2 || width <= 8 || h <= 8) return;
		const pal = sampleWidgetPalette(w);
		const [fgR, fgG, fgB] = pal.fg;
		const [r, g, b] = pal.highContrast ? pal.primary : (color ?? pal.secondary);
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');

		const maxVal = maximum > 0 ? maximum : Math.max(1, ...values);
		const padR = 5;
		const padY = 4;
		const usableW = Math.max(4, width - padR);
		const usableH = Math.max(4, h - padY * 2);
		const stepX = usableW / (values.length - 1);

		const pts = values.map((v, i) => ({
			x: i * stepX,
			y: h - padY - Math.max(0, Math.min(1, v / maxVal)) * usableH
		}));

		const traceCurve = () => {
			cr.moveTo(pts[0].x, pts[0].y);
			if (corner === 'sharp' || corner === 'crisp') {
				for (let i = 1; i < pts.length; i++) {
					cr.lineTo(pts[i].x, pts[i].y);
				}
			} else {
				for (let i = 0; i < pts.length - 1; i++) {
					const p0 = pts[i];
					const p1 = pts[i + 1];
					const mx = (p0.x + p1.x) * 0.5;
					cr.curveTo(mx, p0.y, mx, p1.y, p1.x, p1.y);
				}
			}
		};

		cr.save();

		// Reference gridlines
		cr.setSourceRGBA(fgR, fgG, fgB, 0.08);
		cr.setLineWidth(1);
		cr.moveTo(0, h * 0.5);
		cr.lineTo(width, h * 0.5);
		cr.moveTo(0, h - 0.5);
		cr.lineTo(width, h - 0.5);
		cr.stroke();

		// Gradient area fill
		cr.newPath();
		traceCurve();
		cr.lineTo(pts[pts.length - 1].x, h);
		cr.lineTo(pts[0].x, h);
		cr.closePath();
		const grad = new Cairo.LinearGradient(0, 0, 0, h);
		grad.addColorStopRGBA(0, r, g, b, pal.isLight ? 0.28 : 0.34);
		grad.addColorStopRGBA(1, r, g, b, 0.02);
		cr.setSource(grad);
		cr.fill();

		// Stroke line
		cr.newPath();
		traceCurve();
		cr.setSourceRGBA(r, g, b, 0.96);
		cr.setLineWidth(1.8);
		cr.stroke();

		// Tip glow + dot
		const last = pts[pts.length - 1];
		cr.newSubPath();
		cr.arc(last.x, last.y, 4.5, 0, Math.PI * 2);
		cr.setSourceRGBA(r, g, b, 0.28);
		cr.fill();

		cr.newSubPath();
		cr.arc(last.x, last.y, 2.2, 0, Math.PI * 2);
		cr.setSourceRGBA(r, g, b, 1);
		cr.fill();
		cr.restore();
	}

	function attachCanvas() {
		return setup((w: any) => {
			area = w;
			w.set_draw_func?.((widget: any, cr: any, width: number, h: number) => {
				drawSpark(widget, cr, width, h);
			});
			return () => {
				if (area === w) area = null;
			};
		});
	}

	$effect(() => {
		void values;
		area?.queue_draw?.();
	});
</script>

<box orientation="vertical" spacing={4} hexpand={true} class="kit-surface">
	<box orientation="horizontal" spacing={8} valign="center">
		<label {label} class="kit-row-title" xalign={0} hexpand={true} ellipsize="end" />
		<label label="{latestVal}{unit}" class="kit-mono kit-muted" />
	</box>
	<drawingarea
		height-request={height}
		hexpand={true}
		accessible-role="img"
		aria-label="{label}: {latestVal}{unit}"
		{@attach attachCanvas()}
	/>
</box>
