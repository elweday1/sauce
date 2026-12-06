/**
 * Iconic 9-Dot App Launcher Bar Button Applet (`src/modules/applets/launcher-btn/index.ts`).
 *
 * - Strictly conforms to `ModuleDef` (`apiVersion: 1`).
 * - ZERO import-time side effects.
 * - Optional `config.command` supports custom external launchers (e.g. `["vicinae", "toggle"]`).
 */

import type { ModuleBehavior, ModuleContext } from '#host';

export interface LauncherBtnConfig {
	command?: string | string[];
}

let activeCtx: ModuleContext<LauncherBtnConfig> | null = null;

export function getLauncherBtnContext(): ModuleContext<LauncherBtnConfig> | null {
	return activeCtx;
}

export const launcherBtnModule: ModuleBehavior<LauncherBtnConfig> = {
	surfaces: {
		pill: () => import('./LauncherBtnPill.svelte').then((m) => m.default)
	},
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	}
};

export default launcherBtnModule;
