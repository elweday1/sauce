/**
 * Pure geometry and slot-shift math for the unified dock drag-and-drop controller.
 * Zero runtime/UI imports so it can be unit-tested directly under Node.
 */

export interface DockDndSnapshot {
	activeKey: string | null;
	activePinned: boolean;
	initialIndex: number;
	targetIndex: number;
	unpinHint: boolean;
	primaryDelta: number;
	crossDelta: number;
}

/**
 * Computes the target index when dragging a pinned item along the dock axis.
 */
export function computeDockDragTargetIndex(
	initialIndex: number,
	primaryDelta: number,
	itemStride: number,
	pinnedCount: number
): number {
	if (pinnedCount <= 1 || itemStride <= 0) return 0;
	const shift = Math.round(primaryDelta / itemStride);
	return Math.max(0, Math.min(pinnedCount - 1, initialIndex + shift));
}

/**
 * Computes the pinned insertion index when dragging an unpinned running app
 * left/up into the pinned section. Returns `-1` if the dragged item has not
 * crossed into the pinned section.
 */
export function computePinDropIndexFromUnpinned(
	unpinnedIndex: number,
	primaryDelta: number,
	itemStride: number,
	pinnedCount: number,
	separatorExtraPx = 14
): number {
	if (itemStride <= 0 || pinnedCount < 0) return -1;
	const virtualStart = pinnedCount * itemStride + separatorExtraPx + unpinnedIndex * itemStride;
	const cursorPos = virtualStart + primaryDelta;
	const pinnedEnd = pinnedCount * itemStride + separatorExtraPx * 0.5;
	if (cursorPos >= pinnedEnd) return -1;
	const slot = Math.floor((cursorPos + itemStride * 0.5) / itemStride);
	return Math.max(0, Math.min(pinnedCount, slot));
}

/**
 * Returns `true` when the pointer moved perpendicularly far enough off
 * the dock to indicate an unpin gesture.
 */
export function isDragOutsideDock(crossDelta: number, thresholdPx: number): boolean {
	if (thresholdPx <= 0) return false;
	return Math.abs(crossDelta) >= thresholdPx;
}

/**
 * Returns the visual shift (px) for a pinned slot while a drag is active.
 */
export function computeSlotShiftPx(
	slotIndex: number,
	drag: DockDndSnapshot,
	itemStride: number
): number {
	if (!drag.activeKey || itemStride <= 0 || drag.unpinHint) return 0;
	if (drag.activePinned) {
		if (drag.targetIndex < 0 || drag.targetIndex === drag.initialIndex) return 0;
		if (slotIndex === drag.initialIndex) return 0;
		if (drag.targetIndex > drag.initialIndex) {
			if (slotIndex > drag.initialIndex && slotIndex <= drag.targetIndex) {
				return -itemStride;
			}
		} else if (slotIndex >= drag.targetIndex && slotIndex < drag.initialIndex) {
			return itemStride;
		}
		return 0;
	}
	// Dragging an unpinned running app into the pinned zone: open a landing gap.
	if (drag.targetIndex >= 0 && slotIndex >= drag.targetIndex) {
		return itemStride;
	}
	return 0;
}
