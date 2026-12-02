/**
 * Built-in GTK4 + Svelte 5 Drag-and-Drop & Fluid Resize Toolkit (`svelte-gjs/dnd`).
 *
 * Pairs directly with `svelte-gjs/motion` (`stepSpring`, `springPresets`) and combines
 * `dnd-kit-svelte`'s Svelte 5 `{@attach}` ergonomics with native GTK4/Wayland DnD:
 *
 * - `createSortableGrid`: 2D multi-column spring grid with confirmation shadow, DragOverlay,
 *   multi-step fluid resize, trash drop zone, long-press activation, and keyboard sensor.
 * - `createSortableList`: 1D vertical/horizontal spring list or bar with variable item sizes,
 *   drag handles, edge auto-scroll, and keyboard sensor.
 * - `createDndContext`: Multi-container Draggable / Droppable provider (Kanban, palette → canvas,
 *   folders) with pluggable collision detection and payload filtering.
 * - `nativeDragSource` / `nativeDropTarget`: Native Wayland/GTK4 cross-app file & text DnD.
 * - Collision detectors (`closestCenter`, `closestCorners`, `rectIntersection`, `pointerWithin`),
 *   modifiers (`restrictToVerticalAxis`, `restrictToHorizontalAxis`, `restrictToBounds`,
 *   `restrictToContainerBounds`, `snapToGrid`, `composeModifiers`), and array helpers
 *   (`arrayMove`, `arrayTransfer`).
 */

export {
	arrayMove,
	arrayTransfer,
	placeGridItems,
	computeGridDropIndex,
	computeListDropIndex,
	computeMagneticResize,
	computeMagneticResize2D,
	type SortableGridItem,
	type GridSlot,
	type PlacedGridItem,
	type GridBox,
	type MagneticResizeResult,
	type MagneticResize2DOptions,
	type MagneticResize2DResult
} from './layout-math.js';

export {
	closestCenter,
	closestCorners,
	rectIntersection,
	pointerWithin,
	type CollisionCandidate,
	type CollisionArgs,
	type CollisionResult,
	type CollisionDetector
} from './collision.js';

export {
	restrictToVerticalAxis,
	restrictToHorizontalAxis,
	restrictToBounds,
	restrictToContainerBounds,
	snapToGrid,
	composeModifiers,
	type DragTransform,
	type DragModifierArgs,
	type DragModifier
} from './modifiers.js';

export {
	createSortableGrid,
	type ResizeAxis,
	type ResizeAxesMode,
	type SortableGridOptions,
	type SortableGridState,
	type SortableGridController
} from './sortable-grid.js';

export {
	createSortableList,
	type SortableOrientation,
	type SortableListOptions,
	type SortableListState,
	type SortableListController
} from './sortable-list.js';

export {
	createDndContext,
	type DraggableMeta,
	type DroppableMeta,
	type DndEvent,
	type DndContextOptions,
	type DndContextState,
	type DndContextController
} from './dnd-context.js';

export {
	nativeDragSource,
	nativeDropTarget,
	type NativeDragAction,
	type NativeDropPayload,
	type NativeDropTargetOptions,
	type NativeDragSourceOptions
} from './native-gtk.js';
