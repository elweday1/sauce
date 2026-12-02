/**
 * Pure 8-column grid packing & order-invariant spatial drop solver.
 *
 * Uses completely opaque `string` item IDs — zero hardcoded widget IDs.
 */

export type GridSlotSpan = 1 | 2 | 4 | 6 | 8;

export interface GridWidgetItem {
	id: string;
	span: GridSlotSpan;
}

export interface PlacedGridWidget extends GridWidgetItem {
	col: number;
	row: number;
	colspan: number;
}

export interface DropRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export const CC_TOTAL_COLS = 8;

/** Packs arbitrary 1/2/4/6/8-slot widgets cleanly into an 8-column grid with zero overlaps. */
export function placeWidgets(items: readonly GridWidgetItem[]): PlacedGridWidget[] {
	const out: PlacedGridWidget[] = [];
	let col = 0;
	let row = 0;
	for (const item of items) {
		const span = Math.max(1, Math.min(CC_TOTAL_COLS, item.span));
		if (col + span > CC_TOTAL_COLS) {
			row++;
			col = 0;
		}
		out.push({ ...item, col, row, colspan: span });
		col += span;
		if (col >= CC_TOTAL_COLS) {
			row++;
			col = 0;
		}
	}
	return out;
}

/**
 * Order-invariant spatial drop-index solver.
 *
 * Evaluates every possible insertion index `0..N-1` over the fixed `others` array so the
 * candidate slot rectangles are 100% invariant to where `dragId` currently sits.
 */
export function computeDropIndex(
	items: readonly GridWidgetItem[],
	dragId: string,
	targetX: number,
	targetY: number,
	slotToRect: (slot: { col: number; row: number; colspan: number }) => DropRect,
	hysteresisPx = 7
): number {
	const currentIdx = items.findIndex((w) => w.id === dragId);
	if (currentIdx < 0) return -1;
	const dragged = items[currentIdx];
	const others = items.filter((w) => w.id !== dragId);

	let bestIdx = currentIdx;
	let bestScore = Number.POSITIVE_INFINITY;
	let currentScore = Number.POSITIVE_INFINITY;

	const candidate: GridWidgetItem[] = new Array(items.length);
	for (let idx = 0; idx <= others.length; idx++) {
		for (let i = 0; i < idx; i++) candidate[i] = others[i];
		candidate[idx] = dragged;
		for (let i = idx; i < others.length; i++) candidate[i + 1] = others[i];

		const placed = placeWidgets(candidate);
		const slot = placed[idx];
		const r = slotToRect(slot);
		const rcx = r.x + r.w * 0.5;
		const rcy = r.y + r.h * 0.5;

		const dyEdge =
			targetY < r.y ? r.y - targetY : targetY > r.y + r.h ? targetY - (r.y + r.h) : 0;
		const dyCenter = Math.abs(targetY - rcy);
		const dxCenter = Math.abs(targetX - rcx);
		const score = dyEdge * 5.0 + dyCenter * 0.35 + dxCenter * 0.55;

		if (idx === currentIdx) currentScore = score;
		if (score < bestScore) {
			bestScore = score;
			bestIdx = idx;
		}
	}

	if (bestIdx !== currentIdx && currentScore - bestScore < hysteresisPx) {
		return currentIdx;
	}
	return bestIdx;
}
