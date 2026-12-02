/**
 * User Installation & Uninstallation (`tools/install.mjs`).
 *
 * Installs the single compiled native C CLI (`dist/shell`) to `~/.local/bin/shell`,
 * cleans up legacy split symlinks, copies presets, Niri bindings, and systemd user unit.
 * Never hardcodes optional modules like `greeter` — users opt in via `shell module setup <id>`.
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
		console.log('[shell] Building code-split bundles & native C targets...');
		await cmdBuild([]);
	}

	const binSrc = path.join(ROOT, 'dist', 'shell');
	if (!fsSync.existsSync(binSrc)) {
		throw new Error(`[shell] Compiled binary missing (${binSrc}). Run 'shell build' first.`);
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

	const binDst = path.join(localBin, 'shell');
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

	const niriShellSrc = path.join(ROOT, 'compositors', 'niri', 'shell.kdl');
	const niriConfigDir = path.join(home, '.config', 'niri');
	let installedNiri = false;
	if (fsSync.existsSync(niriShellSrc) && (commandExists('niri') || fsSync.existsSync(niriConfigDir))) {
		await fs.mkdir(path.join(niriConfigDir, 'shell'), { recursive: true });
		await fs.copyFile(niriShellSrc, path.join(niriConfigDir, 'shell', 'shell.kdl'));
		installedNiri = true;
	}
	await fs.copyFile(
		path.join(ROOT, 'systemd', 'shell.service'),
		path.join(home, '.config', 'systemd', 'user', 'shell.service')
	);
	await fs.copyFile(
		path.join(ROOT, 'systemd', 'shell-lock.service'),
		path.join(home, '.config', 'systemd', 'user', 'shell-lock.service')
	);

	if (commandExists('systemctl')) {
		spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
		spawnSync('systemctl', ['--user', 'enable', 'shell.service', 'shell-lock.service'], {
			stdio: 'inherit'
		});
	}

	console.log('[shell] Installed native CLI (~/.local/bin/shell -> dist/shell),');
	console.log(
		'        systemd units (~/.config/systemd/user/shell.service, shell-lock.service),'
	);
	console.log('        presets (~/.config/shell/presets/*.json),');
	console.log('        compositor configs (~/.config/shell/compositors/),');
	if (installedNiri) {
		console.log('        and Niri binds (~/.config/niri/shell/shell.kdl).');
	}
	console.log('        List optional module setups anytime: `shell module setup list`');
}

export async function cmdUninstall() {
	const home = os.homedir();
	if (commandExists('systemctl')) {
		spawnSync(
			'systemctl',
			['--user', 'disable', '--now', 'shell.service', 'shell-lock.service'],
			{ stdio: 'ignore' }
		);
	}

	const linkPath = path.join(home, '.local', 'bin', 'shell');
	try {
		const target = await fs.readlink(linkPath);
		if (target.startsWith(ROOT)) {
			await fs.rm(linkPath, { force: true });
		}
	} catch {
		// ignore
	}

	await fs.rm(path.join(home, '.config', 'systemd', 'user', 'shell.service'), { force: true });
	await fs.rm(path.join(home, '.config', 'systemd', 'user', 'shell-lock.service'), {
		force: true
	});
	if (commandExists('systemctl')) {
		spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
	}
	console.log('[shell] Uninstalled user CLI symlink and systemd service cleanly.');
}
