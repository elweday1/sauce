/**
 * Pure grid packing, order-invariant spatial collision detection, and fluid magnetic
 * resize math for `svelte-gjs/dnd`.
 *
 * Framework-free and allocation-light so it works identically at 180Hz in GTK4/GJS and
 * in pure Node unit tests.
 */

export interface SortableGridItem<TId extends string = string> {
	id: TId;
	span: number;
	/** Optional vertical row span (defaults to `1`). */
	rowSpan?: number;
}

export interface GridSlot {
	col: number;
	row: number;
	colspan: number;
	/** Optional vertical row span (always set to `>= 1` on returned `PlacedGridItem`s). */
	rowspan?: number;
}

export interface PlacedGridItem<TId extends string = string>
	extends SortableGridItem<TId>,
		GridSlot {
	rowspan: number;
}

export interface GridBox {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface MagneticResizeResult {
	/** Smooth continuous visual width (px) with subtle detent pull & elastic boundary stretch. */
	displayWidthPx: number;
	/** Nearest allowed column span (with midpoint hysteresis). */
	snappedSpan: number;
	/** Exact pixel width of `snappedSpan`. */
	snapWidthPx: number;
}

export interface MagneticResize2DOptions {
	rawWidthPx: number;
	rawHeightPx: number;
	allowedSpans: readonly number[];
	allowedRowSpans: readonly number[];
	spanToWidth: (span: number) => number;
	rowSpanToHeight: (rowSpan: number) => number;
	maxWidthPx: number;
	maxHeightPx?: number;
	currentSpan?: number;
	currentRowSpan?: number;
}

export interface MagneticResize2DResult extends MagneticResizeResult {
	/** Smooth continuous visual height (px) with subtle detent pull & elastic boundary stretch. */
	displayHeightPx: number;
	/** Nearest allowed row span (with midpoint hysteresis). */
	snappedRowSpan: number;
	/** Exact pixel height of `snappedRowSpan`. */
	snapHeightPx: number;
}

/**
 * Immutable helper that moves an element from `fromIndex` to `toIndex`, returning a new array.
 * Mirrors `@dnd-kit/sortable`'s `arrayMove`.
 */
export function arrayMove<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
	if (list.length === 0) return [];
	const from = Math.max(0, Math.min(list.length - 1, fromIndex));
	const to = Math.max(0, Math.min(list.length - 1, toIndex));
	if (from === to) return [...list];
	const next = [...list];
	const [item] = next.splice(from, 1);
	next.splice(to, 0, item);
	return next;
}

/**
 * Immutable helper that transfers an element from `source[fromIndex]` into `target[toIndex]`.
 * Ideal for cross-container Kanban columns, playlists, and dual-pane lists.
 */
export function arrayTransfer<T>(
	source: readonly T[],
	target: readonly T[],
	fromIndex: number,
	toIndex: number
): { source: T[]; target: T[] } {
	if (fromIndex < 0 || fromIndex >= source.length) {
		return { source: [...source], target: [...target] };
	}
	const nextSource = [...source];
	const [moved] = nextSource.splice(fromIndex, 1);
	const clampedTo = Math.max(0, Math.min(target.length, toIndex));
	const nextTarget = [...target];
	nextTarget.splice(clampedTo, 0, moved);
	return { source: nextSource, target: nextTarget };
}

/**
 * Order-invariant 1D spatial drop-index solver for vertical lists and horizontal bars/tabs.
 * Supports variable item sizes and guarantees zero ping-pong oscillation.
 */
export function computeListDropIndex<TId extends string = string>(
	items: readonly TId[],
	dragId: TId,
	targetPos: number,
	getSize: (id: TId) => number,
	gap: number,
	hysteresisPx = 6
): number {
	const currentIdx = items.indexOf(dragId);
	if (currentIdx < 0) return -1;
	const others = items.filter((id) => id !== dragId);
	const dragSize = getSize(dragId);

	let bestIdx = currentIdx;
	let bestDist = Number.POSITIVE_INFINITY;
	let currentDist = Number.POSITIVE_INFINITY;

	let cursor = 0;
	for (let idx = 0; idx <= others.length; idx++) {
		const center = cursor + dragSize * 0.5;
		const dist = Math.abs(targetPos - center);
		if (idx === currentIdx) currentDist = dist;
		if (dist < bestDist) {
			bestDist = dist;
			bestIdx = idx;
		}
		if (idx < others.length) {
			cursor += getSize(others[idx]) + gap;
		}
	}

	if (bestIdx !== currentIdx && currentDist - bestDist < hysteresisPx) {
		return currentIdx;
	}
	return bestIdx;
}

function normalizeCols(cols: number): number {
	return Math.max(1, Math.round(Number.isFinite(cols) ? cols : 1));
}

function normalizeSpan(span: number, cols: number): number {
	if (!Number.isFinite(span)) return 1;
	return Math.max(1, Math.min(cols, Math.round(span)));
}

function normalizeRowSpan(rowSpan?: number): number {
	if (rowSpan === undefined || !Number.isFinite(rowSpan)) return 1;
	return Math.max(1, Math.round(rowSpan));
}

function hasAnyMultiRowItem<TId extends string>(items: readonly SortableGridItem<TId>[]): boolean {
	for (let i = 0; i < items.length; i++) {
		if (normalizeRowSpan(items[i].rowSpan) > 1) return true;
	}
	return false;
}

const BITMASK_MAX_COLS = 30;

function findFirstFreeBitmask(
	rows: number[],
	cols: number,
	span: number,
	rowSpan: number,
	startRow: number,
	outPos: { col: number; row: number }
): void {
	const fullRowMask = (1 << cols) - 1;
	const baseMask = (1 << span) - 1;
	const maxCol = cols - span;

	for (let row = startRow; ; row++) {
		const rMask = rows[row] ?? 0;
		if ((rMask & fullRowMask) === fullRowMask) continue;
		for (let col = 0; col <= maxCol; col++) {
			const mask = baseMask << col;
			if ((rMask & mask) !== 0) continue;
			let fits = true;
			for (let dr = 1; dr < rowSpan; dr++) {
				if (((rows[row + dr] ?? 0) & mask) !== 0) {
					fits = false;
					break;
				}
			}
			if (fits) {
				outPos.col = col;
				outPos.row = row;
				return;
			}
		}
	}
}

function markOccupiedBitmask(
	rows: number[],
	col: number,
	row: number,
	span: number,
	rowSpan: number
): void {
	const mask = ((1 << span) - 1) << col;
	const endRow = row + rowSpan;
	while (rows.length < endRow) rows.push(0);
	for (let r = row; r < endRow; r++) {
		rows[r] |= mask;
	}
}

function findFirstFreeBytes(
	rows: Uint8Array[],
	cols: number,
	span: number,
	rowSpan: number,
	startRow: number,
	outPos: { col: number; row: number }
): void {
	const maxCol = cols - span;
	for (let row = startRow; ; row++) {
		for (let col = 0; col <= maxCol; col++) {
			let fits = true;
			for (let dr = 0; dr < rowSpan; dr++) {
				const rowArr = rows[row + dr];
				if (!rowArr) continue;
				for (let dc = 0; dc < span; dc++) {
					if (rowArr[col + dc] !== 0) {
						fits = false;
						break;
					}
				}
				if (!fits) break;
			}
			if (fits) {
				outPos.col = col;
				outPos.row = row;
				return;
			}
		}
	}
}

function markOccupiedBytes(
	rows: Uint8Array[],
	cols: number,
	col: number,
	row: number,
	span: number,
	rowSpan: number
): void {
	const endRow = row + rowSpan;
	while (rows.length < endRow) rows.push(new Uint8Array(cols));
	for (let r = row; r < endRow; r++) {
		const rowArr = rows[r];
		for (let dc = 0; dc < span; dc++) {
			rowArr[col + dc] = 1;
		}
	}
}

function isByteRowFull(rowArr: Uint8Array | undefined): boolean {
	if (!rowArr) return false;
	for (let c = 0; c < rowArr.length; c++) {
		if (rowArr[c] === 0) return false;
	}
	return true;
}

/**
 * Packs arbitrary multi-column (and optional multi-row `colSpan × rowSpan`) items into an
 * N-column grid with zero overlaps.
 *
 * - When every item has `(item.rowSpan ?? 1) === 1`, preserves exact left-to-right sequential
 *   row packing (100% identical to 1D Control Center behavior).
 * - When any item has `rowSpan > 1`, uses a deterministic 2D grid occupancy packer scanning
 *   rows `0, 1, ...` left-to-right for the first free `span × rowSpan` rectangle.
 */
export function placeGridItems<TId extends string = string>(
	items: readonly SortableGridItem<TId>[],
	cols: number
): PlacedGridItem<TId>[] {
	const safeCols = normalizeCols(cols);
	const out: PlacedGridItem<TId>[] = [];

	if (!hasAnyMultiRowItem(items)) {
		let col = 0;
		let row = 0;
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			const span = normalizeSpan(item.span, safeCols);
			if (col + span > safeCols) {
				row++;
				col = 0;
			}
			out.push({ id: item.id, span, rowSpan: 1, col, row, colspan: span, rowspan: 1 });
			col += span;
			if (col >= safeCols) {
				row++;
				col = 0;
			}
		}
		return out;
	}

	const pos = { col: 0, row: 0 };
	let firstOpenRow = 0;

	if (safeCols <= BITMASK_MAX_COLS) {
		const rows: number[] = [];
		const fullRowMask = (1 << safeCols) - 1;
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			const span = normalizeSpan(item.span, safeCols);
			const rowSpan = normalizeRowSpan(item.rowSpan);
			findFirstFreeBitmask(rows, safeCols, span, rowSpan, firstOpenRow, pos);
			markOccupiedBitmask(rows, pos.col, pos.row, span, rowSpan);
			while (((rows[firstOpenRow] ?? 0) & fullRowMask) === fullRowMask) {
				firstOpenRow++;
			}
			out.push({
				id: item.id,
				span,
				rowSpan,
				col: pos.col,
				row: pos.row,
				colspan: span,
				rowspan: rowSpan
			});
		}
		return out;
	}

	const byteRows: Uint8Array[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const span = normalizeSpan(item.span, safeCols);
		const rowSpan = normalizeRowSpan(item.rowSpan);
		findFirstFreeBytes(byteRows, safeCols, span, rowSpan, firstOpenRow, pos);
		markOccupiedBytes(byteRows, safeCols, pos.col, pos.row, span, rowSpan);
		while (isByteRowFull(byteRows[firstOpenRow])) {
			firstOpenRow++;
		}
		out.push({
			id: item.id,
			span,
			rowSpan,
			col: pos.col,
			row: pos.row,
			colspan: span,
			rowspan: rowSpan
		});
	}
	return out;
}

// Pre-allocated scratch buffers for zero-GC-churn 180Hz grid drop solving
const scratchOthers: SortableGridItem<any>[] = [];
const scratchSlot: GridSlot = { col: 0, row: 0, colspan: 1, rowspan: 1 };
const scratchRowMasks: number[] = [];
const scratchPos = { col: 0, row: 0 };

function scoreGridCandidate(
	slot: GridSlot,
	targetX: number,
	targetY: number,
	slotToRect: (slot: GridSlot) => GridBox
): number {
	const r = slotToRect(slot);
	const rcx = r.x + r.w * 0.5;
	const rcy = r.y + r.h * 0.5;

	// Containment-first 2D spatial scoring: being inside a slot's X/Y bounds strongly dominates
	// over centers of neighboring narrow tiles, with row band and center distances breaking ties.
	const dxEdge = targetX < r.x ? r.x - targetX : targetX > r.x + r.w ? targetX - (r.x + r.w) : 0;
	const dyEdge = targetY < r.y ? r.y - targetY : targetY > r.y + r.h ? targetY - (r.y + r.h) : 0;
	const dyCenter = Math.abs(targetY - rcy);
	const dxCenter = Math.abs(targetX - rcx);
	return dyEdge * 4.5 + dxEdge * 2.5 + dyCenter * 0.25 + dxCenter * 0.25;
}

/**
 * Order-invariant spatial drop-index solver for both 1D (`rowSpan === 1`) and 2D (`rowSpan >= 1`)
 * mixed-size grids.
 *
 * Evaluates every candidate insertion index `0..N-1` over the invariant `others` list
 * (all items except `dragId`) incrementally in O(N) time with zero per-event heap allocations.
 * Because candidate placement depends only on the invariant `others` prefix (never on `dragId`'s
 * current index), ping-pong oscillation is mathematically impossible across both 1D and 2D tiles.
 */
export function computeGridDropIndex<TId extends string = string>(
	items: readonly SortableGridItem<TId>[],
	dragId: TId,
	targetX: number,
	targetY: number,
	cols: number,
	slotToRect: (slot: GridSlot) => GridBox,
	hysteresisPx = 7
): number {
	const safeCols = normalizeCols(cols);
	let currentIdx = -1;
	let multiRow = false;
	scratchOthers.length = 0;

	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		if (normalizeRowSpan(item.rowSpan) > 1) multiRow = true;
		if (item.id === dragId && currentIdx < 0) {
			currentIdx = i;
		} else {
			scratchOthers.push(item);
		}
	}
	if (currentIdx < 0) {
		scratchOthers.length = 0;
		return -1;
	}

	const dragged = items[currentIdx];
	const dragSpan = normalizeSpan(dragged.span, safeCols);
	const dragRowSpan = normalizeRowSpan(dragged.rowSpan);
	const othersLen = scratchOthers.length;

	let bestIdx = currentIdx;
	let bestScore = Number.POSITIVE_INFINITY;
	let currentScore = Number.POSITIVE_INFINITY;

	if (!multiRow) {
		// Exact 1D sequential fast path (100% identical to Control Center)
		let col = 0;
		let row = 0;
		scratchSlot.colspan = dragSpan;
		scratchSlot.rowspan = 1;

		for (let idx = 0; idx <= othersLen; idx++) {
			let dCol = col;
			let dRow = row;
			if (dCol + dragSpan > safeCols) {
				dRow++;
				dCol = 0;
			}
			scratchSlot.col = dCol;
			scratchSlot.row = dRow;

			const score = scoreGridCandidate(scratchSlot, targetX, targetY, slotToRect);
			if (idx === currentIdx) currentScore = score;
			if (score < bestScore) {
				bestScore = score;
				bestIdx = idx;
			}

			// Advance running pack cursor by `others[idx]` for the next insertion slot
			if (idx < othersLen) {
				const s = normalizeSpan(scratchOthers[idx].span, safeCols);
				if (col + s > safeCols) {
					row++;
					col = 0;
				}
				col += s;
				if (col >= safeCols) {
					row++;
					col = 0;
				}
			}
		}
	} else if (safeCols <= BITMASK_MAX_COLS) {
		// Incremental 2D bitmask occupancy path: prefix `others[0..idx-1]` determines
		// `dragged`'s exact `placeGridItems` slot in O(N) time with zero GC churn.
		scratchRowMasks.length = 0;
		const fullRowMask = (1 << safeCols) - 1;
		let firstOpenRow = 0;
		scratchSlot.colspan = dragSpan;
		scratchSlot.rowspan = dragRowSpan;

		for (let idx = 0; idx <= othersLen; idx++) {
			findFirstFreeBitmask(scratchRowMasks, safeCols, dragSpan, dragRowSpan, firstOpenRow, scratchPos);
			scratchSlot.col = scratchPos.col;
			scratchSlot.row = scratchPos.row;

			const score = scoreGridCandidate(scratchSlot, targetX, targetY, slotToRect);
			if (idx === currentIdx) currentScore = score;
			if (score < bestScore) {
				bestScore = score;
				bestIdx = idx;
			}

			if (idx < othersLen) {
				const other = scratchOthers[idx];
				const oSpan = normalizeSpan(other.span, safeCols);
				const oRowSpan = normalizeRowSpan(other.rowSpan);
				findFirstFreeBitmask(scratchRowMasks, safeCols, oSpan, oRowSpan, firstOpenRow, scratchPos);
				markOccupiedBitmask(scratchRowMasks, scratchPos.col, scratchPos.row, oSpan, oRowSpan);
				while (((scratchRowMasks[firstOpenRow] ?? 0) & fullRowMask) === fullRowMask) {
					firstOpenRow++;
				}
			}
		}
		scratchRowMasks.length = 0;
	} else {
		// General 2D occupancy path for very wide grids (`cols > 30`)
		const byteRows: Uint8Array[] = [];
		let firstOpenRow = 0;
		scratchSlot.colspan = dragSpan;
		scratchSlot.rowspan = dragRowSpan;

		for (let idx = 0; idx <= othersLen; idx++) {
			findFirstFreeBytes(byteRows, safeCols, dragSpan, dragRowSpan, firstOpenRow, scratchPos);
			scratchSlot.col = scratchPos.col;
			scratchSlot.row = scratchPos.row;

			const score = scoreGridCandidate(scratchSlot, targetX, targetY, slotToRect);
			if (idx === currentIdx) currentScore = score;
			if (score < bestScore) {
				bestScore = score;
				bestIdx = idx;
			}

			if (idx < othersLen) {
				const other = scratchOthers[idx];
				const oSpan = normalizeSpan(other.span, safeCols);
				const oRowSpan = normalizeRowSpan(other.rowSpan);
				findFirstFreeBytes(byteRows, safeCols, oSpan, oRowSpan, firstOpenRow, scratchPos);
				markOccupiedBytes(byteRows, safeCols, scratchPos.col, scratchPos.row, oSpan, oRowSpan);
				while (isByteRowFull(byteRows[firstOpenRow])) {
					firstOpenRow++;
				}
			}
		}
	}

	// Clear scratch references so caller objects are never retained across GC cycles
	scratchOthers.length = 0;

	if (bestIdx !== currentIdx && currentScore - bestScore < hysteresisPx) {
		return currentIdx;
	}
	return bestIdx;
}

/**
 * Fluid continuous resize solver with gentle magnetic detent pull, elastic boundary stretch,
 * and midpoint hysteresis so boundaries never chatter while dragging across multiple spans.
 */
export function computeMagneticResize(
	rawWidthPx: number,
	allowedSpans: readonly number[],
	spanToWidth: (span: number) => number,
	maxWidthPx: number,
	currentSpan?: number
): MagneticResizeResult {
	const spans = allowedSpans.length > 0 ? allowedSpans : [1, 2, 3, 4, 5, 6, 7, 8];
	const minW = spanToWidth(spans[0]);
	const maxW = Math.min(maxWidthPx, spanToWidth(spans[spans.length - 1]));

	// Elastic rubber-band stretch past min/max bounds
	const clampedForSnap = Math.max(minW - 8, Math.min(maxW + 8, rawWidthPx));
	let elasticW = rawWidthPx;
	if (rawWidthPx < minW) {
		elasticW = minW - 8 * Math.tanh((minW - rawWidthPx) / 28);
	} else if (rawWidthPx > maxW) {
		elasticW = maxW + 8 * Math.tanh((rawWidthPx - maxW) / 28);
	}

	// Find nearest allowed snap stop within maxWidthPx
	let bestSpan = spans[0];
	let bestSnapW = spanToWidth(bestSpan);
	let bestDiff = Math.abs(clampedForSnap - bestSnapW);
	for (const s of spans) {
		const sw = spanToWidth(s);
		if (sw > maxWidthPx + 0.5 && s !== spans[0]) continue;
		const d = Math.abs(clampedForSnap - sw);
		if (d < bestDiff) {
			bestSpan = s;
			bestSnapW = sw;
			bestDiff = d;
		}
	}

	// Midpoint hysteresis prevents flicker right on the boundary between two spans
	if (
		currentSpan !== undefined &&
		currentSpan !== bestSpan &&
		spans.includes(currentSpan) &&
		spanToWidth(currentSpan) <= maxWidthPx + 0.5
	) {
		const curW = spanToWidth(currentSpan);
		const midpoint = (curW + bestSnapW) * 0.5;
		const step = Math.abs(bestSnapW - curW);
		const hysteresisPx = Math.min(5, step * 0.1);
		if (
			(bestSnapW > curW && clampedForSnap < midpoint + hysteresisPx) ||
			(bestSnapW < curW && clampedForSnap > midpoint - hysteresisPx)
		) {
			bestSpan = currentSpan;
			bestSnapW = curW;
		}
	}

	// Fluid direct follow with subtle detent gravity (tracks cursor crisply without sluggish lag)
	const delta = elasticW - bestSnapW;
	const sign = delta < 0 ? -1 : 1;
	const mag = Math.abs(delta);
	const fluidPull = sign * Math.min(mag, mag * 0.92);
	const displayWidthPx = Math.max(minW - 6, Math.min(maxWidthPx, bestSnapW + fluidPull));

	return { displayWidthPx, snappedSpan: bestSpan, snapWidthPx: bestSnapW };
}

function ensureSortedAscending(spans: readonly number[]): readonly number[] {
	for (let i = 1; i < spans.length; i++) {
		if (spans[i] < spans[i - 1]) {
			return [...spans].sort((a, b) => a - b);
		}
	}
	return spans;
}

/**
 * Independent 2-axis fluid magnetic resize solver combining horizontal `allowedSpans`
 * and vertical `allowedRowSpans` with detent gravity, elastic boundary stretch, and
 * midpoint hysteresis on each axis.
 */
export function computeMagneticResize2D(
	options: MagneticResize2DOptions
): MagneticResize2DResult {
	const xSpans = ensureSortedAscending(
		options.allowedSpans.length > 0 ? options.allowedSpans : [1, 2, 3, 4, 5, 6, 7, 8]
	);
	const ySpans = ensureSortedAscending(
		options.allowedRowSpans.length > 0 ? options.allowedRowSpans : [1]
	);

	const xRes = computeMagneticResize(
		options.rawWidthPx,
		xSpans,
		options.spanToWidth,
		options.maxWidthPx,
		options.currentSpan
	);
	const maxH = options.maxHeightPx ?? options.rowSpanToHeight(ySpans[ySpans.length - 1]);
	const yRes = computeMagneticResize(
		options.rawHeightPx,
		ySpans,
		options.rowSpanToHeight,
		maxH,
		options.currentRowSpan
	);

	return {
		displayWidthPx: xRes.displayWidthPx,
		snappedSpan: xRes.snappedSpan,
		snapWidthPx: xRes.snapWidthPx,
		displayHeightPx: yRes.displayWidthPx,
		snappedRowSpan: yRes.snappedSpan,
		snapHeightPx: yRes.snapWidthPx
	};
}
