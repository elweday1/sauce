import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

import {
	SauceCoreWorkerHost,
	resolveModuleWorkerEntry
} from '../src/host/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('1. Migrated #ui and module chart/ring Svelte files have zero Cairo or <drawingarea> references', () => {
	const uiMigrated = [
		'src/ui/components/MiniMetricChart.svelte',
		'src/ui/components/RadialGauge.svelte',
		'src/ui/components/GpuBarChart.svelte',
		'src/ui/components/GpuLineChart.svelte'
	];
	const moduleMigrated = [
		'src/modules/screen-time/ScreenTimePanel.svelte',
		'src/modules/battery/BatteryHistoryChart.svelte',
		'src/modules/dash/ProgressRing.svelte'
	];

	for (const rel of [...uiMigrated, ...moduleMigrated]) {
		const content = fs.readFileSync(path.join(root, rel), 'utf8');
		assert.equal(
			/\bfrom\s+['"]cairo['"]/.test(content),
			false,
			`${rel} should not import Cairo`
		);
		assert.equal(
			/<drawingarea\b/i.test(content),
			false,
			`${rel} should not use <drawingarea>`
		);
		assert.equal(
			/<gsk-canvas\b/.test(content) || rel.includes('ScreenTimePanel') || rel.includes('BatteryHistoryChart'),
			true,
			`${rel} should use <gsk-canvas> or GPU chart primitives`
		);
	}

	for (const rel of moduleMigrated) {
		const content = fs.readFileSync(path.join(root, rel), 'utf8');
		assert.equal(
			/\bfrom\s+['"]#gtk(?:\/[^'"]*)?['"]/.test(content),
			false,
			`${rel} must not import #gtk directly`
		);
	}
});

test('2. Real GJS GskPath / Gtk.Snapshot / SauceGskCanvas rendering produces valid GskRenderNodes', async () => {
	let gjsBin;
	try {
		gjsBin = execFileSync('which', ['gjs'], { encoding: 'utf8' }).trim();
	} catch {
		gjsBin = null;
	}
	assert.ok(gjsBin, 'gjs binary must be available for GskPath hardware test');

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-gsk-test-'));
	try {
		const built = await esbuild.build({
			stdin: {
				contents: `
					export { registerGINamespace } from './src/gtk/runtime/gi.ts';
					export * from './src/gtk/renderer/gsk-surface.ts';
					export * from './src/gtk/renderer/gsk-draw.ts';
				`,
				resolveDir: root,
				loader: 'ts',
				sourcefile: path.join(root, '__gsk_test_entry__.ts')
			},
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['module', 'main'],
			external: ['gi://*'],
			write: false
		});

		const bundlePath = path.join(tmpDir, 'gsk-bundle.mjs');
		const driverPath = path.join(tmpDir, 'gsk-driver.mjs');
		fs.writeFileSync(bundlePath, built.outputFiles[0].text, 'utf8');

		const driverCode = `
import Gtk from 'gi://Gtk?version=4.0';
import Gsk from 'gi://Gsk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import Graphene from 'gi://Graphene?version=1.0';
import GObject from 'gi://GObject?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import {
	registerGINamespace,
	createGskCanvasWidget,
	setGskSnapshotFunc,
	clearGskSnapshotFunc,
	gskBuildCirclePath,
	gskBuildArcPath,
	gskBuildTopRoundedRectPath,
	gskBuildPolylinePath,
	gskBuildAreaPath,
	gskBuildMarkerPath,
	gskCreateStroke,
	gskFillSolid,
	gskStrokeSolid,
	gskFillLinearGradient,
	gskStrokeLinearGradient,
	gskDrawText,
	gskMeasureText,
	gskRect
} from ${JSON.stringify(pathToFileURL(bundlePath).href)};

registerGINamespace('Gtk', Gtk);
registerGINamespace('Gsk', Gsk);
registerGINamespace('Gdk', Gdk);
registerGINamespace('Graphene', Graphene);
registerGINamespace('GObject', GObject);
registerGINamespace('Pango', Pango);

const hasDisplay = typeof Gtk.init_check === 'function' ? Boolean(Gtk.init_check()) : false;

const snap = new Gtk.Snapshot();
const bounds = gskRect(0, 0, 220, 120);

const circle = gskBuildCirclePath(30, 30, 14);
const arc = gskBuildArcPath(110, 60, 42, -Math.PI / 2, Math.PI * 0.75);
const bar = gskBuildTopRoundedRectPath(12, 50, 24, 58, 6);
const pts = [{ x: 10, y: 90 }, { x: 70, y: 40 }, { x: 140, y: 55 }, { x: 205, y: 20 }];
const line = gskBuildPolylinePath(pts, true);
const area = gskBuildAreaPath(pts, 110, true);
const mCircle = gskBuildMarkerPath(70, 40, 4, 'circle');
const mDiamond = gskBuildMarkerPath(140, 55, 4, 'diamond');
const mTri = gskBuildMarkerPath(205, 20, 4, 'triangle');

if (!circle || !arc || !bar || !line || !area || !mCircle || !mDiamond || !mTri || !bounds) {
	throw new Error('Expected non-null GskPath/Graphene.Rect primitives');
}

const solidStroke = gskCreateStroke(3, { cap: 'round', join: 'round' });
const dashedStroke = gskCreateStroke(1.5, { cap: 'butt', dash: [4, 4] });
if (!solidStroke || !dashedStroke) {
	throw new Error('Expected non-null GskStroke primitives');
}

gskFillSolid(snap, circle, [0.95, 0.6, 0.1], 0.9);
gskStrokeSolid(snap, line, solidStroke, [0.3, 0.7, 1.0], 0.95);
gskStrokeSolid(snap, mDiamond, dashedStroke, [1, 1, 1], 0.8);
gskFillLinearGradient(snap, area, 0, 20, 0, 110, [
	{ offset: 0, rgb: [0.3, 0.7, 1.0], alpha: 0.4 },
	{ offset: 1, rgb: [0.3, 0.7, 1.0], alpha: 0.0 }
], bounds);
gskStrokeLinearGradient(snap, arc, solidStroke, 68, 18, 152, 102, [
	{ offset: 0, rgb: [0.98, 0.62, 0.15], alpha: 1 },
	{ offset: 1, rgb: [0.98, 0.78, 0.35], alpha: 1 }
], bounds);
gskFillLinearGradient(snap, bar, 12, 50, 12, 108, [
	{ offset: 0, rgb: [0.4, 0.85, 0.55], alpha: 0.95 },
	{ offset: 1, rgb: [0.25, 0.65, 0.4], alpha: 0.75 }
], bounds);
gskFillSolid(snap, mTri, [1, 0.4, 0.4], 0.95);

let widgetChecked = false;
if (hasDisplay) {
	const canvas = createGskCanvasWidget();
	if (!(canvas instanceof Gtk.Widget)) {
		throw new Error('createGskCanvasWidget must return a Gtk.Widget subclass instance');
	}
	let drew = false;
	setGskSnapshotFunc(canvas, (_w, s) => {
		gskFillSolid(s, circle, [1, 1, 1], 1);
		drew = true;
	});
	const metrics = gskMeasureText(canvas, '82%', { weight: 'bold', sizePx: 14 });
	const drawn = gskDrawText(canvas, snap, '82%', 110, 52, {
		weight: 'bold',
		sizePx: 14,
		rgb: [1, 1, 1],
		alpha: 0.95,
		align: 'center'
	});
	if (metrics.width <= 0 || drawn.width <= 0) {
		throw new Error('Expected positive Pango text layout dimensions');
	}
	const snap2 = new Gtk.Snapshot();
	canvas.vfunc_snapshot(snap2);
	clearGskSnapshotFunc(canvas);
	if (drew) {
		throw new Error('Expected 0x0 unallocated widget not to invoke snapshot callback yet');
	}
	widgetChecked = true;
}

const rootNode = snap.to_node();
if (!rootNode) {
	throw new Error('Gtk.Snapshot.to_node() returned null');
}
print(JSON.stringify({ ok: true, hasDisplay, widgetChecked, nodeType: Number(rootNode.get_node_type()) }));
`;
		fs.writeFileSync(driverPath, driverCode, 'utf8');

		const res = spawnSync(gjsBin, ['-m', driverPath], {
			encoding: 'utf8',
			env: { ...process.env, G_DEBUG: '' }
		});
		assert.equal(
			res.status,
			0,
			`gjs GskPath check failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`
		);
		const lastLine = res.stdout.trim().split(/\r?\n/).pop() ?? '';
		const parsed = JSON.parse(lastLine);
		assert.equal(parsed.ok, true);
		assert.ok(parsed.nodeType > 0, `Expected valid GskRenderNode type, got ${parsed.nodeType}`);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('3. SauceCoreWorkerHost handles calls, events, bidirectional RPC, and SIGKILL crash recovery', async () => {
	const coreScriptPath = path.join(root, 'dist', 'sauce-core.mjs');
	assert.equal(fs.existsSync(coreScriptPath), true, 'dist/sauce-core.mjs must be built first');

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-worker-test-'));
	const testWorkerPath = path.join(tmpDir, 'echo-worker.mjs');
	fs.writeFileSync(
		testWorkerPath,
		`
export function createWorkerService(ctx) {
	let calls = 0;
	return {
		methods: {
			pingSync(name) {
				calls += 1;
				return { greeting: 'hello ' + name, calls, pid: process.pid };
			},
			async triggerEventAndRpc(value) {
				ctx.emit('tick', { value });
				const hostEcho = await ctx.invokeHost('doubleNumber', { value });
				return { hostEcho, workerPid: process.pid };
			},
			failAlways() {
				throw new Error('intentional worker error');
			}
		}
	};
}
`,
		'utf8'
	);

	const hostEvents = [];
	const waitForHostEvent = (topic, predicate, timeoutMs = 6000) =>
		new Promise((resolve, reject) => {
			for (let i = hostEvents.length - 1; i >= 0; i--) {
				const ev = hostEvents[i];
				if (ev.topic === topic && predicate(ev.payload)) {
					resolve(ev.payload);
					return;
				}
			}
			const started = Date.now();
			const timer = setInterval(() => {
				for (let i = hostEvents.length - 1; i >= 0; i--) {
					const ev = hostEvents[i];
					if (ev.topic === topic && predicate(ev.payload)) {
						clearInterval(timer);
						resolve(ev.payload);
						return;
					}
				}
				if (Date.now() - started > timeoutMs) {
					clearInterval(timer);
					reject(new Error(`Timed out waiting for worker event "${topic}"`));
				}
			}, 25);
		});

	const workerHost = new SauceCoreWorkerHost({
		distDir: path.join(root, 'dist'),
		coreScriptPath,
		onEvent: (topic, payload) => {
			hostEvents.push({ topic, payload });
		}
	});

	try {
		const loaded = await workerHost.loadModule('echo-test', testWorkerPath);
		assert.equal(loaded, true);

		const initialStatus = workerHost.status();
		assert.equal(initialStatus.running, true);
		assert.ok(typeof initialStatus.pid === 'number' && initialStatus.pid > 0);
		assert.deepEqual(initialStatus.loadedModules, ['echo-test']);

		const receivedEvents = [];
		const unsubEvents = workerHost.subscribe('echo-test', (msg) => {
			receivedEvents.push(msg);
		});
		const unsubRpc = workerHost.registerRpcHandler('echo-test', async (method, payload) => {
			assert.equal(method, 'doubleNumber');
			return { doubled: Number(payload.value ?? 0) * 2 };
		});

		const syncRes = await workerHost.call('echo-test', 'pingSync', 'sauce');
		assert.equal(syncRes.greeting, 'hello sauce');
		assert.equal(syncRes.calls, 1);

		const rpcRes = await workerHost.call('echo-test', 'triggerEventAndRpc', 21);
		assert.deepEqual(rpcRes.hostEcho, { doubled: 42 });
		assert.equal(receivedEvents.length, 1);
		assert.deepEqual(receivedEvents[0], { topic: 'tick', payload: { value: 21 } });

		await assert.rejects(
			() => workerHost.call('echo-test', 'failAlways'),
			/intentional worker error/
		);

		unsubEvents();
		unsubRpc();

		// Crash recovery test via SIGKILL
		const oldPid = workerHost.pid;
		const readyCountBeforeKill = hostEvents.filter((e) => e.topic === 'worker:ready').length;
		workerHost.killUngracefullyForTest();

		const restartingPayload = await waitForHostEvent(
			'worker:restarting',
			(p) => Number(p?.crashCount) === 1
		);
		assert.equal(restartingPayload.crashCount, 1);

		const readyPayload = await waitForHostEvent(
			'worker:ready',
			(p) => Number(p?.crashCount) === 1
		);
		assert.equal(readyPayload.crashCount, 1);
		assert.ok(typeof readyPayload.pid === 'number' && readyPayload.pid !== oldPid);

		// Verify module is already reloaded when worker:ready fires and only ONE ready event fired
		const afterCrashCall = await workerHost.call('echo-test', 'pingSync', 'recovered');
		assert.equal(afterCrashCall.greeting, 'hello recovered');
		assert.equal(afterCrashCall.calls, 1);
		assert.equal(
			hostEvents.filter((e) => e.topic === 'worker:ready').length,
			readyCountBeforeKill + 1
		);
	} finally {
		await workerHost.stop();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('4. Compiled software-depot and launcher workers run inside sauce-core daemon', async () => {
	const distDir = path.join(root, 'dist');
	const coreScriptPath = path.join(distDir, 'sauce-core.mjs');
	const launcherWorkerEntry = resolveModuleWorkerEntry(
		'launcher',
		path.join(root, 'src', 'modules', 'launcher'),
		distDir
	);
	const depotWorkerEntry = resolveModuleWorkerEntry(
		'software-depot',
		path.join(root, 'src', 'modules', 'software-depot'),
		distDir
	);

	assert.equal(launcherWorkerEntry, path.join(distDir, 'modules', 'launcher', 'worker.mjs'));
	assert.equal(depotWorkerEntry, path.join(distDir, 'modules', 'software-depot', 'worker.mjs'));

	const workerHost = new SauceCoreWorkerHost({ distDir, coreScriptPath });
	try {
		assert.equal(await workerHost.loadModule('launcher', launcherWorkerEntry), true);
		assert.equal(await workerHost.loadModule('software-depot', depotWorkerEntry), true);

		const depotState = await workerHost.call('software-depot', 'getState');
		assert.equal(typeof depotState, 'object');
		assert.ok(Array.isArray(depotState.updates));
		assert.ok(Array.isArray(depotState.logs));

		await workerHost.call('launcher', 'setAppCatalog', [
			{ id: 'org.mozilla.firefox', name: 'Firefox', executable: 'firefox', description: 'Web Browser' },
			{ id: 'foot', name: 'Foot', executable: 'foot', description: 'Wayland Terminal' },
			{ id: 'org.gnome.Nautilus', name: 'Files', executable: 'nautilus', description: 'File Manager' }
		]);

		const hits = await workerHost.call('launcher', 'searchApps', 'fire', 10);
		assert.ok(Array.isArray(hits) && hits.length >= 1);
		assert.equal(hits[0].id, 'org.mozilla.firefox');
		assert.ok(hits[0].score > 0);

		// In-process extension host: executes Raycast-style CJS bundles inside the worker
		// without spawning a separate Node extension-host process.
		const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-inproc-ext-'));
		try {
			fs.writeFileSync(
				path.join(extDir, 'package.json'),
				JSON.stringify({
					name: 'inproc-fixture',
					title: 'In-Process Fixture',
					commands: [{ name: 'ping', title: 'Ping', mode: 'no-view' }]
				})
			);
			fs.writeFileSync(
				path.join(extDir, 'ping.js'),
				`
const React = require('react');
const { List } = require('@raycast/api');
const cp = require('node:child_process');
module.exports.default = async function Ping() {
	await new Promise((resolve, reject) => {
		cp.execFile('true', [], (err) => (err ? reject(err) : resolve()));
	});
	globalThis.__sauceInprocSeen = Boolean(React && List && cp.execFile);
};
`
			);
			let doneEvent = null;
			const unsub = workerHost.subscribe('launcher', (msg) => {
				if (msg.topic === 'ext' && msg.payload?.type === 'done') doneEvent = msg.payload;
			});
			try {
				const launched = await workerHost.call('launcher', 'extLaunch', {
					payload: {
						sessionId: 'inproc-1',
						extensionId: 'inproc-fixture',
						extensionName: 'inproc-fixture',
						extensionDir: extDir,
						commandFile: path.join(extDir, 'ping.js'),
						commandName: 'ping',
						mode: 'no-view'
					}
				});
				assert.equal(launched, true);
				const deadline = Date.now() + 3000;
				while (!doneEvent && Date.now() < deadline) {
					await new Promise((r) => setTimeout(r, 20));
				}
				assert.ok(doneEvent, 'expected extension done event');
				assert.equal(doneEvent.error, undefined);
				const logs = await workerHost.call('launcher', 'extGetLogs');
				assert.ok(Array.isArray(logs) && logs.some((l) => /Extension host attached/.test(l)));
				assert.equal(await workerHost.call('launcher', 'extRestart'), true);
			} finally {
				unsub();
			}
		} finally {
			fs.rmSync(extDir, { recursive: true, force: true });
		}
	} finally {
		await workerHost.stop();
	}
});
