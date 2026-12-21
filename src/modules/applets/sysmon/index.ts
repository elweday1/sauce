import type { SessionContract } from './deps.types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import { getSysmonStore } from './sysmon-store.svelte.ts';

export interface SysmonModuleConfig {
	showInGb?: boolean;
	showSwap?: boolean;
	pollIntervalMs?: number;
}

let activeCtx: ModuleContext<SysmonModuleConfig> | null = null;

/** Returns the active module context while the sysmon module is started. */
export function getSysmonContext(): ModuleContext<SysmonModuleConfig> | null {
	return activeCtx;
}

export const sysmonModule: ModuleBehavior<SysmonModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		const store = getSysmonStore(() => ctx.useOptional<SessionContract>('session'));
		store.configure({ pollIntervalMs: ctx.config.pollIntervalMs });
		return () => {
			store.dispose();
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./SysmonPill.svelte').then((m) => m.default),
		tile: () => import('./SysmonTile.svelte').then((m) => m.default),
		panel: () => import('./SysmonPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		return {
			status: () => ({
				active: activeCtx === ctx,
				hasSession: ctx.has('session'),
				showInGb: ctx.config.showInGb ?? true,
				showSwap: ctx.config.showSwap ?? false
			})
		};
	}
};

export default sysmonModule;
