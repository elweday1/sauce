/**
 * Uniform Keep Awake (Idle Inhibitor) & Auto Game Mode Utility Module
 * (`src/modules/applets/keep-awake/index.ts`).
 *
 * - Lightweight 1/8 Control Center toggle (resizable 1|2|4|6|8).
 * - Includes Auto Game Mode (fullscreen-triggered or manual idle inhibit, DND, and performance profile).
 * - Requires `'session'`, optional `'notifications'` (plus pure event-bus `wm:state` / `hardware:power-profiles`).
 * - ZERO import-time side effects.
 */

import type { SessionContract } from './deps.types.ts';
import { live, owned, type ModuleBehavior, type ModuleContext } from '#host';
import {
	gameModeController,
	type GameModeHostConfig,
	type GameModeOptions
} from './game-mode.svelte.ts';

export interface KeepAwakeConfig extends GameModeHostConfig {
	reason?: string;
	gameMode?: GameModeOptions;
}

let activeCtx: ModuleContext<KeepAwakeConfig> | null = null;

export function getKeepAwakeContext(): ModuleContext<KeepAwakeConfig> | null {
	return activeCtx;
}

function buildStatus(session: SessionContract) {
	return {
		idleInhibited: session.idleInhibited,
		gameModeActive: gameModeController.active,
		gameModeManual: gameModeController.manual
	};
}

export const keepAwakeModule: ModuleBehavior<KeepAwakeConfig> = {
	surfaces: {
		tile: () => import('./KeepAwakeTile.svelte').then((m) => m.default)
	},
	start(ctx) {
		activeCtx = ctx;
		const stopGameMode = gameModeController.start(ctx);
		return () => {
			stopGameMode();
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	settings: {
		moduleId: 'keep-awake',
		page: 'hardware/power',
		groups: [
			{
				id: 'keep-awake-game-mode',
				page: 'hardware/power',
				title: 'Game Mode',
				description: 'Automatically keep the screen awake, silence alerts, and boost performance',
				order: 45,
				fields: [
					live.toggle('gameModeActive', {
						label: 'Game Mode',
						description: 'Manually activate Game Mode right now',
						icon: 'sports_esports',
						get: () => gameModeController.active,
						set: (v: boolean) => {
							if (v) {
								gameModeController.setManual(true);
							} else {
								gameModeController.stopActive();
							}
						},
						keywords: ['game', 'gaming', 'performance', 'fullscreen']
					}),
					owned.toggle('gameMode.autoFullscreen', false, {
						label: 'Auto-enable on Fullscreen',
						description: 'Activate Game Mode automatically whenever any app enters fullscreen',
						icon: 'fullscreen',
						keywords: ['game', 'fullscreen', 'auto']
					}),
					owned.toggle('gameMode.inhibitIdle', true, {
						label: 'Keep Screen Awake',
						description: 'Pause display dimming, lock, and sleep while Game Mode is active',
						icon: 'coffee',
						keywords: ['idle', 'sleep', 'awake', 'game']
					}),
					owned.toggle('gameMode.suppressNotifications', true, {
						label: 'Silence Notifications',
						description: 'Enable Do Not Disturb while Game Mode is active',
						icon: 'notifications_off',
						keywords: ['dnd', 'mute', 'notifications', 'game']
					}),
					owned.toggle('gameMode.boostPowerProfile', true, {
						label: 'Performance Power Profile',
						description: 'Switch to the performance power profile when supported by hardware',
						icon: 'bolt',
						keywords: ['power', 'performance', 'profile', 'game']
					})
				]
			}
		]
	},
	ipc(ctx) {
		const getSession = () => ctx.use<SessionContract>('session');
		const resolveReason = () =>
			(typeof ctx.config.reason === 'string' && ctx.config.reason.trim()) ||
			'User toggled Keep Awake';
		return {
			async toggle() {
				const session = getSession();
				await session.setIdleInhibit(
					!session.idleInhibited,
					session.idleInhibited ? undefined : resolveReason()
				);
				return buildStatus(session);
			},
			async on() {
				const session = getSession();
				await session.setIdleInhibit(true, resolveReason());
				return buildStatus(session);
			},
			async off() {
				const session = getSession();
				await session.setIdleInhibit(false);
				return buildStatus(session);
			},
			gameModeOn() {
				gameModeController.setManual(true);
				return buildStatus(getSession());
			},
			gameModeOff() {
				gameModeController.stopActive();
				return buildStatus(getSession());
			},
			gameModeToggle() {
				if (gameModeController.active) {
					gameModeController.stopActive();
				} else {
					gameModeController.setManual(true);
				}
				return buildStatus(getSession());
			},
			status() {
				return buildStatus(getSession());
			}
		};
	}
};

export default keepAwakeModule;
