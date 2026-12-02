/**
 * Uniform Keep Awake (Idle Inhibitor) Quick-Toggle Applet Module
 * (`src/modules/applets/keep-awake/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Requires `'session'`.
 * - ZERO import-time side effects.
 */

import type { SessionContract } from '#modules/logind-idle/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface KeepAwakeConfig {
	reason?: string;
}

let activeCtx: ModuleContext<KeepAwakeConfig> | null = null;

export function getKeepAwakeContext(): ModuleContext<KeepAwakeConfig> | null {
	return activeCtx;
}

function buildStatus(session: SessionContract) {
	return {
		idleInhibited: session.idleInhibited
	};
}

export const keepAwakeModule: ModuleBehavior<KeepAwakeConfig> = {
	surfaces: {
		tile: () => import('./KeepAwakeTile.svelte').then((m) => m.default)
	},
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	ipc(ctx) {
		const getSession = () => ctx.use<SessionContract>('session');
		const reason = ctx.config.reason || 'User toggled Keep Awake';
		return {
			async toggle() {
				const session = getSession();
				await session.setIdleInhibit(
					!session.idleInhibited,
					session.idleInhibited ? undefined : reason
				);
				return buildStatus(session);
			},
			async on() {
				const session = getSession();
				await session.setIdleInhibit(true, reason);
				return buildStatus(session);
			},
			async off() {
				const session = getSession();
				await session.setIdleInhibit(false);
				return buildStatus(session);
			},
			status() {
				return buildStatus(getSession());
			}
		};
	}
};

export default keepAwakeModule;
