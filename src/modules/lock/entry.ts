/**
 * Self-Contained Isolated `ext-session-lock-v1` Lockscreen Entrypoint (`src/modules/lock/entry.ts`).
 *
 * Crash-isolated from the desktop bar/overlays: registers the lazy built-in module catalog
 * and boots strictly `--only lock` (loading only `lock` and its optional service enhancements).
 */

import { bootShellHost } from '../../host/boot.ts';
import { registerBuiltinModules } from '#modules/catalog';

void bootShellHost({
	applicationId: 'dev.shell.Lock',
	socketName: 'shell-lock',
	enableIpc: true,
	// Hard security invariant: never expose host.disable/enable/reload or config mutations on shell-lock.sock
	allowedIpcEndpoints: {
		host: ['status', 'modules', 'doctor', 'check'],
		lock: ['lock', 'status']
	},
	forceCliArgs: ['--only', 'lock'],
	registerLoaders(loader) {
		registerBuiltinModules(loader);
	}
});
