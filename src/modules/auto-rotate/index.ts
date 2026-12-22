/**
 * Uniform Auto-Rotate Quick-Toggle Applet Module (`src/modules/auto-rotate/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Provides `'input-mode'` (`tablet-sensors`); tile renders only when an accelerometer exists.
 * - ZERO import-time side effects.
 */

import type { InputModeContract } from './deps.types.ts';
import { createModuleSlot, type ModuleBehavior, type ModuleContext } from '#host';
import { tabletSensorsModule } from './sensors-provider.svelte.ts';

export type AutoRotateTileConfig = Record<string, unknown>;

const slot = createModuleSlot<AutoRotateTileConfig>();
export const getAutoRotateContext = slot.get;

function buildStatus(im: InputModeContract) {
	return {
		available: Boolean(im.hasAccelerometer),
		enabled: im.autoRotate,
		orientation: im.orientation
	};
}

export const autoRotateModule: ModuleBehavior<AutoRotateTileConfig> = {
	probe: tabletSensorsModule.probe,
	surfaces: {
		tile: () => import('./AutoRotateTile.svelte').then((m) => m.default)
	},
	async start(ctx) {
		const unbind = slot.bind(ctx);
		try {
			const stopSensors = await tabletSensorsModule.start?.(ctx as unknown as ModuleContext);
			return async () => {
				try {
					if (typeof stopSensors === 'function') await stopSensors();
				} finally {
					unbind();
				}
			};
		} catch (err) {
			unbind();
			throw err;
		}
	},
	ipc(ctx) {
		const getIm = () => ctx.use<InputModeContract>('input-mode');
		const setRotate = async (next: boolean) => {
			const im = getIm();
			await im.setAutoRotate?.(next);
			return buildStatus(im);
		};
		return {
			toggle: () => setRotate(!getIm().autoRotate),
			on: () => setRotate(true),
			off: () => setRotate(false),
			status: () => buildStatus(getIm())
		};
	}
};

export default autoRotateModule;
