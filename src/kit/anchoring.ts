import {
	computePosition,
	flip,
	offset,
	shift,
	size,
	type Middleware,
	type Placement,
	type Platform,
	type Rect as FloatingRect
} from '@floating-ui/core';
import {
	getLayerSurfaceGeometry,
	getSurfaceMonitorWorkarea,
	measureWidgetSize
} from '#ui/surface';

export type Rect = FloatingRect;
export type AnchorPlacement = Placement;

export interface LayerWindowAnchors {
	top: boolean;
	bottom: boolean;
	left: boolean;
	right: boolean;
}

export interface LayerWindowMargins {
	top: number;
	bottom: number;
	left: number;
	right: number;
}

export interface LayerWindowMetrics {
	monitorWidth: number;
	monitorHeight: number;
	windowWidth: number;
	windowHeight: number;
	anchors: LayerWindowAnchors;
	margins: LayerWindowMargins;
}

export interface ComputedAnchorPosition {
	x: number;
	y: number;
	width: number;
	height: number;
	placement: AnchorPlacement;
	maxWidth: number;
	maxHeight: number;
	flipped: boolean;
}

export interface AnchorComputeOptions {
	reference: Rect;
	floatingSize: { width: number; height: number };
	workarea: Rect;
	placement?: AnchorPlacement;
	offsetPx?: number;
	crossOffsetPx?: number;
	padding?: number;
	fallbackPlacements?: AnchorPlacement[];
}

/**
 * Computes a Gtk4LayerShell window's top-left rectangle in output-local logical coordinates
 * across all anchor combinations and edge margins.
 */
export function computeLayerWindowOrigin(metrics: LayerWindowMetrics): Rect {
	const { monitorWidth, monitorHeight, windowWidth, windowHeight, anchors, margins } = metrics;

	let x: number;
	if (anchors.left && anchors.right) {
		x = margins.left;
	} else if (anchors.left) {
		x = margins.left;
	} else if (anchors.right) {
		x = monitorWidth - margins.right - windowWidth;
	} else {
		x = (monitorWidth - windowWidth) / 2;
	}

	let y: number;
	if (anchors.top && anchors.bottom) {
		y = margins.top;
	} else if (anchors.top) {
		y = margins.top;
	} else if (anchors.bottom) {
		y = monitorHeight - margins.bottom - windowHeight;
	} else {
		y = (monitorHeight - windowHeight) / 2;
	}

	const width =
		anchors.left && anchors.right && windowWidth <= 0
			? Math.max(0, monitorWidth - margins.left - margins.right)
			: Math.max(0, windowWidth);
	const height =
		anchors.top && anchors.bottom && windowHeight <= 0
			? Math.max(0, monitorHeight - margins.top - margins.bottom)
			: Math.max(0, windowHeight);

	return {
		x: Math.round(x),
		y: Math.round(y),
		width: Math.round(width),
		height: Math.round(height)
	};
}

function createGtkPlatform(workarea: Rect): Platform {
	return {
		getElementRects({ reference, floating }) {
			return {
				reference: reference as Rect,
				floating: {
					x: 0,
					y: 0,
					width: floating.width,
					height: floating.height
				}
			};
		},
		getClippingRect() {
			return workarea;
		},
		getDimensions(element) {
			return { width: element.width, height: element.height };
		}
	};
}

/**
 * Computes exact monitor-local or window-local coordinates for an anchored popover using
 * `@floating-ui/core` (`offset`, `flip`, `shift`, `size`).
 */
export async function computeAnchoredPosition(
	options: AnchorComputeOptions
): Promise<ComputedAnchorPosition> {
	const placement: AnchorPlacement = options.placement ?? 'bottom';
	const offsetPx = options.offsetPx ?? 10;
	const crossOffsetPx = options.crossOffsetPx ?? 0;
	const padding = options.padding ?? 16;
	const workarea = options.workarea;
	const reference = options.reference;

	const platform = createGtkPlatform(workarea);
	const natW = Math.max(1, Math.ceil(options.floatingSize.width));
	const natH = Math.max(1, Math.ceil(options.floatingSize.height));

	let maxWidth = Math.max(120, Math.floor(workarea.width - padding * 2));
	let maxHeight = Math.max(80, Math.floor(workarea.height - padding * 2));
	const floating = { width: natW, height: natH };

	const sizeMiddleware: Middleware = size({
		padding,
		apply({ availableWidth, availableHeight }) {
			if (Number.isFinite(availableWidth) && availableWidth > 0) {
				maxWidth = Math.max(120, Math.floor(availableWidth));
			}
			if (Number.isFinite(availableHeight) && availableHeight > 0) {
				maxHeight = Math.max(80, Math.floor(availableHeight));
			}
			floating.width = Math.min(natW, maxWidth);
			floating.height = Math.min(natH, maxHeight);
		}
	});

	const res = await computePosition(reference, floating, {
		placement,
		platform,
		middleware: [
			offset({ mainAxis: offsetPx, crossAxis: crossOffsetPx }),
			flip({
				padding,
				fallbackStrategy: 'bestFit',
				...(options.fallbackPlacements ? { fallbackPlacements: options.fallbackPlacements } : {})
			}),
			shift({ padding, mainAxis: true, crossAxis: false }),
			sizeMiddleware
		]
	});

	const wantedSide = placement.split('-')[0];
	const actualSide = res.placement.split('-')[0];

	return {
		x: Math.round(res.x),
		y: Math.round(res.y),
		width: Math.round(floating.width),
		height: Math.round(floating.height),
		placement: res.placement,
		maxWidth,
		maxHeight,
		flipped: wantedSide !== actualSide
	};
}

/**
 * Resolves the active `Gdk.Monitor` and logical workarea (`{ x: 0, y: 0, width, height }`)
 * for a GTK4 window or LayerSurface.
 */
export function getMonitorWorkarea(win?: any): {
	monitor: any | null;
	workarea: Rect;
} {
	return getSurfaceMonitorWorkarea(win);
}

/**
 * Reads a LayerShell window's current output-local bounds (`{ x, y, width, height }`).
 */
export function getLayerWindowRect(win: any, workarea?: Rect): Rect | null {
	if (!win) return null;
	const geo = getLayerSurfaceGeometry(win);
	if (!geo) return null;
	if (!geo.isLayer) {
		return { x: 0, y: 0, width: geo.width, height: geo.height };
	}
	const area = workarea ?? getMonitorWorkarea(win).workarea;
	return computeLayerWindowOrigin({
		monitorWidth: area.width,
		monitorHeight: area.height,
		windowWidth: geo.width,
		windowHeight: geo.height,
		anchors: geo.anchors!,
		margins: geo.margins!
	});
}

/**
 * Computes a trigger widget's bounding rectangle in monitor-local coordinates (for LayerShell)
 * or root-window coordinates (for standard GTK windows).
 *
 * When `hostBarRect` is provided for a bar trigger, expands the main-axis bounds to the bar's
 * outer rim while preserving the trigger's cross-axis alignment so `@floating-ui/core` offset
 * always maintains a crisp air gap outside the bar chrome.
 */
export function resolveTriggerRect(
	triggerWidget: any,
	rootWidget: any,
	options: { layerMode?: boolean; workarea?: Rect; hostBarRect?: Rect | null } = {}
): Rect | null {
	if (!triggerWidget || !rootWidget) return null;
	try {
		if (typeof triggerWidget.compute_bounds !== 'function') return null;
		const res = triggerWidget.compute_bounds(rootWidget);
		const ok = Array.isArray(res) ? Boolean(res[0]) : false;
		const rect = Array.isArray(res) ? res[1] : null;
		if (!ok || !rect) return null;

		const lx = Number(rect.get_x?.() ?? rect.origin?.x ?? 0);
		const ly = Number(rect.get_y?.() ?? rect.origin?.y ?? 0);
		const lw = Number(rect.get_width?.() ?? rect.size?.width ?? 0);
		const lh = Number(rect.get_height?.() ?? rect.size?.height ?? 0);
		if (!(lw > 0 && lh > 0)) return null;

		if (options.layerMode) {
			const winRect = options.hostBarRect ?? getLayerWindowRect(rootWidget, options.workarea);
			const ox = winRect?.x ?? 0;
			const oy = winRect?.y ?? 0;
			const resolved: Rect = { x: ox + lx, y: oy + ly, width: lw, height: lh };
			if (options.hostBarRect) {
				const bar = options.hostBarRect;
				return bar.width >= bar.height
					? { x: resolved.x, y: bar.y, width: resolved.width, height: bar.height }
					: { x: bar.x, y: resolved.y, width: bar.width, height: resolved.height };
			}
			return resolved;
		}

		return { x: lx, y: ly, width: lw, height: lh };
	} catch {
		return null;
	}
}

/**
 * Measures a GTK widget's natural preferred `(width, height)` before showing or positioning.
 */
export function measureNaturalSize(
	widget: any,
	fallback: { width: number; height: number } = { width: 280, height: 180 }
): { width: number; height: number } {
	return measureWidgetSize(widget, fallback);
}
