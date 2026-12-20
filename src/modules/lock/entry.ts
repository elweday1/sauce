/**
 * Self-Contained Isolated `ext-session-lock-v1` Lockscreen Entrypoint (`src/modules/lock/entry.ts`).
 *
 * Crash-isolated from the desktop bar/overlays: discovers modules via shared module roots
 * and boots strictly `--only lock` (loading only `lock` and its optional service enhancements).
 */

import { env } from '#sys/desktop';
import { bootShellHost } from '../../host/boot.ts';

const isDemo = env.get('SHELL_LOCK_DEMO') === '1';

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
	// Never load notifications, audio, bluetooth, browser, or auto-rotate in the isolated lock process:
	// notifications claims the singleton org.freedesktop.Notifications bus name and mounts a
	// duplicate shell-osd surface, audio spawns duplicate PipeWire/pw-privacy native daemons,
	// browser is an unnecessary optional dependency pulled in by compositor/media,
	// and auto-rotate spawns a duplicate tablet-switch helper & sensor watcher. In demo mode also
	// skip logind-idle so preview never acquires a systemd-logind sleep inhibitor.
	forceCliArgs: [
		'--only',
		'lock',
		'--without',
		isDemo
			? 'notifications,audio,bluetooth,browser,auto-rotate,logind-idle'
			: 'notifications,audio,bluetooth,browser,auto-rotate'
	]
});
