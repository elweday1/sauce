import { paths } from '#sys/desktop';
import { existsSync, writeTextSync } from '#sys/fs';
import { which } from '#sys/process';
import type { BrowserAppManifest } from './types.ts';

function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, '0');
}

function sanitizeDesktopString(raw: string): string {
	return raw.replace(/[\r\n\t]+/g, ' ').trim();
}

function escapeDesktopExecArg(arg: string): string {
	const clean = arg.replace(/[\r\n\0]+/g, '');
	const escaped = clean
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.replace(/\$/g, '\\$')
		.replace(/`/g, '\\`')
		.replace(/%/g, '%%');
	return `"${escaped}"`;
}

function computeStartupWmClass(manifest: BrowserAppManifest): string {
	let host = manifest.hostname || '';
	if (!host) {
		try {
			host = new URL(manifest.startUrl || manifest.origin).hostname;
		} catch {
			host = '';
		}
	}
	const cleanHost = host.replace(/[^a-zA-Z0-9._-]/g, '');
	return cleanHost ? `chrome-${cleanHost}__-Default` : '';
}

/**
 * Resolves the bridge executable path used by `.desktop` Exec lines for opening web app windows.
 */
export function resolveBridgeBinaryPath(explicitPath?: string): string {
	const explicit = explicitPath?.trim();
	if (explicit) return explicit;
	const localBin = paths.join(paths.home(), '.local', 'bin', 'sauce-browser-bridge');
	if (existsSync(localBin)) return localBin;
	return which('sauce-browser-bridge') ?? localBin;
}

/**
 * Returns the canonical FreeDesktop `.desktop` filename for a Web App manifest origin.
 */
export function webappDesktopIdForOrigin(origin: string): string {
	const trimmed = origin.trim().replace(/\/+$/, '');
	let host: string;
	try {
		host = new URL(trimmed).hostname;
	} catch {
		host = trimmed.replace(/^https?:\/\//i, '').split('/')[0] ?? '';
	}
	const slug =
		host
			.toLowerCase()
			.replace(/^www\./, '')
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 32) || 'webapp';
	const hash = fnv1aHex(trimmed.toLowerCase());
	return `sauce-webapp-${slug}-${hash}.desktop`;
}

/**
 * Formats a standard XDG `.desktop` entry (including `[Desktop Action shortcut-N]`) for a Web App manifest.
 */
export function formatWebAppDesktopEntry(
	manifest: BrowserAppManifest,
	bridgeBinPath?: string
): string {
	const bin = resolveBridgeBinaryPath(bridgeBinPath);
	const appName = sanitizeDesktopString(
		manifest.shortName || manifest.name || manifest.hostname || 'Web App'
	);
	const comment = sanitizeDesktopString(manifest.description || `${appName} Web App`);
	const targetUrl = manifest.startUrl || manifest.origin;
	const rawIconPath = manifest.iconPath?.trim() || '';
	const iconVal =
		rawIconPath && existsSync(rawIconPath)
			? sanitizeDesktopString(rawIconPath)
			: 'applications-internet';
	const wmClass = computeStartupWmClass(manifest);

	const shortcuts = (Array.isArray(manifest.shortcuts) ? manifest.shortcuts : [])
		.filter((s) => Boolean(s.url?.trim()))
		.slice(0, 6);
	const actionIds = shortcuts.map((_, i) => `shortcut-${i}`);

	const lines: string[] = [
		'[Desktop Entry]',
		'Version=1.0',
		'Type=Application',
		`Name=${appName}`,
		`Comment=${comment}`,
		`Exec=${escapeDesktopExecArg(bin)} --open-app ${escapeDesktopExecArg(targetUrl)}`,
		`Icon=${iconVal}`,
		'Terminal=false',
		'Categories=Network;WebBrowser;',
		'StartupNotify=true'
	];
	if (wmClass) {
		lines.push(`StartupWMClass=${wmClass}`);
	}
	if (actionIds.length > 0) {
		lines.push(`Actions=${actionIds.join(';')};`);
		for (let i = 0; i < shortcuts.length; i++) {
			const sc = shortcuts[i]!;
			const scName = sanitizeDesktopString(sc.name || sc.shortName || `Shortcut ${i + 1}`);
			const scIcon =
				sc.iconPath && existsSync(sc.iconPath) ? sanitizeDesktopString(sc.iconPath) : iconVal;
			lines.push(
				'',
				`[Desktop Action ${actionIds[i]}]`,
				`Name=${scName}`,
				`Exec=${escapeDesktopExecArg(bin)} --open-app ${escapeDesktopExecArg(sc.url)}`,
				`Icon=${scIcon}`
			);
		}
	}

	return `${lines.join('\n')}\n`;
}

export interface EnsureWebAppDesktopOptions {
	readonly applicationsDir?: string;
	readonly bridgeBinPath?: string;
}

/**
 * Writes (or refreshes) `~/.local/share/applications/sauce-webapp-*.desktop` for `manifest` and returns its desktop ID.
 */
export function ensureWebAppDesktopEntry(
	manifest: BrowserAppManifest,
	opts?: EnsureWebAppDesktopOptions
): string | null {
	const targetUrl = (manifest.startUrl || manifest.origin || '').trim();
	let parsed: URL;
	try {
		parsed = new URL(targetUrl);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
	const origin = (manifest.origin || parsed.origin).trim();
	const desktopId = webappDesktopIdForOrigin(origin || targetUrl);
	const appsDir = opts?.applicationsDir?.trim() || paths.data('applications');
	const filePath = paths.join(appsDir, desktopId);
	const content = formatWebAppDesktopEntry(manifest, opts?.bridgeBinPath);
	try {
		writeTextSync(filePath, content, { mkdir: true, atomic: true });
		return desktopId;
	} catch {
		return null;
	}
}
