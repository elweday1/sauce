import { createModuleSlot, type ModuleBehavior } from '#host';

export interface LauncherBtnConfig {
	command?: string | string[];
}

const slot = createModuleSlot<LauncherBtnConfig>();
export const getLauncherBtnContext = slot.get;

export const launcherBtnModule: ModuleBehavior<LauncherBtnConfig> = {
	surfaces: {
		pill: () => import('./LauncherBtnPill.svelte').then((m) => m.default)
	},
	start: slot.bind
};

export default launcherBtnModule;
