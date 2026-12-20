/**
 * Canvas drawing for the capture overlay (pure cairo drawing; all mutable
 * overlay state is passed in via `CaptureDrawState`).
 */
import { createWrappedTextLayout, drawCanvasText, measureCanvasText } from '#ui/canvas-text';
import { isReducedMotion } from '#ui/motion';
import { desktopStyle, sampleWidgetPalette } from '#ui/theme';
import type { VisibleWindowRect } from './deps.types.ts';
import { captureEngine, type CaptureRect } from './capture-engine.svelte.ts';
import type { buildSelectedLineRects, buildUniformLineSegments } from './cts-analysis.ts';

export const CAPTURE_MIN_SEL = 14;

export interface CaptureDrawState {
	liveConnector: string;
	liveSel: CaptureRect | null;
	activeDrag: string;
	annotToolbarOpen: boolean;
	annotTool: string;
	hoverConnector: string;
	hoveredWinRect: VisibleWindowRect | null;
	lensShimmerElapsed: number;
	lensScanPhase: number;
	lensSegments: ReturnType<typeof buildUniformLineSegments>;
	lensSelectedRects: ReturnType<typeof buildSelectedLineRects>;
	lensHoveredSegmentIdx: number;
	touchFriendly: boolean;
	stylusActive: boolean;
	accent: [number, number, number];
	drawAnnotations: (cr: any, width: number, height: number, connector: string) => void;
}

export function roundedPath(cr: any, x: number, y: number, w: number, h: number, r: number): void {
	const rad = Math.min(r, w / 2, h / 2);
	cr.newSubPath();
	cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
	cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
	cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
	cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
	cr.closePath();
}

function drawCornerBrackets(
	cr: any,
	x: number,
	y: number,
	w: number,
	h: number,
	rad: number,
	r: number,
	g: number,
	b: number
): void {
	const brLen = Math.max(10, Math.min(22, w * 0.24, h * 0.24));
	const brR = Math.min(rad, brLen * 0.7);
	const x2 = x + w;
	const y2 = y + h;

	cr.save();
	cr.setLineCap?.(1);
	cr.setLineJoin?.(1);
	cr.setSourceRGBA(r, g, b, 0.98);
	cr.setLineWidth(3);

	cr.newPath();
	cr.moveTo(x, y + brLen);
	if (brR > 0) cr.arc(x + brR, y + brR, brR, Math.PI, (3 * Math.PI) / 2);
	else cr.lineTo(x, y);
	cr.lineTo(x + brLen, y);
	cr.stroke();

	cr.newPath();
	cr.moveTo(x2 - brLen, y);
	if (brR > 0) cr.arc(x2 - brR, y + brR, brR, -Math.PI / 2, 0);
	else cr.lineTo(x2, y);
	cr.lineTo(x2, y + brLen);
	cr.stroke();

	cr.newPath();
	cr.moveTo(x2, y2 - brLen);
	if (brR > 0) cr.arc(x2 - brR, y2 - brR, brR, 0, Math.PI / 2);
	else cr.lineTo(x2, y2);
	cr.lineTo(x2 - brLen, y2);
	cr.stroke();

	cr.newPath();
	cr.moveTo(x + brLen, y2);
	if (brR > 0) cr.arc(x + brR, y2 - brR, brR, Math.PI / 2, Math.PI);
	else cr.lineTo(x, y2);
	cr.lineTo(x, y2 - brLen);
	cr.stroke();
	cr.restore();
}

function drawScanAnalysis(
	cr: any,
	clipRect: CaptureRect,
	rad: number,
	lens: NonNullable<typeof captureEngine.lens>,
	pal: ReturnType<typeof sampleWidgetPalette>,
	corner: string,
	st: CaptureDrawState
): void {
	const [pr, pg, pb] = pal.primary;
	const [sr, sg, sb] = pal.secondary;

	// Analyzing shimmer sweep inside viewfinder
	if (lens.analyzing && !isReducedMotion()) {
		cr.save();
		cr.newPath();
		if (rad > 0) roundedPath(cr, clipRect.x, clipRect.y, clipRect.w, clipRect.h, rad);
		else cr.rectangle(clipRect.x, clipRect.y, clipRect.w, clipRect.h);
		cr.clip();
		const sweepX = clipRect.x - clipRect.w * 0.4 + st.lensScanPhase * clipRect.w * 1.8;
		const bandW = Math.max(48, clipRect.w * 0.35);
		cr.newPath();
		cr.moveTo(sweepX, clipRect.y);
		cr.lineTo(sweepX + bandW, clipRect.y);
		cr.lineTo(sweepX + bandW - clipRect.h * 0.35, clipRect.y + clipRect.h);
		cr.lineTo(sweepX - clipRect.h * 0.35, clipRect.y + clipRect.h);
		cr.closePath();
		cr.setSourceRGBA(sr, sg, sb, 0.14);
		cr.fill();
		cr.restore();
	}

	// Live Text uniform line ribbons & in-place translated plates (hidden during drag or drawing)
	if (st.activeDrag !== 'none' || st.annotTool !== 'select') return;

	if (lens.showTranslationOverlay && lens.translations.length > 0) {
		const sansFont = desktopStyle.getToken<string>('typography.font', 'Adwaita Sans');
		const lineById = new Map(lens.lines.map((l) => [l.id, l]));
		const inkColor = 'rgba(246, 249, 255, 0.98)';
		const plateRad = corner === 'sharp' ? 0 : 6;

		for (const tr of lens.translations) {
			const line = lineById.get(tr.lineId);
			if (!line || !tr.translated) continue;

			const padX = 4;
			const padY = 2;
			const bx = Math.max(clipRect.x + 2, line.x - padX);
			const by = Math.max(clipRect.y + 2, line.y - padY);
			const bw = Math.min(clipRect.x + clipRect.w - bx - 2, line.w + padX * 2);
			const bh = Math.max(16, line.h + padY * 2);

			cr.newPath();
			roundedPath(cr, bx, by, bw, bh, plateRad);
			cr.setSourceRGBA(0.055, 0.067, 0.094, 0.92);
			cr.fill();

			cr.newPath();
			roundedPath(cr, bx, by, bw, bh, plateRad);
			cr.setSourceRGBA(sr, sg, sb, 0.36);
			cr.setLineWidth(1);
			cr.stroke();

			const pxFont = Math.max(10, Math.min(24, Math.round(line.h * 0.72)));
			const layout = createWrappedTextLayout(cr, tr.translated, {
				fontFamily: sansFont,
				fontWeight: 'medium',
				fontSizePx: pxFont,
				maxWidth: Math.max(24, bw - 6)
			});
			cr.save();
			cr.newPath();
			roundedPath(cr, bx, by, bw, bh, plateRad);
			cr.clip();
			if (layout) {
				const textY = by + Math.max(1, Math.round((bh - Math.min(bh, layout.height)) / 2));
				layout.draw(cr, bx + 4, textY, inkColor);
			} else {
				drawCanvasText(cr, tr.translated, bx + 4, by + 2, {
					font: `${sansFont} Medium ${Math.max(8, Math.round(pxFont * 0.75))}`,
					color: inkColor,
					maxWidth: Math.max(24, bw - 6),
					ellipsis: true
				});
			}
			cr.restore();
		}
		return;
	}

	if (st.lensSegments.length > 0) {
		const segRad = corner === 'sharp' ? 0 : 4;
		for (let si = 0; si < st.lensSegments.length; si++) {
			const seg = st.lensSegments[si];
			const isHovered = st.lensHoveredSegmentIdx === si;
			cr.newPath();
			roundedPath(cr, seg.x - 4, seg.y - 2, seg.w + 8, seg.h + 4, segRad);
			if (isHovered) {
				cr.setSourceRGBA(sr, sg, sb, 0.18);
				cr.fillPreserve();
				cr.setSourceRGBA(sr, sg, sb, 0.52);
				cr.setLineWidth(1);
				cr.stroke();
			} else {
				cr.setSourceRGBA(pr, pg, pb, 0.11);
				cr.fillPreserve();
				cr.setSourceRGBA(sr, sg, sb, 0.28);
				cr.setLineWidth(1);
				cr.stroke();
			}
		}
		for (const bar of st.lensSelectedRects) {
			cr.newPath();
			roundedPath(cr, bar.x - 2, bar.y - 2, bar.w + 4, bar.h + 4, segRad);
			cr.setSourceRGBA(pr, pg, pb, 0.44);
			cr.fillPreserve();
			cr.setSourceRGBA(sr, sg, sb, 0.92);
			cr.setLineWidth(1.4);
			cr.stroke();
		}
	}
}

export function drawCaptureCanvas(
	widget: any,
	cr: any,
	width: number,
	height: number,
	connector: string,
	st: CaptureDrawState
): void {
	const isScan = captureEngine.mode === 'screenshot' && captureEngine.scanEnabled;
	const activeLens =
		isScan && captureEngine.lens && captureEngine.lens.connector === connector
			? captureEngine.lens
			: null;
	const pal = isScan ? sampleWidgetPalette(widget) : null;
	const [ar, ag, ab] = pal ? pal.secondary : st.accent;
	const monoFont = desktopStyle.getToken<string>('typography.mono', 'Adwaita Mono');
	const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
	const boxRad = corner === 'sharp' ? 0 : corner === 'crisp' ? 4 : isScan ? 10 : 8;
	const badgeRadBase = corner === 'sharp' ? 0 : corner === 'crisp' ? 3 : 999;

	cr.save();

	// Opening Scan perimeter shimmer wave when scanEnabled is active
	if (isScan && pal && st.lensShimmerElapsed < 0.52 && !isReducedMotion()) {
		const t = st.lensShimmerElapsed / 0.52;
		const fade = Math.max(0, 1 - t);
		for (let ring = 0; ring < 3; ring++) {
			const inset = 2 + ring * 5;
			const a = fade * (0.34 - ring * 0.09);
			cr.newPath();
			roundedPath(
				cr,
				inset,
				inset,
				Math.max(8, width - inset * 2),
				Math.max(8, height - inset * 2),
				Math.max(0, boxRad + 6 - ring * 2)
			);
			cr.setSourceRGBA(ar, ag, ab, a);
			cr.setLineWidth(4 - ring);
			cr.stroke();
		}
	}

	const isSelectedOutput =
		connector === captureEngine.activeOutputConnector || !captureEngine.activeOutputConnector;

	if (captureEngine.scope === 'screen') {
		if (activeLens && pal) {
			drawScanAnalysis(cr, { x: 0, y: 0, w: width, h: height }, 0, activeLens, pal, corner, st);
		}
		st.drawAnnotations(cr, width, height, connector);
		if (isSelectedOutput) {
			cr.setSourceRGBA(ar, ag, ab, 0.08);
			cr.rectangle(0, 0, width, height);
			cr.fill();
			cr.setSourceRGBA(ar, ag, ab, 0.9);
			cr.setLineWidth(4);
			cr.rectangle(2, 2, width - 4, height - 4);
			cr.stroke();
		} else {
			cr.setSourceRGBA(0.03, 0.04, 0.07, 0.42);
			cr.rectangle(0, 0, width, height);
			cr.fill();
		}
		cr.restore();
		return;
	}

	if (captureEngine.scope === 'window') {
		st.drawAnnotations(cr, width, height, connector);
		cr.setSourceRGBA(0.04, 0.05, 0.08, 0.28);
		cr.rectangle(0, 0, width, height);
		cr.fill();
		cr.restore();
		return;
	}

	const sel =
		st.liveConnector === connector && st.liveSel
			? st.liveSel
			: activeLens
				? activeLens.rect
				: null;
	const hasRect = Boolean(sel && sel.w >= 4 && sel.h >= 4);
	const winSnap =
		!hasRect &&
		st.activeDrag === 'none' &&
		!st.annotToolbarOpen &&
		st.hoverConnector === connector
			? st.hoveredWinRect
			: null;

	if (hasRect && sel) {
		cr.setFillRule?.(1); // EVEN_ODD
		cr.newPath();
		cr.rectangle(0, 0, width, height);
		roundedPath(cr, sel.x, sel.y, sel.w, sel.h, boxRad);
		cr.setSourceRGBA(0.03, 0.04, 0.07, isScan ? 0.46 : 0.48);
		cr.fill();
		cr.setFillRule?.(0);

		if (activeLens && pal) {
			drawScanAnalysis(cr, sel, boxRad, activeLens, pal, corner, st);
		}

		// Rule-of-thirds guides during drag/resize
		if (st.activeDrag !== 'none' && sel.w >= 80 && sel.h >= 80) {
			cr.setSourceRGBA(1, 1, 1, 0.16);
			cr.setLineWidth(1);
			for (let k = 1; k <= 2; k++) {
				const gx = Math.round(sel.x + (sel.w * k) / 3) + 0.5;
				const gy = Math.round(sel.y + (sel.h * k) / 3) + 0.5;
				cr.moveTo(gx, sel.y + 4);
				cr.lineTo(gx, sel.y + sel.h - 4);
				cr.moveTo(sel.x + 4, gy);
				cr.lineTo(sel.x + sel.w - 4, gy);
			}
			cr.stroke();
		}

		// Selection rim (+ crisp Lens corner brackets when Scan is enabled)
		cr.newPath();
		roundedPath(cr, sel.x + 0.5, sel.y + 0.5, sel.w - 1, sel.h - 1, boxRad);
		cr.setSourceRGBA(ar, ag, ab, isScan ? 0.56 : 0.95);
		cr.setLineWidth(isScan ? 1.4 : 2);
		cr.stroke();

		if (isScan) {
			drawCornerBrackets(cr, sel.x, sel.y, sel.w, sel.h, boxRad, ar, ag, ab);
		}

		// Resize grip dots (hidden during active scan sweep)
		if (!activeLens?.analyzing && sel.w >= CAPTURE_MIN_SEL && sel.h >= CAPTURE_MIN_SEL) {
			const rOuter = st.touchFriendly || st.stylusActive ? 8.5 : 5;
			const rInner = st.touchFriendly || st.stylusActive ? 6.0 : 3.5;
			const corners = [
				[sel.x, sel.y],
				[sel.x + sel.w, sel.y],
				[sel.x, sel.y + sel.h],
				[sel.x + sel.w, sel.y + sel.h]
			];
			for (const [cx, cy] of corners) {
				cr.newSubPath();
				cr.arc(cx, cy, rOuter, 0, Math.PI * 2);
				cr.setSourceRGBA(0.08, 0.1, 0.14, 0.92);
				cr.fill();

				cr.newSubPath();
				cr.arc(cx, cy, rInner, 0, Math.PI * 2);
				cr.setSourceRGBA(1, 1, 1, 0.96);
				cr.fill();

				cr.newSubPath();
				cr.arc(cx, cy, rInner, 0, Math.PI * 2);
				cr.setSourceRGBA(ar, ag, ab, 0.96);
				cr.setLineWidth(1.5);
				cr.stroke();
			}
		}

		// Dimension badge (in Scan mode only while dragging to keep scanned text uncluttered)
		if (!isScan || st.activeDrag !== 'none') {
			const outInfo = captureEngine.getOutputInfo(connector);
			const physW = Math.round(sel.w * (outInfo.scale || 1));
			const physH = Math.round(sel.h * (outInfo.scale || 1));
			const badgeText = `${physW} × ${physH}`;
			const font = `${monoFont} Medium 9.5`;
			const metrics = measureCanvasText(cr, badgeText, { font });
			if (metrics.width > 0 && metrics.height > 0) {
				const padX = 9;
				const padY = 4;
				const pillW = metrics.width + padX * 2;
				const pillH = metrics.height + padY * 2;
				const pillX = Math.max(8, Math.min(width - pillW - 8, sel.x));
				const pillY = sel.y - pillH - 8 >= 8 ? sel.y - pillH - 8 : sel.y + 8;

				cr.newPath();
				roundedPath(cr, pillX, pillY, pillW, pillH, Math.min(badgeRadBase, pillH / 2));
				cr.setSourceRGBA(0.08, 0.09, 0.13, 0.88);
				cr.fill();
				drawCanvasText(cr, badgeText, pillX + padX, pillY + padY, {
					font,
					color: 'rgba(242, 247, 255, 0.96)'
				});
			}
		}
	} else if (winSnap) {
		cr.setFillRule?.(1); // EVEN_ODD
		cr.newPath();
		cr.rectangle(0, 0, width, height);
		roundedPath(cr, winSnap.x, winSnap.y, winSnap.w, winSnap.h, boxRad);
		cr.setSourceRGBA(0.03, 0.04, 0.07, 0.42);
		cr.fill();
		cr.setFillRule?.(0);

		cr.newPath();
		roundedPath(
			cr,
			winSnap.x + 1,
			winSnap.y + 1,
			Math.max(2, winSnap.w - 2),
			Math.max(2, winSnap.h - 2),
			boxRad
		);
		cr.setSourceRGBA(ar, ag, ab, 0.92);
		cr.setLineWidth(2.4);
		cr.stroke();

		const rawName = winSnap.title || winSnap.appId || 'Window';
		const shortName = rawName.length > 34 ? `${rawName.slice(0, 33)}…` : rawName;
		const winLabel = `${shortName} · Click to snap`;
		const font = `${monoFont} Medium 9`;
		const metrics = measureCanvasText(cr, winLabel, { font });
		if (metrics.width > 0 && metrics.height > 0) {
			const padX = 10;
			const padY = 5;
			const pillW = metrics.width + padX * 2;
			const pillH = metrics.height + padY * 2;
			const pillX = Math.max(8, Math.min(width - pillW - 8, winSnap.x + 10));
			const pillY = winSnap.y - pillH - 8 >= 8 ? winSnap.y - pillH - 8 : winSnap.y + 10;
			cr.newPath();
			roundedPath(cr, pillX, pillY, pillW, pillH, Math.min(badgeRadBase, pillH / 2));
			cr.setSourceRGBA(0.08, 0.09, 0.13, 0.9);
			cr.fill();
			drawCanvasText(cr, winLabel, pillX + padX, pillY + padY, {
				font,
				color: 'rgba(242, 247, 255, 0.96)'
			});
		}
	} else {
		cr.setSourceRGBA(0.03, 0.04, 0.07, isScan ? 0.22 : 0.36);
		cr.rectangle(0, 0, width, height);
		cr.fill();
	}

	st.drawAnnotations(cr, width, height, connector);
	cr.restore();
}
