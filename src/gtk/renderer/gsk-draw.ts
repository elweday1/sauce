/**
 * Declarative GPU Vector, Gradient & Pango Text Helpers over GTK4 `GskPath` & `Gtk.Snapshot`
 * (`src/gtk/renderer/gsk-draw.ts`).
 *
 * Replaces CPU-rasterized Cairo paths inside `#ui` charts & gauges with native GPU-submitted
 * `GskRenderNode` trees, eliminating texture uploads and GObject draw-closure reference cycles.
 */

import { getGI } from '../runtime/gi.js';

export type GskRgb01 = readonly [number, number, number];

export interface GskColorStopSpec {
	readonly offset: number;
	readonly rgb: GskRgb01;
	readonly alpha?: number;
}

export interface GskStrokeOptions {
	readonly cap?: 'butt' | 'round' | 'square';
	readonly join?: 'miter' | 'round' | 'bevel';
	readonly dash?: readonly number[];
	readonly dashOffset?: number;
}

export interface GskTextOptions {
	readonly family?: string;
	readonly weight?: 'normal' | 'medium' | 'semibold' | 'bold';
	readonly sizePx?: number;
	readonly rgb: GskRgb01;
	readonly alpha?: number;
	readonly align?: 'left' | 'center' | 'right';
}

const fontDescCache = new Map<string, any>();

function resolveFontDesc(Pango: any, opts?: Pick<GskTextOptions, 'family' | 'weight' | 'sizePx'>): any {
	const family = opts?.family?.trim() || 'Adwaita Sans';
	const sizePt = Math.max(5.5, (opts?.sizePx ?? 11) * 0.76);
	const weight =
		opts?.weight === 'bold'
			? 'Bold'
			: opts?.weight === 'semibold'
				? 'SemiBold'
				: opts?.weight === 'medium'
					? 'Medium'
					: '';
	const descKey = weight ? `${family} ${weight} ${sizePt}` : `${family} ${sizePt}`;
	let fd = fontDescCache.get(descKey);
	if (!fd && Pango?.FontDescription?.from_string) {
		fd = Pango.FontDescription.from_string(descKey);
		if (fontDescCache.size >= 64) fontDescCache.clear();
		fontDescCache.set(descKey, fd);
	}
	return fd ?? null;
}

/** Builds a `Gdk.RGBA` from clamped `[r, g, b]` + `alpha`. */
export function gskRgba(rgb: GskRgb01, alpha = 1): any {
	const Gdk = getGI('Gdk', '4.0');
	if (!Gdk?.RGBA) return null;
	return new Gdk.RGBA({
		red: Math.max(0, Math.min(1, rgb[0])),
		green: Math.max(0, Math.min(1, rgb[1])),
		blue: Math.max(0, Math.min(1, rgb[2])),
		alpha: Math.max(0, Math.min(1, alpha))
	});
}

/** Builds an initialized `Graphene.Rect`. */
export function gskRect(x: number, y: number, w: number, h: number): any {
	const Graphene = getGI('Graphene', '1.0');
	if (!Graphene?.Rect) return null;
	const rect = new Graphene.Rect();
	rect.init(x, y, Math.max(0, w), Math.max(0, h));
	return rect;
}

/** Builds a `Graphene.Point`. */
export function gskPoint(x: number, y: number): any {
	const Graphene = getGI('Graphene', '1.0');
	if (!Graphene?.Point) return null;
	return new Graphene.Point({ x, y });
}

/** Builds a closed GPU `GskPath` circle centered at `(cx, cy)`. */
export function gskBuildCirclePath(cx: number, cy: number, radius: number): any {
	const Gsk = getGI('Gsk', '4.0');
	const center = gskPoint(cx, cy);
	if (!Gsk?.PathBuilder || !center || radius <= 0) return null;
	const pb = new Gsk.PathBuilder();
	pb.add_circle(center, radius);
	return pb.to_path();
}

/** Builds an open clockwise circular arc `GskPath` from `startRad` to `endRad`. */
export function gskBuildArcPath(
	cx: number,
	cy: number,
	radius: number,
	startRad: number,
	endRad: number
): any {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.PathBuilder || radius <= 0) return null;
	const sweep = endRad - startRad;
	if (Math.abs(sweep) <= 0.001) return null;
	if (Math.abs(sweep) >= Math.PI * 2 - 0.002) {
		return gskBuildCirclePath(cx, cy, radius);
	}
	const sx = cx + Math.cos(startRad) * radius;
	const sy = cy + Math.sin(startRad) * radius;
	const ex = cx + Math.cos(endRad) * radius;
	const ey = cy + Math.sin(endRad) * radius;
	const largeArc = Math.abs(sweep) > Math.PI;
	const positiveSweep = sweep > 0;

	const pb = new Gsk.PathBuilder();
	pb.move_to(sx, sy);
	pb.svg_arc_to(radius, radius, 0, largeArc, positiveSweep, ex, ey);
	return pb.to_path();
}

const SQUIRCLE_UNIT_CACHE_MAX = 32;
const squircleUnitCache = new Map<string, ReadonlyArray<readonly [number, number]>>();

function getSquircleUnitQuarter(steps: number, exponent: number): ReadonlyArray<readonly [number, number]> {
	const key = `${steps}:${exponent}`;
	const cached = squircleUnitCache.get(key);
	if (cached) return cached;
	const n = exponent > 0 ? exponent : 4.5;
	const halfSteps = Math.max(4, Math.round(steps));
	const mid = Math.pow(0.5, 1 / n);
	const pts: Array<readonly [number, number]> = [];
	// Segment 1: y linear 0 -> mid (vertical tangent at (1, 0) transitions cleanly to 45 deg)
	for (let i = 1; i <= halfSteps; i++) {
		const y = (mid * i) / halfSteps;
		const x = Math.pow(Math.max(0, 1 - Math.pow(y, n)), 1 / n);
		pts.push([x, y]);
	}
	// Segment 2: x linear mid -> 0 (45 deg transitions cleanly to horizontal tangent at (0, 1))
	for (let i = 1; i <= halfSteps; i++) {
		const x = mid * (1 - i / halfSteps);
		const y = i === halfSteps ? 1 : Math.pow(Math.max(0, 1 - Math.pow(x, n)), 1 / n);
		pts.push([x, y]);
	}
	if (squircleUnitCache.size >= SQUIRCLE_UNIT_CACHE_MAX) {
		const oldest = squircleUnitCache.keys().next().value;
		if (oldest !== undefined) squircleUnitCache.delete(oldest);
	}
	squircleUnitCache.set(key, pts);
	return pts;
}

/**
 * Builds a closed GPU `GskPath` G2 superellipse (squircle) rectangle (`n = 4.5` default),
 * clamping `radius <= min(w, h) / 2`.
 */
export function gskBuildSquirclePath(
	x: number,
	y: number,
	w: number,
	h: number,
	radius: number,
	exponent = 4.5
): any {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.PathBuilder || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
		return null;
	}
	const rect = gskRect(x, y, w, h);
	if (!rect) return null;
	const safeRadius = Number.isFinite(radius) ? radius : 0;
	const r = Math.max(0, Math.min(safeRadius, Math.min(w, h) * 0.5));
	const pb = new Gsk.PathBuilder();
	if (r <= 0.5) {
		pb.add_rect(rect);
		return pb.to_path();
	}

	const pts = getSquircleUnitQuarter(16, exponent > 0 ? exponent : 4.5);

	// Top-left corner: (x, y + r) -> (x + r, y)
	pb.move_to(x, y + r);
	const tlCx = x + r;
	const tlCy = y + r;
	for (const [cx, sy] of pts) {
		pb.line_to(tlCx - r * cx, tlCy - r * sy);
	}

	// Top edge -> Top-right corner: (x + w - r, y) -> (x + w, y + r)
	pb.line_to(x + w - r, y);
	const trCx = x + w - r;
	const trCy = y + r;
	for (const [cx, sy] of pts) {
		pb.line_to(trCx + r * sy, trCy - r * cx);
	}

	// Right edge -> Bottom-right corner: (x + w, y + h - r) -> (x + w - r, y + h)
	pb.line_to(x + w, y + h - r);
	const brCx = x + w - r;
	const brCy = y + h - r;
	for (const [cx, sy] of pts) {
		pb.line_to(brCx + r * cx, brCy + r * sy);
	}

	// Bottom edge -> Bottom-left corner: (x + r, y + h) -> (x, y + h - r)
	pb.line_to(x + r, y + h);
	const blCx = x + r;
	const blCy = y + h - r;
	for (const [cx, sy] of pts) {
		pb.line_to(blCx - r * sy, blCy + r * cx);
	}

	pb.close();
	return pb.to_path();
}

/** Builds a closed GPU `GskPath` rounded rectangle (G2 squircle), clamping `radius <= min(w, h) / 2`. */
export function gskBuildRoundedRectPath(
	x: number,
	y: number,
	w: number,
	h: number,
	radius: number
): any {
	return gskBuildSquirclePath(x, y, w, h, radius);
}

/** Builds a bar rectangle path with rounded top corners and a flat bottom edge. */
export function gskBuildTopRoundedRectPath(
	x: number,
	y: number,
	w: number,
	h: number,
	radius: number
): any {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.PathBuilder || w <= 0 || h <= 0) return null;
	const r = Math.max(0, Math.min(radius, w * 0.5, h));
	const pb = new Gsk.PathBuilder();
	if (r <= 0.5) {
		const rect = gskRect(x, y, w, h);
		if (!rect) return null;
		pb.add_rect(rect);
		return pb.to_path();
	}
	pb.move_to(x, y + h);
	pb.line_to(x, y + r);
	pb.quad_to(x, y, x + r, y);
	pb.line_to(x + w - r, y);
	pb.quad_to(x + w, y, x + w, y + r);
	pb.line_to(x + w, y + h);
	pb.close();
	return pb.to_path();
}

function tracePointsIntoBuilder(
	pb: any,
	pts: ReadonlyArray<{ readonly x: number; readonly y: number }>,
	smooth: boolean
): void {
	pb.move_to(pts[0]!.x, pts[0]!.y);
	if (!smooth || pts.length < 3) {
		for (let i = 1; i < pts.length; i++) {
			pb.line_to(pts[i]!.x, pts[i]!.y);
		}
		return;
	}
	for (let i = 0; i < pts.length - 1; i++) {
		const p0 = pts[i]!;
		const p1 = pts[i + 1]!;
		const midX = (p0.x + p1.x) * 0.5;
		pb.cubic_to(midX, p0.y, midX, p1.y, p1.x, p1.y);
	}
}

/** Builds an open GPU polyline / smooth cubic Bezier curve `GskPath`. */
export function gskBuildPolylinePath(
	pts: ReadonlyArray<{ readonly x: number; readonly y: number }>,
	smooth: boolean
): any {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.PathBuilder || pts.length < 2) return null;
	const pb = new Gsk.PathBuilder();
	tracePointsIntoBuilder(pb, pts, smooth);
	return pb.to_path();
}

/** Builds a closed GPU Area-under-curve `GskPath` down to `baselineY`. */
export function gskBuildAreaPath(
	pts: ReadonlyArray<{ readonly x: number; readonly y: number }>,
	baselineY: number,
	smooth: boolean
): any {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.PathBuilder || pts.length < 2) return null;
	const pb = new Gsk.PathBuilder();
	tracePointsIntoBuilder(pb, pts, smooth);
	pb.line_to(pts[pts.length - 1]!.x, baselineY);
	pb.line_to(pts[0]!.x, baselineY);
	pb.close();
	return pb.to_path();
}

/** Builds a closed GPU `GskPath` from an ordered polygon contour. */
export function gskBuildPolygonPath(
	pts: ReadonlyArray<{ readonly x: number; readonly y: number }>
): any {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.PathBuilder || pts.length < 3) return null;
	const pb = new Gsk.PathBuilder();
	pb.move_to(pts[0]!.x, pts[0]!.y);
	for (let i = 1; i < pts.length; i++) {
		pb.line_to(pts[i]!.x, pts[i]!.y);
	}
	pb.close();
	return pb.to_path();
}

/** Builds a colorblind-accessible data marker (`circle`, `diamond`, or `triangle`). */
export function gskBuildMarkerPath(
	cx: number,
	cy: number,
	radius: number,
	shape: 'circle' | 'diamond' | 'triangle'
): any {
	if (shape === 'circle') {
		return gskBuildCirclePath(cx, cy, radius);
	}
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.PathBuilder || radius <= 0) return null;
	const pb = new Gsk.PathBuilder();
	if (shape === 'diamond') {
		pb.move_to(cx, cy - radius * 1.15);
		pb.line_to(cx + radius * 1.05, cy);
		pb.line_to(cx, cy + radius * 1.15);
		pb.line_to(cx - radius * 1.05, cy);
		pb.close();
	} else {
		pb.move_to(cx, cy - radius * 1.2);
		pb.line_to(cx + radius * 1.15, cy + radius * 0.9);
		pb.line_to(cx - radius * 1.15, cy + radius * 0.9);
		pb.close();
	}
	return pb.to_path();
}

/** Creates a reusable `Gsk.Stroke` with line cap, join, and optional dash array. */
export function gskCreateStroke(width: number, opts?: GskStrokeOptions): any {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.Stroke) return null;
	const stroke = new Gsk.Stroke(Math.max(0.25, width));
	if (opts?.cap && Gsk.LineCap) {
		const capVal =
			opts.cap === 'butt'
				? Gsk.LineCap.BUTT
				: opts.cap === 'square'
					? Gsk.LineCap.SQUARE
					: Gsk.LineCap.ROUND;
		stroke.set_line_cap(capVal);
	}
	if (opts?.join && Gsk.LineJoin) {
		const joinVal =
			opts.join === 'miter'
				? Gsk.LineJoin.MITER
				: opts.join === 'bevel'
					? Gsk.LineJoin.BEVEL
					: Gsk.LineJoin.ROUND;
		stroke.set_line_join(joinVal);
	}
	if (opts?.dash && opts.dash.length > 0) {
		stroke.set_dash([...opts.dash]);
		if (typeof opts.dashOffset === 'number') {
			stroke.set_dash_offset(opts.dashOffset);
		}
	}
	return stroke;
}

/** Appends a solid GPU fill for `path`. */
export function gskFillSolid(snapshot: any, path: any, rgb: GskRgb01, alpha = 1): void {
	const Gsk = getGI('Gsk', '4.0');
	const rgba = gskRgba(rgb, alpha);
	if (!snapshot?.append_fill || !path || !rgba || !Gsk?.FillRule) return;
	snapshot.append_fill(path, Gsk.FillRule.WINDING, rgba);
}

/** Fills a GPU rounded squircle rectangle onto `snapshot`. */
export function gskFillRoundedRect(
	snapshot: any,
	x: number,
	y: number,
	w: number,
	h: number,
	radius: number,
	rgb: GskRgb01,
	alpha = 1
): void {
	if (
		!Number.isFinite(x) ||
		!Number.isFinite(y) ||
		!Number.isFinite(w) ||
		!Number.isFinite(h) ||
		w <= 0 ||
		h <= 0 ||
		alpha <= 0
	) {
		return;
	}
	const rect = gskRect(x, y, w, h);
	const rgba = gskRgba(rgb, alpha);
	if (!rect || !rgba) return;
	const safeRadius = Number.isFinite(radius) ? radius : 0;
	const r = Math.max(0, Math.min(safeRadius, Math.min(w, h) * 0.5));
	if (r <= 0 && snapshot?.append_color) {
		snapshot.append_color(rgba, rect);
		return;
	}
	const path = gskBuildSquirclePath(x, y, w, h, r);
	if (path) {
		gskFillSolid(snapshot, path, rgb, alpha);
	}
}

/** Appends a solid GPU stroke for `path`. */
export function gskStrokeSolid(snapshot: any, path: any, stroke: any, rgb: GskRgb01, alpha = 1): void {
	const rgba = gskRgba(rgb, alpha);
	if (!snapshot?.append_stroke || !path || !stroke || !rgba) return;
	snapshot.append_stroke(path, stroke, rgba);
}

function toGskColorStops(stops: readonly GskColorStopSpec[]): any[] | null {
	const Gsk = getGI('Gsk', '4.0');
	if (!Gsk?.ColorStop) return null;
	const out: any[] = [];
	for (const s of stops) {
		const color = gskRgba(s.rgb, s.alpha ?? 1);
		if (!color) return null;
		out.push(new Gsk.ColorStop({ offset: Math.max(0, Math.min(1, s.offset)), color }));
	}
	return out;
}

/** Fills `path` on the GPU with a linear gradient bounded by `bounds`. */
export function gskFillLinearGradient(
	snapshot: any,
	path: any,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	stops: readonly GskColorStopSpec[],
	bounds: any
): void {
	const Gsk = getGI('Gsk', '4.0');
	const p0 = gskPoint(x0, y0);
	const p1 = gskPoint(x1, y1);
	const gskStops = toGskColorStops(stops);
	if (
		!snapshot?.push_fill ||
		!snapshot?.append_linear_gradient ||
		!path ||
		!bounds ||
		!p0 ||
		!p1 ||
		!gskStops ||
		!Gsk?.FillRule
	) {
		return;
	}
	snapshot.push_fill(path, Gsk.FillRule.WINDING);
	snapshot.append_linear_gradient(bounds, p0, p1, gskStops);
	snapshot.pop();
}

/** Strokes `path` on the GPU with a linear gradient bounded by `bounds`. */
export function gskStrokeLinearGradient(
	snapshot: any,
	path: any,
	stroke: any,
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	stops: readonly GskColorStopSpec[],
	bounds: any
): void {
	const p0 = gskPoint(x0, y0);
	const p1 = gskPoint(x1, y1);
	const gskStops = toGskColorStops(stops);
	if (
		!snapshot?.push_stroke ||
		!snapshot?.append_linear_gradient ||
		!path ||
		!stroke ||
		!bounds ||
		!p0 ||
		!p1 ||
		!gskStops
	) {
		return;
	}
	snapshot.push_stroke(path, stroke);
	snapshot.append_linear_gradient(bounds, p0, p1, gskStops);
	snapshot.pop();
}

/** Fills `path` on the GPU with an isotropic radial gradient centered at `(cx, cy)`. */
export function gskFillRadialGradient(
	snapshot: any,
	path: any,
	cx: number,
	cy: number,
	radius: number,
	stops: readonly GskColorStopSpec[],
	bounds: any
): void {
	const Gsk = getGI('Gsk', '4.0');
	const center = gskPoint(cx, cy);
	const gskStops = toGskColorStops(stops);
	const r = Number.isFinite(radius) ? Math.max(0.5, radius) : 0;
	if (
		!snapshot?.push_fill ||
		!snapshot?.append_radial_gradient ||
		!path ||
		!bounds ||
		!center ||
		!gskStops ||
		r <= 0 ||
		!Gsk?.FillRule
	) {
		return;
	}
	snapshot.push_fill(path, Gsk.FillRule.WINDING);
	snapshot.append_radial_gradient(bounds, center, r, r, 0, 1, gskStops);
	snapshot.pop();
}

/** Strokes `path` on the GPU with an isotropic radial gradient centered at `(cx, cy)`. */
export function gskStrokeRadialGradient(
	snapshot: any,
	path: any,
	stroke: any,
	cx: number,
	cy: number,
	radius: number,
	stops: readonly GskColorStopSpec[],
	bounds: any
): void {
	const center = gskPoint(cx, cy);
	const gskStops = toGskColorStops(stops);
	const r = Number.isFinite(radius) ? Math.max(0.5, radius) : 0;
	if (
		!snapshot?.push_stroke ||
		!snapshot?.append_radial_gradient ||
		!path ||
		!stroke ||
		!bounds ||
		!center ||
		!gskStops ||
		r <= 0
	) {
		return;
	}
	snapshot.push_stroke(path, stroke);
	snapshot.append_radial_gradient(bounds, center, r, r, 0, 1, gskStops);
	snapshot.pop();
}

/** Measures Pango text dimensions using `widget.create_pango_layout`. */
export function gskMeasureText(
	widget: any,
	text: string,
	opts?: Pick<GskTextOptions, 'family' | 'weight' | 'sizePx'>
): { readonly width: number; readonly height: number } {
	const Pango = getGI('Pango', '1.0');
	if (!widget?.create_pango_layout || !Pango) {
		return { width: String(text).length * 6, height: 12 };
	}
	const layout = widget.create_pango_layout(String(text));
	const fd = resolveFontDesc(Pango, opts);
	if (fd) layout.set_font_description(fd);
	const [w, h] = layout.get_pixel_size();
	return { width: Number(w) || 0, height: Number(h) || 0 };
}

/** Renders crisp GPU glyph-atlas Pango text directly onto `snapshot`. */
export function gskDrawText(
	widget: any,
	snapshot: any,
	text: string,
	x: number,
	y: number,
	opts: GskTextOptions
): { readonly width: number; readonly height: number } {
	const Pango = getGI('Pango', '1.0');
	const rgba = gskRgba(opts.rgb, opts.alpha ?? 1);
	if (!widget?.create_pango_layout || !snapshot?.append_layout || !rgba || !Pango) {
		return { width: 0, height: 0 };
	}
	const layout = widget.create_pango_layout(String(text));
	const fd = resolveFontDesc(Pango, opts);
	if (fd) layout.set_font_description(fd);
	const [w, h] = layout.get_pixel_size();
	const width = Number(w) || 0;
	const height = Number(h) || 0;

	let drawX = x;
	if (opts.align === 'center') drawX -= width * 0.5;
	else if (opts.align === 'right') drawX -= width;

	const pt = gskPoint(drawX, y);
	if (!pt) return { width, height };

	snapshot.save();
	snapshot.translate(pt);
	snapshot.append_layout(layout, rgba);
	snapshot.restore();
	return { width, height };
}

export interface GskTextLayoutHandle {
	readonly width: number;
	readonly height: number;
	draw(snapshot: any, x: number, y: number, rgb: GskRgb01, alpha?: number): void;
	sweptWidthAtRatio(ratio: number, rtl?: boolean): number;
}

function buildCodePointByteOffsets(str: string): Uint32Array {
	const offsets: number[] = [];
	let bytePos = 0;
	for (let i = 0; i < str.length; i++) {
		offsets.push(bytePos);
		const code = str.codePointAt(i) ?? 0;
		if (code > 0xffff) {
			bytePos += 4;
			i++;
		} else if (code > 0x7ff) {
			bytePos += 3;
		} else if (code > 0x7f) {
			bytePos += 2;
		} else {
			bytePos += 1;
		}
	}
	offsets.push(bytePos);
	return Uint32Array.from(offsets);
}

/**
 * Shapes a reusable GPU Pango layout once and exposes glyph-accurate surrogate-safe
 * karaoke sweep widths (`index_to_pos`) plus zero-allocation `snapshot.append_layout` drawing.
 */
export function gskCreateTextLayout(
	widget: any,
	text: string,
	opts?: Pick<GskTextOptions, 'family' | 'weight' | 'sizePx'>
): GskTextLayoutHandle | null {
	const Pango = getGI('Pango', '1.0');
	if (!widget?.create_pango_layout || !Pango) return null;
	const str = String(text ?? '');
	const layout = widget.create_pango_layout(str);
	const fd = resolveFontDesc(Pango, opts);
	if (fd) layout.set_font_description(fd);
	const [rawW, rawH] = layout.get_pixel_size();
	const width = Math.max(1, Number(rawW) || 1);
	const height = Math.max(1, Number(rawH) || 1);
	const scale = Number(Pango.SCALE ?? 1024) || 1024;
	const byteOffsets = buildCodePointByteOffsets(str);
	const cpCount = Math.max(0, byteOffsets.length - 1);

	return {
		width,
		height,
		draw(snapshot: any, x: number, y: number, rgb: GskRgb01, alpha = 1): void {
			if (!snapshot?.append_layout) return;
			const rgba = gskRgba(rgb, alpha);
			const pt = gskPoint(x, y);
			if (!rgba || !pt) return;
			snapshot.save();
			snapshot.translate(pt);
			snapshot.append_layout(layout, rgba);
			snapshot.restore();
		},
		sweptWidthAtRatio(ratio: number, rtl = false): number {
			if (ratio <= 0) return 0;
			if (ratio >= 1) return width;
			if (cpCount === 0 || typeof layout.index_to_pos !== 'function') {
				return width * Math.max(0, Math.min(1, ratio));
			}
			try {
				const exact = ratio * cpCount;
				const i0 = Math.max(0, Math.min(cpCount - 1, Math.floor(exact)));
				const frac = exact - i0;
				const rect = layout.index_to_pos(byteOffsets[i0]!);
				if (!rect) return width * ratio;
				const x0 = Number(rect.x ?? 0) / scale;
				const cw = Number(rect.width ?? 0) / scale;
				if (cw < 0) {
					return Math.max(0, Math.min(width, width - (x0 + cw * frac)));
				}
				return rtl
					? Math.max(0, Math.min(width, width - (x0 + cw * frac)))
					: Math.max(0, Math.min(width, x0 + cw * frac));
			} catch {
				return width * Math.max(0, Math.min(1, ratio));
			}
		}
	};
}

/**
 * Clips `drawContent()` to `[0, 0, width, height]` on the GPU with optional soft horizontal
 * alpha fade masks using GTK4's `Gsk.MaskMode.ALPHA` order (mask first, source second).
 */
export function gskWithHorizontalFadeMask(
	snapshot: any,
	width: number,
	height: number,
	fadeLeft: boolean,
	fadeRight: boolean,
	fadeWidth: number,
	drawContent: () => void
): void {
	const bounds = gskRect(0, 0, width, height);
	if (!bounds || !snapshot?.push_clip || !snapshot?.pop) {
		drawContent();
		return;
	}
	const Gsk = getGI('Gsk', '4.0');
	if (
		(!fadeLeft && !fadeRight) ||
		!snapshot.push_mask ||
		!snapshot.append_linear_gradient ||
		!Gsk?.MaskMode ||
		width <= 4
	) {
		snapshot.push_clip(bounds);
		try {
			drawContent();
		} finally {
			snapshot.pop();
		}
		return;
	}

	const fadeFrac = Math.max(0.01, Math.min(0.45, fadeWidth / width));
	const stops: GskColorStopSpec[] = [];
	if (fadeLeft) {
		stops.push({ offset: 0, rgb: [1, 1, 1], alpha: 0 });
		stops.push({ offset: fadeFrac, rgb: [1, 1, 1], alpha: 1 });
	} else {
		stops.push({ offset: 0, rgb: [1, 1, 1], alpha: 1 });
	}
	if (fadeRight) {
		stops.push({ offset: 1 - fadeFrac, rgb: [1, 1, 1], alpha: 1 });
		stops.push({ offset: 1, rgb: [1, 1, 1], alpha: 0 });
	} else {
		stops.push({ offset: 1, rgb: [1, 1, 1], alpha: 1 });
	}
	const p0 = gskPoint(0, 0);
	const p1 = gskPoint(width, 0);
	const gskStops = toGskColorStops(stops);
	if (!p0 || !p1 || !gskStops) {
		snapshot.push_clip(bounds);
		try {
			drawContent();
		} finally {
			snapshot.pop();
		}
		return;
	}

	snapshot.push_mask(Gsk.MaskMode.ALPHA);
	snapshot.append_linear_gradient(bounds, p0, p1, gskStops);
	snapshot.pop();
	snapshot.push_clip(bounds);
	try {
		drawContent();
	} finally {
		snapshot.pop();
		snapshot.pop();
	}
}
