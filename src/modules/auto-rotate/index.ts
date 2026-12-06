/**
 * Uniform Auto-Rotate Quick-Toggle Applet Module (`src/modules/auto-rotate/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Provides `'input-mode'` (`tablet-sensors`); tile renders only when an accelerometer exists.
 * - ZERO import-time side effects.
 */

import type { InputModeContract } from './deps.types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import { tabletSensorsModule } from './sensors-provider.svelte.ts';

export type AutoRotateTileConfig = Record<string, unknown>;

let activeCtx: ModuleContext<AutoRotateTileConfig> | null = null;

export function getAutoRotateContext(): ModuleContext<AutoRotateTileConfig> | null {
	return activeCtx;
}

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
		activeCtx = ctx;
		try {
			const stopSensors = await tabletSensorsModule.start?.(ctx as unknown as ModuleContext);
			return async () => {
				try {
					if (typeof stopSensors === 'function') {
						await stopSensors();
					}
				} finally {
					if (activeCtx === ctx) activeCtx = null;
				}
			};
		} catch (err) {
			if (activeCtx === ctx) activeCtx = null;
			throw err;
		}
	},
	ipc(ctx) {
		const getIm = () => ctx.use<InputModeContract>('input-mode');
		return {
			async toggle() {
				const im = getIm();
				await im.setAutoRotate?.(!im.autoRotate);
				return buildStatus(im);
			},
			async on() {
				const im = getIm();
				await im.setAutoRotate?.(true);
				return buildStatus(im);
			},
			async off() {
				const im = getIm();
				await im.setAutoRotate?.(false);
				return buildStatus(im);
			},
			status() {
				return buildStatus(getIm());
			}
		};
	}
};

export default autoRotateModule;
