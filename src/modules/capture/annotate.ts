/**
 * Toolkit-independent Screenshot Annotation Model & Cairo Renderer
 * (`src/modules/capture/annotate.ts`).
 */

export type AnnotationTool =
	| 'arrow'
	| 'pen'
	| 'highlighter'
	| 'rect'
	| 'ellipse'
	| 'redact'
	| 'text'
	| 'callout';

export interface AnnotationPoint {
	x: number;
	y: number;
}

export interface AnnotationColor {
	id: string;
	label: string;
	hex: string;
	rgba: readonly [number, number, number, number];
}

export const ANNOTATION_COLORS: readonly AnnotationColor[] = [
	{ id: 'red', label: 'Red', hex: '#ff453a', rgba: [1, 69 / 255, 58 / 255, 1] },
	{ id: 'orange', label: 'Orange', hex: '#ff9f0a', rgba: [1, 159 / 255, 10 / 255, 1] },
	{ id: 'yellow', label: 'Yellow', hex: '#ffd60a', rgba: [1, 214 / 255, 10 / 255, 1] },
	{ id: 'green', label: 'Green', hex: '#30d158', rgba: [48 / 255, 209 / 255, 88 / 255, 1] },
	{ id: 'cyan', label: 'Cyan', hex: '#32ade6', rgba: [50 / 255, 173 / 255, 230 / 255, 1] },
	{ id: 'white', label: 'White', hex: '#ffffff', rgba: [1, 1, 1, 1] },
	{ id: 'ink', label: 'Ink', hex: '#141418', rgba: [20 / 255, 20 / 255, 24 / 255, 1] }
];

export const ANNOTATION_WIDTHS: readonly { id: string; label: string; px: number }[] = [
	{ id: 'sm', label: 'S', px: 3 },
	{ id: 'md', label: 'M', px: 5 },
	{ id: 'lg', label: 'L', px: 9 }
];

export const ANNOTATION_TOOLS: readonly {
	id: AnnotationTool;
	label: string;
	icon: string;
	shortcut: string;
}[] = [
	{ id: 'arrow', label: 'Arrow', icon: 'north_east', shortcut: '1' },
	{ id: 'pen', label: 'Pen', icon: 'edit', shortcut: '2' },
	{ id: 'highlighter', label: 'Highlight', icon: 'ink_highlighter', shortcut: '3' },
	{ id: 'rect', label: 'Rectangle', icon: 'crop_square', shortcut: '4' },
	{ id: 'ellipse', label: 'Ellipse', icon: 'circle', shortcut: '5' },
	{ id: 'redact', label: 'Redact', icon: 'blur_on', shortcut: '6' },
	{ id: 'text', label: 'Text', icon: 'title', shortcut: '7' },
	{ id: 'callout', label: 'Step Badge', icon: 'looks_one', shortcut: '8' }
];

export interface AnnotationItem {
	id: number;
	tool: AnnotationTool;
	color: readonly [number, number, number, number];
	strokeWidth: number;
	points?: AnnotationPoint[];
	x1?: number;
	y1?: number;
	x2?: number;
	y2?: number;
	text?: string;
	calloutNumber?: number;
}

export interface FitRect {
	x: number;
	y: number;
	w: number;
	h: number;
	scale: number;
}

export interface AnnotationTextStyle {
	font?: string;
	color?: string;
	align?: 'left' | 'center' | 'right';
	maxWidth?: number;
	ellipsis?: boolean;
}

export interface AnnotationTextMetrics {
	readonly width: number;
	readonly height: number;
}

export type DrawTextFn = (
	cr: any,
	text: string,
	x: number,
	y: number,
	style?: AnnotationTextStyle
) => AnnotationTextMetrics;

export type MeasureTextFn = (cr: any, text: string, style?: AnnotationTextStyle) => AnnotationTextMetrics;

/**
 * Computes the centered image display rectangle inside the annotation canvas,
 * preserving aspect ratio while leaving breathing room for the bottom floating toolbar.
 */
export function computeFitRect(
	canvasW: number,
	canvasH: number,
	imgW: number,
	imgH: number,
	padX = 48,
	padTop = 36,
	padBottom = 104
): FitRect {
	const safeImgW = Math.max(1, imgW);
	const safeImgH = Math.max(1, imgH);
	const availW = Math.max(64, canvasW - padX * 2);
	const availH = Math.max(64, canvasH - padTop - padBottom);
	const scale = Math.min(availW / safeImgW, availH / safeImgH);
	const w = safeImgW * scale;
	const h = safeImgH * scale;
	const x = Math.round((canvasW - w) / 2);
	const y = Math.round(padTop + (availH - h) / 2);
	return { x, y, w, h, scale };
}

function appendRoundedRect(cr: any, x: number, y: number, w: number, h: number, radius: number): void {
	const r = Math.max(0, Math.min(radius, w / 2, h / 2));
	cr.newSubPath?.();
	if (r <= 0.25) {
		cr.rectangle?.(x, y, w, h);
		return;
	}
	cr.arc?.(x + w - r, y + r, r, -Math.PI / 2, 0);
	cr.arc?.(x + w - r, y + h - r, r, 0, Math.PI / 2);
	cr.arc?.(x + r, y + h - r, r, Math.PI / 2, Math.PI);
	cr.arc?.(x + r, y + r, r, Math.PI, (Math.PI * 3) / 2);
	cr.closePath?.();
}

function rgbaToCss(rgba: readonly [number, number, number, number]): string {
	const r = Math.max(0, Math.min(255, Math.round(rgba[0] * 255)));
	const g = Math.max(0, Math.min(255, Math.round(rgba[1] * 255)));
	const b = Math.max(0, Math.min(255, Math.round(rgba[2] * 255)));
	const a = Math.max(0, Math.min(1, rgba[3]));
	return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function drawFreehand(
	cr: any,
	points: readonly AnnotationPoint[],
	rgba: readonly [number, number, number, number],
	lineWidth: number
): void {
	if (points.length === 0) return;
	cr.save?.();
	try {
		cr.setSourceRGBA?.(rgba[0], rgba[1], rgba[2], rgba[3]);
		cr.setLineCap?.(1); // CAIRO_LINE_CAP_ROUND
		cr.setLineJoin?.(1); // CAIRO_LINE_JOIN_ROUND
		cr.setLineWidth?.(lineWidth);

		if (points.length === 1) {
			cr.newPath?.();
			cr.arc?.(points[0].x, points[0].y, lineWidth * 0.5, 0, Math.PI * 2);
			cr.fill?.();
			return;
		}

		cr.newPath?.();
		cr.moveTo?.(points[0].x, points[0].y);
		for (let i = 1; i < points.length; i++) {
			cr.lineTo?.(points[i].x, points[i].y);
		}
		cr.stroke?.();
	} finally {
		cr.restore?.();
	}
}

function drawArrow(
	cr: any,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	rgba: readonly [number, number, number, number],
	strokeWidth: number
): void {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len = Math.hypot(dx, dy);
	if (len < 1) return;

	const angle = Math.atan2(dy, dx);
	const headLen = Math.min(len * 0.65, Math.max(14, strokeWidth * 3.8));
	const wingAngle = 0.44;
	const shaftEndX = x2 - Math.cos(angle) * (headLen * 0.55);
	const shaftEndY = y2 - Math.sin(angle) * (headLen * 0.55);

	cr.save?.();
	try {
		cr.setSourceRGBA?.(rgba[0], rgba[1], rgba[2], rgba[3]);
		cr.setLineCap?.(1);
		cr.setLineJoin?.(1);
		cr.setLineWidth?.(strokeWidth);
		cr.newPath?.();
		cr.moveTo?.(x1, y1);
		cr.lineTo?.(shaftEndX, shaftEndY);
		cr.stroke?.();

		cr.newPath?.();
		cr.moveTo?.(x2, y2);
		cr.lineTo?.(x2 - headLen * Math.cos(angle - wingAngle), y2 - headLen * Math.sin(angle - wingAngle));
		cr.lineTo?.(x2 - headLen * Math.cos(angle + wingAngle), y2 - headLen * Math.sin(angle + wingAngle));
		cr.closePath?.();
		cr.fill?.();
	} finally {
		cr.restore?.();
	}
}

function drawRedactBlock(cr: any, rx: number, ry: number, rw: number, rh: number): void {
	if (rw < 2 || rh < 2) return;
	const tile = Math.max(10, Math.min(20, Math.round(Math.min(rw, rh) / 4)));
	cr.save?.();
	try {
		cr.newPath?.();
		appendRoundedRect(cr, rx, ry, rw, rh, 6);
		cr.clip?.();

		cr.setSourceRGBA?.(0.067, 0.075, 0.094, 1);
		cr.rectangle?.(rx, ry, rw, rh);
		cr.fill?.();

		const cols = Math.ceil(rw / tile);
		const rows = Math.ceil(rh / tile);
		for (let r = 0; r < rows; r++) {
			for (let c = 0; c < cols; c++) {
				const shade = (r * 7 + c * 13) % 3;
				const lum = shade === 0 ? 0.14 : shade === 1 ? 0.2 : 0.1;
				cr.setSourceRGBA?.(lum, lum + 0.01, lum + 0.025, 0.92);
				cr.rectangle?.(rx + c * tile, ry + r * tile, tile, tile);
				cr.fill?.();
			}
		}
	} finally {
		cr.restore?.();
	}

	cr.save?.();
	try {
		cr.setSourceRGBA?.(1, 1, 1, 0.22);
		cr.setLineWidth?.(1);
		cr.newPath?.();
		appendRoundedRect(cr, rx, ry, rw, rh, 6);
		cr.stroke?.();
	} finally {
		cr.restore?.();
	}
}

/**
 * Renders an annotation stack in image-pixel space (`[0..imgW, 0..imgH]`).
 */
export function renderAnnotationsToCairo(
	cr: any,
	items: readonly AnnotationItem[],
	imgW: number,
	imgH: number,
	drawTextFn?: DrawTextFn,
	measureTextFn?: MeasureTextFn
): void {
	if (!cr || items.length === 0 || imgW <= 0 || imgH <= 0) return;

	cr.save?.();
	try {
		cr.rectangle?.(0, 0, imgW, imgH);
		cr.clip?.();

		for (const item of items) {
			const lw = Math.max(1, item.strokeWidth);
			const [r, g, b, a] = item.color;

			if (item.tool === 'pen') {
				drawFreehand(cr, item.points ?? [], [r, g, b, a], lw);
				continue;
			}

			if (item.tool === 'highlighter') {
				drawFreehand(cr, item.points ?? [], [r, g, b, Math.min(a, 0.34)], lw * 3.4);
				continue;
			}

			const x1 = item.x1 ?? 0;
			const y1 = item.y1 ?? 0;
			const x2 = item.x2 ?? x1;
			const y2 = item.y2 ?? y1;
			const rx = Math.min(x1, x2);
			const ry = Math.min(y1, y2);
			const rw = Math.abs(x2 - x1);
			const rh = Math.abs(y2 - y1);

			if (item.tool === 'arrow') {
				drawArrow(cr, x1, y1, x2, y2, [r, g, b, a], lw);
				continue;
			}

			if (item.tool === 'rect') {
				if (rw < 1 || rh < 1) continue;
				cr.save?.();
				try {
					cr.setSourceRGBA?.(r, g, b, a);
					cr.setLineWidth?.(lw);
					cr.newPath?.();
					appendRoundedRect(cr, rx, ry, rw, rh, Math.min(8, lw * 1.4, rw / 4, rh / 4));
					cr.stroke?.();
				} finally {
					cr.restore?.();
				}
				continue;
			}

			if (item.tool === 'ellipse') {
				if (rw < 1 || rh < 1) continue;
				cr.save?.();
				try {
					cr.translate?.(rx + rw / 2, ry + rh / 2);
					cr.scale?.(rw / 2, rh / 2);
					cr.newPath?.();
					cr.arc?.(0, 0, 1, 0, Math.PI * 2);
					cr.restore?.();
					cr.save?.();
					cr.setSourceRGBA?.(r, g, b, a);
					cr.setLineWidth?.(lw);
					cr.stroke?.();
				} finally {
					cr.restore?.();
				}
				continue;
			}

			if (item.tool === 'redact') {
				drawRedactBlock(cr, rx, ry, rw, rh);
				continue;
			}

			if (item.tool === 'text') {
				const text = item.text?.trim();
				if (!text) continue;
				const fontPx = Math.max(15, Math.round(lw * 3.2 + 8));
				const font = `Sans Bold ${fontPx}px`;
				const metrics = measureTextFn
					? measureTextFn(cr, text, { font })
					: { width: text.length * fontPx * 0.6, height: fontPx * 1.3 };
				const tw = metrics.width > 0 ? metrics.width : text.length * fontPx * 0.6;
				const th = metrics.height > 0 ? metrics.height : fontPx * 1.3;
				const padX = 10;
				const padY = 5;
				const bx = Math.max(4, Math.min(imgW - tw - padX * 2 - 4, x1 - padX));
				const by = Math.max(4, Math.min(imgH - th - padY * 2 - 4, y1 - th * 0.5 - padY));

				cr.save?.();
				try {
					const isInk = r < 0.2 && g < 0.2 && b < 0.2;
					cr.setSourceRGBA?.(isInk ? 0.96 : 0.06, isInk ? 0.96 : 0.07, isInk ? 0.98 : 0.09, 0.84);
					cr.newPath?.();
					appendRoundedRect(cr, bx, by, tw + padX * 2, th + padY * 2, 7);
					cr.fill?.();

					cr.setSourceRGBA?.(r, g, b, 0.45);
					cr.setLineWidth?.(1);
					cr.newPath?.();
					appendRoundedRect(cr, bx, by, tw + padX * 2, th + padY * 2, 7);
					cr.stroke?.();
				} finally {
					cr.restore?.();
				}

				drawTextFn?.(cr, text, bx + padX, by + padY, {
					font,
					color: rgbaToCss(item.color),
					align: 'left'
				});
				continue;
			}

			if (item.tool === 'callout') {
				const label = String(item.calloutNumber ?? 1);
				const radius = Math.max(13, lw * 2.2 + 7);
				const cx = Math.max(radius + 2, Math.min(imgW - radius - 2, x1));
				const cy = Math.max(radius + 2, Math.min(imgH - radius - 2, y1));
				const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;

				cr.save?.();
				try {
					cr.setSourceRGBA?.(r, g, b, a);
					cr.newPath?.();
					cr.arc?.(cx, cy, radius, 0, Math.PI * 2);
					cr.fill?.();

					const borderCol = lum > 0.55 ? 0.08 : 1;
					cr.setSourceRGBA?.(borderCol, borderCol, borderCol, 0.85);
					cr.setLineWidth?.(2);
					cr.newPath?.();
					cr.arc?.(cx, cy, radius, 0, Math.PI * 2);
					cr.stroke?.();
				} finally {
					cr.restore?.();
				}

				const fontPx = Math.max(12, Math.round(radius * 1.05));
				const font = `Sans Bold ${fontPx}px`;
				const metrics = measureTextFn
					? measureTextFn(cr, label, { font })
					: { width: label.length * fontPx * 0.6, height: fontPx * 1.2 };
				const tw = metrics.width > 0 ? metrics.width : label.length * fontPx * 0.6;
				const th = metrics.height > 0 ? metrics.height : fontPx * 1.2;
				drawTextFn?.(cr, label, cx - tw / 2, cy - th / 2, {
					font,
					color: lum > 0.55 ? '#101216' : '#ffffff',
					align: 'left'
				});
			}
		}
	} finally {
		cr.restore?.();
	}
}
