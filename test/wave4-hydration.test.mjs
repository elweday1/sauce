import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import {
	ShellHost,
	ModuleLoader,
	HOST_API_VERSION,
	createDefaultHostConfig
} from '../src/host/index.ts';
import { buildGjsBundle } from '../src/gtk/build/esbuild-plugin.ts';
import { discoverManifests, loadManifestFile } from '../tools/manifest.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function makeTestHost(modules = {}) {
	const config = createDefaultHostConfig();
	config.mode = 'headless';
	config.modules = modules;
	const loader = new ModuleLoader({
		moduleRoots: [],
		userConfigRoot: path.join(os.tmpdir(), `sauce-wave4-nouser-${process.pid}-${Math.random()}`),
		onWarn: () => {}
	});
	return {
		config,
		loader,
		host: new ShellHost({
			config,
			loader,
			onWarn: () => {},
			onError: () => {}
		})
	};
}

function waitForHostEvent(host, topic, predicate = () => true, timeoutMs = 2000) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			off();
			reject(new Error(`Timed out waiting for host event "${topic}"`));
		}, timeoutMs);
		const off = host.on(topic, (payload) => {
			if (!predicate(payload)) return;
			clearTimeout(timer);
			off();
			resolve(payload);
		});
	});
}

test('dormant on-demand modules do not run load() or start() on ShellHost.start() and expose dormancy status', async () => {
	const { loader, host } = makeTestHost({
		'eager-shell': { enabled: true, options: {} },
		'lazy-hud': { enabled: true, options: {} }
	});
	let eagerStarts = 0;
	let dormantLoads = 0;
	let dormantStarts = 0;

	loader.registerModule('eager-shell', {
		manifest: { id: 'eager-shell', apiVersion: HOST_API_VERSION },
		load: async () => ({
			start() {
				eagerStarts += 1;
			}
		})
	});

	loader.registerModule('lazy-hud', {
		manifest: {
			id: 'lazy-hud',
			apiVersion: HOST_API_VERSION,
			activation: {
				mode: 'on-demand',
				triggers: ['lazy-hud:open', 'lazy-hud:toggle'],
				dehydrateAfterMs: 60000
			}
		},
		load: async () => {
			dormantLoads += 1;
			return {
				start() {
					dormantStarts += 1;
				}
			};
		}
	});

	await host.start();
	try {
		assert.equal(eagerStarts, 1);
		assert.equal(dormantLoads, 0);
		assert.equal(dormantStarts, 0);
		assert.ok(host.getActiveModule('eager-shell'));
		assert.equal(host.getActiveModule('lazy-hud'), undefined);

		const st = host.status();
		assert.equal(st.running, true);
		assert.equal(st.moduleCount, 1);
		assert.deepEqual(st.dormantModules, ['lazy-hud']);
		assert.equal(st.dehydratedCount, 0);

		const avail = host.listAvailableModules();
		const lazyInfo = avail.find((m) => m.id === 'lazy-hud');
		assert.ok(lazyInfo);
		assert.equal(lazyInfo.active, false);
		assert.equal(lazyInfo.dormant, true);
	} finally {
		await host.stop();
	}
});

test('event trigger hydrates dormant module once and replays triggering payload exactly once', async () => {
	const { loader, host } = makeTestHost({
		'hud-mod': { enabled: true, options: {} }
	});
	let loadCalls = 0;
	let startCalls = 0;
	const receivedPayloads = [];
	const surfaceEvents = [];

	loader.registerModule('hud-mod', {
		manifest: {
			id: 'hud-mod',
			apiVersion: HOST_API_VERSION,
			activation: {
				mode: 'on-demand',
				triggers: ['hud:open'],
				dehydrateAfterMs: 60000
			}
		},
		load: async () => {
			loadCalls += 1;
			return {
				start(ctx) {
					startCalls += 1;
					ctx.on('hud:open', (payload) => {
						receivedPayloads.push({ ...payload });
						ctx.setSurfaceActive(true);
						surfaceEvents.push(true);
					});
				}
			};
		}
	});

	await host.start();
	try {
		assert.equal(loadCalls, 0);
		assert.equal(startCalls, 0);

		const hydratedPromise = waitForHostEvent(host, 'host:module-hydrated', (p) => p?.id === 'hud-mod');
		host.emit('hud:open', { source: 'hotkey', filter: 'workspace' });
		const hydratedPayload = await hydratedPromise;

		assert.equal(hydratedPayload.id, 'hud-mod');
		assert.equal(hydratedPayload.trigger, 'hud:open');
		assert.equal(loadCalls, 1);
		assert.equal(startCalls, 1);
		assert.equal(receivedPayloads.length, 1);
		assert.equal(receivedPayloads[0].source, 'hotkey');
		assert.equal(receivedPayloads[0].filter, 'workspace');
		assert.deepEqual(surfaceEvents, [true]);
		assert.deepEqual(host.status().dormantModules, []);

		// Second emit hits the already-active module without reloading
		host.emit('hud:open', { source: 'second' });
		assert.equal(startCalls, 1);
		assert.equal(receivedPayloads.length, 2);
		assert.equal(receivedPayloads[1].source, 'second');
	} finally {
		await host.stop();
	}
});

test('IPC call targeting dormant module hydrates before dispatch and host dormancy built-ins work', async () => {
	const { loader, host } = makeTestHost({
		'ipc-mod': { enabled: true, options: {} },
		'sec-mod': { enabled: true, options: { eager: true } }
	});
	let loadCalls = 0;
	let startCalls = 0;
	let openState = false;

	loader.registerModule('ipc-mod', {
		manifest: {
			id: 'ipc-mod',
			apiVersion: HOST_API_VERSION,
			activation: {
				mode: 'on-demand',
				triggers: ['ipc-mod:open'],
				dehydrateAfterMs: 60000
			}
		},
		load: async () => {
			loadCalls += 1;
			return {
				start() {
					startCalls += 1;
				},
				ipc() {
					return {
						status: () => ({ open: openState, started: startCalls }),
						open: (label = 'default') => {
							openState = true;
							return { open: true, label };
						}
					};
				}
			};
		}
	});

	loader.registerModule('sec-mod', {
		manifest: {
			id: 'sec-mod',
			apiVersion: HOST_API_VERSION,
			activation: {
				mode: 'on-demand',
				triggers: ['sec-mod:open'],
				dehydrateAfterMs: 60000
			}
		},
		load: async () => ({
			start(ctx) {
				ctx.setProtected(true);
			}
		})
	});

	await host.start();
	try {
		assert.equal(loadCalls, 0);
		const firstCall = await host.ipc.dispatch({
			target: 'ipc-mod',
			method: 'status',
			args: []
		});
		assert.equal(firstCall.ok, true);
		assert.deepEqual(firstCall.result, { open: false, started: 1 });
		assert.equal(loadCalls, 1);
		assert.equal(startCalls, 1);
		assert.ok(host.getActiveModule('ipc-mod'));

		const dormantBefore = await host.ipc.dispatch({
			target: 'host',
			method: 'dormancy-status',
			args: []
		});
		assert.equal(dormantBefore.ok, true);
		assert.deepEqual(dormantBefore.result.dormantModules, []);

		const dehydrateRes = await host.ipc.dispatch({
			target: 'host',
			method: 'dehydrate',
			args: ['ipc-mod']
		});
		assert.equal(dehydrateRes.ok, true);
		assert.deepEqual(dehydrateRes.result, { id: 'ipc-mod', dehydrated: true });
		assert.equal(host.getActiveModule('ipc-mod'), undefined);
		assert.deepEqual(host.status().dormantModules, ['ipc-mod']);

		const hydrateRes = await host.ipc.dispatch({
			target: 'host',
			method: 'hydrate',
			args: ['ipc-mod']
		});
		assert.equal(hydrateRes.ok, true);
		assert.deepEqual(hydrateRes.result, { hydrated: 'ipc-mod' });
		assert.ok(host.getActiveModule('ipc-mod'));

		// Protected module cannot be dehydrated via IPC
		const forbiddenRes = await host.ipc.dispatch({
			target: 'host',
			method: 'dehydrate',
			args: ['sec-mod']
		});
		assert.equal(forbiddenRes.ok, false);
		assert.equal(forbiddenRes.code, 'FORBIDDEN');
	} finally {
		await host.stop();
	}
});

test('setSurfaceActive(false) dehydrates after dehydrateAfterMs, re-arms triggers, increments dehydratedCount, sweeps orphan deps, and re-hydrates cleanly', async () => {
	const { loader, host } = makeTestHost({
		'demo-overlay': { enabled: true, options: {} }
	});
	let depStarts = 0;
	let depStops = 0;
	let demoStarts = 0;
	let demoStops = 0;
	const seenRuns = [];

	loader.registerModule('demo-dep', {
		manifest: {
			id: 'demo-dep',
			apiVersion: HOST_API_VERSION,
			provides: 'demo-svc'
		},
		load: async () => ({
			provides: 'demo-svc',
			start(ctx) {
				depStarts += 1;
				ctx.provide('demo-svc', { ok: true });
				return () => {
					depStops += 1;
				};
			}
		})
	});

	loader.registerModule('demo-overlay', {
		manifest: {
			id: 'demo-overlay',
			apiVersion: HOST_API_VERSION,
			requires: { capabilities: ['demo-svc'] },
			activation: {
				mode: 'on-demand',
				triggers: ['demo:open'],
				dehydrateAfterMs: 40
			}
		},
		load: async () => ({
			requires: { capabilities: ['demo-svc'] },
			start(ctx) {
				demoStarts += 1;
				ctx.on('demo:open', (payload) => {
					seenRuns.push({ run: demoStarts, payload });
					ctx.setSurfaceActive(true);
				});
				ctx.on('demo:close', () => {
					ctx.setSurfaceActive(false);
				});
				return () => {
					demoStops += 1;
				};
			}
		})
	});

	await host.start();
	try {
		assert.equal(demoStarts, 0);
		assert.equal(depStarts, 0);

		const firstHydrated = waitForHostEvent(host, 'host:module-hydrated', (p) => p?.id === 'demo-overlay');
		host.emit('demo:open', { cycle: 1 });
		await firstHydrated;

		assert.equal(demoStarts, 1);
		assert.equal(depStarts, 1);
		assert.equal(seenRuns.length, 1);

		// Active surface holds off dehydration beyond 40ms
		await new Promise((r) => setTimeout(r, 70));
		assert.ok(host.getActiveModule('demo-overlay'));
		assert.equal(demoStops, 0);

		// Closing transitions to idle -> dehydrates and sweeps orphan auto-resolved dep
		const dehydratedPromise = waitForHostEvent(
			host,
			'host:module-dehydrated',
			(p) => p?.id === 'demo-overlay'
		);
		host.emit('demo:close');
		const dehydratedPayload = await dehydratedPromise;
		assert.equal(dehydratedPayload.reason, 'idle-timeout');
		assert.equal(demoStops, 1);
		assert.equal(depStops, 1);
		assert.equal(host.getActiveModule('demo-overlay'), undefined);
		assert.equal(host.getActiveModule('demo-dep'), undefined);
		assert.equal(host.status().dehydratedCount, 1);
		assert.deepEqual(host.status().dormantModules, ['demo-overlay']);

		// Re-trigger re-hydrates both dependency and module cleanly
		const secondHydrated = waitForHostEvent(host, 'host:module-hydrated', (p) => p?.id === 'demo-overlay');
		host.emit('demo:open', { cycle: 2 });
		await secondHydrated;

		assert.equal(demoStarts, 2);
		assert.equal(depStarts, 2);
		assert.equal(seenRuns.length, 2);
		assert.deepEqual(seenRuns[1], { run: 2, payload: { cycle: 2 } });
	} finally {
		await host.stop();
	}
});

test('eager dependent keeps child module active and prevents idle dehydration; activation sentinel enforces first-run boot rule', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-wave4-sentinel-'));
	const sentinelFile = path.join(tmpDir, '.done');

	try {
		// Case 1: missing sentinel + autoOpen !== false -> boots eager even when activation.mode === 'on-demand'
		{
			const { loader, host } = makeTestHost({
				'eager-parent': { enabled: true, options: {} },
				'lazy-child': { enabled: true, options: {} },
				'first-run': { enabled: true, options: {} }
			});
			let parentStarts = 0;
			let childStarts = 0;
			let sentinelStarts = 0;

			loader.registerModule('lazy-child', {
				manifest: {
					id: 'lazy-child',
					apiVersion: HOST_API_VERSION,
					activation: {
						mode: 'on-demand',
						triggers: ['lazy-child:open'],
						dehydrateAfterMs: 25
					}
				},
				load: async () => ({
					start(ctx) {
						childStarts += 1;
						ctx.setSurfaceActive(false);
					}
				})
			});

			loader.registerModule('eager-parent', {
				manifest: { id: 'eager-parent', apiVersion: HOST_API_VERSION },
				load: async () => ({
					children: () => ['lazy-child'],
					start() {
						parentStarts += 1;
					}
				})
			});

			loader.registerModule('first-run', {
				manifest: {
					id: 'first-run',
					apiVersion: HOST_API_VERSION,
					activation: {
						mode: 'on-demand',
						triggers: ['first-run:open'],
						dehydrateAfterMs: 60000,
						sentinel: sentinelFile
					}
				},
				load: async () => ({
					start() {
						sentinelStarts += 1;
					}
				})
			});

			await host.start();
			try {
				assert.equal(parentStarts, 1);
				assert.equal(childStarts, 1);
				assert.equal(sentinelStarts, 1);
				assert.deepEqual(host.status().dormantModules, []);

				// Idle timer must not dehydrate while eager-parent depends on lazy-child
				await new Promise((r) => setTimeout(r, 55));
				assert.ok(host.getActiveModule('lazy-child'));
				assert.equal(host.status().dehydratedCount, 0);
			} finally {
				await host.stop();
			}
		}

		// Case 2: once sentinel exists, first-run boots dormant
		fs.writeFileSync(sentinelFile, '{"ok":true}\n', 'utf8');
		{
			const { loader, host } = makeTestHost({
				'first-run': { enabled: true, options: {} }
			});
			let sentinelStarts = 0;

			loader.registerModule('first-run', {
				manifest: {
					id: 'first-run',
					apiVersion: HOST_API_VERSION,
					activation: {
						mode: 'on-demand',
						triggers: ['first-run:open'],
						dehydrateAfterMs: 60000,
						sentinel: sentinelFile
					}
				},
				load: async () => ({
					start() {
						sentinelStarts += 1;
					}
				})
			});

			await host.start();
			try {
				assert.equal(sentinelStarts, 0);
				assert.deepEqual(host.status().dormantModules, ['first-run']);
			} finally {
				await host.stop();
			}
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('target module manifests declare valid on-demand activation metadata and validation catches invalid specs', async () => {
	const discovered = await discoverManifests(rootDir);
	const byId = new Map(discovered.map((m) => [m.id, m]));

	for (const id of ['keybinds-hud', 'powermenu', 'oobe']) {
		const m = byId.get(id);
		assert.ok(m, `Expected manifest for ${id}`);
		assert.equal(m.activation?.mode, 'on-demand');
		assert.ok(Array.isArray(m.activation?.triggers) && m.activation.triggers.length >= 2);
		assert.equal(m.activation?.dehydrateAfterMs, 60000);
		assert.equal(m.runtimeManifest.activation?.mode, 'on-demand');
	}
	assert.equal(
		byId.get('capture')?.activation,
		undefined,
		'capture is eagerly mounted via control-center tile and must not declare on-demand activation'
	);
	assert.equal(byId.get('oobe')?.activation?.sentinel, '$XDG_CONFIG_HOME/shell/.oobe-done');

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-wave4-manifest-'));
	try {
		const badManifestPath = path.join(tmpDir, 'manifest.json');
		fs.writeFileSync(
			badManifestPath,
			JSON.stringify({
				id: 'bad-mod',
				meta: { label: 'Bad' },
				activation: { mode: 'never', dehydrateAfterMs: -5 }
			}),
			'utf8'
		);
		await assert.rejects(
			() => loadManifestFile(badManifestPath, tmpDir),
			/activation\.mode must be "eager" or "on-demand"/
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('host.stop() clears long idle dehydration timers so Node exits cleanly without lingering handles', async () => {
	const script = `
		import { ShellHost, ModuleLoader, createDefaultHostConfig, HOST_API_VERSION } from ${JSON.stringify(path.join(rootDir, 'src/host/index.ts'))};
		const config = createDefaultHostConfig();
		config.mode = 'headless';
		config.modules = { 'idle-mod': { enabled: true, options: {} } };
		const loader = new ModuleLoader({ moduleRoots: [], onWarn: () => {} });
		loader.registerModule('idle-mod', {
			manifest: {
				id: 'idle-mod',
				apiVersion: HOST_API_VERSION,
				activation: { mode: 'on-demand', triggers: ['idle:open'], dehydrateAfterMs: 60000 }
			},
			load: async () => ({
				start(ctx) {
					ctx.on('idle:open', () => {
						ctx.setSurfaceActive(false);
					});
				}
			})
		});
		const host = new ShellHost({ config, loader, onWarn: () => {}, onError: () => {} });
		await host.start();
		host.emit('idle:open');
		await new Promise((r) => setTimeout(r, 20));
		await host.stop();
	`;

	const result = await execFileAsync(
		process.execPath,
		['--input-type=module', '-e', script],
		{ cwd: rootDir, timeout: 3000 }
	);
	assert.equal(result.stderr.trim(), '');
});

test('real GJS (gjs -m) GC sweep after hydrate/open/close/dehydrate of overlay modules produces zero SIGSEGV and zero GLib/GTK criticals', async (t) => {
	const gjsCheck = spawnSync('gjs', ['--version'], { encoding: 'utf8' });
	if (gjsCheck.status !== 0) {
		t.skip('gjs binary not available in environment');
		return;
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-wave4-gjs-gc-'));
	try {
		const entryPath = path.join(tmpDir, 'entry.ts');
		const bundleDir = path.join(tmpDir, 'bundle');
		const driverPath = path.join(tmpDir, 'driver.mjs');
		const sentinelPath = path.join(tmpDir, '.oobe-done');
		fs.writeFileSync(sentinelPath, '{"completed":true}\n', 'utf8');

		const readJson = (relPath) =>
			JSON.parse(fs.readFileSync(path.join(rootDir, relPath), 'utf8'));
		const keybindsManifest = readJson('src/modules/keybinds-hud/manifest.json');
		const powermenuManifest = readJson('src/modules/powermenu/manifest.json');
		const oobeManifest = readJson('src/modules/oobe/manifest.json');

		await fs.promises.writeFile(
			entryPath,
			`
			import ${JSON.stringify(path.join(rootDir, 'src/gtk/runtime/polyfills.ts'))};
			export { flushSync } from 'svelte';
			export { mountGtk, registerGINamespace } from ${JSON.stringify(path.join(rootDir, 'src/gtk/index.ts'))};
			export { default as HostApp } from ${JSON.stringify(path.join(rootDir, 'src/HostApp.svelte'))};
			export {
				ShellHost,
				ModuleLoader,
				HOST_API_VERSION,
				createDefaultHostConfig
			} from ${JSON.stringify(path.join(rootDir, 'src/host/index.ts'))};
			export { default as keybindsHudModule } from ${JSON.stringify(path.join(rootDir, 'src/modules/keybinds-hud/index.ts'))};
			export { default as powermenuModule } from ${JSON.stringify(path.join(rootDir, 'src/modules/powermenu/index.ts'))};
			export { default as oobeModule } from ${JSON.stringify(path.join(rootDir, 'src/modules/oobe/index.ts'))};
			`,
			'utf8'
		);

		const buildRes = await buildGjsBundle({
			entryPoints: { bundle: entryPath },
			outdir: bundleDir,
			splitting: true,
			async: true,
			pluginOptions: { rootDir, injectCss: false }
		});
		assert.equal(
			buildRes.warnings.length,
			0,
			`Unexpected GJS bundle warnings: ${JSON.stringify(buildRes.warnings)}`
		);

		const bundleUrl = pathToFileURL(path.join(bundleDir, 'bundle.js')).href;
		const driverSource = `
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Gsk from 'gi://Gsk?version=4.0';
import GObject from 'gi://GObject?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import Graphene from 'gi://Graphene?version=1.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Adw from 'gi://Adw?version=1';
import Gtk4LayerShell from 'gi://Gtk4LayerShell?version=1.0';
import {
	flushSync,
	mountGtk,
	registerGINamespace,
	HostApp,
	ShellHost,
	ModuleLoader,
	HOST_API_VERSION,
	createDefaultHostConfig,
	keybindsHudModule,
	powermenuModule,
	oobeModule
} from ${JSON.stringify(bundleUrl)};

registerGINamespace('GLib', GLib);
registerGINamespace('Gtk', Gtk);
registerGINamespace('Gdk', Gdk);
registerGINamespace('Gsk', Gsk);
registerGINamespace('GObject', GObject);
registerGINamespace('Gio', Gio);
registerGINamespace('Pango', Pango);
registerGINamespace('Graphene', Graphene);
registerGINamespace('GdkPixbuf', GdkPixbuf);
registerGINamespace('Adw', Adw);
registerGINamespace('Gtk4LayerShell', Gtk4LayerShell);

const mainCtx = GLib.MainContext.default();
function pumpLoop(ms = 30) {
	return new Promise((resolve) => {
		let done = false;
		GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
			done = true;
			resolve();
			return GLib.SOURCE_REMOVE;
		});
		while (!done) {
			mainCtx.iteration(true);
		}
	});
}

function forceGcCycles(count = 4) {
	for (let i = 0; i < count; i++) {
		// Allocate objects/timers in between GC sweeps to exercise freed GSource reuse safety
		const tmpId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => GLib.SOURCE_REMOVE);
		GLib.Source.remove(tmpId);
		imports.system.gc();
	}
}

const config = createDefaultHostConfig();
config.mode = 'headless';
config.modules = {
	'keybinds-hud': { enabled: true, options: {} },
	powermenu: { enabled: true, options: {} },
	oobe: { enabled: true, options: { autoOpen: false, sentinelPath: ${JSON.stringify(sentinelPath)} } }
};

const loader = new ModuleLoader({
	moduleRoots: [],
	userConfigRoot: ${JSON.stringify(path.join(tmpDir, 'empty-user'))},
	onWarn: () => {}
});

loader.registerModule('keybinds-hud', {
	manifest: { ...${JSON.stringify(keybindsManifest)}, apiVersion: HOST_API_VERSION },
	load: async () => keybindsHudModule
});
loader.registerModule('powermenu', {
	manifest: { ...${JSON.stringify(powermenuManifest)}, apiVersion: HOST_API_VERSION },
	load: async () => powermenuModule
});
loader.registerModule('oobe', {
	manifest: { ...${JSON.stringify(oobeManifest)}, apiVersion: HOST_API_VERSION },
	load: async () => oobeModule
});

const host = new ShellHost({
	config,
	loader,
	onWarn: () => {},
	onError: (msg, err) => {
		printerr('HOST_ERROR: ' + msg + ' ' + String(err ?? ''));
	}
});

const hasDisplay = Boolean(GLib.getenv('WAYLAND_DISPLAY') || GLib.getenv('DISPLAY'));
const gtkReady = hasDisplay && Gtk.init_check();
let mountedApp = null;

if (gtkReady) {
	Adw.init();
	mountedApp = mountGtk(HostApp, {
		props: { host }
	});
	flushSync();
	for (let i = 0; i < 40 && !host.running; i++) {
		await pumpLoop(15);
	}
} else {
	await host.start();
}

if (!host.running) {
	throw new Error('ShellHost failed to start inside GJS test');
}

const initialDormant = host.getDormantModules();
for (const id of ['keybinds-hud', 'powermenu', 'oobe']) {
	if (!initialDormant.includes(id)) {
		throw new Error('Expected module ' + id + ' to boot dormant, got ' + JSON.stringify(initialDormant));
	}
}

// 1. Exact Wave 4 crash repro: hydrate keybinds-hud via status (mounted=false) -> dehydrate -> GC sweeps
const statusCall = await host.ipc.dispatch({ target: 'keybinds-hud', method: 'status', args: [] });
if (!statusCall.ok) {
	throw new Error('keybinds-hud status failed: ' + JSON.stringify(statusCall));
}
await pumpLoop(30);
if (gtkReady) flushSync();

const dehydrateKeybinds = await host.ipc.dispatch({
	target: 'host',
	method: 'dehydrate',
	args: ['keybinds-hud']
});
if (!dehydrateKeybinds.ok || !dehydrateKeybinds.result?.dehydrated) {
	throw new Error('dehydrate keybinds-hud failed: ' + JSON.stringify(dehydrateKeybinds));
}
await pumpLoop(30);
if (gtkReady) flushSync();
forceGcCycles(5);

// 2. Full hydrate -> open -> close -> dehydrate -> GC sweep cycle across all three overlays
for (const id of ['keybinds-hud', 'powermenu', 'oobe']) {
	const openRes = await host.ipc.dispatch({ target: id, method: 'open', args: [] });
	if (!openRes.ok) {
		throw new Error(id + ' open failed: ' + JSON.stringify(openRes));
	}
	await pumpLoop(40);
	if (gtkReady) flushSync();

	const closeRes = await host.ipc.dispatch({ target: id, method: 'close', args: [] });
	if (!closeRes.ok) {
		throw new Error(id + ' close failed: ' + JSON.stringify(closeRes));
	}
	await pumpLoop(40);
	if (gtkReady) flushSync();

	const dehydrated = await host.dehydrateModule(id, { reason: 'test', force: true });
	if (!dehydrated) {
		throw new Error('Expected dehydrateModule(' + id + ') to return true');
	}
	await pumpLoop(30);
	if (gtkReady) flushSync();
	forceGcCycles(4);

	// Re-hydrate once more to ensure clean second lifecycle + teardown
	const reStatus = await host.ipc.dispatch({ target: id, method: 'status', args: [] });
	if (!reStatus.ok) {
		throw new Error(id + ' re-hydrate status failed: ' + JSON.stringify(reStatus));
	}
	await pumpLoop(25);
	const reDehydrate = await host.dehydrateModule(id, { reason: 'test', force: true });
	if (!reDehydrate) {
		throw new Error('Expected second dehydrateModule(' + id + ') to return true');
	}
	await pumpLoop(25);
	forceGcCycles(3);
}

if (mountedApp) {
	await mountedApp.unmount();
	flushSync();
} else {
	await host.stop();
}
await pumpLoop(30);
forceGcCycles(4);

print('WAVE4_GJS_GC_OK:' + JSON.stringify({ gtkReady, dormant: host.getDormantModules() }));
`;

		await fs.promises.writeFile(driverPath, driverSource, 'utf8');

		const layerShellLib = [
			'/lib64/libgtk4-layer-shell.so',
			'/usr/lib64/libgtk4-layer-shell.so',
			'/usr/lib/libgtk4-layer-shell.so',
			'/usr/lib/x86_64-linux-gnu/libgtk4-layer-shell.so'
		].find((p) => fs.existsSync(p));

		const env = { ...process.env };
		if (env.WAYLAND_DISPLAY && layerShellLib) {
			env.LD_PRELOAD = layerShellLib;
			env.SVELTE_GJS_LAYER_SHELL_PRELOADED = '1';
		}

		const res = spawnSync('gjs', ['-m', driverPath], {
			encoding: 'utf8',
			timeout: 30000,
			env
		});

		assert.equal(res.signal, null, `gjs -m terminated with signal ${res.signal}\nSTDERR:\n${res.stderr}`);
		assert.equal(
			res.status,
			0,
			`gjs -m exited ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
		);
		assert.doesNotMatch(
			String(res.stderr || ''),
			/(GLib-CRITICAL|Gtk-CRITICAL|Gjs-CRITICAL|g_source_unref|assertion .* failed|HOST_ERROR|TypeError|ReferenceError|SyntaxError)/i,
			`Unexpected GLib/GTK/GJS criticals or errors on stderr:\n${res.stderr}`
		);

		const okLine = String(res.stdout || '')
			.split(/\r?\n/)
			.find((line) => line.startsWith('WAVE4_GJS_GC_OK:'));
		assert.ok(okLine, `Expected WAVE4_GJS_GC_OK marker on stdout, got:\n${res.stdout}`);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('real GJS (gjs -m) libwayland_blur periodic malloc_trim(0) reclaims >=30MB freed GTK4 heap cleanly', async (t) => {
	const gjsCheck = spawnSync('gjs', ['--version'], { encoding: 'utf8' });
	if (gjsCheck.status !== 0) {
		t.skip('gjs binary not available in environment');
		return;
	}
	if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) {
		t.skip('No display server available for GTK4/blur preload test');
		return;
	}

	const blurLib = path.join(rootDir, 'dist', 'native', 'libwayland_blur.so');
	if (!fs.existsSync(blurLib)) {
		t.skip('dist/native/libwayland_blur.so not built yet');
		return;
	}

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-wave4-malloc-trim-'));
	try {
		const driverPath = path.join(tmpDir, 'trim-driver.mjs');
		const driverSource = `
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

if (!Gtk.init_check()) {
	print('WAVE4_TRIM_SKIP:no_gtk');
	imports.system.exit(0);
}

const ctx = GLib.MainContext.default();
function drain() {
	for (let i = 0; i < 500 && ctx.pending(); i++) {
		ctx.iteration(false);
	}
}

function readMemKb() {
	const [, rollupBytes] = GLib.file_get_contents('/proc/self/smaps_rollup');
	const rollup = new TextDecoder().decode(rollupBytes);
	const pdMatch = rollup.match(/^Private_Dirty:\\s+(\\d+)/m);
	const pdKb = pdMatch ? Number(pdMatch[1]) : 0;

	const [, smapsBytes] = GLib.file_get_contents('/proc/self/smaps');
	let heapKb = 0;
	let cur = '';
	for (const line of new TextDecoder().decode(smapsBytes).split('\\n')) {
		const parts = line.split(/\\s+/);
		if (parts[0] && parts[0].includes('-') && parts.length >= 5) {
			cur = parts.slice(5).join(' ') || '[anon]';
		} else if (line.startsWith('Private_Dirty:')) {
			if (cur === '[heap]') heapKb += Number(parts[1]);
		}
	}
	return { pdKb, heapKb };
}

// Churn 15 cycles x 200 GTK4 rows (9000+ widgets) then unparent without waiting for timer yet
for (let cycle = 0; cycle < 15; cycle++) {
	const root = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6 });
	for (let i = 0; i < 200; i++) {
		const row = new Gtk.Box({ orientation: Gtk.Orientation.HORIZONTAL, spacing: 8 });
		row.append(new Gtk.Label({ label: \`Trim row \${cycle}-\${i} payload\` }));
		row.append(new Gtk.Button({ label: \`Action \${i}\` }));
		row.append(new Gtk.Switch());
		root.append(row);
	}
	let child = root.get_first_child();
	while (child) {
		const next = child.get_next_sibling();
		child.unparent();
		child = next;
	}
}

const peak = readMemKb();
imports.system.gc();
drain();
imports.system.gc();
drain();

// Wait 1.5s so SVELTE_GJS_MALLOC_TRIM_SEC=1 initial G_PRIORITY_LOW malloc_trim(0) fires
const loop = new GLib.MainLoop(null, false);
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
	loop.quit();
	return GLib.SOURCE_REMOVE;
});
loop.run();

const after = readMemKb();
print('WAVE4_TRIM_STATS:' + JSON.stringify({
	peakPdKb: peak.pdKb,
	afterPdKb: after.pdKb,
	peakHeapKb: peak.heapKb,
	afterHeapKb: after.heapKb
}));
`;
		await fs.promises.writeFile(driverPath, driverSource, 'utf8');

		const res = spawnSync('gjs', ['-m', driverPath], {
			encoding: 'utf8',
			timeout: 30000,
			env: {
				...process.env,
				LD_PRELOAD: blurLib,
				SVELTE_GJS_BLUR_FORCE: '1',
				SVELTE_GJS_MALLOC_TRIM_SEC: '1',
				MALLOC_ARENA_MAX: '2'
			}
		});

		assert.equal(res.signal, null, `gjs -m terminated with signal ${res.signal}\nSTDERR:\n${res.stderr}`);
		assert.equal(res.status, 0, `gjs -m exited ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
		assert.doesNotMatch(
			String(res.stderr || ''),
			/(GLib-CRITICAL|Gtk-CRITICAL|Gjs-CRITICAL|assertion .* failed|SIGSEGV)/i,
			`Unexpected criticals on stderr:\n${res.stderr}`
		);

		const stdout = String(res.stdout || '');
		if (stdout.includes('WAVE4_TRIM_SKIP:no_gtk')) {
			t.skip('Gtk.init_check() returned false in test environment');
			return;
		}

		const statsLine = stdout
			.split(/\r?\n/)
			.find((line) => line.startsWith('WAVE4_TRIM_STATS:'));
		assert.ok(statsLine, `Expected WAVE4_TRIM_STATS on stdout, got:\n${stdout}`);
		const stats = JSON.parse(statsLine.slice('WAVE4_TRIM_STATS:'.length));
		const reclaimedPdKb = stats.peakPdKb - stats.afterPdKb;
		const reclaimedHeapKb = stats.peakHeapKb - stats.afterHeapKb;
		assert.ok(
			reclaimedPdKb >= 30 * 1024,
			`Expected >=30MB Private_Dirty reclamation, got ${(reclaimedPdKb / 1024).toFixed(1)}MB (${JSON.stringify(stats)})`
		);
		assert.ok(
			reclaimedHeapKb >= 30 * 1024,
			`Expected >=30MB [heap] reclamation, got ${(reclaimedHeapKb / 1024).toFixed(1)}MB (${JSON.stringify(stats)})`
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
