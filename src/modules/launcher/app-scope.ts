/**
 * Launcher delegates all desktop app, action, and URI spawns to the shared
 * pure-TS `systemd-run --user --scope --collect --slice=app.slice` launcher.
 */

import {
	launchDesktopApp,
	openUriInAppScope as sharedOpenUriInAppScope,
	spawnInAppScope as sharedSpawnInAppScope
} from '../../ui/lib/desktop-launch.ts';

export function spawnInAppScope(
	label: string,
	argv: string | readonly string[],
	cwd?: string | null
): boolean {
	return sharedSpawnInAppScope(label, argv, { cwd });
}

export function launchDesktopAppInScope(
	appId: string,
	appInfo: any,
	files: readonly string[] = []
): boolean {
	return launchDesktopApp({ appId, appInfo, files });
}

export function launchDesktopActionInScope(
	appId: string,
	appInfo: any,
	actionId: string
): boolean {
	return launchDesktopApp({ appId, appInfo, actionId });
}

export function openUriInAppScope(target: string): void {
	sharedOpenUriInAppScope(target);
}
