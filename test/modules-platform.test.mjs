import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadBundle(contents, options = {}) {
	const result = await esbuild.build({
		stdin: {
			contents,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__test_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		write: false,
		plugins: [
			{
				name: 'module-test-harness',
				setup(build) {
					if (options.setupPlugin) options.setupPlugin(build);

					build.onResolve({ filter: /\.(svelte|css)$/ }, (args) => ({
						path: args.path,
						external: true
					}));

					build.onResolve({ filter: /^#sys\/(fs|process|desktop|dbus|socket|storage|dialog|types)$/ }, (args) => {
						const sub = args.path.slice('#sys/'.length);
						return { path: path.join(root, `src/sys/${sub}.ts`) };
					});

					build.onResolve({ filter: /^#host\/(native|env)$/ }, (args) => ({
						path: path.join(root, `src/host/${args.path.slice('#host/'.length)}.ts`)
					}));

					build.onResolve({ filter: /^#host$/ }, () => ({
						path: '#host',
						namespace: 'stub-host'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-host' }, () => ({
						resolveDir: root,
						contents: `
							export * from './src/host/helpers.ts';
							export const HOST_API_VERSION = 1;
							export function hasBinary(name) { return Boolean(globalThis.__SAUCE_TEST_BINARIES__?.[name] ?? false); }
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#ui\/surface$/ }, () => ({
						path: '#ui/surface',
						namespace: 'stub-ui-surface'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ui-surface' }, () => ({
						contents: `
							export class SignalScope {
								#cleanups = [];
								connect() {}
								add(fn) { if (typeof fn === 'function') this.#cleanups.push(fn); }
								timeout(ms, fn) {
									const id = setTimeout(() => { fn(); }, ms);
									const cancel = () => clearTimeout(id);
									this.#cleanups.push(cancel);
									return cancel;
								}
								dispose() {
									for (const fn of this.#cleanups.splice(0)) {
										try { fn(); } catch {}
									}
								}
							}
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#ui$/ }, () => ({
						path: '#ui',
						namespace: 'stub-ui'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ui' }, () => ({
						contents: `
							export function classifyDevice() { return { category: 'speaker', icon: 'speaker' }; }
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						contents: `
							export function getGI() { return null; }
							export async function execAsync() { return { ok: false, code: 1, stdout: '', stderr: '' }; }
							export function isGjsEnvironment() { return false; }
							export function getDbusConnection() { return null; }
							export function buildInterfaceXml() { return '<node/>'; }
							export function packVariant(s, v) { return v; }
							export function unpackVariant(v) { return v; }
							export async function callDbusMethod() { return null; }
							export async function getDbusProperty() { return null; }
							export async function setDbusProperty() {}
							export async function getAllDbusProperties() { return {}; }
							export function watchDbusName() { return () => {}; }
							export function watchObjectManager() { return () => {}; }
							export function createDbusProxy() { return {}; }
							export function exportDbusService() { return { emitSignal() {}, notifyPropertiesChanged() {}, unexport() {} }; }
							export function announce() {}
							export function copyToClipboard() {}
							export const desktopStyle = { reducedMotion: false, highContrast: false };
							export function getApp() { return null; }
							export function getMonitors() { return []; }
							export function isReducedMotion() { return false; }
							export class MonitorQuery {}
							export async function readClipboardText() { return null; }
							export function watchClipboard() { return () => {}; }
							export class SignalScope { connect() {} add() {} timeout() { return () => {}; } dispose() {} }
						`,
						loader: 'js'
					}));

					// Compile `.svelte.ts` rune modules cleanly with Svelte 5 compiler
					build.onLoad({ filter: /\.svelte\.ts$/ }, async (args) => {
						const raw = await fs.promises.readFile(args.path, 'utf8');
						const stripped = await esbuild.transform(raw, {
							loader: 'ts',
							sourcefile: args.path,
							tsconfigRaw: {
								compilerOptions: { verbatimModuleSyntax: true }
							}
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

	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

async function loadModule(relPath, options = {}) {
	return loadBundle(`export * from ${JSON.stringify('./' + relPath)};`, options);
}

test('CI zero-GTK invariant: ALL src/modules/ and src/settings/ files have zero #gtk, getGI(, or gi:// leakage', () => {
	const violations = [];
	const walk = (dir) => {
		if (!fs.existsSync(dir)) return;
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.svelte')) continue;
			const src = fs.readFileSync(full, 'utf8');
			if (/from\s+['"]#gtk(?:\/[^'"]*)?['"]/.test(src) || /\bgetGI\s*\(/.test(src) || /['"]gi:\/\//.test(src)) {
				violations.push(path.relative(root, full));
			}
		}
	};

	walk(path.join(root, 'src/modules'));
	walk(path.join(root, 'src/settings'));
	assert.deepEqual(violations, []);
});

test('keybinds-hud merges compositor + shell shortcuts, splits keycaps, and tracks open/close IPC state', async () => {
	const hud = await loadModule('src/modules/keybinds-hud/index.ts');

	assert.deepEqual(hud.splitKeycaps('Mod+Shift+Return'), ['Mod', 'Shift', 'Return']);
	assert.deepEqual(hud.splitKeycaps('Mod++'), ['Mod', '+']);
	assert.deepEqual(hud.splitKeycaps('+'), ['+']);

	const merged = hud.mergeKeybinds(
		[
			{ combo: 'Mod + Space', action: 'custom-launcher', description: 'Custom Launcher' },
			{ combo: 'Super+T', action: 'spawn alacritty', description: 'Terminal' }
		],
		{
			config: {
				extraKeybinds: [{ combo: 'Alt+X', action: 'extra-action', description: 'Extra' }]
			},
			listIpcActions: () => [
				{
					target: 'demo',
					method: 'toggle',
					command: 'sauce call demo toggle',
					label: 'Toggle Demo',
					description: 'Toggle dynamic IPC action',
					bindable: true
				}
			]
		}
	);
	const spaceEntries = merged.filter((m) => m.combo.replace(/\s+/g, '').toLowerCase() === 'mod+space');
	assert.equal(spaceEntries.length, 1);
	assert.equal(spaceEntries[0].source, 'compositor');
	assert.equal(spaceEntries[0].action, 'custom-launcher');
	assert.ok(merged.some((m) => m.combo === 'Alt+X'));
	assert.ok(
		merged.some((m) => m.action === 'sauce call demo toggle' && m.category === 'Shell Actions')
	);

	const handlers = new Map();
	const stop = await hud.keybindsHudModule.start({
		config: {},
		emit() {},
		on(topic, fn) {
			handlers.set(topic, fn);
			return () => handlers.delete(topic);
		}
	});
	try {
		assert.equal(hud.getKeybindsHudState().open, false);
		handlers.get('keybinds-hud:toggle')?.();
		assert.equal(hud.getKeybindsHudState().open, true);
		handlers.get('surface:close-all')?.();
		assert.equal(hud.getKeybindsHudState().open, false);
		assert.equal(hud.keybindsHudModule.ipc().open().open, true);
		assert.equal(hud.keybindsHudModule.ipc().close().open, false);
	} finally {
		stop();
	}
});

test('oobe manages sentinel state, compositor include snippets, and open/complete/reset IPC cleanly', async () => {
	const oobe = await loadModule('src/modules/oobe/index.ts');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-oobe-test-'));
	const sentinelPath = path.join(tmpDir, '.oobe-done');

	try {
		assert.equal(oobe.getCompositorIncludeSnippet('hyprland').includeLine, 'source = ~/.config/hypr/sauce.conf');
		assert.equal(oobe.getCompositorIncludeSnippet('niri').includeLine, 'include "sauce/sauce.kdl"');
		assert.equal(oobe.isOobeCompleted({ sentinelPath }), false);

		const handlers = new Map();
		const emitted = [];
		const ctx = {
			config: { autoOpen: false, sentinelPath },
			emit(topic, payload) {
				emitted.push({ topic, payload });
			},
			on(topic, fn) {
				handlers.set(topic, fn);
				return () => handlers.delete(topic);
			}
		};
		const stop = await oobe.oobeModule.start(ctx);
		const ipc = oobe.oobeModule.ipc(ctx);
		try {
			assert.equal(ipc.status().completed, false);
			assert.equal(ipc.open().open, true);
			oobe.selectOobeTheme('ink', ctx);
			assert.ok(emitted.some((e) => e.topic === 'theme:set-style' && e.payload.style === 'ink'));
			const done = await ipc.complete();
			assert.equal(done.completed, true);
			assert.equal(done.open, false);
			assert.equal(oobe.isOobeCompleted({ sentinelPath }), true);
			const afterReset = await ipc.reset();
			assert.equal(afterReset.completed, false);
			assert.equal(oobe.isOobeCompleted({ sentinelPath }), false);
		} finally {
			stop();
		}
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('osk maps content purpose to layouts, supports split-hand geometry, and handles mode/show/hide/toggle IPC', async () => {
	const osk = await loadModule('src/modules/osk/index.ts');
	const layouts = await loadModule('src/modules/osk/layouts.ts');

	assert.equal(layouts.purposeToLayout(0), 'alpha');
	assert.equal(layouts.purposeToLayout(2), 'numeric');
	assert.equal(layouts.purposeToLayout(3), 'numeric');
	assert.equal(layouts.purposeToLayout(4), 'numeric');
	assert.equal(layouts.purposeToLayout(8), 'numeric');

	for (const id of ['alpha', 'symbols', 'symbols2', 'numeric']) {
		assert.equal(layouts.OSK_LAYOUTS[id].length, 5, `${id} full layout must have 5 rows`);
		assert.equal(layouts.OSK_SPLIT_LAYOUTS[id].left.length, 5, `${id} split left must have 5 rows`);
		assert.equal(layouts.OSK_SPLIT_LAYOUTS[id].right.length, 5, `${id} split right must have 5 rows`);
	}

	const metrics = layouts.computeOskMetrics(1706, 1, 'split');
	assert.ok(metrics.travelDistance > metrics.deckHeight);
	assert.ok(metrics.stageHeight > metrics.deckHeight + metrics.bottomMargin);
	assert.ok(metrics.islandWidth * 2 < metrics.stageSpanWidth);

	const approxW = layouts.computeKeyWidthPx(1, 10, metrics.fullRowInnerWidth, 10, metrics.keyGap);
	assert.ok(approxW > 40);
	const rowWidths = layouts.computeRowKeyWidths(
		layouts.OSK_LAYOUTS.alpha[1],
		metrics.fullRowInnerWidth,
		metrics.keyGap
	);
	assert.equal(
		rowWidths.reduce((s, w) => s + w, 0) + (rowWidths.length - 1) * metrics.keyGap,
		metrics.fullRowInnerWidth
	);

	assert.equal(osk.resolveAutoMode(1706, 1066, true, {}), 'split');
	assert.equal(osk.resolveAutoMode(800, 1280, true, {}), 'full');
	assert.equal(osk.resolveAutoMode(1706, 1066, false, {}), 'full');
	assert.equal(osk.resolveAutoMode(1706, 1066, false, { defaultMode: 'split' }), 'split');

	assert.equal(osk.shouldAutoShowOsk(false, true, {}), false);
	assert.equal(osk.shouldAutoShowOsk(true, true, {}), true);
	assert.equal(osk.shouldAutoShowOsk(true, false, { autoShow: false }), false);
	assert.equal(osk.shouldAutoShowOsk(false, false, { alwaysAutoShow: true }), true);

	const sampleKey = layouts.OSK_LAYOUTS.alpha[1][0]; // 'q' / 'Q'
	assert.equal(layouts.getKeyDisplayLabel(sampleKey, 'off'), 'q');
	assert.equal(layouts.getKeyDisplayLabel(sampleKey, 'once'), 'Q');
	assert.deepEqual(
		layouts.resolveKeyCommit(sampleKey, { shift: 'once', ctrl: true, alt: false }),
		{
			type: 'commit',
			text: 'Q',
			modMask: layouts.MOD_MASK_CTRL,
			resetOneShot: true
		}
	);

	const handlers = new Map();
	const emitted = [];
	const ctx = {
		config: {},
		useOptional: () => undefined,
		emit(topic, payload) {
			emitted.push({ topic, payload });
		},
		on(topic, fn) {
			handlers.set(topic, fn);
			return () => handlers.delete(topic);
		}
	};

	const stop = await osk.oskModule.start(ctx);
	const ipc = osk.oskModule.ipc(ctx);
	try {
		assert.equal(ipc.status().visible, false);
		assert.equal(ipc.status().mode, 'full');
		assert.equal(ipc.setMode('split').mode, 'split');
		assert.equal(ipc.setMode('toggle').mode, 'full');
		assert.equal(ipc.setMode('split').mode, 'split');
		assert.equal(ipc.setMode('full').mode, 'full');
		assert.equal(ipc.toggle().visible, true);
		assert.equal(ipc.setLayout('symbols').layout, 'symbols');
		assert.equal(osk.cycleShift().shift, 'once');
		assert.equal(osk.toggleCtrl().ctrl, true);
		assert.equal(ipc.hide().visible, false);
		assert.equal(ipc.status().ctrl, false);
		handlers.get('osk:show')?.();
		assert.equal(ipc.status().visible, true);
		handlers.get('surface:close-all')?.();
		assert.equal(ipc.status().visible, false);
		assert.ok(emitted.some((e) => e.topic === 'osk:state'));
	} finally {
		stop();
	}
});

test('night-light runs cleanly without GTK, updates Kelvin/IPC state, and disposes all listeners on stop()', async () => {
	const nl = await loadModule('src/modules/night-light/index.svelte.ts');

	let unsubCount = 0;
	const emitted = [];
	const listeners = new Map();
	let provided = null;

	const stop = await nl.nightLightModule.start({
		config: { enabled: true, kelvin: 3800, scheduleMode: 'manual' },
		on(topic, fn) {
			listeners.set(topic, fn);
			return () => {
				unsubCount++;
				listeners.delete(topic);
			};
		},
		emit(topic, data) {
			emitted.push({ topic, data });
		},
		provide(_name, val) {
			provided = val;
		},
		useOptional() {
			return null;
		}
	});

	assert.ok(provided);
	assert.equal(nl.getNightLightProvider(), provided);
	assert.deepEqual(nl.nightLightModule.ipc().status(), {
		enabled: true,
		kelvin: 3800,
		schedule: 'manual'
	});

	await nl.nightLightModule.ipc().setKelvin('4500');
	assert.equal(nl.nightLightModule.ipc().status().kelvin, 4500);
	assert.ok(emitted.some((e) => e.topic === 'night-light:changed' && e.data.kelvin === 4500));

	await nl.nightLightModule.ipc().off();
	assert.equal(nl.nightLightModule.ipc().status().enabled, false);

	stop();
	assert.equal(unsubCount, 5);
	assert.equal(nl.getNightLightProvider(), null);
});

test('software-depot executes update checks and streams line-by-line logs via #sys/process adapter', async () => {
	const bundle = await loadBundle(`
		export { setProcessAdapter, resetProcessAdapter } from '#sys/process';
		export { depotEngine } from './src/modules/software-depot/depot-engine.svelte.ts';
	`);
	const { depotEngine, setProcessAdapter, resetProcessAdapter } = bundle;

	globalThis.__SAUCE_TEST_BINARIES__ = {
		dnf: true,
		pkexec: true,
		flatpak: false,
		fwupdmgr: false
	};

	const killedSignals = [];
	setProcessAdapter({
		async exec(argv) {
			if (argv[0] === 'dnf' && argv.includes('check-upgrade')) {
				return {
					ok: true,
					code: 100,
					stdout: 'mesa-vulkan-drivers.x86_64   25.0.0-1.fc42   updates\n',
					stderr: ''
				};
			}
			return { ok: true, code: 0, stdout: '', stderr: '' };
		},
		spawn(_argv) {
			async function* linesOf(items) {
				for (const item of items) yield item;
			}
			return {
				pid: 4242,
				stdoutLines: linesOf(['Downloading packages...', 'Verifying transaction']),
				stderrLines: linesOf([]),
				exited: Promise.resolve({ code: 0 }),
				async writeStdin() {},
				async closeStdin() {},
				kill(sig) {
					killedSignals.push(sig ?? 'SIGTERM');
				}
			};
		},
		launchDetached() {},
		which: (bin) => `/usr/bin/${bin}`
	});

	try {
		const emittedActivities = [];
		const stop = depotEngine.start({
			config: {},
			register(_cap, _meta) {
				return (payload) => {
					emittedActivities.push(payload);
					return {
						emit(patch) { emittedActivities.push(patch); },
						next(emitter, nextPayload) { emitter?.(nextPayload); },
						dispose() {},
						disposed: false
					};
				};
			},
			useOptional: () => null
		});

		try {
			const count = await depotEngine.refresh();
			assert.equal(count, 1);
			assert.equal(depotEngine.updates[0].id, 'mesa-vulkan-drivers');
			assert.equal(depotEngine.updates[0].version, '25.0.0-1.fc42');

			const updated = await depotEngine.updateAll();
			assert.equal(updated, true);
			assert.ok(depotEngine.logs.some((l) => l.text === 'Downloading packages...'));
			assert.ok(depotEngine.logs.some((l) => l.text.startsWith('Completed:')));
		} finally {
			stop();
		}
	} finally {
		delete globalThis.__SAUCE_TEST_BINARIES__;
		resetProcessAdapter();
	}
});

test('software-depot requests isolate: background on update checks and streamed installs', async () => {
	const bundle = await loadBundle(`
		export { setProcessAdapter, resetProcessAdapter } from '#sys/process';
		export { depotEngine } from './src/modules/software-depot/depot-engine.svelte.ts';
	`);
	const { depotEngine, setProcessAdapter, resetProcessAdapter } = bundle;

	globalThis.__SAUCE_TEST_BINARIES__ = {
		dnf: true,
		pkexec: true,
		flatpak: false,
		fwupdmgr: false
	};

	const execCalls = [];
	const spawnCalls = [];
	setProcessAdapter({
		async exec(argv, opts) {
			execCalls.push({ argv: [...argv], opts });
			if (argv[0] === 'dnf' && argv.includes('check-upgrade')) {
				return {
					ok: true,
					code: 100,
					stdout: 'glib2.x86_64   2.84.0-1.fc42   updates\n',
					stderr: ''
				};
			}
			return { ok: true, code: 0, stdout: '', stderr: '' };
		},
		spawn(argv, opts) {
			spawnCalls.push({ argv: [...argv], opts });
			return {
				pid: 1,
				stdoutLines: (async function* () {})(),
				stderrLines: (async function* () {})(),
				exited: Promise.resolve({ code: 0 }),
				async writeStdin() {},
				async closeStdin() {},
				kill() {}
			};
		},
		launchDetached() {},
		which: (bin) => `/usr/bin/${bin}`
	});

	try {
		const stop = depotEngine.start({
			config: {},
			register: () => () => ({ emit() {}, next() {}, dispose() {}, disposed: false }),
			useOptional: () => null
		});
		try {
			const count = await depotEngine.refresh();
			assert.equal(count, 1);
			assert.ok(execCalls.length >= 1);
			assert.equal(execCalls[0].argv[0], 'dnf');
			assert.equal(execCalls[0].opts?.isolate, 'background');

			const ok = await depotEngine.updateAll();
			assert.equal(ok, true);
			assert.ok(spawnCalls.length >= 1);
			assert.equal(spawnCalls[0].opts?.isolate, 'background');
		} finally {
			stop();
		}
	} finally {
		delete globalThis.__SAUCE_TEST_BINARIES__;
		resetProcessAdapter();
	}
});

test('SignalScope catches errors in timeout and idle callbacks and forwards to onError', async () => {
	const bundle = await loadBundle(`
		export { SignalScope } from './src/gtk/runtime/signal-scope.ts';
	`);
	const { SignalScope } = bundle;

	const errors = [];
	const scope = new SignalScope({
		onError: (err) => errors.push(err instanceof Error ? err.message : String(err))
	});

	scope.timeout(5, () => {
		throw new Error('timer fault');
	});
	scope.idle(() => {
		throw new Error('idle fault');
	});

	await new Promise((r) => setTimeout(r, 35));
	scope.dispose();

	assert.ok(errors.includes('timer fault'));
	assert.ok(errors.includes('idle fault'));
});

test('addGtkEventListener catches sync throws and async rejections and routes to global handler', async () => {
	const bundle = await loadBundle(`
		export { addGtkEventListener, setGtkEventErrorHandler } from './src/gtk/renderer/events.ts';
	`);
	const { addGtkEventListener, setGtkEventErrorHandler } = bundle;

	const reported = [];
	setGtkEventErrorHandler((err, info) => {
		reported.push({ msg: err instanceof Error ? err.message : String(err), info });
	});

	const handlers = {};
	const node = {
		tag: 'box',
		def: { isWindow: false },
		widget: {
			connect(sig, fn) {
				handlers[sig] = fn;
				return 1;
			},
			disconnect() {}
		},
		listeners: [],
		hasInteractiveClick: false,
		hasExplicitCursor: false
	};

	try {
		const offSync = addGtkEventListener(node, 'activate', () => {
			throw new Error('sync handler boom');
		});
		handlers.activate();
		offSync();

		const offAsync = addGtkEventListener(node, 'activate', async () => {
			throw new Error('async handler boom');
		});
		handlers.activate();
		await new Promise((r) => setTimeout(r, 10));
		offAsync();

		assert.deepEqual(reported, [
			{ msg: 'sync handler boom', info: { tag: 'box', type: 'activate' } },
			{ msg: 'async handler boom', info: { tag: 'box', type: 'activate' } }
		]);
	} finally {
		setGtkEventErrorHandler(null);
	}
});

test('audio pipewire-provider drives unified pw-privacy libpipewire daemon for snapshot, volume, mute, and default-sink', async () => {
	const sentLines = [];
	let daemonOnMessage = null;
	let daemonOnStart = null;
	const bundle = await loadBundle(
		`
			export { hasDbusBus, subscribeDbusSignal } from '#sys/dbus';
			export { pipewireModule } from './src/modules/audio/pipewire-provider.svelte.ts';
		`,
		{
			setupPlugin(build) {
				build.onResolve({ filter: /^#host\/native$/ }, () => ({
					path: '#host/native',
					namespace: 'stub-host-native-pw-unified'
				}));
				build.onLoad({ filter: /.*/, namespace: 'stub-host-native-pw-unified' }, () => ({
					contents: `
						export function findNativeBinary(name) {
							return name === 'pw-privacy' ? '/fake/pw-privacy' : null;
						}
						export function spawnNdjsonDaemon(opts) {
							globalThis.__pwTestHooks.onStart = opts.onStart ?? null;
							globalThis.__pwTestHooks.onMessage = opts.onMessage ?? null;
							opts.onStart?.();
							return {
								running: true,
								sendLine(line) { globalThis.__pwTestHooks.sent.push(line); },
								stop() { globalThis.__pwTestHooks.stopped = true; }
							};
						}
					`,
					loader: 'js'
				}));
			}
		}
	);
	globalThis.__pwTestHooks = { sent: sentLines, onStart: null, onMessage: null, stopped: false };
	const { pipewireModule, hasDbusBus, subscribeDbusSignal } = bundle;

	assert.equal(hasDbusBus('system'), false);
	assert.equal(typeof subscribeDbusSignal('system', { member: 'Test' }, () => {}), 'function');

	let providedAudio = null;
	try {
		const stop = await pipewireModule.start({
			config: {},
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'audio') providedAudio = impl;
			},
			register() {
				return () => {};
			},
			on() {
				return () => {};
			},
			useOptional() {
				return null;
			}
		});

		try {
			await Promise.resolve();
			daemonOnStart = globalThis.__pwTestHooks.onStart;
			daemonOnMessage = globalThis.__pwTestHooks.onMessage;
			assert.ok(providedAudio);
			assert.ok(daemonOnStart && daemonOnMessage);
			assert.ok(sentLines.includes('audio-subscribe'));

			daemonOnMessage({
				event: 'audio-snapshot',
				connected: true,
				defaultSink: 'alsa_output.test',
				defaultSource: 'alsa_input.test',
				sinks: [
					{
						id: 10,
						name: 'alsa_output.test',
						description: 'Test Speakers',
						volume: 45,
						muted: false,
						channels: 2,
						corked: false,
						cardIndex: 1
					},
					{
						id: 42,
						name: 'alsa_output.hdmi',
						description: 'HDMI Output',
						volume: 80,
						muted: false,
						channels: 2,
						corked: false,
						cardIndex: 2
					}
				],
				sources: [],
				streams: [],
				recorders: [],
				cards: []
			});

			assert.equal(providedAudio.volume, 45);
			await providedAudio.setVolume(72);
			await providedAudio.toggleMute();
			await providedAudio.setDefaultSink(42);

			assert.equal(providedAudio.volume, 72);
			assert.equal(providedAudio.muted, true);
			assert.ok(sentLines.includes('audio-set-volume @DEFAULT_SINK@ 72'));
			assert.ok(sentLines.includes('audio-set-mute @DEFAULT_SINK@ toggle'));
			assert.ok(
				sentLines.some(
					(line) =>
						line === 'audio-set-default-sink alsa_output.hdmi' ||
						line === 'audio-set-default-sink 42'
				)
			);
		} finally {
			stop();
		}
	} finally {
		delete globalThis.__pwTestHooks;
	}
});

test('geoclue resolves manual config, opt-in Web fetch IP geolocation with 128 KiB cap, and killShare D-Bus + desktop settings', async () => {
	const bundle = await loadBundle(`
		export { setDbusAdapter, resetDbusAdapter } from '#sys/dbus';
		export { setDesktopAdapter, resetDesktopAdapter, paths, env, apps, clipboard, monitors } from '#sys/desktop';
		export { geoclueModule } from './src/modules/geoclue/index.svelte.ts';
	`);
	const {
		geoclueModule,
		setDbusAdapter,
		resetDbusAdapter,
		setDesktopAdapter,
		resetDesktopAdapter,
		paths,
		env,
		apps,
		clipboard,
		monitors
	} = bundle;

	const dbusCalls = [];
	const gnomeSettingsWrites = [];
	const prevFetch = globalThis.fetch;

	setDbusAdapter({
		createClient: () => ({
			async call() {
				return null;
			},
			async getProp() {
				return null;
			},
			async setProp() {},
			async getAllProps() {
				return {};
			},
			watchProps: () => () => {},
			watchSignal: () => () => {},
			dispose() {}
		}),
		async call(target, method, args) {
			dbusCalls.push({ name: target.name, iface: target.iface, method, args });
			return null;
		},
		async getProp() {
			return false;
		},
		async setProp() {},
		async getAllProps() {
			return {};
		},
		watchName: () => () => {},
		watchObjectManager: () => () => {},
		exportService: () => ({ emit() {}, propsChanged() {}, dispose() {} })
	});

	setDesktopAdapter({
		env,
		paths,
		apps,
		clipboard,
		monitors,
		settings: {
			get: () => undefined,
			set(schema, key, value) {
				gnomeSettingsWrites.push({ schema, key, value });
				return true;
			},
			watch: () => () => {}
		},
		a11y: { announce() {}, reducedMotion: false, highContrast: false },
		icons: { exists: () => true },
		udev: { watch: () => () => {} },
		inhibit: () => () => {},
		scheduleIdle: () => () => {}
	});

	let providedLoc = null;
	const emitted = [];
	try {
		// 1. Manual config takes immediate priority over network/D-Bus
		const stopManual = await geoclueModule.start({
			id: 'geoclue',
			config: { lat: 21.4225, lon: 39.8262, city: 'Makkah' },
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'location') providedLoc = impl;
			},
			on() {
				return () => {};
			},
			emit(topic, data) {
				emitted.push({ topic, data });
			}
		});
		await providedLoc.refresh();
		assert.equal(providedLoc.source, 'manual');
		assert.equal(providedLoc.lat, 21.4225);
		assert.equal(providedLoc.city, 'Makkah');
		stopManual();

		// 2. Opt-in Web fetch IP geolocation + oversized (>128 KiB) rejection + killShare
		let nextPayload = JSON.stringify({
			success: true,
			latitude: 35.6762,
			longitude: 139.6503,
			city: 'Tokyo',
			country_code: 'JP'
		});
		globalThis.fetch = async (url) => {
			assert.equal(String(url), 'https://ipwho.is/');
			const buf = new TextEncoder().encode(nextPayload).buffer;
			return {
				ok: true,
				async arrayBuffer() {
					return buf;
				}
			};
		};

		providedLoc = null;
		const stopIp = await geoclueModule.start({
			id: 'geoclue',
			config: { allowIpLocation: true },
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'location') providedLoc = impl;
			},
			on() {
				return () => {};
			},
			emit(topic, data) {
				emitted.push({ topic, data });
			}
		});
		try {
			await providedLoc.refresh();
			assert.equal(providedLoc.source, 'ip');
			assert.equal(providedLoc.lat, 35.6762);
			assert.equal(providedLoc.city, 'Tokyo, JP');

			// Verify 128 KiB byte cap rejects oversized body cleanly -> falls back to 'none'
			nextPayload = 'x'.repeat(130 * 1024);
			await providedLoc.refresh();
			assert.equal(providedLoc.source, 'none');
			assert.equal(providedLoc.lat, null);

			// Verify killShare invokes Portal Delete, Systemd StopUnit, and GNOME location setting
			await providedLoc.killShare();
			assert.equal(providedLoc.blocked, true);
			assert.ok(
				dbusCalls.some((c) => c.method === 'Delete' && c.args?.[0] === 'location')
			);
			assert.ok(dbusCalls.some((c) => c.method === 'StopUnit'));
			assert.deepEqual(gnomeSettingsWrites.at(-1), {
				schema: 'org.gnome.system.location',
				key: 'enabled',
				value: false
			});
		} finally {
			stopIp();
		}
	} finally {
		globalThis.fetch = prevFetch;
		resetDbusAdapter();
		resetDesktopAdapter();
	}
});

test('standard-linux and rog-z13 drive D-Bus profiles, udev keyboard backlight, and z13ctl via #sys adapters', async () => {
	const bundle = await loadBundle(`
		export { setDbusAdapter, resetDbusAdapter } from '#sys/dbus';
		export { setDesktopAdapter, resetDesktopAdapter, paths, env, apps, clipboard, monitors, settings } from '#sys/desktop';
		export { setProcessAdapter, resetProcessAdapter } from '#sys/process';
		export { standardLinuxModule } from './src/modules/standard-linux/index.svelte.ts';
		export { rogZ13Module } from './src/modules/rog-z13/index.svelte.ts';
	`);
	const {
		standardLinuxModule,
		rogZ13Module,
		setDbusAdapter,
		resetDbusAdapter,
		setDesktopAdapter,
		resetDesktopAdapter,
		setProcessAdapter,
		resetProcessAdapter,
		paths,
		env,
		apps,
		clipboard,
		monitors,
		settings
	} = bundle;

	const dbusSetCalls = [];
	let udevHandler = null;

	setDbusAdapter({
		createClient(target) {
			return {
				async call() {
					return null;
				},
				async getProp() {
					return null;
				},
				async setProp(prop, val) {
					dbusSetCalls.push({ name: target.name, prop, val });
				},
				async getAllProps() {
					if (target.iface === 'org.freedesktop.UPower.PowerProfiles') {
						return {
							ActiveProfile: 'balanced',
							Profiles: [{ Profile: 'power-saver' }, { Profile: 'balanced' }, { Profile: 'performance' }]
						};
					}
					return {};
				},
				watchProps: () => () => {},
				watchSignal: () => () => {},
				dispose() {}
			};
		},
		async call(target, method) {
			if (target.iface === 'org.freedesktop.UPower.KbdBacklight') {
				if (method === 'GetMaxBrightness') return 3;
				if (method === 'GetBrightness') return 1;
			}
			return null;
		},
		async getProp() {
			return null;
		},
		async setProp() {},
		async getAllProps() {
			return {};
		},
		watchName: () => () => {},
		watchObjectManager: () => () => {},
		exportService: () => ({ emit() {}, propsChanged() {}, dispose() {} })
	});

	setDesktopAdapter({
		env: { ...env, host: 'test-linux-box' },
		paths,
		apps,
		clipboard,
		monitors,
		settings,
		a11y: { announce() {}, reducedMotion: false, highContrast: false },
		icons: { exists: () => true },
		udev: {
			watch(subsystems, cb) {
				if (subsystems.includes('leds')) {
					udevHandler = cb;
				}
				return () => {
					udevHandler = null;
				};
			}
		},
		inhibit: () => () => {},
		scheduleIdle: () => () => {}
	});

	const z13Calls = [];
	setProcessAdapter({
		async exec(argv) {
			z13Calls.push([...argv]);
			if (argv[0] === 'z13ctl' && argv[1] === 'status') {
				return {
					ok: true,
					code: 0,
					stdout: 'Thermal profile: balanced\nAPU Temp: 55 C\nBattery charge limit: 80%\n',
					stderr: ''
				};
			}
			return { ok: true, code: 0, stdout: '0\n', stderr: '' };
		},
		spawn() {
			throw new Error('Unexpected spawn');
		},
		launchDetached() {},
		which: () => null
	});

	try {
		// 1. standard-linux: D-Bus profile + udev backlight event
		let stdHw = null;
		const stopStd = await standardLinuxModule.start({
			id: 'standard-linux',
			config: {},
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'hardware') stdHw = impl;
			},
			register() {
				return () => ({ emit() {}, dispose() {} });
			},
			on() {
				return () => {};
			}
		});
		try {
			assert.ok(stdHw?.powerProfiles);
			assert.equal(stdHw.powerProfiles.active, 'balanced');
			await stdHw.powerProfiles.set('performance');
			assert.equal(stdHw.powerProfiles.active, 'performance');
			assert.deepEqual(dbusSetCalls.at(-1), {
				name: 'org.freedesktop.UPower.PowerProfiles',
				prop: 'ActiveProfile',
				val: 'performance'
			});

			assert.ok(stdHw.keyboardBacklight?.supported);
			assert.equal(stdHw.keyboardBacklight.level, 1);
			assert.ok(typeof udevHandler === 'function');
			udevHandler({
				action: 'change',
				subsystem: 'leds',
				name: 'asus::kbd_backlight',
				syspath: '/sys/class/leds/asus::kbd_backlight',
				getSysfsAttr: (attr) => (attr === 'brightness' ? '3' : null)
			});
			assert.equal(stdHw.keyboardBacklight.level, 3);
		} finally {
			stopStd();
		}

		// 2. rog-z13: composes base provider + dispatches z13ctl commands
		let z13Hw = null;
		const stopZ13 = await rogZ13Module.start({
			id: 'rog-z13',
			config: {},
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'hardware') z13Hw = impl;
			},
			register() {
				return () => ({ emit() {}, dispose() {} });
			},
			on() {
				return () => {};
			},
			useOptional() {
				return null;
			}
		});
		try {
			assert.ok(z13Hw);
			await z13Hw.powerProfiles.set('performance');
			await z13Hw.chargeLimit.set(true, 80);
			assert.ok(
				z13Calls.some((argv) => argv.join(' ') === 'z13ctl profile --set performance')
			);
			assert.ok(
				z13Calls.some((argv) => argv.join(' ') === 'z13ctl batterylimit --set 80')
			);
		} finally {
			stopZ13();
		}
	} finally {
		resetProcessAdapter();
		resetDbusAdapter();
		resetDesktopAdapter();
	}
});

test('hyprland streams socket2 events over #sys/socket and dispatches hyprctl via #sys/process', async () => {
	const bundle = await loadBundle(`
		export { setProcessAdapter, resetProcessAdapter } from '#sys/process';
		export { listenUnix } from '#sys/socket';
		export { hyprlandModule } from './src/modules/hyprland/index.svelte.ts';
	`);
	const { hyprlandModule, setProcessAdapter, resetProcessAdapter, listenUnix } = bundle;

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-hypr-test-'));
	const sig = 'test-sig-4c';
	const sockDir = path.join(tmpDir, 'hypr', sig);
	fs.mkdirSync(sockDir, { recursive: true });
	const sockPath = path.join(sockDir, '.socket2.sock');

	const prevSig = process.env.HYPRLAND_INSTANCE_SIGNATURE;
	const prevRuntime = process.env.XDG_RUNTIME_DIR;
	process.env.HYPRLAND_INSTANCE_SIGNATURE = sig;
	process.env.XDG_RUNTIME_DIR = tmpDir;

	let serverSock = null;
	const server = listenUnix(sockPath, (conn) => {
		serverSock = conn;
	});

	const hyprCalls = [];
	setProcessAdapter({
		async exec(argv) {
			hyprCalls.push([...argv]);
			if (argv[0] === 'hyprctl') {
				const sub = argv[1];
				if (sub === 'monitors') {
					return {
						ok: true,
						code: 0,
						stdout: JSON.stringify([
							{
								name: 'DP-1',
								make: 'Dell',
								model: 'U2723QE',
								serial: '123',
								width: 3840,
								height: 2160,
								refreshRate: 60,
								scale: 1.5,
								x: 0,
								y: 0,
								focused: true,
								activeWorkspace: { id: 1, name: '1' },
								availableModes: ['3840x2160@60.00Hz']
							}
						]),
						stderr: ''
					};
				}
				if (sub === 'workspaces') {
					return {
						ok: true,
						code: 0,
						stdout: JSON.stringify([{ id: 1, name: '1', monitor: 'DP-1', windows: 1 }]),
						stderr: ''
					};
				}
				if (sub === 'clients') {
					return { ok: true, code: 0, stdout: '[]', stderr: '' };
				}
				if (sub === 'activewindow') {
					return { ok: true, code: 0, stdout: '{}', stderr: '' };
				}
				if (sub === 'devices') {
					return {
						ok: true,
						code: 0,
						stdout: JSON.stringify({
							keyboards: [{ name: 'at-translated-set-2-keyboard', main: true, active_keymap: 'English (US)' }],
							mice: []
						}),
						stderr: ''
					};
				}
			}
			return { ok: true, code: 0, stdout: 'ok', stderr: '' };
		},
		spawn() {
			throw new Error('Unexpected spawn');
		},
		launchDetached() {},
		which: () => null
	});

	let providedComp = null;
	const events = [];
	try {
		const stop = await hyprlandModule.start({
			id: 'hyprland',
			config: {},
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'compositor') providedComp = impl;
			},
			register() {
				return () => ({ emit() {}, dispose() {} });
			},
			on() {
				return () => {};
			},
			emit(topic, data) {
				events.push({ topic, data });
			}
		});
		try {
			assert.ok(providedComp);
			assert.equal(providedComp.outputs[0]?.name, 'DP-1');

			// Wait briefly for connectUnix handshake
			for (let i = 0; i < 20 && !serverSock; i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok(serverSock, 'hyprland connected to socket2 Unix socket');

			await serverSock.writeLine('activelayout>>at-translated-set-2-keyboard,French');
			for (let i = 0; i < 20 && !events.some((e) => e.topic === 'compositor:keyboard-layout-switched'); i++) {
				await new Promise((r) => setTimeout(r, 15));
			}
			const layoutEv = events.find((e) => e.topic === 'compositor:keyboard-layout-switched');
			assert.deepEqual(layoutEv?.data, { idx: 0, name: 'French' });

			await providedComp.focusWorkspace(2);
			assert.ok(
				hyprCalls.some((argv) => argv.join(' ') === 'hyprctl dispatch workspace 2')
			);
		} finally {
			stop();
		}
	} finally {
		serverSock?.close();
		server.close();
		resetProcessAdapter();
		if (prevSig === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
		else process.env.HYPRLAND_INSTANCE_SIGNATURE = prevSig;
		if (prevRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = prevRuntime;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('sauce-compositor: probe dormancy, JSON-RPC state patch/revert/save, NDJSON event routing & full compositor conformance', async () => {
	const {
		sauceCompositorModule,
		setSocketAdapter,
		resetSocketAdapter
	} = await loadBundle(`
		export { sauceCompositorModule } from './src/modules/sauce-compositor/index.svelte.ts';
		export { setSocketAdapter, resetSocketAdapter } from '#sys/socket';
	`);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-comp-test-'));
	const fakeSockPath = path.join(tmpDir, 'sauce-compositor.sock');

	const prevSauceSock = process.env.SAUCE_COMPOSITOR_SOCKET;
	delete process.env.SAUCE_COMPOSITOR_SOCKET;

	// 1. Clean dormancy when SAUCE_COMPOSITOR_SOCKET is absent
	assert.equal(sauceCompositorModule.probe(), false);

	// Create placeholder file so existsSync(SAUCE_COMPOSITOR_SOCKET) returns true
	fs.writeFileSync(fakeSockPath, '');
	process.env.SAUCE_COMPOSITOR_SOCKET = fakeSockPath;
	assert.equal(sauceCompositorModule.probe(), true);

	// Mock #sys/socket adapter
	let committedState = {
		layout: {
			gaps: 16,
			center_focused_column: 'never',
			always_center_single_column: false,
			prefer_no_csd: true,
			default_column_width: null,
			preset_column_widths: [0.33, 0.5, 0.67],
			focus_ring_enabled: true,
			focus_ring_width: 4,
			focus_ring_active_color: '#7fc8ff',
			focus_ring_inactive_color: '#505050',
			border_enabled: false,
			border_width: 4,
			border_active_color: '#ffc87f',
			border_inactive_color: '#505050',
			shadow_enabled: false,
			shadow_softness: 30,
			shadow_spread: 5,
			shadow_offset_x: 0,
			shadow_offset_y: 5,
			shadow_color: '#00000070',
			background_color: '#1a1b26',
			struts: { left: 0, right: 0, top: 0, bottom: 0 },
			tab_indicator_enabled: true
		},
		input: {
			mod_key: null,
			xkb_layout: 'us',
			xkb_variant: '',
			xkb_options: null,
			repeat_delay: 600,
			repeat_rate: 25,
			focus_follows_mouse: false,
			warp_mouse_to_focus: false,
			touchpad_tap: true,
			touchpad_natural_scroll: true,
			touchpad_dwt: false,
			mouse_accel_speed: 0,
			mouse_natural_scroll: false
		},
		outputs: [],
		window_rules: [],
		layer_rules: [],
		keybinds: [
			{ key: 'Super+Return', action: { SpawnSh: 'foot' }, repeat: true, allow_when_locked: false, cooldown_ms: null },
			{ key: 'Super+Space', action: { Emit: 'launcher:toggle' }, repeat: false, allow_when_locked: false, cooldown_ms: null }
		],
		shaders: { window_open: null, window_close: null, window_resize: null, backdrop: null, surface: null },
		animations: { off: false, slowdown: 1.0 },
		environment: {}
	};
	let livePreviewState = structuredClone(committedState);

	const sentRequests = [];
	let pushStreamLine = null;
	let closeStream = null;

	setSocketAdapter({
		async connectUnix(sockPath) {
			assert.equal(sockPath, fakeSockPath);
			const queued = [];
			const waiters = [];
			let closed = false;

			const pushLine = (line) => {
				if (closed) return;
				const w = waiters.shift();
				if (w) w.resolve({ value: line, done: false });
				else queued.push(line);
			};
			const finish = () => {
				if (closed) return;
				closed = true;
				while (waiters.length > 0) {
					waiters.shift().resolve({ value: undefined, done: true });
				}
			};

			return {
				peerPid: null,
				peerUid: null,
				async write(data) {
					return this.writeLine(typeof data === 'string' ? data.trim() : '');
				},
				async writeLine(line) {
					const req = JSON.parse(line);
					sentRequests.push(req);

					if (req === 'EventStream') {
						pushStreamLine = pushLine;
						closeStream = finish;
						pushLine(JSON.stringify({ Ok: 'Handled' }));
						return;
					}
					if (req === 'GetState') {
						pushLine(JSON.stringify({ Ok: { State: livePreviewState } }));
						return;
					}
					if (req === 'Outputs') {
						pushLine(
							JSON.stringify({
								Ok: {
									Outputs: {
										'DP-1': {
											name: 'DP-1',
											make: 'Dell',
											model: 'U2723QE',
											serial: 'S123',
											modes: [{ width: 3840, height: 2160, refresh_rate: 60000, is_preferred: true }],
											current_mode: 0,
											vrr_supported: true,
											vrr_enabled: false,
											logical: { x: 0, y: 0, width: 2560, height: 1440, scale: 1.5, transform: 'Normal' }
										}
									}
								}
							})
						);
						return;
					}
					if (req && typeof req === 'object' && req.PatchState) {
						const p = req.PatchState.patch;
						const next = structuredClone(livePreviewState);
						if (p.layout) Object.assign(next.layout, p.layout);
						if (p.animations) Object.assign(next.animations, p.animations);
						if (p.input) Object.assign(next.input, p.input);
						livePreviewState = next;
						if (!p.ephemeral) {
							committedState = structuredClone(next);
						}
						pushLine(JSON.stringify({ Ok: 'Handled' }));
						return;
					}
					if (req === 'RevertState') {
						livePreviewState = structuredClone(committedState);
						pushLine(JSON.stringify({ Ok: 'Handled' }));
						return;
					}
					if (req === 'SaveState') {
						pushLine(JSON.stringify({ Ok: { StateSaved: { path: '/tmp/state.json' } } }));
						return;
					}
					if (req && typeof req === 'object' && req.AddBind) {
						committedState.keybinds.push(req.AddBind);
						livePreviewState = structuredClone(committedState);
						pushLine(JSON.stringify({ Ok: 'Handled' }));
						return;
					}
					if (req && typeof req === 'object' && req.RemoveBind) {
						committedState.keybinds = committedState.keybinds.filter((b) => b.key !== req.RemoveBind.key);
						livePreviewState = structuredClone(committedState);
						pushLine(JSON.stringify({ Ok: 'Handled' }));
						return;
					}
					pushLine(JSON.stringify({ Ok: 'Handled' }));
				},
				lines(signal) {
					return {
						[Symbol.asyncIterator]() {
							const onAbort = () => finish();
							signal?.addEventListener('abort', onAbort, { once: true });
							return {
								next() {
									if (signal?.aborted) return Promise.resolve({ value: undefined, done: true });
									if (queued.length > 0) return Promise.resolve({ value: queued.shift(), done: false });
									if (closed) return Promise.resolve({ value: undefined, done: true });
									return new Promise((resolve) => waiters.push({ resolve }));
								},
								return() {
									signal?.removeEventListener('abort', onAbort);
									return Promise.resolve({ value: undefined, done: true });
								}
							};
						}
					};
				},
				bytes() {
					return {
						[Symbol.asyncIterator]() {
							return { next: () => Promise.resolve({ value: undefined, done: true }) };
						}
					};
				},
				close() {
					finish();
				}
			};
		},
		listenUnix() {
			throw new Error('Unexpected listenUnix');
		}
	});

	let providedComp = null;
	const emittedEvents = [];
	const busListeners = new Map();

	try {
		const stop = await sauceCompositorModule.start({
			id: 'sauce-compositor',
			config: {},
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'compositor') providedComp = impl;
			},
			register() {
				const fn = () => ({ emit() {}, dispose() {} });
				fn.dispose = () => {};
				return fn;
			},
			on(topic, handler) {
				busListeners.set(topic, handler);
				return () => busListeners.delete(topic);
			},
			emit(topic, data) {
				emittedEvents.push({ topic, data });
			}
		});

		try {
			assert.ok(providedComp, 'sauce-compositor provided compositor capability');
			assert.equal(providedComp.id, 'sauce-compositor');

			// Wait for EventStream handshake
			for (let i = 0; i < 20 && !pushStreamLine; i++) {
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.ok(pushStreamLine, 'EventStream connected');

			// 2. Test GetState, ephemeral PatchState, RevertState, committed PatchState, SaveState
			const st0 = await providedComp.getState();
			assert.equal(st0.layout.gaps, 16);

			await providedComp.patchState({ layout: { gaps: 28 } }, { ephemeral: true });
			const stPreview = await providedComp.getState();
			assert.equal(stPreview.layout.gaps, 28);

			await providedComp.revertState();
			const stReverted = await providedComp.getState();
			assert.equal(stReverted.layout.gaps, 16);

			await providedComp.patchState({ layout: { gaps: 12 } }, { ephemeral: false });
			const savedPath = await providedComp.saveState();
			assert.equal(savedPath, '/tmp/state.json');

			// 3. Test keybinds facet (sourced directly from live JSON state, zero KDL!)
			const binds = await providedComp.keybinds.listKeybinds();
			assert.equal(binds.length, 2);
			assert.equal(binds[1].combo, 'Super+Space');
			assert.equal(binds[1].action, 'emit launcher:toggle');

			// 4. Test NDJSON EventStream reactive state & event-driven IPC hooks
			pushStreamLine(
				JSON.stringify({
					WorkspacesChanged: {
						workspaces: [
							{ id: 1, idx: 1, name: 'main', output: 'DP-1', is_urgent: false, is_active: true, is_focused: true, active_window_id: 42 }
						]
					}
				})
			);
			pushStreamLine(
				JSON.stringify({
					WindowsChanged: {
						windows: [
							{ id: 42, title: 'Terminal', app_id: 'foot', workspace_id: 1, is_focused: true, is_floating: false, is_urgent: false }
						]
					}
				})
			);
			pushStreamLine(JSON.stringify({ OverviewOpenedOrClosed: { is_open: true } }));
			pushStreamLine(JSON.stringify('HotkeyOverlayRequested'));
			pushStreamLine(JSON.stringify('ExitRequested'));
			pushStreamLine(JSON.stringify({ ScreenshotRequested: { show_pointer: true } }));
			pushStreamLine(JSON.stringify({ CustomBindTriggered: { topic: 'launcher:toggle' } }));
			pushStreamLine(JSON.stringify({ GamingModeChanged: { active: true } }));

			// Allow 16ms frame coalescing flush to complete
			await new Promise((r) => setTimeout(r, 40));

			assert.equal(providedComp.outputs[0]?.name, 'DP-1');
			assert.equal(providedComp.workspaces.length, 1);
			assert.equal(providedComp.windows.length, 1);
			assert.equal(providedComp.focusedWindow?.appId, 'foot');
			assert.equal(providedComp.overview.isOpen, true);
			assert.equal(providedComp.gamingMode, true);
			assert.equal(providedComp.hasMaximizedOrTiledOn('DP-1'), true);

			// Verify event-driven IPC hook routing
			assert.ok(emittedEvents.some((e) => e.topic === 'keybinds-hud:open'));
			assert.ok(emittedEvents.some((e) => e.topic === 'powermenu:open'));
			assert.ok(emittedEvents.some((e) => e.topic === 'capture:open' && e.data?.showPointer === true));
			assert.ok(emittedEvents.some((e) => e.topic === 'launcher:toggle'));
			assert.ok(emittedEvents.some((e) => e.topic === 'compositor:gaming-mode' && e.data?.active === true));

			// 5. Verify core compositor actions dispatch JSON-RPC Action payloads
			await providedComp.focusWorkspace(1);
			await providedComp.focusWindow(42);
			await providedComp.closeWindow(42);
			assert.ok(sentRequests.some((r) => r?.Action?.FocusWorkspace));
			assert.ok(sentRequests.some((r) => r?.Action?.FocusWindow?.id === 42));
			assert.ok(sentRequests.some((r) => r?.Action?.CloseWindow?.id === 42));
		} finally {
			closeStream?.();
			stop();
		}
	} finally {
		resetSocketAdapter();
		if (prevSauceSock === undefined) delete process.env.SAUCE_COMPOSITOR_SOCKET;
		else process.env.SAUCE_COMPOSITOR_SOCKET = prevSauceSock;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
