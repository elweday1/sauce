/**
 * Composable drag transform modifiers for `svelte-gjs/dnd`
 * (inspired by `@dnd-kit/modifiers`).
 */

import type { GridBox } from './layout-math.js';

export interface DragTransform {
	x: number;
	y: number;
}

export interface DragModifierArgs {
	transform: DragTransform;
	originRect: GridBox;
	containerRect?: GridBox | null;
}

export type DragModifier = (args: DragModifierArgs) => DragTransform;

/** Locks movement strictly to the vertical (Y) axis. */
export const restrictToVerticalAxis: DragModifier = ({ transform, originRect }) => ({
	x: originRect.x,
	y: transform.y
});

/** Locks movement strictly to the horizontal (X) axis. */
export const restrictToHorizontalAxis: DragModifier = ({ transform, originRect }) => ({
	x: transform.x,
	y: originRect.y
});

/**
 * Keeps the dragged item within the container's bounding box (with optional rubber-band overshoot).
 */
export function restrictToContainerBounds(overshootPx = 0): DragModifier {
	return ({ transform, originRect, containerRect }) => {
		if (!containerRect) return transform;
		const minX = containerRect.x - overshootPx;
		const maxX = Math.max(minX, containerRect.x + containerRect.w - originRect.w + overshootPx);
		const minY = containerRect.y - overshootPx;
		const maxY = Math.max(minY, containerRect.y + containerRect.h - originRect.h + overshootPx);
		return {
			x: Math.max(minX, Math.min(maxX, transform.x)),
			y: Math.max(minY, Math.min(maxY, transform.y))
		};
	};
}

/** Clamps the dragged item inside an explicit rectangular boundary. */
export function restrictToBounds(bounds: GridBox): DragModifier {
	return ({ transform, originRect }) => {
		const maxX = Math.max(bounds.x, bounds.x + bounds.w - originRect.w);
		const maxY = Math.max(bounds.y, bounds.y + bounds.h - originRect.h);
		return {
			x: Math.max(bounds.x, Math.min(maxX, transform.x)),
			y: Math.max(bounds.y, Math.min(maxY, transform.y))
		};
	};
}

/** Quantizes drag coordinates onto a regular pixel grid (e.g. desktop icon snapping). */
export function snapToGrid(gridSizeX: number, gridSizeY = gridSizeX): DragModifier {
	const gx = Math.max(1, gridSizeX);
	const gy = Math.max(1, gridSizeY);
	return ({ transform }) => ({
		x: Math.round(transform.x / gx) * gx,
		y: Math.round(transform.y / gy) * gy
	});
}

/** Applies multiple modifiers sequentially left-to-right. */
export function composeModifiers(...modifiers: readonly DragModifier[]): DragModifier {
	return (args) => {
		let cur = args.transform;
		for (const mod of modifiers) {
			cur = mod({ ...args, transform: cur });
		}
		return cur;
	};
}
