<script lang="ts">
	/**
	 * Reusable Hardware GPU Bar Chart (`src/ui/components/GpuBarChart.svelte`).
	 *
	 * - Submits GPU-accelerated `GskPath` bars, gridlines, dashed goal thresholds, and
	 *   Pango glyph-atlas axis labels via `<gsk-canvas>`.
	 * - Supports pointer hover + touch tap/drag inspection; sleeps at 0 Hz when idle.
	 */
	import { sampleWidgetPalette, type Rgb01, type SampledWidgetPalette } from '../lib/cairo-colors.ts';
	import { dragGesture } from '../lib/gestures.ts';
	import {
		gskBuildPolylinePath,
		gskBuildTopRoundedRectPath,
		gskCreateStroke,
		gskDrawText,
		gskFillSolid,
		gskMeasureText,
		gskRect,
		gskRgba,
		gskStrokeSolid,
		setGskSnapshotFunc,
		type GpuBarChartItem,
		type GpuBarTone
	} from '../lib/gsk.ts';
	import { setup } from '../lib/surface.ts';
	import { desktopStyle } from '../lib/theme.ts';

	let {
		bars = [],
		goalValue = 0,
		goalLabel = 'Goal',
		height = 118,
		minBaseline = 1,
		roundUnit = 1,
		formatAxisValue = (v: number) => String(Math.round(v)),
		ariaLabel = 'Bar chart',
		hoverIndex,
		onhover,
		onselect
	}: {
		bars: readonly GpuBarChartItem[];
		goalValue?: number;
		goalLabel?: string;
		height?: number;
		minBaseline?: number;
		roundUnit?: number;
		formatAxisValue?: (v: number) => string;
		ariaLabel?: string;
		hoverIndex?: number | null;
		onhover?: (index: number | null) => void;
		onselect?: (index: number) => void;
	} = $props();

	const PAD_L = 6;
	const PAD_R = 38;
	const PAD_T = 10;
	const PAD_B = 20;

	let area: any = null;
	let internalHover = $state<number | null>(null);
	let pinnedTouch = false;
	let isTouchDragging = false;
	let dragMoved = false;
	let dragStartX = 0;

	const activeHoverIndex = $derived(hoverIndex !== undefined ? hoverIndex : internalHover);

	function resolveToneRgb(tone: GpuBarTone | undefined, pal: SampledWidgetPalette): Rgb01 {
		if (tone === 'error') return pal.error;
		if (tone === 'warn') return pal.warning;
		if (tone === 'success') return pal.success;
		if (tone === 'secondary') return pal.secondary;
		return pal.primary;
	}

	function barIndexAtX(x: number, width: number): number | null {
		if (bars.length === 0 || width <= PAD_L + PAD_R) return null;
		const plotW = width - PAD_L - PAD_R;
		if (x < PAD_L || x > PAD_L + plotW) return null;
		const idx = Math.floor(((x - PAD_L) / plotW) * bars.length);
		return idx >= 0 && idx < bars.length ? idx : null;
	}

	function emitHover(nextIdx: number | null): void {
		if (internalHover !== nextIdx) {
			internalHover = nextIdx;
		}
		if (nextIdx !== activeHoverIndex || onhover) {
			onhover?.(nextIdx);
		}
		area?.queue_draw?.();
	}

	function inspectAtX(x: number): void {
		const width = Number(area?.get_width?.() ?? 0);
		if (width <= 0) return;
		const nextIdx = barIndexAtX(x, width);
		if (nextIdx !== activeHoverIndex) {
			emitHover(nextIdx);
		}
	}

	function snapshotDraw(widget: any, snapshot: any, w: number, h: number): void {
		if (!snapshot || w <= PAD_L + PAD_R + 12 || h <= PAD_T + PAD_B + 12 || bars.length === 0) {
			return;
		}

		const pal = sampleWidgetPalette(widget);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const plotW = w - PAD_L - PAD_R;
		const plotH = h - PAD_T - PAD_B;
		const plotBottom = PAD_T + plotH;

		let maxVal = 0;
		for (const bar of bars) {
			if (bar.value > maxVal) maxVal = bar.value;
		}
		const goal = goalValue > 0 ? goalValue : 0;
		const rawScale = Math.max(minBaseline, maxVal * 1.15, goal > 0 ? goal * 1.12 : 0);
		const unit = Math.max(1e-6, roundUnit);
		const scaleMax = Math.ceil(rawScale / unit) * unit;

		// Horizontal grid lines + right Y labels
		const gridAlpha = pal.highContrast ? 0.34 : pal.isLight ? 0.14 : 0.1;
		const gridRgba = gskRgba(fgRgb, gridAlpha);
		for (const lvl of [0, 0.5, 1]) {
			const gy = Math.round(plotBottom - lvl * plotH);
			const lineRect = gskRect(PAD_L, gy, plotW, 1);
			if (gridRgba && lineRect) {
				snapshot.append_color(gridRgba, lineRect);
			}
			if (lvl > 0) {
				const lbl = formatAxisValue(scaleMax * lvl);
				const m = gskMeasureText(widget, lbl, { sizePx: 10 });
				gskDrawText(widget, snapshot, lbl, PAD_L + plotW + 6, Math.max(0, gy - m.height * 0.5), {
					sizePx: 10,
					rgb: fgRgb,
					alpha: pal.highContrast ? 0.9 : 0.58,
					align: 'left'
				});
			}
		}

		// Bars
		const slotW = plotW / bars.length;
		const barPad = bars.length > 12 ? Math.max(1.5, slotW * 0.22) : Math.max(4, slotW * 0.26);
		const barW = Math.max(3, slotW - barPad);
		const cornerStyle = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const sharpCorners = cornerStyle === 'sharp' || cornerStyle === 'crisp';

		for (let i = 0; i < bars.length; i++) {
			const bar = bars[i]!;
			const bx = PAD_L + i * slotW + barPad * 0.5;
			const isHovered = activeHoverIndex === i;

			if (bar.value <= 0) {
				const emptyRgba = gskRgba(fgRgb, isHovered ? 0.28 : 0.1);
				const emptyRect = gskRect(bx, plotBottom - 2, barW, 2);
				if (emptyRgba && emptyRect) {
					snapshot.append_color(emptyRgba, emptyRect);
				}
			} else {
				const frac = Math.max(0, Math.min(1, bar.value / scaleMax));
				const bh = Math.max(4, frac * plotH);
				const by = plotBottom - bh;
				const defaultTone: GpuBarTone = isHovered || bar.isCurrent ? 'secondary' : 'primary';
				const barRgb = resolveToneRgb(bar.tone ?? defaultTone, pal);
				const alpha = isHovered ? 0.98 : bar.isCurrent ? 0.9 : 0.72;
				const radius = sharpCorners ? 0 : Math.min(4, barW * 0.35, bh);

				const path = gskBuildTopRoundedRectPath(bx, by, barW, bh, radius);
				gskFillSolid(snapshot, path, barRgb, alpha);

				if (path && (isHovered || (pal.highContrast && bar.tone === 'error'))) {
					const outline = gskCreateStroke(1);
					gskStrokeSolid(snapshot, path, outline, fgRgb, isHovered ? 0.65 : 0.5);
				}
			}

			if (bar.label) {
				const cx = PAD_L + i * slotW + slotW * 0.5;
				gskDrawText(widget, snapshot, bar.label, cx, plotBottom + 5, {
					sizePx: 10,
					weight: bar.isCurrent ? 'semibold' : 'normal',
					rgb: bar.isCurrent ? pal.primary : fgRgb,
					alpha: bar.isCurrent ? 0.95 : pal.highContrast ? 0.88 : 0.6,
					align: 'center'
				});
			}
		}

		// Dashed goal line
		if (goal > 0) {
			const goalY = Math.round(plotBottom - Math.min(1, goal / scaleMax) * plotH) + 0.5;
			const goalPath = gskBuildPolylinePath(
				[
					{ x: PAD_L, y: goalY },
					{ x: PAD_L + plotW, y: goalY }
				],
				false
			);
			const dashStroke = gskCreateStroke(1.25, { dash: [5, 4] });
			gskStrokeSolid(snapshot, goalPath, dashStroke, pal.warning, 0.85);
			if (goalLabel) {
				gskDrawText(widget, snapshot, goalLabel, PAD_L + 3, Math.max(0, goalY - 12), {
					sizePx: 10,
					weight: 'semibold',
					rgb: pal.warning,
					alpha: 0.95,
					align: 'left'
				});
			}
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
			dragMoved = false;
			pinnedTouch = true;
			dragStartX = x;
			inspectAtX(x);
		},
		onMove: (dx) => {
			if (!isTouchDragging) return;
			if (Math.abs(dx) > 6) dragMoved = true;
			inspectAtX(dragStartX + dx);
		},
		onEnd: (dx) => {
			if (!isTouchDragging) return;
			const wasClick = !dragMoved && Math.abs(dx) <= 6;
			isTouchDragging = false;
			dragMoved = false;
			inspectAtX(dragStartX + dx);
			if (wasClick && onselect) {
				const width = Number(area?.get_width?.() ?? 0);
				if (width > 0) {
					const idx = barIndexAtX(dragStartX + dx, width);
					if (idx !== null) onselect(idx);
				}
			}
		}
	});

	$effect(() => {
		void bars;
		void goalValue;
		void activeHoverIndex;
		void desktopStyle.themeRevision;
		area?.queue_draw?.();
	});
</script>

<gsk-canvas
	{@attach attachCanvas}
	{@attach attachDrag}
	onpointermove={(e) => {
		if (isTouchDragging) return;
		pinnedTouch = false;
		inspectAtX(e.offsetX);
	}}
	onpointerleave={() => {
		if (!pinnedTouch && activeHoverIndex !== null) {
			emitHover(null);
		}
	}}
	onpointerdown={(e) => {
		if (e.button !== 0) return;
		pinnedTouch = true;
		inspectAtX(e.offsetX);
	}}
	onpointercancel={() => {
		isTouchDragging = false;
		pinnedTouch = false;
		emitHover(null);
	}}
	accessible-role="img"
	aria-label={ariaLabel}
	hexpand
	height-request={height}
	cursor="pointer"
/>
