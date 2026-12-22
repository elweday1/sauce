/**
 * Pluggable collision detection strategies for `svelte-gjs/dnd`
 * (inspired by `@dnd-kit/core` / `dnd-kit-svelte`).
 */

import type { GridBox } from './layout-math.js';

export interface CollisionCandidate<TId extends string = string> {
	id: TId;
	rect: GridBox;
	data?: unknown;
}

export interface CollisionArgs<TId extends string = string> {
	/** Live rect of the dragged overlay card in root coordinates. */
	activeRect: GridBox;
	/** Current pointer coordinates in root coordinates. */
	pointer: { x: number; y: number };
	/** Candidate droppable targets with their bounding rects. */
	candidates: readonly CollisionCandidate<TId>[];
}

export interface CollisionResult<TId extends string = string> {
	id: TId;
	score: number;
	data?: unknown;
}

export type CollisionDetector<TId extends string = string> = (
	args: CollisionArgs<TId>
) => CollisionResult<TId>[];

function distance(ax: number, ay: number, bx: number, by: number): number {
	return Math.hypot(ax - bx, ay - by);
}

/**
 * Sorts candidates by Euclidean distance from the active card's center to each target's center.
 * Ideal for grids and uniformly sized lists.
 */
export const closestCenter: CollisionDetector = ({ activeRect, candidates }) => {
	const acx = activeRect.x + activeRect.w * 0.5;
	const acy = activeRect.y + activeRect.h * 0.5;
	const results: CollisionResult[] = [];

	for (const c of candidates) {
		const ccx = c.rect.x + c.rect.w * 0.5;
		const ccy = c.rect.y + c.rect.h * 0.5;
		results.push({ id: c.id, score: distance(acx, acy, ccx, ccy), data: c.data });
	}
	return results.sort((a, b) => a.score - b.score);
};


export const pointerWithin: CollisionDetector = ({ pointer, candidates }) => {
	const results: CollisionResult[] = [];

	for (const c of candidates) {
		const r = c.rect;
		if (
			pointer.x >= r.x &&
			pointer.x <= r.x + r.w &&
			pointer.y >= r.y &&
			pointer.y <= r.y + r.h
		) {
			const dist = distance(pointer.x, pointer.y, r.x + r.w * 0.5, r.y + r.h * 0.5);
			results.push({ id: c.id, score: dist, data: c.data });
		}
	}
	return results.sort((a, b) => a.score - b.score);
};
