/**
 * Standalone Hardened Lockscreen Module (`src/modules/lock/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Security invariant: IPC exposes ONLY `lock`, `demo`, `status` — NEVER `unlock` or `forceReset`!
 */

import { getGI } from '#gtk';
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

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'lock',
		page: 'security-privacy/screen-security',
		groups: [
			{
				id: 'lock-screen',
				page: 'security-privacy/screen-security',
				title: 'Lock Screen & Authentication',
				order: 10,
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
					owned.toggle('fingerprint', true, {
						label: 'Fingerprint Unlock',
						description: 'Allow unlocking the session with fprintd biometric verification',
						icon: 'fingerprint',
						keywords: ['lock', 'fingerprint', 'biometric', 'fprintd', 'auth']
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

		if (String(getGI('GLib', '2.0')?.getenv?.('SHELL_LOCK_DEMO') ?? '') === '1') {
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
