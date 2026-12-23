import { compileStyleRules } from '#ui';
import type { SessionContract } from './deps.types.ts';
import { createModuleSlot, type ModuleBehavior } from '#host';
import { getSysmonStore } from './sysmon-store.svelte.ts';

export interface SysmonModuleConfig {
	showInGb?: boolean;
	showSwap?: boolean;
	pollIntervalMs?: number;
}

const slot = createModuleSlot<SysmonModuleConfig>();
export const getSysmonContext = slot.get;

export const sysmonModule: ModuleBehavior<SysmonModuleConfig> = {
	start(ctx) {
		slot.bind(ctx);
		const store = getSysmonStore(() => ctx.useOptional<SessionContract>('session'));
		store.configure({ pollIntervalMs: ctx.config.pollIntervalMs });
		return () => store.dispose();
	},
	surfaces: {
		pill: () => import('./SysmonPill.svelte').then((m) => m.default),
		tile: () => import('./SysmonTile.svelte').then((m) => m.default),
		panel: () => import('./SysmonPanel.svelte').then((m) => m.default)
	},
	style: () => import('./styles.ts').then((m) => compileStyleRules(m.appletStyles)),
	ipc(ctx) {
		return {
			status: () => ({
				active: slot.is(ctx),
				hasSession: ctx.has('session'),
				showInGb: ctx.config.showInGb ?? true,
				showSwap: ctx.config.showSwap ?? false
			})
		};
	}
};

export default sysmonModule;
