<script lang="ts">
	/**
	 * Theme-Adaptive Hardware GPU Bezier Area Sparkline (`src/ui/components/MiniMetricChart.svelte`).
	 *
	 * - Zero CPU Cairo surfaces: submits native GTK4 `GskPath` + `Gtk.Snapshot` linear gradients
	 *   directly to the GPU scene graph on `<gsk-canvas>`.
	 * - Reads widget foreground & accent colors via `sampleWidgetPalette(widget)` so charts stay crisp
	 *   across dark glass, `paper` light theme, and `high-contrast` AAA.
	 */
	import { desktopStyle, setup, SignalScope } from '#gtk';
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';
	import {
		gskBuildAreaPath,
		gskBuildCirclePath,
		gskBuildPolylinePath,
		gskBuildTopRoundedRectPath,
		gskCreateStroke,
		gskFillLinearGradient,
		gskFillSolid,
		gskRect,
		gskRgba,
		gskStrokeSolid,
		setGskSnapshotFunc
	} from '../lib/gsk.ts';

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

	function snapshotDraw(widget: any, snapshot: any, w: number, h: number): void {
		if (!values || values.length < 2 || w <= 4 || h <= 4 || !snapshot) return;
		const pal = sampleWidgetPalette(widget);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const strokeRgb: Rgb01 = pal.highContrast ? pal.primary : (color ?? pal.secondary);

		const maxVal = maximum > 0 ? maximum : Math.max(1, ...values);
		const n = values.length;
		const padR = 4;
		const padY = 3;
		const usableW = Math.max(2, w - padR);
		const usableH = Math.max(2, h - padY * 2);
		const stepX = usableW / (n - 1);

		const pts: Array<{ x: number; y: number }> = [];
		for (let i = 0; i < n; i++) {
			const v = Math.max(0, Math.min(1, values[i]! / maxVal));
			pts.push({
				x: i * stepX,
				y: h - padY - v * usableH
			});
		}

		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const glowAmt = desktopStyle.getToken<number>('material.glow', 0.25);
		const smooth = corner !== 'sharp' && corner !== 'crisp';

		// Baseline rule
		const baseRgba = gskRgba(fgRgb, pal.highContrast ? 0.35 : pal.isLight ? 0.14 : 0.1);
		const baseRect = gskRect(0, h - 1, w, 1);
		if (baseRgba && baseRect) {
			snapshot.append_color(baseRgba, baseRect);
		}

		// GPU gradient area fill
		const bounds = gskRect(0, 0, w, h);
		const areaPath = gskBuildAreaPath(pts, h, smooth);
		if (areaPath && bounds) {
			gskFillLinearGradient(
				snapshot,
				areaPath,
				0,
				0,
				0,
				h,
				[
					{ offset: 0, rgb: strokeRgb, alpha: pal.highContrast ? 0.32 : pal.isLight ? 0.28 : 0.34 },
					{ offset: 1, rgb: strokeRgb, alpha: 0.02 }
				],
				bounds
			);
		}

		// Crisp curve stroke
		const curvePath = gskBuildPolylinePath(pts, smooth);
		if (curvePath) {
			const stroke = gskCreateStroke(pal.highContrast ? 2.1 : 1.65, { cap: 'round', join: 'round' });
			gskStrokeSolid(snapshot, curvePath, stroke, strokeRgb, pal.highContrast ? 1.0 : 0.96);
		}

		// Live tip indicator
		const last = pts[n - 1]!;
		if (glowAmt > 0.05) {
			const haloPath = gskBuildCirclePath(last.x, last.y, 4.2);
			gskFillSolid(snapshot, haloPath, strokeRgb, 0.28);
		}
		const tipPath =
			corner === 'sharp'
				? gskBuildTopRoundedRectPath(last.x - 2, last.y - 2, 4, 4, 0)
				: gskBuildCirclePath(last.x, last.y, 2.2);
		gskFillSolid(snapshot, tipPath, strokeRgb, 1.0);
	}

	let pendingDraw = false;

	const attach = setup((w: any) => {
		area = w;
		setGskSnapshotFunc(w, snapshotDraw);
		const scope = new SignalScope();
		scope.connect(w, 'map', () => {
			if (pendingDraw) {
				pendingDraw = false;
				w.queue_draw?.();
			}
		});
		return () => {
			scope.dispose();
			setGskSnapshotFunc(w, null);
			if (area === w) area = null;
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

<gsk-canvas
	{@attach attach}
	accessible-role="img"
	aria-label={ariaSummary}
	height-request={height}
	hexpand
/>
