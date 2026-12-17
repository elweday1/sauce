/**
 * Pure TypeScript Rectangular Box Selection Geometry & State Helpers
 * (`src/modules/capture/selection.ts`).
 *
 * ZERO GTK/GI imports and ZERO side effects — shared by Screenshot, Record, Lens,
 * and unit tests for uniform hit-testing, cursor feedback, resizing, and dragging.
 */

export interface SelectionBoxRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export type BoxResizeHandle = 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'e' | 'w';
export type BoxHitKind = BoxResizeHandle | 'inside' | 'outside';
export type BoxDragKind = 'none' | 'draw' | 'move' | BoxResizeHandle;

const DEFAULT_MIN_BOX_SIZE = 14;

/** Checks whether a hit classification is one of the 4 circular corner resize grips. */
export function isCornerHit(hit: BoxHitKind): hit is 'nw' | 'ne' | 'sw' | 'se' {
	return hit === 'nw' || hit === 'ne' || hit === 'sw' || hit === 'se';
}

/** Checks whether a hit classification is any corner or edge resize handle. */
export function isResizeHit(hit: BoxHitKind): hit is BoxResizeHandle {
	return hit !== 'inside' && hit !== 'outside';
}

/** Clamps a selection box cleanly within `[0, canvasW] × [0, canvasH]` respecting `minSize`. */
export function clampSelectionRect(
	rect: SelectionBoxRect,
	canvasW: number,
	canvasH: number,
	minSize = DEFAULT_MIN_BOX_SIZE
): SelectionBoxRect {
	const safeW = Math.max(minSize, Math.round(canvasW || 1920));
	const safeH = Math.max(minSize, Math.round(canvasH || 1080));
	const cw = Math.round(Math.max(minSize, Math.min(safeW, rect.w)));
	const ch = Math.round(Math.max(minSize, Math.min(safeH, rect.h)));
	const cx = Math.round(Math.max(0, Math.min(safeW - cw, rect.x)));
	const cy = Math.round(Math.max(0, Math.min(safeH - ch, rect.y)));
	return { x: cx, y: cy, w: cw, h: ch };
}

/**
 * Circular corner hit zones + outward-biased edge hit bands so handles feel effortless
 * along/outside the border without hijacking interior text selection or movement.
 */
export function hitTestSelectionBox(
	rect: SelectionBoxRect | null,
	x: number,
	y: number,
	opts?: { handleRadius?: number; insidePad?: number; minSize?: number }
): BoxHitKind {
	const minSize = opts?.minSize ?? DEFAULT_MIN_BOX_SIZE;
	if (!rect || rect.w < minSize || rect.h < minSize) {
		return 'outside';
	}

	const { x: rx, y: ry, w: rw, h: rh } = rect;
	const outR = Math.max(6, opts?.handleRadius ?? 12);
	const cornerR = Math.min(outR + 2, Math.max(8, Math.floor(Math.min(rw, rh) / 2.5)));

	const corners: Array<{ kind: 'nw' | 'ne' | 'sw' | 'se'; cx: number; cy: number }> = [
		{ kind: 'nw', cx: rx, cy: ry },
		{ kind: 'ne', cx: rx + rw, cy: ry },
		{ kind: 'sw', cx: rx, cy: ry + rh },
		{ kind: 'se', cx: rx + rw, cy: ry + rh }
	];
	let bestCorner: 'nw' | 'ne' | 'sw' | 'se' | null = null;
	let bestCornerDist = Infinity;
	for (const c of corners) {
		const d = Math.hypot(x - c.cx, y - c.cy);
		if (d <= cornerR && d < bestCornerDist) {
			bestCornerDist = d;
			bestCorner = c.kind;
		}
	}
	if (bestCorner) return bestCorner;

	const inR = Math.max(
		4,
		Math.min(opts?.insidePad ?? Math.round(outR * 0.5), Math.floor(Math.min(rw, rh) / 4))
	);
	const inXSpan = x >= rx - outR && x <= rx + rw + outR;
	const inYSpan = y >= ry - outR && y <= ry + rh + outR;

	if (inXSpan && y >= ry - outR && y <= ry + inR) return 'n';
	if (inXSpan && y >= ry + rh - inR && y <= ry + rh + outR) return 's';
	if (inYSpan && x >= rx - outR && x <= rx + inR) return 'w';
	if (inYSpan && x >= rx + rw - inR && x <= rx + rw + outR) return 'e';

	if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) return 'inside';
	return 'outside';
}

/** Maps a hit result + interaction context to an exact Wayland/CSS cursor name. */
export function cursorForBoxHit(
	hit: BoxHitKind,
	opts?: { overText?: boolean; draggingMove?: boolean; canMoveInside?: boolean }
): string {
	switch (hit) {
		case 'nw':
		case 'se':
			return 'nwse-resize';
		case 'ne':
		case 'sw':
			return 'nesw-resize';
		case 'n':
		case 's':
			return 'ns-resize';
		case 'e':
		case 'w':
			return 'ew-resize';
		case 'inside':
			if (opts?.overText) return 'text';
			if (opts?.canMoveInside !== false) {
				return opts?.draggingMove ? 'grabbing' : 'grab';
			}
			return 'crosshair';
		default:
			return opts?.overText ? 'text' : 'crosshair';
	}
}

/**
 * Pure box geometry update for `draw` (with optional `Shift` square lock), `move`,
 * and all 8 `nw/ne/sw/se/n/s/e/w` resize handles, always clamped inside the canvas.
 */
export function computeBoxDragRect(
	kind: Exclude<BoxDragKind, 'none'>,
	startRect: SelectionBoxRect,
	baseX: number,
	baseY: number,
	curX: number,
	curY: number,
	canvasW: number,
	canvasH: number,
	opts?: { shiftHeld?: boolean; minSize?: number }
): SelectionBoxRect {
	const minSize = opts?.minSize ?? DEFAULT_MIN_BOX_SIZE;
	const maxW = Math.max(minSize, Math.round(canvasW || 1920));
	const maxH = Math.max(minSize, Math.round(canvasH || 1080));
	const bx = Math.max(0, Math.min(maxW, baseX));
	const by = Math.max(0, Math.min(maxH, baseY));
	const cx = Math.max(0, Math.min(maxW, curX));
	const cy = Math.max(0, Math.min(maxH, curY));
	const dx = cx - bx;
	const dy = cy - by;

	if (kind === 'draw') {
		if (opts?.shiftHeld) {
			const side = Math.max(Math.abs(dx), Math.abs(dy));
			const availW = dx >= 0 ? maxW - bx : bx;
			const availH = dy >= 0 ? maxH - by : by;
			const clampedSide = Math.max(0, Math.min(side, availW, availH));
			const endX = bx + (dx >= 0 ? clampedSide : -clampedSide);
			const endY = by + (dy >= 0 ? clampedSide : -clampedSide);
			const x = Math.round(Math.min(bx, endX));
			const y = Math.round(Math.min(by, endY));
			const x2 = Math.round(Math.max(bx, endX));
			const y2 = Math.round(Math.max(by, endY));
			return { x, y, w: x2 - x, h: y2 - y };
		}
		const x = Math.round(Math.min(bx, cx));
		const y = Math.round(Math.min(by, cy));
		const x2 = Math.round(Math.max(bx, cx));
		const y2 = Math.round(Math.max(by, cy));
		return { x, y, w: x2 - x, h: y2 - y };
	}

	if (kind === 'move') {
		const rw = Math.max(1, Math.min(maxW, Math.round(startRect.w)));
		const rh = Math.max(1, Math.min(maxH, Math.round(startRect.h)));
		const nx = Math.round(Math.max(0, Math.min(maxW - rw, startRect.x + dx)));
		const ny = Math.round(Math.max(0, Math.min(maxH - rh, startRect.y + dy)));
		return { x: nx, y: ny, w: rw, h: rh };
	}

	let left = Math.round(startRect.x);
	let top = Math.round(startRect.y);
	let right = Math.round(startRect.x + startRect.w);
	let bottom = Math.round(startRect.y + startRect.h);

	if (kind.includes('w')) left = Math.round(Math.min(right - minSize, Math.max(0, startRect.x + dx)));
	if (kind.includes('e')) right = Math.round(Math.max(left + minSize, Math.min(maxW, startRect.x + startRect.w + dx)));
	if (kind.includes('n')) top = Math.round(Math.min(bottom - minSize, Math.max(0, startRect.y + dy)));
	if (kind.includes('s')) bottom = Math.round(Math.max(top + minSize, Math.min(maxH, startRect.y + startRect.h + dy)));

	return {
		x: left,
		y: top,
		w: Math.max(minSize, right - left),
		h: Math.max(minSize, bottom - top)
	};
}
