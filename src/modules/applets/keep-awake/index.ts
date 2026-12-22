import type { SessionContract } from './deps.types.ts';
import { createModuleSlot, defineSettings, live, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { gameModeController, type GameModeHostConfig, type GameModeOptions } from './game-mode.svelte.ts';

export interface KeepAwakeConfig extends GameModeHostConfig {
	reason?: string;
	gameMode?: GameModeOptions;
}

export const DEFAULT_INHIBIT_REASON = 'User toggled Keep Awake';

const slot = createModuleSlot<KeepAwakeConfig>();
export const getKeepAwakeContext = slot.get;

export function resolveInhibitReason(
	ctx?: ModuleContext<KeepAwakeConfig> | null,
	overrideConfig?: Partial<KeepAwakeConfig>
): string {
	const raw =
		typeof overrideConfig?.reason === 'string' && overrideConfig.reason.trim()
			? overrideConfig.reason
			: ctx?.config?.reason;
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
	surfaces: { tile: () => import('./KeepAwakeTile.svelte').then((m) => m.default) },
	start(ctx) {
		slot.bind(ctx);
		return gameModeController.start(ctx);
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
						keywords: ['caffeine', 'coffee'],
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
						advanced: true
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
						keywords: ['gaming'],
						get: () => gameModeController.active,
						set: (v: boolean) => (v ? gameModeController.setManual(true) : gameModeController.stopActive())
					}),
					owned.toggle('gameMode.autoFullscreen', false, {
						label: 'Auto-enable on Fullscreen',
						description: 'Activate Game Mode automatically whenever any app enters fullscreen',
						icon: 'fullscreen'
					}),
					owned.toggle('gameMode.inhibitIdle', true, {
						label: 'Keep Screen Awake',
						description: 'Pause display dimming, lock, and sleep while Game Mode is active',
						icon: 'coffee'
					}),
					owned.toggle('gameMode.suppressNotifications', true, {
						label: 'Silence Notifications',
						description: 'Enable Do Not Disturb while Game Mode is active',
						icon: 'notifications_off'
					}),
					owned.toggle('gameMode.boostPowerProfile', true, {
						label: 'Performance Power Profile',
						description: 'Switch to the performance power profile when supported by hardware',
						icon: 'bolt'
					})
				]
			}
		]
	}),
	ipc(ctx) {
		const getSession = () => ctx.use<SessionContract>('session');
		const setInhibit = async (on: boolean) => {
			const s = getSession();
			await s.setIdleInhibit(on, on ? resolveInhibitReason(ctx) : undefined);
			return buildStatus(s);
		};
		const setGame = (on: boolean) => {
			if (on) gameModeController.setManual(true);
			else gameModeController.stopActive();
			return buildStatus(getSession());
		};
		return {
			toggle: () => setInhibit(!getSession().idleInhibited),
			on: () => setInhibit(true),
			off: () => setInhibit(false),
			gameModeOn: () => setGame(true),
			gameModeOff: () => setGame(false),
			gameModeToggle: () => setGame(!gameModeController.active),
			status: () => buildStatus(getSession())
		};
	}
};

export default keepAwakeModule;
