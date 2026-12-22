/**
 * Universal Standard Linux Hardware Capability Provider (`src/modules/standard-linux/index.svelte.ts`).
 *
 * Thin module wrapper around the shared `StandardLinuxHardwareProvider` in `#ui/lib/standard-linux-hardware.svelte.ts`.
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import type { HardwareContract } from './types.ts';
import { StandardLinuxHardwareProvider } from '#ui/lib/standard-linux-hardware.svelte.ts';

export { StandardLinuxHardwareProvider };

/** Universal fallback Linux hardware module (`provides: 'hardware'`). */
export const standardLinuxModule: ModuleBehavior = {
	probe(): boolean {
		return true;
	},

	async start(ctx: ModuleContext) {
		const instance = new StandardLinuxHardwareProvider(ctx);
		try {
			await instance.start();
		} catch (err) {
			instance.stop();
			throw err;
		}
		ctx.provide<HardwareContract>('hardware', instance);
		return () => instance.stop();
	}
};

export default standardLinuxModule;
