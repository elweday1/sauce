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
import { defineSettings, live, owned, type ModuleBehavior, type ModuleContext } from '#host';
import {
	gameModeController,
	type GameModeHostConfig,
	type GameModeOptions
} from './game-mode.svelte.ts';

export interface KeepAwakeConfig extends GameModeHostConfig {
	reason?: string;
	gameMode?: GameModeOptions;
}

export const DEFAULT_INHIBIT_REASON = 'User toggled Keep Awake';

let activeCtx: ModuleContext<KeepAwakeConfig> | null = null;

export function getKeepAwakeContext(): ModuleContext<KeepAwakeConfig> | null {
	return activeCtx;
}

export function resolveInhibitReason(
	ctx?: ModuleContext<KeepAwakeConfig> | null,
	overrideConfig?: Partial<KeepAwakeConfig>
): string {
	if (typeof overrideConfig?.reason === 'string' && overrideConfig.reason.trim()) {
		return overrideConfig.reason.trim();
	}
	const raw = ctx?.config?.reason;
	return typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_INHIBIT_REASON;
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
	settings: defineSettings({
		moduleId: 'keep-awake',
		page: 'hardware/power',
		groups: [
			{
				id: 'keep-awake-inhibit',
				page: 'hardware/power',
				title: 'Keep Awake',
				description: 'Prevent display dimming, automatic lock, and idle suspend on demand',
				order: 42,
				fields: [
					live.toggle('idleInhibited', {
						label: 'Keep Awake',
						description: 'Keep the screen awake and pause automatic lock and suspend right now',
						icon: 'coffee',
						keywords: [
							'keep awake',
							'caffeine',
							'coffee',
							'idle',
							'inhibit',
							'sleep',
							'suspend',
							'lock',
							'screen'
						],
						get: (ctx) => Boolean(ctx?.useOptional<SessionContract>('session')?.idleInhibited),
						set: async (v: boolean, ctx) => {
							const session = ctx?.useOptional<SessionContract>('session');
							if (!session) return;
							await session.setIdleInhibit(
								Boolean(v),
								v ? resolveInhibitReason(ctx as ModuleContext<KeepAwakeConfig> | null) : undefined
							);
						}
					}),
					owned.text('reason', DEFAULT_INHIBIT_REASON, {
						label: 'Idle Inhibit Reason',
						description: 'Reason recorded with systemd-logind when Keep Awake is toggled on',
						icon: 'notes',
						placeholder: DEFAULT_INHIBIT_REASON,
						advanced: true,
						keywords: ['keep awake', 'reason', 'inhibit', 'idle', 'logind', 'systemd']
					})
				]
			},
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
						keywords: ['game', 'gaming', 'game mode', 'performance', 'fullscreen', 'focus']
					}),
					owned.toggle('gameMode.autoFullscreen', false, {
						label: 'Auto-enable on Fullscreen',
						description: 'Activate Game Mode automatically whenever any app enters fullscreen',
						icon: 'fullscreen',
						keywords: ['game', 'game mode', 'fullscreen', 'auto', 'automatic']
					}),
					owned.toggle('gameMode.inhibitIdle', true, {
						label: 'Keep Screen Awake',
						description: 'Pause display dimming, lock, and sleep while Game Mode is active',
						icon: 'coffee',
						keywords: ['idle', 'sleep', 'awake', 'game', 'game mode', 'inhibit']
					}),
					owned.toggle('gameMode.suppressNotifications', true, {
						label: 'Silence Notifications',
						description: 'Enable Do Not Disturb while Game Mode is active',
						icon: 'notifications_off',
						keywords: ['dnd', 'do not disturb', 'mute', 'notifications', 'game', 'game mode', 'silence']
					}),
					owned.toggle('gameMode.boostPowerProfile', true, {
						label: 'Performance Power Profile',
						description: 'Switch to the performance power profile when supported by hardware',
						icon: 'bolt',
						keywords: ['power', 'performance', 'profile', 'game', 'game mode', 'boost']
					})
				]
			}
		]
	}),
	ipc(ctx) {
		const getSession = () => ctx.use<SessionContract>('session');
		const resolveReason = () => resolveInhibitReason(ctx);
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
