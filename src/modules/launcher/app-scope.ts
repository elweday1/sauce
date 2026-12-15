/**
 * Launcher delegates all desktop app, action, and URI spawns to the shared
 * pure-TS `systemd-run --user --scope --collect --slice=app.slice` launcher.
 */

import {
	launchDesktopApp,
	openUriInAppScope as sharedOpenUriInAppScope,
	spawnInAppScope as sharedSpawnInAppScope
} from '#ui/lib/desktop-launch.ts';

export function parseCommandArgv(cmd: string | readonly string[]): string[] {
	if (Array.isArray(cmd)) {
		return cmd.map((part) => String(part ?? '').trim()).filter(Boolean);
	}
	const src = String(cmd ?? '').trim();
	if (!src) return [];

	const argv: string[] = [];
	let current = '';
	let inToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < src.length; i++) {
		const ch = src[i];
		if (escaped) {
			current += ch;
			escaped = false;
			inToken = true;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				current += ch;
			}
			inToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				quote = null;
			} else {
				current += ch;
			}
			inToken = true;
			continue;
		}
		if (ch === '\\') {
			escaped = true;
			inToken = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inToken) {
				argv.push(current);
				current = '';
				inToken = false;
			}
			continue;
		}
		current += ch;
		inToken = true;
	}

	if (escaped) {
		current += '\\';
	}
	if (inToken || current.length > 0) {
		argv.push(current);
	}
	return argv;
}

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
