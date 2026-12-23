import { compileStyleRules } from '#ui';
import type { PortalContract } from './deps.types.ts';
import { createModuleSlot, type ModuleBehavior } from '#host';

export interface BgAppsModuleConfig {
	alwaysShowTile?: boolean;
}

const slot = createModuleSlot<BgAppsModuleConfig>();
export const getBgAppsContext = slot.get;

export const bgAppsModule: ModuleBehavior<BgAppsModuleConfig> = {
	start: slot.bind,
	surfaces: {
		pill: () => import('./BgAppsPill.svelte').then((m) => m.default),
		tile: () => import('./BgAppsTile.svelte').then((m) => m.default),
		panel: () => import('./BgAppsPanel.svelte').then((m) => m.default)
	},
	style: () => import('./styles.ts').then((m) => compileStyleRules(m.appletStyles)),
	ipc(ctx) {
		const getPortal = () => ctx.useOptional<PortalContract>('portal') ?? ctx.use<PortalContract>('portal');
		return {
			list: () => getPortal().backgroundApps,
			kill: async (appId: string, instance = '') => {
				const cleanAppId = String(appId ?? '').trim();
				const cleanInstance = String(instance ?? '').trim();
				if (!cleanAppId) throw new Error('Background app ID is required');
				const portal = getPortal();
				if (!portal.killBackgroundApp) throw new Error('Background app termination is unavailable');
				await portal.killBackgroundApp(cleanAppId, cleanInstance);
				return { killed: cleanAppId, instance: cleanInstance };
			}
		};
	}
};

export default bgAppsModule;
