import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HostIpcRouter } from '../src/host/ipc-router.ts';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function walkFiles(dir, exts) {
	const out = [];
	if (!fs.existsSync(dir)) return out;
	const walk = (d) => {
		for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, ent.name);
			if (ent.isDirectory()) walk(full);
			else if (exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
		}
	};
	walk(dir);
	return out;
}

test('16. HostIpcRouter permanently blocks privileged lock.unlock and lock.forceReset bypasses', async () => {
	const router = new HostIpcRouter();
	assert.throws(
		() => router.registerTarget('lock', { unlock: () => 'pwned' }),
		/security policy|forbidden|disabled/i
	);
	assert.throws(
		() => router.registerTarget('lock', { forceReset: () => 'pwned' }),
		/security policy|forbidden|disabled/i
	);

	const res1 = await router.dispatch({ id: 'r1', target: 'lock', fn: 'unlock', args: [] });
	assert.equal(res1.ok, false);
	assert.equal(res1.id, 'r1');
	assert.match(String(res1.error), /security policy|forbidden|disabled/i);

	const res2 = await router.dispatch({ id: 'r2', target: 'lock', fn: 'forceReset', args: [] });
	assert.equal(res2.ok, false);
	assert.equal(res2.id, 'r2');
});

test('17. Zero PAM bypass, zero bash-injection, zero /tmp secrets, zero Ctrl+Q shell-kill across modular codebase', () => {
	const files = [
		...walkFiles(path.join(root, 'src', 'modules'), ['.ts', '.svelte']),
		...walkFiles(path.join(root, 'src', 'host'), ['.ts'])
	];

	assert.ok(files.length >= 100, `Expected >=100 modular source files, found ${files.length}`);

	for (const file of files) {
		const rel = path.relative(root, file);
		const raw = fs.readFileSync(file, 'utf8');
		const text = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

		// 1. No unix_chkpwd nullok PAM bypass
		assert.equal(
			/unix_chkpwd/.test(text),
			false,
			`Forbidden unix_chkpwd PAM bypass found in ${rel}`
		);

		// 2. No bash -c / bash -lc shell injection
		assert.equal(
			/['"`]bash['"`]\s*,\s*['"`]-l?c['"`]/.test(text),
			false,
			`Forbidden bash -c/-lc shell spawn found in ${rel}`
		);

		// 3. No /tmp/shell- capture/socket paths
		if (rel.startsWith('src/modules/capture/')) {
			assert.equal(
				/['"`]\/tmp\/shell-/.test(text),
				false,
				`Forbidden world-readable /tmp path in ${rel}`
			);
		}

		// 4. No Ctrl+Q shell kill trap in bar
		if (rel.startsWith('src/modules/bar/')) {
			assert.equal(
				/<Control>q/.test(text),
				false,
				`Forbidden <Control>q kill shortcut in ${rel}`
			);
		}

		// 5. No blocking D-Bus call_sync in session/battery modules
		if (rel.startsWith('src/modules/logind-idle/') || rel.startsWith('src/modules/battery/')) {
			assert.equal(
				/\.call_sync\s*\(|call_with_unix_fd_list_sync/.test(text),
				false,
				`Forbidden sync D-Bus call in ${rel}`
			);
		}
	}

	// 6. Verify IPC C client & server never fall back to /tmp/shell.sock
	const ipcServerSrc = fs
		.readFileSync(path.join(root, 'src', 'gtk', 'ipc', 'index.ts'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/.*$/gm, '');
	assert.equal(/\/tmp\/\$\{/.test(ipcServerSrc), false, 'IPC server must not fall back to /tmp');
	const ipcClientC = fs
		.readFileSync(path.join(root, 'core', 'ipc.c'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/.*$/gm, '');
	assert.equal(/\/tmp\/shell\.sock/.test(ipcClientC), false, 'core/ipc.c must not fall back to /tmp/shell.sock');

	// 7. Verify core/setup.c does not preserve SHELL_BIN into root environment
	const setupC = fs
		.readFileSync(path.join(root, 'core', 'setup.c'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/.*$/gm, '');
	assert.match(setupC, /unsetenv\s*\(\s*"SHELL_BIN"\s*\)/, 'core/setup.c must unset SHELL_BIN before elevating');
	assert.equal(
		/--preserve-env=[^"\n]*SHELL_BIN/.test(setupC),
		false,
		'core/setup.c must not pass SHELL_BIN via sudo --preserve-env'
	);

	// 8. Verify systemd units disable core dumps and isolate lockscreen
	const shellUnit = fs.readFileSync(path.join(root, 'systemd', 'sauce.service'), 'utf8');
	const lockUnit = fs.readFileSync(path.join(root, 'systemd', 'sauce-lock.service'), 'utf8');
	assert.match(shellUnit, /^LimitCORE=0$/m, 'systemd/sauce.service must set LimitCORE=0');
	assert.match(lockUnit, /^LimitCORE=0$/m, 'systemd/sauce-lock.service must set LimitCORE=0');
	assert.match(lockUnit, /^Restart=always$/m, 'systemd/sauce-lock.service must set Restart=always');

	// 9. Verify isolated lockscreen entry excludes singleton notifications & audio (avoids D-Bus hijacking & duplicate OSD)
	const lockEntrySrc = fs
		.readFileSync(path.join(root, 'src', 'modules', 'lock', 'entry.ts'), 'utf8')
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/\/\/.*$/gm, '');
	assert.match(
		lockEntrySrc,
		/\bnotifications\b/,
		'src/modules/lock/entry.ts must exclude notifications from isolated lock process'
	);
	assert.match(
		lockEntrySrc,
		/\baudio\b/,
		'src/modules/lock/entry.ts must exclude audio from isolated lock process'
	);
	assert.match(
		lockEntrySrc,
		/allowedIpcEndpoints/,
		'src/modules/lock/entry.ts must enforce allowedIpcEndpoints on shell-lock.sock'
	);
});

test('18. Unified launcher calculator evaluates math & units safely without eval()', async () => {
	const rawSrc = fs.readFileSync(
		path.join(root, 'src', 'modules', 'launcher', 'unified.svelte.ts'),
		'utf8'
	);
	const helperSrc = fs.readFileSync(
		path.join(root, 'src', 'modules', 'launcher', 'result-helpers.ts'),
		'utf8'
	);
	const src = rawSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
	const cleanHelperSrc = helperSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
	assert.equal(/\beval\s*\(/.test(src), false, 'Calculator must NEVER use eval()');
	assert.equal(/\bnew\s+Function\s*\(/.test(src), false, 'Calculator must NEVER use new Function()');
	assert.equal(/\beval\s*\(/.test(cleanHelperSrc), false, 'result-helpers must NEVER use eval()');
	assert.equal(/\bnew\s+Function\s*\(/.test(cleanHelperSrc), false, 'result-helpers must NEVER use new Function()');

	// Extract & execute the pure recursive-descent evaluator in isolation via esbuild
	const startIdx = cleanHelperSrc.indexOf('export function evaluateMathOrUnit');
	assert.ok(startIdx > 0, 'evaluateMathOrUnit must be exported');
	const res = await esbuild.build({
		entryPoints: [path.join(root, 'src', 'modules', 'launcher', 'unified.svelte.ts')],
		bundle: true,
		write: false,
		format: 'esm',
		platform: 'node',
		external: ['gi://*', 'cairo'],
		plugins: [
			{
				name: 'stub-gtk',
				setup(b) {
					b.onResolve({ filter: /^(?:\.\.\/\.\.\/gtk|#gtk|svelte-gjs)/ }, () => ({
						path: 'stub-gtk',
						namespace: 'stub'
					}));
					b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export const getGI = () => null;
							export const isGjsEnvironment = () => false;
							export const execAsync = async () => '';
							export const copyToClipboard = async () => {};
							export const monitorFile = () => () => {};
							export class SignalScope { connect() {} add() {} timeout() { return () => {}; } dispose() {} }
							export const callDbusMethod = async () => null;
							export const getDbusConnection = () => null;
							export const buildInterfaceXml = () => '<node/>';
							export const packVariant = (_t, v) => v;
							export const unpackVariant = (v) => v;
							export const getDbusProperty = async () => null;
							export const setDbusProperty = async () => {};
							export const getAllDbusProperties = async () => ({});
							export const watchDbusName = () => () => {};
							export const watchObjectManager = () => () => {};
							export const createDbusProxy = () => ({});
							export const exportDbusService = () => ({ emitSignal() {}, notifyPropertiesChanged() {}, unexport() {} });
							export const announce = () => {};
							export const desktopStyle = { reducedMotion: false, highContrast: false };
							export const getApp = () => null;
							export const getMonitors = () => [];
							export const isReducedMotion = () => false;
							export class MonitorQuery {}
							export const readClipboardText = async () => null;
							export const watchClipboard = () => () => {};
							export const getCacheDir = () => '/tmp';
							export const getConfigDir = () => '/tmp';
							export const getDataDir = () => '/tmp';
							export const getStateDir = () => '/tmp';
							export const createSchemaStore = (_id, def = {}) => ({ load: () => def, save() {} });
							export class JsonStore {}
							export class KeyringStore {}
							export const writeJsonAtomicAsync = async () => {};
							export const readFileTextAsync = async () => null;
						`,
						loader: 'js'
					}));
				}
			}
		]
	});
	const code = res.outputFiles[0].text;
	const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
	const evaluateMathOrUnit = mod.evaluateMathOrUnit;
	assert.equal(typeof evaluateMathOrUnit, 'function');

	assert.equal(evaluateMathOrUnit('2 + 2 * 3')?.result, '8');
	assert.equal(evaluateMathOrUnit('sqrt(144) + 2^3')?.result, '20');
	assert.equal(evaluateMathOrUnit('50% of 240')?.result, '120');
	assert.ok(evaluateMathOrUnit('100 km to mi')?.result.startsWith('62.1'));
	assert.ok(evaluateMathOrUnit('32 f to c')?.result.startsWith('0'));
	// Injection strings must return null
	assert.equal(evaluateMathOrUnit('process.exit(1)'), null);
	assert.equal(evaluateMathOrUnit('Function("return 1")()'), null);
	assert.equal(evaluateMathOrUnit('$(id)'), null);
});
