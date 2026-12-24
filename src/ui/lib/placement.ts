/**
 * Pure, RTL-safe `Placement` solver for anchored surfaces, popovers, menus, and edges.
 *
 * Uses logical `start` / `end` inline edges so switching to `rtl: true` mirrors
 * anchoring and alignment automatically without per-module coordinate math.
 */

export interface PlacementRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface PlacementSize {
	readonly width: number;
	readonly height: number;
}

export interface PlacementInsets {
	readonly top?: number;
	readonly bottom?: number;
	readonly start?: number;
	readonly end?: number;
}

export type LogicalSide = 'top' | 'bottom' | 'start' | 'end';
export type LogicalAlign = 'start' | 'center' | 'end';

export interface PlacementOptions {
	readonly anchor: PlacementRect;
	readonly size: PlacementSize;
	readonly viewport: PlacementRect;
	readonly side?: LogicalSide;
	readonly align?: LogicalAlign;
	readonly gap?: number;
	readonly clampMargin?: number;
	readonly avoidInsets?: PlacementInsets;
	readonly rtl?: boolean;
	/** Optional physical scale factor to snap settled coordinates to physical pixels. */
	readonly scale?: number;
}

export interface ResolvedPlacement {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly side: LogicalSide;
	readonly flipped: boolean;
	readonly physicalSide: 'top' | 'bottom' | 'left' | 'right';
}

function snapToPixel(value: number, scale: number): number {
	if (!Number.isFinite(scale) || scale <= 0) return value;
	return Math.round(value * scale) / scale;
}

function toPhysicalSide(side: LogicalSide, rtl: boolean): 'top' | 'bottom' | 'left' | 'right' {
	if (side === 'top' || side === 'bottom') return side;
	if (side === 'start') return rtl ? 'right' : 'left';
	return rtl ? 'left' : 'right';
}

export function resolvePlacement(opts: PlacementOptions): ResolvedPlacement {
	const { anchor, size, viewport } = opts;
	const rtl = Boolean(opts.rtl);
	const gap = Math.max(0, opts.gap ?? 6);
	const margin = Math.max(0, opts.clampMargin ?? 8);
	const insets = opts.avoidInsets ?? {};
	const scale = opts.scale ?? 0;

	const leftInset = rtl ? (insets.end ?? 0) : (insets.start ?? 0);
	const rightInset = rtl ? (insets.start ?? 0) : (insets.end ?? 0);
	const topInset = insets.top ?? 0;
	const bottomInset = insets.bottom ?? 0;

	const minX = viewport.x + leftInset + margin;
	const maxX = viewport.x + viewport.width - rightInset - margin;
	const minY = viewport.y + topInset + margin;
	const maxY = viewport.y + viewport.height - bottomInset - margin;

	const availW = Math.max(1, maxX - minX);
	const availH = Math.max(1, maxY - minY);
	const width = Math.min(size.width, availW);
	const height = Math.min(size.height, availH);

	const requestedSide: LogicalSide = opts.side ?? 'bottom';
	const align: LogicalAlign = opts.align ?? 'center';
	let side: LogicalSide = requestedSide;
	let flipped = false;

	const phys = toPhysicalSide(side, rtl);
	if (phys === 'bottom' && anchor.y + anchor.height + gap + height > maxY && anchor.y - gap - height >= minY) {
		side = 'top';
		flipped = true;
	} else if (phys === 'top' && anchor.y - gap - height < minY && anchor.y + anchor.height + gap + height <= maxY) {
		side = 'bottom';
		flipped = true;
	} else if (phys === 'right' && anchor.x + anchor.width + gap + width > maxX && anchor.x - gap - width >= minX) {
		side = rtl ? 'end' : 'start';
		flipped = true;
	} else if (phys === 'left' && anchor.x - gap - width < minX && anchor.x + anchor.width + gap + width <= maxX) {
		side = rtl ? 'start' : 'end';
		flipped = true;
	}

	const finalPhys = toPhysicalSide(side, rtl);
	let x = anchor.x;
	let y = anchor.y;

	if (finalPhys === 'top' || finalPhys === 'bottom') {
		y = finalPhys === 'bottom' ? anchor.y + anchor.height + gap : anchor.y - gap - height;
		const effAlign =
			align === 'center' ? 'center' : (align === 'start') !== rtl ? 'left' : 'right';
		if (effAlign === 'center') x = anchor.x + (anchor.width - width) * 0.5;
		else if (effAlign === 'left') x = anchor.x;
		else x = anchor.x + anchor.width - width;
	} else {
		x = finalPhys === 'right' ? anchor.x + anchor.width + gap : anchor.x - gap - width;
		if (align === 'center') y = anchor.y + (anchor.height - height) * 0.5;
		else if (align === 'start') y = anchor.y;
		else y = anchor.y + anchor.height - height;
	}

	x = Math.max(minX, Math.min(maxX - width, x));
	y = Math.max(minY, Math.min(maxY - height, y));

	return {
		x: snapToPixel(x, scale),
		y: snapToPixel(y, scale),
		width: snapToPixel(width, scale),
		height: snapToPixel(height, scale),
		side,
		flipped,
		physicalSide: finalPhys
	};
}
