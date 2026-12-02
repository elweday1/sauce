/**
 * Wayland / GTK4 Pass-Through Input Region Helper (`src/ui/lib/input-region.ts`).
 *
 * Sets an empty `cairo.Region` on a mapped `Gdk.Surface` (`gdkSurface.set_input_region(empty)`)
 * so non-interactive overlays (OSD, full-screen visual flash, decorative backdrops) NEVER
 * swallow pointer clicks or hover events meant for underlying desktop windows.
 */

import Cairo from 'cairo';
import { setup, SignalScope } from '#gtk';

function applyEmptyInputRegion(win: any): void {
	try {
		const surface = win?.get_surface?.() ?? win?.get_native?.()?.get_surface?.() ?? null;
		if (!surface || typeof surface.set_input_region !== 'function') return;
		const RegionCtor = (Cairo as any)?.Region;
		if (typeof RegionCtor !== 'function') return;
		const empty = new RegionCtor();
		surface.set_input_region(empty);
	} catch {
		// headless or compositor without region support
	}
}

export function passthroughInputRegion(): ReturnType<typeof setup> {
	return setup((win: any) => {
		const scope = new SignalScope();
		const sync = () => applyEmptyInputRegion(win);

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
