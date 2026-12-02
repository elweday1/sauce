/**
 * Uniform Night Light Quick-Toggle Applet Module (`src/modules/applets/night-light/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Requires `'night-light'`.
 * - ZERO import-time side effects.
 */

import type { NightLightContract } from '#modules/gamma/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface NightLightTileConfig {
	defaultKelvin?: number;
}

let activeCtx: ModuleContext<NightLightTileConfig> | null = null;

export function getNightLightContext(): ModuleContext<NightLightTileConfig> | null {
	return activeCtx;
}

function buildStatus(nl: NightLightContract) {
	return {
		enabled: nl.enabled,
		kelvin: nl.kelvin,
		scheduleMode: nl.scheduleMode,
		hdrConflict: nl.hdrConflict
	};
}

export const nightLightModule: ModuleBehavior<NightLightTileConfig> = {
	surfaces: {
		tile: () => import('./NightLightTile.svelte').then((m) => m.default)
	},
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	ipc(ctx) {
		const getNl = () => ctx.use<NightLightContract>('night-light');
		return {
			async toggle() {
				const nl = getNl();
				await nl.setEnabled(!nl.enabled);
				return buildStatus(nl);
			},
			async on() {
				const nl = getNl();
				await nl.setEnabled(true);
				return buildStatus(nl);
			},
			async off() {
				const nl = getNl();
				await nl.setEnabled(false);
				return buildStatus(nl);
			},
			async kelvin(raw?: string) {
				const nl = getNl();
				const k = Number(raw);
				if (!Number.isFinite(k)) {
					throw new Error('Usage: night-light kelvin <2000..6500>');
				}
				await nl.setKelvin(Math.max(2000, Math.min(6500, Math.round(k))));
				return buildStatus(nl);
			},
			status() {
				return buildStatus(getNl());
			}
		};
	}
};

export default nightLightModule;
