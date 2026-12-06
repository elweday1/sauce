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
	if (!noBuild) {
		console.log('[sauce] Building code-split bundles & native C targets...');
		await cmdBuild([]);
	}

	const binSrc = path.join(ROOT, 'dist', 'sauce');
	if (!fsSync.existsSync(binSrc)) {
		throw new Error(`[sauce] Compiled binary missing (${binSrc}). Run 'sauce build' first.`);
	}

	const home = os.homedir();
	const localBin = path.join(home, '.local', 'bin');
	const dirs = [
		localBin,
		path.join(home, '.config', 'systemd', 'user'),
		path.join(home, '.config', 'shell', 'themes'),
		path.join(home, '.config', 'shell', 'modules'),
		path.join(home, '.config', 'shell', 'native'),
		path.join(home, '.config', 'shell', 'presets'),
		path.join(home, '.config', 'shell', 'compositors')
	];
	for (const d of dirs) {
		await fs.mkdir(d, { recursive: true });
	}

	const binDst = path.join(localBin, 'sauce');
	await fs.chmod(binSrc, 0o755);
	await fs.rm(binDst, { force: true });
	await fs.symlink(binSrc, binDst);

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
				path.join(home, '.config', 'shell', 'presets', ent)
			);
		}
	}

	const compositorsDir = path.join(ROOT, 'compositors');
	if (fsSync.existsSync(compositorsDir)) {
		await fs.cp(compositorsDir, path.join(home, '.config', 'shell', 'compositors'), {
			recursive: true,
			force: true
		});
	}

	const niriSrc = path.join(ROOT, 'compositors', 'niri', 'sauce.kdl');
	const niriConfigDir = path.join(home, '.config', 'niri');
	let installedNiri = false;
	if (fsSync.existsSync(niriSrc) && (commandExists('niri') || fsSync.existsSync(niriConfigDir))) {
		await fs.mkdir(path.join(niriConfigDir, 'sauce'), { recursive: true });
		await fs.copyFile(niriSrc, path.join(niriConfigDir, 'sauce', 'sauce.kdl'));
		installedNiri = true;
	}
	await fs.copyFile(
		path.join(ROOT, 'systemd', 'sauce.service'),
		path.join(home, '.config', 'systemd', 'user', 'sauce.service')
	);
	await fs.copyFile(
		path.join(ROOT, 'systemd', 'sauce-lock.service'),
		path.join(home, '.config', 'systemd', 'user', 'sauce-lock.service')
	);

	if (commandExists('systemctl')) {
		// Clean up legacy pre-rename systemd user units so they never fail or conflict with sauce*.service
		const legacyUnits = ['shell.service', 'shell-lock.service'];
		const systemdDir = path.join(home, '.config', 'systemd', 'user');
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
	console.log(
		'        systemd units (~/.config/systemd/user/sauce.service, sauce-lock.service),'
	);
	console.log('        presets (~/.config/shell/presets/*.json),');
	console.log('        compositor configs (~/.config/shell/compositors/),');
	if (installedNiri) {
		console.log('        and Niri binds (~/.config/niri/sauce/sauce.kdl).');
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

	for (const binName of ['sauce', 'shell']) {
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
