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

/**
 * Sorts candidates by average distance across all four corners of `activeRect` vs `candidate.rect`.
 * Ideal for Kanban columns, multi-container layouts, and asymmetric cards.
 */
export const closestCorners: CollisionDetector = ({ activeRect, candidates }) => {
	const aCorners = [
		[activeRect.x, activeRect.y],
		[activeRect.x + activeRect.w, activeRect.y],
		[activeRect.x, activeRect.y + activeRect.h],
		[activeRect.x + activeRect.w, activeRect.y + activeRect.h]
	];
	const results: CollisionResult[] = [];

	for (const c of candidates) {
		const r = c.rect;
		const cCorners = [
			[r.x, r.y],
			[r.x + r.w, r.y],
			[r.x, r.y + r.h],
			[r.x + r.w, r.y + r.h]
		];
		let total = 0;
		for (let i = 0; i < 4; i++) {
			total += distance(aCorners[i][0], aCorners[i][1], cCorners[i][0], cCorners[i][1]);
		}
		results.push({ id: c.id, score: total * 0.25, data: c.data });
	}
	return results.sort((a, b) => a.score - b.score);
};

/**
 * Returns candidates whose bounding box intersects `activeRect`, sorted by largest overlap ratio first.
 * Ideal for trash zones, merge targets, and overlapping drop areas.
 */
export const rectIntersection: CollisionDetector = ({ activeRect, candidates }) => {
	const aRight = activeRect.x + activeRect.w;
	const aBottom = activeRect.y + activeRect.h;
	const aArea = Math.max(1, activeRect.w * activeRect.h);
	const results: CollisionResult[] = [];

	for (const c of candidates) {
		const r = c.rect;
		const left = Math.max(activeRect.x, r.x);
		const top = Math.max(activeRect.y, r.y);
		const right = Math.min(aRight, r.x + r.w);
		const bottom = Math.min(aBottom, r.y + r.h);

		if (right > left && bottom > top) {
			const interArea = (right - left) * (bottom - top);
			const unionArea = aArea + Math.max(1, r.w * r.h) - interArea;
			const ratio = interArea / Math.max(1, unionArea);
			results.push({ id: c.id, score: ratio, data: c.data });
		}
	}
	return results.sort((a, b) => b.score - a.score);
};

/**
 * Returns candidates strictly containing the pointer `(x, y)`, sorted by proximity to center.
 * Ideal for nested drop zones, folder drops, and precise cross-container targets.
 */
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
