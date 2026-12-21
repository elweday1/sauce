/**
 * Built-in GTK4 + Svelte 5 Drag-and-Drop & Multi-Step Fluid Resize Engine (`svelte-gjs/dnd`).
 *
 * Inspired by `dnd-kit-svelte` and paired directly with `svelte-gjs/motion` (`stepSpring` &
 * `springPresets`):
 * - **Memoized `{@attach}` bindings** (`grid`, `overlay`, `item(id)`, `dropShadow`, `floatingCard`,
 *   `resizeGhost`) so Svelte 5 reactive updates NEVER tear down widget springs mid-gesture.
 * - **100% DOM-static previews during both drag and resize**: never reorders or unparents GTK
 *   widgets while `Gtk.GestureDrag` is active, so gestures NEVER cancel prematurely on GTK4/Wayland!
 * - **Confirmation shadow before drop**: dragging lifts the real item in an unclipped GPU
 *   `Gsk.Transform` overlay (`scale + velocity tilt`), glides a clear landing shadow into the
 *   preview slot while neighbors smoothly part, and commits ONLY on release (`drag-end`) with a
 *   coordinated spring drop-settle back into the confirmed slot (`Escape`/cancel cleanly reverts).
 * - **Continuous multi-step fluid resize**: dragging the right handle stretches a fluid 180Hz
 *   overlay continuously across every allowed span (`1/8 ↔ 2/8 ↔ 4/8 ↔ 6/8 ↔ 8/8`) in one unbroken
 *   sweep while showing the snap-target shadow and reflowing neighbors live, committing on release.
 */

import { getGI } from '../runtime/gi.js';
import { safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import { setup, type GtkAttachment } from '../attachments/index.js';
import {
	getRefreshRateDt,
	isReducedMotion,
	springPresets,
	stepSpring,
	type SpringPhysics,
	type SpringState
} from '../motion/index.js';
import {
	computeGridDropIndex,
	computeMagneticResize,
	computeMagneticResize2D,
	placeGridItems,
	type GridBox,
	type GridSlot,
	type MagneticResize2DResult,
	type MagneticResizeResult,
	type PlacedGridItem,
	type SortableGridItem
} from './layout-math.js';
import { composeModifiers, type DragModifier } from './modifiers.js';

export type ResizeAxis = 'x' | 'y' | 'xy';
export type ResizeAxesMode = 'x' | 'xy';

export interface SortableGridOptions<TId extends string = string> {
	cols?: number;
	fixedWidth: number;
	rowHeight: number;
	colGap?: number;
	rowGap?: number;
	/** Spring preset for tile reflow (defaults to `springPresets.spatial`). */
	spring?: SpringPhysics;
	/** Whether pointer drag/resize gestures are currently active (e.g. `() => editMode`). */
	enabled?: () => boolean;
	/** Enable/disable edge/corner resizing (default `true`). */
	resizeEnabled?: boolean;
	/** Enabled resize axes: `'x'` (horizontal right-edge only, default) or `'xy'` (horizontal + vertical + bottom-right corner). */
	resizeAxes?: ResizeAxesMode;
	/** Returns the current ordered list of grid items (read, never mutated mid-gesture). */
	getItems: () => readonly SortableGridItem<TId>[];
	/** Returns allowed column spans for resizing a given item. */
	getAllowedSpans?: (id: TId) => readonly number[];
	/** Returns allowed row spans for resizing a given item when `resizeAxes === 'xy'`. */
	getAllowedRowSpans?: (id: TId) => readonly number[];
	/** Optional filter to ignore clicks inside nested interactive controls (e.g. remove buttons). */
	isIgnoredTarget?: (widget: any, sx: number, sy: number) => boolean;
	/** Optional predicate identifying pointer presses inside an explicit resize handle widget. */
	isResizeHandle?: (widget: any, sx: number, sy: number) => boolean;
	/** Optional explicit resize-axis detector for custom right/bottom/corner handle widgets. */
	isResizeHandleAxis?: (widget: any, sx: number, sy: number) => ResizeAxis | null;
	/** Right-edge resize hit strip width in px (default `24`). */
	resizeEdgeWidth?: number;
	/** Bottom-edge resize hit strip height in px when `resizeAxes === 'xy'` (default `22`). */
	resizeBottomHeight?: number;
	/** Extra margin outside the grid bounds (px) before a drag release is treated as a non-target revert (default `32`). */
	dropOutBoundsMargin?: number;
	/** Movement threshold in px before a press becomes a drag (default `4`). */
	dragThreshold?: number;
	/** Optional long-press delay (ms) before lifting (0 = immediate after threshold, Android-style when > 0). */
	activationDelayMs?: number;
	/** Scale of the lifted DragOverlay card (default `1.04`). */
	liftScale?: number;
	/** Optional transform modifiers applied to the lifted floating card. */
	modifiers?: readonly DragModifier[];
	/** Keyboard sensor selection getter & callbacks. */
	getSelectedId?: () => TId | null;
	/** Called when a tile is clicked without dragging (or `null` when clicking empty space). */
	onSelect?: (id: TId | null) => void;
	/** Called when a drag lifts off after crossing `dragThreshold`. */
	onDragStart?: (id: TId, initialIndex: number) => void;
	/** Called on every pointer update while dragging with grid-relative `(px, py)`. */
	onDragMove?: (id: TId, px: number, py: number, gridWidget: any) => void;
	/** Called whenever the preview drop target index changes during drag. */
	onDragOver?: (id: TId, previewIndex: number) => void;
	/** Called on release before commit/revert; return `true` to claim the drop externally (e.g. cross-page move). */
	onExternalDrop?: (id: TId, px: number, py: number, gridWidget: any) => boolean;
	/** Called ONLY when the user releases to confirm a move to a new index. */
	onMoveCommit?: (id: TId, targetIndex: number) => void;
	/** Called synchronously on drag release (whether committed or reverted) right as settle begins. */
	onDragRelease?: (id: TId, committed: boolean) => void;
	/** Called when the floating DragOverlay finishes settling (or immediately on cancel). */
	onDragEnd?: (id: TId, committed: boolean) => void;
	/** Called when a resize starts (1D backward-compatible callback). */
	onResizeStart?: (id: TId, initialSpan: number) => void;
	/** Called when a 2-axis resize starts with both initial `span` and `rowSpan` plus active `axis`. */
	onResizeStart2D?: (
		id: TId,
		initialSpan: number,
		initialRowSpan: number,
		axis: ResizeAxis
	) => void;
	/** Called live as the fluid resize crosses column span detents (without mutating items). */
	onResizePreview?: (id: TId, previewSpan: number) => void;
	/** Called live as the fluid 2-axis resize crosses either column or row span detents. */
	onResizePreview2D?: (id: TId, previewSpan: number, previewRowSpan: number) => void;
	/** Called ONLY when the user releases to confirm a new column span (1D backward-compatible callback). */
	onResizeCommit?: (id: TId, targetSpan: number) => void;
	/** Called ONLY when the user releases (or uses Shift+Arrows) to confirm a new `(colSpan, rowSpan)`. */
	onResizeCommit2D?: (id: TId, targetSpan: number, targetRowSpan: number) => void;
	/** Called synchronously on resize release (whether committed or reverted) right as settle begins. */
	onResizeRelease?: (id: TId, committed: boolean) => void;
	/** Called when the resize settles or cancels. */
	onResizeEnd?: (id: TId, committed: boolean) => void;
	/** Called when a dragged item enters or leaves `dnd.trashZone`. */
	onTrashHover?: (over: boolean, id: TId | null) => void;
	/** Called when the user drops an item onto `dnd.trashZone` (or presses Delete in `dnd.keyboard`). */
	onDelete?: (id: TId) => void;
	/** Called on `Ctrl+Z` inside `dnd.keyboard`. */
	onUndo?: () => void;
	/** Called on `Escape` inside `dnd.keyboard` when no active drag/resize is running. */
	onEscape?: () => void;
}

export interface SortableGridState<TId extends string = string> {
	readonly activeDragId: TId | null;
	readonly activeResizeId: TId | null;
	readonly previewMoveIndex: number;
	readonly previewResizeSpan: number;
	readonly previewResizeRowSpan: number;
	readonly activeResizeAxis: ResizeAxis | null;
	readonly overTrash: boolean;
	readonly isSettling: boolean;
}

export interface SortableGridController<TId extends string = string> {
	/** `{@attach dnd.grid}` on the grid container `<box>`. */
	readonly grid: GtkAttachment;
	/** `{@attach dnd.overlay}` on the sibling `<box type="overlay" can-target={false}>`. */
	readonly overlay: GtkAttachment;
	/** `{@attach dnd.dropShadow}` on the drop/snap confirmation shadow `<box>` inside `overlay`. */
	readonly dropShadow: GtkAttachment;
	/** `{@attach dnd.floatingCard}` on the lifted DragOverlay `<box>` inside `overlay`. */
	readonly floatingCard: GtkAttachment;
	/** `{@attach dnd.resizeGhost}` on the fluid resize preview `<box>` inside `overlay`. */
	readonly resizeGhost: GtkAttachment;
	/** Optional Android-style drag-to-remove drop zone `{@attach dnd.trashZone}`. */
	readonly trashZone: GtkAttachment;
	/** Built-in keyboard sensor `{@attach dnd.keyboard}` (Arrows move, Shift+Arrows resize, Del, Ctrl+Z, Esc). */
	readonly keyboard: GtkAttachment;
	/** Returns a memoized `{@attach dnd.item(id)}` attachment (stable across reactive updates). */
	item(id: TId): GtkAttachment;
	/** Syncs spring targets with `getItems()` and updates pointer capture phase from `enabled()`. */
	sync(): void;
	/** Triggers a crisp haptic-like visual scale pop on an item. */
	pulseItem(id: TId, impulseVel?: number): void;
	/** Cancels any active drag or resize cleanly without committing. */
	cancel(): void;
	/** Runs a full animated drag-and-drop sequence (lifted tilted DragOverlay + DropShadow + spring reflow + settle). */
	animateDrag(id: TId, targetId: TId, durationMs?: number): boolean;
	/** Runs a full animated fluid-resize sequence (ResizeGhost + live span HUD + DropShadow + spring reflow + settle). */
	animateResize(
		id: TId,
		targetSpan: number,
		durationMs?: number,
		targetRowSpan?: number
	): boolean;
	/** Computes exact pixel width for a column span (`1..cols`). */
	spanToWidth(span: number): number;
	/** Computes exact pixel height for a row span (`>= 1`). */
	rowSpanToHeight(rowSpan: number): number;
	/** Computes exact settled rect `{ x, y, w, h }` for a grid slot. */
	slotToRect(slot: GridSlot): GridBox;
	/** Returns the current live animated rect of a mounted item. */
	getItemRect(id: TId): GridBox | null;
	/** Read-only snapshot of current drag/resize state. */
	getState(): SortableGridState<TId>;
	/** Pure 1D horizontal magnetic resize computation helper. */
	computeMagneticResize(
		rawWidthPx: number,
		allowedSpans: readonly number[],
		maxWidthPx?: number,
		currentSpan?: number
	): MagneticResizeResult;
	/** Pure 2D magnetic resize computation helper. */
	computeMagneticResize2D(
		rawWidthPx: number,
		rawHeightPx: number,
		allowedSpans: readonly number[],
		allowedRowSpans: readonly number[],
		maxWidthPx?: number,
		maxHeightPx?: number,
		currentSpan?: number,
		currentRowSpan?: number
	): MagneticResize2DResult;
}

interface ChildSpring {
	x: SpringState;
	targetX: number;
	y: SpringState;
	targetY: number;
	w: SpringState;
	targetW: number;
	h: SpringState;
	targetH: number;
	scale: SpringState;
	targetScale: number;
}

interface OverlayBoxSpring {
	active: boolean;
	settling: boolean;
	initialized: boolean;
	x: SpringState;
	targetX: number;
	y: SpringState;
	targetY: number;
	w: SpringState;
	targetW: number;
	h: SpringState;
	targetH: number;
	scale: SpringState;
	targetScale: number;
	tilt: SpringState;
	targetTilt: number;
	onSettled: (() => void) | null;
}

interface TransformBox {
	x: number;
	y: number;
	w: number;
	h: number;
	scale: number;
	rotateDeg: number;
	snapPixels: boolean;
}

let cachedGridMgrClass: any = null;
let cachedOverlayMgrClass: any = null;

function allocateWithTransform(
	Gtk: any,
	Gsk: any,
	Graphene: any,
	child: any,
	box: TransformBox
) {
	const targetW = Math.max(1, Math.round(box.w));
	const targetH = Math.max(1, Math.round(box.h));
	const [minW] = child.measure(Gtk.Orientation.HORIZONTAL, -1);
	const allocW = Math.max(minW, targetW);
	const [minH] = child.measure(Gtk.Orientation.VERTICAL, allocW);
	const allocH = Math.max(minH, targetH);

	const px = box.snapPixels ? Math.round(box.x) : box.x;
	const py = box.snapPixels ? Math.round(box.y) : box.y;
	let tr = new Gsk.Transform().translate(new Graphene.Point({ x: px, y: py }));

	if (Math.abs(box.scale - 1) > 0.0008 || Math.abs(box.rotateDeg) > 0.01) {
		const cx = allocW * 0.5;
		const cy = allocH * 0.5;
		tr = tr.translate(new Graphene.Point({ x: cx, y: cy }));
		if (Math.abs(box.rotateDeg) > 0.01) {
			tr = tr.rotate(box.rotateDeg);
		}
		if (Math.abs(box.scale - 1) > 0.0008) {
			tr = tr.scale(box.scale, box.scale);
		}
		tr = tr.translate(new Graphene.Point({ x: -cx, y: -cy }));
	}
	child.allocate(allocW, allocH, -1, tr);
}

function getGridLayoutManagerClass(): any {
	if (cachedGridMgrClass) return cachedGridMgrClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk || !GObject || !Gsk || !Graphene) return null;

	cachedGridMgrClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsDndGridLayout' },
		class SvelteGjsDndGridLayout extends Gtk.LayoutManager {
			_delegate: {
				fixedWidth: number;
				rowHeight: number;
				getHeight: () => number;
				getChildBox: (child: any) => TransformBox | null;
			} | null = null;

			vfunc_measure(_widget: any, orientation: any, _forSize: number) {
				const d = this._delegate;
				if (!d) return [0, 0, -1, -1];
				if (orientation === Gtk.Orientation.HORIZONTAL) {
					return [d.fixedWidth, d.fixedWidth, -1, -1];
				}
				const h = Math.max(d.rowHeight, Math.ceil(d.getHeight()));
				return [h, h, -1, -1];
			}

			vfunc_allocate(widget: any, _width: number, _height: number, _baseline: number) {
				const d = this._delegate;
				if (!d) return;
				let child = widget.get_first_child();
				while (child) {
					if (child.should_layout?.()) {
						const box = d.getChildBox(child);
						if (box) allocateWithTransform(Gtk, Gsk, Graphene, child, box);
					}
					child = child.get_next_sibling();
				}
			}
		}
	);
	return cachedGridMgrClass;
}

function getOverlayLayoutManagerClass(): any {
	if (cachedOverlayMgrClass) return cachedOverlayMgrClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk || !GObject || !Gsk || !Graphene) return null;

	cachedOverlayMgrClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsDndOverlayLayout' },
		class SvelteGjsDndOverlayLayout extends Gtk.LayoutManager {
			_delegate: {
				getOverlayBox: (child: any) => TransformBox | null;
			} | null = null;

			vfunc_measure(_widget: any, _orientation: any, _forSize: number) {
				return [0, 0, -1, -1];
			}

			vfunc_allocate(widget: any, _width: number, _height: number, _baseline: number) {
				const d = this._delegate;
				if (!d) return;
				let child = widget.get_first_child();
				while (child) {
					if (child.should_layout?.()) {
						const box = d.getOverlayBox(child);
						if (box) allocateWithTransform(Gtk, Gsk, Graphene, child, box);
					}
					child = child.get_next_sibling();
				}
			}
		}
	);
	return cachedOverlayMgrClass;
}

function makeOverlaySpring(h: number): OverlayBoxSpring {
	return {
		active: false,
		settling: false,
		initialized: false,
		x: { value: 0, velocity: 0 },
		targetX: 0,
		y: { value: 0, velocity: 0 },
		targetY: 0,
		w: { value: 100, velocity: 0 },
		targetW: 100,
		h: { value: h, velocity: 0 },
		targetH: h,
		scale: { value: 1, velocity: 0 },
		targetScale: 1,
		tilt: { value: 0, velocity: 0 },
		targetTilt: 0,
		onSettled: null
	};
}

/**
 * Creates a reusable GTK4 + Svelte 5 sortable & fluidly-resizable grid DnD controller
 * backed by `svelte-gjs/motion`'s `stepSpring` integrator.
 */
export function createSortableGrid<TId extends string = string>(
	options: SortableGridOptions<TId>
): SortableGridController<TId> {
	const cols = options.cols ?? 8;
	const fixedWidth = options.fixedWidth;
	const rowHeight = options.rowHeight;
	const colGap = options.colGap ?? 6;
	const rowGap = options.rowGap ?? 8;
	const spatialSpring = options.spring ?? springPresets.spatial;
	const resizeEnabled = options.resizeEnabled ?? true;
	const resizeAxes: ResizeAxesMode = options.resizeAxes ?? 'x';
	const resizeEdgeWidth = options.resizeEdgeWidth ?? 24;
	const resizeBottomHeight = options.resizeBottomHeight ?? 22;
	const dropOutBoundsMargin = options.dropOutBoundsMargin ?? 32;
	const dragThreshold = options.dragThreshold ?? 4;
	const activationDelayMs = Math.max(0, options.activationDelayMs ?? 0);
	const liftScale = options.liftScale ?? 1.04;
	const combinedModifier = options.modifiers?.length ? composeModifiers(...options.modifiers) : null;

	const colWidth = (fixedWidth - (cols - 1) * colGap) / cols;

	const itemWidgets = new Map<TId, any>();
	const itemSprings = new Map<any, ChildSpring>();
	const memoizedItemAttachments = new Map<TId, GtkAttachment>();

	let gridWidget: any = null;
	let gridManager: any = null;
	let gridDrag: any = null;
	let overlayManager: any = null;

	let shadowWidget: any = null;
	let floatingWidget: any = null;
	let resizeGhostWidget: any = null;
	let trashWidget: any = null;
	let overTrash = false;
	let dragOutsideGrid = false;
	let resizeCancelledOutOfBounds = false;
	let longPressTimer: ReturnType<typeof setTimeout> | null = null;
	let settleSafetyTimer: ReturnType<typeof setTimeout> | null = null;
	let dragOriginRect: GridBox = { x: 0, y: 0, w: 120, h: rowHeight };

	let tickId: number | null = null;
	let lastUs = 0;

	const heightSpring: SpringState = { value: rowHeight, velocity: 0 };
	let targetHeight = rowHeight;
	let heightInitialized = false;
	let gestureFloorHeight = 0;

	const shadowState = makeOverlaySpring(rowHeight);
	const floatingState = makeOverlaySpring(rowHeight);
	const resizeGhostState = makeOverlaySpring(rowHeight);

	// Active gesture state (pure JS — NEVER mutates caller items during drag/resize!)
	let pendingDragId: TId | null = null;
	let draggingId: TId | null = null;
	let dragStartIdx = -1;
	let previewMoveIdx = -1;
	let dragOriginX = 0;
	let dragOriginY = 0;
	let dragGrabOffsetX = 0;
	let dragGrabOffsetY = 0;
	let dragCardW = 120;
	let dragCardH = rowHeight;

	let resizingId: TId | null = null;
	let activeResizeAxis: ResizeAxis | null = null;
	let resizeStartWidth = 0;
	let resizeStartHeight = 0;
	let resizeInitialSpan = 4;
	let resizeInitialRowSpan = 1;
	let previewResizeSpan = 4;
	let previewResizeRowSpan = 1;

	function spanToWidth(span: number): number {
		const clamped = Math.max(1, Math.min(cols, span));
		return clamped * colWidth + (clamped - 1) * colGap;
	}

	function rowSpanToHeight(rowSpan: number): number {
		const clamped = Math.max(1, Math.round(rowSpan));
		return clamped * rowHeight + (clamped - 1) * rowGap;
	}

	function slotToRect(slot: GridSlot): GridBox {
		const rSpan = Math.max(1, Math.round(slot.rowspan ?? 1));
		return {
			x: slot.col * (colWidth + colGap),
			y: slot.row * (rowHeight + rowGap),
			w: spanToWidth(slot.colspan),
			h: rSpan * rowHeight + (rSpan - 1) * rowGap
		};
	}

	function isEnabled(): boolean {
		return options.enabled ? Boolean(options.enabled()) : true;
	}

	function isMapped(): boolean {
		return Boolean(gridWidget?.get_mapped?.());
	}

	function syncOverlayVisibility() {
		if (shadowWidget && shadowWidget.get_child_visible?.() !== shadowState.active) {
			shadowWidget.set_child_visible?.(shadowState.active);
		}
		if (floatingWidget && floatingWidget.get_child_visible?.() !== floatingState.active) {
			floatingWidget.set_child_visible?.(floatingState.active);
		}
		if (resizeGhostWidget && resizeGhostWidget.get_child_visible?.() !== resizeGhostState.active) {
			resizeGhostWidget.set_child_visible?.(resizeGhostState.active);
		}
	}

	function invalidateLayouts() {
		syncOverlayVisibility();
		gridManager?.layout_changed?.();
		overlayManager?.layout_changed?.();
	}

	function recomputeTargetHeight() {
		let maxBottom = rowHeight;
		for (const st of itemSprings.values()) {
			const b = st.targetY + st.targetH;
			if (b > maxBottom) maxBottom = b;
		}
		if (shadowState.active) {
			const sb = shadowState.targetY + shadowState.targetH;
			if (sb > maxBottom) maxBottom = sb;
		}
		targetHeight = Math.max(maxBottom, gestureFloorHeight);
		if (!heightInitialized || !isMapped()) {
			heightSpring.value = targetHeight;
			heightSpring.velocity = 0;
			if (itemSprings.size > 0) heightInitialized = true;
		}
	}

	function applyPlacedSlots(placed: readonly PlacedGridItem<TId>[], skipId?: TId | null) {
		let changed = false;
		for (const slot of placed) {
			if (skipId && slot.id === skipId) continue;
			const w = itemWidgets.get(slot.id);
			if (!w) continue;
			const r = slotToRect(slot);
			let st = itemSprings.get(w);
			if (!st) {
				st = {
					x: { value: r.x, velocity: 0 },
					targetX: r.x,
					y: { value: r.y, velocity: 0 },
					targetY: r.y,
					w: { value: r.w, velocity: 0 },
					targetW: r.w,
					h: { value: r.h, velocity: 0 },
					targetH: r.h,
					scale: { value: 1, velocity: 0 },
					targetScale: 1
				};
				itemSprings.set(w, st);
				changed = true;
			} else {
				if (
					Math.abs(st.targetX - r.x) > 0.5 ||
					Math.abs(st.targetY - r.y) > 0.5 ||
					Math.abs(st.targetW - r.w) > 0.5 ||
					Math.abs(st.targetH - r.h) > 0.5
				) {
					changed = true;
				}
				st.targetX = r.x;
				st.targetY = r.y;
				st.targetW = r.w;
				st.targetH = r.h;
			}
		}
		recomputeTargetHeight();
		if (changed || Math.abs(heightSpring.value - targetHeight) > 0.5) {
			wakeTick();
		} else {
			invalidateLayouts();
		}
	}

	function setOverlayTarget(ov: OverlayBoxSpring, r: GridBox, snapIfFirst = true) {
		if (!ov.initialized && snapIfFirst) {
			ov.x.value = ov.targetX = r.x;
			ov.y.value = ov.targetY = r.y;
			ov.w.value = ov.targetW = r.w;
			ov.h.value = ov.targetH = r.h;
			ov.x.velocity = ov.y.velocity = ov.w.velocity = ov.h.velocity = 0;
			ov.initialized = true;
		} else {
			ov.targetX = r.x;
			ov.targetY = r.y;
			ov.targetW = r.w;
			ov.targetH = r.h;
		}
		ov.active = true;
		wakeTick();
	}

	function buildPreviewPlacedForMove(dragId: TId, targetIdx: number): PlacedGridItem<TId>[] {
		const items = options.getItems();
		const fromIdx = items.findIndex((i) => i.id === dragId);
		if (fromIdx < 0) return placeGridItems(items, cols);
		const clamped = Math.max(0, Math.min(items.length - 1, targetIdx));
		const next = [...items];
		const [moved] = next.splice(fromIdx, 1);
		next.splice(clamped, 0, moved);
		return placeGridItems(next, cols);
	}

	function buildPreviewPlacedForResize(
		id: TId,
		span: number,
		rowSpan?: number
	): PlacedGridItem<TId>[] {
		const items = options.getItems().map((it) => {
			if (it.id !== id) return it;
			return rowSpan !== undefined ? { ...it, span, rowSpan } : { ...it, span };
		});
		return placeGridItems(items, cols);
	}

	function snapAllToTargets() {
		for (const st of itemSprings.values()) {
			st.x.value = st.targetX;
			st.x.velocity = 0;
			st.y.value = st.targetY;
			st.y.velocity = 0;
			st.w.value = st.targetW;
			st.w.velocity = 0;
			st.h.value = st.targetH;
			st.h.velocity = 0;
			st.scale.value = st.targetScale;
			st.scale.velocity = 0;
		}
		heightSpring.value = targetHeight;
		heightSpring.velocity = 0;
		for (const ov of [shadowState, floatingState, resizeGhostState]) {
			if (ov.active && ov.settling) {
				const cb = ov.onSettled;
				ov.active = false;
				ov.settling = false;
				ov.initialized = false;
				ov.onSettled = null;
				cb?.();
			} else if (ov.active) {
				ov.x.value = ov.targetX;
				ov.y.value = ov.targetY;
				ov.w.value = ov.targetW;
				ov.h.value = ov.targetH;
				ov.scale.value = ov.targetScale;
				ov.tilt.value = ov.targetTilt;
				ov.x.velocity =
					ov.y.velocity =
					ov.w.velocity =
					ov.h.velocity =
					ov.scale.velocity =
					ov.tilt.velocity =
						0;
			}
		}
		if (!floatingState.settling && !resizeGhostState.settling) {
			clearSettleSafetyTimer();
		}
		invalidateLayouts();
	}

	function stepOverlay(ov: OverlayBoxSpring, dt: number, posPhysics: SpringPhysics, withTilt: boolean): boolean {
		if (!ov.active) return false;
		let moving = false;
		if (stepSpring(ov.x, ov.targetX, dt, posPhysics)) moving = true;
		if (stepSpring(ov.y, ov.targetY, dt, posPhysics)) moving = true;
		if (stepSpring(ov.w, ov.targetW, dt, posPhysics)) moving = true;
		if (stepSpring(ov.h, ov.targetH, dt, posPhysics)) moving = true;
		if (stepSpring(ov.scale, ov.targetScale, dt, springPresets.scale)) moving = true;
		if (withTilt) {
			ov.targetTilt = ov.settling ? 0 : Math.max(-2.2, Math.min(2.2, ov.x.velocity * 0.002));
			if (stepSpring(ov.tilt, ov.targetTilt, dt, springPresets.tilt)) moving = true;
		}
		return moving;
	}

	function wakeTick() {
		syncOverlayVisibility();
		if (isReducedMotion() || !isMapped()) {
			snapAllToTargets();
			return;
		}
		if (!gridWidget || tickId !== null || typeof gridWidget.add_tick_callback !== 'function') {
			if (tickId === null) snapAllToTargets();
			return;
		}
		const GLib = getGI('GLib', '2.0');
		lastUs = 0;

		tickId = gridWidget.add_tick_callback((_w: any, clock: any) => {
			const nowUs =
				clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
			const dt =
				lastUs === 0
					? getRefreshRateDt(clock, nowUs, 0)
					: Math.min(0.032, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;

			let moving = false;

			// 1. Grid child springs (x, y, w, h, scale)
			for (const st of itemSprings.values()) {
				if (stepSpring(st.x, st.targetX, dt, spatialSpring)) moving = true;
				if (stepSpring(st.y, st.targetY, dt, spatialSpring)) moving = true;
				if (stepSpring(st.w, st.targetW, dt, spatialSpring)) moving = true;
				if (stepSpring(st.h, st.targetH, dt, spatialSpring)) moving = true;
				if (stepSpring(st.scale, st.targetScale, dt, springPresets.scale)) moving = true;
			}

			// 2. Grid container height spring
			if (stepSpring(heightSpring, targetHeight, dt, spatialSpring)) moving = true;

			// 3. Drop/Snap confirmation shadow spring
			if (stepOverlay(shadowState, dt, springPresets.settle, false)) moving = true;

			// 4. Lifted DragOverlay floating card spring + drop-settle completion
			const landedCallbacks: Array<() => void> = [];
			if (floatingState.active) {
				const fm = stepOverlay(
					floatingState,
					dt,
					floatingState.settling ? springPresets.settle : springPresets.direct,
					true
				);
				if (fm) {
					moving = true;
				} else if (floatingState.settling) {
					floatingState.active = false;
					floatingState.settling = false;
					floatingState.initialized = false;
					if (floatingState.onSettled) {
						landedCallbacks.push(floatingState.onSettled);
						floatingState.onSettled = null;
					}
				}
			}

			// 5. Fluid continuous ResizeGhost spring + release-settle completion
			if (resizeGhostState.active) {
				const rm = stepOverlay(
					resizeGhostState,
					dt,
					resizeGhostState.settling ? springPresets.settle : springPresets.direct,
					false
				);
				if (rm) {
					moving = true;
				} else if (resizeGhostState.settling) {
					resizeGhostState.active = false;
					resizeGhostState.settling = false;
					resizeGhostState.initialized = false;
					if (resizeGhostState.onSettled) {
						landedCallbacks.push(resizeGhostState.onSettled);
						resizeGhostState.onSettled = null;
					}
				}
			}

			invalidateLayouts();

			for (const cb of landedCallbacks) {
				try {
					cb();
				} catch {
					// ignore teardown errors
				}
			}

			if (!moving) {
				tickId = null;
				if (!floatingState.settling && !resizeGhostState.settling) {
					clearSettleSafetyTimer();
				}
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	function getAllowedColSpans(id: TId): readonly number[] {
		const allowed = options.getAllowedSpans?.(id);
		return allowed && allowed.length > 0 ? allowed : [1, 2, 4, 6, 8];
	}

	function getAllowedRowSpansFor(id: TId, fallbackRowSpan = 1): readonly number[] {
		if (resizeAxes !== 'xy') return [Math.max(1, Math.round(fallbackRowSpan))];
		const allowed = options.getAllowedRowSpans?.(id);
		if (allowed && allowed.length > 0) return allowed;
		return [1, 2, 3, 4];
	}

	function isTileResizableX(id: TId): boolean {
		const allowed = options.getAllowedSpans?.(id);
		return !allowed || allowed.length > 1;
	}

	function isTileResizableY(id: TId): boolean {
		if (resizeAxes !== 'xy') return false;
		const allowed = options.getAllowedRowSpans?.(id);
		return !allowed || allowed.length > 1;
	}

	function constrainResizeAxis(
		axis: ResizeAxis,
		canX: boolean,
		canY: boolean
	): ResizeAxis | null {
		if (axis === 'xy') {
			if (canX && canY) return 'xy';
			if (canX) return 'x';
			if (canY) return 'y';
			return null;
		}
		if (axis === 'x') return canX ? 'x' : null;
		return canY ? 'y' : null;
	}

	function findNearestAllowedIndex(allowed: readonly number[], value: number): number {
		let bestIdx = 0;
		let bestDiff = Math.abs(allowed[0] - value);
		for (let i = 1; i < allowed.length; i++) {
			const diff = Math.abs(allowed[i] - value);
			if (diff < bestDiff) {
				bestDiff = diff;
				bestIdx = i;
			}
		}
		return bestIdx;
	}

	function distanceToResizeHandle(r: GridBox, axis: ResizeAxis, sx: number, sy: number): number {
		if (axis === 'xy') {
			return Math.hypot(sx - (r.x + r.w), sy - (r.y + r.h));
		}
		if (axis === 'y') {
			const clampedX = Math.max(r.x, Math.min(r.x + r.w, sx));
			return Math.hypot(sx - clampedX, sy - (r.y + r.h));
		}
		const clampedY = Math.max(r.y, Math.min(r.y + r.h, sy));
		return Math.hypot(sx - (r.x + r.w), sy - clampedY);
	}

	function hitTestResizeEdge(
		sx: number,
		sy: number
	): { id: TId; rect: GridBox; axis: ResizeAxis } | null {
		const placed = placeGridItems(options.getItems(), cols);
		let maxRowEnd = 1;
		const rects = placed.map((slot) => {
			const rowEnd = slot.row + Math.max(1, slot.rowspan ?? 1);
			if (rowEnd > maxRowEnd) maxRowEnd = rowEnd;
			const tw = itemWidgets.get(slot.id);
			const st = tw ? itemSprings.get(tw) : null;
			const r = st
				? { x: st.x.value, y: st.y.value, w: st.w.value, h: st.h.value }
				: slotToRect(slot);
			return { slot, r };
		});

		// 1. Explicit widget-pick checks (`isResizeHandleAxis` first, then legacy `isResizeHandle`)
		const explicitAxis = gridWidget ? (options.isResizeHandleAxis?.(gridWidget, sx, sy) ?? null) : null;
		const legacyHandleHit =
			explicitAxis === null && Boolean(gridWidget && options.isResizeHandle?.(gridWidget, sx, sy));

		if (explicitAxis !== null || legacyHandleHit) {
			let best: { id: TId; rect: GridBox; axis: ResizeAxis; dist: number } | null = null;
			for (const { slot, r } of rects) {
				const canX = isTileResizableX(slot.id);
				const canY = isTileResizableY(slot.id);
				if (!canX && !canY) continue;
				const bottomPad = resizeAxes === 'xy' ? 14 : 6;
				if (
					sy >= r.y - 6 &&
					sy <= r.y + r.h + bottomPad &&
					sx >= r.x - 4 &&
					sx <= r.x + r.w + 14
				) {
					let candidateAxis: ResizeAxis = explicitAxis ?? 'x';
					if (explicitAxis === null && resizeAxes === 'xy') {
						const edgeZoneX = Math.min(resizeEdgeWidth, Math.max(18, r.w * 0.42));
						const edgeZoneY = Math.min(resizeBottomHeight, Math.max(14, r.h * 0.36));
						const nearRight = sx >= r.x + r.w - edgeZoneX;
						const nearBottom = sy >= r.y + r.h - edgeZoneY;
						if (nearRight && nearBottom) candidateAxis = 'xy';
						else if (nearBottom) candidateAxis = 'y';
						else candidateAxis = 'x';
					}
					const resolved = constrainResizeAxis(candidateAxis, canX, canY);
					if (!resolved) continue;
					const dist = distanceToResizeHandle(r, resolved, sx, sy);
					if (!best || dist < best.dist) {
						best = { id: slot.id, rect: r, axis: resolved, dist };
					}
				}
			}
			if (best) return { id: best.id, rect: best.rect, axis: best.axis };
		}

		// 2a. 1D horizontal right-edge geometric hit band (100% identical to Control Center)
		if (resizeAxes === 'x') {
			let bestGeo: { id: TId; rect: GridBox; dist: number } | null = null;
			for (const { slot, r } of rects) {
				if (!isTileResizableX(slot.id)) continue;
				const edgeZone = Math.min(resizeEdgeWidth, Math.max(18, r.w * 0.42));
				const isRowRightEdge = slot.col + slot.colspan >= cols;
				const rightOverhang = isRowRightEdge ? 12 : Math.max(3, colGap * 0.5);
				if (
					sy >= r.y - 3 &&
					sy <= r.y + r.h + 3 &&
					sx >= r.x + r.w - edgeZone &&
					sx <= r.x + r.w + rightOverhang
				) {
					const dist = Math.abs(sx - (r.x + r.w));
					if (!bestGeo || dist < bestGeo.dist) {
						bestGeo = { id: slot.id, rect: r, dist };
					}
				}
			}
			return bestGeo ? { id: bestGeo.id, rect: bestGeo.rect, axis: 'x' } : null;
		}

		// 2b. 2D automatic edge & corner detection: right edge -> 'x', bottom edge -> 'y', bottom-right corner -> 'xy'
		let bestGeo2D: { id: TId; rect: GridBox; axis: ResizeAxis; dist: number } | null = null;
		for (const { slot, r } of rects) {
			const canX = isTileResizableX(slot.id);
			const canY = isTileResizableY(slot.id);
			if (!canX && !canY) continue;

			const edgeZoneX = Math.min(resizeEdgeWidth, Math.max(18, r.w * 0.42));
			const isRowRightEdge = slot.col + slot.colspan >= cols;
			const rightOverhang = isRowRightEdge ? 12 : Math.max(3, colGap * 0.5);

			const edgeZoneY = Math.min(resizeBottomHeight, Math.max(14, r.h * 0.36));
			const isBottomRow = slot.row + Math.max(1, slot.rowspan ?? 1) >= maxRowEnd;
			const bottomOverhang = isBottomRow ? 12 : Math.max(3, rowGap * 0.5);

			const inTileX = sx >= r.x && sx <= r.x + r.w + rightOverhang;
			const inTileY = sy >= r.y && sy <= r.y + r.h + bottomOverhang;
			if (!inTileX || !inTileY) continue;

			const inRightX = sx >= r.x + r.w - edgeZoneX && sx <= r.x + r.w + rightOverhang;
			const inBottomY = sy >= r.y + r.h - edgeZoneY && sy <= r.y + r.h + bottomOverhang;

			let candidateAxis: ResizeAxis | null = null;
			if (inRightX && inBottomY) {
				candidateAxis = constrainResizeAxis('xy', canX, canY);
			} else if (inRightX) {
				candidateAxis = constrainResizeAxis('x', canX, canY);
			} else if (inBottomY) {
				candidateAxis = constrainResizeAxis('y', canX, canY);
			}
			if (!candidateAxis) continue;

			const dist = distanceToResizeHandle(r, candidateAxis, sx, sy);
			if (!bestGeo2D || dist < bestGeo2D.dist) {
				bestGeo2D = { id: slot.id, rect: r, axis: candidateAxis, dist };
			}
		}
		return bestGeo2D
			? { id: bestGeo2D.id, rect: bestGeo2D.rect, axis: bestGeo2D.axis }
			: null;
	}

	function hitTestItem(sx: number, sy: number): TId | null {
		const placed = placeGridItems(options.getItems(), cols);
		for (const slot of placed) {
			const tw = itemWidgets.get(slot.id);
			const st = tw ? itemSprings.get(tw) : null;
			const r = st
				? { x: st.x.value, y: st.y.value, w: st.w.value, h: st.h.value }
				: slotToRect(slot);
			if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) {
				return slot.id;
			}
		}
		return null;
	}

	function pulseItem(id: TId, impulseVel = 0.65) {
		const w = itemWidgets.get(id);
		const st = w ? itemSprings.get(w) : null;
		if (!st) return;
		st.scale.velocity += impulseVel;
		wakeTick();
	}

	function sync() {
		const Gtk = getGI('Gtk', '4.0');
		if (gridDrag && Gtk) {
			gridDrag.set_propagation_phase(
				isEnabled() ? Gtk.PropagationPhase.CAPTURE : Gtk.PropagationPhase.NONE
			);
		}
		if (!pendingDragId) {
			for (const st of itemSprings.values()) {
				if (st.targetScale !== 1) st.targetScale = 1;
			}
		}
		if (!draggingId && !resizingId) {
			applyPlacedSlots(placeGridItems(options.getItems(), cols));
		}
	}

	function clearLongPressTimer() {
		if (longPressTimer !== null) {
			clearTimeout(longPressTimer);
			longPressTimer = null;
		}
	}

	function clearSettleSafetyTimer() {
		if (settleSafetyTimer !== null) {
			clearTimeout(settleSafetyTimer);
			settleSafetyTimer = null;
		}
	}

	/**
	 * Immediately completes any in-flight drop/resize settle animation and invokes its
	 * `onSettled` callback so caller state (`draggingId`/`resizingId`) is NEVER orphaned.
	 */
	function flushSettling() {
		clearSettleSafetyTimer();
		const callbacks: Array<() => void> = [];
		for (const ov of [floatingState, resizeGhostState]) {
			if (ov.settling || ov.onSettled) {
				const cb = ov.onSettled;
				ov.active = false;
				ov.settling = false;
				ov.initialized = false;
				ov.onSettled = null;
				if (cb) callbacks.push(cb);
			}
		}
		if (callbacks.length > 0) {
			invalidateLayouts();
			for (const cb of callbacks) {
				try {
					cb();
				} catch {
					// ignore
				}
			}
		}
	}

	function scheduleSettleSafety() {
		clearSettleSafetyTimer();
		settleSafetyTimer = setTimeout(() => {
			settleSafetyTimer = null;
			if (floatingState.settling || resizeGhostState.settling) {
				snapAllToTargets();
				flushSettling();
			}
		}, 420);
	}

	function isPointOverTrash(px: number, py: number): boolean {
		if (!trashWidget || !gridWidget || typeof trashWidget.compute_bounds !== 'function') return false;
		try {
			const [ok, rect] = trashWidget.compute_bounds(gridWidget);
			if (!ok || !rect) return false;
			const rx = rect.origin?.x ?? 0;
			const ry = rect.origin?.y ?? 0;
			const rw = rect.size?.width ?? 0;
			const rh = rect.size?.height ?? 0;
			return px >= rx && px <= rx + rw && py >= ry && py <= ry + rh;
		} catch {
			return false;
		}
	}

	function cancel() {
		clearDemoTimer();
		clearLongPressTimer();
		gestureFloorHeight = 0;
		dragOutsideGrid = false;
		resizeCancelledOutOfBounds = false;
		if (overTrash) {
			overTrash = false;
			options.onTrashHover?.(false, null);
		}
		if (pendingDragId) {
			const tw = itemWidgets.get(pendingDragId);
			const st = tw ? itemSprings.get(tw) : null;
			if (st) st.targetScale = 1;
			pendingDragId = null;
		}
		for (const st of itemSprings.values()) {
			if (st.targetScale !== 1) st.targetScale = 1;
		}
		if (resizingId) {
			const rid = resizingId;
			resizingId = null;
			activeResizeAxis = null;
			shadowState.active = false;
			shadowState.initialized = false;
			resizeGhostState.active = false;
			resizeGhostState.settling = false;
			resizeGhostState.initialized = false;
			resizeGhostState.onSettled = null;
			applyPlacedSlots(placeGridItems(options.getItems(), cols));
			options.onResizeRelease?.(rid, false);
			options.onResizeEnd?.(rid, false);
		}
		if (draggingId) {
			const did = draggingId;
			draggingId = null;
			previewMoveIdx = -1;
			dragStartIdx = -1;
			shadowState.active = false;
			shadowState.initialized = false;
			floatingState.active = false;
			floatingState.settling = false;
			floatingState.initialized = false;
			floatingState.onSettled = null;
			applyPlacedSlots(placeGridItems(options.getItems(), cols));
			options.onDragRelease?.(did, false);
			options.onDragEnd?.(did, false);
		}
		// Also flush any already-settling overlay whose dragId/resizeId was already cleared!
		flushSettling();
		shadowState.active = false;
		shadowState.initialized = false;
		recomputeTargetHeight();
		if (!floatingState.settling && !resizeGhostState.settling) {
			clearSettleSafetyTimer();
		}
		invalidateLayouts();
	}

	const gridAttachment: GtkAttachment = setup((widget: any) => {
		gridWidget = widget;
		const Gtk = getGI('Gtk', '4.0');
		const MgrClass = getGridLayoutManagerClass();
		if (MgrClass) {
			gridManager = new MgrClass();
			gridManager._delegate = {
				fixedWidth,
				rowHeight,
				getHeight: () => heightSpring.value,
				getChildBox: (child: any): TransformBox | null => {
					const st = itemSprings.get(child);
					if (!st) return null;
					const settled =
						Math.abs(st.x.velocity) < 0.5 &&
						Math.abs(st.y.velocity) < 0.5 &&
						Math.abs(st.w.velocity) < 0.5 &&
						Math.abs(st.h.velocity) < 0.5 &&
						Math.abs(st.scale.value - 1) < 0.001;
					return {
						x: st.x.value,
						y: st.y.value,
						w: st.w.value,
						h: st.h.value,
						scale: st.scale.value,
						rotateDeg: 0,
						snapPixels: settled
					};
				}
			};
			widget.set_layout_manager?.(gridManager);
			if (Gtk?.Overflow) widget.set_overflow?.(Gtk.Overflow.VISIBLE);
		}

		applyPlacedSlots(placeGridItems(options.getItems(), cols));

		if (!Gtk) {
			return () => {
				if (gridManager) {
					gridManager._delegate = null;
					gridManager = null;
				}
				gridWidget = null;
			};
		}

		const scope = new SignalScope();
		const drag = new Gtk.GestureDrag();
		gridDrag = drag;
		drag.set_button(1);
		drag.set_propagation_phase(
			isEnabled() ? Gtk.PropagationPhase.CAPTURE : Gtk.PropagationPhase.NONE
		);

		scope.connect(drag, 'drag-begin', (g: any, sx: number, sy: number) => {
			if (!isEnabled()) return;

			// Always finish any leftover settling animation cleanly before starting a new gesture
			// so prior `onDragEnd`/`onResizeEnd` callbacks are NEVER dropped.
			flushSettling();
			dragOutsideGrid = false;
			resizeCancelledOutOfBounds = false;

			if (options.isIgnoredTarget?.(widget, sx, sy)) {
				pendingDragId = null;
				g.set_state(Gtk.EventSequenceState.DENIED);
				return;
			}

			// 1. Edge / corner resize handle -> continuous multi-step fluid 1D or 2D resize!
			const edgeHit = resizeEnabled ? hitTestResizeEdge(sx, sy) : null;
			if (edgeHit) {
				g.set_state(Gtk.EventSequenceState.CLAIMED);
				const items = options.getItems();
				const found = items.find((i) => i.id === edgeHit.id);
				const startSpan = found?.span ?? 4;
				const startRowSpan = Math.max(1, Math.round(found?.rowSpan ?? 1));
				const placed = placeGridItems(items, cols);
				const startSlot = placed.find((p) => p.id === edgeHit.id);
				const startRect = startSlot ? slotToRect(startSlot) : edgeHit.rect;

				gestureFloorHeight = Math.max(heightSpring.value, targetHeight);
				resizingId = edgeHit.id;
				activeResizeAxis = edgeHit.axis;
				resizeStartWidth = startRect.w;
				resizeStartHeight = startRect.h;
				resizeInitialSpan = startSpan;
				resizeInitialRowSpan = startRowSpan;
				previewResizeSpan = startSpan;
				previewResizeRowSpan = startRowSpan;

				// Snap-target confirmation shadow + continuous fluid resize preview overlay
				shadowState.initialized = false;
				setOverlayTarget(shadowState, startRect, true);
				resizeGhostState.initialized = false;
				resizeGhostState.settling = false;
				resizeGhostState.onSettled = null;
				resizeGhostState.scale.value = 1.0;
				resizeGhostState.scale.velocity = 0.45;
				resizeGhostState.targetScale = 1.015;
				setOverlayTarget(resizeGhostState, startRect, true);

				options.onSelect?.(edgeHit.id);
				options.onResizeStart?.(edgeHit.id, startSpan);
				options.onResizeStart2D?.(edgeHit.id, startSpan, startRowSpan, edgeHit.axis);
				return;
			}

			// 2. Tile body -> tactile press-down + prepare preview-shadow DragOverlay
			const hit = hitTestItem(sx, sy);
			if (!hit) {
				options.onSelect?.(null);
				return;
			}
			const tw = itemWidgets.get(hit);
			const st = tw ? itemSprings.get(tw) : null;
			const r = st
				? { x: st.x.value, y: st.y.value, w: st.w.value, h: st.h.value }
				: slotToRect(placeGridItems(options.getItems(), cols).find((p) => p.id === hit)!);

			pendingDragId = hit;
			dragOriginX = sx;
			dragOriginY = sy;
			dragOriginRect = { ...r };
			dragGrabOffsetX = sx - r.x;
			dragGrabOffsetY = sy - r.y;
			dragCardW = Math.max(48, r.w);
			dragCardH = Math.max(32, r.h);
			if (st) {
				st.targetScale = 0.974;
				wakeTick();
			}

			clearLongPressTimer();
			if (activationDelayMs > 0) {
				const capturedId = hit;
				longPressTimer = setTimeout(() => {
					longPressTimer = null;
					if (pendingDragId !== capturedId || draggingId || resizingId) return;
					const items = options.getItems();
					const idx = items.findIndex((i) => i.id === capturedId);
					if (idx < 0) return;
					g.set_state(Gtk.EventSequenceState.CLAIMED);
					const placed = placeGridItems(items, cols);
					const startSlot = placed[idx];
					const w = itemWidgets.get(capturedId);
					const wst = w ? itemSprings.get(w) : null;
					if (wst) wst.targetScale = 1.0;
					const startRect = wst
						? { x: wst.x.value, y: wst.y.value, w: wst.w.value, h: wst.h.value }
						: slotToRect(startSlot);
					gestureFloorHeight = Math.max(heightSpring.value, targetHeight);
					draggingId = capturedId;
					dragStartIdx = idx;
					previewMoveIdx = idx;
					dragCardW = Math.max(48, startRect.w);
					dragCardH = Math.max(32, startRect.h);
					shadowState.initialized = false;
					setOverlayTarget(shadowState, slotToRect(startSlot), true);
					floatingState.initialized = false;
					floatingState.settling = false;
					floatingState.onSettled = null;
					floatingState.scale.value = 1.0;
					floatingState.scale.velocity = 0.65;
					floatingState.targetScale = liftScale;
					floatingState.tilt.value = 0;
					floatingState.tilt.velocity = 0;
					setOverlayTarget(floatingState, startRect, true);
					options.onSelect?.(capturedId);
					options.onDragStart?.(capturedId, idx);
				}, activationDelayMs);
			}
		});

		scope.connect(drag, 'drag-update', (g: any, dx: number, dy: number) => {
			if (!isEnabled()) return;

			// === CONTINUOUS FLUID MULTI-STEP 1D / 2D RESIZE (ZERO DOM MUTATION MID-GESTURE!) ===
			if (resizingId) {
				if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
				const axis = activeResizeAxis ?? 'x';
				const allowX = axis === 'x' || axis === 'xy';
				const allowY = axis === 'y' || axis === 'xy';

				const verticalAbortLimit = Math.max(200, rowHeight * 4);
				const horizAbortLimit = Math.max(220, fixedWidth * 0.85);
				const nowOutOfBounds =
					axis === 'x'
						? Math.abs(dy) > verticalAbortLimit
						: axis === 'y'
							? Math.abs(dx) > horizAbortLimit
							: false;

				if (nowOutOfBounds) {
					if (!resizeCancelledOutOfBounds) {
						resizeCancelledOutOfBounds = true;
						shadowState.active = false;
						resizeGhostState.targetScale = 0.96;
						const spanWasChanged = previewResizeSpan !== resizeInitialSpan;
						const rowSpanWasChanged = previewResizeRowSpan !== resizeInitialRowSpan;
						if (spanWasChanged || rowSpanWasChanged) {
							previewResizeSpan = resizeInitialSpan;
							previewResizeRowSpan = resizeInitialRowSpan;
							applyPlacedSlots(placeGridItems(options.getItems(), cols), null);
							if (spanWasChanged) {
								options.onResizePreview?.(resizingId, resizeInitialSpan);
							}
							options.onResizePreview2D?.(
								resizingId,
								resizeInitialSpan,
								resizeInitialRowSpan
							);
						}
						const origSlot = placeGridItems(options.getItems(), cols).find(
							(p) => p.id === resizingId
						);
						if (origSlot) {
							const origRect = slotToRect(origSlot);
							resizeGhostState.targetX = origRect.x;
							resizeGhostState.targetY = origRect.y;
							resizeGhostState.targetW = origRect.w;
							resizeGhostState.targetH = origRect.h;
						}
						wakeTick();
					}
					return;
				}
				if (resizeCancelledOutOfBounds) {
					resizeCancelledOutOfBounds = false;
					resizeGhostState.targetScale = 1.015;
					const curSlot = buildPreviewPlacedForResize(
						resizingId,
						previewResizeSpan,
						resizeAxes === 'xy' ? previewResizeRowSpan : undefined
					).find((p) => p.id === resizingId);
					if (curSlot) setOverlayTarget(shadowState, slotToRect(curSlot), false);
				}

				const allowedCols = getAllowedColSpans(resizingId);
				const allowedRows = getAllowedRowSpansFor(resizingId, resizeInitialRowSpan);
				const minRowH = rowSpanToHeight(allowedRows[0]);
				const maxRowH = rowSpanToHeight(allowedRows[allowedRows.length - 1]);

				let nextSpan = previewResizeSpan;
				let nextRowSpan = previewResizeRowSpan;
				let displayW = spanToWidth(previewResizeSpan);
				let displayH = rowSpanToHeight(previewResizeRowSpan);

				if (allowX && allowY) {
					const res2d = computeMagneticResize2D({
						rawWidthPx: resizeStartWidth + dx,
						rawHeightPx: resizeStartHeight + dy,
						allowedSpans: allowedCols,
						allowedRowSpans: allowedRows,
						spanToWidth,
						rowSpanToHeight,
						maxWidthPx: fixedWidth,
						maxHeightPx: maxRowH + 8,
						currentSpan: previewResizeSpan,
						currentRowSpan: previewResizeRowSpan
					});
					if (allowedCols.length > 1) {
						nextSpan = res2d.snappedSpan;
						displayW = res2d.displayWidthPx;
					}
					if (allowedRows.length > 1) {
						nextRowSpan = res2d.snappedRowSpan;
						displayH = res2d.displayHeightPx;
					}
				} else if (allowX) {
					const resX = computeMagneticResize(
						resizeStartWidth + dx,
						allowedCols,
						spanToWidth,
						fixedWidth,
						previewResizeSpan
					);
					nextSpan = resX.snappedSpan;
					displayW = resX.displayWidthPx;
				} else if (allowY) {
					const resY = computeMagneticResize(
						resizeStartHeight + dy,
						allowedRows,
						rowSpanToHeight,
						maxRowH + 8,
						previewResizeRowSpan
					);
					nextRowSpan = resY.snappedSpan;
					displayH = resY.displayWidthPx;
				}

				const spanChanged = nextSpan !== previewResizeSpan;
				const rowSpanChanged = nextRowSpan !== previewResizeRowSpan;
				if (spanChanged || rowSpanChanged) {
					previewResizeSpan = nextSpan;
					previewResizeRowSpan = nextRowSpan;
					const previewPlaced = buildPreviewPlacedForResize(
						resizingId,
						nextSpan,
						resizeAxes === 'xy' ? nextRowSpan : undefined
					);
					applyPlacedSlots(previewPlaced, null);
					const selfSlot = previewPlaced.find((p) => p.id === resizingId);
					if (selfSlot) {
						const snapRect = slotToRect(selfSlot);
						setOverlayTarget(shadowState, snapRect, false);
						resizeGhostState.targetX = snapRect.x;
						resizeGhostState.targetY = snapRect.y;
						resizeGhostState.scale.velocity += 0.65; // haptic-like visual snap pop
					}
					if (spanChanged) {
						options.onResizePreview?.(resizingId, nextSpan);
					}
					options.onResizePreview2D?.(resizingId, nextSpan, nextRowSpan);
				}

				const previewPlacedNow = buildPreviewPlacedForResize(
					resizingId,
					previewResizeSpan,
					resizeAxes === 'xy' ? previewResizeRowSpan : undefined
				);
				const selfSlot = previewPlacedNow.find((p) => p.id === resizingId);
				const selfRect = selfSlot
					? slotToRect(selfSlot)
					: { x: 0, y: 0, w: displayW, h: displayH };
				const clampedFluidW = allowX
					? Math.max(
							spanToWidth(allowedCols[0]) - 6,
							Math.min(fixedWidth - selfRect.x, displayW)
						)
					: selfRect.w;
				const clampedFluidH = allowY
					? Math.max(minRowH - 6, Math.min(maxRowH + 8, displayH))
					: selfRect.h;

				resizeGhostState.targetX = selfRect.x;
				resizeGhostState.targetY = selfRect.y;
				resizeGhostState.targetW = clampedFluidW;
				resizeGhostState.targetH = clampedFluidH;
				wakeTick();
				return;
			}

			if (!pendingDragId) return;

			// === LIFT INTO GPU DRAG OVERLAY AFTER THRESHOLD ===
			if (!draggingId) {
				if (activationDelayMs > 0) {
					// If user moved too far before long-press fired, cancel pending long-press
					if (Math.hypot(dx, dy) > Math.max(8, dragThreshold * 2)) {
						clearLongPressTimer();
						const tw = itemWidgets.get(pendingDragId);
						const st = tw ? itemSprings.get(tw) : null;
						if (st) st.targetScale = 1.0;
						pendingDragId = null;
					}
					return;
				}
				if (Math.hypot(dx, dy) < dragThreshold) return;
				g.set_state(Gtk.EventSequenceState.CLAIMED);

				const items = options.getItems();
				const idx = items.findIndex((i) => i.id === pendingDragId);
				if (idx < 0) {
					pendingDragId = null;
					return;
				}

				const tw = itemWidgets.get(pendingDragId);
				const st = tw ? itemSprings.get(tw) : null;
				if (st) st.targetScale = 1.0;

				const placed = placeGridItems(items, cols);
				const startSlot = placed[idx];
				const startRect = st
					? { x: st.x.value, y: st.y.value, w: st.w.value, h: st.h.value }
					: slotToRect(startSlot);

				gestureFloorHeight = Math.max(heightSpring.value, targetHeight);
				draggingId = pendingDragId;
				dragStartIdx = idx;
				previewMoveIdx = idx;
				dragCardW = Math.max(48, startRect.w);
				dragCardH = Math.max(32, startRect.h);
				dragOutsideGrid = false;

				// Clear landing confirmation shadow starts at tile's slot
				shadowState.initialized = false;
				setOverlayTarget(shadowState, slotToRect(startSlot), true);

				// Lifted live DragOverlay card pops smoothly off the grid
				floatingState.initialized = false;
				floatingState.settling = false;
				floatingState.onSettled = null;
				floatingState.scale.value = 1.0;
				floatingState.scale.velocity = 0.65;
				floatingState.targetScale = liftScale;
				floatingState.tilt.value = 0;
				floatingState.tilt.velocity = 0;
				setOverlayTarget(floatingState, startRect, true);

				options.onSelect?.(draggingId);
				options.onDragStart?.(draggingId, idx);
			}

			const px = dragOriginX + dx;
			const py = dragOriginY + dy;
			const gridH = Math.max(heightSpring.value, targetHeight, rowHeight);
			const maxX = Math.max(0, fixedWidth - dragCardW);
			const maxY = Math.max(0, gridH - dragCardH);
			const containerRect: GridBox = {
				x: 0,
				y: 0,
				w: fixedWidth,
				h: gridH
			};
			let fx = Math.max(-10, Math.min(maxX + 10, px - dragGrabOffsetX));
			let fy = Math.max(-10, Math.min(maxY + 14, py - dragGrabOffsetY));
			if (combinedModifier) {
				const modded = combinedModifier({
					transform: { x: fx, y: fy },
					originRect: dragOriginRect,
					containerRect
				});
				fx = modded.x;
				fy = modded.y;
			}

			// 180Hz native GPU move (ZERO Svelte re-renders!)
			floatingState.targetX = fx;
			floatingState.targetY = fy;
			floatingState.targetW = dragCardW;
			floatingState.targetH = dragCardH;
			options.onDragMove?.(draggingId, px, py, gridWidget);

			// Optional Android-style drag-to-trash detection
			const nowTrash = isPointOverTrash(px, py);
			if (nowTrash !== overTrash) {
				overTrash = nowTrash;
				floatingState.targetScale = nowTrash ? 0.86 : dragOutsideGrid ? 0.94 : liftScale;
				shadowState.active = !nowTrash && !dragOutsideGrid;
				options.onTrashHover?.(nowTrash, nowTrash ? draggingId : null);
			}

			// Detect dragging clearly outside the grid drop zone (non-target -> preview revert!)
			const nowOutside =
				!nowTrash &&
				(px < -dropOutBoundsMargin ||
					px > fixedWidth + dropOutBoundsMargin ||
					py < -dropOutBoundsMargin ||
					py > gridH + dropOutBoundsMargin);
			if (nowOutside !== dragOutsideGrid) {
				dragOutsideGrid = nowOutside;
				if (nowOutside) {
					shadowState.active = false;
					floatingState.targetScale = 0.94;
					if (previewMoveIdx !== dragStartIdx) {
						previewMoveIdx = dragStartIdx;
						applyPlacedSlots(placeGridItems(options.getItems(), cols), null);
						options.onDragOver?.(draggingId, dragStartIdx);
					}
				} else {
					floatingState.targetScale = liftScale;
					const landingSlot = buildPreviewPlacedForMove(draggingId, previewMoveIdx).find(
						(p) => p.id === draggingId
					);
					if (landingSlot) {
						setOverlayTarget(shadowState, slotToRect(landingSlot), false);
					}
				}
			}

			if (!overTrash && !dragOutsideGrid) {
				// Compute preview drop slot directly from clamped pointer coordinates
				const queryX = Math.max(0, Math.min(fixedWidth, px));
				const queryY = Math.max(0, Math.min(gridH, py));
				const nextIdx = computeGridDropIndex(
					options.getItems(),
					draggingId,
					queryX,
					queryY,
					cols,
					slotToRect,
					4
				);
				if (nextIdx >= 0 && nextIdx !== previewMoveIdx) {
					previewMoveIdx = nextIdx;
					const previewPlaced = buildPreviewPlacedForMove(draggingId, nextIdx);
					applyPlacedSlots(previewPlaced, null);
					const landingSlot = previewPlaced.find((p) => p.id === draggingId);
					if (landingSlot) {
						setOverlayTarget(shadowState, slotToRect(landingSlot), false);
					}
					options.onDragOver?.(draggingId, nextIdx);
				}
			}
			wakeTick();
		});

		scope.connect(drag, 'drag-end', (_g: any, endDx?: number, endDy?: number) => {
			clearLongPressTimer();
			gestureFloorHeight = 0;

			// === CONFIRM FLUID RESIZE ON RELEASE ===
			if (resizingId) {
				const rid = resizingId;
				const finalSpan = previewResizeSpan;
				const finalRowSpan = previewResizeRowSpan;
				const axisAtEnd = activeResizeAxis ?? 'x';
				const verticalAbortLimit = Math.max(200, rowHeight * 4);
				const endOutVert =
					axisAtEnd === 'x' &&
					typeof endDy === 'number' &&
					Number.isFinite(endDy) &&
					Math.abs(endDy) > verticalAbortLimit;
				const horizAbortLimit = Math.max(220, fixedWidth * 0.85);
				const endOutHoriz =
					axisAtEnd === 'y' &&
					typeof endDx === 'number' &&
					Number.isFinite(endDx) &&
					Math.abs(endDx) > horizAbortLimit;
				const wasAborted = resizeCancelledOutOfBounds || endOutVert || endOutHoriz;
				const spanChanged = finalSpan !== resizeInitialSpan;
				const rowSpanChanged = finalRowSpan !== resizeInitialRowSpan;
				const committed = !wasAborted && (spanChanged || rowSpanChanged);
				resizingId = null;
				activeResizeAxis = null;
				resizeCancelledOutOfBounds = false;

				shadowState.active = false;
				shadowState.initialized = false;

				if (committed) {
					if (spanChanged) {
						options.onResizeCommit?.(rid, finalSpan);
					}
					options.onResizeCommit2D?.(rid, finalSpan, finalRowSpan);
				}
				options.onResizeRelease?.(rid, committed);

				// Smoothly spring-settle the resize ghost into the exact snapped slot before handing back
				const finalPlaced = placeGridItems(options.getItems(), cols);
				applyPlacedSlots(finalPlaced);
				const landedSlot = finalPlaced.find((p) => p.id === rid);
				const landedRect = landedSlot ? slotToRect(landedSlot) : null;

				if (landedRect && resizeGhostState.active) {
					resizeGhostState.settling = true;
					resizeGhostState.targetX = landedRect.x;
					resizeGhostState.targetY = landedRect.y;
					resizeGhostState.targetW = landedRect.w;
					resizeGhostState.targetH = landedRect.h;
					resizeGhostState.targetScale = 1.0;
					resizeGhostState.onSettled = () => {
						options.onResizeEnd?.(rid, committed);
						if (committed) pulseItem(rid, 0.32);
					};
					scheduleSettleSafety();
					wakeTick();
				} else {
					resizeGhostState.active = false;
					resizeGhostState.settling = false;
					resizeGhostState.initialized = false;
					options.onResizeEnd?.(rid, committed);
				}
				return;
			}

			// === CONFIRM DROP ON RELEASE WITH COORDINATED SPRING SETTLE ===
			if (draggingId) {
				const did = draggingId;
				const wasTrash = overTrash;
				const gridH = Math.max(heightSpring.value, targetHeight, rowHeight);
				const endOutside =
					!wasTrash &&
					typeof endDx === 'number' &&
					typeof endDy === 'number' &&
					Number.isFinite(endDx) &&
					Number.isFinite(endDy) &&
					(dragOriginX + endDx < -dropOutBoundsMargin ||
						dragOriginX + endDx > fixedWidth + dropOutBoundsMargin ||
						dragOriginY + endDy < -dropOutBoundsMargin ||
						dragOriginY + endDy > gridH + dropOutBoundsMargin);
				const wasOutside = dragOutsideGrid || endOutside;
				const targetIdx = previewMoveIdx;
				const committed = !wasTrash && !wasOutside && targetIdx >= 0 && targetIdx !== dragStartIdx;
				draggingId = null;
				pendingDragId = null;
				previewMoveIdx = -1;
				dragStartIdx = -1;
				dragOutsideGrid = false;
				if (overTrash) {
					overTrash = false;
					options.onTrashHover?.(false, null);
				}

				shadowState.active = false;
				shadowState.initialized = false;

				const endPx = dragOriginX + (typeof endDx === 'number' && Number.isFinite(endDx) ? endDx : 0);
				const endPy = dragOriginY + (typeof endDy === 'number' && Number.isFinite(endDy) ? endDy : 0);
				if (!wasTrash && options.onExternalDrop?.(did, endPx, endPy, gridWidget)) {
					floatingState.active = false;
					floatingState.settling = false;
					floatingState.initialized = false;
					options.onDragRelease?.(did, true);
					options.onDragEnd?.(did, true);
					applyPlacedSlots(placeGridItems(options.getItems(), cols));
					return;
				}

				if (wasTrash) {
					floatingState.active = false;
					floatingState.settling = false;
					floatingState.initialized = false;
					options.onDelete?.(did);
					options.onDragRelease?.(did, true);
					options.onDragEnd?.(did, true);
					applyPlacedSlots(placeGridItems(options.getItems(), cols));
					return;
				}

				if (committed) {
					options.onMoveCommit?.(did, targetIdx);
				}
				options.onDragRelease?.(did, committed);

				const finalPlaced = placeGridItems(options.getItems(), cols);
				applyPlacedSlots(finalPlaced);
				const landedSlot = finalPlaced.find((p) => p.id === did);
				const landedRect = landedSlot ? slotToRect(landedSlot) : null;

				if (landedRect && floatingState.active) {
					floatingState.settling = true;
					floatingState.targetX = landedRect.x;
					floatingState.targetY = landedRect.y;
					floatingState.targetW = landedRect.w;
					floatingState.targetH = landedRect.h;
					floatingState.targetScale = 1.0;
					floatingState.targetTilt = 0;
					floatingState.onSettled = () => {
						options.onDragEnd?.(did, committed);
						if (committed) pulseItem(did, 0.34);
					};
					scheduleSettleSafety();
					wakeTick();
				} else {
					floatingState.active = false;
					floatingState.settling = false;
					floatingState.initialized = false;
					options.onDragEnd?.(did, committed);
				}
				return;
			}

			// === CLEAN CLICK WITHOUT DRAGGING -> SELECT ===
			if (pendingDragId) {
				const tappedId = pendingDragId;
				pendingDragId = null;
				const tw = itemWidgets.get(tappedId);
				const st = tw ? itemSprings.get(tw) : null;
				if (st) {
					st.targetScale = 1.0;
					st.scale.velocity += 0.42;
					wakeTick();
				}
				options.onSelect?.(tappedId);
			}
		});

		scope.connect(drag, 'cancel', () => {
			// Cancel cleanly reverts preview WITHOUT accidentally committing!
			cancel();
		});

		scope.connect(drag, 'sequence-state-changed', (_g: any, _seq: any, state: number) => {
			if (state === Gtk.EventSequenceState?.DENIED) {
				cancel();
			}
		});

		widget.add_controller(drag);
		scope.add(() => safeRemoveController(widget, drag));
		scope.connect(widget, 'unmap', () => cancel());
		scope.connect(widget, 'hide', () => cancel());

		return () => {
			cancel();
			clearSettleSafetyTimer();
			if (tickId !== null) {
				try {
					widget.remove_tick_callback?.(tickId);
				} catch {
					// ignore
				}
				tickId = null;
			}
			scope.dispose();
			if (gridManager) {
				gridManager._delegate = null;
				gridManager = null;
			}
			gridDrag = null;
			gridWidget = null;
		};
	});

	const overlayAttachment: GtkAttachment = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const OverlayClass = getOverlayLayoutManagerClass();
		if (OverlayClass) {
			overlayManager = new OverlayClass();
			overlayManager._delegate = {
				getOverlayBox: (child: any): TransformBox | null => {
					if (child === shadowWidget && shadowState.active) {
						return {
							x: shadowState.x.value,
							y: shadowState.y.value,
							w: shadowState.w.value,
							h: shadowState.h.value,
							scale: 1,
							rotateDeg: 0,
							snapPixels: false
						};
					}
					if (child === resizeGhostWidget && resizeGhostState.active) {
						return {
							x: resizeGhostState.x.value,
							y: resizeGhostState.y.value,
							w: resizeGhostState.w.value,
							h: resizeGhostState.h.value,
							scale: resizeGhostState.scale.value,
							rotateDeg: 0,
							snapPixels: false
						};
					}
					if (child === floatingWidget && floatingState.active) {
						return {
							x: floatingState.x.value,
							y: floatingState.y.value,
							w: floatingState.w.value,
							h: floatingState.h.value,
							scale: floatingState.scale.value,
							rotateDeg: floatingState.tilt.value,
							snapPixels: false
						};
					}
					return null;
				}
			};
			widget.set_layout_manager?.(overlayManager);
			if (Gtk?.Overflow) widget.set_overflow?.(Gtk.Overflow.VISIBLE);
		}
		invalidateLayouts();
		return () => {
			if (overlayManager) {
				overlayManager._delegate = null;
				overlayManager = null;
			}
		};
	});

	const dropShadowAttachment: GtkAttachment = setup((widget: any) => {
		shadowWidget = widget;
		invalidateLayouts();
		return () => {
			if (shadowWidget === widget) shadowWidget = null;
		};
	});

	const floatingCardAttachment: GtkAttachment = setup((widget: any) => {
		floatingWidget = widget;
		invalidateLayouts();
		return () => {
			if (floatingWidget === widget) floatingWidget = null;
		};
	});

	const resizeGhostAttachment: GtkAttachment = setup((widget: any) => {
		resizeGhostWidget = widget;
		invalidateLayouts();
		return () => {
			if (resizeGhostWidget === widget) resizeGhostWidget = null;
		};
	});

	function item(id: TId): GtkAttachment {
		let cached = memoizedItemAttachments.get(id);
		if (!cached) {
			cached = setup((widget: any) => {
				const Gtk = getGI('Gtk', '4.0');
				if (Gtk?.Overflow && typeof widget.set_overflow === 'function') {
					widget.set_overflow(Gtk.Overflow.VISIBLE);
				}
				itemWidgets.set(id, widget);
				const placed = placeGridItems(options.getItems(), cols);
				const slot = placed.find((p) => p.id === id);
				if (slot) {
					const r = slotToRect(slot);
					itemSprings.set(widget, {
						x: { value: r.x, velocity: 0 },
						targetX: r.x,
						y: { value: r.y, velocity: 0 },
						targetY: r.y,
						w: { value: r.w, velocity: 0 },
						targetW: r.w,
						h: { value: r.h, velocity: 0 },
						targetH: r.h,
						scale: { value: 1, velocity: 0 },
						targetScale: 1
					});
					recomputeTargetHeight();
					invalidateLayouts();
				}
				return () => {
					if (itemWidgets.get(id) === widget) {
						itemWidgets.delete(id);
						memoizedItemAttachments.delete(id);
					}
					if (itemSprings.delete(widget)) {
						recomputeTargetHeight();
						wakeTick();
					}
				};
			});
			memoizedItemAttachments.set(id, cached);
		}
		return cached;
	}

	function getItemRect(id: TId): GridBox | null {
		const w = itemWidgets.get(id);
		const st = w ? itemSprings.get(w) : null;
		if (!st) return null;
		return { x: st.x.value, y: st.y.value, w: st.w.value, h: st.h.value };
	}

	const trashZoneAttachment: GtkAttachment = setup((widget: any) => {
		trashWidget = widget;
		return () => {
			if (trashWidget === widget) trashWidget = null;
		};
	});

	const keyboardAttachment: GtkAttachment = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gtk || !Gdk) return;

		const scope = new SignalScope();
		const keyCtrl = new Gtk.EventControllerKey();
		scope.connect(
			keyCtrl,
			'key-pressed',
			(_ctrl: any, keyval: number, _keycode: number, state: number) => {
			if (!isEnabled()) return false;
			const ctrlDown = Boolean(state & Gdk.ModifierType.CONTROL_MASK);
			const shiftDown = Boolean(state & Gdk.ModifierType.SHIFT_MASK);

			if (keyval === Gdk.KEY_Escape) {
				if (draggingId || resizingId) {
					cancel();
				} else {
					options.onEscape?.();
				}
				return true;
			}
			if (ctrlDown && (keyval === Gdk.KEY_z || keyval === Gdk.KEY_Z)) {
				options.onUndo?.();
				return true;
			}

			const sel = options.getSelectedId?.() ?? null;
			if (!sel) return false;
			const items = options.getItems();
			const curIdx = items.findIndex((w) => w.id === sel);
			if (curIdx < 0) return false;

			// Vertical rowSpan resize via Shift+Up/Down when 2-axis resize is enabled
			if (
				resizeEnabled &&
				resizeAxes === 'xy' &&
				shiftDown &&
				(keyval === Gdk.KEY_Up || keyval === Gdk.KEY_Down)
			) {
				const curSpan = items[curIdx].span;
				const curRowSpan = Math.max(1, Math.round(items[curIdx].rowSpan ?? 1));
				const allowedRows = getAllowedRowSpansFor(sel, curRowSpan);
				const rIdx = allowedRows.indexOf(curRowSpan);
				const baseIdx = rIdx >= 0 ? rIdx : findNearestAllowedIndex(allowedRows, curRowSpan);
				const grow = keyval === Gdk.KEY_Down;
				const nextIdx = Math.max(0, Math.min(allowedRows.length - 1, baseIdx + (grow ? 1 : -1)));
				const nextRowSpan = allowedRows[nextIdx];
				if (nextRowSpan !== curRowSpan) {
					options.onResizeCommit2D?.(sel, curSpan, nextRowSpan);
					pulseItem(sel, 0.7);
				}
				return true;
			}

			// Horizontal colSpan resize via Shift+Left/Right or +/-
			if (
				resizeEnabled &&
				((shiftDown && (keyval === Gdk.KEY_Left || keyval === Gdk.KEY_Right)) ||
					keyval === Gdk.KEY_minus ||
					keyval === Gdk.KEY_plus ||
					keyval === Gdk.KEY_equal)
			) {
				const allowed = getAllowedColSpans(sel);
				const curSpan = items[curIdx].span;
				const curRowSpan = Math.max(1, Math.round(items[curIdx].rowSpan ?? 1));
				const sIdx = allowed.indexOf(curSpan);
				const baseIdx = sIdx >= 0 ? sIdx : findNearestAllowedIndex(allowed, curSpan);
				const grow = keyval === Gdk.KEY_Right || keyval === Gdk.KEY_plus || keyval === Gdk.KEY_equal;
				const nextIdx = Math.max(0, Math.min(allowed.length - 1, baseIdx + (grow ? 1 : -1)));
				const nextSpan = allowed[nextIdx];
				if (nextSpan !== curSpan) {
					options.onResizeCommit?.(sel, nextSpan);
					options.onResizeCommit2D?.(sel, nextSpan, curRowSpan);
					pulseItem(sel, 0.7);
				}
				return true;
			}

			if (keyval === Gdk.KEY_Left || keyval === Gdk.KEY_Right) {
				const nextIdx = Math.max(
					0,
					Math.min(items.length - 1, curIdx + (keyval === Gdk.KEY_Right ? 1 : -1))
				);
				if (nextIdx !== curIdx) {
					options.onMoveCommit?.(sel, nextIdx);
					pulseItem(sel, 0.45);
				}
				return true;
			}

			if (keyval === Gdk.KEY_Up || keyval === Gdk.KEY_Down) {
				const placed = placeGridItems(items, cols);
				const curPlaced = placed.find((p) => p.id === sel);
				if (curPlaced) {
					const r = slotToRect(curPlaced);
					const deltaY = keyval === Gdk.KEY_Down ? rowHeight + rowGap + 6 : -(rowHeight + rowGap + 6);
					const nextIdx = computeGridDropIndex(
						items,
						sel,
						r.x + r.w * 0.5,
						r.y + r.h * 0.5 + deltaY,
						cols,
						slotToRect,
						0
					);
					if (nextIdx >= 0 && nextIdx !== curIdx) {
						options.onMoveCommit?.(sel, nextIdx);
						pulseItem(sel, 0.45);
					}
				}
				return true;
			}

			if (keyval === Gdk.KEY_Delete || keyval === Gdk.KEY_BackSpace) {
				options.onDelete?.(sel);
				return true;
			}
			return false;
		});

		widget.add_controller(keyCtrl);
		scope.add(() => safeRemoveController(widget, keyCtrl));
		return () => scope.dispose();
	});

	let demoTickId: number | null = null;
	let demoTickWidget: any = null;
	const demoFallbackScope = new SignalScope();

	function clearDemoTimer() {
		if (demoTickId !== null && demoTickWidget) {
			try {
				demoTickWidget.remove_tick_callback?.(demoTickId);
			} catch {
				// ignore
			}
		}
		demoTickId = null;
		demoTickWidget = null;
		demoFallbackScope.dispose();
	}

	function monotonicNowUs(GLib: any, clock?: any): number {
		return clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
	}

	function startDemoDriver(stepFn: (nowUs: number, dtSec: number) => boolean): boolean {
		const GLib = getGI('GLib', '2.0');
		if (gridWidget?.get_mapped?.() && typeof gridWidget.add_tick_callback === 'function') {
			let lastDemoUs = 0;
			demoTickWidget = gridWidget;
			demoTickId = gridWidget.add_tick_callback((_w: any, clock: any) => {
				const nowUs = monotonicNowUs(GLib, clock);
				const dt =
					lastDemoUs === 0
						? getRefreshRateDt(clock, nowUs, 0)
						: Math.min(0.05, Math.max(0.001, (nowUs - lastDemoUs) / 1_000_000));
				lastDemoUs = nowUs;
				const keep = stepFn(nowUs, dt);
				if (!keep) {
					demoTickId = null;
					demoTickWidget = null;
					return GLib?.SOURCE_REMOVE ?? false;
				}
				return GLib?.SOURCE_CONTINUE ?? true;
			});
			return true;
		}
		let lastDemoUs = monotonicNowUs(GLib);
		demoFallbackScope.timeout(16, () => {
			const nowUs = monotonicNowUs(GLib);
			const dt = Math.min(0.05, Math.max(0.001, (nowUs - lastDemoUs) / 1_000_000));
			lastDemoUs = nowUs;
			return stepFn(nowUs, dt);
		});
		return true;
	}

	function animateDrag(id: TId, targetId: TId, durationMs = 760): boolean {
		clearDemoTimer();
		flushSettling();

		const items = options.getItems();
		const startIdx = items.findIndex((i) => i.id === id);
		const destIdx = items.findIndex((i) => i.id === targetId);
		if (startIdx < 0 || destIdx < 0 || startIdx === destIdx) return false;

		if (isReducedMotion()) {
			options.onSelect?.(id);
			options.onDragStart?.(id, startIdx);
			options.onMoveCommit?.(id, destIdx);
			options.onDragRelease?.(id, true);
			applyPlacedSlots(placeGridItems(options.getItems(), cols));
			options.onDragEnd?.(id, true);
			return true;
		}

		const placed = placeGridItems(items, cols);
		const startSlot = placed[startIdx];
		const destSlot = placed[destIdx];
		if (!startSlot || !destSlot) return false;

		const startRect = slotToRect(startSlot);
		const destRect = slotToRect(destSlot);

		gestureFloorHeight = Math.max(heightSpring.value, targetHeight);
		draggingId = id;
		dragStartIdx = startIdx;
		previewMoveIdx = startIdx;
		dragCardW = Math.max(48, startRect.w);
		dragCardH = Math.max(32, startRect.h);
		dragOutsideGrid = false;

		shadowState.initialized = false;
		setOverlayTarget(shadowState, startRect, true);

		floatingState.initialized = false;
		floatingState.settling = false;
		floatingState.onSettled = null;
		floatingState.scale.value = 1.0;
		floatingState.scale.velocity = 0.72;
		floatingState.targetScale = liftScale;
		floatingState.tilt.value = 0;
		floatingState.tilt.velocity = 0;
		setOverlayTarget(floatingState, startRect, true);

		options.onSelect?.(id);
		options.onDragStart?.(id, startIdx);
		wakeTick();

		let startUs = 0;
		const totalMs = Math.max(240, durationMs);
		const arcOffsetX = Math.abs(destRect.x - startRect.x) < 20 ? 18 : 0;
		const arcOffsetY = Math.abs(destRect.y - startRect.y) < 20 ? -18 : -14;
		let prevFx = startRect.x;

		return startDemoDriver((nowUs, dtSec) => {
			if (draggingId !== id) {
				return false;
			}
			if (startUs === 0) startUs = nowUs;
			const rawT = Math.min(1, Math.max(0, (nowUs - startUs) / 1000 / totalMs));
			// Smooth easeInOutCubic
			const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
			const arc = Math.sin(rawT * Math.PI);

			const fx = startRect.x + (destRect.x - startRect.x) * t + arcOffsetX * arc;
			const fy = startRect.y + (destRect.y - startRect.y) * t + arcOffsetY * arc;
			const vx = dtSec > 0 ? (fx - prevFx) / dtSec : 0;
			prevFx = fx;

			floatingState.targetX = fx;
			floatingState.targetY = fy;
			floatingState.targetW = dragCardW;
			floatingState.targetH = dragCardH;
			floatingState.targetTilt = Math.max(-3.6, Math.min(3.6, vx * 0.008));

			const gridH = Math.max(heightSpring.value, targetHeight, rowHeight);
			const queryX = Math.max(0, Math.min(fixedWidth, fx + dragCardW * 0.5));
			const queryY = Math.max(0, Math.min(gridH, fy + dragCardH * 0.5));
			const nextIdx = computeGridDropIndex(
				options.getItems(),
				id,
				queryX,
				queryY,
				cols,
				slotToRect,
				5
			);
			if (nextIdx >= 0 && nextIdx !== previewMoveIdx) {
				previewMoveIdx = nextIdx;
				const previewPlaced = buildPreviewPlacedForMove(id, nextIdx);
				applyPlacedSlots(previewPlaced, null);
				const landingSlot = previewPlaced.find((p) => p.id === id);
				if (landingSlot) setOverlayTarget(shadowState, slotToRect(landingSlot), false);
				options.onDragOver?.(id, nextIdx);
			}
			wakeTick();

			if (rawT >= 1) {
				const targetIdx = previewMoveIdx >= 0 ? previewMoveIdx : destIdx;
				const committed = targetIdx !== dragStartIdx;
				draggingId = null;
				previewMoveIdx = -1;
				dragStartIdx = -1;
				gestureFloorHeight = 0;

				shadowState.active = false;
				shadowState.initialized = false;

				if (committed) options.onMoveCommit?.(id, targetIdx);
				options.onDragRelease?.(id, committed);

				const finalPlaced = placeGridItems(options.getItems(), cols);
				applyPlacedSlots(finalPlaced);
				const landedSlot = finalPlaced.find((p) => p.id === id);
				const landedRect = landedSlot ? slotToRect(landedSlot) : null;
				if (landedRect && floatingState.active) {
					floatingState.settling = true;
					floatingState.targetX = landedRect.x;
					floatingState.targetY = landedRect.y;
					floatingState.targetW = landedRect.w;
					floatingState.targetH = landedRect.h;
					floatingState.targetScale = 1.0;
					floatingState.targetTilt = 0;
					floatingState.onSettled = () => {
						options.onDragEnd?.(id, committed);
						if (committed) pulseItem(id, 0.34);
					};
					scheduleSettleSafety();
					wakeTick();
				} else {
					floatingState.active = false;
					floatingState.settling = false;
					options.onDragEnd?.(id, committed);
				}
				return false;
			}
			return true;
		});
	}

	function animateResize(
		id: TId,
		targetSpan: number,
		durationMs = 680,
		targetRowSpan?: number
	): boolean {
		clearDemoTimer();
		flushSettling();

		const items = options.getItems();
		const found = items.find((i) => i.id === id);
		if (!found) return false;
		const allowed = getAllowedColSpans(id);
		const clampedSpan = allowed.reduce(
			(best, cand) => (Math.abs(cand - targetSpan) < Math.abs(best - targetSpan) ? cand : best),
			allowed[0]
		);
		const startSpan = found.span;
		const startRowSpan = Math.max(1, Math.round(found.rowSpan ?? 1));
		const allowedRows = getAllowedRowSpansFor(id, startRowSpan);
		const clampedRowSpan =
			targetRowSpan !== undefined && resizeAxes === 'xy'
				? allowedRows.reduce(
						(best, cand) =>
							Math.abs(cand - targetRowSpan) < Math.abs(best - targetRowSpan) ? cand : best,
						allowedRows[0]
					)
				: startRowSpan;

		const spanDiff = startSpan !== clampedSpan;
		const rowDiff = startRowSpan !== clampedRowSpan;
		if (!spanDiff && !rowDiff) return false;

		const axis: ResizeAxis = spanDiff && rowDiff ? 'xy' : rowDiff ? 'y' : 'x';

		if (isReducedMotion()) {
			options.onSelect?.(id);
			options.onResizeStart?.(id, startSpan);
			options.onResizeStart2D?.(id, startSpan, startRowSpan, axis);
			if (spanDiff) options.onResizeCommit?.(id, clampedSpan);
			options.onResizeCommit2D?.(id, clampedSpan, clampedRowSpan);
			options.onResizeRelease?.(id, true);
			applyPlacedSlots(placeGridItems(options.getItems(), cols));
			options.onResizeEnd?.(id, true);
			return true;
		}

		const placed = placeGridItems(items, cols);
		const startSlot = placed.find((p) => p.id === id);
		if (!startSlot) return false;
		const startRect = slotToRect(startSlot);
		const targetW = spanToWidth(clampedSpan);
		const targetH = rowSpanToHeight(clampedRowSpan);
		const minRowH = rowSpanToHeight(allowedRows[0]);
		const maxRowH = rowSpanToHeight(allowedRows[allowedRows.length - 1]);

		gestureFloorHeight = Math.max(heightSpring.value, targetHeight);
		resizingId = id;
		activeResizeAxis = axis;
		resizeStartWidth = startRect.w;
		resizeStartHeight = startRect.h;
		resizeInitialSpan = startSpan;
		resizeInitialRowSpan = startRowSpan;
		previewResizeSpan = startSpan;
		previewResizeRowSpan = startRowSpan;
		resizeCancelledOutOfBounds = false;

		shadowState.initialized = false;
		setOverlayTarget(shadowState, startRect, true);

		resizeGhostState.initialized = false;
		resizeGhostState.settling = false;
		resizeGhostState.onSettled = null;
		resizeGhostState.scale.value = 1.0;
		resizeGhostState.scale.velocity = 0.5;
		resizeGhostState.targetScale = 1.018;
		setOverlayTarget(resizeGhostState, startRect, true);

		options.onSelect?.(id);
		options.onResizeStart?.(id, startSpan);
		options.onResizeStart2D?.(id, startSpan, startRowSpan, axis);
		wakeTick();

		let startUs = 0;
		const totalMs = Math.max(240, durationMs);

		return startDemoDriver((nowUs) => {
			if (resizingId !== id) {
				return false;
			}
			if (startUs === 0) startUs = nowUs;
			const rawT = Math.min(1, Math.max(0, (nowUs - startUs) / 1000 / totalMs));
			const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
			const rawW = startRect.w + (targetW - startRect.w) * t;
			const rawH = startRect.h + (targetH - startRect.h) * t;

			let nextSpan = previewResizeSpan;
			let nextRowSpan = previewResizeRowSpan;
			let displayW = startRect.w;
			let displayH = startRect.h;

			if (axis === 'xy') {
				const res2d = computeMagneticResize2D({
					rawWidthPx: rawW,
					rawHeightPx: rawH,
					allowedSpans: allowed,
					allowedRowSpans: allowedRows,
					spanToWidth,
					rowSpanToHeight,
					maxWidthPx: fixedWidth,
					maxHeightPx: maxRowH + 8,
					currentSpan: previewResizeSpan,
					currentRowSpan: previewResizeRowSpan
				});
				nextSpan = res2d.snappedSpan;
				nextRowSpan = res2d.snappedRowSpan;
				displayW = res2d.displayWidthPx;
				displayH = res2d.displayHeightPx;
			} else if (axis === 'y') {
				const resY = computeMagneticResize(
					rawH,
					allowedRows,
					rowSpanToHeight,
					maxRowH + 8,
					previewResizeRowSpan
				);
				nextRowSpan = resY.snappedSpan;
				displayH = resY.displayWidthPx;
			} else {
				const resX = computeMagneticResize(
					rawW,
					allowed,
					spanToWidth,
					fixedWidth,
					previewResizeSpan
				);
				nextSpan = resX.snappedSpan;
				displayW = resX.displayWidthPx;
			}

			const spanChanged = nextSpan !== previewResizeSpan;
			const rowSpanChanged = nextRowSpan !== previewResizeRowSpan;
			if (spanChanged || rowSpanChanged) {
				previewResizeSpan = nextSpan;
				previewResizeRowSpan = nextRowSpan;
				const previewPlaced = buildPreviewPlacedForResize(
					id,
					nextSpan,
					resizeAxes === 'xy' ? nextRowSpan : undefined
				);
				applyPlacedSlots(previewPlaced, null);
				const selfSlot = previewPlaced.find((p) => p.id === id);
				if (selfSlot) {
					const snapRect = slotToRect(selfSlot);
					setOverlayTarget(shadowState, snapRect, false);
					resizeGhostState.targetX = snapRect.x;
					resizeGhostState.targetY = snapRect.y;
					resizeGhostState.scale.velocity += 0.65;
				}
				if (spanChanged) options.onResizePreview?.(id, nextSpan);
				options.onResizePreview2D?.(id, nextSpan, nextRowSpan);
			}

			const previewPlacedNow = buildPreviewPlacedForResize(
				id,
				previewResizeSpan,
				resizeAxes === 'xy' ? previewResizeRowSpan : undefined
			);
			const selfSlot = previewPlacedNow.find((p) => p.id === id);
			const selfRect = selfSlot
				? slotToRect(selfSlot)
				: { x: 0, y: 0, w: displayW, h: displayH };
			resizeGhostState.targetX = selfRect.x;
			resizeGhostState.targetY = selfRect.y;
			resizeGhostState.targetW =
				axis === 'y'
					? selfRect.w
					: Math.max(spanToWidth(allowed[0]) - 6, Math.min(fixedWidth - selfRect.x, displayW));
			resizeGhostState.targetH =
				axis === 'x' ? selfRect.h : Math.max(minRowH - 6, Math.min(maxRowH + 8, displayH));
			wakeTick();

			if (rawT >= 1) {
				const finalSpan = clampedSpan;
				const finalRowSpan = clampedRowSpan;
				const finalSpanChanged = finalSpan !== resizeInitialSpan;
				const finalRowChanged = finalRowSpan !== resizeInitialRowSpan;
				const committed = finalSpanChanged || finalRowChanged;
				resizingId = null;
				activeResizeAxis = null;
				gestureFloorHeight = 0;

				shadowState.active = false;
				shadowState.initialized = false;

				if (committed) {
					if (finalSpanChanged) options.onResizeCommit?.(id, finalSpan);
					options.onResizeCommit2D?.(id, finalSpan, finalRowSpan);
				}
				options.onResizeRelease?.(id, committed);

				const finalPlaced = placeGridItems(options.getItems(), cols);
				applyPlacedSlots(finalPlaced);
				const landedSlot = finalPlaced.find((p) => p.id === id);
				const landedRect = landedSlot ? slotToRect(landedSlot) : null;
				if (landedRect && resizeGhostState.active) {
					resizeGhostState.settling = true;
					resizeGhostState.targetX = landedRect.x;
					resizeGhostState.targetY = landedRect.y;
					resizeGhostState.targetW = landedRect.w;
					resizeGhostState.targetH = landedRect.h;
					resizeGhostState.targetScale = 1.0;
					resizeGhostState.onSettled = () => {
						options.onResizeEnd?.(id, committed);
						if (committed) pulseItem(id, 0.32);
					};
					scheduleSettleSafety();
					wakeTick();
				} else {
					resizeGhostState.active = false;
					resizeGhostState.settling = false;
					options.onResizeEnd?.(id, committed);
				}
				return false;
			}
			return true;
		});
	}

	return {
		grid: gridAttachment,
		overlay: overlayAttachment,
		dropShadow: dropShadowAttachment,
		floatingCard: floatingCardAttachment,
		resizeGhost: resizeGhostAttachment,
		trashZone: trashZoneAttachment,
		keyboard: keyboardAttachment,
		item,
		sync,
		pulseItem,
		cancel,
		animateDrag,
		animateResize,
		spanToWidth,
		rowSpanToHeight,
		slotToRect,
		getItemRect,
		getState: () => ({
			activeDragId: draggingId,
			activeResizeId: resizingId,
			previewMoveIndex: previewMoveIdx,
			previewResizeSpan: previewResizeSpan,
			previewResizeRowSpan: previewResizeRowSpan,
			activeResizeAxis: activeResizeAxis,
			overTrash,
			isSettling: floatingState.settling || resizeGhostState.settling
		}),
		computeMagneticResize: (
			rawWidthPx: number,
			allowedSpans: readonly number[],
			maxWidthPx = fixedWidth,
			currentSpan?: number
		) => computeMagneticResize(rawWidthPx, allowedSpans, spanToWidth, maxWidthPx, currentSpan),
		computeMagneticResize2D: (
			rawWidthPx: number,
			rawHeightPx: number,
			allowedSpans: readonly number[],
			allowedRowSpans: readonly number[],
			maxWidthPx = fixedWidth,
			maxHeightPx?: number,
			currentSpan?: number,
			currentRowSpan?: number
		) =>
			computeMagneticResize2D({
				rawWidthPx,
				rawHeightPx,
				allowedSpans,
				allowedRowSpans,
				spanToWidth,
				rowSpanToHeight,
				maxWidthPx,
				maxHeightPx,
				currentSpan,
				currentRowSpan
			})
	};
}
