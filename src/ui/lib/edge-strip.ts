/** Row items & scoped strip height channel hosted by `EdgeStripHost.svelte`. */
import type { Snippet } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';

export interface EdgeStripItem {
	readonly id: string;
	/** Rendered with the item's `id` so one snippet can serve many items. */
	readonly snippet?: Snippet<[string]>;
	readonly spacer?: boolean;
	readonly passthrough?: boolean;
	/** Extra classes for the item's wrapper (e.g. glass). */
	readonly class?: string;
	/** Blurs the desktop behind the wrapper. */
	readonly glass?: boolean;
	/** A group: its members render inside one wrapper, in order. */
	readonly members?: readonly EdgeStripItem[];
	/** Vertical placement in the row. */
	readonly valign?: 'center' | 'end';
	/** Fixed wrapper height in logical px; omitted items take their content's height. */
	readonly height?: number;
	/** Fixed wrapper width in logical px (e.g. square circle button). */
	readonly width?: number;
	/** Spacing between `members` inside a group (defaults to 0). */
	readonly innerSpacing?: number;
}

export interface EdgeStripGeometry {
	readonly edge?: 'top' | 'bottom' | 'left' | 'right';
	readonly height?: number;
	readonly reserveSpace?: boolean;
	readonly marginTop: number;
	readonly marginBottom: number;
	readonly marginLeft: number;
	readonly marginRight: number;
}

const stripGeometries = new Map<string, EdgeStripGeometry>();
const stripNotifiers = new Map<string, Set<() => void>>();

function subscribeStrip(scope: string) {
	return createSubscriber((update) => {
		let set = stripNotifiers.get(scope);
		if (!set) {
			set = new Set();
			stripNotifiers.set(scope, set);
		}
		set.add(update);
		return () => {
			set?.delete(update);
			if (set?.size === 0) {
				stripNotifiers.delete(scope);
				subscribers.delete(scope);
			}
		};
	});
}

const subscribers = new Map<string, () => void>();

export function setEdgeStripGeometry(scope: string, geom: EdgeStripGeometry | null): void {
	const prev = stripGeometries.get(scope);
	if (
		prev === geom ||
		(prev &&
			geom &&
			prev.edge === geom.edge &&
			prev.height === geom.height &&
			prev.reserveSpace === geom.reserveSpace &&
			prev.marginTop === geom.marginTop &&
			prev.marginBottom === geom.marginBottom &&
			prev.marginLeft === geom.marginLeft &&
			prev.marginRight === geom.marginRight)
	) {
		return;
	}
	if (!geom) stripGeometries.delete(scope);
	else stripGeometries.set(scope, geom);
	for (const notify of stripNotifiers.get(scope) ?? []) notify();
}

/** Reactive read of an `EdgeStripHost`'s geometry under `scope`. */
export function getEdgeStripGeometry(scope: string): EdgeStripGeometry | null {
	let sub = subscribers.get(scope);
	if (!sub) {
		sub = subscribeStrip(scope);
		subscribers.set(scope, sub);
	}
	sub();
	return stripGeometries.get(scope) ?? null;
}
