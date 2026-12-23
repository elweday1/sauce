import {
	arrayMove,
	arrayTransfer,
	classifySwipe,
	closestCenter,
	composeModifiers,
	computeMagneticResize,
	createDndContext,
	createSortableGrid,
	createSortableList,
	getGI,
	longPress,
	nativeDragHover,
	nativeDragSource,
	nativeDropTarget,
	pan,
	placeGridItems,
	pointerWithin,
	safeRemoveController,
	setup,
	SignalScope,
	stylus,
	swipe,
	swipeToDismiss,
	swipeTracker,
	type CollisionArgs,
	type CollisionCandidate,
	type CollisionDetector,
	type CollisionResult,
	type DndContextController,
	type DndContextOptions,
	type DndContextState,
	type DndEvent,
	type DragModifier,
	type DragModifierArgs,
	type DragTransform,
	type GridBox,
	type GridSlot,
	type GtkAttachment,
	type LongPressOptions,
	type NativeDragAction,
	type NativeDragHoverOptions,
	type NativeDragSourceOptions,
	type NativeDropPayload,
	type NativeDropTargetOptions,
	type PanMoveEvent,
	type PanOptions,
	type PlacedGridItem,
	type SortableGridController,
	type SortableGridItem,
	type SortableGridOptions,
	type SortableGridState,
	type SortableListController,
	type SortableListOptions,
	type SortableListState,
	type StylusEvent,
	type StylusHandlers,
	type StylusToolType,
	type SwipeDirection,
	type SwipeEvent,
	type SwipeOptions,
	type SwipeToDismissOptions,
	type SwipeTrackerEndEvent,
	type SwipeTrackerOptions
} from '#gtk';
import { computeMagneticResize2D, type ResizeAxis } from '#gtk/dnd';
import { unwrapWidgetHandle, type Unsubscribe, type WidgetHandle } from '../../gtk/renderer/w3c-events.js';

export {
	arrayMove,
	arrayTransfer,
	classifySwipe,
	closestCenter,
	composeModifiers,
	computeMagneticResize,
	computeMagneticResize2D,
	createDndContext,
	createSortableGrid,
	createSortableList,
	longPress,
	nativeDragHover,
	nativeDragSource,
	nativeDropTarget,
	pan,
	placeGridItems,
	pointerWithin,
	stylus,
	swipe,
	swipeToDismiss,
	swipeTracker
};

export type {
	CollisionArgs,
	CollisionCandidate,
	CollisionDetector,
	CollisionResult,
	DndContextController,
	DndContextOptions,
	DndContextState,
	DndEvent,
	DragModifier,
	DragModifierArgs,
	DragTransform,
	GridBox,
	GridSlot,
	LongPressOptions,
	NativeDragAction,
	NativeDragHoverOptions,
	NativeDragSourceOptions,
	NativeDropPayload,
	NativeDropTargetOptions,
	PanMoveEvent,
	PanOptions,
	PlacedGridItem,
	ResizeAxis,
	SortableGridController,
	SortableGridItem,
	SortableGridOptions,
	SortableGridState,
	SortableListController,
	SortableListOptions,
	SortableListState,
	StylusEvent,
	StylusHandlers,
	StylusToolType,
	SwipeDirection,
	SwipeEvent,
	SwipeOptions,
	SwipeToDismissOptions,
	SwipeTrackerEndEvent,
	SwipeTrackerOptions
};

export interface DragGestureOptions {
	button?: number;
	onStart?: (x: number, y: number) => void;
	onMove?: (dx: number, dy: number, x: number, y: number) => void;
	onEnd?: (dx: number, dy: number) => void;
}

/**
 * Attaches a pointer/touch drag gesture handler onto any canvas or box widget.
 */
export function dragGesture(options: DragGestureOptions): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureDrag || typeof widget?.add_controller !== 'function') {
			return;
		}
		const scope = new SignalScope();
		const drag = new Gtk.GestureDrag();
		if (options.button !== undefined && typeof drag.set_button === 'function') {
			drag.set_button(options.button);
		}
		let startX = 0;
		let startY = 0;

		scope.connect(drag, 'drag-begin', (_g: any, sx: number, sy: number) => {
			startX = sx;
			startY = sy;
			options.onStart?.(sx, sy);
		});
		scope.connect(drag, 'drag-update', (_g: any, ox: number, oy: number) => {
			options.onMove?.(ox, oy, startX + ox, startY + oy);
		});
		scope.connect(drag, 'drag-end', (_g: any, ox: number, oy: number) => {
			options.onEnd?.(ox, oy);
		});

		widget.add_controller(drag);
		scope.add(() => safeRemoveController(widget, drag));
		return () => scope.dispose();
	});
}

/**
 * Listens for secondary-button (right-click) context menu presses on a target widget.
 */
export function listenContextMenu(
	target: WidgetHandle | any,
	handler: (x: number, y: number) => void
): Unsubscribe {
	const widget = unwrapWidgetHandle(target) ?? target;
	if (!widget || typeof widget.add_controller !== 'function') return () => {};
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk?.GestureClick) return () => {};

	const scope = new SignalScope();
	const click = new Gtk.GestureClick({ button: 3 });
	scope.connect(click, 'pressed', (g: any, _n: number, x: number, y: number) => {
		if (Gtk.EventSequenceState?.CLAIMED !== undefined) {
			g.set_state?.(Gtk.EventSequenceState.CLAIMED);
		}
		handler(x, y);
	});
	widget.add_controller(click);
	scope.add(() => safeRemoveController(widget, click));
	return () => scope.dispose();
}

/**
 * Listens for capture-phase pointer presses on a target widget before child handlers run.
 */
export function listenCapturePress(
	target: WidgetHandle | any,
	handler: () => void,
	opts?: { button?: number }
): Unsubscribe {
	const widget = unwrapWidgetHandle(target) ?? target;
	if (!widget || typeof widget.add_controller !== 'function') return () => {};
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk?.GestureClick) return () => {};

	const scope = new SignalScope();
	const clickCtrl = new Gtk.GestureClick({ button: opts?.button ?? 1 });
	if (Gtk.PropagationPhase?.CAPTURE !== undefined) {
		clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
	}
	scope.connect(clickCtrl, 'pressed', (g: any) => {
		if (Gtk.EventSequenceState?.CLAIMED !== undefined) {
			g.set_state?.(Gtk.EventSequenceState.CLAIMED);
		}
		handler();
	});
	widget.add_controller(clickCtrl);
	scope.add(() => safeRemoveController(widget, clickCtrl));
	return () => scope.dispose();
}

/**
 * Attaches a pointer/touch click gesture (`Gtk.GestureClick`) onto any non-button container.
 */
export function clickGesture(
	onClick: () => void,
	opts?: { button?: number; capture?: boolean }
): GtkAttachment {
	return setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureClick || typeof widget?.add_controller !== 'function') {
			return;
		}
		const scope = new SignalScope();
		const click = new Gtk.GestureClick({ button: opts?.button ?? 1 });
		if (opts?.capture && Gtk.PropagationPhase?.CAPTURE !== undefined) {
			click.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
		}
		scope.connect(click, 'released', (g: any) => {
			if (Gtk.EventSequenceState?.CLAIMED !== undefined) {
				g.set_state?.(Gtk.EventSequenceState.CLAIMED);
			}
			onClick();
		});
		widget.add_controller(click);
		scope.add(() => safeRemoveController(widget, click));
		return () => scope.dispose();
	});
}

/**
 * Listens for pointer/touch press events on `target` with configurable button, phase, and sequence claiming.
 */
export function listenPress(
	target: WidgetHandle | any,
	handler: (x: number, y: number, nPress: number) => void,
	opts?: { button?: number; phase?: 'capture' | 'bubble' | 'target'; claim?: boolean }
): Unsubscribe {
	const widget = unwrapWidgetHandle(target) ?? target;
	if (!widget || typeof widget.add_controller !== 'function') return () => {};
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk?.GestureClick) return () => {};

	const scope = new SignalScope();
	const clickCtrl = new Gtk.GestureClick();
	if (opts?.button !== undefined) {
		clickCtrl.set_button?.(opts.button);
	}
	if (opts?.phase === 'capture' && Gtk.PropagationPhase?.CAPTURE !== undefined) {
		clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
	} else if (opts?.phase === 'bubble' && Gtk.PropagationPhase?.BUBBLE !== undefined) {
		clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.BUBBLE);
	} else if (opts?.phase === 'target' && Gtk.PropagationPhase?.TARGET !== undefined) {
		clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.TARGET);
	}
	scope.connect(clickCtrl, 'pressed', (g: any, nPress: number, x: number, y: number) => {
		if (opts?.claim && Gtk.EventSequenceState?.CLAIMED !== undefined) {
			g.set_state?.(Gtk.EventSequenceState.CLAIMED);
		}
		handler(x, y, nPress);
	});
	widget.add_controller(clickCtrl);
	scope.add(() => safeRemoveController(widget, clickCtrl));
	return () => scope.dispose();
}

/**
 * Attaches a drag gesture controller directly to `target`, passing a `claim()` callback to `onBegin`.
 */
export function listenDrag(
	target: WidgetHandle | any,
	callbacks: {
		onBegin?: (x: number, y: number, claim: () => void) => void;
		onUpdate?: (ox: number, oy: number) => void;
		onEnd?: (ox: number, oy: number) => void;
		onCancel?: () => void;
	},
	opts?: { button?: number; capture?: boolean }
): Unsubscribe {
	const widget = unwrapWidgetHandle(target) ?? target;
	if (!widget || typeof widget.add_controller !== 'function') return () => {};
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk?.GestureDrag) return () => {};

	const scope = new SignalScope();
	const drag = new Gtk.GestureDrag();
	if (opts?.button !== undefined) {
		drag.set_button?.(opts.button);
	}
	if (opts?.capture && Gtk.PropagationPhase?.CAPTURE !== undefined) {
		drag.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
	}
	if (callbacks.onBegin) {
		scope.connect(drag, 'drag-begin', (g: any, sx: number, sy: number) => {
			callbacks.onBegin!(sx, sy, () => {
				if (Gtk.EventSequenceState?.CLAIMED !== undefined) {
					g.set_state?.(Gtk.EventSequenceState.CLAIMED);
				}
			});
		});
	}
	if (callbacks.onUpdate) {
		scope.connect(drag, 'drag-update', (_g: any, ox: number, oy: number) => {
			callbacks.onUpdate!(ox, oy);
		});
	}
	if (callbacks.onEnd) {
		scope.connect(drag, 'drag-end', (_g: any, ox: number, oy: number) => {
			callbacks.onEnd!(ox, oy);
		});
	}
	if (callbacks.onCancel) {
		scope.connect(drag, 'cancel', () => {
			callbacks.onCancel!();
		});
	}
	widget.add_controller(drag);
	scope.add(() => safeRemoveController(widget, drag));
	return () => scope.dispose();
}
