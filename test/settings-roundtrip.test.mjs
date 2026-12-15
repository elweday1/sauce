import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

import {
	ShellHost,
	ModuleLoader,
	HostCssLoader,
	HostThemeManager,
	extractPatchFromPixels,
	parseHostConfig,
	HOST_API_VERSION,
	defineSettings,
	owned,
	live
} from '../src/host/index.ts';
import {
	DEFAULT_SETTINGS_CATEGORIES,
	DEFAULT_SETTINGS_PAGES,
	SettingsRegistry
} from '../src/host/settings.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function walkManifests(dir, out = []) {
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walkManifests(full, out);
		} else if (entry.name === 'manifest.json') {
			out.push(full);
		}
	}
	return out;
}

const CJS_PROXY_STUB = `
	const noop = () => {};
	const makeProxy = () => {
		const fn = function () {};
		Object.assign(fn, {
			__esModule: true,
			JsonStore: class {
				constructor(opts) {
					this.current = structuredClone(opts?.defaults ?? {});
					this.dirty = false;
				}
				reload() {}
				set(v) {
					this.current = v;
				}
				flush() {}
				async flushAsync() {}
				destroy() {}
			},
			SignalScope: class {
				connect() {}
				add() {}
				timeout() {
					return noop;
				}
				dispose() {}
			},
			MonitorQuery: class {},
			getStateDir: (app = 'shell') => '/tmp/sauce-test-state/' + app,
			getConfigDir: (app = 'shell') => '/tmp/sauce-test-config/' + app,
			getDataDir: (app = 'shell') => '/tmp/sauce-test-data/' + app,
			getCacheDir: (app = 'shell') => '/tmp/sauce-test-cache/' + app,
			getMonitors: () => [],
			listSystemFontFamilies: () => [],
			monitors: { all: [] },
			desktopStyle: { reducedMotion: false, highContrast: false, getToken: () => undefined },
			getGI: () => null,
			isGjsEnvironment: () => false,
			getDbusConnection: () => null,
			buildInterfaceXml: () => '<node/>',
			packVariant: (_s, v) => v,
			unpackVariant: (v) => v,
			callDbusMethod: async () => null,
			getDbusProperty: async () => null,
			setDbusProperty: async () => {},
			getAllDbusProperties: async () => ({}),
			watchDbusName: () => noop,
			watchObjectManager: () => noop,
			createDbusProxy: () => ({}),
			exportDbusService: () => ({
				emitSignal: noop,
				notifyPropertiesChanged: noop,
				unexport: noop
			}),
			announce: noop,
			copyToClipboard: noop,
			getApp: () => null,
			isReducedMotion: () => false,
			readClipboardText: async () => null,
			watchClipboard: () => noop,
			getA11yStore: () => ({ subscribe: () => noop }),
			applyA11yGlobally: noop,
			applyA11yToWindow: noop,
			classifyDevice: () => ({ category: 'speaker', icon: 'speaker' }),
			batteryLevelIcon: () => 'battery_full',
			formatTime12H: () => '12:00 PM'
		});
		return new Proxy(fn, {
			get(t, prop) {
				if (prop in t) return t[prop];
				if (prop === 'then') return undefined;
				if (prop === Symbol.toPrimitive) return () => '';
				return makeProxy();
			},
			apply() {
				return makeProxy();
			},
			construct() {
				return makeProxy();
			}
		});
	};
	module.exports = makeProxy();
`;

async function loadModuleBehaviorForSchema(entryAbsPath) {
	const relEntry = `./${path.relative(ROOT, entryAbsPath).replaceAll('\\', '/')}`;
	const built = await esbuild.build({
		stdin: {
			contents: `import * as mod from ${JSON.stringify(relEntry)};\nexport const __mod = mod;`,
			resolveDir: ROOT,
			loader: 'ts',
			sourcefile: path.join(ROOT, '__schema_scan_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		mainFields: ['module', 'main'],
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'settings-schema-scan-plugin',
				setup(build) {
					build.onResolve({ filter: /\.(svelte|css|svg|glsl|frag|vert|png|jpg)$/ }, (args) => ({
						path: args.path,
						namespace: 'stub-asset'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-asset' }, () => ({
						contents: 'export default {};',
						loader: 'js'
					}));
					build.onResolve({ filter: /^gi:\/\// }, (args) => ({
						path: args.path,
						namespace: 'stub-proxy'
					}));
					build.onResolve({ filter: /^#host$/ }, () => ({
						path: path.join(ROOT, 'src/host/index.ts')
					}));
					build.onResolve({ filter: /^#host\/(native|env)$/ }, (args) => ({
						path: path.join(ROOT, `src/host/${args.path.slice('#host/'.length)}.ts`)
					}));
					build.onResolve(
						{ filter: /^#sys\/(fs|process|desktop|dbus|socket|storage|dialog|types|dmabuf)$/ },
						(args) => ({
							path: path.join(ROOT, `src/sys/${args.path.slice('#sys/'.length)}.ts`)
						})
					);
					build.onResolve({ filter: /^#sys$/ }, () => ({
						path: path.join(ROOT, 'src/sys/index.ts')
					}));
					build.onResolve({ filter: /^#(gtk|ui|kit)(\/.*)?$/ }, (args) => ({
						path: args.path,
						namespace: 'stub-proxy'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-proxy' }, () => ({
						contents: CJS_PROXY_STUB,
						loader: 'js'
					}));
					build.onResolve({ filter: /^svelte\/reactivity$/ }, () => ({
						path: 'svelte-reactivity-stub',
						namespace: 'stub-svelte-reactivity'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-svelte-reactivity' }, () => ({
						contents:
							'export const createSubscriber = () => () => {}; export class SvelteMap extends Map {} export class SvelteSet extends Set {}',
						loader: 'js'
					}));
					build.onLoad({ filter: /\.svelte\.ts$/ }, async (args) => {
						const raw = await fs.promises.readFile(args.path, 'utf8');
						const stripped = await esbuild.transform(raw, {
							loader: 'ts',
							sourcefile: args.path,
							tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } }
						});
						const compiled = compileModule(stripped.code, {
							filename: args.path,
							generate: 'client',
							dev: false
						});
						return { contents: compiled.js.code, loader: 'js' };
					});
				}
			}
		]
	});

	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
	);
	return (
		mod.__mod.default ??
		Object.values(mod.__mod).find((v) => v && typeof v === 'object' && 'settings' in v) ??
		null
	);
}

test('1. Nested dot-path getSetting/setSetting/resetSetting/getModuleSettings + copy-on-write & flat-key compatibility', async () => {
	let liveMirror = 'balanced';
	const ownedHookCalls = [];
	const loader = new ModuleLoader({ userConfigRoot: '/nonexistent/shell-test' });
	loader.registerBuiltinModule('keep-awake', {
		manifest: { id: 'keep-awake', apiVersion: HOST_API_VERSION },
		load: async () => ({
			settings: defineSettings({
				moduleId: 'keep-awake',
				pages: [
					{
						id: 'hardware/power',
						category: 'hardware',
						label: 'Power',
						description: 'Power and Game Mode',
						icon: 'bolt',
						order: 10
					}
				],
				groups: [
					{
						id: 'game-mode',
						page: 'hardware/power',
						title: 'Game Mode',
						fields: [
							owned.toggle('gameMode.autoFullscreen', false, {
								label: 'Auto-enable on Fullscreen'
							}),
							owned.toggle('gameMode.inhibitIdle', true, {
								label: 'Keep Screen Awake'
							}),
							owned.slider('gameMode.boostDelayMs', 250, {
								label: 'Boost Delay',
								min: 0,
								max: 2000,
								step: 50,
								unit: 'ms'
							}),
							owned.select(
								'gameMode.profile',
								'performance',
								[
									{ value: 'balanced', label: 'Balanced' },
									{ value: 'performance', label: 'Performance' }
								],
								{ label: 'Power Profile' }
							),
							owned.text('reason', 'User toggled Keep Awake', {
								label: 'Reason'
							}),
							owned.toggle('deep.nested.flag', false, {
								label: 'Deep Nested Flag',
								set: (v) => {
									ownedHookCalls.push(v);
								}
							}),
							live.select(
								'gameMode.liveProfile',
								[
									{ value: 'balanced', label: 'Balanced' },
									{ value: 'performance', label: 'Performance' }
								],
								{
									label: 'Live Profile',
									defaultValue: 'balanced',
									get: () => liveMirror,
									set: (v) => {
										liveMirror = v;
									}
								}
							)
						]
					}
				]
			})
		})
	});

	const cfg = parseHostConfig({
		mode: 'minimal',
		modules: {
			'keep-awake': {
				enabled: true,
				options: {
					reason: 'Gaming',
					gameMode: {
						autoFullscreen: true,
						inhibitIdle: true
					},
					// Legacy flat dotted key present alongside nested object (nested must take precedence;
					// fallback applies when nested is absent).
					'gameMode.boostDelayMs': 500
				}
			}
		}
	}).config;

	const host = new ShellHost({ config: cfg, loader, css: new HostCssLoader() });
	await host.start();

	try {
		const active = host.getActiveModule('keep-awake');
		assert.ok(active);

		// Nested + legacy flat + default fallbacks
		assert.equal(host.getSetting('keep-awake', 'gameMode.autoFullscreen', false), true);
		assert.equal(host.getSetting('keep-awake', 'gameMode.inhibitIdle', false), true);
		assert.equal(host.getSetting('keep-awake', 'gameMode.boostDelayMs', 250), 500);
		assert.equal(host.getSetting('keep-awake', 'gameMode.profile', 'performance'), 'performance');
		assert.equal(host.getSetting('keep-awake', 'reason', ''), 'Gaming');

		// getModuleSettings() returns a deep clone (mutating it cannot corrupt host config)
		const snapSettings = host.getModuleSettings('keep-awake');
		snapSettings.gameMode.autoFullscreen = false;
		assert.equal(host.getSetting('keep-awake', 'gameMode.autoFullscreen', false), true);

		// Recursive copy-on-write cloning on setSetting() + live update of active.handle.config
		const prevOpts = host.config.modules['keep-awake'].options;
		const prevNested = prevOpts.gameMode;
		const events = [];
		const unsub = host.on('host:setting-changed', (ev) => events.push(ev));

		await host.setSetting('keep-awake', 'gameMode.autoFullscreen', false);

		assert.notEqual(host.config.modules['keep-awake'].options, prevOpts);
		assert.notEqual(host.config.modules['keep-awake'].options.gameMode, prevNested);
		assert.equal(prevNested.autoFullscreen, true, 'previous nested reference must remain untouched');
		assert.equal(host.config.modules['keep-awake'].options.gameMode.autoFullscreen, false);
		assert.equal(host.config.modules['keep-awake'].options.gameMode.inhibitIdle, true);
		assert.equal(active.config.gameMode.autoFullscreen, false);
		assert.equal(active.config.gameMode.inhibitIdle, true);
		assert.notEqual(
			active.config.gameMode,
			host.config.modules['keep-awake'].options.gameMode,
			'active handle config must remain isolated from host config options'
		);
		assert.deepEqual(events.at(-1), {
			moduleId: 'keep-awake',
			key: 'gameMode.autoFullscreen',
			value: false
		});

		// Writing to a key that previously only existed as a legacy flat key migrates cleanly to nested
		await host.setSetting('keep-awake', 'gameMode.boostDelayMs', 750);
		assert.equal(host.config.modules['keep-awake'].options.gameMode.boostDelayMs, 750);
		assert.equal('gameMode.boostDelayMs' in host.config.modules['keep-awake'].options, false);
		assert.equal(active.config.gameMode.boostDelayMs, 750);
		assert.equal('gameMode.boostDelayMs' in active.config, false);
		assert.equal(host.getSetting('keep-awake', 'gameMode.boostDelayMs'), 750);

		// Flat keys remain 100% compatible
		await host.setSetting('keep-awake', 'reason', 'Cinema');
		assert.equal(host.config.modules['keep-awake'].options.reason, 'Cinema');
		assert.equal(active.config.reason, 'Cinema');
		assert.equal(host.getSetting('keep-awake', 'reason'), 'Cinema');

		// 3-segment nested dot-path round-trip + reset with undefined prunes empty intermediate objects
		await host.setSetting('keep-awake', 'deep.nested.flag', true);
		assert.equal(host.config.modules['keep-awake'].options.deep.nested.flag, true);
		assert.equal(active.config.deep.nested.flag, true);
		const beforeResetDeep = host.config.modules['keep-awake'].options.deep;
		await host.resetSetting('keep-awake', 'deep.nested.flag', undefined);
		assert.equal(beforeResetDeep.nested.flag, true, 'copy-on-write on reset preserves prior snapshot');
		assert.equal(host.config.modules['keep-awake'].options.deep, undefined);
		assert.equal(active.config.deep, undefined);

		// Legacy flat key reset with undefined removes flat key without creating empty parent objects
		host.config.modules['keep-awake'].options['legacyGroup.onlyFlat'] = 'stale';
		active.config['legacyGroup.onlyFlat'] = 'stale';
		assert.equal(host.getSetting('keep-awake', 'legacyGroup.onlyFlat'), 'stale');
		await host.resetSetting('keep-awake', 'legacyGroup.onlyFlat', undefined);
		assert.equal(host.getSetting('keep-awake', 'legacyGroup.onlyFlat'), undefined);
		assert.equal('legacyGroup.onlyFlat' in host.config.modules['keep-awake'].options, false);
		assert.equal(host.config.modules['keep-awake'].options.legacyGroup, undefined);
		assert.equal('legacyGroup.onlyFlat' in active.config, false);

		// Reject prototype-pollution and malformed dot paths
		await assert.rejects(() => host.setSetting('keep-awake', '__proto__.polluted', true), /Invalid setting key/);
		await assert.rejects(() => host.setSetting('keep-awake', 'gameMode..autoFullscreen', true), /Invalid setting key/);
		await assert.rejects(() => host.resetSetting('keep-awake', 'constructor.prototype', true), /Invalid setting key/);
		assert.equal(({}).polluted, undefined);

		// IPC settings.keys does not emit bogus parent object descriptors
		const keysRes = await host.ipc.dispatch({ target: 'settings', method: 'keys', args: ['keep-awake'] });
		assert.equal(keysRes.ok, true);
		assert.equal(keysRes.result.some((d) => d.id === 'keep-awake.gameMode'), false);
		assert.equal(
			keysRes.result.some((d) => d.id === 'keep-awake.gameMode.autoFullscreen' && d.value === false),
			true
		);

		// IPC settings.set validates nested dot-path schemas and runs field.set
		const badNestedBool = await host.ipc.dispatch({
			target: 'settings',
			method: 'set',
			args: ['keep-awake.gameMode.autoFullscreen', 'notabool']
		});
		assert.equal(badNestedBool.ok, false);
		assert.match(badNestedBool.error, /expected boolean/);

		const badNestedRange = await host.ipc.dispatch({
			target: 'settings',
			method: 'set',
			args: ['keep-awake.gameMode.boostDelayMs', '99999']
		});
		assert.equal(badNestedRange.ok, false);
		assert.match(badNestedRange.error, /outside valid range/);

		const badNestedSelect = await host.ipc.dispatch({
			target: 'settings',
			method: 'set',
			args: ['keep-awake', 'gameMode.profile', 'turbo']
		});
		assert.equal(badNestedSelect.ok, false);
		assert.match(badNestedSelect.error, /expected one of \(balanced, performance\)/);

		// IPC settings.set + settings.get + settings.reset round-trip (owned + field.set + live)
		const ipcSetOwned = await host.ipc.dispatch({
			target: 'settings',
			method: 'set',
			args: ['keep-awake.deep.nested.flag', 'true']
		});
		assert.equal(ipcSetOwned.ok, true);
		assert.equal(ipcSetOwned.result.value, true);
		assert.deepEqual(ownedHookCalls, [true]);
		assert.equal(host.getSetting('keep-awake', 'deep.nested.flag'), true);

		const ipcGetOwned = await host.ipc.dispatch({
			target: 'settings',
			method: 'get',
			args: ['keep-awake.deep.nested.flag']
		});
		assert.equal(ipcGetOwned.ok, true);
		assert.equal(ipcGetOwned.result.value, true);

		const ipcGetText = await host.ipc.dispatch({
			target: 'settings',
			method: 'get',
			args: ['keep-awake.deep.nested.flag', '', 'text']
		});
		assert.equal(ipcGetText.ok, true);
		assert.match(ipcGetText.result, /^keep-awake\.deep\.nested\.flag = true/);

		const ipcSetThreeArg = await host.ipc.dispatch({
			target: 'settings',
			method: 'set',
			args: ['keep-awake', 'gameMode.autoFullscreen', 'true']
		});
		assert.equal(ipcSetThreeArg.ok, true);
		assert.equal(host.getSetting('keep-awake', 'gameMode.autoFullscreen'), true);
		assert.equal(active.config.gameMode.autoFullscreen, true);

		const ipcSetLive = await host.ipc.dispatch({
			target: 'settings',
			method: 'set',
			args: ['keep-awake.gameMode.liveProfile', 'performance']
		});
		assert.equal(ipcSetLive.ok, true);
		assert.equal(liveMirror, 'performance');

		const ipcGetLive = await host.ipc.dispatch({
			target: 'settings',
			method: 'get',
			args: ['keep-awake', 'gameMode.liveProfile']
		});
		assert.equal(ipcGetLive.ok, true);
		assert.equal(ipcGetLive.result.value, 'performance');

		const ipcResetOwned = await host.ipc.dispatch({
			target: 'settings',
			method: 'reset',
			args: ['keep-awake.deep.nested.flag']
		});
		assert.equal(ipcResetOwned.ok, true);
		assert.equal(ipcResetOwned.result.value, false);
		assert.deepEqual(ownedHookCalls, [true, false]);
		assert.equal(host.getSetting('keep-awake', 'deep.nested.flag'), false);
		assert.equal(active.config.deep.nested.flag, false);

		const ipcResetLive = await host.ipc.dispatch({
			target: 'settings',
			method: 'reset',
			args: ['keep-awake.gameMode.liveProfile']
		});
		assert.equal(ipcResetLive.ok, true);
		assert.equal(liveMirror, 'balanced');

		// Undo works for nested dot-path keys too
		const ipcSetDelay = await host.ipc.dispatch({
			target: 'settings',
			method: 'set',
			args: ['keep-awake.gameMode.boostDelayMs', '1000']
		});
		assert.equal(ipcSetDelay.ok, true);
		assert.equal(host.getSetting('keep-awake', 'gameMode.boostDelayMs'), 1000);
		const undoRes = await host.ipc.dispatch({ target: 'host', method: 'undo', args: ['json'] });
		assert.equal(undoRes.ok, true);
		assert.equal(host.getSetting('keep-awake', 'gameMode.boostDelayMs'), 750);

		unsub();
	} finally {
		await host.stop();
	}
});

test('2. enableModule() clears failedModules when a previously failed or quarantined module recovers', async () => {
	let shouldFailDep = true;
	let shouldFailFlaky = true;
	let flakyCtx = null;

	const loader = new ModuleLoader({ userConfigRoot: '/nonexistent/shell-test' });
	loader.registerBuiltinModule('healthy', {
		manifest: { id: 'healthy', apiVersion: HOST_API_VERSION },
		load: async () => ({ start() {} })
	});
	loader.registerBuiltinModule('dep-svc', {
		manifest: { id: 'dep-svc', apiVersion: HOST_API_VERSION, provides: 'dep-cap' },
		load: async () => ({
			start(ctx) {
				if (shouldFailDep) throw new Error('dep daemon unavailable');
				ctx.provide('dep-cap', { ok: true });
			}
		})
	});
	loader.registerBuiltinModule('consumer', {
		manifest: {
			id: 'consumer',
			apiVersion: HOST_API_VERSION,
			requires: { capabilities: ['dep-cap'] }
		},
		load: async () => ({ start() {} })
	});
	loader.registerBuiltinModule('flaky', {
		manifest: { id: 'flaky', apiVersion: HOST_API_VERSION },
		load: async () => ({
			start(ctx) {
				if (shouldFailFlaky) throw new Error('flaky boot failure');
				flakyCtx = ctx;
			}
		})
	});

	const host = new ShellHost({
		config: parseHostConfig({
			mode: 'minimal',
			modules: { healthy: true, consumer: true, flaky: true }
		}).config,
		loader,
		css: new HostCssLoader(),
		onWarn: () => {},
		onError: () => {}
	});

	await host.start();
	try {
		assert.deepEqual(
			new Set(host.getFailedModules().map((f) => f.id)),
			new Set(['dep-svc', 'consumer', 'flaky'])
		);

		// Recovering `flaky` when it still fails must keep it in failedModules
		await assert.rejects(() => host.enableModule('flaky'), /flaky boot failure/);
		assert.equal(host.getFailedModules().some((f) => f.id === 'flaky'), true);

		// Fix `flaky` and recover via enableModule(): must remove `flaky` from failedModules
		shouldFailFlaky = false;
		await host.enableModule('flaky');
		assert.ok(host.getActiveModule('flaky'));
		assert.equal(host.getFailedModules().some((f) => f.id === 'flaky'), false);

		// Quarantine `flaky` at runtime, then recover via enableModule(): must clear failedModules again
		flakyCtx.reportFault(new Error('runtime crash'), 'render');
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(host.getActiveModule('flaky'), undefined);
		assert.equal(host.getFailedModules().some((f) => f.id === 'flaky' && f.reason === 'runtime-fault'), true);

		await host.enableModule('flaky');
		assert.ok(host.getActiveModule('flaky'));
		assert.equal(host.getFailedModules().some((f) => f.id === 'flaky'), false);

		// Recovering `consumer` after fixing `dep-svc` clears BOTH `dep-svc` and `consumer` from failedModules
		shouldFailDep = false;
		await host.enableModule('consumer');
		assert.ok(host.getActiveModule('dep-svc'));
		assert.ok(host.getActiveModule('consumer'));
		assert.deepEqual(host.getFailedModules(), []);
		const statusRes = await host.ipc.dispatch({ target: 'host', method: 'status', args: [] });
		assert.equal(statusRes.ok, true);
		assert.equal(statusRes.result.failedModuleCount, 0);
	} finally {
		await host.stop();
	}
});

test('3. supportsDynamicWallpaperPalette() respects manifest.wallpaper.dynamic patch and @static-palette CSS guard', async () => {
	const pixels = new Uint8Array(16 * 16 * 4);
	for (let i = 0; i < 16 * 16; i++) {
		pixels[i * 4 + 0] = 224;
		pixels[i * 4 + 1] = 112;
		pixels[i * 4 + 2] = 44;
		pixels[i * 4 + 3] = 255;
	}
	const patch = extractPatchFromPixels(pixels, 16, 16, 4, 16 * 4);
	assert.ok(patch);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-wp-dynamic-'));
	try {
		const themesDir = path.join(tmpDir, 'themes');
		const statePath = path.join(tmpDir, 'theme_state.json');

		fs.mkdirSync(path.join(themesDir, 'glass'), { recursive: true });
		fs.writeFileSync(
			path.join(themesDir, 'glass', 'theme.json'),
			JSON.stringify({
				label: 'Glass',
				modes: ['dark', 'light'],
				wallpaper: { dynamic: true, scheme: 'vibrant' },
				palette: {
					dark: { primary: '#6ea8fe', secondary: '#9ec5fe', bg: '#0c0f16', surface: '#111520', fg: '#f3f6fc' },
					light: { primary: '#2563eb', secondary: '#3b82f6', bg: '#eef2f8', surface: '#f6f8fc', fg: '#141821' }
				}
			})
		);

		fs.mkdirSync(path.join(themesDir, 'paper'), { recursive: true });
		fs.writeFileSync(
			path.join(themesDir, 'paper', 'theme.json'),
			JSON.stringify({
				label: 'Paper',
				modes: ['dark', 'light'],
				wallpaper: { dynamic: false, scheme: 'fidelity' },
				palette: {
					dark: { primary: '#ff4d00', secondary: '#ff7a3d', bg: '#0a0a0c', surface: '#111114', fg: '#f4f4f0' },
					light: { primary: '#c23200', secondary: '#e04800', bg: '#e9e5dc', surface: '#f3f0e8', fg: '#111114' }
				}
			})
		);

		fs.writeFileSync(
			path.join(themesDir, 'css-dynamic.css'),
			'/* @theme-label CSS Dynamic\n * @dynamic-palette\n */\n:root { --shell-primary: #3584e4; }\n'
		);

		fs.mkdirSync(path.join(themesDir, 'css-static'), { recursive: true });
		fs.writeFileSync(
			path.join(themesDir, 'css-static', 'theme.css'),
			'/* @theme-label CSS Static\n * @static-palette\n */\n:root { --shell-primary: #888888; }\n'
		);
		fs.writeFileSync(
			path.join(themesDir, 'css-static', 'theme.json'),
			JSON.stringify({
				label: 'CSS Static',
				modes: ['dark'],
				wallpaper: { dynamic: false },
				palette: { dark: { primary: '#888888', secondary: '#aaaaaa', bg: '#101010', surface: '#181818', fg: '#ffffff' } }
			})
		);

		fs.writeFileSync(
			statePath,
			JSON.stringify({
				style: 'paper',
				mode: 'dark',
				lastDarkStyle: 'paper',
				autoWallpaperTheme: false,
				customPatch: patch
			})
		);

		const host = new ShellHost({
			config: parseHostConfig({ mode: 'minimal', theme: { style: 'paper' } }).config,
			css: new HostCssLoader({ applyCss: () => {} })
		});
		const mgr = new HostThemeManager({
			host,
			mode: 'minimal',
			themesDir,
			statePath
		});
		await mgr.start();

		try {
			// 1. Paper defaults to wallpaper.dynamic = false -> static primary applies even with extractedPatch
			assert.equal(mgr.style, 'paper');
			assert.equal(mgr.getSnapshot().primary, '#ff4d00');
			assert.equal(host.css.getLayer('theme:dynamic-palette')?.css ?? '', '');

			// 2. Patching wallpaper.dynamic = true via IPC enables dynamic palette live on Paper
			const patchOn = await host.ipc.dispatch({
				target: 'theme',
				method: 'patch',
				args: [JSON.stringify({ wallpaper: { dynamic: true } })]
			});
			assert.equal(patchOn.ok, true);
			assert.notEqual(mgr.getSnapshot().primary, '#ff4d00');
			assert.equal(mgr.getSnapshot().manifest?.wallpaper?.dynamic, true);
			assert.ok(host.css.getLayer('theme:dynamic-palette')?.css.includes(mgr.getSnapshot().primary));

			// 3. Patching wallpaper.dynamic = false reverts live back to Paper's static primary
			await mgr.patchActiveManifest({ wallpaper: { dynamic: false } });
			assert.equal(mgr.getSnapshot().primary, '#ff4d00');
			assert.equal(mgr.getSnapshot().manifest?.wallpaper?.dynamic, false);
			assert.equal(host.css.getLayer('theme:dynamic-palette')?.css ?? '', '');

			// 4. Glass defaults to wallpaper.dynamic = true, and patching false disables it live
			await mgr.setStyle('glass', false);
			assert.notEqual(mgr.getSnapshot().primary, '#6ea8fe');
			await mgr.patchActiveManifest({ wallpaper: { dynamic: false } });
			assert.equal(mgr.getSnapshot().primary, '#6ea8fe');

			// 5. Legacy CSS @dynamic-palette falls back to meta.dynamicPalette, still overridable by patch
			await mgr.setStyle('css-dynamic', false);
			assert.notEqual(mgr.getSnapshot().primary, '#3584e4');
			await mgr.patchActiveManifest({ wallpaper: { dynamic: false } });
			assert.equal(mgr.getSnapshot().primary, '#3584e4');

			// 6. Custom CSS @static-palette blocks dynamic palette even if manifest.wallpaper.dynamic is patched true
			await mgr.setStyle('css-static', false);
			assert.equal(mgr.getSnapshot().primary, '#888888');
			await mgr.patchActiveManifest({ wallpaper: { dynamic: true } });
			assert.equal(mgr.getSnapshot().primary, '#888888');
		} finally {
			mgr.dispose();
			await host.stop();
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('4. Every module settings schema across src/modules/ passes integrity, range, select, page, and owned round-trip checks', async () => {
	const manifests = walkManifests(path.join(ROOT, 'src', 'modules')).sort();
	assert.ok(manifests.length >= 50, `Expected >= 50 modules under src/modules/, found ${manifests.length}`);

	const loadedContributions = [];
	for (const manifestPath of manifests) {
		const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
		const dir = path.dirname(manifestPath);
		const tsEntry = path.join(dir, 'index.ts');
		const svelteTsEntry = path.join(dir, 'index.svelte.ts');
		const entryPath = fs.existsSync(tsEntry) ? tsEntry : svelteTsEntry;
		assert.ok(fs.existsSync(entryPath), `Missing index.ts/index.svelte.ts for module "${manifest.id}"`);

		const behavior = await loadModuleBehaviorForSchema(entryPath);
		assert.ok(behavior, `Failed to load module behavior for "${manifest.id}"`);
		if (behavior.settings) {
			loadedContributions.push({
				id: manifest.id,
				entryRel: path.relative(ROOT, entryPath),
				settings: behavior.settings
			});
		}
	}

	assert.ok(
		loadedContributions.length >= 20,
		`Expected >= 20 modules declaring settings, found ${loadedContributions.length}`
	);

	// Collect valid categories and pages from host defaults + all module declarations
	const validCategoryIds = new Set(DEFAULT_SETTINGS_CATEGORIES.map((c) => c.id));
	const validPageIds = new Set(DEFAULT_SETTINGS_PAGES.map((p) => p.id));

	for (const { id, settings } of loadedContributions) {
		assert.equal(
			settings.moduleId,
			id,
			`Module "${id}" declared settings.moduleId="${settings.moduleId}" instead of "${id}"`
		);
		for (const cat of settings.categories ?? []) {
			assert.ok(typeof cat.id === 'string' && cat.id.trim(), `Invalid category id in "${id}"`);
			validCategoryIds.add(cat.id);
		}
		for (const page of settings.pages ?? []) {
			assert.ok(typeof page.id === 'string' && page.id.trim(), `Invalid page id in "${id}"`);
			validPageIds.add(page.id);
		}
	}

	for (const { id, settings } of loadedContributions) {
		for (const page of settings.pages ?? []) {
			assert.ok(
				validCategoryIds.has(page.category),
				`Module "${id}" page "${page.id}" references unknown category "${page.category}"`
			);
			for (const rel of page.relatedPages ?? []) {
				assert.ok(
					validPageIds.has(rel),
					`Module "${id}" page "${page.id}" has invalid relatedPage "${rel}"`
				);
			}
		}
	}

	const registry = new SettingsRegistry();
	const seenModuleKeyPairs = new Set();
	const roundTripFields = [];

	for (const { id, settings } of loadedContributions) {
		registry.register(settings);

		if (settings.page !== undefined) {
			assert.ok(
				validPageIds.has(settings.page),
				`Module "${id}" top-level settings.page "${settings.page}" is not a valid declared page`
			);
		}

		for (const pane of settings.panes ?? []) {
			assert.ok(
				validPageIds.has(pane.page),
				`Module "${id}" pane "${pane.id}" targets undeclared page "${pane.page}"`
			);
		}

		for (const group of settings.groups ?? []) {
			assert.ok(
				typeof group.page === 'string' && group.page.trim().length > 0 && validPageIds.has(group.page),
				`Module "${id}" group "${group.id}" has invalid/undeclared page "${group.page}"`
			);
			const slashIdx = group.page.indexOf('/');
			assert.ok(
				slashIdx > 0 && validCategoryIds.has(group.page.slice(0, slashIdx)),
				`Module "${id}" group "${group.id}" page "${group.page}" does not start with a valid category ID`
			);

			for (const field of group.fields) {
				const pairKey = `${settings.moduleId}::${field.key}`;
				assert.equal(
					seenModuleKeyPairs.has(pairKey),
					false,
					`Duplicate (moduleId, key) pair detected: "${pairKey}"`
				);
				seenModuleKeyPairs.add(pairKey);

				for (const targetPage of field.alsoIn ?? []) {
					assert.ok(
						validPageIds.has(targetPage),
						`Field "${pairKey}" alsoIn references undeclared page "${targetPage}"`
					);
				}

				if (field.kind === 'slider' || field.kind === 'number') {
					assert.equal(typeof field.min, 'number', `${pairKey} missing numeric min`);
					assert.equal(typeof field.max, 'number', `${pairKey} missing numeric max`);
					assert.equal(typeof field.defaultValue, 'number', `${pairKey} missing numeric defaultValue`);
					assert.ok(
						Number.isFinite(field.min) &&
							Number.isFinite(field.max) &&
							Number.isFinite(field.defaultValue) &&
							field.min <= field.defaultValue &&
							field.defaultValue <= field.max,
						`${pairKey} out of range: min=${field.min}, default=${field.defaultValue}, max=${field.max}`
					);
					assert.ok(
						typeof field.step === 'number' && Number.isFinite(field.step) && field.step > 0,
						`${pairKey} must have valid step > 0, got ${String(field.step)}`
					);
				}

				if (field.kind === 'select') {
					assert.ok(
						Array.isArray(field.options) && field.options.length > 0,
						`${pairKey} select must declare at least 1 option`
					);
					const optVals = new Set();
					for (const opt of field.options) {
						assert.equal(
							optVals.has(opt.value),
							false,
							`${pairKey} duplicate select option value "${opt.value}"`
						);
						optVals.add(opt.value);
					}
					if (field.source === 'owned' || field.defaultValue !== undefined) {
						assert.ok(
							field.options.some((o) => o.value === field.defaultValue),
							`${pairKey} defaultValue ${JSON.stringify(field.defaultValue)} not in options [${[...optVals].join(', ')}]`
						);
					}
				}

				if (field.source === 'owned' && !field.hidden && field.kind !== 'action') {
					roundTripFields.push({ moduleId: settings.moduleId, field });
				}
			}
		}
	}

	assert.ok(registry.getResolvedPages().length > 0);
	assert.ok(roundTripFields.length >= 60, `Expected >= 60 owned fields, found ${roundTripFields.length}`);

	// Exercise real ShellHost round-trip (get -> set -> get -> reset -> get) across every owned field
	const host = new ShellHost({
		config: parseHostConfig({ mode: 'minimal' }).config,
		css: new HostCssLoader({ applyCss: () => {} })
	});
	await host.start();
	try {
		for (const { settings } of loadedContributions) {
			host.settings.register(settings);
		}

		for (const { moduleId, field } of roundTripFields) {
			assert.deepEqual(
				host.getSetting(moduleId, field.key, field.defaultValue),
				field.defaultValue,
				`Initial default mismatch for ${moduleId}.${field.key}`
			);

			let altValue;
			switch (field.kind) {
				case 'toggle':
					altValue = !field.defaultValue;
					break;
				case 'slider':
				case 'number': {
					const step = field.step ?? 1;
					altValue =
						field.defaultValue + step <= field.max
							? field.defaultValue + step
							: field.defaultValue - step >= field.min
								? field.defaultValue - step
								: field.defaultValue;
					break;
				}
				case 'select': {
					const other = field.options.find((o) => o.value !== field.defaultValue);
					altValue = other ? other.value : field.defaultValue;
					break;
				}
				case 'color':
					altValue = field.defaultValue === '#ffffff' ? '#3584e4' : '#ffffff';
					break;
				case 'text':
				case 'font':
				case 'path':
					altValue = `${String(field.defaultValue ?? '')}_test`;
					break;
				default:
					altValue = field.defaultValue;
			}

			if (!field.get && !field.set) {
				const setRes = await host.ipc.dispatch({
					target: 'settings',
					method: 'set',
					args: [`${moduleId}.${field.key}`, JSON.stringify(altValue)]
				});
				assert.equal(
					setRes.ok,
					true,
					`IPC settings.set failed for ${moduleId}.${field.key}: ${setRes.error}`
				);

				const getRes = await host.ipc.dispatch({
					target: 'settings',
					method: 'get',
					args: [`${moduleId}.${field.key}`]
				});
				assert.equal(getRes.ok, true);
				assert.deepEqual(
					getRes.result.value,
					altValue,
					`IPC settings.get mismatch after set for ${moduleId}.${field.key}`
				);

				const resetRes = await host.ipc.dispatch({
					target: 'settings',
					method: 'reset',
					args: [`${moduleId}.${field.key}`]
				});
				assert.equal(resetRes.ok, true);
				assert.deepEqual(
					host.getSetting(moduleId, field.key, field.defaultValue),
					field.defaultValue,
					`Reset mismatch for ${moduleId}.${field.key}`
				);
			} else {
				await host.setSetting(moduleId, field.key, altValue);
				assert.deepEqual(host.getSetting(moduleId, field.key, field.defaultValue), altValue);
				await host.resetSetting(moduleId, field.key, field.defaultValue);
				assert.deepEqual(host.getSetting(moduleId, field.key, field.defaultValue), field.defaultValue);
			}
		}
	} finally {
		await host.stop();
	}
});
