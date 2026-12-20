/**
 * User Installation & Uninstallation (`tools/install.mjs`).
 *
 * Installs the single compiled native C11 CLI (`dist/sauce`) to `~/.local/bin/sauce`,
 * cleans up legacy split symlinks, copies presets, compositor configs, and systemd user units.
 * Never hardcodes optional modules like `greeter` — users opt in via `sauce module setup <id>`.
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './manifest.mjs';
import { cmdBuild } from './build.mjs';

function commandExists(cmd) {
	return spawnSync('which', [cmd], { stdio: 'ignore' }).status === 0;
}

export async function cmdInstall(args = []) {
	const noBuild = args.includes('--no-build');
	const coreOnly = args.includes('--core');
	if (!noBuild) {
		console.log('[sauce] Building code-split bundles & native C targets...');
		await cmdBuild([]);
	}

	const binSrc = path.join(ROOT, 'dist', 'sauce');
	if (!fsSync.existsSync(binSrc)) {
		throw new Error(`[sauce] Compiled binary missing (${binSrc}). Run 'sauce build' first.`);
	}

	const home = os.homedir();
	const dataHome = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
	const cfgHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
	const localBin = path.join(home, '.local', 'bin');
	const userDataModules = path.join(dataHome, 'sauce', 'modules');
	const dirs = [
		localBin,
		path.join(cfgHome, 'systemd', 'user'),
		path.join(cfgHome, 'shell', 'themes'),
		path.join(cfgHome, 'shell', 'modules'),
		path.join(cfgHome, 'shell', 'native'),
		path.join(cfgHome, 'shell', 'presets'),
		path.join(cfgHome, 'shell', 'compositors'),
		userDataModules
	];
	for (const d of dirs) {
		await fs.mkdir(d, { recursive: true });
	}

	const distModulesDir = path.join(ROOT, 'dist', 'modules');
	let installedModules = false;
	if (!coreOnly && fsSync.existsSync(distModulesDir)) {
		await fs.cp(distModulesDir, userDataModules, {
			recursive: true,
			force: true,
			preserveTimestamps: true
		});
		installedModules = true;
	}

	const binDst = path.join(localBin, 'sauce');
	await fs.chmod(binSrc, 0o755);
	await fs.rm(binDst, { force: true });
	await fs.symlink(binSrc, binDst);

	const sessionSrc = path.join(ROOT, 'packaging', 'sauce-session');
	let installedSessionWrapper = false;
	if (fsSync.existsSync(sessionSrc)) {
		const sessionDst = path.join(localBin, 'sauce-session');
		await fs.chmod(sessionSrc, 0o755);
		await fs.rm(sessionDst, { force: true });
		await fs.symlink(sessionSrc, sessionDst);
		installedSessionWrapper = true;
	}

	const vicinaeShimSrc = path.join(ROOT, 'packaging', 'vicinae');
	let installedVicinaeShim = false;
	if (fsSync.existsSync(vicinaeShimSrc)) {
		const vicinaeShimDst = path.join(localBin, 'vicinae');
		await fs.chmod(vicinaeShimSrc, 0o755);
		await fs.rm(vicinaeShimDst, { force: true });
		await fs.symlink(vicinaeShimSrc, vicinaeShimDst);
		installedVicinaeShim = true;
	}

	// Clean up legacy split-binary symlinks pointing into this repository
	for (const legacy of ['shell-ipc', 'shell-lock', 'shell-greeter']) {
		const linkPath = path.join(localBin, legacy);
		try {
			const target = await fs.readlink(linkPath);
			if (target.startsWith(ROOT)) {
				await fs.rm(linkPath, { force: true });
			}
		} catch {
			// not present or not a symlink
		}
	}

	const presetsDir = path.join(ROOT, 'presets');
	if (fsSync.existsSync(presetsDir)) {
		for (const ent of await fs.readdir(presetsDir)) {
			if (!ent.endsWith('.json')) continue;
			await fs.copyFile(
				path.join(presetsDir, ent),
				path.join(cfgHome, 'shell', 'presets', ent)
			);
		}
	}

	const compositorsDir = path.join(ROOT, 'compositors');
	if (fsSync.existsSync(compositorsDir)) {
		await fs.cp(compositorsDir, path.join(cfgHome, 'shell', 'compositors'), {
			recursive: true,
			force: true
		});
	}

	const launcherExtensionsSrc = path.join(ROOT, 'presets', 'launcher-extensions');
	const launcherExtensionsDst = path.join(cfgHome, 'shell', 'launcher', 'extensions');
	if (fsSync.existsSync(launcherExtensionsSrc)) {
		await fs.mkdir(launcherExtensionsDst, { recursive: true });
		for (const ent of await fs.readdir(launcherExtensionsSrc, { withFileTypes: true })) {
			if (!ent.isDirectory()) continue;
			const dst = path.join(launcherExtensionsDst, ent.name);
			if (fsSync.existsSync(dst)) continue;
			await fs.cp(path.join(launcherExtensionsSrc, ent.name), dst, {
				recursive: true,
				force: true
			});
		}
	}

	const niriSrc = path.join(ROOT, 'compositors', 'niri', 'sauce.kdl');
	const niriConfigDir = path.join(cfgHome, 'niri');
	let installedNiri = false;
	if (fsSync.existsSync(niriSrc) && (commandExists('niri') || fsSync.existsSync(niriConfigDir))) {
		await fs.mkdir(path.join(niriConfigDir, 'sauce'), { recursive: true });
		await fs.copyFile(niriSrc, path.join(niriConfigDir, 'sauce', 'sauce.kdl'));
		installedNiri = true;
	}

	const hyprSrc = path.join(ROOT, 'compositors', 'hyprland', 'sauce.conf');
	const hyprConfigDir = path.join(cfgHome, 'hypr');
	let installedHyprland = false;
	if (
		fsSync.existsSync(hyprSrc) &&
		(commandExists('Hyprland') || commandExists('hyprland') || fsSync.existsSync(hyprConfigDir))
	) {
		await fs.mkdir(hyprConfigDir, { recursive: true });
		await fs.copyFile(hyprSrc, path.join(hyprConfigDir, 'sauce.conf'));
		installedHyprland = true;
	}

	await fs.copyFile(
		path.join(ROOT, 'systemd', 'sauce.service'),
		path.join(cfgHome, 'systemd', 'user', 'sauce.service')
	);
	await fs.copyFile(
		path.join(ROOT, 'systemd', 'sauce-lock.service'),
		path.join(cfgHome, 'systemd', 'user', 'sauce-lock.service')
	);

	if (commandExists('systemctl')) {
		// Clean up legacy pre-rename systemd user units so they never fail or conflict with sauce*.service
		const legacyUnits = ['shell.service', 'shell-lock.service'];
		const systemdDir = path.join(cfgHome, 'systemd', 'user');
		let cleanedLegacy = false;
		for (const unit of legacyUnits) {
			const unitPath = path.join(systemdDir, unit);
			if (fsSync.existsSync(unitPath)) {
				spawnSync('systemctl', ['--user', 'disable', '--now', unit], { stdio: 'ignore' });
				await fs.rm(unitPath, { force: true });
				cleanedLegacy = true;
			}
		}
		if (cleanedLegacy) {
			spawnSync('systemctl', ['--user', 'reset-failed', ...legacyUnits], { stdio: 'ignore' });
		}
		spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
		spawnSync('systemctl', ['--user', 'enable', 'sauce.service', 'sauce-lock.service'], {
			stdio: 'inherit'
		});
	}

	console.log('[sauce] Installed native CLI (~/.local/bin/sauce -> dist/sauce),');
	if (installedSessionWrapper) {
		console.log('        session launcher (~/.local/bin/sauce-session),');
	}
	console.log(
		'        systemd units (~/.config/systemd/user/sauce.service, sauce-lock.service),'
	);
	console.log('        presets (~/.config/shell/presets/*.json),');
	console.log('        compositor configs (~/.config/shell/compositors/),');
	if (installedModules) {
		console.log(`        drop-in modules (${userDataModules}),`);
	} else if (coreOnly) {
		console.log('        core-only mode enabled (skipped installing official modules),');
	}
	if (installedNiri) {
		console.log('        Niri drop-in (~/.config/niri/sauce/sauce.kdl),');
	}
	if (installedHyprland) {
		console.log('        Hyprland drop-in (~/.config/hypr/sauce.conf),');
	}
	console.log('        Initialize starter config: `sauce init`');
	console.log('        List optional module setups: `sauce module setup list`');
}

export async function cmdUninstall() {
	const home = os.homedir();
	if (commandExists('systemctl')) {
		spawnSync(
			'systemctl',
			['--user', 'disable', '--now', 'sauce.service', 'sauce-lock.service'],
			{ stdio: 'ignore' }
		);
	}

	for (const binName of ['sauce', 'sauce-session', 'shell']) {
		const linkPath = path.join(home, '.local', 'bin', binName);
		try {
			const target = await fs.readlink(linkPath);
			if (target.startsWith(ROOT)) {
				await fs.rm(linkPath, { force: true });
			}
		} catch {
			// ignore
		}
	}

	await fs.rm(path.join(home, '.config', 'systemd', 'user', 'sauce.service'), { force: true });
	await fs.rm(path.join(home, '.config', 'systemd', 'user', 'sauce-lock.service'), {
		force: true
	});
	if (commandExists('systemctl')) {
		spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
	}
	console.log('[sauce] Uninstalled user CLI symlink and systemd units cleanly.');
}
