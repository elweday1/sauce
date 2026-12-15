/**
 * Auto Game Mode controller folded into `keep-awake` (`src/modules/applets/keep-awake/game-mode.svelte.ts`).
 *
 * Pure event-bus integration (zero `compositor` or `hardware` capability coupling):
 * - Subscribes to retained `wm:state` (`isFullscreen`) and `hardware:power-profiles` (`active`, `available`).
 * - Emits retained `idle-inhibit` and `activity` handles, plus `hardware:set-power-profile` intents.
 */

import type { EventEmitter, EventHandle, ModuleContext } from '#host';
import type { NotificationsContract } from './deps.types.ts';

export interface GameModeOptions {
	autoFullscreen?: boolean;
	inhibitIdle?: boolean;
	suppressNotifications?: boolean;
	boostPowerProfile?: boolean;
}

export interface GameModeHostConfig {
	reason?: string;
	gameMode?: GameModeOptions;
	[key: string]: unknown;
}

interface WmStateSnap {
	isFullscreen?: boolean;
}

interface PowerProfilesSnap {
	active?: string;
	available?: readonly string[];
}

const DEFAULT_POWER_PROFILES: PowerProfilesSnap = { active: 'balanced', available: [] };

class GameModeController {
	active = $state(false);
	manual = $state(false);
	fullscreenTriggered = $state(false);

	#ctx: ModuleContext<GameModeHostConfig> | null = null;
	#stopFn: (() => void) | null = null;
	#emitIdle: EventEmitter | null = null;
	#emitActivity: EventEmitter | null = null;
	#emitToast: EventEmitter | null = null;
	#idleHandle: EventHandle | null = null;
	#activityHandle: EventHandle | null = null;
	#savedDnd: boolean | null = null;
	#savedProfile: string | null = null;
	#isFullscreen = false;
	#suppressedFullscreen = false;
	#powerProfiles: PowerProfilesSnap = DEFAULT_POWER_PROFILES;

	#opts(): Required<GameModeOptions> {
		const cfg = (this.#ctx?.config ?? {}) as Record<string, unknown>;
		const nestedRaw =
			cfg.gameMode && typeof cfg.gameMode === 'object' && !Array.isArray(cfg.gameMode)
				? cfg.gameMode
				: cfg['game-mode'] && typeof cfg['game-mode'] === 'object' && !Array.isArray(cfg['game-mode'])
					? cfg['game-mode']
					: null;
		const nested = (nestedRaw ?? {}) as Record<string, unknown>;
		const pick = <K extends keyof GameModeOptions>(
			key: K,
			kebabKey: string,
			fallback: boolean
		): boolean => {
			// Primary: nested `ctx.config.gameMode.<key>` (written by `host.setSetting` dot-path and settings.json).
			const fromNested = nested[key] ?? nested[kebabKey];
			if (fromNested !== undefined) return Boolean(fromNested);
			// Compatibility fallback: legacy flat dotted keys (`gameMode.<key>`).
			const fromFlat = cfg[`gameMode.${key}`] ?? cfg[`gameMode.${kebabKey}`];
			if (fromFlat !== undefined) return Boolean(fromFlat);
			return fallback;
		};
		return {
			autoFullscreen: pick('autoFullscreen', 'auto-fullscreen', false),
			inhibitIdle: pick('inhibitIdle', 'inhibit-idle', true),
			suppressNotifications: pick('suppressNotifications', 'suppress-notifications', true),
			boostPowerProfile: pick('boostPowerProfile', 'boost-power-profile', true)
		};
	}

	start(ctx: ModuleContext<GameModeHostConfig>): () => void {
		this.#stopFn?.();
		this.#ctx = ctx;
		this.#emitIdle =
			ctx.register?.('idle-inhibit', {
				id: 'game-mode-idle',
				label: 'Game Mode',
				icon: 'sports_esports',
				retain: true,
				singleton: true
			}) ?? null;
		this.#emitActivity =
			ctx.register?.('activity', {
				id: 'game-mode',
				label: 'Game Mode',
				icon: 'sports_esports',
				retain: true,
				singleton: true
			}) ?? null;
		this.#emitToast =
			ctx.register?.('toast', {
				id: 'game-mode-toast',
				label: 'Game Mode',
				icon: 'sports_esports',
				singleton: true
			}) ?? null;

		const isSelfSetting = (ev: { moduleId?: string } | null | undefined): boolean =>
			!ev?.moduleId ||
			ev.moduleId === ctx.id ||
			ev.moduleId === 'keep-awake' ||
			ev.moduleId === 'applets/keep-awake';

		const unsubSettings = ctx.on('host:setting-changed', (ev) => {
			if (isSelfSetting(ev)) {
				this.reapplyConfig();
			}
		});
		const unsubConfigApplied = ctx.on('host:config-applied', () => {
			this.reapplyConfig();
		});

		let wmUpdateUnsub: (() => void) | null = null;
		let wmDisposeUnsub: (() => void) | null = null;
		let activeWmHandle: EventHandle<Record<string, unknown>> | null = null;
		const clearWmListeners = () => {
			wmUpdateUnsub?.();
			wmUpdateUnsub = null;
			wmDisposeUnsub?.();
			wmDisposeUnsub = null;
			activeWmHandle = null;
		};

		const unsubWm = ctx.on<WmStateSnap>('wm:state', (data, ev) => {
			clearWmListeners();
			activeWmHandle = ev;
			const apply = (snap: WmStateSnap) => {
				if (activeWmHandle !== ev) return;
				const nextFs = Boolean(snap?.isFullscreen);
				if (!nextFs) {
					this.#suppressedFullscreen = false;
				}
				this.#isFullscreen = nextFs;
				this.fullscreenTriggered =
					this.#opts().autoFullscreen && this.#isFullscreen && !this.#suppressedFullscreen;
				this.#sync(false);
			};
			apply(data);
			wmUpdateUnsub = ev.onUpdate(apply);
			wmDisposeUnsub = ev.onDispose(() => {
				if (activeWmHandle !== ev) return;
				clearWmListeners();
				this.#isFullscreen = false;
				this.#suppressedFullscreen = false;
				this.fullscreenTriggered = false;
				this.#sync(false);
			});
		});

		let ppUpdateUnsub: (() => void) | null = null;
		let ppDisposeUnsub: (() => void) | null = null;
		let activePpHandle: EventHandle<Record<string, unknown>> | null = null;
		const clearPpListeners = () => {
			ppUpdateUnsub?.();
			ppUpdateUnsub = null;
			ppDisposeUnsub?.();
			ppDisposeUnsub = null;
			activePpHandle = null;
		};

		const unsubPp = ctx.on<PowerProfilesSnap>('hardware:power-profiles', (data, ev) => {
			clearPpListeners();
			activePpHandle = ev;
			this.#powerProfiles = data ?? DEFAULT_POWER_PROFILES;
			if (this.active) {
				this.#syncActiveEffects(this.#opts());
			}
			ppUpdateUnsub = ev.onUpdate((next) => {
				if (activePpHandle !== ev) return;
				this.#powerProfiles = next ?? DEFAULT_POWER_PROFILES;
			});
			ppDisposeUnsub = ev.onDispose(() => {
				if (activePpHandle !== ev) return;
				clearPpListeners();
				this.#powerProfiles = DEFAULT_POWER_PROFILES;
			});
		});

		let stopped = false;
		const stop = () => {
			if (stopped) return;
			stopped = true;
			unsubSettings();
			unsubConfigApplied();
			unsubWm();
			unsubPp();
			clearWmListeners();
			clearPpListeners();
			this.manual = false;
			this.fullscreenTriggered = false;
			this.#suppressedFullscreen = false;
			this.#isFullscreen = false;
			this.#powerProfiles = DEFAULT_POWER_PROFILES;
			this.#deactivate(true);
			this.#emitIdle = null;
			this.#emitActivity = null;
			this.#emitToast = null;
			if (this.#stopFn === stop) this.#stopFn = null;
			if (this.#ctx === ctx) this.#ctx = null;
		};
		this.#stopFn = stop;
		return stop;
	}

	setManual(enabled: boolean): void {
		if (enabled) {
			this.#suppressedFullscreen = false;
		}
		this.manual = enabled;
		this.#sync(true);
	}

	/** Stops Game Mode immediately, suppressing auto-fullscreen until the window exits fullscreen. */
	stopActive(): void {
		this.manual = false;
		if (this.#isFullscreen && this.fullscreenTriggered) {
			this.#suppressedFullscreen = true;
			this.fullscreenTriggered = false;
		}
		this.#sync(true);
	}

	toggleManual(): boolean {
		this.setManual(!this.manual);
		return this.active;
	}

	reapplyConfig(): void {
		if (!this.#ctx) return;
		const opts = this.#opts();
		this.fullscreenTriggered =
			opts.autoFullscreen && this.#isFullscreen && !this.#suppressedFullscreen;
		const wasActive = this.active;
		this.#sync(false);
		if (wasActive && this.active) {
			this.#syncActiveEffects(opts);
		}
	}

	#sync(announce: boolean): void {
		const shouldBeActive = this.manual || this.fullscreenTriggered;
		if (shouldBeActive && !this.active) {
			this.#activate(announce);
		} else if (!shouldBeActive && this.active) {
			this.#deactivate(!announce);
		} else if (this.active && this.#activityHandle) {
			this.#activityHandle.emit({ subtext: this.manual ? 'Manual' : 'Fullscreen' });
		}
	}

	#syncActiveEffects(opts: Required<GameModeOptions>): void {
		if (opts.inhibitIdle) {
			if (!this.#idleHandle && this.#emitIdle) {
				this.#idleHandle = this.#emitIdle({ reason: 'Game Mode active' });
			}
		} else if (this.#idleHandle) {
			this.#idleHandle.dispose('done');
			this.#idleHandle = null;
		}

		if (opts.suppressNotifications) {
			if (this.#savedDnd === null) {
				const notif = this.#ctx?.useOptional<NotificationsContract>('notifications');
				if (notif && !notif.dnd) {
					this.#savedDnd = false;
					void notif.setDnd(true).catch((err) => {
						if (this.#savedDnd === false) this.#savedDnd = null;
						console.warn('[keep-awake] Failed to enable Do Not Disturb:', err);
					});
				}
			}
		} else {
			this.#restoreDnd();
		}

		if (opts.boostPowerProfile) {
			if (this.#savedProfile === null) {
				const profs = this.#powerProfiles;
				if (
					profs.available?.includes('performance') &&
					profs.active &&
					profs.active !== 'performance'
				) {
					this.#savedProfile = profs.active;
					this.#ctx?.emit('hardware:set-power-profile', { profile: 'performance' });
				}
			}
		} else {
			this.#restorePowerProfile();
		}
	}

	#restoreDnd(): void {
		if (this.#savedDnd === null) return;
		const prev = this.#savedDnd;
		this.#savedDnd = null;
		const notif = this.#ctx?.useOptional<NotificationsContract>('notifications');
		if (notif) {
			void notif.setDnd(prev).catch((err) => {
				console.warn('[keep-awake] Failed to restore Do Not Disturb:', err);
			});
		}
	}

	#restorePowerProfile(): void {
		if (this.#savedProfile === null) return;
		const prev = this.#savedProfile;
		this.#savedProfile = null;
		this.#ctx?.emit('hardware:set-power-profile', { profile: prev });
	}

	#activate(announce: boolean): void {
		if (this.active) return;
		this.active = true;
		const opts = this.#opts();

		if (this.#emitActivity) {
			this.#activityHandle = this.#emitActivity({
				priority: 45,
				icon: 'sports_esports',
				text: 'Game Mode',
				subtext: this.manual ? 'Manual' : 'Fullscreen',
				tone: 'accent',
				onStop: () => this.stopActive()
			});
		}

		this.#syncActiveEffects(opts);

		if (announce) {
			const effects: string[] = [];
			if (this.#idleHandle) effects.push('idle sleep paused');
			if (this.#savedDnd !== null) effects.push('notifications muted');
			if (this.#savedProfile !== null) effects.push('performance boosted');
			const body =
				effects.length > 0
					? `${effects[0].charAt(0).toUpperCase()}${effects[0].slice(1)}${effects.length > 1 ? `, ${effects.slice(1).join(', ')}` : ''}.`
					: 'Game Mode enabled.';
			this.#emitToast?.({
				kind: 'feedback',
				level: 'info',
				icon: 'sports_esports',
				title: 'Game Mode On',
				body,
				durationMs: 2400
			});
		}
	}

	#deactivate(silent: boolean): void {
		if (!this.active) return;
		this.active = false;

		this.#idleHandle?.dispose('done');
		this.#idleHandle = null;
		this.#activityHandle?.dispose('done');
		this.#activityHandle = null;

		const restoredDnd = this.#savedDnd !== null;
		const restoredProfile = this.#savedProfile !== null;
		this.#restoreDnd();
		this.#restorePowerProfile();

		if (!silent) {
			const body =
				restoredDnd || restoredProfile
					? 'Normal power and notification settings restored.'
					: 'Game Mode disabled.';
			this.#emitToast?.({
				kind: 'feedback',
				level: 'info',
				icon: 'sports_esports',
				title: 'Game Mode Off',
				body,
				durationMs: 2000
			});
		}
	}
}

export const gameModeController = new GameModeController();
