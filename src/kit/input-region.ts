import Cairo from 'cairo';
import type { Rect } from './anchoring.ts';

interface CairoRectangleInt {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface CairoRegionLike {
	unionRectangle(rect: CairoRectangleInt): void;
	subtractRectangle(rect: CairoRectangleInt): void;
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

/**
 * Sets a Wayland input region covering `viewport` MINUS every `hole` rectangle so clicks
 * inside active popovers and anchor bars reach their own LayerShell surfaces without interference,
 * while clicks anywhere else on the screen hit the dismiss scrim immediately.
 */
export function applyScrimWithHoles(win: any, viewport: Rect, holes: Rect[]): boolean {
	try {
		const surface = getWindowSurface(win);
		const RegionCtor = getRegionConstructor();
		if (!surface || !RegionCtor || typeof surface.set_input_region !== 'function') {
			return false;
		}

		const vw = Math.max(1, Math.round(viewport.width || (win.get_width?.() ?? 0)));
		const vh = Math.max(1, Math.round(viewport.height || (win.get_height?.() ?? 0)));

		const region = new RegionCtor();
		region.unionRectangle({
			x: Math.round(viewport.x),
			y: Math.round(viewport.y),
			width: vw,
			height: vh
		});

		for (const hole of holes) {
			const hx = Math.round(hole.x);
			const hy = Math.round(hole.y);
			const hw = Math.max(0, Math.round(hole.width));
			const hh = Math.max(0, Math.round(hole.height));
			if (hw > 0 && hh > 0) {
				region.subtractRectangle({ x: hx, y: hy, width: hw, height: hh });
			}
		}

		surface.set_input_region(region);
		return true;
	} catch {
		return false;
	}
}

/**
 * Sets a Wayland input region restricted exclusively to the union of `rects`,
 * letting pointer and touch events anywhere outside those rectangles pass cleanly through.
 */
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
