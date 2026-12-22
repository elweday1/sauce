/**
 * Composable drag transform modifiers for `svelte-gjs/dnd`.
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
