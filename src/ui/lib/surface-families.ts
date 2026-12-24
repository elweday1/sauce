/**
 * Surface Family Resolver (`src/ui/lib/surface-families.ts`).
 *
 * A module exports lazy UI surfaces under several *kinds* (`inline`/`pill`, `card`/`tile`,
 * `detail`/`panel`, `overlay`). Hosts (bar, control-center, dash, corner-deck, popovers) never
 * care which alias a module chose — they ask for a **family**. This is the single place that
 * knows the alias pairs, replacing ~19 hand-written `surfaces?.detail ?? surfaces?.panel` sites
 * and two duplicated "which modules have a card/tile" scans.
 *
 * Pure & toolkit-agnostic: operates only on `{ id, surfaces }` shaped handles.
 */

import type { ModuleSurfaceKind, ModuleSurfaceLoader } from '../../host/types.ts';

/** Semantic slot families a host can request. */
export type SurfaceFamily = 'strip' | 'card' | 'detail' | 'overlay';

/** Ordered alias list per family — first defined loader wins. */
export const SURFACE_FAMILY_KINDS: Readonly<Record<SurfaceFamily, readonly ModuleSurfaceKind[]>> = {
	/** 1D strip item (Bar / compact strip). */
	strip: ['inline', 'pill'],
	/** 2D bounded widget (Control Center / Dash). */
	card: ['card', 'tile'],
	/** Unbounded detail view (popover / subpage / settings pane). */
	detail: ['detail', 'panel'],
	/** Full-screen / modal layer. */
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
