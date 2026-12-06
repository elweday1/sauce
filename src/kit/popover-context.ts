import type { Snippet } from 'svelte';
import type { AnchorPlacement, ComputedAnchorPosition, Rect } from './anchoring.ts';

export const POPOVER_HOST_KEY = Symbol('sauce:kit:popover-host');
export const PARENT_POPOVER_KEY = Symbol('sauce:kit:parent-popover');

export interface ParentPopoverContext {
	readonly id: string;
	getWindow: () => any | null;
	getRect: () => Rect | null;
	registerChild: (childId: string, close: () => void) => () => void;
}

export interface WindowPortalEntry {
	id: string;
	parentId?: string | null;
	nested?: boolean;
	ready: boolean;
	x: number;
	y: number;
	width?: number;
	maxWidth: number;
	maxHeight: number;
	instant: boolean;
	highContrast?: boolean;
	content: Snippet;
	onDismiss: () => void;
	onCardRef?: (widget: any | null) => void;
}

export interface LayerPortalEntry {
	id: string;
	parentId?: string | null;
	ready: boolean;
	x: number;
	y: number;
	width?: number;
	height?: number;
	maxHeight?: number;
	blur: boolean;
	blurRadius?: string | number;
	reduceMotion: boolean;
	highContrast?: boolean;
	content: Snippet;
	onDismiss: () => void;
	onCardRef?: (widget: any | null) => void;
}

export interface ScrimRequest {
	ownerId: string;
	monitor: any | null;
	viewport: Rect;
	holes: Rect[];
	onDismiss: () => void;
}

export interface PopoverTelemetry {
	id: string;
	mode: 'layer' | 'window';
	requestedPlacement: AnchorPlacement;
	result: ComputedAnchorPosition;
	durationMs: number;
	timestamp: number;
}

export interface PopoverHostContext {
	readonly mode: 'layer' | 'window';
	/** Root window owning trigger elements in this tree (for `compute_bounds`). */
	getRootWindow: () => any | null;
	/** Optional trigger host rect on the monitor (excluded from outside-click scrim holes). */
	getHostScreenRect?: () => Rect | null;
	/** Registers a popover's close callback + optional parent id so sibling/ancestor cascades work cleanly. */
	registerPopover: (id: string, close: (immediate?: boolean) => void, parentId?: string | null) => () => void;
	/** Closes any open popover that is NOT `id` or an ancestor of `id`. */
	notifyOpening: (id: string, parentId?: string | null) => void;
	/** Layer-shell shared dismiss scrim coordination. */
	requestScrim?: (req: ScrimRequest) => void;
	releaseScrim?: (ownerId: string) => void;
	/** Layer-mode portal mount rendered at LayerSurface root level. */
	upsertLayerPortal?: (entry: LayerPortalEntry) => void;
	removeLayerPortal?: (id: string) => void;
	/** Window-mode portal mount inside `PopoverHost.svelte` (`<overlay>` + `<fixed>`). */
	upsertWindowPortal?: (entry: WindowPortalEntry) => void;
	removeWindowPortal?: (id: string) => void;
	/** Optional telemetry listener for inspection. */
	reportTelemetry?: (info: PopoverTelemetry) => void;
}

/** Creates an isolated hierarchy-aware coordinator for popovers within a host surface. */
export function createPopoverCoordinator() {
	const entries = new Map<string, { id: string; parentId: string | null; close: (immediate?: boolean) => void }>();

	return {
		registerPopover(
			id: string,
			close: (immediate?: boolean) => void,
			parentId: string | null = null
		): () => void {
			const record = { id, parentId, close };
			entries.set(id, record);
			return () => {
				if (entries.get(id) === record) {
					entries.delete(id);
				}
			};
		},
		notifyOpening(id: string, parentId: string | null = null): void {
			const ancestors = new Set<string>([id]);
			let cur = parentId;
			let hops = 0;
			while (cur && !ancestors.has(cur) && hops < 16) {
				ancestors.add(cur);
				cur = entries.get(cur)?.parentId ?? null;
				hops++;
			}

			for (const [otherId, record] of Array.from(entries.entries()).reverse()) {
				if (!ancestors.has(otherId)) {
					try {
						record.close(true);
					} catch {
						// ignore stale closers
					}
				}
			}
		},
		closeAll(): void {
			for (const record of Array.from(entries.values()).reverse()) {
				try {
					record.close(false);
				} catch {
					// ignore
				}
			}
		}
	};
}
