import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
	ShellHost,
	ModuleLoader,
	HostCssLoader,
	HOST_API_VERSION,
	defineSettings,
	owned,
	live
} from '../src/host/index.ts';
import { HostIpcRouter, extractParamHint } from '../src/host/ipc-router.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'dist', 'sauce');

function makeSilentHost(registrations, moduleIds) {
	const loader = new ModuleLoader();
	for (const reg of registrations) {
		loader.registerBuiltinModule(reg.manifest.id, reg);
	}
	const css = new HostCssLoader({ applyCss: () => {} });
	const modules = {};
	for (const id of moduleIds) modules[id] = { enabled: true };
	return new ShellHost({
		config: {
			mode: 'desktop',
			theme: { style: 'glass', fontSize: 13 },
			modules,
			profiles: {},
			hooks: {}
		},
		loader,
		css,
		onWarn: () => {},
		onError: () => {}
	});
}

test('extractParamHint parses functions, arrows, defaults, rest args, and Usage fallbacks', () => {
	assert.equal(extractParamHint(() => 'ok'), undefined);
	assert.equal(extractParamHint((volume) => volume), '<volume>');
	assert.equal(
		extractParamHint(function setVal(moduleId, key = 'height', ...rest) {
			return [moduleId, key, rest];
		}),
		'<moduleId> [key] [rest...]'
	);
	assert.equal(
		extractParamHint(({ a, b }, count = 1) => [a, b, count]),
		'[count]'
	);
	assert.equal(
		extractParamHint((...args) => {
			if (args.length === 0) throw new Error('Usage: demo cmd <id> [value]');
			return args;
		}),
		'<id> [value]'
	);
});

test('HostIpcRouter.describe() and UNKNOWN_TARGET/UNKNOWN_METHOD suggestions', async () => {
	const router = new HostIpcRouter();
	router.registerTarget(
		'audio',
		{
			volume: (percent) => percent,
			increment: (delta = '5') => delta,
			status: () => ({ volume: 50 })
		},
		{
			volume: { label: 'Set Volume', description: 'Set output volume percent', argsHint: '<0..150>' }
		}
	);
	router.registerHostBuiltins({
		status: () => ({ running: true }),
		modules: () => [],
		reload: () => ({}),
		enable: () => ({}),
		disable: () => ({}),
		doctor: () => ({
			ok: true,
			summary: { ok: 1, warn: 0, fail: 0, info: 0 },
			checks: [],
			generatedAt: 0
		})
	});

	const all = router.describe();
	assert.equal(Array.isArray(all.targets), true);
	assert.equal(all.targets.some((t) => t.target === 'audio' && t.methodCount === 3), true);

	const single = router.describe('AUDIO');
	assert.equal(single.target, 'audio');
	assert.equal(single.methods.length, 3);
	const vol = single.methods.find((m) => m.method === 'volume');
	const inc = single.methods.find((m) => m.method === 'increment');
	assert.equal(vol.argsHint, '<0..150>');
	assert.equal(vol.command, 'sauce call audio volume <0..150>');
	assert.equal(inc.argsHint, '[delta]');
	assert.match(router.formatDescribeText('audio'), /Set output volume percent/);

	const badTarget = await router.dispatch({ target: 'audoi', fn: 'status' });
	assert.equal(badTarget.ok, false);
	assert.equal(badTarget.code, 'UNKNOWN_TARGET');
	assert.match(badTarget.error, /Unknown IPC target "audoi"/);
	assert.match(badTarget.error, /Did you mean: audio\?/);

	const badMethod = await router.dispatch({ target: 'audio', fn: 'volum' });
	assert.equal(badMethod.ok, false);
	assert.equal(badMethod.code, 'UNKNOWN_METHOD');
	assert.match(badMethod.error, /Unknown method "audio\.volum"/);
	assert.match(badMethod.error, /Did you mean: volume\?/);
});

test('settings.keys, settings.get, settings.set (dot-notation + schema validation), settings.reset, and host.complete', async () => {
	let liveMute = false;

	const host = makeSilentHost(
		[
			{
				manifest: { id: 'bar', apiVersion: HOST_API_VERSION },
				load: async () => ({
					settings: defineSettings({
						moduleId: 'bar',
						pages: [
							{
								id: 'workspace/bar',
								category: 'workspace',
								label: 'Top Bar',
								description: 'Top panel layout',
								icon: 'dock_to_top',
								order: 10
							}
						],
						groups: [
							{
								id: 'layout',
								page: 'workspace/bar',
								title: 'Layout',
								fields: [
									owned.toggle('floating', true, {
										label: 'Floating Bar',
										description: 'Add outer margin around bar'
									}),
									owned.slider('height', 36, {
										label: 'Bar Height',
										min: 24,
										max: 64,
										step: 2,
										unit: 'px'
									}),
									owned.select(
										'position',
										'top',
										[
											{ value: 'top', label: 'Top' },
											{ value: 'bottom', label: 'Bottom' }
										],
										{ label: 'Bar Edge' }
									),
									live.toggle('mute', {
										label: 'Live Mute',
										get: () => liveMute,
										set: (val) => {
											liveMute = val;
										}
									})
								]
							}
						]
					}),
					ipc: () => ({
						status: () => 'ok',
						toggle: (mode = 'auto') => mode,
						resize(width, height = '36') {
							return `${width}x${height}`;
						}
					})
				})
			}
		],
		['bar']
	);

	await host.start();
	try {
		// Preserved param hints through registerIpc wrapper (zero-arg stays undefined)
		const barDesc = host.ipc.describe('bar');
		const status = barDesc.methods.find((m) => m.method === 'status');
		const resize = barDesc.methods.find((m) => m.method === 'resize');
		assert.equal(status.argsHint, undefined);
		assert.equal(resize.argsHint, '<width> [height]');

		// settings.keys lists bar settings + theme settings
		const keysRes = await host.ipc.dispatch({ target: 'settings', fn: 'keys', args: ['bar'] });
		assert.equal(keysRes.ok, true);
		assert.equal(keysRes.result.some((e) => e.id === 'bar.floating' && e.value === true), true);
		assert.equal(keysRes.result.some((e) => e.id === 'bar.mute' && e.value === false), true);

		const textKeys = await host.ipc.dispatch({ target: 'settings', fn: 'keys', args: ['bar', 'text'] });
		assert.equal(textKeys.ok, true);
		assert.match(textKeys.result, /bar\.height/);

		// settings.get supports dot-notation, module listing, and text format
		const dotGet = await host.ipc.dispatch({ target: 'settings', fn: 'get', args: ['bar.height'] });
		assert.equal(dotGet.ok, true);
		assert.equal(dotGet.result.id, 'bar.height');
		assert.equal(dotGet.result.value, 36);
		assert.equal(dotGet.result.min, 24);
		assert.equal(dotGet.result.max, 64);

		const twoArgGet = await host.ipc.dispatch({ target: 'settings', fn: 'get', args: ['bar', 'position'] });
		assert.equal(twoArgGet.ok, true);
		assert.equal(twoArgGet.result.value, 'top');

		const singleLine = await host.ipc.dispatch({
			target: 'settings',
			fn: 'get',
			args: ['bar.floating', '', 'text']
		});
		assert.equal(singleLine.ok, true);
		assert.match(singleLine.result, /^bar\.floating = true/);

		// settings.set validates boolean, slider range, and select options
		const badBool = await host.ipc.dispatch({
			target: 'settings',
			fn: 'set',
			args: ['bar.floating', 'nope']
		});
		assert.equal(badBool.ok, false);
		assert.match(badBool.error, /expected boolean/);

		const badRange = await host.ipc.dispatch({
			target: 'settings',
			fn: 'set',
			args: ['bar.height', '999']
		});
		assert.equal(badRange.ok, false);
		assert.match(badRange.error, /outside valid range 24\.\.64px/);

		const badSelect = await host.ipc.dispatch({
			target: 'settings',
			fn: 'set',
			args: ['bar.position', 'left']
		});
		assert.equal(badSelect.ok, false);
		assert.match(badSelect.error, /expected one of \(top, bottom\)/);

		// Valid mutations (owned & live) + reset
		const okSet = await host.ipc.dispatch({
			target: 'settings',
			fn: 'set',
			args: ['bar.floating', 'false']
		});
		assert.equal(okSet.ok, true);
		assert.equal(okSet.result.previous, true);
		assert.equal(okSet.result.value, false);
		assert.equal(host.getSetting('bar', 'floating'), false);

		const liveSet = await host.ipc.dispatch({
			target: 'settings',
			fn: 'set',
			args: ['bar.mute', 'true']
		});
		assert.equal(liveSet.ok, true);
		assert.equal(liveMute, true);

		const resetRes = await host.ipc.dispatch({
			target: 'settings',
			fn: 'reset',
			args: ['bar.floating']
		});
		assert.equal(resetRes.ok, true);
		assert.equal(resetRes.result.value, true);

		// host.complete candidates
		const compTargets = await host.ipc.dispatch({ target: 'host', fn: 'complete', args: ['targets', 'b'] });
		assert.equal(compTargets.ok, true);
		assert.deepEqual(compTargets.result, ['bar']);

		const compMethods = await host.ipc.dispatch({
			target: 'host',
			fn: 'complete',
			args: ['methods', 'r', 'bar']
		});
		assert.equal(compMethods.ok, true);
		assert.deepEqual(compMethods.result, ['resize']);

		const compSettings = await host.ipc.dispatch({
			target: 'host',
			fn: 'complete',
			args: ['settings', 'bar.h']
		});
		assert.equal(compSettings.ok, true);
		assert.deepEqual(compSettings.result, ['bar.height']);

		const compPages = await host.ipc.dispatch({
			target: 'host',
			fn: 'complete',
			args: ['pages', 'work']
		});
		assert.equal(compPages.ok, true);
		assert.deepEqual(compPages.result, ['workspace/bar']);
	} finally {
		await host.stop();
	}
});

test('sauce CLI help & bash/zsh/fish completion generators work cleanly', () => {
	const help = spawnSync(BIN, ['--help'], { encoding: 'utf8' });
	assert.equal(help.status, 0);
	assert.match(help.stdout, /sauce get \[module\.key \| module\]/);
	assert.match(help.stdout, /sauce set <module\.key> <value>/);
	assert.match(help.stdout, /sauce describe \[target\] \[method\]/);
	assert.match(help.stdout, /sauce completions <bash\|zsh\|fish>/);

	for (const sh of ['bash', 'zsh', 'fish']) {
		const res = spawnSync(BIN, ['completions', sh], { encoding: 'utf8' });
		assert.equal(res.status, 0, `${sh} completions failed: ${res.stderr}`);
		assert.ok(res.stdout.includes('__complete'), `${sh} completions missing __complete hook`);
	}

	const bashCheck = spawnSync('bash', ['-n', '-c', spawnSync(BIN, ['completions', 'bash'], { encoding: 'utf8' }).stdout], {
		encoding: 'utf8'
	});
	assert.equal(bashCheck.status, 0, `bash syntax check failed: ${bashCheck.stderr}`);
});
