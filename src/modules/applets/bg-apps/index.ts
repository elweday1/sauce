import type { PortalContract } from './deps.types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface BgAppsModuleConfig {
	alwaysShowTile?: boolean;
}

let activeCtx: ModuleContext<BgAppsModuleConfig> | null = null;

/** Returns the active module context while bg-apps is started. */
export function getBgAppsContext(): ModuleContext<BgAppsModuleConfig> | null {
	return activeCtx;
}

export const bgAppsModule: ModuleBehavior<BgAppsModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./BgAppsPill.svelte').then((m) => m.default),
		tile: () => import('./BgAppsTile.svelte').then((m) => m.default),
		panel: () => import('./BgAppsPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		const getPortal = () =>
			ctx.useOptional<PortalContract>('portal') ?? ctx.use<PortalContract>('portal');
		return {
			list: () => getPortal().backgroundApps,
			kill: async (appId: string, instance = '') => {
				const cleanAppId = String(appId ?? '').trim();
				const cleanInstance = String(instance ?? '').trim();
				if (!cleanAppId) {
					throw new Error('Background app ID is required');
				}
				const portal = getPortal();
				if (!portal.killBackgroundApp) {
					throw new Error('Background app termination is unavailable');
				}
				await portal.killBackgroundApp(cleanAppId, cleanInstance);
				return { killed: cleanAppId, instance: cleanInstance };
			}
		};
	}
};

export default bgAppsModule;
