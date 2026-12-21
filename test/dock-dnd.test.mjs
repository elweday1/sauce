import assert from 'node:assert/strict';
import test from 'node:test';
import {
	computeDockDragTargetIndex,
	computePinDropIndexFromUnpinned,
	computeSlotShiftPx,
	isDragOutsideDock
} from '../src/modules/dock/dock-dnd-math.ts';

test('computeDockDragTargetIndex clamps within pinned bounds', () => {
	assert.equal(computeDockDragTargetIndex(0, -200, 56, 4), 0);
	assert.equal(computeDockDragTargetIndex(0, 56, 56, 4), 1);
	assert.equal(computeDockDragTargetIndex(0, 112, 56, 4), 2);
	assert.equal(computeDockDragTargetIndex(1, 500, 56, 4), 3);
	assert.equal(computeDockDragTargetIndex(3, -112, 56, 4), 1);
});

test('computePinDropIndexFromUnpinned detects drop into pinned zone', () => {
	// 3 pinned items (stride 56) + 14px separator; unpinned index 0 starts at 182, midpoint is 175.
	assert.equal(computePinDropIndexFromUnpinned(0, 0, 56, 3), -1);
	assert.equal(computePinDropIndexFromUnpinned(0, -5, 56, 3), -1);
	// Dragged left into slot 2 (around x=112..168).
	assert.equal(computePinDropIndexFromUnpinned(0, -60, 56, 3), 2);
	// Dragged left to the very start (slot 0).
	assert.equal(computePinDropIndexFromUnpinned(0, -220, 56, 3), 0);
});

test('computeSlotShiftPx opens gap for both pinned reorder and unpinned pin drop', () => {
	const reorderRight = {
		activeKey: 'a',
		activePinned: true,
		initialIndex: 0,
		targetIndex: 2,
		unpinHint: false,
		primaryDelta: 112,
		crossDelta: 0
	};
	assert.equal(computeSlotShiftPx(0, reorderRight, 56), 0);
	assert.equal(computeSlotShiftPx(1, reorderRight, 56), -56);
	assert.equal(computeSlotShiftPx(2, reorderRight, 56), -56);
	assert.equal(computeSlotShiftPx(3, reorderRight, 56), 0);

	const reorderLeft = { ...reorderRight, initialIndex: 2, targetIndex: 0, primaryDelta: -112 };
	assert.equal(computeSlotShiftPx(0, reorderLeft, 56), 56);
	assert.equal(computeSlotShiftPx(1, reorderLeft, 56), 56);
	assert.equal(computeSlotShiftPx(2, reorderLeft, 56), 0);

	const unpinDrag = { ...reorderRight, unpinHint: true };
	assert.equal(computeSlotShiftPx(1, unpinDrag, 56), 0);

	const pinFromRunning = {
		activeKey: 'u',
		activePinned: false,
		initialIndex: 0,
		targetIndex: 1,
		unpinHint: false,
		primaryDelta: -120,
		crossDelta: 0
	};
	assert.equal(computeSlotShiftPx(0, pinFromRunning, 56), 0);
	assert.equal(computeSlotShiftPx(1, pinFromRunning, 56), 56);
	assert.equal(computeSlotShiftPx(2, pinFromRunning, 56), 56);
});

test('isDragOutsideDock respects perpendicular threshold', () => {
	assert.equal(isDragOutsideDock(30, 56), false);
	assert.equal(isDragOutsideDock(-55, 56), false);
	assert.equal(isDragOutsideDock(56, 56), true);
	assert.equal(isDragOutsideDock(-72, 56), true);
});
