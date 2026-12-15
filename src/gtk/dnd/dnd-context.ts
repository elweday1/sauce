/**
 * General Multi-Container Draggable / Droppable Provider (`createDndContext`) for `svelte-gjs/dnd`.
 *
 * Directly inspired by `@dnd-kit/core` / `dnd-kit-svelte`:
 * - Supports arbitrary cross-container dragging (Kanban boards, widget palettes → dashboards,
 *   playlist → folder drops, dual-pane file managers).
 * - Pluggable collision detection (`pointerWithin`, `closestCenter`, `closestCorners`, `rectIntersection`).
 * - Type/payload filtering via `droppable(id, { accepts })`.
 * - GPU-transformed `DragOverlay` with velocity micro-tilt and smooth spring drop-settle (`stepSpring`).
 */

import { getGI } from '../runtime/gi.js';
import { safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import { setup, type GtkAttachment } from '../attachments/index.js';
import {
	getRefreshRateDt,
	isReducedMotion,
	springPresets,
	stepSpring,
	type SpringState
} from '../motion/index.js';
import {
	pointerWithin,
	type CollisionCandidate,
	type CollisionDetector
} from './collision.js';
import type { GridBox } from './layout-math.js';
import { composeModifiers, type DragModifier } from './modifiers.js';

export interface DraggableMeta<TData = unknown> {
	data?: TData;
	disabled?: boolean;
}

export interface DroppableMeta<TData = unknown> {
	data?: TData;
	disabled?: boolean;
	/** Optional filter returning whether this drop zone accepts the dragged payload. */
	accepts?: (dragId: string, dragData: unknown) => boolean;
}

export interface DndEvent<TData = unknown, TDropData = unknown> {
	activeId: string;
	activeData: TData | undefined;
	overId: string | null;
	overData: TDropData | undefined;
}

export interface DndContextOptions<TData = unknown, TDropData = unknown> {
	/** Collision detector (defaults to `pointerWithin`). */
	collisionDetection?: CollisionDetector;
	/** Movement threshold in px before lifting (default `4`). */
	dragThreshold?: number;
	/** Scale of the lifted DragOverlay card (default `1.04`). */
	liftScale?: number;
	/** Optional transform modifiers (e.g. `restrictToContainerBounds`). */
	modifiers?: readonly DragModifier[];
	/** Whether dragging is currently enabled (default `true`). */
	enabled?: () => boolean;
	onDragStart?: (event: { activeId: string; activeData: TData | undefined }) => void;
	onDragOver?: (event: DndEvent<TData, TDropData>) => void;
	onDragEnd?: (event: DndEvent<TData, TDropData> & { cancelled: boolean }) => void;
}

export interface DndContextState {
	readonly activeId: string | null;
	readonly overId: string | null;
	readonly isSettling: boolean;
}

export interface DndContextController<TData = unknown, TDropData = unknown> {
	/** `{@attach ctx.root}` on the common ancestor `<box>` (or `<overlay>` child) containing draggables & droppables. */
	readonly root: GtkAttachment;
	/** `{@attach ctx.overlay}` on the sibling `<box type="overlay" can-target={false}>`. */
	readonly overlay: GtkAttachment;
	/** `{@attach ctx.floatingCard}` on the lifted DragOverlay `<box>` inside `overlay`. */
	readonly floatingCard: GtkAttachment;
	/** Memoized `{@attach ctx.draggable(id, meta)}` attachment. */
	draggable(id: string, meta?: DraggableMeta<TData>): GtkAttachment;
	/** Memoized `{@attach ctx.droppable(id, meta)}` attachment. */
	droppable(id: string, meta?: DroppableMeta<TDropData>): GtkAttachment;
	/** Cancels any active drag cleanly without committing a drop. */
	cancel(): void;
	/** Read-only snapshot of active drag & hovered drop zone. */
	getState(): DndContextState;
	/** Pure hit-test helper exposed for testing and custom sensors. */
	resolveOverTarget(
		activeRect: GridBox,
		pointer: { x: number; y: number },
		activeId: string,
		activeData: unknown
	): { id: string; data: TDropData | undefined } | null;
}

interface DraggableEntry<TData> {
	id: string;
	widget: any;
	meta: DraggableMeta<TData>;
}

interface DroppableEntry<TDropData> {
	id: string;
	widget: any;
	meta: DroppableMeta<TDropData>;
}

let cachedCtxOverlayClass: any = null;

function getCtxOverlayClass(): any {
	if (cachedCtxOverlayClass) return cachedCtxOverlayClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk || !GObject || !Gsk || !Graphene) return null;

	cachedCtxOverlayClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsDndContextOverlayLayout' },
		class SvelteGjsDndContextOverlayLayout extends Gtk.LayoutManager {
			_delegate: {
				getBox: (child: any) => {
					x: number;
					y: number;
					w: number;
					h: number;
					scale: number;
					tilt: number;
				} | null;
			} | null = null;

			vfunc_measure() {
				return [0, 0, -1, -1];
			}

			vfunc_allocate(widget: any, _w: number, _h: number, _b: number) {
				const d = this._delegate;
				if (!d) return;
				let child = widget.get_first_child();
				while (child) {
					if (child.should_layout?.()) {
						const box = d.getBox(child);
						if (box) {
							const targetW = Math.max(1, Math.round(box.w));
							const targetH = Math.max(1, Math.round(box.h));
							const [minW] = child.measure(Gtk.Orientation.HORIZONTAL, -1);
							const allocW = Math.max(minW, targetW);
							const [minH] = child.measure(Gtk.Orientation.VERTICAL, allocW);
							const allocH = Math.max(minH, targetH);
							let tr = new Gsk.Transform().translate(
								new Graphene.Point({ x: box.x, y: box.y })
							);
							if (Math.abs(box.scale - 1) > 0.0008 || Math.abs(box.tilt) > 0.01) {
								const cx = allocW * 0.5;
								const cy = allocH * 0.5;
								tr = tr.translate(new Graphene.Point({ x: cx, y: cy }));
								if (Math.abs(box.tilt) > 0.01) tr = tr.rotate(box.tilt);
								if (Math.abs(box.scale - 1) > 0.0008) tr = tr.scale(box.scale, box.scale);
								tr = tr.translate(new Graphene.Point({ x: -cx, y: -cy }));
							}
							child.allocate(allocW, allocH, -1, tr);
						}
					}
					child = child.get_next_sibling();
				}
			}
		}
	);
	return cachedCtxOverlayClass;
}

function measureBoundsRelativeTo(widget: any, relativeTo: any): GridBox | null {
	if (!widget || !relativeTo) return null;
	if (typeof widget.compute_bounds === 'function') {
		try {
			const [ok, rect] = widget.compute_bounds(relativeTo);
			if (ok && rect) {
				return {
					x: rect.origin?.x ?? 0,
					y: rect.origin?.y ?? 0,
					w: Math.max(1, rect.size?.width ?? 1),
					h: Math.max(1, rect.size?.height ?? 1)
				};
			}
		} catch {
			// fall through
		}
	}
	if (widget._mockBounds) return { ...widget._mockBounds };
	return null;
}

export function createDndContext<TData = unknown, TDropData = unknown>(
	options: DndContextOptions<TData, TDropData> = {}
): DndContextController<TData, TDropData> {
	const detect = options.collisionDetection ?? pointerWithin;
	const dragThreshold = options.dragThreshold ?? 4;
	const liftScale = options.liftScale ?? 1.04;
	const combinedModifier = options.modifiers?.length ? composeModifiers(...options.modifiers) : null;

	const draggables = new Map<string, DraggableEntry<TData>>();
	const droppables = new Map<string, DroppableEntry<TDropData>>();
	const dragMetaStore = new Map<string, DraggableMeta<TData>>();
	const dropMetaStore = new Map<string, DroppableMeta<TDropData>>();
	const memoDragAttachments = new Map<string, GtkAttachment>();
	const memoDropAttachments = new Map<string, GtkAttachment>();

	let rootWidget: any = null;
	let overlayManager: any = null;
	let floatingWidget: any = null;
	let tickId: number | null = null;
	let lastUs = 0;

	let pendingId: string | null = null;
	let activeId: string | null = null;
	let overId: string | null = null;
	let dragOriginX = 0;
	let dragOriginY = 0;
	let grabOffsetX = 0;
	let grabOffsetY = 0;
	let originRect: GridBox = { x: 0, y: 0, w: 100, h: 48 };

	const fl = {
		active: false,
		settling: false,
		x: { value: 0, velocity: 0 } as SpringState,
		targetX: 0,
		y: { value: 0, velocity: 0 } as SpringState,
		targetY: 0,
		w: 100,
		h: 48,
		scale: { value: 1, velocity: 0 } as SpringState,
		targetScale: 1,
		tilt: { value: 0, velocity: 0 } as SpringState,
		onSettled: null as (() => void) | null
	};

	function isEnabled(): boolean {
		return options.enabled ? Boolean(options.enabled()) : true;
	}

	function wakeTick() {
		if (
			isReducedMotion() ||
			!rootWidget?.get_mapped?.() ||
			typeof rootWidget.add_tick_callback !== 'function'
		) {
			fl.x.value = fl.targetX;
			fl.y.value = fl.targetY;
			fl.x.velocity = 0;
			fl.y.velocity = 0;
			fl.scale.value = fl.targetScale;
			fl.scale.velocity = 0;
			fl.tilt.value = 0;
			fl.tilt.velocity = 0;
			if (fl.settling) {
				const cb = fl.onSettled;
				fl.active = false;
				fl.settling = false;
				fl.onSettled = null;
				cb?.();
			}
			overlayManager?.layout_changed?.();
			return;
		}
		if (tickId !== null) return;
		const GLib = getGI('GLib', '2.0');
		lastUs = 0;

		tickId = rootWidget.add_tick_callback((_w: any, clock: any) => {
			const nowUs =
				clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
			const dt =
				lastUs === 0
					? getRefreshRateDt(clock, nowUs, 0)
					: Math.min(0.032, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;

			let moving = false;
			let landedCb: (() => void) | null = null;

			if (fl.active) {
				const phys = fl.settling ? springPresets.settle : springPresets.direct;
				if (stepSpring(fl.x, fl.targetX, dt, phys)) moving = true;
				if (stepSpring(fl.y, fl.targetY, dt, phys)) moving = true;
				if (stepSpring(fl.scale, fl.targetScale, dt, springPresets.scale)) moving = true;
				const desiredTilt = fl.settling ? 0 : Math.max(-2.2, Math.min(2.2, fl.x.velocity * 0.002));
				if (stepSpring(fl.tilt, desiredTilt, dt, springPresets.tilt)) moving = true;

				if (!moving && fl.settling) {
					fl.active = false;
					fl.settling = false;
					landedCb = fl.onSettled;
					fl.onSettled = null;
				}
			}

			overlayManager?.layout_changed?.();
			landedCb?.();

			if (!moving) {
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	function resolveOverTarget(
		activeRect: GridBox,
		pointer: { x: number; y: number },
		dragId: string,
		dragData: unknown
	): { id: string; data: TDropData | undefined } | null {
		const candidates: CollisionCandidate[] = [];
		for (const entry of droppables.values()) {
			if (entry.meta.disabled) continue;
			if (entry.meta.accepts && !entry.meta.accepts(dragId, dragData)) continue;
			const rect = measureBoundsRelativeTo(entry.widget, rootWidget ?? entry.widget);
			if (!rect) continue;
			candidates.push({ id: entry.id, rect, data: entry.meta.data });
		}
		if (candidates.length === 0) return null;
		const hits = detect({ activeRect, pointer, candidates });
		if (hits.length === 0) return null;
		return { id: hits[0].id, data: hits[0].data as TDropData | undefined };
	}

	function hitTestDraggable(sx: number, sy: number): { id: string; rect: GridBox } | null {
		for (const entry of draggables.values()) {
			if (entry.meta.disabled) continue;
			const rect = measureBoundsRelativeTo(entry.widget, rootWidget);
			if (!rect) continue;
			if (sx >= rect.x && sx <= rect.x + rect.w && sy >= rect.y && sy <= rect.y + rect.h) {
				return { id: entry.id, rect };
			}
		}
		return null;
	}

	function setDropHoverClass(id: string | null, on: boolean) {
		if (!id) return;
		const w = droppables.get(id)?.widget;
		if (!w) return;
		if (on) w.add_css_class?.('dnd-over');
		else w.remove_css_class?.('dnd-over');
	}

	function cancel() {
		pendingId = null;
		if (activeId) {
			const aid = activeId;
			const aData = draggables.get(aid)?.meta.data;
			setDropHoverClass(overId, false);
			activeId = null;
			overId = null;
			fl.active = false;
			fl.settling = false;
			fl.onSettled = null;
			overlayManager?.layout_changed?.();
			options.onDragEnd?.({
				activeId: aid,
				activeData: aData,
				overId: null,
				overData: undefined,
				cancelled: true
			});
		}
	}

	const rootAttachment: GtkAttachment = setup((widget: any) => {
		rootWidget = widget;
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk) {
			return () => {
				rootWidget = null;
			};
		}

		const scope = new SignalScope();
		const drag = new Gtk.GestureDrag();
		drag.set_button(1);
		drag.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);

		scope.connect(drag, 'drag-begin', (_g: any, sx: number, sy: number) => {
			if (!isEnabled()) return;
			const hit = hitTestDraggable(sx, sy);
			if (!hit) return;
			pendingId = hit.id;
			originRect = hit.rect;
			dragOriginX = sx;
			dragOriginY = sy;
			grabOffsetX = sx - hit.rect.x;
			grabOffsetY = sy - hit.rect.y;
		});

		scope.connect(drag, 'drag-update', (g: any, dx: number, dy: number) => {
			if (!isEnabled() || !pendingId) return;
			if (!activeId) {
				if (Math.hypot(dx, dy) < dragThreshold) return;
				g.set_state(Gtk.EventSequenceState.CLAIMED);
				activeId = pendingId;
				overId = null;
				fl.active = true;
				fl.settling = false;
				fl.x.value = fl.targetX = originRect.x;
				fl.y.value = fl.targetY = originRect.y;
				fl.x.velocity = fl.y.velocity = 0;
				fl.w = originRect.w;
				fl.h = originRect.h;
				fl.scale.value = 1;
				fl.scale.velocity = 0.6;
				fl.targetScale = liftScale;
				fl.tilt.value = fl.tilt.velocity = 0;
				options.onDragStart?.({
					activeId,
					activeData: draggables.get(activeId)?.meta.data
				});
			}

			const px = dragOriginX + dx;
			const py = dragOriginY + dy;
			let fx = px - grabOffsetX;
			let fy = py - grabOffsetY;
			if (combinedModifier) {
				const rootW = rootWidget?.get_width?.() || 0;
				const rootH = rootWidget?.get_height?.() || 0;
				const modded = combinedModifier({
					transform: { x: fx, y: fy },
					originRect,
					containerRect: rootW > 0 && rootH > 0 ? { x: 0, y: 0, w: rootW, h: rootH } : null
				});
				fx = modded.x;
				fy = modded.y;
			}

			fl.targetX = fx;
			fl.targetY = fy;

			const activeData = draggables.get(activeId)?.meta.data;
			const hit = resolveOverTarget(
				{ x: fx, y: fy, w: fl.w, h: fl.h },
				{ x: px, y: py },
				activeId,
				activeData
			);
			const nextOver = hit?.id ?? null;
			if (nextOver !== overId) {
				setDropHoverClass(overId, false);
				overId = nextOver;
				setDropHoverClass(overId, true);
				options.onDragOver?.({
					activeId,
					activeData,
					overId,
					overData: hit?.data
				});
			}
			wakeTick();
		});

		scope.connect(drag, 'drag-end', () => {
			if (!activeId) {
				pendingId = null;
				return;
			}
			const aid = activeId;
			const oid = overId;
			const activeData = draggables.get(aid)?.meta.data;
			const overData = oid ? droppables.get(oid)?.meta.data : undefined;
			setDropHoverClass(oid, false);
			activeId = null;
			pendingId = null;
			overId = null;

			const dropTargetRect = oid
				? measureBoundsRelativeTo(droppables.get(oid)?.widget, rootWidget)
				: null;
			const settleRect = dropTargetRect ?? originRect;

			fl.settling = true;
			fl.targetX = settleRect.x + (settleRect.w - fl.w) * 0.5;
			fl.targetY = settleRect.y + (settleRect.h - fl.h) * 0.5;
			fl.targetScale = 1.0;
			fl.onSettled = () => {
				options.onDragEnd?.({
					activeId: aid,
					activeData,
					overId: oid,
					overData,
					cancelled: false
				});
			};
			wakeTick();
		});

		scope.connect(drag, 'cancel', () => cancel());
		scope.connect(widget, 'unmap', () => cancel());
		scope.connect(widget, 'hide', () => cancel());
		widget.add_controller(drag);
		scope.add(() => safeRemoveController(widget, drag));

		return () => {
			cancel();
			if (tickId !== null) {
				try {
					widget.remove_tick_callback?.(tickId);
				} catch {
					// ignore
				}
				tickId = null;
			}
			scope.dispose();
			rootWidget = null;
		};
	});

	const overlayAttachment: GtkAttachment = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Ov = getCtxOverlayClass();
		if (Ov) {
			overlayManager = new Ov();
			overlayManager._delegate = {
				getBox: (child: any) => {
					if (child === floatingWidget && fl.active) {
						return {
							x: fl.x.value,
							y: fl.y.value,
							w: fl.w,
							h: fl.h,
							scale: fl.scale.value,
							tilt: fl.tilt.value
						};
					}
					return null;
				}
			};
			widget.set_layout_manager?.(overlayManager);
			if (Gtk?.Overflow) widget.set_overflow?.(Gtk.Overflow.VISIBLE);
		}
		return () => {
			if (overlayManager) overlayManager._delegate = null;
			overlayManager = null;
		};
	});

	const floatingCardAttachment: GtkAttachment = setup((widget: any) => {
		floatingWidget = widget;
		overlayManager?.layout_changed?.();
		return () => {
			if (floatingWidget === widget) floatingWidget = null;
		};
	});

	function draggable(id: string, meta: DraggableMeta<TData> = {}): GtkAttachment {
		dragMetaStore.set(id, meta);
		const existing = draggables.get(id);
		if (existing) existing.meta = meta;

		let cached = memoDragAttachments.get(id);
		if (!cached) {
			cached = setup((widget: any) => {
				draggables.set(id, { id, widget, meta: dragMetaStore.get(id) ?? {} });
				return () => {
					if (draggables.get(id)?.widget === widget) {
						draggables.delete(id);
						dragMetaStore.delete(id);
						memoDragAttachments.delete(id);
					}
				};
			});
			memoDragAttachments.set(id, cached);
		}
		return cached;
	}

	function droppable(id: string, meta: DroppableMeta<TDropData> = {}): GtkAttachment {
		dropMetaStore.set(id, meta);
		const existing = droppables.get(id);
		if (existing) existing.meta = meta;

		let cached = memoDropAttachments.get(id);
		if (!cached) {
			cached = setup((widget: any) => {
				droppables.set(id, { id, widget, meta: dropMetaStore.get(id) ?? {} });
				return () => {
					if (droppables.get(id)?.widget === widget) {
						droppables.delete(id);
						dropMetaStore.delete(id);
						memoDropAttachments.delete(id);
					}
				};
			});
			memoDropAttachments.set(id, cached);
		}
		return cached;
	}

	return {
		root: rootAttachment,
		overlay: overlayAttachment,
		floatingCard: floatingCardAttachment,
		draggable,
		droppable,
		cancel,
		resolveOverTarget,
		getState: () => ({
			activeId,
			overId,
			isSettling: fl.settling
		})
	};
}
