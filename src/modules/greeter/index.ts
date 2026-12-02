/**
 * Standalone Boot Greeter Module (`src/modules/greeter/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import type { ModuleBehavior, ModuleContext } from '#host';

export const greeterState: { ctx: ModuleContext | null } = {
	ctx: null
};

export const greeterModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./GreeterView.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	start(ctx: ModuleContext) {
		greeterState.ctx = ctx;
		return () => {
			if (greeterState.ctx === ctx) greeterState.ctx = null;
		};
	}
};

export default greeterModule;
