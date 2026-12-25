/**
 * Wayland / GTK4 Input Region Helpers (`src/ui/lib/input-region.ts`).
 *
 * Sets `Cairo.Region` masks on a mapped `Gdk.Surface` so non-interactive overlays pass clicks
 * through (`applyEmptyInputRegion` / `passthroughInputRegion`), or restricts pointer/touch input
 * to explicit rectangles (`applyRectsInputRegion`) and restores default input (`clearInputRegion`).
 */

import Cairo from 'cairo';
import { setup, SignalScope } from '#gtk';

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface CairoRegionLike {
	unionRectangle(rect: Rect): void;
}

type CairoRegionConstructor = new () => CairoRegionLike;

function getRegionConstructor(): CairoRegionConstructor | null {
	const ctor = (Cairo as unknown as { Region?: CairoRegionConstructor }).Region;
	return typeof ctor === 'function' ? ctor : null;
}

function getWindowSurface(win: any): any | null {
	if (!win) return null;
	return win.get_surface?.() ?? win.get_native?.()?.get_surface?.() ?? null;
}

/** Sets an empty `Cairo.Region` so pointer clicks pass cleanly through the window. */
export function applyEmptyInputRegion(win: any): boolean {
	try {
		const surface = getWindowSurface(win);
		const RegionCtor = getRegionConstructor();
		if (!surface || !RegionCtor || typeof surface.set_input_region !== 'function') {
			return false;
		}
		surface.set_input_region(new RegionCtor());
		return true;
	} catch {
		return false;
	}
}

/** Restricts Wayland pointer/touch input exclusively to the union of `rects`. */
export function applyRectsInputRegion(win: any, rects: readonly Rect[]): boolean {
	try {
		const surface = getWindowSurface(win);
		const RegionCtor = getRegionConstructor();
		if (!surface || !RegionCtor || typeof surface.set_input_region !== 'function') {
			return false;
		}
		const region = new RegionCtor();
		for (const r of rects) {
			const w = Math.round(r.width);
			const h = Math.round(r.height);
			if (w > 0 && h > 0) {
				region.unionRectangle({
					x: Math.round(r.x),
					y: Math.round(r.y),
					width: w,
					height: h
				});
			}
		}
		surface.set_input_region(region);
		return true;
	} catch {
		return false;
	}
}

/** Restores GTK's default full-surface input region on the mapped window. */
export function clearInputRegion(win: any): boolean {
	try {
		const surface = getWindowSurface(win);
		if (!surface || typeof surface.set_input_region !== 'function') {
			return false;
		}
		surface.set_input_region(null);
		return true;
	} catch {
		return false;
	}
}

export function passthroughInputRegion(): ReturnType<typeof setup> {
	return setup((win: any) => {
		const scope = new SignalScope();
		const sync = () => {
			applyEmptyInputRegion(win);
		};

		scope.connect(win, 'map', () => {
			sync();
			queueMicrotask(sync);
		});
		if (win?.get_mapped?.()) {
			sync();
		}

		let surfaceScope: SignalScope | null = null;
		const bindSurfaceLayout = () => {
			if (surfaceScope) {
				surfaceScope.dispose();
				surfaceScope = null;
			}
			const surface = win?.get_surface?.();
			if (!surface) return;
			surfaceScope = new SignalScope();
			surfaceScope.connect(surface, 'layout', sync);
			sync();
		};
		scope.connect(win, 'realize', bindSurfaceLayout);
		if (win?.get_realized?.()) {
			bindSurfaceLayout();
		}
		scope.add(() => {
			surfaceScope?.dispose();
			surfaceScope = null;
		});

		return () => scope.dispose();
	});
}

const inputRegionProviders = new Map<string, Set<() => readonly any[]>>();

/**
 * Registers widgets that take pointer input inside a named shared layer surface
 * (e.g. `scope = 'panels'`). Scoped by key so multiple edge hosts never pollute
 * each other's hit-test regions.
 */
export function registerInputRegionProvider(
	scope: string,
	provider: () => readonly any[]
): () => void {
	const key = scope.trim() || 'default';
	let set = inputRegionProviders.get(key);
	if (!set) {
		set = new Set();
		inputRegionProviders.set(key, set);
	}
	set.add(provider);
	return () => {
		const cur = inputRegionProviders.get(key);
		if (!cur) return;
		cur.delete(provider);
		if (cur.size === 0) inputRegionProviders.delete(key);
	};
}

/** Widgets from every registered input-region provider for `scope`. */
export function inputRegionWidgets(scope: string): any[] {
	const key = scope.trim() || 'default';
	const set = inputRegionProviders.get(key);
	if (!set) return [];
	return [...set].flatMap((provider) => [...(provider() ?? [])]);
}
