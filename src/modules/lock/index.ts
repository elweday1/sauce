/**
 * Standalone Hardened Lockscreen Module (`src/modules/lock/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Security invariant: IPC exposes ONLY `lock`, `demo`, `status` — NEVER `unlock` or `forceReset`!
 */

import { env } from '#sys/desktop';
import { existsSync, remove } from '#sys/fs';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import type { AuthContract } from './auth-types.ts';
import { lockController } from './controller.svelte.ts';
import { checkPamService, createPamFprintAuth } from './pam-fprint.svelte.ts';
import { lockHost, type LockSessionProvider, type LockWidgetSlot, type LockWidgetSpec } from './widget-host.svelte.ts';

export type {
	AuthContract,
	AuthService,
	AuthUserInfo,
	FingerprintStatus,
	FingerprintStatusEvent
} from './auth-types.ts';
export { checkPamService, createPamFprintAuth } from './pam-fprint.svelte.ts';
export {
	lockHost,
	type LockSessionProvider,
	type LockWidgetSlot,
	type LockWidgetSpec
} from './widget-host.svelte.ts';

export const lockModule: ModuleBehavior = {
	check: checkPamService,

	surfaces: {
		overlay: () => import('./LockOverlay.svelte')
	},

	style: () => import('#ui').then((m) => m.authScreenCss),

	settings: defineSettings({
		moduleId: 'lock',
		page: 'security-privacy/screen-security',
		pages: [
			{
				id: 'security-privacy/screen-security',
				category: 'security-privacy',
				label: 'Lock Screen & Login',
				description: 'Lock screen appearance, password (PAM) and fingerprint unlock, and the boot login screen (greeter)',
				icon: 'shield_lock',
				order: 10,
				keywords: [
					'lock',
					'lock screen',
					'lockscreen',
					'screen lock',
					'password',
					'pam',
					'fingerprint',
					'fprintd',
					'greeter',
					'greetd',
					'login',
					'security'
				],
				relatedPages: ['hardware/power', 'security-privacy/accounts', 'security-privacy/privacy', 'look-and-feel/wallpaper']
			}
		],
		groups: [
			{
				id: 'pam-auth',
				page: 'security-privacy/screen-security',
				title: 'Unlock Methods',
				description: 'How you prove who you are on the lock screen. Changes apply the next time the screen locks',
				order: 10,
				fields: [
					owned.text('pamService', 'sauce', {
						label: 'PAM Service Name',
						description: 'PAM stack in /etc/pam.d/ used to verify your password (falls back to the system login stack if missing)',
						icon: 'key',
						placeholder: 'sauce',
						advanced: true,
						keywords: ['pam', 'auth', 'password', 'service', 'security', 'lock', 'login', 'authentication', 'unlock', '/etc/pam.d']
					}),
					owned.toggle('fingerprint', true, {
						label: 'Fingerprint Unlock (fprintd)',
						description: 'Allow unlocking by fingerprint in parallel with the password prompt (requires enrolled fingers in fprintd)',
						icon: 'fingerprint',
						keywords: ['lock', 'fingerprint', 'biometric', 'fprintd', 'auth', 'finger', 'unlock', 'touch id']
					})
				]
			},
			{
				id: 'lock-screen',
				page: 'security-privacy/screen-security',
				title: 'Lock Screen Contents',
				description: 'What is visible while the session is locked (visible to anyone at your desk)',
				order: 20,
				fields: [
					owned.toggle('showClock', true, {
						label: 'Show Clock',
						description: 'Display the large time and date header on the lock screen',
						icon: 'schedule',
						keywords: ['lock', 'clock', 'time', 'date', 'lock screen', 'privacy']
					}),
					owned.toggle('showAvatar', true, {
						label: 'Show User Avatar',
						description: 'Display your profile photo above the authentication prompt',
						icon: 'account_circle',
						keywords: ['lock', 'avatar', 'profile', 'user', 'photo', 'picture', 'lock screen']
					}),
					owned.toggle('showMedia', true, {
						label: 'Show Media Controls',
						description: 'Display active MPRIS playback controls on the lock screen',
						icon: 'music_note',
						keywords: ['lock', 'media', 'music', 'mpris', 'playback', 'player', 'now playing', 'lock screen']
					}),
					owned.toggle('showSsid', false, {
						label: 'Show Wi-Fi Network Name',
						description: 'Display the connected Wi-Fi network name on the lock screen (off by default for privacy)',
						icon: 'wifi',
						keywords: ['lock', 'wifi', 'ssid', 'network', 'privacy', 'network name', 'lock screen']
					}),
					owned.toggle('showPowerActions', true, {
						label: 'Show Power Actions',
						description: 'Allow suspend, reboot, and power off actions from the lock screen',
						icon: 'power_settings_new',
						keywords: ['lock', 'power', 'suspend', 'reboot', 'shutdown', 'restart', 'power off', 'lock screen']
					}),
					owned.slider('lockDpmsTimeout', 30, {
						label: 'Turn Off Display While Locked',
						description: 'Seconds of inactivity on the lock screen before fading displays off (0 to disable)',
						icon: 'desktop_access_disabled',
						min: 0,
						max: 300,
						step: 5,
						unit: 's',
						keywords: ['lock', 'dpms', 'display off', 'screen off', 'timeout', 'idle', 'power']
					})
				]
			}
		]
	}),

	async start(ctx: ModuleContext) {
		ctx.provide('session-lock', lockHost);

		const isGreeterBoot =
			env.get('SHELL_GREETER') === '1' || env.get('SHELL_GREETER_DEMO') === '1';
		if (isGreeterBoot) {
			// In greeter mode, `lock` acts purely as the UI & widget host; `greeter` drives auth via `lockHost`.
			return () => {};
		}

		const overrideAuth = ctx.useOptional<AuthContract>('auth');
		const ownedAuth = overrideAuth ? null : createPamFprintAuth(ctx);
		if (ownedAuth) {
			try {
				await ownedAuth.start();
			} catch (err) {
				await ownedAuth.stop();
				throw err;
			}
		}

		const auth = overrideAuth ?? ownedAuth;
		const unbind = lockController.bindContext(ctx, auth);

		if (env.get('SHELL_LOCK_DEMO') === '1') {
			lockController.openDemo();
		} else {
			const runtimeDir = env.get('XDG_RUNTIME_DIR')?.trim();
			const bootSentinel = runtimeDir ? `${runtimeDir}/sauce-lock-on-boot` : '';
			if (bootSentinel && existsSync(bootSentinel)) {
				void remove(bootSentinel).catch(() => {});
				lockController.lock();
			}
		}

		return async () => {
			unbind();
			if (ownedAuth) {
				await ownedAuth.stop();
			}
		};
	},

	ipc() {
		return {
			lock(arg?: string) {
				if (arg === 'dpms' || arg === 'off') {
					lockController.lockAndOutputsOff();
				} else {
					lockController.lock();
				}
				return {
					mode: lockController.mode,
					secure: lockController.secure
				};
			},

			demo(arg?: string) {
				if (arg === 'off' || arg === 'close' || (arg === undefined && lockController.isPreview)) {
					lockController.closeDemo();
				} else {
					lockController.openDemo();
				}
				return {
					mode: lockController.mode,
					preview: lockController.isPreview
				};
			},

			status() {
				return {
					active: lockController.isActive,
					mode: lockController.mode,
					secure: lockController.secure,
					monitorCount: lockController.monitors.length,
					activeMonitor: lockController.activeMonitorKey
				};
			}
		};
	}
};

export default lockModule;
