/**
 * Unified Shell Checker (`tools/check.mjs`) — powers `shell check`, `shell module check`,
 * and `shell provider check`.
 *
 * Consolidates ALL health, static analysis, lint, test, and live verification gates:
 *   - `system`: live/offline system, daemon, config & active-module binary health (`dist/shell check`)
 *   - `ts`:     TypeScript strict type checking (`tsc --noEmit`)
 *   - `tsgo`:   Fast Go TypeScript compiler type checking (`tsgo --noEmit`)
 *   - `eslint`: ESLint 9 + typescript-eslint + Svelte 5 runes & async lint (`eslint`)
 *   - `oxlint`: Fast Rust JS/TS linter (`oxlint --deny-warnings`)
 *   - `svelte`: Svelte 5 compiler & template type diagnostics (`svelte-check`)
 *   - `css`:    Real GTK 4.22 `Gtk.CssProvider` validation + CSS a11y checks
 *   - `shell`:  Custom Shell/GTK4/GJS/Security/Opaque-Architecture linter (`tools/lint-shell.mjs`)
 *   - `test`:   Node unit test suite (`node --test test/*.test.mjs`)
 *   - `live`:   Optional live visual, IPC, CPU budget & zero-GLib-warning verification (`--live`)
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { ROOT } from './manifest.mjs';
import { runCoreLinter } from './lint-core.mjs';
import { runShellLinter } from './lint-shell.mjs';

const ALL_STAGES = ['system', 'ts', 'eslint', 'svelte', 'css', 'shell', 'core', 'test'];

function printCheckHelp() {
	console.log(`shell check — Unified System Health, Lint, Type & Test Checker

Usage:
  shell check [--json]                       Fast system, config, security & active binary health
  shell check --all [--fast] [--live] [--fix] Run ALL gates (system, ts, eslint, svelte, css, shell, core, test)
  shell check --only <list> [paths...]       Run selected stages (comma-separated):
                                             system, ts, tsgo, eslint, oxlint, svelte, css, shell, core, test, live
  shell check <path...>                      Run scoped code checks (eslint, css, shell, core) on path(s)
  shell module check <id-or-path>            Run scoped checks on one module`);
}

function runSubprocess(cmd, args, opts = {}) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: ROOT,
			stdio: ['ignore', 'pipe', 'pipe'],
			...opts
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d) => (stdout += d));
		child.stderr.on('data', (d) => (stderr += d));
		child.on('error', (err) => {
			resolve({ code: 1, stdout, stderr: stderr + err.message });
		});
		child.on('close', (code) => {
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

function localBin(name) {
	return path.join(ROOT, 'node_modules', '.bin', name);
}

async function runLiveVisualGate() {
	const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-live-check-'));
	const cliBin = path.join(ROOT, 'dist', 'sauce');
	if (!fsSync.existsSync(cliBin)) {
		return { ok: false, summary: 'dist/sauce not built (run `sauce build` first)', detail: '' };
	}

	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const run = (cmd, cmdArgs) =>
		execFileSync(cmd, cmdArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
	const ipc = (...a) => run(cliBin, a);
	const ipcJson = (...a) => JSON.parse(ipc(...a));

	const checks = [];
	const assertGate = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });

	try {
		const startedAt = `@${Math.floor(Date.now() / 1000)}`;
		let serviceName = 'sauce.service';
		let active = 'inactive';
		try {
			active = run('systemctl', ['--user', 'is-active', serviceName]);
		} catch {
			serviceName = 'shell.service';
			active = run('systemctl', ['--user', 'is-active', serviceName]);
		}
		assertGate('systemd-active', active === 'active', `${serviceName}=${active}`);

		const targets = ipcJson('list', '--json');
		assertGate('ipc-targets', Boolean(targets.host), `${Object.keys(targets).length} targets`);

		const status = ipcJson('status', '--json');
		assertGate(
			'host-running',
			status.running === true && status.moduleCount > 0,
			`${status.moduleCount} modules, ${status.capabilityCount ?? 0} capabilities`
		);

		const sysCheck = ipcJson('check', '--json');
		assertGate(
			'system-check',
			sysCheck.ok === true && sysCheck.summary?.fail === 0,
			JSON.stringify(sysCheck.summary)
		);

		const pid = Number(run('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', serviceName]));
		const hz = Number(run('getconf', ['CLK_TCK'])) || 100;
		const readTicks = () => {
			const raw = fsSync.readFileSync(`/proc/${pid}/stat`, 'utf8');
			const after = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
			return Number(after[11]) + Number(after[12]);
		};
		const t1 = readTicks();
		await sleep(3000);
		const t2 = readTicks();
		const cpuPct = +(((t2 - t1) / (3.0 * hz)) * 100).toFixed(2);
		assertGate('idle-cpu-budget', cpuPct <= 3.5, `${cpuPct}% (budget <= 3.5%)`);

		const journal = run('journalctl', ['--user', '-u', serviceName, '--since', startedAt, '--no-pager']);
		const warnings = journal
			.split('\n')
			.filter((l) => /CRITICAL|WARNING|assertion .* failed|invalid \(NULL\)|JS ERROR|TypeError|ReferenceError/.test(l));
		assertGate('zero-glib-warnings', warnings.length === 0, warnings.length === 0 ? '0 warnings' : warnings.slice(0, 3).join(' | '));

		const failed = checks.filter((c) => !c.ok);
		return {
			ok: failed.length === 0,
			summary: `${checks.length - failed.length}/${checks.length} live gates passed (CPU ${cpuPct}%)`,
			detail: failed.map((f) => `FAIL [${f.name}]: ${f.detail}`).join('\n')
		};
	} catch (err) {
		return { ok: false, summary: err.message, detail: '' };
	} finally {
		await fs.rm(outDir, { recursive: true, force: true });
	}
}

export async function cmdCheck(rawArgs = [], scopeOverride = null) {
	if (rawArgs.includes('-h') || rawArgs.includes('--help')) {
		printCheckHelp();
		return 0;
	}

	let stages = null;
	let includeLive = false;
	let fix = false;
	let fast = false;
	let jsonOut = false;
	const paths = [];

	for (let i = 0; i < rawArgs.length; i++) {
		const a = rawArgs[i];
		if (a === '--all' || a === 'all') {
			stages = [...ALL_STAGES];
		} else if (a === '--code' || a === 'code') {
			stages = ['ts', 'eslint', 'svelte', 'css', 'shell', 'core'];
		} else if (a === '--live') {
			includeLive = true;
		} else if (a === '--fix') {
			fix = true;
		} else if (a === '--fast') {
			fast = true;
		} else if (a === '--json') {
			jsonOut = true;
		} else if (a === '--only' && i + 1 < rawArgs.length) {
			stages = rawArgs[++i].split(',').map((s) => s.trim()).filter(Boolean);
		} else if (a.startsWith('--only=')) {
			stages = a.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean);
		} else if (!a.startsWith('-')) {
			paths.push(a);
		}
	}

	if (scopeOverride) {
		paths.unshift(scopeOverride);
	}

	if (!stages) {
		if (paths.length > 0) {
			stages = ['eslint', 'css', 'shell', 'core'];
		} else if (includeLive) {
			stages = ['system', 'live'];
		} else {
			stages = [...ALL_STAGES];
		}
	}
	if (includeLive && !stages.includes('live')) {
		stages.push('live');
	}
	if (fast) {
		stages = stages.map((s) => {
			if (s === 'ts' && fsSync.existsSync(localBin('tsgo'))) return 'tsgo';
			if (s === 'eslint' && fsSync.existsSync(localBin('oxlint'))) return 'oxlint';
			return s;
		});
	}

	const resolvedPaths = paths.map((p) => path.resolve(ROOT, p));
	const results = [];
	const tTotal = performance.now();

	const record = (name, ok, durationMs, summary, detail = '') => {
		results.push({ name, ok, durationMs: Math.round(durationMs), summary, detail });
		if (jsonOut) return;
		const badge = ok ? '\x1b[32m[PASS]\x1b[0m' : '\x1b[31m[FAIL]\x1b[0m';
		console.log(`${badge} ${name.padEnd(8)} (${(durationMs / 1000).toFixed(2)}s) ${summary}`);
		if (!ok && detail.trim()) {
			const lines = detail.trim().split('\n');
			const shown = lines.slice(0, 40);
			for (const l of shown) console.log(`         ${l}`);
			if (lines.length > shown.length) {
				console.log(`         ... (${lines.length - shown.length} more line(s))`);
			}
		}
	};

	for (const stage of stages) {
		const t0 = performance.now();

		if (stage === 'system') {
			const bin = path.join(ROOT, 'dist', 'sauce');
			if (!fsSync.existsSync(bin)) {
				record('system', false, performance.now() - t0, 'dist/sauce not built — run `sauce build`');
			} else {
				const res = await runSubprocess(bin, ['check', '--json']);
				let summary = res.code === 0 ? 'system healthy' : 'system check failed';
				try {
					const parsed = JSON.parse(res.stdout.trim());
					if (parsed?.summary) {
						summary = `${parsed.summary.ok} ok, ${parsed.summary.warn} warn, ${parsed.summary.fail} fail, ${parsed.summary.info} info`;
					}
				} catch {
					// keep fallback summary
				}
				record('system', res.code === 0, performance.now() - t0, summary, res.stderr || res.stdout);
			}
		} else if (stage === 'ts' || stage === 'tsgo') {
			const useTsgo = stage === 'tsgo' && fsSync.existsSync(localBin('tsgo'));
			const bin = useTsgo ? localBin('tsgo') : localBin('tsc');
			const res = await runSubprocess(bin, ['--noEmit']);
			const errLines = (res.stdout + '\n' + res.stderr).trim().split('\n').filter(Boolean);
			record(
				stage,
				res.code === 0,
				performance.now() - t0,
				res.code === 0 ? '0 type errors' : `${errLines.length} diagnostic line(s)`,
				res.stdout || res.stderr
			);
		} else if (stage === 'oxlint') {
			const lintTargets =
				resolvedPaths.length > 0
					? resolvedPaths
					: [path.join(ROOT, 'src'), path.join(ROOT, 'tools'), path.join(ROOT, 'test')];
			const args = ['--deny-warnings', ...(fix ? ['--fix'] : []), ...lintTargets];
			const res = await runSubprocess(localBin('oxlint'), args);
			const out = (res.stdout + '\n' + res.stderr).trim();
			record(
				'oxlint',
				res.code === 0,
				performance.now() - t0,
				res.code === 0 ? '0 lint errors, 0 warnings' : 'oxlint errors or warnings found',
				out
			);
		} else if (stage === 'eslint') {
			const eslintTargets =
				resolvedPaths.length > 0
					? resolvedPaths
					: [path.join(ROOT, 'src'), path.join(ROOT, 'tools'), path.join(ROOT, 'test')];
			const args = ['--max-warnings=0', ...(fix ? ['--fix'] : []), ...eslintTargets];
			const res = await runSubprocess(localBin('eslint'), args);
			const out = (res.stdout + '\n' + res.stderr).trim();
			record(
				'eslint',
				res.code === 0,
				performance.now() - t0,
				res.code === 0 ? '0 lint errors, 0 warnings' : 'ESLint / Svelte 5 lint errors or warnings found',
				out
			);
		} else if (stage === 'svelte') {
			const res = await runSubprocess(localBin('svelte-check'), [
				'--tsconfig',
				'./tsconfig.json',
				'--threshold',
				'error'
			]);
			const out = (res.stdout + '\n' + res.stderr).trim();
			const lastLine = out.split('\n').filter((l) => l.includes('found ')).pop() || '';
			record(
				'svelte',
				res.code === 0,
				performance.now() - t0,
				res.code === 0 ? lastLine || '0 svelte-check errors' : lastLine || 'svelte-check errors found',
				out
			);
		} else if (stage === 'css' || stage === 'shell') {
			const res = await runShellLinter(resolvedPaths, {
				css: stage === 'css',
				shell: stage === 'shell'
			});
			const errs = res.issues.filter((i) => i.severity === 'error');
			const warns = res.issues.filter((i) => i.severity === 'warn');
			const detail = res.issues
				.map((i) => `${i.severity.toUpperCase()} [${i.rule}] ${i.file}:${i.line} — ${i.message}`)
				.join('\n');
			const countDesc =
				stage === 'css'
					? `${res.stats.cssFiles} CSS file(s) validated`
					: `${res.stats.codeFiles} source file(s) checked`;
			record(
				stage,
				res.ok,
				performance.now() - t0,
				res.ok
					? `${countDesc} (0 errors, ${warns.length} warn)`
					: `${errs.length} error(s), ${warns.length} warn`,
				detail
			);
		} else if (stage === 'core') {
			const res = await runCoreLinter(resolvedPaths);
			const errs = res.issues.filter((i) => i.severity === 'error');
			const warns = res.issues.filter((i) => i.severity === 'warn');
			const detail = errs
				.map((i) => `${i.severity.toUpperCase()} [${i.rule}] ${i.file}:${i.line} — ${i.message}`)
				.join('\n');
			record(
				'core',
				res.ok,
				performance.now() - t0,
				res.ok
					? `${res.stats.codeFiles} core file(s) + ${res.stats.cssFiles} CSS checked (0 errors, ${warns.length} ratchet warn)`
					: `${errs.length} error(s), ${warns.length} ratchet warn`,
				detail
			);
		} else if (stage === 'test') {
			const testDir = path.join(ROOT, 'test');
			const testFiles = (await fs.readdir(testDir))
				.filter((f) => f.endsWith('.test.mjs'))
				.sort()
				.map((f) => path.join(testDir, f));
			const res = await runSubprocess(process.execPath, ['--test', ...testFiles]);
			const out = (res.stdout + '\n' + res.stderr).trim();
			const passMatch = out.match(/pass\s+(\d+)/);
			const failMatch = out.match(/fail\s+(\d+)/);
			const summary = passMatch
				? `${passMatch[1]} passed, ${failMatch?.[1] ?? '0'} failed`
				: res.code === 0
					? 'all tests passed'
					: 'test failures';
			record('test', res.code === 0, performance.now() - t0, summary, out);
		} else if (stage === 'live') {
			const live = await runLiveVisualGate();
			record('live', live.ok, performance.now() - t0, live.summary, live.detail);
		} else {
			record(stage, false, 0, `Unknown check stage "${stage}". Valid: ${ALL_STAGES.join(', ')}, live`);
		}
	}

	const failed = results.filter((r) => !r.ok);
	const totalMs = Math.round(performance.now() - tTotal);
	if (jsonOut) {
		console.log(
			JSON.stringify(
				{
					ok: failed.length === 0,
					durationMs: totalMs,
					stages: results.map(({ name, ok, durationMs, summary, detail }) => ({
						name,
						ok,
						durationMs,
						summary,
						...(ok ? {} : { detail })
					}))
				},
				null,
				2
			)
		);
	} else {
		const totalSec = (totalMs / 1000).toFixed(2);
		console.log(
			`\nShell Checker: ${failed.length === 0 ? 'ALL PASSED' : `${failed.length} STAGE(S) FAILED`} (${results.length} stage(s) in ${totalSec}s)`
		);
	}
	return failed.length === 0 ? 0 : 1;
}

/** Resolves a module ID or path for `shell module check <id-or-path>`. */
export function resolveScopedTarget(arg) {
	if (!arg) {
		throw new Error('Usage: shell module check <id-or-path>');
	}
	const isExplicitPath = arg.includes('/') || arg.startsWith('.');
	if (isExplicitPath) {
		const direct = path.resolve(arg);
		if (fsSync.existsSync(direct)) return direct;
	}

	const candidates = [
		path.join(ROOT, 'src', 'modules', arg),
		path.join(ROOT, 'src', 'modules', 'applets', arg),
		path.join(os.homedir(), '.config', 'shell', 'modules', arg),
		path.resolve(arg)
	];

	for (const c of candidates) {
		if (fsSync.existsSync(c)) return c;
	}
	throw new Error(`Could not locate module "${arg}". Pass a valid module ID or directory path.`);
}
