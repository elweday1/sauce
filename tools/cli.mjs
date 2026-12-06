#!/usr/bin/env node
/**
 * Shell Dev Toolchain Dispatcher (`tools/cli.mjs`).
 *
 * Invoked by the native C `dist/shell` binary (or `node tools/cli.mjs` during bootstrap)
 * for build, install, uninstall, unified checker/linters, and user module/provider builds.
 * Zero runtime dependency in packaged desktop installs.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cmdBuild, cmdBuildUserTarget } from './build.mjs';
import { cmdCheck, resolveScopedTarget } from './check.mjs';
import { cmdInstall, cmdUninstall } from './install.mjs';
import { cmdSetup } from './setup.mjs';

function fail(message, code = 1) {
	console.error(`[sauce] ${message}`);
	process.exit(code);
}

async function cmdInitUserModule(args) {
	const rawId = args[0]?.trim();
	if (!rawId || !/^[a-z][a-z0-9-]{0,31}$/.test(rawId)) {
		fail('Usage: sauce module init <module-id>  (lowercase letters, digits, hyphens; starts with a letter)', 2);
	}
	const cfgHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
	const targetDir = path.join(cfgHome, 'shell', 'modules', rawId);
	try {
		await fs.access(targetDir);
		fail(`Module directory already exists: ${targetDir}`, 1);
	} catch {
		// does not exist yet
	}
	const label = rawId
		.split('-')
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(' ');
	await fs.mkdir(targetDir, { recursive: true });
	await fs.writeFile(
		path.join(targetDir, 'manifest.json'),
		`${JSON.stringify(
			{
				id: rawId,
				apiVersion: 1,
				meta: {
					label,
					icon: 'extension',
					description: `${label} user module`,
					defaultSection: 'end'
				}
			},
			null,
			2
		)}\n`
	);
	await fs.writeFile(
		path.join(targetDir, 'index.ts'),
		`import type { ModuleBehavior } from '#host';

export default {
\tsurfaces: {
\t\tpill: () => import('./Pill.svelte')
\t},
\tstart() {
\t\treturn () => {};
\t}
} satisfies ModuleBehavior;
`
	);
	await fs.writeFile(
		path.join(targetDir, 'Pill.svelte'),
		`<script lang="ts">
\timport { MatIcon } from '#ui';
</script>

<box class="shell-bar-pill" spacing={6} valign="center">
\t<MatIcon name="extension" size={14} />
\t<label label="${label}" />
</box>
`
	);
	console.log(`[sauce] Created user module scaffold at ${targetDir}`);
	console.log(`        Build with: sauce module build ${targetDir}`);
}

const [cmd, ...rest] = process.argv.slice(2);

try {
	switch (cmd) {
		case 'build':
			await cmdBuild(rest);
			break;
		case 'install':
			await cmdInstall(rest);
			break;
		case 'uninstall':
			await cmdUninstall();
			break;
		case 'setup':
			await cmdSetup(rest);
			break;
		case 'check': {
			const rc = await cmdCheck(rest);
			process.exit(rc);
			break;
		}
		case 'module': {
			const [sub, ...subArgs] = rest;
			if (sub === 'init') {
				await cmdInitUserModule(subArgs);
			} else if (sub === 'build') {
				await cmdBuildUserTarget(subArgs);
			} else if (sub === 'check') {
				const target = resolveScopedTarget(subArgs[0]);
				const rc = await cmdCheck(subArgs.slice(1), target);
				process.exit(rc);
			} else {
				fail(`Unknown dev module subcommand: "${sub ?? ''}". Try: init, build, check.`, 2);
			}
			break;
		}
		default:
			fail(`Unknown dev tooling command: "${cmd ?? ''}". Run 'sauce help' for usage.`, 2);
	}
} catch (err) {
	fail(err instanceof Error ? err.message : String(err), 1);
}
