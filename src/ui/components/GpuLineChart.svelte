<script lang="ts">
	/**
	 * Reusable Hardware GPU Multi-Segment Line Chart (`src/ui/components/GpuLineChart.svelte`).
	 *
	 * - Submits native GPU `GskPath` area gradients, dashed/solid polylines, colorblind-distinct
	 *   point markers (`circle`, `diamond`, `triangle`), and Pango axis labels via `<gsk-canvas>`.
	 * - Supports mouse hover + touch tap/drag inspection; emits normalized X `[0..1]`.
	 */
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';
	import { dragGesture } from '../lib/gestures.ts';
	import {
		gskBuildAreaPath,
		gskBuildCirclePath,
		gskBuildMarkerPath,
		gskBuildPolylinePath,
		gskCreateStroke,
		gskDrawText,
		gskFillLinearGradient,
		gskFillSolid,
		gskMeasureText,
		gskRect,
		gskRgba,
		gskStrokeSolid,
		setGskSnapshotFunc,
		type GpuLineChartHoverPoint,
		type GpuLineChartSegment,
		type GpuLineChartTick
	} from '../lib/gsk.ts';
	import { setup } from '../lib/surface.ts';
	import { desktopStyle } from '../lib/theme.ts';

	let {
		segments = [],
		xMin = 0,
		xMax = 1,
		yMin = 0,
		yMax = 100,
		yTicks = [],
		xTicks = [],
		thresholdY,
		thresholdColor,
		hoverPoint = null,
		height = 92,
		ariaLabel = 'Line chart',
		oninspect,
		onclear
	}: {
		segments: readonly GpuLineChartSegment[];
		xMin: number;
		xMax: number;
		yMin?: number;
		yMax?: number;
		yTicks?: readonly GpuLineChartTick[];
		xTicks?: readonly GpuLineChartTick[];
		thresholdY?: number;
		thresholdColor?: Rgb01;
		hoverPoint?: GpuLineChartHoverPoint | null;
		height?: number;
		ariaLabel?: string;
		oninspect?: (normX: number) => void;
		onclear?: () => void;
	} = $props();

	const PAD_L = 4;
	const PAD_R = 32;
	const PAD_T = 10;
	const PAD_B = 18;

	let area: any = null;
	let lastMouseX = -1;
	let dragStartX = 0;
	let isTouchDragging = false;
	let pinnedTouchPoint = false;

	function emitInspect(pixelX: number): void {
		const w = Number(area?.get_width?.() ?? 0);
		if (w <= PAD_L + PAD_R) return;
		const chartW = Math.max(20, w - PAD_L - PAD_R);
		const normX = Math.max(0, Math.min(1, (pixelX - PAD_L) / chartW));
		oninspect?.(normX);
	}

	function snapshotDraw(widget: any, snapshot: any, width: number, h: number): void {
		if (!snapshot || width <= PAD_L + PAD_R + 12 || h <= PAD_T + PAD_B + 12) return;

		const chartW = Math.max(20, width - PAD_L - PAD_R);
		const chartH = Math.max(20, h - PAD_T - PAD_B);
		const xSpan = Math.max(1e-6, xMax - xMin);
		const ySpan = Math.max(1e-6, yMax - yMin);

		const toX = (xv: number) => PAD_L + ((xv - xMin) / xSpan) * chartW;
		const toY = (yv: number) => PAD_T + (1 - Math.max(0, Math.min(1, (yv - yMin) / ySpan))) * chartH;

		const pal = sampleWidgetPalette(widget);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const monoFont = desktopStyle.getToken<string>('typography.mono', 'Adwaita Mono');

		const gridAlpha = pal.highContrast ? 0.32 : pal.isLight ? 0.14 : 0.1;
		const labelAlpha = pal.highContrast ? 0.95 : pal.isLight ? 0.78 : 0.68;
		const gridRgba = gskRgba(fgRgb, gridAlpha);

		// Horizontal grid lines + right Y labels
		for (const tick of yTicks) {
			const gy = Math.round(toY(tick.value));
			const gridRect = gskRect(PAD_L, gy, chartW, 1);
			if (gridRgba && gridRect) {
				snapshot.append_color(gridRgba, gridRect);
			}
			const m = gskMeasureText(widget, tick.label, { family: monoFont, sizePx: 10 });
			gskDrawText(widget, snapshot, tick.label, PAD_L + chartW + 5, gy - m.height * 0.5, {
				family: monoFont,
				sizePx: 10,
				rgb: fgRgb,
				alpha: labelAlpha,
				align: 'left'
			});
		}

		// Threshold line (e.g., low threshold)
		if (thresholdY !== undefined && Number.isFinite(thresholdY)) {
			const ty = toY(thresholdY);
			const tRgb: Rgb01 = thresholdColor ?? pal.error;
			const tPath = gskBuildPolylinePath(
				[
					{ x: PAD_L, y: ty },
					{ x: PAD_L + chartW, y: ty }
				],
				false
			);
			const tStroke = gskCreateStroke(pal.highContrast ? 1.4 : 1.1, { dash: [4, 4] });
			gskStrokeSolid(snapshot, tPath, tStroke, tRgb, pal.highContrast ? 0.8 : 0.45);
		}

		// Bottom X-axis ticks + labels
		for (const tick of xTicks) {
			const gx = Math.round(toX(tick.value));
			if (gx < PAD_L - 2 || gx > PAD_L + chartW + 2) continue;
			const tickRect = gskRect(gx, PAD_T + chartH, 1, 3);
			if (gridRgba && tickRect) {
				snapshot.append_color(gridRgba, tickRect);
			}
			gskDrawText(widget, snapshot, tick.label, gx, PAD_T + chartH + 4, {
				family: monoFont,
				sizePx: 9.5,
				rgb: fgRgb,
				alpha: labelAlpha,
				align: 'center'
			});
		}

		// Segments (area fill + distinct dash strokes + boundary markers)
		const lineW = pal.highContrast ? 2.6 : 2.1;
		const fullBounds = gskRect(PAD_L, PAD_T, chartW, chartH);

		for (const seg of segments) {
			if (seg.points.length === 0) continue;
			const screenPts = seg.points.map((pt) => ({
				x: Math.max(PAD_L, Math.min(PAD_L + chartW, toX(pt.x))),
				y: toY(pt.y)
			}));

			if (screenPts.length >= 2) {
				if (seg.areaFill !== false) {
					const areaPath = gskBuildAreaPath(screenPts, PAD_T + chartH, false);
					if (areaPath && fullBounds) {
						gskFillLinearGradient(
							snapshot,
							areaPath,
							0,
							PAD_T,
							0,
							PAD_T + chartH,
							[
								{ offset: 0, rgb: seg.color, alpha: pal.isLight ? 0.18 : 0.24 },
								{ offset: 1, rgb: seg.color, alpha: 0.02 }
							],
							fullBounds
						);
					}
				}

				const linePath = gskBuildPolylinePath(screenPts, false);
				const stroke = gskCreateStroke(seg.lineWidth ?? lineW, {
					cap: 'round',
					join: 'round',
					dash: seg.dash
				});
				gskStrokeSolid(
					snapshot,
					linePath,
					stroke,
					seg.color,
					seg.opacity ?? (pal.highContrast ? 1.0 : 0.94)
				);

				if (seg.markerShape) {
					const markerR = pal.diffNoColor || pal.highContrast ? 3.2 : 2.5;
					let lastMarkerX = -999;
					for (let i = 0; i < screenPts.length; i++) {
						const pt = screenPts[i]!;
						if (pt.x - lastMarkerX >= 34 || i === 0 || i === screenPts.length - 1) {
							gskFillSolid(
								snapshot,
								gskBuildMarkerPath(pt.x, pt.y, markerR, seg.markerShape),
								seg.color,
								0.96
							);
							lastMarkerX = pt.x;
						}
					}
				}
			} else if (seg.markerShape) {
				const only = screenPts[0]!;
				gskFillSolid(
					snapshot,
					gskBuildMarkerPath(only.x, only.y, 3.2, seg.markerShape),
					seg.color,
					0.98
				);
			}
		}

		// Hover / drag inspection crosshair
		if (hoverPoint) {
			const hx = Math.max(PAD_L, Math.min(PAD_L + chartW, toX(hoverPoint.x)));
			const hy = toY(hoverPoint.y);
			const crossRgba = gskRgba(fgRgb, pal.highContrast ? 0.72 : 0.34);
			const crossRect = gskRect(Math.round(hx), PAD_T, 1, chartH);
			if (crossRgba && crossRect) {
				snapshot.append_color(crossRgba, crossRect);
			}

			const haloPath = gskBuildCirclePath(hx, hy, 5.5);
			gskFillSolid(snapshot, haloPath, hoverPoint.color, 0.24);
			const dotPath = gskBuildMarkerPath(hx, hy, 4.2, hoverPoint.markerShape ?? 'circle');
			gskFillSolid(snapshot, dotPath, hoverPoint.color, 1.0);
			const ringStroke = gskCreateStroke(1.3);
			gskStrokeSolid(snapshot, dotPath, ringStroke, pal.isLight ? [1, 1, 1] : [0, 0, 0], 0.9);
		}
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		setGskSnapshotFunc(widget, snapshotDraw);
		return () => {
			setGskSnapshotFunc(widget, null);
			if (area === widget) area = null;
		};
	});

	const attachDrag = dragGesture({
		button: 1,
		onStart: (x) => {
			isTouchDragging = true;
			pinnedTouchPoint = true;
			dragStartX = x;
			emitInspect(x);
		},
		onMove: (dx) => {
			if (!isTouchDragging) return;
			emitInspect(dragStartX + dx);
		},
		onEnd: (dx) => {
			if (!isTouchDragging) return;
			isTouchDragging = false;
			emitInspect(dragStartX + dx);
		}
	});

	$effect(() => {
		void segments;
		void xMin;
		void xMax;
		void yMin;
		void yMax;
		void thresholdY;
		void hoverPoint;
		void desktopStyle.themeRevision;
		area?.queue_draw?.();
	});
</script>

<gsk-canvas
	{@attach attachCanvas}
	{@attach attachDrag}
	onpointermove={(e) => {
		if (isTouchDragging) return;
		const x = e.offsetX;
		if (Math.abs(x - lastMouseX) < 1.0) return;
		lastMouseX = x;
		pinnedTouchPoint = false;
		emitInspect(x);
	}}
	onpointerleave={() => {
		lastMouseX = -1;
		if (!pinnedTouchPoint) {
			onclear?.();
		}
	}}
	onpointerdown={(e) => {
		if (e.button !== 0) return;
		pinnedTouchPoint = true;
		emitInspect(e.offsetX);
	}}
	onpointercancel={() => {
		isTouchDragging = false;
		pinnedTouchPoint = false;
		onclear?.();
	}}
	accessible-role="img"
	aria-label={ariaLabel}
	hexpand
	height-request={height}
	cursor="pointer"
/>
