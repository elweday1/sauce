import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

import {
	ShellHost,
	ModuleLoader,
	HostCssLoader,
	HostThemeManager,
	extractPatchFromPixels,
	parseHostConfig,
	parseCliArgs,
	applyCliOverrides,
	buildRuntimeBridgeModuleCode,
	SHELL_RUNTIME_ABI_STAMP,
	SHELL_RUNTIME_BRIDGE_VERSION,
	HOST_API_VERSION
} from '../src/host/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function makeServiceRegistration(
	id,
	provides,
	priority,
	probeResult = true,
	state = { started: 0, stopped: 0 },
	manifestExtra = {}
) {
	return {
		manifest: {
			id,
			apiVersion: HOST_API_VERSION,
			provides,
			priority,
			...manifestExtra
		},
		load: async () => ({
			probe: () => probeResult,
			start(ctx) {
				state.started++;
				ctx.provide(provides, { id });
				return () => {
					state.stopped++;
				};
			}
		})
	};
}

test('10. All JSON presets parse cleanly with zero errors and zero warnings', () => {
	const presetsDir = path.join(root, 'presets');
	const presets = fs.readdirSync(presetsDir).filter((f) => f.endsWith('.json')).sort();
	assert.ok(presets.length > 0, 'Expected at least one JSON preset under presets/');
	for (const name of presets) {
		const filePath = path.join(presetsDir, name);
		const text = fs.readFileSync(filePath, 'utf8');
		const parsed = parseHostConfig(text, {
			filePath,
			readFile: (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null)
		});
		assert.equal(parsed.ok, true, `${name} had errors: ${JSON.stringify(parsed.errors)}`);
		assert.equal(parsed.errors.length, 0, `${name} parse errors`);
		assert.equal(parsed.warnings.length, 0, `${name} warnings: ${JSON.stringify(parsed.warnings)}`);
	}
});

test('11. Generic ctx.setProtected(true) blocks disable/reload without hardcoding any module name', async () => {
	const loader = new ModuleLoader();
	let activeCtx = null;
	loader.registerBuiltinModule('shield', {
		manifest: { id: 'shield', apiVersion: 1 },
		load: async () => ({
			start(ctx) {
				activeCtx = ctx;
				ctx.setProtected(true);
			}
		})
	});

	const cfg = parseHostConfig({ mode: 'minimal', modules: { shield: true } }).config;
	const host = new ShellHost({ config: cfg, loader });
	await host.start();

	assert.equal(host.isModuleProtected('shield'), true);
	await assert.rejects(() => host.disableModule('shield'), /protected/i);
	await assert.rejects(() => host.reloadModule('shield'), /protected/i);

	activeCtx.setProtected(false);
	assert.equal(host.isModuleProtected('shield'), false);
	await host.disableModule('shield');
	assert.equal(host.getActiveModules().length, 0);
	await host.stop();
});

test('12. Minimal standalone notifications-only mode loads ZERO unrelated service or UI modules', async () => {
	const loader = new ModuleLoader();
	const svcCounts = {
		notifications: { started: 0, stopped: 0 },
		compositor: { started: 0, stopped: 0 },
		audio: { started: 0, stopped: 0 },
		session: { started: 0, stopped: 0 }
	};

	loader.registerBuiltinModule(
		'notifications-daemon',
		makeServiceRegistration('notifications-daemon', 'notifications', 50, true, svcCounts.notifications)
	);
	loader.registerBuiltinModule(
		'niri',
		makeServiceRegistration('niri', 'compositor', 100, true, svcCounts.compositor)
	);
	loader.registerBuiltinModule(
		'pipewire',
		makeServiceRegistration('pipewire', 'audio', 100, true, svcCounts.audio)
	);
	loader.registerBuiltinModule(
		'logind-idle',
		makeServiceRegistration('logind-idle', 'session', 50, true, svcCounts.session)
	);

	let barLoaded = false;
	loader.registerBuiltinModule('notifications', {
		manifest: {
			id: 'notifications',
			apiVersion: 1,
			requires: { capabilities: ['notifications'] }
		},
		load: async () => ({
			style: async () => '.notif-card { padding: 8px; }',
			ipc: () => ({ status: () => ({ ok: true }) })
		})
	});
	loader.registerBuiltinModule('bar', {
		manifest: {
			id: 'bar',
			apiVersion: 1,
			requires: { capabilities: ['compositor', 'audio'] }
		},
		load: async () => {
			barLoaded = true;
			return {};
		}
	});

	const presetText = fs.readFileSync(path.join(root, 'presets', 'notifications-only.json'), 'utf8');
	const parsed = parseHostConfig(presetText);
	const host = new ShellHost({ config: parsed.config, loader, css: new HostCssLoader() });

	await host.start();
	assert.deepEqual(
		host.getActiveModules().map((m) => m.id),
		['notifications-daemon', 'notifications']
	);
	assert.equal(barLoaded, false, 'bar module must never be imported in notifications-only mode');
	assert.equal(svcCounts.notifications.started, 1);
	assert.equal(svcCounts.compositor.started, 0);
	assert.equal(svcCounts.audio.started, 0);
	assert.equal(svcCounts.session.started, 0);
	assert.ok(host.css.getModuleCss('notifications')?.includes('.notif-card'));
	assert.equal(host.css.getModuleCss('bar'), undefined);

	await host.stop();
	assert.equal(svcCounts.notifications.stopped, 1);
});

test('13. Unified manifest-first DAG auto-probe fallback, transitive children(), live reload, and cycle rejection', async () => {
	const loader = new ModuleLoader();
	const hwState = { z13: { started: 0, stopped: 0 }, std: { started: 0, stopped: 0 } };
	const compState = { niri: { started: 0, stopped: 0 }, generic: { started: 0, stopped: 0 } };
	let weatherLoaded = false;

	loader.registerBuiltinModule(
		'niri',
		makeServiceRegistration('niri', 'compositor', 100, false, compState.niri)
	);
	loader.registerBuiltinModule(
		'wayland-generic',
		makeServiceRegistration('wayland-generic', 'compositor', 10, true, compState.generic)
	);
	loader.registerBuiltinModule(
		'rog-z13',
		makeServiceRegistration('rog-z13', 'hardware', 100, false, hwState.z13)
	);
	loader.registerBuiltinModule(
		'standard-linux',
		makeServiceRegistration('standard-linux', 'hardware', 10, true, hwState.std)
	);
	loader.registerBuiltinModule(
		'upower',
		makeServiceRegistration('upower', 'battery', 60, true)
	);

	let workspacesStartCount = 0;
	const toList = (v) => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []);
	loader.registerBuiltinModule('bar', {
		manifest: { id: 'bar', apiVersion: 1 },
		load: async () => ({
			children: (cfg) => [...toList(cfg.start), ...toList(cfg.end)]
		})
	});
	loader.registerBuiltinModule('workspaces', {
		manifest: {
			id: 'workspaces',
			apiVersion: 1,
			requires: { capabilities: ['compositor'] }
		},
		load: async () => ({
			start: () => {
				workspacesStartCount++;
			}
		})
	});
	loader.registerBuiltinModule('battery', {
		manifest: {
			id: 'battery',
			apiVersion: 1,
			requires: { capabilities: ['battery'] },
			optional: { capabilities: ['hardware'] }
		},
		load: async () => ({})
	});
	loader.registerBuiltinModule('weather', {
		manifest: { id: 'weather', apiVersion: 1 },
		load: async () => {
			weatherLoaded = true;
			return {};
		}
	});

	const baseCfg = parseHostConfig({
		mode: 'minimal',
		modules: {
			bar: {
				enabled: true,
				options: { start: ['workspaces'], end: ['battery'] }
			}
		}
	}).config;
	const host = new ShellHost({ config: baseCfg, loader });
	await host.start();

	assert.equal(weatherLoaded, false, 'Unreferenced applet must never load');
	assert.equal(compState.niri.started, 0);
	assert.equal(compState.generic.started, 1, 'Must fall back to wayland-generic when niri probe is false');
	assert.equal(hwState.z13.started, 0);
	assert.equal(hwState.std.started, 1, 'Must fall back to standard-linux when rog-z13 probe is false');

	const activeIds = host.getActiveModules().map((m) => m.id);
	assert.ok(activeIds.indexOf('wayland-generic') < activeIds.indexOf('workspaces'));
	assert.ok(activeIds.indexOf('upower') < activeIds.indexOf('battery'));
	assert.ok(activeIds.indexOf('workspaces') < activeIds.indexOf('bar'));
	assert.ok(activeIds.indexOf('battery') < activeIds.indexOf('bar'));

	await host.reloadModule('workspaces');
	assert.equal(workspacesStartCount, 2);
	assert.equal(compState.generic.started, 1);

	const stripped = applyCliOverrides(baseCfg, parseCliArgs(['--without', 'bar']));
	await host.applyConfig(stripped);
	assert.equal(host.getActiveModules().length, 0);
	assert.equal(compState.generic.stopped, 1, 'Unused service module must stop when no module needs it');
	assert.equal(hwState.std.stopped, 1);

	await host.stop();

	// Circular dependency between two modules must be rejected with clear cycle diagnostic
	const cycleLoader = new ModuleLoader();
	cycleLoader.registerBuiltinModule(
		'svc-a',
		makeServiceRegistration('svc-a', 'cap-a', 50, true, undefined, {
			requires: { capabilities: ['cap-b'] }
		})
	);
	cycleLoader.registerBuiltinModule(
		'svc-b',
		makeServiceRegistration('svc-b', 'cap-b', 50, true, undefined, {
			requires: { capabilities: ['cap-a'] }
		})
	);
	const cycleHost = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { 'svc-a': true } }).config,
		loader: cycleLoader
	});
	await assert.rejects(() => cycleHost.start(), /Circular module dependency detected/i);
});

test('13b. Per-module fault isolation on start() and atomic fault-isolated applyConfig()', async () => {
	const loader = new ModuleLoader();
	loader.registerBuiltinModule('broken-svc', {
		manifest: { id: 'broken-svc', apiVersion: 1, provides: 'broken-cap', priority: 100 },
		load: async () => ({
			start() {
				throw new Error('D-Bus daemon exploded');
			}
		})
	});
	loader.registerBuiltinModule('dependent-mod', {
		manifest: {
			id: 'dependent-mod',
			apiVersion: 1,
			requires: { capabilities: ['broken-cap'] }
		},
		load: async () => ({
			start() {
				throw new Error('Should not have been invoked when required capability failed');
			}
		})
	});
	loader.registerBuiltinModule('healthy-mod', {
		manifest: { id: 'healthy-mod', apiVersion: 1 },
		load: async () => ({
			start() {}
		})
	});

	const failedEvents = [];
	const host = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { 'dependent-mod': true, 'healthy-mod': true } }).config,
		loader,
		onError: () => {},
		onWarn: () => {}
	});
	host.on('host:module-failed', (ev) => failedEvents.push(ev));

	await host.start();
	assert.equal(host.running, true);
	assert.deepEqual(
		host.getActiveModules().map((m) => m.id),
		['healthy-mod']
	);
	assert.equal(failedEvents.length, 2);
	assert.equal(failedEvents[0].id, 'broken-svc');
	assert.match(failedEvents[0].error, /D-Bus daemon exploded/);
	assert.equal(failedEvents[1].id, 'dependent-mod');
	assert.match(failedEvents[1].error, /broken-cap/);
	assert.equal(host.getFailedModules().length, 2);

	// Atomic applyConfig(): a circular dependency must NOT mutate host.config
	loader.registerBuiltinModule(
		'loop-a',
		makeServiceRegistration('loop-a', 'loop-cap-a', 50, true, undefined, {
			requires: { capabilities: ['loop-cap-b'] }
		})
	);
	loader.registerBuiltinModule(
		'loop-b',
		makeServiceRegistration('loop-b', 'loop-cap-b', 50, true, undefined, {
			requires: { capabilities: ['loop-cap-a'] }
		})
	);
	const prevConfigMode = host.config.mode;
	await assert.rejects(
		() => host.applyConfig(parseHostConfig({ mode: 'desktop', modules: { 'healthy-mod': true, 'loop-a': true } }).config),
		/Circular module dependency detected/i
	);
	assert.equal(host.config.mode, prevConfigMode, 'host.config must remain unchanged when graph resolution fails');

	// Quarantined applyConfig(): an unknown module is recorded as failed, siblings keep running
	await host.applyConfig(
		parseHostConfig({ mode: 'minimal', modules: { 'healthy-mod': true, 'nonexistent-mod': true } }).config
	);
	assert.deepEqual(
		host.getActiveModules().map((m) => m.id),
		['healthy-mod']
	);
	assert.ok(
		host.getFailedModules().some((f) => f.id === 'nonexistent-mod' && f.reason === 'load-error')
	);
	assert.ok(failedEvents.some((e) => e.id === 'nonexistent-mod' && /not found/i.test(e.error)));

	// Fault-isolated applyConfig(): broken newly added module emits host:module-failed while siblings apply
	loader.registerBuiltinModule('flaky-new', {
		manifest: { id: 'flaky-new', apiVersion: 1 },
		load: async () => ({
			start() {
				throw new Error('hot-reload crash');
			}
		})
	});
	loader.registerBuiltinModule('good-new', {
		manifest: { id: 'good-new', apiVersion: 1 },
		load: async () => ({ start() {} })
	});

	let configAppliedPayload = null;
	host.on('host:config-applied', (p) => {
		configAppliedPayload = p;
	});
	await host.applyConfig(
		parseHostConfig({ mode: 'minimal', modules: { 'healthy-mod': true, 'flaky-new': true, 'good-new': true } }).config
	);
	assert.ok(configAppliedPayload, 'host:config-applied must still emit after isolated module failure');
	assert.deepEqual(
		host.getActiveModules().map((m) => m.id),
		['healthy-mod', 'good-new']
	);
	assert.ok(failedEvents.some((e) => e.id === 'flaky-new' && /hot-reload crash/.test(e.error)));
	await host.stop();

	// If ZERO modules manage to start, start() must reject and tear down cleanly
	const allFailLoader = new ModuleLoader();
	allFailLoader.registerBuiltinModule('only-broken', {
		manifest: { id: 'only-broken', apiVersion: 1 },
		load: async () => ({
			start() {
				throw new Error('total boot failure');
			}
		})
	});
	const doomedHost = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { 'only-broken': true } }).config,
		loader: allFailLoader,
		onError: () => {}
	});
	await assert.rejects(() => doomedHost.start(), /All 1 module\(s\) failed to start/i);
	assert.equal(doomedHost.running, false);
});

test('13c. Runtime bridge resolves #ui/* subpaths cleanly and enforces ABI/version stamps', () => {
	const runBridge = (specifier, runtimeObj) => {
		const code = buildRuntimeBridgeModuleCode(specifier, '__TEST_SHELL_RT__');
		const mod = { exports: {} };
		const ctx = {
			globalThis: { __TEST_SHELL_RT__: runtimeObj },
			module: mod,
			exports: mod.exports
		};
		vm.runInNewContext(code, ctx);
		return mod.exports;
	};

	const fakeIcon = { name: 'IconComponent' };
	const fakeFormat = () => '12:00 PM';
	const validRt = {
		bridgeVersion: SHELL_RUNTIME_BRIDGE_VERSION,
		abiStamp: SHELL_RUNTIME_ABI_STAMP,
		'#ui': { Icon: fakeIcon, formatTime12H: fakeFormat },
		'#gtk': { ok: true }
	};

	// #ui/components/*.svelte resolves cleanly through the #ui barrel
	const iconMod = runBridge('#ui/components/Icon.svelte', validRt);
	assert.equal(iconMod.default, fakeIcon);
	assert.equal(iconMod.Icon, fakeIcon);

	// #ui/lib/* re-exported helpers resolve through #ui
	const fmtMod = runBridge('#ui/lib/format', validRt);
	assert.equal(fmtMod.formatTime12H, fakeFormat);

	// Unknown #ui/* subpath throws actionable guidance
	assert.throws(
		() => runBridge('#ui/internal/secret', validRt),
		/Unsupported runtime bridge subpath.*#ui.*shell module build/i
	);

	// Mismatched bridgeVersion or Svelte ABI stamp throws rebuild guidance
	assert.throws(
		() => runBridge('#gtk', { ...validRt, bridgeVersion: 999 }),
		/rebuild user module with 'shell module build'/i
	);
	assert.throws(
		() => runBridge('#gtk', { ...validRt, abiStamp: '1:svelte-5.0' }),
		/rebuild user module with 'shell module build'/i
	);
});

test('13d. OKLCH wallpaper palette extraction supports both dark glass & light glass-light with 0600 async state', async () => {
	const w = 16;
	const h = 16;
	const pixels = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) {
		pixels[i * 4 + 0] = 224;
		pixels[i * 4 + 1] = 112;
		pixels[i * 4 + 2] = 44;
		pixels[i * 4 + 3] = 255;
	}
	const patch = extractPatchFromPixels(pixels, w, h, 4, w * 4);
	assert.ok(patch, 'OKLCH extractor should extract warm orange patch');
	assert.match(patch.primary, /^#[0-9a-f]{6}$/);
	assert.match(patch.secondary, /^#[0-9a-f]{6}$/);
	assert.ok(patch.light, 'extracted patch should include pre-derived light mode tokens');
	assert.match(patch.light.primary, /^#[0-9a-f]{6}$/);
	assert.notEqual(patch.primary, patch.light.primary, 'dark and light accents should be tailored per polarity');

	// Verify HostThemeManager applies extracted wallpaper patch in glass-light and persists state 0600 async
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-theme-test-'));
	try {
		const statePath = path.join(tmpDir, 'theme_state.json');
		fs.writeFileSync(
			statePath,
			JSON.stringify({
				style: 'glass-light',
				lastDarkStyle: 'glass',
				autoWallpaperTheme: true,
				customPatch: patch
			})
		);
		const themesDir = path.join(tmpDir, 'themes');
		fs.mkdirSync(themesDir, { recursive: true });
		fs.writeFileSync(
			path.join(themesDir, 'glass.css'),
			'/* @theme-label Glass\n * @dynamic-palette\n */\n:root { --shell-primary: #5b6f82; }\n/* @variant light */\n:root { --shell-primary: #2563eb; }\n'
		);
		const cfg = parseHostConfig({ mode: 'minimal', theme: { style: 'glass' } }).config;
		const host = new ShellHost({ config: cfg, css: new HostCssLoader() });
		const mgr = new HostThemeManager({
			host,
			mode: 'minimal',
			themesDir,
			statePath
		});
		await mgr.start();
		assert.equal(mgr.style, 'glass');
		assert.equal(mgr.isLight, true);
		assert.equal(mgr.getSnapshot().mode, 'light');
		assert.equal(mgr.getSnapshot().primary, patch.light.primary);
		assert.ok(
			host.css.getLayer('theme:tokens')?.css.includes(patch.light.primary),
			'light mode dynamic wallpaper accent must apply at theme:tokens layer above glass.css'
		);

		await mgr.setDarkMode(true, false);
		assert.equal(mgr.style, 'glass');
		assert.equal(mgr.isLight, false);
		assert.equal(mgr.getSnapshot().primary, patch.primary);
		const mode = fs.statSync(statePath).mode & 0o777;
		assert.equal(mode, 0o600, `theme_state.json must have 0600 permissions, got 0${mode.toString(8)}`);

		// Pluggable ThemeSyncTarget registry: HostThemeManager delegates external app sync cleanly
		const syncCalls = [];
		const toggleCalls = [];
		const unregisterTarget = mgr.registerSyncTarget({
			id: 'mock-target',
			sync: (payload) => {
				syncCalls.push(payload.style);
			},
			setEnabled: (enabled) => {
				toggleCalls.push(enabled);
			}
		});
		await mgr.setExternalAppSync(true);
		assert.deepEqual(syncCalls, ['glass']);
		assert.deepEqual(toggleCalls, [true]);
		await mgr.setExternalAppSync(false);
		assert.deepEqual(toggleCalls, [true, false]);
		unregisterTarget();

		mgr.dispose();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('13e. JsonStore quarantines corrupt JSON to <path>.corrupt before resetting to defaults', async () => {
	const bundled = await esbuild.build({
		entryPoints: [path.join(root, 'src', 'gtk', 'storage', 'index.ts')],
		bundle: true,
		write: false,
		format: 'esm',
		platform: 'node',
		target: 'node22',
		external: ['gi://*'],
		plugins: [
			{
				name: 'stub-svelte-reactivity',
				setup(build) {
					build.onResolve({ filter: /^svelte\/reactivity$/ }, () => ({
						path: 'svelte-reactivity-stub',
						namespace: 'stub'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: 'export const createSubscriber = () => () => {};',
						loader: 'js'
					}));
				}
			}
		]
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
	);

	const files = new Map([['/virtual/state.json', '{corrupt json!!']]);
	const origWarn = console.warn;
	console.warn = () => {};
	try {
		const store = new mod.JsonStore({
			path: '/virtual/state.json',
			defaults: { count: 42 },
			fs: {
				readText: (p) => files.get(p) ?? null,
				writeAtomic: (p, text) => {
					files.set(p, text);
					return true;
				}
			}
		});
		assert.deepEqual(store.current, { count: 42 });
		assert.equal(
			files.get('/virtual/state.json.corrupt'),
			'{corrupt json!!',
			'Corrupt JSON must be backed up to <path>.corrupt before falling back to defaults'
		);
		store.destroy();
	} finally {
		console.warn = origWarn;
	}
});

test('13f. Graph-level fault isolation quarantines missing roots and unresolvable subtrees', async () => {
	const loader = new ModuleLoader({ userConfigRoot: '/nonexistent/shell-test' });
	const state = { started: [] };
	const plain = (id, manifestExtra = {}, behavior = {}) => ({
		manifest: { id, apiVersion: 1, ...manifestExtra },
		load: async () => ({
			start() {
				state.started.push(id);
			},
			...behavior
		})
	});
	// `dock` requires a capability nobody provides; `dock-tray` requires the capability `dock` provides.
	loader.registerBuiltinModule('dock', plain('dock', { provides: 'dock-api', requires: { capabilities: ['no-such-cap'] } }));
	loader.registerBuiltinModule('dock-tray', plain('dock-tray', { requires: { capabilities: ['dock-api'] } }));
	// `panel` has a child that cannot be resolved; the panel itself still boots without it.
	loader.registerBuiltinModule('panel', plain('panel', {}, { children: () => ['clock', 'ghost-child'] }));
	loader.registerBuiltinModule('clock', plain('clock'));
	// `bar` fails; its exclusive child `bar-widget` must not start, the shared `clock` still does.
	loader.registerBuiltinModule(
		'bar',
		plain('bar', { requires: { capabilities: ['no-such-cap'] } }, { children: () => ['bar-widget', 'clock'] })
	);
	loader.registerBuiltinModule('bar-widget', plain('bar-widget'));
	// `battery` optionally enhances with `dock-api`; it must start without it.
	loader.registerBuiltinModule('battery', plain('battery', { optional: { capabilities: ['dock-api'] } }));

	const failedEvents = [];
	const host = new ShellHost({
		config: parseHostConfig({
			mode: 'minimal',
			modules: { 'missing-root': true, dock: true, 'dock-tray': true, panel: true, bar: true, battery: true }
		}).config,
		loader,
		onWarn: () => {},
		onError: () => {}
	});
	host.on('host:module-failed', (ev) => failedEvents.push(ev));
	await host.start();

	assert.equal(host.running, true);
	assert.deepEqual(new Set(host.getActiveModules().map((m) => m.id)), new Set(['clock', 'panel', 'battery']));
	assert.equal(state.started.includes('bar-widget'), false, 'Exclusive child of a quarantined module must not start');
	assert.deepEqual(host.getActiveModule('panel').children, ['clock']);

	const failures = new Map(host.getFailedModules().map((f) => [f.id, f]));
	assert.deepEqual(
		new Set(failures.keys()),
		new Set(['missing-root', 'dock', 'dock-tray', 'ghost-child', 'bar'])
	);
	assert.equal(failures.get('missing-root').reason, 'load-error');
	assert.equal(failures.get('ghost-child').reason, 'load-error');
	assert.equal(failures.get('dock').reason, 'dependency-failed');
	assert.match(failures.get('dock').error, /no-such-cap/);
	assert.equal(failures.get('dock-tray').reason, 'dependency-failed');
	assert.match(failures.get('dock-tray').error, /dock-api.*provider "dock" failed/);
	assert.deepEqual(new Set(failedEvents.map((e) => e.id)), new Set(failures.keys()));

	// Enabling a quarantined module surfaces its real failure
	await assert.rejects(() => host.enableModule('dock'), /no-such-cap/);
	await host.stop();
});

test('13g. Capability ownership: only declared keys, no cross-module overwrite; setProtected is built-in only', async () => {
	const quiet = { onWarn: () => {}, onError: () => {} };

	// Undeclared key
	const loader = new ModuleLoader({ userConfigRoot: '/nonexistent/shell-test' });
	loader.registerBuiltinModule('sneaky', {
		manifest: { id: 'sneaky', apiVersion: 1, provides: 'weather' },
		load: async () => ({
			start(ctx) {
				ctx.provide('compositor', {});
			}
		})
	});
	loader.registerBuiltinModule('ok', { manifest: { id: 'ok', apiVersion: 1 }, load: async () => ({}) });
	const host = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { sneaky: true, ok: true } }).config,
		loader,
		...quiet
	});
	await host.start();
	const sneaky = host.getFailedModules().find((f) => f.id === 'sneaky');
	assert.ok(sneaky, 'Providing an undeclared capability must fail the module');
	assert.match(sneaky.error, /cannot provide capability "compositor".*not declared/);
	assert.equal(host.registry.has('compositor'), false);
	await host.stop();

	// Cross-module overwrite
	const ownerLoader = new ModuleLoader({ userConfigRoot: '/nonexistent/shell-test' });
	ownerLoader.registerBuiltinModule('first', makeServiceRegistration('first', 'compositor', 50));
	ownerLoader.registerBuiltinModule('second', makeServiceRegistration('second', 'compositor', 10));
	const ownerHost = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { first: true, second: true } }).config,
		loader: ownerLoader,
		...quiet
	});
	await ownerHost.start();
	assert.equal(ownerHost.registry.getOwner('compositor'), 'first');
	assert.match(
		ownerHost.getFailedModules().find((f) => f.id === 'second')?.error ?? '',
		/already provided by module "first"/
	);
	await ownerHost.stop();

	// setProtected() from a user module (~/.config/shell/modules/<id>/index.mjs) is rejected
	const userRoot = '/virtual/shell';
	const userPath = `${userRoot}/modules/greedy/index.mjs`;
	const userLoader = new ModuleLoader({
		userConfigRoot: userRoot,
		fileExists: (p) => p === userPath,
		readFile: () => null,
		importer: async () => ({
			default: {
				id: 'greedy',
				apiVersion: 1,
				start(ctx) {
					ctx.setProtected(true);
				}
			}
		})
	});
	userLoader.registerBuiltinModule('ok', { manifest: { id: 'ok', apiVersion: 1 }, load: async () => ({}) });
	const userHost = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { greedy: true, ok: true } }).config,
		loader: userLoader,
		...quiet
	});
	await userHost.start();
	assert.equal(userHost.isModuleProtected('greedy'), false);
	assert.match(
		userHost.getFailedModules().find((f) => f.id === 'greedy')?.error ?? '',
		/only built-in modules/
	);
	await userHost.stop();
});

test('13h. SettingsRegistry merges multi-module pages, mirrors alsoIn without duplicate search hits, and updates host owned settings', async () => {
	const { SettingsRegistry, defineSettings, owned, live } = await import('../src/host/settings.ts');
	const reg = new SettingsRegistry();

	const unregA = reg.register(
		defineSettings({
			moduleId: 'theme',
			groups: [
				{
					id: 'motion',
					page: 'look-and-feel/animations',
					title: 'Motion',
					fields: [
						owned.toggle('reduceMotion', false, {
							label: 'Reduce Motion',
							keywords: ['spring', 'animation'],
							alsoIn: ['accessibility/vision']
						})
					]
				}
			]
		})
	);
	reg.register(
		defineSettings({
			moduleId: 'bluez',
			groups: [
				{
					id: 'adapter',
					page: 'connectivity/bluetooth',
					title: 'Bluetooth Adapter',
					fields: [
						live.toggle('powered', {
							label: 'Bluetooth Power',
							keywords: ['radio', 'bt'],
							get: () => true,
							set: () => {}
						})
					]
				}
			]
		})
	);

	const pages = reg.getResolvedPages();
	assert.ok(pages.some((p) => p.page.id === 'look-and-feel/animations'));
	assert.ok(pages.some((p) => p.page.id === 'accessibility/vision'), 'alsoIn creates mirrored group on target page');
	assert.ok(pages.some((p) => p.page.id === 'connectivity/bluetooth'));

	const hits = reg.search('reduce motion');
	assert.equal(hits.filter((h) => h.title === 'Reduce Motion').length, 1, 'mirrored field must not duplicate search hits');
	assert.equal(hits[0]?.pageId, 'look-and-feel/animations');

	const btHits = reg.search('radio');
	assert.equal(btHits[0]?.pageId, 'connectivity/bluetooth');
	assert.equal(btHits[0]?.categoryColor, 'blue');

	unregA();
	assert.ok(!reg.getResolvedPages().some((p) => p.page.id === 'look-and-feel/animations'));
});

test('16. Unified ctx.on(topic, (data, ev), { hook }) lifecycle, ev.next threading, retain replay, and sensitive IPC guard', async () => {
	const loader = new ModuleLoader();
	let producerCtx = null;
	let consumerCtx = null;
	let emitToast = null;
	let emitPreview = null;
	let emitPrompt = null;

	loader.registerBuiltinModule('producer', {
		manifest: { id: 'producer', apiVersion: 1 },
		load: async () => ({
			start(ctx) {
				producerCtx = ctx;
				emitToast = ctx.register('toast', { source: 'audio:volume', label: 'Volume', singleton: true });
				emitPreview = ctx.register('preview', { source: 'capture:preview', label: 'Preview', retain: true });
				emitPrompt = ctx.register('prompt', { source: 'polkit', label: 'Auth', retain: true, sensitive: true });
			}
		})
	});
	loader.registerBuiltinModule('consumer', {
		manifest: { id: 'consumer', apiVersion: 1 },
		load: async () => ({
			start(ctx) {
				consumerCtx = ctx;
			}
		})
	});

	const host = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { producer: true, consumer: true } }).config,
		loader,
		onError: () => {}
	});
	await host.start();

	// 1. Pre-dispatch hook (`{ hook: true }`) can cancel before any normal `on()` subscriber runs
	let hookBlocked = true;
	const seenToast = [];
	const unhook = consumerCtx.on(
		'toast',
		(_data, ev) => {
			if (hookBlocked && ev.source === 'audio:volume') {
				ev.cancel('silenced');
			}
		},
		{ hook: true }
	);
	consumerCtx.on('toast', (_data, ev) => {
		seenToast.push(ev);
	});

	const blocked = emitToast({ value: 40 });
	assert.equal(blocked.cancelled, true);
	assert.equal(blocked.disposed, true);
	assert.equal(seenToast.length, 0);

	// 2. Allowed handle supports in-place emit(patch) + singleton replacement
	hookBlocked = false;
	const updates = [];
	const disposedIds = [];
	consumerCtx.on('toast', (_data, ev) => {
		ev.onUpdate((data) => updates.push(data.value));
		ev.onDispose((reason) => disposedIds.push(`${ev.id}:${reason}`));
	});

	const h1 = emitToast({ value: 50 });
	assert.equal(h1.disposed, false);
	h1.emit({ value: 65 });
	assert.deepEqual(updates, [65]);

	const h2 = emitToast({ value: 70 });
	assert.equal(h1.disposed, true, 'singleton emitter disposes previous handle');
	assert.ok(disposedIds.includes(`${h1.id}:replaced`));
	assert.equal(h2.disposed, false);
	h2.dispose('timeout');
	assert.equal(h2.disposed, true);
	unhook();

	// 3. Retained handle replays to late subscribers and supports replace-on-chain ev.next()
	const prev = emitPreview({ title: 'Screenshot' });
	const replayed = [];
	consumerCtx.on('preview', (data) => {
		replayed.push(data.title);
	});
	assert.deepEqual(replayed, ['Screenshot'], 'late on() replays active retained handles');
	assert.equal(host.getActiveEvents('preview').length, 1);

	const toasts = [];
	consumerCtx.on('toast', (data, ev) => {
		toasts.push({ id: ev.id, threadId: ev.threadId, parentId: ev.parentId, title: data.title });
	});
	const chained = prev.next(emitToast, { title: 'Copied!' });
	assert.equal(prev.disposed, true, 'ev.next() disposes predecessor');
	assert.equal(chained.threadId, prev.threadId, 'ev.next() preserves threadId');
	assert.equal(chained.parentId, prev.id, 'ev.next() links parentId');
	assert.equal(host.getActiveEvents('preview').length, 0);
	assert.equal(toasts[0]?.threadId, prev.threadId);

	// 4. `sensitive: true` delivers to internal `on()` subscribers but NEVER mirrors to `ipc.broadcast`
	const broadcasted = [];
	const origBroadcast = host.ipc.broadcast.bind(host.ipc);
	host.ipc.broadcast = (topic, payload) => {
		broadcasted.push(topic);
		return origBroadcast(topic, payload);
	};
	const receivedPrompts = [];
	consumerCtx.on('prompt', (data) => receivedPrompts.push(data.title));
	const pHandle = emitPrompt({ title: 'Sudo Auth' });
	assert.deepEqual(receivedPrompts, ['Sudo Auth']);
	assert.ok(!broadcasted.includes('prompt'), 'sensitive events must never mirror to ipc.broadcast');
	pHandle.dispose();

	// 5. Stopping the producer module auto-disposes its retained handles
	const livePrev = emitPreview({ title: 'Still Open' });
	let disposeReason = null;
	livePrev.onDispose((r) => {
		disposeReason = r;
	});
	assert.equal(host.getActiveEvents('preview').length, 1);
	await host.getActiveModule('producer').stop();
	assert.equal(livePrev.disposed, true);
	assert.equal(disposeReason, 'module-stopped');
	assert.equal(host.getActiveEvents('preview').length, 0);
	assert.ok(producerCtx);

	await host.stop();
});

test('module listing never throws on a role-less module and never hides it behind a role filter', async () => {
	const fs = await import('node:fs');
	const path = await import('node:path');
	const root = path.resolve(import.meta.dirname, '..');
	const startOps = fs.readFileSync(path.join(root, 'src/host/start-ops.ts'), 'utf8');
	const hostIndex = fs.readFileSync(path.join(root, 'src/host/index.ts'), 'utf8');

	// Listing paths must read `.role` directly instead of calling the strict throwing resolver.
	assert.doesNotMatch(startOps, /resolveModuleRole\s*\(/, 'module.list must not call the throwing resolveModuleRole()');
	assert.doesNotMatch(hostIndex, /resolveModuleRole\s*\(/, 'listAvailableModules() must not call the throwing resolveModuleRole()');

	// An invalid (role-less) module is always surfaced, regardless of --role / default filtering.
	assert.match(startOps, /if \(role === undefined\) return true;/);
	assert.match(startOps, /\[no-role\]/);
});

test('resolveModuleRole is strict: explicit role required, never defaulted', async () => {
	const { resolveModuleRole } = await import('../src/host/types.ts');
	assert.equal(resolveModuleRole({ role: 'style' }), 'style');
	assert.equal(resolveModuleRole({ role: 'service' }), 'service');
	assert.throws(() => resolveModuleRole({}), /missing required "role"/);
});

test('the legacy `shell` IPC target stays a forwarder to `host` (never a registered target)', () => {
	const router = fs.readFileSync(path.join(root, 'src/host/ipc-router.ts'), 'utf8');
	const boot = fs.readFileSync(path.join(root, 'src/host/boot.ts'), 'utf8');
	// boot.ts forwards shell.* -> host.* only while no real `shell` target is registered.
	assert.match(boot, /target === 'shell' && !host\.ipc\.hasTarget\('shell'\)/);
	// Registering a real `shell` target would silently disable that forwarder and break `sauce ping`.
	assert.doesNotMatch(
		router,
		/registerTarget\(\s*'shell'/,
		'do not register a `shell` IPC target — it shadows the shell->host compatibility forwarder (breaks `sauce ping`)'
	);
});

test('shutdown is bounded: stuck async cleanups run concurrently and never exceed the deadline', async () => {
	const loader = new ModuleLoader();
	const disposeOrder = [];
	for (const id of ['mod-a', 'mod-b', 'mod-c']) {
		loader.registerBuiltinModule(id, {
			manifest: { id, apiVersion: 1 },
			load: async () => ({
				// Async cleanups are only awaited when `start()` RETURNS the cleanup function.
				start() {
					return () => {
						disposeOrder.push(id);
						// An async cleanup that never settles (e.g. a hung D-Bus call).
						return new Promise(() => {});
					};
				}
			})
		});
	}
	const warnings = [];
	const host = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { 'mod-a': true, 'mod-b': true, 'mod-c': true } }).config,
		loader,
		onError: () => {},
		onWarn: (m) => warnings.push(m),
		moduleStopTimeoutMs: 10_000, // old sequential code => 3 x 10s = 30s
		shutdownDeadlineMs: 400
	});
	await host.start();
	assert.equal(host.getActiveModules().length, 3);

	const t0 = Date.now();
	await host.stop();
	const elapsed = Date.now() - t0;

	assert.ok(elapsed < 2_000, `stop() took ${elapsed}ms; must be bounded by shutdownDeadlineMs, not N x moduleStopTimeoutMs`);
	assert.equal(host.getActiveModules().length, 0, 'every module must be deregistered even when cleanups hang');
	assert.equal(disposeOrder.length, 3, 'every module scope must still be disposed');
	assert.ok(warnings.some((w) => /Shutdown deadline/.test(w)), 'a deadline overrun must be reported, not silent');
});

test('shutdown still disposes module scopes in reverse start order', async () => {
	const loader = new ModuleLoader();
	const order = [];
	loader.registerBuiltinModule('base', {
		manifest: { id: 'base', apiVersion: 1, provides: 'base-cap', priority: 100 },
		load: async () => ({ start(ctx) { ctx.scope.add(() => { order.push('base'); }); } })
	});
	loader.registerBuiltinModule('top', {
		manifest: { id: 'top', apiVersion: 1, requires: { capabilities: ['base-cap'] } },
		load: async () => ({ start(ctx) { ctx.scope.add(() => { order.push('top'); }); } })
	});
	const host = new ShellHost({
		config: parseHostConfig({ mode: 'minimal', modules: { base: true, top: true } }).config,
		loader,
		onError: () => {},
		onWarn: () => {}
	});
	await host.start();
	await host.stop();
	assert.deepEqual(order, ['top', 'base'], 'dependents must be disposed before their dependencies');
});
