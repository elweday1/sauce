/**
 * Surface Family Resolver (`src/ui/lib/surface-families.ts`).
 *
 * A module exports lazy UI surfaces under several *kinds* (`inline`/`pill`, `card`/`tile`,
 * `detail`/`panel`, `overlay`). Hosts (bar, control-center, dash, panels, popovers) never
 * care which alias a module chose — they ask for a **family**. This is the single place that
 * knows the alias pairs, replacing ~19 hand-written `surfaces?.detail ?? surfaces?.panel` sites
 * and two duplicated "which modules have a card/tile" scans.
 *
 * Pure & toolkit-agnostic: operates only on `{ id, surfaces }` shaped handles.
 */

import type { ModuleSurfaceKind, ModuleSurfaceLoader } from '../../host/types.ts';

/**
 * Optional module body shapes (all host-agnostic; the host owns every container):
 * - `strip`: 1D bounded body (`horizontal` / `vertical`)
 * - `card`:  2D bounded body (`span × rowSpan`)
 * - `view`:  unbounded interactive body (host puts it in a popover / subpage / tab / modal)
 *
 * A module's live summary and actions are plain data published via `registerGlance()`
 * (`src/ui/lib/glance.svelte.ts`); hosts fall back to rendering that glance when a module
 * has no custom body. `detail` is a legacy alias of `view`; `overlay` is a host layer
 * surface, not a content shape.
 */
export type SurfaceFamily = 'strip' | 'card' | 'view' | 'detail' | 'overlay';

/** Ordered alias list per family — first defined loader wins. */
export const SURFACE_FAMILY_KINDS: Readonly<Record<SurfaceFamily, readonly ModuleSurfaceKind[]>> = {
	strip: ['inline', 'pill'],
	card: ['card', 'tile'],
	view: ['detail', 'panel'],
	/** @deprecated Alias of `view`. */
	detail: ['detail', 'panel'],
	overlay: ['overlay']
};

/** Minimal structural shape so tests and hosts need not import the full `ActiveModuleHandle`. */
export interface SurfaceBearer {
	readonly id?: string;
	readonly surfaces?: Partial<Record<ModuleSurfaceKind, ModuleSurfaceLoader | undefined>> | null;
}

/** Returns the lazy loader a module provides for `family`, or `undefined` if it offers none. */
export function resolveSurfaceLoader(
	bearer: SurfaceBearer | null | undefined,
	family: SurfaceFamily
): ModuleSurfaceLoader | undefined {
	const surfaces = bearer?.surfaces;
	if (!surfaces) return undefined;
	for (const kind of SURFACE_FAMILY_KINDS[family]) {
		const loader = surfaces[kind];
		if (typeof loader === 'function') return loader;
	}
	return undefined;
}

/** `true` when the module offers any surface in `family`. */
export function hasSurface(bearer: SurfaceBearer | null | undefined, family: SurfaceFamily): boolean {
	return resolveSurfaceLoader(bearer, family) !== undefined;
}

/** Filters `handles` to those offering `family`, preserving order. */
export function filterBySurface<T extends SurfaceBearer>(
	handles: readonly T[],
	family: SurfaceFamily
): T[] {
	return handles.filter((h) => hasSurface(h, family));
}

/** Resolves the concrete kind a module used for `family` (useful for diagnostics / skin selection). */
export function resolveSurfaceKind(
	bearer: SurfaceBearer | null | undefined,
	family: SurfaceFamily
): ModuleSurfaceKind | undefined {
	const surfaces = bearer?.surfaces;
	if (!surfaces) return undefined;
	for (const kind of SURFACE_FAMILY_KINDS[family]) {
		if (typeof surfaces[kind] === 'function') return kind;
	}
	return undefined;
}
