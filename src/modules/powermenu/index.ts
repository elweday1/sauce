/**
 * Standalone Power Menu Module (`src/modules/powermenu/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import { powerMenuStore } from './state.svelte.ts';

export const powermenuModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./PowerMenuOverlay.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	start(ctx: ModuleContext) {
		const unbind = powerMenuStore.bindContext(ctx);
		const offOpen = ctx.on('powermenu:open', () => {
			powerMenuStore.open();
		});
		const offClose = ctx.on('powermenu:close', () => {
			powerMenuStore.close();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			powerMenuStore.close();
		});
		const offToggle = ctx.on('powermenu:toggle', () => {
			powerMenuStore.toggle();
		});
		return () => {
			offOpen();
			offClose();
			offCloseAll();
			offToggle();
			unbind();
		};
	},

	ipc() {
		return {
			open() {
				powerMenuStore.open();
				return { open: true };
			},

			close() {
				powerMenuStore.close();
				return { open: false };
			},

			toggle() {
				const open = powerMenuStore.toggle();
				return { open };
			},

			status() {
				return {
					open: powerMenuStore.isOpen
				};
			}
		};
	}
};

export default powermenuModule;
