/**
 * Idempotent Fresh-Machine Bootstrap (`tools/setup.mjs`).
 *
 * Run via `node tools/cli.mjs setup [--dry-run]` (or `npm run setup`):
 * 1. Bootstraps `~/.config/shell/settings.json` from `presets/desktop.json` if missing.
 * 2. Ensures `~/.config/xdg-desktop-portal/portals.conf` exists for dark-mode/file-chooser/keyring portals.
 * 3. Audits systemd user units (`sauce.service`, `sauce-lock.service`).
 * 4. Checks `/etc/pam.d/sauce` and prints the exact `sudo tee` command if missing (never invokes sudo).
 * 5. Checks active compositor config (Niri or Hyprland) for Sauce include directives.
 */

import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function detectPamBaseService() {
	if (existsSync('/etc/pam.d/system-auth')) return 'system-auth';
	if (existsSync('/etc/pam.d/system-local-login')) return 'system-local-login';
	if (existsSync('/etc/pam.d/common-auth')) return 'common-auth';
	return 'login';
}

function buildPamSnippet(base = detectPamBaseService()) {
	if (base === 'common-auth') {
		return `#%PAM-1.0
@include common-auth
-auth      optional     pam_gnome_keyring.so
@include common-account
@include common-password
@include common-session
-session   optional     pam_gnome_keyring.so auto_start`;
	}
	return `#%PAM-1.0
auth       include      ${base}
-auth      optional     pam_gnome_keyring.so
account    include      ${base}
password   include      ${base}
session    include      ${base}
-session   optional     pam_gnome_keyring.so auto_start`;
}

const DEFAULT_PORTALS_CONF = `[preferred]
default=gnome;gtk;
org.freedesktop.impl.portal.Access=gtk;
org.freedesktop.impl.portal.Notification=gtk;
org.freedesktop.impl.portal.Secret=gnome-keyring;
org.freedesktop.impl.portal.FileChooser=gnome;gtk;
`;

export async function cmdSetup(args = []) {
	const dryRun = args.includes('--dry-run');
	const home = os.homedir();
	const cfgHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');

	console.log(`[sauce setup] ${dryRun ? '(dry-run) ' : ''}Auditing & bootstrapping desktop environment...\n`);

	// 1. Default settings.json
	const settingsPath = path.join(cfgHome, 'shell', 'settings.json');
	const presetPath = path.join(ROOT, 'presets', 'desktop.json');
	if (existsSync(settingsPath)) {
		console.log(`  [ok]   Settings: ${settingsPath}`);
	} else if (existsSync(presetPath)) {
		if (!dryRun) {
			await fs.mkdir(path.dirname(settingsPath), { recursive: true });
			await fs.copyFile(presetPath, settingsPath);
		}
		console.log(`  [init] Created ${settingsPath} from presets/desktop.json`);
	} else {
		console.log(`  [warn] Missing preset at ${presetPath}`);
	}

	// 2. XDG Desktop Portals
	const portalsDir = path.join(cfgHome, 'xdg-desktop-portal');
	const portalsConf = path.join(portalsDir, 'portals.conf');
	const niriPortals = path.join(portalsDir, 'niri-portals.conf');
	if (existsSync(niriPortals) || existsSync(portalsConf)) {
		console.log(`  [ok]   XDG Portals: ${existsSync(niriPortals) ? niriPortals : portalsConf}`);
	} else {
		if (!dryRun) {
			await fs.mkdir(portalsDir, { recursive: true });
			await fs.writeFile(portalsConf, DEFAULT_PORTALS_CONF, 'utf8');
		}
		console.log(`  [init] Created ${portalsConf}`);
	}

	// 3. Systemd user units
	const unitDir = path.join(cfgHome, 'systemd', 'user');
	const sauceUnit = path.join(unitDir, 'sauce.service');
	const lockUnit = path.join(unitDir, 'sauce-lock.service');
	if (existsSync(sauceUnit) && existsSync(lockUnit)) {
		console.log(`  [ok]   Systemd user units installed (${unitDir})`);
	} else {
		console.log(`  [todo] Run 'npm run install-shell' (or 'node tools/cli.mjs install') to install systemd user units`);
	}

	// 4. Compositor config check (Niri / Hyprland)
	const niriCfg = process.env.NIRI_CONFIG || path.join(cfgHome, 'niri', 'config.kdl');
	const hyprCfg = path.join(cfgHome, 'hypr', 'hyprland.conf');
	if (existsSync(niriCfg)) {
		const raw = await fs.readFile(niriCfg, 'utf8');
		const hasTheme = /include\s+(?:optional=true\s+)?"shell\/theme\.kdl"/.test(raw);
		console.log(
			hasTheme
				? `  [ok]   Niri config (${niriCfg}) includes shell/theme.kdl`
				: `  [todo] Add 'include optional=true "shell/theme.kdl"' to ${niriCfg}`
		);
	} else if (existsSync(hyprCfg)) {
		const raw = await fs.readFile(hyprCfg, 'utf8');
		const hasShell = /source\s*=\s*.*shell\/input\.conf/.test(raw);
		console.log(
			hasShell
				? `  [ok]   Hyprland config (${hyprCfg}) sources shell/input.conf`
				: `  [todo] Add 'source = ~/.config/hypr/shell/input.conf' to ${hyprCfg}`
		);
	} else {
		console.log('  [info] No Niri or Hyprland config detected yet');
	}

	// 5. PAM keyring auto-unlock (distro-aware: system-auth / system-local-login / common-auth)
	const pamSnippet = buildPamSnippet();
	if (existsSync('/etc/pam.d/sauce')) {
		const pamRaw = await fs.readFile('/etc/pam.d/sauce', 'utf8').catch(() => '');
		const missingIncludes = [...pamRaw.matchAll(/^\s*(?:auth|account|password|session)\s+(?:include|substack)\s+(\S+)/gm)]
			.map((m) => m[1])
			.filter((svc) => svc && !existsSync(`/etc/pam.d/${svc}`));
		if (missingIncludes.length > 0) {
			console.log(
				`  [warn] /etc/pam.d/sauce references missing PAM service(s): ${[...new Set(missingIncludes)].join(', ')}`
			);
			console.log('         Fix with:');
			console.log(`\n    sudo tee /etc/pam.d/sauce >/dev/null <<'EOF'\n${pamSnippet}\nEOF\n`);
		} else {
			console.log('  [ok]   PAM lockscreen config: /etc/pam.d/sauce');
		}
	} else {
		console.log('  [todo] Optional: install /etc/pam.d/sauce for automatic gnome-keyring unlock:');
		console.log(`\n    sudo tee /etc/pam.d/sauce >/dev/null <<'EOF'\n${pamSnippet}\nEOF\n`);
	}

	// 5b. Clean up deprecated GTK4 prefer-dark-theme setting that triggers libadwaita startup warnings
	const gtk4IniPath = path.join(cfgHome, 'gtk-4.0', 'settings.ini');
	if (existsSync(gtk4IniPath)) {
		const rawIni = await fs.readFile(gtk4IniPath, 'utf8').catch(() => '');
		if (/^\s*gtk-application-prefer-dark-theme\s*=/m.test(rawIni)) {
			if (!dryRun) {
				const cleanedIni = rawIni
					.replace(/^\s*gtk-application-prefer-dark-theme\s*=.*\r?\n?/gm, '')
					.replace(/\n{3,}/g, '\n\n');
				await fs.writeFile(gtk4IniPath, cleanedIni, 'utf8');
			}
			console.log(`  [clean] Removed deprecated gtk-application-prefer-dark-theme from ${gtk4IniPath}`);
		}
	}

	console.log('[sauce setup] Done.');
}
