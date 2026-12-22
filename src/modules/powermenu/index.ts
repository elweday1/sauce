/**
 * Standalone Power Menu Module (`src/modules/powermenu/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { bindEvents, watchObjectFields, type ModuleBehavior, type ModuleContext } from '#host';
import { powerMenuStore } from './state.svelte.ts';

export const powermenuModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./PowerMenuOverlay.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	start(ctx: ModuleContext) {
		const syncSurface = () => {
			ctx.setSurfaceActive?.(powerMenuStore.isOpen || powerMenuStore.busyAction !== null);
		};
		const unbind = powerMenuStore.bindContext(ctx);
		const unwatch = watchObjectFields(powerMenuStore, ['isOpen', 'busyAction'], syncSurface);
		const offEvents = bindEvents(ctx, {
			'powermenu:open': () => powerMenuStore.open(),
			'powermenu:close': () => powerMenuStore.close(),
			'surface:close-all': () => powerMenuStore.close(),
			'powermenu:toggle': () => powerMenuStore.toggle()
		});
		syncSurface();
		return () => {
			offEvents();
			unwatch();
			unbind();
		};
	},

	ipc() {
		return {
			open: () => {
				powerMenuStore.open();
				return { open: true };
			},
			close: () => {
				powerMenuStore.close();
				return { open: false };
			},
			toggle: () => ({ open: powerMenuStore.toggle() }),
			status: () => ({ open: powerMenuStore.isOpen })
		};
	}
};

export default powermenuModule;
