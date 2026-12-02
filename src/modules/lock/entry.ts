/**
 * Self-Contained Isolated `ext-session-lock-v1` Lockscreen Entrypoint (`src/modules/lock/entry.ts`).
 *
 * Crash-isolated from the desktop bar/overlays: registers the lazy built-in module catalog
 * and boots strictly `--only lock` (loading only `lock` and its optional service enhancements).
 */

import GLib from 'gi://GLib?version=2.0';
import { bootShellHost } from '../../host/boot.ts';
import { registerBuiltinModules } from '#modules/catalog';

const isDemo = GLib.getenv('SHELL_LOCK_DEMO') === '1';

void bootShellHost({
	applicationId: isDemo ? 'dev.shell.LockDemo' : 'dev.shell.Lock',
	...(isDemo
		? { enableIpc: false }
		: {
				socketName: 'shell-lock',
				enableIpc: true,
				// Hard security invariant: never expose host.disable/enable/reload or config mutations on shell-lock.sock
				allowedIpcEndpoints: {
					host: ['status', 'modules', 'doctor', 'check'],
					lock: ['lock', 'status']
				}
			}),
	// Never load notifications-daemon in the isolated lock process: it claims the singleton
	// org.freedesktop.Notifications bus name and would hijack notifications from sauce.service
	// (and transitively spawn pipewire). In demo mode also skip logind-idle so preview never
	// acquires a systemd-logind sleep inhibitor.
	forceCliArgs: [
		'--only',
		'lock',
		'--without',
		isDemo
			? 'notifications-daemon,pipewire,bluez,logind-idle'
			: 'notifications-daemon,pipewire,bluez'
	],
	registerLoaders(loader) {
		registerBuiltinModules(loader);
	}
});
