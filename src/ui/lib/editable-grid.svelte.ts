/**
 * Shared Editable 2D Bento Grid Engine & Lazy Subpage Primitives
 * (`src/ui/lib/editable-grid.svelte.ts`).
 *
 * Unifies `ControlCenterPanel`/`cc-grid` and `DashPanel`/`dash-grid`:
 * - Span snapping & row-height geometry helpers
 * - Reactive 2D drag-reorder & magnetic resize controller (`createEditableGridDnd`)
 * - Shared edit-mode ContextMenu builder (`buildEditableGridMenuItems`)
 * - Delayed unmount presence hook (`useDelayedPresence`) & cached lazy surface loader (`useLazySurfaceComponent`)
 * - Bounded reactive undo stack helper (`createUndoStack`) & array move helper (`moveItemInArray`)
 */

import { untrack, type Component } from 'svelte';
import type { ActiveModuleHandle, ModuleContext } from '#host';
import {
	createSortableGrid,
	type SortableGridController,
	type SortableGridItem
} from './gestures.ts';
import { isPointerInsideButton, pickWidgetHasClass } from './surface.ts';
import type { ContextMenuItem } from './types.ts';

/** Snaps `raw` to the closest value in `allowed` (falling back to `fallback` when empty/non-finite). */
export function snapGridSpan<T extends number>(
	raw: number,
	allowed: readonly T[],
	fallback: readonly T[]
): T {
	const list = allowed.length > 0 ? allowed : fallback;
	let best = list[0];
	if (!Number.isFinite(raw)) return best;
	let bestDiff = Math.abs(raw - best);
	for (let i = 1; i < list.length; i++) {
		const d = Math.abs(raw - list[i]);
		if (d < bestDiff) {
			best = list[i];
			bestDiff = d;
		}
	}
	return best;
}

/** Computes total pixel height of a tile spanning `rowSpan` rows with `rowGap` spacing. */
export function computeGridRowHeight(rowSpan: number, rowHeight: number, rowGap: number): number {
	const clamped = Math.max(1, Math.round(rowSpan));
	return clamped * rowHeight + (clamped - 1) * rowGap;
}

/** Moves the element at `fromIndex` to `toIndex`, returning a new array (or `null` if unchanged). */
export function moveItemInArray<T>(
	items: readonly T[],
	fromIndex: number,
	toIndex: number
): T[] | null {
	if (fromIndex < 0 || fromIndex >= items.length) return null;
	const clamped = Math.max(0, Math.min(items.length - 1, toIndex));
	if (fromIndex === clamped) return null;
	const next = [...items];
	const [moved] = next.splice(fromIndex, 1);
	next.splice(clamped, 0, moved);
	return next;
}

/** Resolves a submodule handle by ID from `ctx.getChildModule` or active module registry. */
export function resolveActiveModuleHandle(
	ctx: ModuleContext<any> | null | undefined,
	id: string
): ActiveModuleHandle | undefined {
	if (!ctx) return undefined;
	return ctx.getChildModule(id) ?? ctx.getActiveModules().find((m) => m.id === id);
}

export interface UndoStackHandle<T> {
	readonly canUndo: boolean;
	readonly length: number;
	push(snapshot: T): void;
	pop(): T | undefined;
	clear(): void;
}

/** Creates a bounded reactive Svelte 5 undo stack (default max 30 entries). */
export function createUndoStack<T>(maxEntries = 30): UndoStackHandle<T> {
	let stack = $state<T[]>([]);
	return {
		get canUndo() { return stack.length > 0; },
		get length() { return stack.length; },
		push(snapshot: T) {
			stack = [...stack.slice(-(maxEntries - 1)), snapshot];
		},
		pop(): T | undefined {
			if (stack.length === 0) return undefined;
			const prev = stack[stack.length - 1];
			stack = stack.slice(0, -1);
			return prev;
		},
		clear() {
			if (stack.length > 0) stack = [];
		}
	};
}

export interface EditableGridDndOptions<Id extends string = string> {
	cols: number;
	getWidth: () => number;
	rowHeight: number;
	colGap: number;
	rowGap: number;
	cssPrefix: string;
	defaultPreviewSpan?: number;
	defaultPreviewRowSpan?: number;
	enabled: () => boolean;
	getItems: () => readonly (SortableGridItem<Id> & { rowSpan?: number })[];
	getAllowedSpans: (id: Id) => readonly number[];
	getAllowedRowSpans: (id: Id) => readonly number[];
	getSelectedId: () => Id | null;
	setSelectedId: (id: Id | null) => void;
	onMoveCommit: (id: Id, targetIndex: number) => void;
	onResizeCommit: (id: Id, span: number) => void;
	onResizeCommit2D: (id: Id, span: number, rowSpan: number) => void;
	onDelete: (id: Id) => void;
	onUndo: () => void;
	onExitEditMode: () => void;
	onDragStart?: (id: Id) => void;
	onDragMove?: (id: Id, px: number, py: number, gridWidget: any) => void;
	onExternalDrop?: (id: Id, px: number, py: number, gridWidget: any) => boolean;
	onDragRelease?: () => void;
	onDragEnd?: () => void;
}

export interface EditableGridDndHandle<Id extends string = string> {
	readonly controller: SortableGridController<Id>;
	readonly draggingId: Id | null;
	readonly settlingDrag: boolean;
	readonly resizingId: Id | null;
	readonly activeResizeAxis: 'x' | 'y' | 'xy' | null;
	readonly settlingResize: boolean;
	readonly resizePreviewSpan: number;
	readonly resizePreviewRowSpan: number;
	reset(): void;
}

/**
 * Reactive 2D drag-reorder & magnetic resize controller shared by editable grids
 * (`ControlCenterPanel`, `DashPanel`). Encapsulates resize-handle hit testing,
 * preview state, settle flags, and width-reactive `createSortableGrid` binding.
 */
export function createEditableGridDnd<Id extends string = string>(
	options: EditableGridDndOptions<Id>
): EditableGridDndHandle<Id> {
	const p = options.cssPrefix;
	const xClasses = [`${p}-resize-handle-zone`, `${p}-resize-pill`] as const;
	const yClasses = [`${p}-resize-bottom-zone`, `${p}-resize-pill-y`] as const;
	const xyClasses = [`${p}-resize-corner-zone`, `${p}-resize-corner-grip`] as const;
	const allResizeClasses = [...xClasses, ...yClasses, ...xyClasses] as const;

	let draggingId = $state<Id | null>(null);
	let settlingDrag = $state(false);
	let resizingId = $state<Id | null>(null);
	let activeResizeAxis = $state<'x' | 'y' | 'xy' | null>(null);
	let settlingResize = $state(false);
	let resizePreviewSpan = $state<number>(options.defaultPreviewSpan ?? 4);
	let resizePreviewRowSpan = $state<number>(options.defaultPreviewRowSpan ?? 1);

	const isResizeHandle = (gridWidget: any, sx: number, sy: number): boolean =>
		pickWidgetHasClass(gridWidget, sx, sy, allResizeClasses);

	const isResizeHandleAxis = (gridWidget: any, sx: number, sy: number): 'x' | 'y' | 'xy' | null => {
		if (pickWidgetHasClass(gridWidget, sx, sy, xyClasses)) return 'xy';
		if (pickWidgetHasClass(gridWidget, sx, sy, yClasses)) return 'y';
		if (pickWidgetHasClass(gridWidget, sx, sy, xClasses)) return 'x';
		return null;
	};

	const controller = $derived(
		createSortableGrid<Id>({
			cols: options.cols,
			fixedWidth: options.getWidth(),
			rowHeight: options.rowHeight,
			colGap: options.colGap,
			rowGap: options.rowGap,
			resizeAxes: 'xy',
			resizeEdgeWidth: 26,
			resizeBottomHeight: 22,
			dropOutBoundsMargin: 14,
			enabled: options.enabled,
			getItems: options.getItems,
			getAllowedSpans: options.getAllowedSpans,
			getAllowedRowSpans: options.getAllowedRowSpans,
			getSelectedId: options.getSelectedId,
			isIgnoredTarget: isPointerInsideButton,
			isResizeHandle,
			isResizeHandleAxis,
			onSelect: (id) => {
				options.setSelectedId(id === null ? null : options.getSelectedId() === id ? null : id);
			},
			onDragStart: (id) => {
				options.setSelectedId(id);
				draggingId = id;
				settlingDrag = false;
				options.onDragStart?.(id);
			},
			onDragMove: options.onDragMove,
			onExternalDrop: options.onExternalDrop,
			onMoveCommit: (id, targetIdx) => {
				settlingDrag = true;
				options.onMoveCommit(id, targetIdx);
			},
			onDragRelease: () => {
				settlingDrag = true;
				options.onDragRelease?.();
			},
			onDragEnd: () => {
				draggingId = null;
				settlingDrag = false;
				options.onDragEnd?.();
			},
			onResizeStart: (id, initialSpan) => {
				options.setSelectedId(id);
				resizingId = id;
				activeResizeAxis ??= 'x';
				settlingResize = false;
				resizePreviewSpan = initialSpan;
				const item = options.getItems().find((i) => i.id === id);
				resizePreviewRowSpan = item?.rowSpan ?? 1;
			},
			onResizeStart2D: (id, initialSpan, initialRowSpan, axis) => {
				options.setSelectedId(id);
				resizingId = id;
				activeResizeAxis = axis;
				settlingResize = false;
				resizePreviewSpan = initialSpan;
				resizePreviewRowSpan = initialRowSpan;
			},
			onResizePreview: (_id, nextSpan) => {
				resizePreviewSpan = nextSpan;
			},
			onResizePreview2D: (_id, nextSpan, nextRowSpan) => {
				resizePreviewSpan = nextSpan;
				resizePreviewRowSpan = nextRowSpan;
			},
			onResizeCommit: (id, targetSpan) => {
				settlingResize = true;
				options.onResizeCommit(id, targetSpan);
			},
			onResizeCommit2D: (id, targetSpan, targetRowSpan) => {
				settlingResize = true;
				options.onResizeCommit2D(id, targetSpan, targetRowSpan);
			},
			onResizeRelease: () => {
				settlingResize = true;
			},
			onResizeEnd: () => {
				resizingId = null;
				activeResizeAxis = null;
				settlingResize = false;
			},
			onDelete: options.onDelete,
			onUndo: options.onUndo,
			onEscape: () => {
				if (options.getSelectedId()) {
					options.setSelectedId(null);
				} else {
					options.onExitEditMode();
					reset();
				}
			}
		})
	);

	function reset(): void {
		controller.cancel();
		draggingId = null;
		settlingDrag = false;
		resizingId = null;
		activeResizeAxis = null;
		settlingResize = false;
	}

	return {
		get controller() { return controller; },
		get draggingId() { return draggingId; },
		get settlingDrag() { return settlingDrag; },
		get resizingId() { return resizingId; },
		get activeResizeAxis() { return activeResizeAxis; },
		get settlingResize() { return settlingResize; },
		get resizePreviewSpan() { return resizePreviewSpan; },
		get resizePreviewRowSpan() { return resizePreviewRowSpan; },
		reset
	};
}

export interface EditableGridMenuOptions {
	cols: number;
	currentSpan: number;
	currentRowSpan: number;
	allowedSpans: readonly number[];
	allowedRowSpans: readonly number[];
	onSetSpan: (span: number) => void;
	onSetSpan2D: (span: number, rowSpan: number) => void;
	presets?: readonly ContextMenuItem[];
	extraItems?: readonly ContextMenuItem[];
	remove?: {
		readonly label: string;
		readonly action: () => void;
	};
}

/** Builds standardized width/height/preset/remove ContextMenu items for editable grid tiles. */
export function buildEditableGridMenuItems(opts: EditableGridMenuOptions): ContextMenuItem[] {
	const items: ContextMenuItem[] = [];
	if (opts.presets && opts.presets.length > 0) {
		items.push(...opts.presets, { id: 'sep-pre', label: '', separator: true });
	}
	for (const sp of opts.allowedSpans) {
		items.push({
			id: `span-${sp}`,
			label: `Width: ${sp}/${opts.cols}`,
			icon: 'straighten',
			checked: opts.currentSpan === sp,
			action: () => opts.onSetSpan(sp)
		});
	}
	if (opts.allowedRowSpans.length > 1) {
		items.push({ id: 'sep-row', label: '', separator: true });
		for (const rs of opts.allowedRowSpans) {
			items.push({
				id: `rspan-${rs}`,
				label: `Height: ${rs} row${rs > 1 ? 's' : ''}`,
				icon: 'unfold_more',
				checked: opts.currentRowSpan === rs,
				action: () => opts.onSetSpan2D(opts.currentSpan, rs)
			});
		}
	}
	if (opts.extraItems && opts.extraItems.length > 0) {
		items.push({ id: 'sep-extra', label: '', separator: true }, ...opts.extraItems);
	}
	if (opts.remove) {
		items.push(
			{ id: 'sep-rm', label: '', separator: true },
			{
				id: 'rm',
				label: opts.remove.label,
				icon: 'delete',
				danger: true,
				action: opts.remove.action
			}
		);
	}
	return items;
}

/**
 * Keeps an outgoing view ID mounted for `transitionMs + 20` ms after `getActiveId()` becomes
 * `null` so `<stack>` / `<revealer>` exit transitions animate cleanly without unmounting early.
 */
export function useDelayedPresence(
	getActiveId: () => string | null,
	getTransitionMs: () => number,
	onTransition?: (prev: string | null, next: string | null, transitionMs: number) => void
): { readonly renderedId: string | null } {
	let renderedId = $state<string | null>(null);
	let prevSnapshot: string | null = null;
	let unmountTimer: ReturnType<typeof setTimeout> | null = null;

	$effect(() => {
		const next = getActiveId();
		const prev = prevSnapshot;
		prevSnapshot = next;
		const transitionMs = getTransitionMs();

		if (unmountTimer !== null) {
			clearTimeout(unmountTimer);
			unmountTimer = null;
		}
		untrack(() => {
			if (next !== null) {
				renderedId = next;
			} else if (renderedId !== null) {
				const delay = transitionMs > 0 ? transitionMs + 20 : 0;
				if (delay === 0) {
					renderedId = null;
				} else {
					unmountTimer = setTimeout(() => {
						unmountTimer = null;
						if (getActiveId() === null) renderedId = null;
					}, delay);
				}
			}
			onTransition?.(prev, next, transitionMs);
		});

		return () => {
			if (unmountTimer !== null) {
				clearTimeout(unmountTimer);
				unmountTimer = null;
			}
		};
	});

	return {
		get renderedId() { return renderedId; }
	};
}

export interface LazySurfaceComponentOptions {
	getId: () => string | null;
	getReloadRev?: () => number;
	cache: Map<string, Component<any>>;
	resolveLoader: (id: string) => (() => Promise<any>) | null | undefined;
	skipIds?: readonly string[];
	builtinIds?: readonly string[];
	missingMessage?: (id: string) => string;
	timeoutMessage?: (id: string) => string;
	loadingDelayMs?: number;
	timeoutMs?: number;
}

export interface LazySurfaceComponentHandle {
	readonly component: Component<any> | null;
	readonly loading: boolean;
	readonly error: string | null;
}

/**
 * Reactive cached dynamic Svelte component loader with flash-free loading delay (220 ms),
 * load timeout guard (5000 ms), stale sequence cancellation, and module hot-reload support.
 */
export function useLazySurfaceComponent(
	options: LazySurfaceComponentOptions
): LazySurfaceComponentHandle {
	let component = $state.raw<Component<any> | null>(null);
	let loading = $state(false);
	let error = $state<string | null>(null);
	let loadSeq = 0;

	$effect(() => {
		void options.getReloadRev?.();
		const id = options.getId();
		if (!id || options.skipIds?.includes(id)) {
			component = null;
			loading = false;
			error = null;
			return;
		}
		const cached = options.cache.get(id);
		if (cached) {
			loadSeq += 1;
			component = cached;
			loading = false;
			error = null;
			return;
		}
		const loader = options.resolveLoader(id);
		if (!loader) {
			component = null;
			loading = false;
			error = options.builtinIds?.includes(id)
				? null
				: (options.missingMessage?.(id) ?? `Module "${id}" does not provide a panel.`);
			return;
		}
		const seq = ++loadSeq;
		let cancelled = false;
		loading = false;
		error = null;
		component = null;

		const delayTimer = setTimeout(() => {
			if (!cancelled && seq === loadSeq && options.getId() === id && !component && !error) {
				loading = true;
			}
		}, options.loadingDelayMs ?? 220);

		const timeoutTimer = setTimeout(() => {
			if (!cancelled && seq === loadSeq && options.getId() === id && !component && !error) {
				loadSeq += 1;
				error = options.timeoutMessage?.(id) ?? `Timed out loading "${id}".`;
				loading = false;
			}
		}, options.timeoutMs ?? 5000);

		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				clearTimeout(delayTimer);
				clearTimeout(timeoutTimer);
				if (cancelled || seq !== loadSeq || options.getId() !== id) return;
				const comp = mod?.default ?? mod;
				if (!comp) {
					error = `Module "${id}" panel did not export a component.`;
				} else {
					options.cache.set(id, comp);
					component = comp;
				}
				loading = false;
			})
			.catch((err) => {
				clearTimeout(delayTimer);
				clearTimeout(timeoutTimer);
				if (cancelled || seq !== loadSeq || options.getId() !== id) return;
				error = err instanceof Error ? err.message : String(err);
				loading = false;
			});

		return () => {
			cancelled = true;
			clearTimeout(delayTimer);
			clearTimeout(timeoutTimer);
		};
	});

	return {
		get component() { return component; },
		get loading() { return loading; },
		get error() { return error; }
	};
}
