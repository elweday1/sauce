import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	ShellHost,
	ModuleLoader,
	HostCssLoader,
	HOST_API_VERSION
} from '../src/host/index.ts';
import { HostIpcRouter } from '../src/host/ipc-router.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeSilentHost(registrations, moduleIds, extraOpts = {}) {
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
			theme: { style: 'glass' },
			modules,
			profiles: {},
			hooks: {}
		},
		loader,
		css,
		onWarn: () => {},
		onError: () => {},
		...extraOpts
	});
}

test('runtime render fault immediately quarantines and unregisters faulty module while healthy siblings stay up', async () => {
	let faultyStopped = 0;
	let healthyStopped = 0;
	let faultyCtx = null;

	const host = makeSilentHost(
		[
			{
				manifest: { id: 'faulty-mod', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start(ctx) {
						faultyCtx = ctx;
						ctx.registerCss('.faulty { color: red; }');
						ctx.registerIpc({ ping: () => 'pong' });
						return () => {
							faultyStopped++;
						};
					}
				})
			},
			{
				manifest: { id: 'healthy-mod', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start(ctx) {
						ctx.registerIpc({ ping: () => 'ok' });
						return () => {
							healthyStopped++;
						};
					}
				})
			}
		],
		['faulty-mod', 'healthy-mod']
	);

	const quarantinedEvents = [];
	host.on('host:module-quarantined', (ev) => quarantinedEvents.push(ev));

	await host.start();
	assert.ok(host.getActiveModule('faulty-mod'));
	assert.ok(host.getActiveModule('healthy-mod'));

	faultyCtx.reportFault(new Error('Simulated GTK render crash'), 'render');
	await new Promise((r) => setTimeout(r, 15));

	assert.equal(host.getActiveModule('faulty-mod'), undefined, 'faulty module must be unregistered');
	assert.equal(faultyStopped, 1, 'faulty module cleanup must run');
	assert.ok(host.getActiveModule('healthy-mod'), 'healthy sibling must remain active');
	assert.equal(healthyStopped, 0, 'healthy sibling must not be stopped');
	assert.equal(quarantinedEvents.length, 1);
	assert.equal(quarantinedEvents[0].id, 'faulty-mod');
	assert.equal(quarantinedEvents[0].phase, 'render');

	const failed = host.getFailedModules().find((f) => f.id === 'faulty-mod');
	assert.ok(failed, 'quarantined module must be recorded in failedModules');
	assert.equal(failed.reason, 'runtime-fault');

	await host.stop();
});

test('repeated throwing event-bus listener auto-quarantines module without breaking other listeners', async () => {
	let healthyReceived = 0;
	let buggyStopped = 0;

	const host = makeSilentHost(
		[
			{
				manifest: { id: 'buggy-listener', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start(ctx) {
						ctx.on('demo:ping', () => {
							throw new Error('boom in listener');
						});
						return () => {
							buggyStopped++;
						};
					}
				})
			},
			{
				manifest: { id: 'healthy-listener', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start(ctx) {
						ctx.on('demo:ping', () => {
							healthyReceived++;
						});
					}
				})
			}
		],
		['buggy-listener', 'healthy-listener']
	);

	await host.start();

	// 1st and 2nd faults are isolated; 3rd fault crosses the 3-in-10s threshold and quarantines
	host.emit('demo:ping');
	host.emit('demo:ping');
	assert.ok(host.getActiveModule('buggy-listener'), 'still active below threshold');
	host.emit('demo:ping');
	await new Promise((r) => setTimeout(r, 15));

	assert.equal(host.getActiveModule('buggy-listener'), undefined, 'quarantined after 3rd fault');
	assert.equal(buggyStopped, 1);
	assert.equal(healthyReceived, 3, 'healthy listener must receive every event despite sibling throws');

	host.emit('demo:ping');
	assert.equal(healthyReceived, 4);

	await host.stop();
});

test('protected module is isolated rather than unregistered on runtime fault', async () => {
	let secCtx = null;
	let secStopped = 0;

	const host = makeSilentHost(
		[
			{
				manifest: { id: 'sec-mod', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start(ctx) {
						secCtx = ctx;
						ctx.setProtected(true);
						return () => {
							secStopped++;
						};
					}
				})
			}
		],
		['sec-mod']
	);

	await host.start();
	secCtx.reportFault(new Error('non-fatal UI glitch'), 'render');
	await new Promise((r) => setTimeout(r, 15));

	assert.ok(host.getActiveModule('sec-mod'), 'protected module must remain active');
	assert.equal(secStopped, 0);

	await host.stop();
});

test('Wayland protocol lifecycle & core domain-purity invariants', () => {
	const blurC = fs.readFileSync(path.join(ROOT, 'src/gtk/blur/wayland_blur.c'), 'utf8');
	assert.match(blurC, /struct wl_surface \*effect_wl_surface;/, 'must track effect wl_surface identity');
	assert.match(blurC, /struct wl_surface \*alpha_wl_surface;/, 'must track alpha wl_surface identity');
	assert.match(blurC, /"unmap",\s*G_CALLBACK\(on_widget_unmap\)/, 'must tear down Wayland proxies on unmap');
	assert.doesNotMatch(
		blurC,
		/ext_background_effect_surface_v1_set_blur_region\([^)]*NULL\);\s*ext_background_effect_surface_v1_destroy/,
		'must not call set_blur_region(NULL) right before destroy (causes Error 71 on dead wl_surface)'
	);

	const authScreen = fs.readFileSync(
		path.join(ROOT, 'src/ui/components/AuthScreen.svelte'),
		'utf8'
	);
	assert.match(
		authScreen,
		/\{@attach attachSurfaceWindow\(mon\.key\)\}/,
		'AuthScreen must key window attachment on stable mon.key to prevent session-lock double-attach'
	);

	const setupC = fs.readFileSync(path.join(ROOT, 'core/setup.c'), 'utf8');
	assert.doesNotMatch(
		setupC,
		/GREETER|LOCK|POWERMENU|LAUNCHER/,
		'core/setup.c must not hardcode module-specific environment variables'
	);

	const hostSettingsTs = fs.readFileSync(path.join(ROOT, 'src/host/settings.ts'), 'utf8');
	assert.doesNotMatch(
		hostSettingsTs,
		/id:\s*'(workspace\/bar|workspace\/dock|connectivity\/wifi|look-and-feel\/wallpaper)'/,
		'src/host/settings.ts must not hardcode desktop module settings pages'
	);
});

test('hanging module start() times out cleanly and sibling modules still start', async () => {
	const host = makeSilentHost(
		[
			{
				manifest: { id: 'hung-start', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start() {
						return new Promise(() => {});
					}
				})
			},
			{
				manifest: { id: 'healthy-sibling', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start() {}
				})
			}
		],
		['hung-start', 'healthy-sibling'],
		{ moduleStartTimeoutMs: 40 }
	);

	await host.start();
	assert.equal(host.getActiveModule('hung-start'), undefined, 'hung module must not become active');
	assert.ok(host.getActiveModule('healthy-sibling'), 'sibling module must start normally');

	const failed = host.getFailedModules().find((f) => f.id === 'hung-start');
	assert.ok(failed, 'hung module must be recorded in failedModules');
	assert.match(failed.error, /timed out after 40ms/);

	await host.stop();
});

test('hanging async module cleanup times out cleanly during quarantine and host stop', async () => {
	let faultyCtx = null;
	const warnings = [];
	const host = makeSilentHost(
		[
			{
				manifest: { id: 'hung-cleanup', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start(ctx) {
						faultyCtx = ctx;
						return () => new Promise(() => {});
					}
				})
			},
			{
				manifest: { id: 'healthy-peer', apiVersion: HOST_API_VERSION },
				load: async () => ({
					start() {}
				})
			}
		],
		['hung-cleanup', 'healthy-peer'],
		{
			moduleStopTimeoutMs: 40,
			onWarn: (msg) => warnings.push(msg)
		}
	);

	await host.start();
	const quarantined = await host.quarantineModule('hung-cleanup', new Error('boom'), 'runtime');
	assert.equal(quarantined, true, 'quarantineModule must settle without hanging');
	assert.ok(faultyCtx);
	assert.ok(host.getActiveModule('healthy-peer'), 'healthy sibling must stay running');
	assert.ok(warnings.some((w) => w.includes('timed out after 40ms')));

	await host.stop();
});

test('HostIpcRouter times out hung async IPC handlers cleanly without leaking', async () => {
	const router = new HostIpcRouter({ handlerTimeoutMs: 40 });
	router.registerTarget('slow', {
		hang: () => new Promise(() => {}),
		fast: () => 'ok'
	});

	const hung = await router.dispatch({ id: 7, target: 'slow', method: 'hang' });
	assert.equal(hung.id, 7);
	assert.equal(hung.ok, false);
	assert.equal(hung.code, 'HANDLER_ERROR');
	assert.match(hung.error, /timed out after 40ms/);

	const fast = await router.dispatch({ id: 8, target: 'slow', method: 'fast' });
	assert.equal(fast.ok, true);
	assert.equal(fast.result, 'ok');
});
