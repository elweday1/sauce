/**
 * Standalone Polkit Authentication Agent Module (`src/modules/polkit/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import { polkitAgent } from './polkit-agent.svelte.ts';

export const polkitModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./PolkitOverlay.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	start(ctx: ModuleContext) {
		return polkitAgent.start(ctx);
	},

	ipc() {
		return {
			demo() {
				polkitAgent.openDemo();
				return { active: Boolean(polkitAgent.prompt) };
			},

			cancel() {
				polkitAgent.cancel();
				return { active: false };
			},

			status() {
				return {
					registered: polkitAgent.registered,
					active: Boolean(polkitAgent.prompt),
					deferredByLock: polkitAgent.isDeferredByLock,
					authenticating: polkitAgent.authenticating
				};
			}
		};
	}
};

export default polkitModule;
