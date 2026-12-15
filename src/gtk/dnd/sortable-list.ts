/**
 * 1D Spring-Animated Sortable List & Bar Engine (`createSortableList`) for `svelte-gjs/dnd`.
 *
 * Works for BOTH vertical lists (playlists, tasks, sidebar items, settings rows) AND
 * horizontal strips (tabs, docks, taskbar icons, bar modules):
 * - 100% DOM-static during drag (zero premature GTK gesture cancellation).
 * - Variable or uniform item sizes along the primary axis.
 * - Confirmation drop shadow (`dropShadow`) + GPU-transformed lifted `floatingCard` with
 *   coordinated spring drop-settle (`stepSpring` from `svelte-gjs/motion`).
 * - Optional drag handle predicate (`isHandle`), modifiers, edge auto-scroll callback,
 *   and built-in keyboard sensor (`dnd.keyboard`).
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
import { computeListDropIndex, type GridBox } from './layout-math.js';
import { composeModifiers, type DragModifier } from './modifiers.js';

export type SortableOrientation = 'vertical' | 'horizontal';

export interface SortableListOptions<TId extends string = string> {
	orientation?: SortableOrientation;
	/** Fixed cross-axis extent in px (width for vertical lists, height for horizontal bars). */
	crossSize: number;
	/** Default primary-axis item size in px (height for vertical, width for horizontal). */
	itemSize: number;
	/** Optional per-item primary-axis size override (supports variable-height rows or variable-width tabs). */
	getItemSize?: (id: TId) => number;
	/** Gap between items in px (default `6`). */
	gap?: number;
	/** Whether to clip overflowing item visuals like magnified icons (default `true`). */
	clipItems?: boolean;
	/** Spring preset for item reflow (default `springPresets.spatial`). */
	spring?: SpringPhysics;
	/** Whether pointer/keyboard dragging is currently enabled (default `true`). */
	enabled?: () => boolean;
	/** Returns the current ordered list of item IDs (never mutated mid-drag!). */
	getItems: () => readonly TId[];
	/** Optional predicate restricting drag initiation to a specific handle widget (e.g. grip icon). */
	isHandle?: (listWidget: any, sx: number, sy: number) => boolean;
	/** Optional predicate ignoring clicks on interactive buttons inside items. */
	isIgnoredTarget?: (listWidget: any, sx: number, sy: number) => boolean;
	/** Movement threshold before lifting (default `4` px). */
	dragThreshold?: number;
	/** Scale of the lifted DragOverlay card (default `1.03`). */
	liftScale?: number;
	/** Optional transform modifiers (e.g. `restrictToVerticalAxis`). */
	modifiers?: readonly DragModifier[];
	/** Auto-scroll callback when dragging within `edgeScrollThreshold` px of list edges. */
	onEdgeScroll?: (velocityPxPerSec: number) => void;
	edgeScrollThreshold?: number;
	/** Keyboard sensor selection getter & callbacks. */
	getSelectedId?: () => TId | null;
	onSelect?: (id: TId | null) => void;
	onDragStart?: (id: TId, initialIndex: number) => void;
	onDragOver?: (id: TId, previewIndex: number) => void;
	/** Called ONLY on release (or keyboard move) to confirm the reorder. */
	onMoveCommit?: (id: TId, targetIndex: number) => void;
	onDragEnd?: (id: TId, committed: boolean) => void;
	onDelete?: (id: TId) => void;
	onUndo?: () => void;
	onEscape?: () => void;
}

export interface SortableListState<TId extends string = string> {
	readonly activeDragId: TId | null;
	readonly previewIndex: number;
	readonly isSettling: boolean;
}

export interface SortableListController<TId extends string = string> {
	readonly list: GtkAttachment;
	readonly overlay: GtkAttachment;
	readonly dropShadow: GtkAttachment;
	readonly floatingCard: GtkAttachment;
	/** Built-in keyboard sensor (`ArrowUp/Down` or `ArrowLeft/Right`, `Delete`, `Ctrl+Z`, `Escape`). */
	readonly keyboard: GtkAttachment;
	/** Memoized per-item `{@attach dnd.item(id)}` attachment. */
	item(id: TId): GtkAttachment;
	sync(): void;
	pulseItem(id: TId, impulseVel?: number): void;
	cancel(): void;
	getItemRect(id: TId): GridBox | null;
	getState(): SortableListState<TId>;
}

interface ListItemSpring {
	pos: SpringState;
	targetPos: number;
	size: SpringState;
	targetSize: number;
	scale: SpringState;
	targetScale: number;
}

interface ListOverlaySpring {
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
	onSettled: (() => void) | null;
}

interface ListTransformBox {
	x: number;
	y: number;
	w: number;
	h: number;
	scale: number;
	snapPixels: boolean;
}

let cachedListMgrClass: any = null;
let cachedListOverlayClass: any = null;

function allocListChild(Gtk: any, Gsk: any, Graphene: any, child: any, box: ListTransformBox) {
	const targetW = Math.max(1, Math.round(box.w));
	const targetH = Math.max(1, Math.round(box.h));
	const [minW] = child.measure(Gtk.Orientation.HORIZONTAL, -1);
	const allocW = Math.max(minW, targetW);
	const [minH] = child.measure(Gtk.Orientation.VERTICAL, allocW);
	const allocH = Math.max(minH, targetH);

	const px = box.snapPixels ? Math.round(box.x) : box.x;
	const py = box.snapPixels ? Math.round(box.y) : box.y;
	let tr = new Gsk.Transform().translate(new Graphene.Point({ x: px, y: py }));
	if (Math.abs(box.scale - 1) > 0.0008) {
		const cx = allocW * 0.5;
		const cy = allocH * 0.5;
		tr = tr.translate(new Graphene.Point({ x: cx, y: cy }));
		tr = tr.scale(box.scale, box.scale);
		tr = tr.translate(new Graphene.Point({ x: -cx, y: -cy }));
	}
	child.allocate(allocW, allocH, -1, tr);
}

function getListLayoutManagerClass(): any {
	if (cachedListMgrClass) return cachedListMgrClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk || !GObject || !Gsk || !Graphene) return null;

	cachedListMgrClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsDndListLayout' },
		class SvelteGjsDndListLayout extends Gtk.LayoutManager {
			_delegate: {
				isVertical: boolean;
				crossSize: number;
				getExtent: () => number;
				getChildBox: (child: any) => ListTransformBox | null;
			} | null = null;

			vfunc_measure(_widget: any, orientation: any, _forSize: number) {
				const d = this._delegate;
				if (!d) return [0, 0, -1, -1];
				const isHoriz = orientation === Gtk.Orientation.HORIZONTAL;
				if (d.isVertical) {
					const v = isHoriz ? d.crossSize : Math.max(1, Math.ceil(d.getExtent()));
					return [v, v, -1, -1];
				}
				const v = isHoriz ? Math.max(1, Math.ceil(d.getExtent())) : d.crossSize;
				return [v, v, -1, -1];
			}

			vfunc_allocate(widget: any, _w: number, _h: number, _b: number) {
				const d = this._delegate;
				if (!d) return;
				let child = widget.get_first_child();
				while (child) {
					if (child.should_layout?.()) {
						const box = d.getChildBox(child);
						if (box) allocListChild(Gtk, Gsk, Graphene, child, box);
					}
					child = child.get_next_sibling();
				}
			}
		}
	);
	return cachedListMgrClass;
}

function getListOverlayManagerClass(): any {
	if (cachedListOverlayClass) return cachedListOverlayClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk || !GObject || !Gsk || !Graphene) return null;

	cachedListOverlayClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsDndListOverlayLayout' },
		class SvelteGjsDndListOverlayLayout extends Gtk.LayoutManager {
			_delegate: {
				getOverlayBox: (child: any) => ListTransformBox | null;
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
						const box = d.getOverlayBox(child);
						if (box) allocListChild(Gtk, Gsk, Graphene, child, box);
					}
					child = child.get_next_sibling();
				}
			}
		}
	);
	return cachedListOverlayClass;
}

function makeListOverlay(): ListOverlaySpring {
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
		h: { value: 40, velocity: 0 },
		targetH: 40,
		scale: { value: 1, velocity: 0 },
		targetScale: 1,
		onSettled: null
	};
}

export function createSortableList<TId extends string = string>(
	options: SortableListOptions<TId>
): SortableListController<TId> {
	const isVertical = (options.orientation ?? 'vertical') === 'vertical';
	const crossSize = options.crossSize;
	const defaultSize = options.itemSize;
	const gap = options.gap ?? 6;
	const spatialSpring = options.spring ?? springPresets.spatial;
	const dragThreshold = options.dragThreshold ?? 4;
	const liftScale = options.liftScale ?? 1.03;
	const edgeThreshold = options.edgeScrollThreshold ?? 36;
	const combinedModifier = options.modifiers?.length ? composeModifiers(...options.modifiers) : null;

	const itemWidgets = new Map<TId, any>();
	const itemSprings = new Map<any, ListItemSpring>();
	const memoizedItems = new Map<TId, GtkAttachment>();

	let listWidget: any = null;
	let listManager: any = null;
	let listDrag: any = null;
	let overlayManager: any = null;

	let shadowWidget: any = null;
	let floatingWidget: any = null;
	let tickId: number | null = null;
	let lastUs = 0;

	const extentSpring: SpringState = { value: defaultSize, velocity: 0 };
	let targetExtent = defaultSize;
	let extentInit = false;

	const shadow = makeListOverlay();
	const floating = makeListOverlay();

	let pendingId: TId | null = null;
	let draggingId: TId | null = null;
	let dragStartIdx = -1;
	let previewIdx = -1;
	let dragOriginX = 0;
	let dragOriginY = 0;
	let grabOffsetX = 0;
	let grabOffsetY = 0;
	let originRect: GridBox = { x: 0, y: 0, w: crossSize, h: defaultSize };

	function sizeOf(id: TId): number {
		return Math.max(16, options.getItemSize ? options.getItemSize(id) : defaultSize);
	}

	function isEnabled(): boolean {
		return options.enabled ? Boolean(options.enabled()) : true;
	}

	function isMapped(): boolean {
		return Boolean(listWidget?.get_mapped?.());
	}

	function invalidate() {
		listManager?.layout_changed?.();
		overlayManager?.layout_changed?.();
	}

	function computePositions(ids: readonly TId[]): Map<TId, { pos: number; size: number }> {
		const map = new Map<TId, { pos: number; size: number }>();
		let cursor = 0;
		for (const id of ids) {
			const sz = sizeOf(id);
			map.set(id, { pos: cursor, size: sz });
			cursor += sz + gap;
		}
		return map;
	}

	function posToRect(pos: number, size: number): GridBox {
		return isVertical
			? { x: 0, y: pos, w: crossSize, h: size }
			: { x: pos, y: 0, w: size, h: crossSize };
	}

	function applyOrder(ids: readonly TId[]) {
		const positions = computePositions(ids);
		let changed = false;
		let maxEnd = defaultSize;

		for (const [id, { pos, size }] of positions) {
			if (pos + size > maxEnd) maxEnd = pos + size;
			const w = itemWidgets.get(id);
			if (!w) continue;
			let st = itemSprings.get(w);
			if (!st) {
				st = {
					pos: { value: pos, velocity: 0 },
					targetPos: pos,
					size: { value: size, velocity: 0 },
					targetSize: size,
					scale: { value: 1, velocity: 0 },
					targetScale: 1
				};
				itemSprings.set(w, st);
				changed = true;
			} else {
				if (Math.abs(st.targetPos - pos) > 0.5 || Math.abs(st.targetSize - size) > 0.5) {
					changed = true;
				}
				st.targetPos = pos;
				st.targetSize = size;
			}
		}

		targetExtent = maxEnd;
		if (!extentInit || !isMapped()) {
			extentSpring.value = targetExtent;
			extentSpring.velocity = 0;
			if (itemSprings.size > 0) extentInit = true;
		}
		if (changed || Math.abs(extentSpring.value - targetExtent) > 0.5) {
			wakeTick();
		} else {
			invalidate();
		}
	}

	function setOvRect(ov: ListOverlaySpring, r: GridBox, snapIfFirst = true) {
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

	function snapAll() {
		for (const st of itemSprings.values()) {
			st.pos.value = st.targetPos;
			st.size.value = st.targetSize;
			st.scale.value = st.targetScale;
			st.pos.velocity = st.size.velocity = st.scale.velocity = 0;
		}
		extentSpring.value = targetExtent;
		extentSpring.velocity = 0;
		for (const ov of [shadow, floating]) {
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
				ov.x.velocity = ov.y.velocity = ov.w.velocity = ov.h.velocity = ov.scale.velocity = 0;
			}
		}
		invalidate();
	}

	function stepOv(ov: ListOverlaySpring, dt: number, phys: SpringPhysics): boolean {
		if (!ov.active) return false;
		let m = false;
		if (stepSpring(ov.x, ov.targetX, dt, phys)) m = true;
		if (stepSpring(ov.y, ov.targetY, dt, phys)) m = true;
		if (stepSpring(ov.w, ov.targetW, dt, phys)) m = true;
		if (stepSpring(ov.h, ov.targetH, dt, phys)) m = true;
		if (stepSpring(ov.scale, ov.targetScale, dt, springPresets.scale)) m = true;
		return m;
	}

	function wakeTick() {
		if (isReducedMotion() || !isMapped()) {
			snapAll();
			return;
		}
		if (!listWidget || tickId !== null || typeof listWidget.add_tick_callback !== 'function') {
			if (tickId === null) snapAll();
			return;
		}
		const GLib = getGI('GLib', '2.0');
		lastUs = 0;

		tickId = listWidget.add_tick_callback((_w: any, clock: any) => {
			const nowUs =
				clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
			const dt =
				lastUs === 0
					? getRefreshRateDt(clock, nowUs, 0)
					: Math.min(0.032, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;

			let moving = false;
			for (const st of itemSprings.values()) {
				if (stepSpring(st.pos, st.targetPos, dt, spatialSpring)) moving = true;
				if (stepSpring(st.size, st.targetSize, dt, spatialSpring)) moving = true;
				if (stepSpring(st.scale, st.targetScale, dt, springPresets.scale)) moving = true;
			}
			if (stepSpring(extentSpring, targetExtent, dt, spatialSpring)) moving = true;
			if (stepOv(shadow, dt, springPresets.settle)) moving = true;

			let landedCb: (() => void) | null = null;
			if (floating.active) {
				const fm = stepOv(
					floating,
					dt,
					floating.settling ? springPresets.settle : springPresets.direct
				);
				if (fm) {
					moving = true;
				} else if (floating.settling) {
					floating.active = false;
					floating.settling = false;
					floating.initialized = false;
					landedCb = floating.onSettled;
					floating.onSettled = null;
				}
			}

			invalidate();
			if (landedCb) {
				try {
					landedCb();
				} catch {
					// ignore
				}
			}

			if (!moving) {
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	function hitTest(sx: number, sy: number): TId | null {
		const ids = options.getItems();
		const positions = computePositions(ids);
		for (const id of ids) {
			const w = itemWidgets.get(id);
			const st = w ? itemSprings.get(w) : null;
			const p = positions.get(id)!;
			const r = posToRect(st ? st.pos.value : p.pos, st ? st.size.value : p.size);
			if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) {
				return id;
			}
		}
		return null;
	}

	function pulseItem(id: TId, impulseVel = 0.55) {
		const w = itemWidgets.get(id);
		const st = w ? itemSprings.get(w) : null;
		if (!st) return;
		st.scale.velocity += impulseVel;
		wakeTick();
	}

	function sync() {
		const Gtk = getGI('Gtk', '4.0');
		if (listDrag && Gtk) {
			listDrag.set_propagation_phase(
				isEnabled() ? Gtk.PropagationPhase.CAPTURE : Gtk.PropagationPhase.NONE
			);
		}
		if (!draggingId) {
			applyOrder(options.getItems());
		}
	}

	function cancel() {
		if (pendingId) {
			const w = itemWidgets.get(pendingId);
			const st = w ? itemSprings.get(w) : null;
			if (st) st.targetScale = 1;
			pendingId = null;
		}
		if (draggingId) {
			const did = draggingId;
			draggingId = null;
			dragStartIdx = -1;
			previewIdx = -1;
			shadow.active = false;
			shadow.initialized = false;
			floating.active = false;
			floating.settling = false;
			floating.initialized = false;
			floating.onSettled = null;
			applyOrder(options.getItems());
			options.onDragEnd?.(did, false);
		}
		invalidate();
	}

	const listAttachment: GtkAttachment = setup((widget: any) => {
		listWidget = widget;
		const Gtk = getGI('Gtk', '4.0');
		const Mgr = getListLayoutManagerClass();
		if (Mgr) {
			listManager = new Mgr();
			listManager._delegate = {
				isVertical,
				crossSize,
				getExtent: () => extentSpring.value,
				getChildBox: (child: any): ListTransformBox | null => {
					const st = itemSprings.get(child);
					if (!st) return null;
					const r = posToRect(st.pos.value, st.size.value);
					const settled = Math.abs(st.pos.velocity) < 0.5 && Math.abs(st.scale.value - 1) < 0.001;
					return { ...r, scale: st.scale.value, snapPixels: settled };
				}
			};
			widget.set_layout_manager?.(listManager);
			if (Gtk?.Overflow) widget.set_overflow?.(Gtk.Overflow.VISIBLE);
		}

		applyOrder(options.getItems());

		if (!Gtk) {
			return () => {
				if (listManager) listManager._delegate = null;
				listManager = null;
				listWidget = null;
			};
		}

		const scope = new SignalScope();
		const drag = new Gtk.GestureDrag();
		listDrag = drag;
		drag.set_button(1);
		drag.set_propagation_phase(isEnabled() ? Gtk.PropagationPhase.CAPTURE : Gtk.PropagationPhase.NONE);

		scope.connect(drag, 'drag-begin', (g: any, sx: number, sy: number) => {
			if (!isEnabled()) return;
			if (options.isIgnoredTarget?.(widget, sx, sy)) {
				pendingId = null;
				g.set_state(Gtk.EventSequenceState.DENIED);
				return;
			}
			if (options.isHandle && !options.isHandle(widget, sx, sy)) {
				pendingId = null;
				g.set_state(Gtk.EventSequenceState.DENIED);
				return;
			}

			const hit = hitTest(sx, sy);
			if (!hit) {
				options.onSelect?.(null);
				return;
			}
			const w = itemWidgets.get(hit);
			const st = w ? itemSprings.get(w) : null;
			const pos = st ? st.pos.value : computePositions(options.getItems()).get(hit)?.pos ?? 0;
			const sz = st ? st.size.value : sizeOf(hit);
			originRect = posToRect(pos, sz);

			pendingId = hit;
			dragOriginX = sx;
			dragOriginY = sy;
			grabOffsetX = sx - originRect.x;
			grabOffsetY = sy - originRect.y;
		});

		scope.connect(drag, 'drag-update', (g: any, dx: number, dy: number) => {
			if (!isEnabled() || !pendingId) return;

			if (!draggingId) {
				if (Math.hypot(dx, dy) < dragThreshold) return;
				g.set_state(Gtk.EventSequenceState.CLAIMED);

				const ids = options.getItems();
				const idx = ids.indexOf(pendingId);
				if (idx < 0) {
					pendingId = null;
					return;
				}
				const w = itemWidgets.get(pendingId);
				const st = w ? itemSprings.get(w) : null;
				if (st) st.targetScale = 1.0;

				draggingId = pendingId;
				dragStartIdx = idx;
				previewIdx = idx;

				shadow.initialized = false;
				setOvRect(shadow, originRect, true);

				floating.initialized = false;
				floating.settling = false;
				floating.onSettled = null;
				floating.scale.value = 1.0;
				floating.scale.velocity = 0.55;
				floating.targetScale = liftScale;
				setOvRect(floating, originRect, true);

				options.onSelect?.(draggingId);
				options.onDragStart?.(draggingId, idx);
			}

			const px = dragOriginX + dx;
			const py = dragOriginY + dy;
			const containerRect: GridBox = isVertical
				? { x: 0, y: 0, w: crossSize, h: Math.max(extentSpring.value, targetExtent) }
				: { x: 0, y: 0, w: Math.max(extentSpring.value, targetExtent), h: crossSize };

			// Gentle perpendicular rubber-band damping along the locked cross axis
			let rawX = px - grabOffsetX;
			let rawY = py - grabOffsetY;
			if (isVertical) {
				rawX = originRect.x + Math.tanh((rawX - originRect.x) / 36) * 10;
			} else {
				rawY = originRect.y + Math.tanh((rawY - originRect.y) / 36) * 10;
			}

			const modded = combinedModifier
				? combinedModifier({ transform: { x: rawX, y: rawY }, originRect, containerRect })
				: { x: rawX, y: rawY };

			floating.targetX = modded.x;
			floating.targetY = modded.y;

			// Optional edge auto-scroll hint for parent GtkScrolledWindow
			if (options.onEdgeScroll) {
				const primary = isVertical ? py : px;
				const extent = Math.max(extentSpring.value, targetExtent);
				if (primary < edgeThreshold) {
					options.onEdgeScroll(-((edgeThreshold - primary) / edgeThreshold) * 320);
				} else if (primary > extent - edgeThreshold) {
					options.onEdgeScroll(((primary - (extent - edgeThreshold)) / edgeThreshold) * 320);
				} else {
					options.onEdgeScroll(0);
				}
			}

			// Compute preview drop index without mutating caller items
			const queryPos = isVertical
				? modded.y + originRect.h * 0.5
				: modded.x + originRect.w * 0.5;
			const ids = options.getItems();
			const nextIdx = computeListDropIndex(ids, draggingId, queryPos, sizeOf, gap, 6);
			if (nextIdx >= 0 && nextIdx !== previewIdx) {
				previewIdx = nextIdx;
				const previewIds = [...ids];
				const from = previewIds.indexOf(draggingId);
				if (from >= 0) {
					const [moved] = previewIds.splice(from, 1);
					previewIds.splice(nextIdx, 0, moved);
					applyOrder(previewIds);
					const pos = computePositions(previewIds).get(draggingId);
					if (pos) setOvRect(shadow, posToRect(pos.pos, pos.size), false);
					options.onDragOver?.(draggingId, nextIdx);
				}
			}
			wakeTick();
		});

		scope.connect(drag, 'drag-end', () => {
			options.onEdgeScroll?.(0);
			if (draggingId) {
				const did = draggingId;
				const target = previewIdx;
				const committed = target >= 0 && target !== dragStartIdx;
				draggingId = null;
				pendingId = null;
				dragStartIdx = -1;
				previewIdx = -1;
				shadow.active = false;
				shadow.initialized = false;

				if (committed) options.onMoveCommit?.(did, target);
				const finalIds = options.getItems();
				applyOrder(finalIds);
				const landed = computePositions(finalIds).get(did);
				if (landed && floating.active) {
					const r = posToRect(landed.pos, landed.size);
					floating.settling = true;
					floating.targetX = r.x;
					floating.targetY = r.y;
					floating.targetW = r.w;
					floating.targetH = r.h;
					floating.targetScale = 1.0;
					floating.onSettled = () => {
						options.onDragEnd?.(did, committed);
						pulseItem(did, 0.34);
					};
					wakeTick();
				} else {
					floating.active = false;
					floating.settling = false;
					options.onDragEnd?.(did, committed);
				}
				return;
			}
			if (pendingId) {
				const tapped = pendingId;
				pendingId = null;
				const w = itemWidgets.get(tapped);
				const st = w ? itemSprings.get(w) : null;
				if (st) {
					st.targetScale = 1.0;
					st.scale.velocity += 0.4;
					wakeTick();
				}
				options.onSelect?.(tapped);
			}
		});

		scope.connect(drag, 'cancel', () => {
			options.onEdgeScroll?.(0);
			cancel();
		});
		scope.connect(widget, 'unmap', () => {
			options.onEdgeScroll?.(0);
			cancel();
		});
		scope.connect(widget, 'hide', () => {
			options.onEdgeScroll?.(0);
			cancel();
		});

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
			if (listManager) listManager._delegate = null;
			listManager = null;
			listDrag = null;
			listWidget = null;
		};
	});

	const overlayAttachment: GtkAttachment = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Ov = getListOverlayManagerClass();
		if (Ov) {
			overlayManager = new Ov();
			overlayManager._delegate = {
				getOverlayBox: (child: any): ListTransformBox | null => {
					if (child === shadowWidget && shadow.active) {
						return {
							x: shadow.x.value,
							y: shadow.y.value,
							w: shadow.w.value,
							h: shadow.h.value,
							scale: 1,
							snapPixels: false
						};
					}
					if (child === floatingWidget && floating.active) {
						return {
							x: floating.x.value,
							y: floating.y.value,
							w: floating.w.value,
							h: floating.h.value,
							scale: floating.scale.value,
							snapPixels: false
						};
					}
					return null;
				}
			};
			widget.set_layout_manager?.(overlayManager);
			if (Gtk?.Overflow) widget.set_overflow?.(Gtk.Overflow.VISIBLE);
		}
		invalidate();
		return () => {
			if (overlayManager) overlayManager._delegate = null;
			overlayManager = null;
		};
	});

	const dropShadowAttachment: GtkAttachment = setup((widget: any) => {
		shadowWidget = widget;
		invalidate();
		return () => {
			if (shadowWidget === widget) shadowWidget = null;
		};
	});

	const floatingCardAttachment: GtkAttachment = setup((widget: any) => {
		floatingWidget = widget;
		invalidate();
		return () => {
			if (floatingWidget === widget) floatingWidget = null;
		};
	});

	const keyboardAttachment: GtkAttachment = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gtk || !Gdk) return;

		const scope = new SignalScope();
		const keyCtrl = new Gtk.EventControllerKey();
		scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number, _kc: number, state: number) => {
			if (!isEnabled()) return false;
			const ctrl = Boolean(state & Gdk.ModifierType.CONTROL_MASK);

			if (keyval === Gdk.KEY_Escape) {
				if (draggingId) {
					cancel();
				} else {
					options.onEscape?.();
				}
				return true;
			}
			if (ctrl && (keyval === Gdk.KEY_z || keyval === Gdk.KEY_Z)) {
				options.onUndo?.();
				return true;
			}
			const sel = options.getSelectedId?.() ?? null;
			if (!sel) return false;

			const ids = options.getItems();
			const idx = ids.indexOf(sel);
			if (idx < 0) return false;

			const prevKey = isVertical ? Gdk.KEY_Up : Gdk.KEY_Left;
			const nextKey = isVertical ? Gdk.KEY_Down : Gdk.KEY_Right;

			if (keyval === prevKey || keyval === nextKey) {
				const target = Math.max(0, Math.min(ids.length - 1, idx + (keyval === nextKey ? 1 : -1)));
				if (target !== idx) {
					options.onMoveCommit?.(sel, target);
					pulseItem(sel, 0.45);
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

	function item(id: TId): GtkAttachment {
		let cached = memoizedItems.get(id);
		if (!cached) {
			cached = setup((widget: any) => {
				const Gtk = getGI('Gtk', '4.0');
				if (Gtk?.Overflow && typeof widget.set_overflow === 'function') {
					widget.set_overflow(
						options.clipItems === false ? Gtk.Overflow.VISIBLE : Gtk.Overflow.HIDDEN
					);
				}
				itemWidgets.set(id, widget);
				const pos = computePositions(options.getItems()).get(id);
				if (pos) {
					itemSprings.set(widget, {
						pos: { value: pos.pos, velocity: 0 },
						targetPos: pos.pos,
						size: { value: pos.size, velocity: 0 },
						targetSize: pos.size,
						scale: { value: 1, velocity: 0 },
						targetScale: 1
					});
					invalidate();
				}
				return () => {
					if (itemWidgets.get(id) === widget) {
						itemWidgets.delete(id);
						memoizedItems.delete(id);
					}
					if (itemSprings.delete(widget)) wakeTick();
				};
			});
			memoizedItems.set(id, cached);
		}
		return cached;
	}

	function getItemRect(id: TId): GridBox | null {
		const w = itemWidgets.get(id);
		const st = w ? itemSprings.get(w) : null;
		return st ? posToRect(st.pos.value, st.size.value) : null;
	}

	return {
		list: listAttachment,
		overlay: overlayAttachment,
		dropShadow: dropShadowAttachment,
		floatingCard: floatingCardAttachment,
		keyboard: keyboardAttachment,
		item,
		sync,
		pulseItem,
		cancel,
		getItemRect,
		getState: () => ({
			activeDragId: draggingId,
			previewIndex: previewIdx,
			isSettling: floating.settling
		})
	};
}
