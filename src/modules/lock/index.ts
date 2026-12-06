/**
 * Standalone Hardened Lockscreen Module (`src/modules/lock/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Security invariant: IPC exposes ONLY `lock`, `demo`, `status` — NEVER `unlock` or `forceReset`!
 */

import { env } from '#sys/desktop';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import type { AuthContract } from './auth-types.ts';
import { lockController } from './controller.svelte.ts';
import { checkPamService, createPamFprintAuth } from './pam-fprint.svelte.ts';

export type {
	AuthContract,
	AuthService,
	AuthUserInfo,
	FingerprintStatus,
	FingerprintStatusEvent
} from './auth-types.ts';
export { checkPamService, createPamFprintAuth } from './pam-fprint.svelte.ts';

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
				label: 'Lock Screen, PAM & Greeter',
				description: 'Session lockscreen, PAM authentication, fingerprint unlock, and boot greeter',
				icon: 'shield_lock',
				order: 10
			}
		],
		groups: [
			{
				id: 'pam-auth',
				page: 'security-privacy/screen-security',
				title: 'PAM & Biometric Authentication',
				order: 10,
				fields: [
					owned.text('pamService', 'sauce', {
						label: 'PAM Service Name',
						description: 'PAM stack in /etc/pam.d/ used for password verification (defaults to sauce -> login)',
						icon: 'key',
						placeholder: 'sauce',
						keywords: ['pam', 'auth', 'password', 'service', 'security', 'lock']
					}),
					owned.toggle('fingerprint', true, {
						label: 'Fingerprint Unlock (fprintd)',
						description: 'Allow unlocking the session in parallel with biometric fingerprint verification',
						icon: 'fingerprint',
						keywords: ['lock', 'fingerprint', 'biometric', 'fprintd', 'auth']
					})
				]
			},
			{
				id: 'lock-screen',
				page: 'security-privacy/screen-security',
				title: 'Lock Screen Display',
				order: 20,
				fields: [
					owned.toggle('showClock', true, {
						label: 'Show Clock',
						description: 'Display the large time and date header on the lock screen',
						icon: 'schedule',
						keywords: ['lock', 'clock', 'time', 'date']
					}),
					owned.toggle('showAvatar', true, {
						label: 'Show User Avatar',
						description: 'Display your profile photo above the authentication prompt',
						icon: 'account_circle',
						keywords: ['lock', 'avatar', 'profile', 'user', 'photo']
					}),
					owned.toggle('showMedia', true, {
						label: 'Show Media Controls',
						description: 'Display active MPRIS playback controls on the lock screen',
						icon: 'music_note',
						keywords: ['lock', 'media', 'music', 'mpris', 'playback']
					}),
					owned.toggle('showSsid', false, {
						label: 'Show Wi-Fi Network Name',
						description: 'Display the connected Wi-Fi SSID in the lock screen status bar',
						icon: 'wifi',
						keywords: ['lock', 'wifi', 'ssid', 'network', 'privacy']
					}),
					owned.toggle('showPowerActions', true, {
						label: 'Show Power Actions',
						description: 'Allow suspend, reboot, and power off actions from the lock screen',
						icon: 'power_settings_new',
						keywords: ['lock', 'power', 'suspend', 'reboot', 'shutdown']
					})
				]
			}
		]
	}),

	async start(ctx: ModuleContext) {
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
