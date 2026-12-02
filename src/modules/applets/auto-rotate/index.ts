/**
 * Uniform Auto-Rotate Quick-Toggle Applet Module (`src/modules/applets/auto-rotate/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Requires `'input-mode'` (`tablet-sensors`); only rendered when an accelerometer exists.
 * - ZERO import-time side effects.
 */

import type { InputModeContract } from '#modules/tablet-sensors/types';
import type { ModuleBehavior, ModuleContext } from '#host';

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
	surfaces: {
		tile: () => import('./AutoRotateTile.svelte').then((m) => m.default)
	},
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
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
