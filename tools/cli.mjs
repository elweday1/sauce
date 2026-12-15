#!/usr/bin/env node
/**
 * Shell Dev Toolchain Dispatcher (`tools/cli.mjs`).
 *
 * Invoked by the native C `dist/sauce` binary (or `node tools/cli.mjs` during bootstrap)
 * for build, install, uninstall, unified checker/linters, and userspace drop-in modules.
 * Zero runtime dependency in packaged desktop installs.
 */

import { cmdBuild, cmdBuildUserTarget } from './build.mjs';
import { cmdCheck, resolveScopedTarget } from './check.mjs';
import { cmdInstall, cmdUninstall } from './install.mjs';
import { cmdModuleAdd, cmdModuleDoctor, cmdModuleNew, cmdModuleRemove } from './module-cli.mjs';
import { cmdSetup } from './setup.mjs';

function fail(message, code = 1) {
	console.error(`[sauce] ${message}`);
	process.exit(code);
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
			if (sub === 'new' || sub === 'init') {
				await cmdModuleNew(subArgs);
			} else if (sub === 'add' || sub === 'install') {
				await cmdModuleAdd(subArgs);
			} else if (sub === 'remove') {
				await cmdModuleRemove(subArgs);
			} else if (sub === 'doctor') {
				const report = await cmdModuleDoctor(subArgs);
				process.exit(report.ok ? 0 : 1);
			} else if (sub === 'build') {
				await cmdBuildUserTarget(subArgs);
			} else if (sub === 'check') {
				const target = resolveScopedTarget(subArgs[0]);
				const rc = await cmdCheck(subArgs.slice(1), target);
				process.exit(rc);
			} else {
				fail(
					`Unknown dev module subcommand: "${sub ?? ''}". Try: new, init, add, remove, doctor, build, check.`,
					2
				);
			}
			break;
		}
		default:
			fail(`Unknown dev tooling command: "${cmd ?? ''}". Run 'sauce help' for usage.`, 2);
	}
} catch (err) {
	fail(err instanceof Error ? err.message : String(err), 1);
}
