import {
	clearGskSnapshotFunc,
	createGskCanvasWidget,
	getGI,
	gskBuildArcPath,
	gskBuildAreaPath,
	gskBuildCirclePath,
	gskBuildMarkerPath,
	gskBuildPolylinePath,
	gskBuildRoundedRectPath,
	gskBuildSquirclePath,
	gskBuildTopRoundedRectPath,
	gskCreateStroke,
	gskCreateTextLayout,
	gskDrawText,
	gskFillLinearGradient,
	gskFillRoundedRect,
	gskFillSolid,
	gskMeasureText,
	gskPoint,
	gskRect,
	gskRgba,
	gskStrokeLinearGradient,
	gskStrokeSolid,
	gskWithHorizontalFadeMask,
	setGskSnapshotFunc,
	setup,
	SignalScope,
	type GskColorStopSpec,
	type GskRgb01,
	type GskSnapshotCallback,
	type GskStrokeOptions,
	type GskTextLayoutHandle,
	type GskTextOptions
} from '#gtk';
import {
	sampleWidgetPalette,
	type Rgb01,
	type SampledWidgetPalette
} from './cairo-colors.ts';

export {
	clearGskSnapshotFunc,
	createGskCanvasWidget,
	gskBuildArcPath,
	gskBuildAreaPath,
	gskBuildCirclePath,
	gskBuildMarkerPath,
	gskBuildPolylinePath,
	gskBuildRoundedRectPath,
	gskBuildSquirclePath,
	gskBuildTopRoundedRectPath,
	gskCreateStroke,
	gskCreateTextLayout,
	gskDrawText,
	gskFillLinearGradient,
	gskFillRoundedRect,
	gskFillSolid,
	gskMeasureText,
	gskPoint,
	gskRect,
	gskRgba,
	gskStrokeLinearGradient,
	gskStrokeSolid,
	gskWithHorizontalFadeMask,
	setGskSnapshotFunc,
	type GskColorStopSpec,
	type GskRgb01,
	type GskSnapshotCallback,
	type GskStrokeOptions,
	type GskTextLayoutHandle,
	type GskTextOptions,
	type Rgb01
};

export type GpuBarTone = 'primary' | 'secondary' | 'warn' | 'error' | 'success';

export interface GpuBarChartItem {
	readonly index: number;
	readonly label: string;
	readonly value: number;
	readonly tone?: GpuBarTone;
	readonly isCurrent?: boolean;
}

export type GpuLineMarkerShape = 'circle' | 'diamond' | 'triangle';

export interface GpuLineChartSegment {
	readonly points: ReadonlyArray<{ readonly x: number; readonly y: number }>;
	readonly color: readonly [number, number, number];
	readonly dash?: readonly number[];
	readonly markerShape?: GpuLineMarkerShape;
	readonly areaFill?: boolean;
	readonly lineWidth?: number;
	readonly opacity?: number;
}

export interface GpuLineChartTick {
	readonly value: number;
	readonly label: string;
}

export interface GpuLineChartHoverPoint {
	readonly x: number;
	readonly y: number;
	readonly color: readonly [number, number, number];
	readonly markerShape?: GpuLineMarkerShape;
}

export interface SampledGskPalette {
	readonly pal: SampledWidgetPalette;
	readonly fgRgb: Rgb01;
	readonly primaryRgb: Rgb01;
	readonly secondaryRgb: Rgb01;
}

/**
 * Samples the live GTK4 widget palette along with clamped `[r, g, b]` foreground,
 * primary, and secondary triples ready for `Gsk` fill/stroke calls.
 */
export function sampleGskPalette(widget: any): SampledGskPalette {
	const pal = sampleWidgetPalette(widget);
	return {
		pal,
		fgRgb: [pal.fg[0], pal.fg[1], pal.fg[2]],
		primaryRgb: [pal.primary[0], pal.primary[1], pal.primary[2]],
		secondaryRgb: [pal.secondary[0], pal.secondary[1], pal.secondary[2]]
	};
}

/** Maps a semantic chart/meter tone token onto its sampled palette RGB color. */
export function resolveGskToneRgb(
	tone: GpuBarTone | 'warning' | undefined,
	pal: SampledWidgetPalette
): Rgb01 {
	if (tone === 'error') return pal.error;
	if (tone === 'warn' || tone === 'warning') return pal.warning;
	if (tone === 'success') return pal.success;
	if (tone === 'secondary') return pal.secondary;
	return pal.primary;
}

/** Appends a solid axis-aligned colored rectangle directly to `snapshot`. */
export function gskAppendColorRect(
	snapshot: any,
	x: number,
	y: number,
	w: number,
	h: number,
	rgb: readonly [number, number, number],
	alpha: number
): void {
	const rgba = gskRgba(rgb, alpha);
	const rect = gskRect(x, y, w, h);
	if (rgba && rect) {
		snapshot.append_color(rgba, rect);
	}
}

/**
 * Builds a `Gsk.Path` for a rectangle with independent corner radii (`rTL`, `rTR`, `rBR`, `rBL`).
 */
export function gskBuildRoundedCornersPath(
	x: number,
	y: number,
	w: number,
	h: number,
	rTL: number,
	rTR: number,
	rBR: number,
	rBL: number
): any {
	if (w <= 0.5 || h <= 0.5) return null;
	const maxR = Math.min(w, h) * 0.5;
	const tl = Math.max(0, Math.min(rTL, maxR));
	const tr = Math.max(0, Math.min(rTR, maxR));
	const br = Math.max(0, Math.min(rBR, maxR));
	const bl = Math.max(0, Math.min(rBL, maxR));
	if (tl === tr && tr === br && br === bl) {
		return gskBuildRoundedRectPath(x, y, w, h, tl);
	}
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const rect = gskRect(x, y, w, h);
	if (!Gsk?.PathBuilder || !rect) return null;
	if (Gsk.RoundedRect && Graphene?.Size) {
		const rr = new Gsk.RoundedRect();
		rr.init(
			rect,
			new Graphene.Size({ width: tl, height: tl }),
			new Graphene.Size({ width: tr, height: tr }),
			new Graphene.Size({ width: br, height: br }),
			new Graphene.Size({ width: bl, height: bl })
		);
		const pb = new Gsk.PathBuilder();
		pb.add_rounded_rect(rr);
		return pb.to_path();
	}
	return gskBuildRoundedRectPath(x, y, w, h, Math.max(tl, tr, br, bl));
}

/**
 * Pushes a GPU rectangle or rounded-rectangle clip onto `snapshot` (returning `true` when the
 * caller must pair it with `snapshot.pop()`).
 */
export function pushRectClip(
	snapshot: any,
	x: number,
	y: number,
	w: number,
	h: number,
	radius: number,
	fallbackPath?: any
): boolean {
	const Gsk = getGI('Gsk', '4.0');
	const rect = gskRect(x, y, w, h);
	if (rect && radius <= 0 && snapshot?.push_clip && snapshot?.pop) {
		snapshot.push_clip(rect);
		return true;
	}
	if (fallbackPath && Gsk?.FillRule && snapshot?.push_fill && snapshot?.pop) {
		snapshot.push_fill(fallbackPath, Gsk.FillRule.WINDING);
		return true;
	}
	if (rect && Gsk?.RoundedRect && snapshot?.push_rounded_clip && snapshot?.pop) {
		const rr = new Gsk.RoundedRect();
		rr.init_from_rect(rect, Math.max(0, Math.min(radius, Math.min(w, h) * 0.5)));
		snapshot.push_rounded_clip(rr);
		return true;
	}
	return false;
}

const WHITE_RGB: Rgb01 = [1, 1, 1];
const BLACK_RGB: Rgb01 = [0, 0, 0];

/** Draws the glass/solid capsule trough shared by `Slider` (capsule) and `TileFillMeter`. */
export function gskDrawCapsuleTrough(
	snapshot: any,
	capPath: any,
	capX: number,
	capY: number,
	capW: number,
	capH: number,
	capR: number,
	bounds: any,
	pal: SampledWidgetPalette,
	fgRgb: Rgb01,
	materialFinish: string,
	hoverAnim = 0,
	matteLightBase = 0.1
): void {
	if (materialFinish === 'glass' && bounds) {
		const stops = pal.isLight
			? [
					{ offset: 0, rgb: WHITE_RGB, alpha: 0.72 + hoverAnim * 0.08 },
					{ offset: 0.55, rgb: WHITE_RGB, alpha: 0.46 + hoverAnim * 0.08 },
					{ offset: 1, rgb: WHITE_RGB, alpha: 0.58 + hoverAnim * 0.08 }
				]
			: [
					{ offset: 0, rgb: WHITE_RGB, alpha: 0.13 + hoverAnim * 0.04 },
					{ offset: 0.52, rgb: WHITE_RGB, alpha: 0.05 + hoverAnim * 0.03 },
					{ offset: 1, rgb: WHITE_RGB, alpha: 0.08 + hoverAnim * 0.03 }
				];
		gskFillLinearGradient(snapshot, capPath, 0, capY, 0, capY + capH, stops, bounds);
	} else {
		gskFillRoundedRect(
			snapshot,
			capX,
			capY,
			capW,
			capH,
			capR,
			fgRgb,
			(pal.isLight ? matteLightBase : 0.09) + hoverAnim * 0.04
		);
	}
}

/**
 * Pure geometry helper: strokes `path` with a continuous vertical opposing
 * top/bottom linear gradient fading through `midAlpha` at the sides.
 * Zero knowledge of themes, materials, or finishes.
 */
export function gskStrokeOpposingGradient(
	snapshot: any,
	path: any,
	strokeW: number,
	y: number,
	h: number,
	topAlpha: number,
	midAlpha: number,
	bottomAlpha: number,
	bounds: any,
	rgb: readonly [number, number, number] = WHITE_RGB,
	angleDeg = 0,
	x = 0,
	w = 0
): void {
	if (!bounds || strokeW <= 0) return;
	const rimStroke = gskCreateStroke(strokeW);
	if (!rimStroke) return;
	let x0 = x + w * 0.5;
	let y0 = y;
	let x1 = x0;
	let y1 = y + h;
	if (angleDeg !== 0 && w > 0) {
		const rad = (angleDeg * Math.PI) / 180;
		const cx = x + w * 0.5;
		const cy = y + h * 0.5;
		const dx = Math.sin(rad) * (w * 0.5);
		const dy = Math.cos(rad) * (h * 0.5);
		x0 = cx - dx;
		y0 = cy - dy;
		x1 = cx + dx;
		y1 = cy + dy;
	}
	gskStrokeLinearGradient(
		snapshot,
		path,
		rimStroke,
		x0,
		y0,
		x1,
		y1,
		[
			{ offset: 0, rgb, alpha: topAlpha },
			{ offset: 0.28, rgb, alpha: midAlpha },
			{ offset: 0.72, rgb, alpha: midAlpha },
			{ offset: 1, rgb, alpha: bottomAlpha }
		],
		bounds
	);
}

/** Draws the outer rim stroke shared by `Slider` (capsule) and `TileFillMeter`. */
export function gskDrawCapsuleRim(
	snapshot: any,
	capPath: any,
	capY: number,
	capH: number,
	bounds: any,
	pal: SampledWidgetPalette,
	fgRgb: Rgb01,
	materialFinish: string,
	strokeW: number,
	hoverAnim = 0,
	activeStroke = false
): void {
	if (strokeW <= 0 && materialFinish !== 'glass') return;
	const rimStroke = gskCreateStroke(Math.max(1, strokeW || 1));
	if (!rimStroke) return;
	if (materialFinish === 'glass' && bounds) {
		const baseA = (pal.isLight ? 0.1 : 0.14) + hoverAnim * (pal.isLight ? 0.06 : 0.08);
		const stops = pal.isLight
			? [
					{ offset: 0, rgb: WHITE_RGB, alpha: activeStroke ? 0.56 : 0.48 },
					{ offset: 0.35, rgb: BLACK_RGB, alpha: baseA },
					{ offset: 1, rgb: BLACK_RGB, alpha: baseA }
				]
			: [
					{ offset: 0, rgb: WHITE_RGB, alpha: activeStroke ? 0.34 : 0.26 },
					{ offset: 0.35, rgb: WHITE_RGB, alpha: baseA },
					{ offset: 1, rgb: WHITE_RGB, alpha: baseA }
				];
		gskStrokeLinearGradient(snapshot, capPath, rimStroke, 0, capY, 0, capY + capH, stops, bounds);
	} else {
		gskStrokeSolid(
			snapshot,
			capPath,
			rimStroke,
			fgRgb,
			activeStroke ? (pal.isLight ? 0.28 : 0.26) : pal.isLight ? 0.18 : 0.16
		);
	}
}

export interface GskCanvasController {
	readonly attach: ReturnType<typeof setup>;
	queueDraw(): void;
	getWidget(): any | null;
}

/**
 * Shared `<gsk-canvas>` lifecycle helper: attaches `draw` via `setGskSnapshotFunc`, defers
 * redraws requested while unmapped until the GTK4 `'map'` signal fires, and cleans up on unmount.
 */
export function createGskCanvasController(draw: GskSnapshotCallback): GskCanvasController {
	let widget: any = null;
	let pendingDraw = false;

	const attach = setup((w: any) => {
		widget = w;
		setGskSnapshotFunc(w, draw);
		const scope = new SignalScope();
		scope.connect(w, 'map', () => {
			if (pendingDraw) {
				pendingDraw = false;
				w.queue_draw?.();
			}
		});
		return () => {
			scope.dispose();
			clearGskSnapshotFunc(w);
			if (widget === w) widget = null;
		};
	});

	return {
		attach,
		queueDraw() {
			const w = widget;
			if (!w) return;
			if (typeof w.get_mapped === 'function' && !w.get_mapped()) {
				pendingDraw = true;
				return;
			}
			pendingDraw = false;
			w.queue_draw?.();
		},
		getWidget: () => widget
	};
}
