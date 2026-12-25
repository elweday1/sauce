/**
 * Unified in-dock spring drag-and-drop controller (`src/modules/dock/dock-dnd.ts`).
 *
 * Replaces `SortableListController` + `{#key}` remount wrappers in `DockSurface.svelte`:
 * - Zero `#gtk` imports (uses `#ui/gestures` and `#ui/surface`).
 * - Snappy 8px drag threshold (down from 18px).
 * - Zero DOM remounts when `iconSize` or `position` changes (reads live config via getters).
 * - Supports dragging pinned items to reorder, dragging unpinned running items into the
 *   pinned section to pin at that exact slot, and dragging pinned items off the dock
 *   perpendicularly to unpin.
 */

import { dragGesture } from '#ui/gestures';
import type { UiAttachment } from '#ui/surface';
import {
	computeDockDragTargetIndex,
	computeFolderDropTargetKey,
	computePinDropIndexFromUnpinned,
	computeSlotShiftPx,
	isDragOutsideDock,
	type DockDndSnapshot
} from './dock-dnd-math.ts';

export {
	computeDockDragTargetIndex,
	computeFolderDropTargetKey,
	computePinDropIndexFromUnpinned,
	computeSlotShiftPx,
	isDragOutsideDock,
	type DockDndSnapshot
};

export const DOCK_DRAG_THRESHOLD_PX = 8;
export const DOCK_DEFAULT_GAP_PX = 4;

export interface DockDndItemInfo {
	key: string;
	pinned: boolean;
	/** 0-based index within pinned items if `pinned`, else within running-only items. */
	index: number;
}

export interface DockDndOptions {
	isVertical: () => boolean;
	getItemStride: () => number;
	getUnpinThreshold: () => number;
	getPinnedCount: () => number;
	getItemInfo: (key: string) => DockDndItemInfo | null;
	isFolderKey?: (key: string) => boolean;
	getFolderIndices?: () => ReadonlyMap<number, string>;
	onStateChange: (snapshot: DockDndSnapshot) => void;
	/** Called on every pointer frame to apply pure GPU transforms without Svelte re-renders. */
	onVisualFrame?: (snapshot: DockDndSnapshot) => void;
	/** Called right after a committed reorder so the visual layer can spring-settle the exact residual offset. */
	onDropSettle?: (key: string, residualPrimaryPx: number, residualCrossPx: number) => void;
	onReorderPinned: (key: string, targetIndex: number) => void;
	onPinAtIndex: (key: string, targetIndex: number) => void;
	onDropIntoFolder?: (draggedKey: string, draggedWasPinned: boolean, folderKey: string) => void;
	onUnpin: (key: string) => void;
	onDragStart?: (key: string) => void;
	onDragEnd?: (key: string) => void;
	thresholdPx?: number;
}

export interface DockDndController {
	/** Attach drag gesture directly onto a dock item button (pinned or unpinned). */
	attachItem(key: string): UiAttachment;
	/** Compute CSS/widget translation in px along the dock's primary axis for a given slot. */
	getSlotShiftPx(key: string): number;
	/** Cancel any active drag without committing changes. */
	cancel(): void;
	/** Snapshot of current drag state. */
	getSnapshot(): DockDndSnapshot;
	/** Dispose cached attachment factories. */
	dispose(): void;
}

const IDLE_SNAPSHOT: DockDndSnapshot = {
	activeKey: null,
	activePinned: false,
	activeIsFolder: false,
	initialIndex: -1,
	targetIndex: -1,
	dropIntoFolderKey: null,
	unpinHint: false,
	primaryDelta: 0,
	crossDelta: 0
};

/**
 * Creates a single unified DnD controller for one dock monitor surface.
 */
export function createDockDndController(options: DockDndOptions): DockDndController {
	const threshold = options.thresholdPx ?? DOCK_DRAG_THRESHOLD_PX;
	const attachments = new Map<string, UiAttachment>();
	let state: DockDndSnapshot = { ...IDLE_SNAPSHOT };
	let dragging = false;
	let armedKey: string | null = null;

	const emit = () => {
		options.onStateChange({ ...state });
	};

	const emitVisuals = () => {
		options.onVisualFrame?.(state);
	};

	const reset = (skipVisual = false) => {
		const prevKey = state.activeKey;
		dragging = false;
		armedKey = null;
		state = { ...IDLE_SNAPSHOT };
		if (!skipVisual) emitVisuals();
		emit();
		if (prevKey) options.onDragEnd?.(prevKey);
	};

	const attachItem = (key: string): UiAttachment => {
		const existing = attachments.get(key);
		if (existing) return existing;

		const fn = dragGesture({
			button: 1,
			onStart: () => {
				const info = options.getItemInfo(key);
				if (!info) return;
				armedKey = key;
				dragging = false;
				state = {
					activeKey: null,
					activePinned: info.pinned,
					activeIsFolder: Boolean(options.isFolderKey?.(key)),
					initialIndex: info.index,
					targetIndex: info.pinned ? info.index : -1,
					dropIntoFolderKey: null,
					unpinHint: false,
					primaryDelta: 0,
					crossDelta: 0
				};
			},
			onMove: (dx, dy) => {
				if (armedKey !== key) return;
				const vertical = options.isVertical();
				const primary = vertical ? dy : dx;
				const cross = vertical ? dx : dy;

				if (!dragging) {
					if (Math.hypot(dx, dy) < threshold) return;
					const info = options.getItemInfo(key);
					if (!info) {
						armedKey = null;
						return;
					}
					dragging = true;
					state = {
						activeKey: key,
						activePinned: info.pinned,
						activeIsFolder: Boolean(options.isFolderKey?.(key)),
						initialIndex: info.index,
						targetIndex: info.pinned ? info.index : -1,
						dropIntoFolderKey: null,
						unpinHint: false,
						primaryDelta: primary,
						crossDelta: cross
					};
					options.onDragStart?.(key);
					emitVisuals();
					emit();
					return;
				}

				const stride = options.getItemStride();
				const pinnedCount = options.getPinnedCount();
				const unpinHint =
					state.activePinned && isDragOutsideDock(cross, options.getUnpinThreshold());
				const folderIndices = options.getFolderIndices?.();
				const dropIntoFolderKey =
					folderIndices && folderIndices.size > 0
						? computeFolderDropTargetKey(
								key,
								state.activePinned,
								Boolean(state.activeIsFolder),
								state.initialIndex,
								primary,
								stride,
								pinnedCount,
								folderIndices,
								unpinHint
							)
						: null;
				const targetIndex = dropIntoFolderKey
					? state.activePinned
						? state.initialIndex
						: -1
					: state.activePinned
						? unpinHint
							? state.initialIndex
							: computeDockDragTargetIndex(
									state.initialIndex,
									primary,
									stride,
									pinnedCount
								)
						: computePinDropIndexFromUnpinned(
								state.initialIndex,
								primary,
								stride,
								pinnedCount
							);

				const changed =
					targetIndex !== state.targetIndex ||
					unpinHint !== state.unpinHint ||
					dropIntoFolderKey !== state.dropIntoFolderKey;

				state = {
					...state,
					primaryDelta: primary,
					crossDelta: cross,
					unpinHint,
					targetIndex,
					dropIntoFolderKey
				};
				emitVisuals();
				if (changed) emit();
			},
			onEnd: () => {
				if (armedKey !== key) return;
				if (!dragging || state.activeKey !== key) {
					armedKey = null;
					return;
				}

				const {
					activePinned,
					initialIndex,
					targetIndex,
					dropIntoFolderKey,
					unpinHint,
					primaryDelta,
					crossDelta
				} = state;
				const stride = options.getItemStride();
				let residualPrimary = primaryDelta;
				const residualCross = crossDelta;
				let settledViaCallback = false;

				// Commit the reorder/pin/unpin BEFORE settling dragX/dragY so the icon
				// stays at its exact screen pixel on the drop frame and spring-glides to center.
				if (!unpinHint && dropIntoFolderKey && options.onDropIntoFolder) {
					options.onDropIntoFolder(key, activePinned, dropIntoFolderKey);
				} else if (activePinned) {
					if (unpinHint) {
						options.onUnpin(key);
					} else if (targetIndex >= 0 && targetIndex !== initialIndex) {
						options.onReorderPinned(key, targetIndex);
						residualPrimary = primaryDelta - (targetIndex - initialIndex) * stride;
						if (options.onDropSettle) {
							options.onDropSettle(key, residualPrimary, residualCross);
							settledViaCallback = true;
						}
					} else if (options.onDropSettle) {
						options.onDropSettle(key, residualPrimary, residualCross);
						settledViaCallback = true;
					}
				} else if (targetIndex >= 0) {
					options.onPinAtIndex(key, targetIndex);
				} else if (options.onDropSettle) {
					options.onDropSettle(key, residualPrimary, residualCross);
					settledViaCallback = true;
				}

				reset(settledViaCallback);
			}
		});

		attachments.set(key, fn);
		return fn;
	};

	return {
		attachItem,
		getSlotShiftPx(key: string): number {
			if (!state.activeKey) return 0;
			const info = options.getItemInfo(key);
			if (!info || !info.pinned) return 0;
			return computeSlotShiftPx(info.index, state, options.getItemStride());
		},
		cancel() {
			if (dragging || state.activeKey) {
				reset();
			} else {
				armedKey = null;
			}
		},
		getSnapshot() {
			return { ...state };
		},
		dispose() {
			attachments.clear();
			dragging = false;
			armedKey = null;
			state = { ...IDLE_SNAPSHOT };
		}
	};
}
