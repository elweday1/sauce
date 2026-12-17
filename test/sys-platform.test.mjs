import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
	const result = await esbuild.build({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		write: false,
		plugins: [
			{
				name: 'stub-gtk-and-sys',
				setup(build) {
					build.onResolve({ filter: /^#sys\/(fs|process|desktop|storage)$/ }, (args) => {
						const sub = args.path.slice('#sys/'.length);
						return { path: path.join(root, `src/sys/${sub}.ts`) };
					});
					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						contents: `
							export function getGI(ns) { return globalThis.__SAUCE_TEST_GI__?.[ns] ?? null; }
							export function registerWidgetDisposer() { return () => {}; }
							export function isGjsEnvironment() { return false; }
							export function announce() {}
							export function copyToClipboard() {}
							export async function readClipboardText() { return null; }
							export function watchClipboard() { return () => {}; }
							export function getApp() { return null; }
							export function getMonitors() { return []; }
							export function isReducedMotion() { return false; }
							export const desktopStyle = { highContrast: false };
							export class MonitorQuery {}
							export function bindProp() { return () => {}; }
							export function ref() { return () => {}; }
							export function setup(fn) { return fn; }
							export class SignalScope {
								#cleanups = [];
								connect(target, sig, cb) {
									const id = target?.connect?.(sig, cb) ?? 0;
									this.#cleanups.push(() => target?.disconnect?.(id));
								}
								add(fn) { this.#cleanups.push(fn); }
								dispose() {
									while (this.#cleanups.length > 0) {
										try { this.#cleanups.pop()(); } catch {}
									}
								}
							}
							export function connectManaged() { return () => {}; }
							export function safeRemoveController(widget, ctrl) {
								try { ctrl?.set_propagation_phase?.(0); } catch {}
								try { widget?.remove_controller?.(ctrl); } catch {}
							}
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
							export class JsonStore {}
							export class KeyringStore {
								#mem = new Map();
								async set(k, s) { this.#mem.set(k, s); }
								async get(k) { return this.#mem.get(k) ?? null; }
								async remove(k) { return this.#mem.delete(k); }
							}
							export function createSchemaStore() { return {}; }
							export function getConfigDir(s = 'sauce') { return '/tmp/config/' + s; }
							export function getDataDir(s = 'sauce') { return '/tmp/data/' + s; }
							export function getStateDir(s = 'sauce') { return '/tmp/state/' + s; }
							export function getCacheDir(s = 'sauce') { return '/tmp/cache/' + s; }
							export async function writeJsonAtomicAsync() { return true; }
							export async function openFile() { return null; }
							export async function saveFile() { return null; }
							export async function pickFolder() { return null; }
							export async function pickColor() { return null; }
							export async function choose() { return null; }
							export async function alert() {}
							export async function confirm() { return false; }
							export async function prompt() { return null; }
							export class SpringValue {}
							export class TweenValue {}
							export function stepSpring() { return false; }
							export const springPresets = {};
							export function springFromDurationBounce() { return {}; }
							export const easings = {};
							export function scaleDuration(d) { return d; }
							export function scaleSpringDt(d) { return d; }
							export function getRefreshRateDt() { return 0.016; }
						`,
						loader: 'js'
					}));
				}
			}
		]
	});

	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('#sys/fs performs real atomic writes, JSON roundtrips, directory ops, errors, and AbortSignal cancellation', async () => {
	const sys = await loadTsModule('src/sys/index.ts');
	const sysFs = sys.fs;
	const { FsError } = sys;

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-sys-fs-'));
	try {
		const nestedFile = path.join(tmpDir, 'a/b/hello.txt');
		await sysFs.writeText(nestedFile, 'hello world', { mkdir: true, atomic: true });
		assert.equal(await sysFs.exists(nestedFile), true);
		assert.equal(sysFs.existsSync(nestedFile), true);
		assert.equal(await sysFs.readText(nestedFile), 'hello world');
		assert.equal(sysFs.readTextSync(nestedFile), 'hello world');

		const jsonFile = path.join(tmpDir, 'state.json');
		await sysFs.writeJson(jsonFile, { theme: 'glass', count: 3 });
		const parsed = await sysFs.readJson(jsonFile);
		assert.deepEqual(parsed, { theme: 'glass', count: 3 });

		const binFile = path.join(tmpDir, 'bytes.bin');
		const raw = new Uint8Array([1, 2, 3, 250]);
		await sysFs.writeBytes(binFile, raw);
		assert.deepEqual(await sysFs.readBytes(binFile), raw);

		const st = await sysFs.stat(nestedFile);
		assert.ok(st);
		assert.equal(st.kind, 'file');
		assert.equal(st.size, 11);
		assert.ok(st.mtimeMs > 0);
		assert.equal(await sysFs.stat(path.join(tmpDir, 'missing.txt')), null);

		const copyDst = path.join(tmpDir, 'copy.txt');
		await sysFs.copy(nestedFile, copyDst);
		await assert.rejects(
			() => sysFs.copy(nestedFile, copyDst, { overwrite: false }),
			(err) => err instanceof FsError && err.code === 'EEXIST'
		);
		await sysFs.writeText(nestedFile, 'updated');
		await sysFs.copy(nestedFile, copyDst, { overwrite: true });
		assert.equal(await sysFs.readText(copyDst), 'updated');

		const movedDst = path.join(tmpDir, 'moved.txt');
		await sysFs.move(copyDst, movedDst);
		assert.equal(await sysFs.exists(copyDst), false);
		assert.equal(await sysFs.readText(movedDst), 'updated');

		const entries = await sysFs.listDir(tmpDir);
		const names = entries.map((e) => e.name).sort();
		assert.deepEqual(names, ['a', 'bytes.bin', 'moved.txt', 'state.json']);
		const syncNames = sysFs.listDirSync(tmpDir).map((e) => e.name).sort();
		assert.deepEqual(syncNames, names);

		await assert.rejects(
			() => sysFs.readText(path.join(tmpDir, 'nope.txt')),
			(err) => err instanceof FsError && err.code === 'ENOENT'
		);

		const ac = new AbortController();
		ac.abort();
		await assert.rejects(
			() => sysFs.readText(nestedFile, { signal: ac.signal }),
			(err) => err instanceof FsError && err.code === 'EABORTED'
		);

		await sysFs.remove(path.join(tmpDir, 'a'), { recursive: true });
		assert.equal(await sysFs.exists(path.join(tmpDir, 'a')), false);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('#sys/process executes commands, handles non-zero exits, stdin, AbortSignal, and streaming spawn', async () => {
	const { process: sysProc } = await loadTsModule('src/sys/index.ts');

	const shPath = sysProc.which('sh');
	assert.ok(shPath && fs.existsSync(shPath));

	const okRes = await sysProc.exec(['sh', '-c', 'printf "out" && printf "err" >&2']);
	assert.equal(okRes.ok, true);
	assert.equal(okRes.code, 0);
	assert.equal(okRes.stdout, 'out');
	assert.equal(okRes.stderr, 'err');

	const failRes = await sysProc.exec(['sh', '-c', 'exit 42']);
	assert.equal(failRes.ok, false);
	assert.equal(failRes.code, 42);

	const pipeRes = await sysProc.exec(['sh', '-c', 'cat'], { stdin: 'piped-ok' });
	assert.equal(pipeRes.ok, true);
	assert.equal(pipeRes.stdout, 'piped-ok');

	const child = sysProc.spawn(['sh', '-c', 'printf "alpha\\nbeta\\ngamma\\n"']);
	const lines = [];
	for await (const line of child.stdoutLines) {
		lines.push(line);
	}
	const exitInfo = await child.exited;
	assert.deepEqual(lines, ['alpha', 'beta', 'gamma']);
	assert.equal(exitInfo.code, 0);

	const ac = new AbortController();
	setTimeout(() => ac.abort(), 30);
	await assert.rejects(
		() => sysProc.exec(['sh', '-c', 'sleep 2'], { signal: ac.signal }),
		(err) => err instanceof Error && err.name === 'AbortError'
	);
});

test('#sys/desktop provides paths, env, clipboard, cancellable scheduleIdle, and adapter swap', async () => {
	const mod = await loadTsModule('src/sys/desktop.ts');
	const { paths, env, clipboard, scheduleIdle, setDesktopAdapter, resetDesktopAdapter } = mod;

	assert.ok(paths.home().length > 0);
	assert.equal(paths.join('a', '', 'b//c'), 'a/b/c');
	assert.ok(paths.config('sauce').endsWith(path.join('.config', 'sauce')) || paths.config('sauce').includes('sauce'));
	assert.equal(env.get('PATH'), process.env.PATH);

	clipboard.writeText('secret-free-clip');
	assert.equal(await clipboard.readText(), 'secret-free-clip');

	let cancelledRan = false;
	const cancel = scheduleIdle(() => {
		cancelledRan = true;
	});
	cancel();

	let fired = false;
	await new Promise((resolve) => {
		scheduleIdle(() => {
			fired = true;
			resolve();
		});
	});
	assert.equal(fired, true);
	assert.equal(cancelledRan, false);

	let udevSeen = null;
	setDesktopAdapter({
		env: { get: () => 'custom', user: 'alice', host: 'box', desktopSession: 'niri', waylandDisplay: 'wayland-1' },
		paths,
		apps: mod.apps,
		clipboard,
		monitors: mod.monitors,
		settings: mod.settings,
		a11y: { announce() {}, reducedMotion: true, highContrast: true },
		icons: { exists: (n) => n === 'wifi-symbolic' },
		udev: {
			watch(subsystems, cb) {
				cb({
					action: 'change',
					subsystem: subsystems[0] ?? null,
					name: 'kbd_backlight',
					syspath: '/sys/class/leds/kbd_backlight',
					getSysfsAttr: (attr) => (attr === 'brightness' ? '2' : null)
				});
				return () => {
					udevSeen = `unsub:${subsystems.join(',')}`;
				};
			}
		},
		inhibit: () => () => {},
		scheduleIdle: () => () => {}
	});
	assert.equal(env.user, 'alice');
	assert.equal(mod.a11y.reducedMotion, true);
	assert.equal(mod.icons.exists('wifi-symbolic'), true);
	assert.equal(mod.icons.exists('missing-icon'), false);
	let udevBrightness = null;
	const stopUdev = mod.udev.watch(['leds'], (ev) => {
		udevBrightness = `${ev.name}:${ev.getSysfsAttr('brightness')}`;
	});
	assert.equal(udevBrightness, 'kbd_backlight:2');
	stopUdev();
	assert.equal(udevSeen, 'unsub:leds');
	resetDesktopAdapter();
});

test('W3C event normalization maps GDK keys, modifiers, buttons, and preventDefault/stopPropagation', async () => {
	const w3c = await loadTsModule('src/gtk/renderer/w3c-events.ts');
	const {
		normalizeGdkKey,
		extractModifiers,
		mapGtkButton,
		makeKeyboardEvent,
		makePointerEvent,
		makeContextMenuEvent,
		makeWheelEvent
	} = w3c;

	assert.equal(normalizeGdkKey(0, 'Escape'), 'Escape');
	assert.equal(normalizeGdkKey(0, 'Return'), 'Enter');
	assert.equal(normalizeGdkKey(0, 'KP_Enter'), 'Enter');
	assert.equal(normalizeGdkKey(0, 'ISO_Left_Tab'), 'Tab');
	assert.equal(normalizeGdkKey(0, 'space'), ' ');
	assert.equal(normalizeGdkKey(0, 'BackSpace'), 'Backspace');
	assert.equal(normalizeGdkKey(0, 'Up'), 'ArrowUp');
	assert.equal(normalizeGdkKey(0, 'KP_Down'), 'ArrowDown');
	assert.equal(normalizeGdkKey(0, 'Prior'), 'PageUp');
	assert.equal(normalizeGdkKey(0, 'Next'), 'PageDown');
	assert.equal(normalizeGdkKey(0, 'Menu'), 'ContextMenu');
	assert.equal(normalizeGdkKey(0, 'F10'), 'F10');
	assert.equal(normalizeGdkKey(0xff1b), 'Escape');

	const mods = extractModifiers((1 << 0) | (1 << 2) | (1 << 3) | (1 << 26));
	assert.deepEqual(mods, { shiftKey: true, ctrlKey: true, altKey: true, metaKey: true });

	assert.equal(mapGtkButton(1), 0);
	assert.equal(mapGtkButton(2), 1);
	assert.equal(mapGtkButton(3), 2);

	const mockWidget = { get_width: () => 120, get_height: () => 40, grab_focus() {}, has_focus: () => true };
	const kEv = makeKeyboardEvent(mockWidget, { keyval: 0xff0d, keycode: 36, state: 4, rawName: 'Return' });
	assert.equal(kEv.key, 'Enter');
	assert.equal(kEv.ctrlKey, true);
	assert.equal(kEv.keyval, 0xff0d);
	assert.equal(kEv.defaultPrevented, false);
	kEv.preventDefault();
	kEv.stopPropagation();
	assert.equal(kEv.defaultPrevented, true);
	assert.equal(kEv.propagationStopped, true);
	assert.deepEqual(kEv.target.getBounds(), { x: 0, y: 0, width: 120, height: 40 });
	assert.equal(kEv.target.focused, true);

	const pEv = makePointerEvent(mockWidget, { gtkButton: 3, offsetX: 18, offsetY: 22 });
	assert.equal(pEv.button, 2);
	assert.equal(pEv.offsetX, 18);
	assert.equal(pEv.offsetY, 22);
	assert.equal(pEv.x, 18);

	const ctxEv = makeContextMenuEvent(mockWidget, { source: 'keyboard', state: 1 });
	assert.equal(ctxEv.source, 'keyboard');
	assert.equal(ctxEv.shiftKey, true);

	const wEv = makeWheelEvent(mockWidget, { deltaX: 1.5, deltaY: -3, deltaMode: 'line' });
	assert.equal(wEv.deltaX, 1.5);
	assert.equal(wEv.deltaY, -3);
	assert.equal(wEv.dx, 1.5);
	assert.equal(wEv.dy, -3);
	assert.equal(wEv.deltaMode, 'line');
});

test('#sys/socket transfers real messages over Unix domain socket listener & client', async () => {
	const { socket } = await loadTsModule('src/sys/index.ts');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-sock-'));
	const sockPath = path.join(tmpDir, 'test.sock');

	const server = socket.listenUnix(sockPath, (conn) => {
		void (async () => {
			for await (const line of conn.lines()) {
				await conn.writeLine(`echo:${line}`);
				if (line === 'bye') {
					conn.close();
					break;
				}
			}
		})();
	});

	try {
		await new Promise((r) => setTimeout(r, 25));
		const client = await socket.connectUnix(sockPath);
		await client.writeLine('ping');
		await client.writeLine('bye');

		const replies = [];
		for await (const reply of client.lines()) {
			replies.push(reply);
		}
		client.close();
		assert.deepEqual(replies, ['echo:ping', 'echo:bye']);
	} finally {
		server.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('#sys/socket keeps Unix stream open past timeoutMs when server delays before sending', async () => {
	const { socket } = await loadTsModule('src/sys/index.ts');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-sock-idle-'));
	const sockPath = path.join(tmpDir, 'idle.sock');

	const server = socket.listenUnix(sockPath, (conn) => {
		setTimeout(() => {
			void (async () => {
				await conn.writeLine('delayed-ok');
				await new Promise((r) => setTimeout(r, 15));
				conn.close();
			})();
		}, 120);
	});

	try {
		await new Promise((r) => setTimeout(r, 25));
		const client = await socket.connectUnix(sockPath, { timeoutMs: 60 });
		const replies = [];
		for await (const line of client.lines()) {
			replies.push(line);
		}
		client.close();
		assert.deepEqual(replies, ['delayed-ok']);
	} finally {
		server.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('#sys/dbus codecs build valid signatures and adapter client roundtrips typed calls', async () => {
	const { dbus } = await loadTsModule('src/sys/index.ts');
	const { t, createDbusClient, setDbusAdapter, resetDbusAdapter } = dbus;

	assert.equal(t.str.sig, 's');
	assert.equal(t.array(t.u32).sig, 'au');
	assert.equal(t.dict(t.variant).sig, 'a{sv}');
	assert.equal(t.struct(t.str, t.bool, t.u16).sig, '(sbq)');

	const calls = [];
	setDbusAdapter({
		createClient(target) {
			return {
				async call(method, ...args) {
					calls.push({ target, method, args });
					return true;
				},
				async getProp(prop) {
					return prop === 'Percentage' ? 88.5 : null;
				},
				async setProp() {},
				async getAllProps() {
					return { Percentage: 88.5 };
				},
				watchProps: () => () => {},
				watchSignal: () => () => {},
				dispose: () => {}
			};
		},
		call: async () => null,
		getProp: async () => null,
		setProp: async () => {},
		getAllProps: async () => ({}),
		watchName: () => () => {},
		watchObjectManager: () => () => {},
		exportService: () => ({ emit() {}, propsChanged() {}, dispose() {} })
	});

	const client = createDbusClient({
		bus: 'system',
		name: 'org.freedesktop.UPower',
		path: '/org/freedesktop/UPower/devices/DisplayDevice',
		iface: 'org.freedesktop.UPower.Device'
	});
	const res = await client.call('Refresh');
	assert.equal(res, true);
	assert.equal(await client.getProp('Percentage'), 88.5);
	assert.equal(calls[0].method, 'Refresh');
	resetDbusAdapter();
});

test('#sys/storage secrets store, read, and delete credentials cleanly', async () => {
	const { storage } = await loadTsModule('src/sys/index.ts');
	await storage.secrets.set('dev.sauce.test', 'api-token', 'super-secret');
	assert.equal(await storage.secrets.get('dev.sauce.test', 'api-token'), 'super-secret');
	assert.equal(await storage.secrets.delete('dev.sauce.test', 'api-token'), true);
	assert.equal(await storage.secrets.get('dev.sauce.test', 'api-token'), null);
});

test('#ui/image manages opaque ImageHandles and #ui/motion onFrame loops cleanly', async () => {
	const image = await loadTsModule('src/ui/lib/image.ts');
	const motion = await loadTsModule('src/ui/lib/motion.ts');

	const dims = new WeakMap();
	image.setImageAdapter({
		async loadImage(p) {
			const h = {};
			dims.set(h, { width: 800, height: 600, p });
			return h;
		},
		async imageFromBytes() {
			const h = {};
			dims.set(h, { width: 100, height: 100 });
			return h;
		},
		scaleImage(img, w, h) {
			const scaled = {};
			dims.set(scaled, { width: w, height: h });
			return scaled;
		},
		getImageSize: (img) => dims.get(img) ?? { width: 0, height: 0 },
		saveImagePng: async () => {},
		drawToCairo: () => {},
		releaseImage: (img) => dims.delete(img)
	});

	const handle = await image.loadImage('/wallpapers/test.jpg');
	assert.deepEqual(image.getImageSize(handle), { width: 800, height: 600, p: '/wallpapers/test.jpg' });
	const thumb = image.scaleImage(handle, 200, 150, { fit: 'cover' });
	assert.deepEqual(image.getImageSize(thumb), { width: 200, height: 150 });
	image.releaseImage(handle);
	image.resetImageAdapter();

	let frames = 0;
	await new Promise((resolve) => {
		motion.onFrame({}, () => {
			frames++;
			if (frames >= 2) {
				resolve();
				return false;
			}
			return true;
		});
	});
	assert.equal(frames, 2);
});

test('#ui/gestures and #ui/surface fall back safely in Node and wire controllers cleanly when mocked', async () => {
	const gestures = await loadTsModule('src/ui/lib/gestures.ts');
	const surface = await loadTsModule('src/ui/lib/surface.ts');

	// Graceful no-op behavior in Node (no GI)
	assert.equal(typeof gestures.listenContextMenu(null, () => {}), 'function');
	assert.equal(typeof gestures.listenCapturePress({}, () => {}), 'function');
	const fallbackWorkarea = surface.getSurfaceMonitorWorkarea();
	assert.deepEqual(fallbackWorkarea.workarea, { x: 0, y: 0, width: 1920, height: 1080 });
	assert.deepEqual(surface.measureWidgetSize({}, { width: 320, height: 200 }), { width: 320, height: 200 });
	assert.equal(surface.measureWidgetHeight({}, 200), null);

	// Mocked GI controller & geometry wiring
	const makeMockWidget = () => {
		const controllers = [];
		return {
			controllers,
			add_controller(c) { controllers.push(c); },
			remove_controller(c) {
				const idx = controllers.indexOf(c);
				if (idx >= 0) controllers.splice(idx, 1);
			},
			measure(orient, _forSize) {
				return orient === 0 ? [120, 240] : [80, 150];
			}
		};
	};

	const makeMockControllerClass = () =>
		class MockCtrl {
			constructor(opts = {}) {
				this.opts = opts;
				this.handlers = new Map();
				this.nextId = 1;
				this.button = opts.button ?? 0;
				this.phase = null;
				this.claimedState = null;
			}
			set_button(b) { this.button = b; }
			set_propagation_phase(p) { this.phase = p; }
			set_state(s) { this.claimedState = s; }
			connect(sig, cb) {
				const id = this.nextId++;
				this.handlers.set(id, { sig, cb });
				return id;
			}
			disconnect(id) { this.handlers.delete(id); }
			emit(sig, ...args) {
				for (const entry of this.handlers.values()) {
					if (entry.sig === sig) entry.cb(this, ...args);
				}
			}
		};

	globalThis.__SAUCE_TEST_GI__ = {
		Gtk: {
			GestureDrag: makeMockControllerClass(),
			GestureClick: makeMockControllerClass(),
			Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
			PropagationPhase: { CAPTURE: 1 },
			EventSequenceState: { CLAIMED: 1 }
		},
		Gdk: {
			Rectangle: class {
				constructor(props) { Object.assign(this, props); }
			}
		}
	};

	try {
		// 1. dragGesture
		const dragWidget = makeMockWidget();
		const dragEvents = [];
		const attachDrag = gestures.dragGesture({
			button: 1,
			onStart: (x, y) => dragEvents.push(['start', x, y]),
			onMove: (dx, dy, x, y) => dragEvents.push(['move', dx, dy, x, y]),
			onEnd: (dx, dy) => dragEvents.push(['end', dx, dy])
		});
		const detachDrag = attachDrag(dragWidget);
		assert.equal(dragWidget.controllers.length, 1);
		const dragCtrl = dragWidget.controllers[0];
		assert.equal(dragCtrl.button, 1);
		dragCtrl.emit('drag-begin', 10, 20);
		dragCtrl.emit('drag-update', 15, -5);
		dragCtrl.emit('drag-end', 15, -5);
		assert.deepEqual(dragEvents, [
			['start', 10, 20],
			['move', 15, -5, 25, 15],
			['end', 15, -5]
		]);
		detachDrag();
		assert.equal(dragWidget.controllers.length, 0);

		// 2. listenContextMenu & listenCapturePress
		const ctxWidget = makeMockWidget();
		let ctxCoords = null;
		const stopCtx = gestures.listenContextMenu(ctxWidget, (x, y) => { ctxCoords = [x, y]; });
		assert.equal(ctxWidget.controllers.length, 1);
		const ctxCtrl = ctxWidget.controllers[0];
		assert.equal(ctxCtrl.button, 3);
		ctxCtrl.emit('pressed', 1, 44, 55);
		assert.equal(ctxCtrl.claimedState, 1);
		assert.deepEqual(ctxCoords, [44, 55]);
		stopCtx();
		assert.equal(ctxWidget.controllers.length, 0);

		let capCount = 0;
		const stopCap = gestures.listenCapturePress(ctxWidget, () => { capCount++; }, { button: 1 });
		const capCtrl = ctxWidget.controllers[0];
		assert.equal(capCtrl.phase, 1);
		capCtrl.emit('pressed');
		assert.equal(capCount, 1);
		assert.equal(capCtrl.claimedState, 1);
		stopCap();
		assert.equal(ctxWidget.controllers.length, 0);

		// 3. setPopoverPointingTo & measureWidgetSize / Height
		let pointingRect = undefined;
		const pop = { set_pointing_to(r) { pointingRect = r; } };
		surface.setPopoverPointingTo(pop, { x: 10.4, y: 20.6, width: 30, height: 0 });
		assert.deepEqual({ ...pointingRect }, { x: 10, y: 21, width: 30, height: 1 });
		surface.setPopoverPointingTo(pop, null);
		assert.equal(pointingRect, null);
		assert.deepEqual(surface.measureWidgetSize(ctxWidget), { width: 240, height: 150 });
		assert.equal(surface.measureWidgetHeight(ctxWidget, 200), 150);
	} finally {
		delete globalThis.__SAUCE_TEST_GI__;
	}
});

test('src/kit/ components and helpers have zero #gtk, getGI(, or gi:// leakage (excluding lab/main.ts)', () => {
	const kitDir = path.join(root, 'src/kit');
	const violations = [];
	const walk = (dir) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.svelte')) continue;
			const rel = path.relative(root, full);
			if (rel === 'src/kit/lab/main.ts') continue;
			const src = fs.readFileSync(full, 'utf8');
			if (/from\s+['"]#gtk['"]/.test(src) || /\bgetGI\s*\(/.test(src) || /['"]gi:\/\//.test(src)) {
				violations.push(rel);
			}
		}
	};
	walk(kitDir);
	assert.deepEqual(violations, []);
});

test('runtime-bridge resolves #sys/*, #ui/*, and #kit specifiers cleanly with ABI checks', async () => {
	const bridge = await loadTsModule('src/host/runtime-bridge.ts');
	const runBridge = (specifier, runtimeObj) => {
		const code = bridge.buildRuntimeBridgeModuleCode(specifier, '__TEST_PLATFORM_RT__');
		const mod = { exports: {} };
		vm.runInNewContext(code, {
			globalThis: { __TEST_PLATFORM_RT__: runtimeObj },
			module: mod,
			exports: mod.exports
		});
		return mod.exports;
	};

	const fakeFs = { sentinel: 'sys-fs' };
	const fakeDesktop = { sentinel: 'sys-desktop' };
	const fakeTheme = { sentinel: 'ui-theme' };
	const fakeGestures = { sentinel: 'ui-gestures' };
	const fakeSurface = { sentinel: 'ui-surface' };
	const fakeMotion = { sentinel: 'ui-motion' };
	const fakeKit = { sentinel: 'kit' };

	const validRt = {
		bridgeVersion: bridge.SHELL_RUNTIME_BRIDGE_VERSION,
		abiStamp: bridge.SHELL_RUNTIME_ABI_STAMP,
		'#sys': { fs: fakeFs, desktop: fakeDesktop },
		'#sys/fs': fakeFs,
		'#sys/desktop': fakeDesktop,
		'#ui': { sentinel: 'ui' },
		'#ui/theme': fakeTheme,
		'#ui/gestures': fakeGestures,
		'#ui/surface': fakeSurface,
		'#ui/motion': fakeMotion,
		'#kit': fakeKit
	};

	for (const spec of [
		'#sys',
		'#sys/fs',
		'#sys/desktop',
		'#ui/theme',
		'#ui/gestures',
		'#ui/surface',
		'#ui/motion',
		'#kit'
	]) {
		assert.equal(bridge.SHELL_RUNTIME_BRIDGE_RE.test(spec), true, `Expected BRIDGE_RE to match ${spec}`);
	}

	assert.equal(runBridge('#sys/fs', validRt), fakeFs);
	assert.equal(runBridge('#sys/desktop', validRt), fakeDesktop);
	assert.equal(runBridge('#ui/theme', validRt), fakeTheme);
	assert.equal(runBridge('#ui/gestures', validRt), fakeGestures);
	assert.equal(runBridge('#ui/surface', validRt), fakeSurface);
	assert.equal(runBridge('#ui/motion', validRt), fakeMotion);
	assert.equal(runBridge('#kit', validRt), fakeKit);

	assert.throws(
		() => runBridge('#sys/fs', { ...validRt, abiStamp: '1:svelte-5.0' }),
		/Runtime bridge Svelte ABI mismatch/i
	);
});

test('src/host/state-store.ts has zero #gtk or ../gtk/ imports and operates cleanly over #sys/storage', async () => {
	const src = fs.readFileSync(path.join(root, 'src/host/state-store.ts'), 'utf8');
	assert.equal(/from\s+['"]#gtk['"]/.test(src), false);
	assert.equal(/from\s+['"]\.\.\/gtk\//.test(src), false);
	assert.equal(/from\s+['"]#sys\/storage['"]/.test(src), true);

	const storeMod = await loadTsModule('src/host/state-store.ts');
	assert.equal(storeMod.getShellStatePath('layout.json'), '/tmp/state/shell/layout.json');
	assert.deepEqual(storeMod.togglePinEntry(['a', 'b'], 'c'), ['c', 'a', 'b']);
	assert.deepEqual(
		storeMod.sortPinnedFirst(
			[{ id: '1' }, { id: '2' }, { id: '3' }],
			['3', '1'],
			(x) => x.id
		),
		[{ id: '3' }, { id: '1' }, { id: '2' }]
	);
});

test('#host/native delegates listDirectoryNames, writeTextFileAsync, execWithStdin, and spawnNdjsonDaemon cleanly via #sys/*', async () => {
	const nativeMod = await loadTsModule('src/host/native.ts');
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-native-test-'));

	try {
		const targetFile = path.join(tmpDir, 'attr.txt');
		const wrote = await nativeMod.writeTextFileAsync(targetFile, '75\n');
		assert.equal(wrote, true);
		assert.equal(fs.readFileSync(targetFile, 'utf8'), '75\n');

		assert.deepEqual(nativeMod.listDirectoryNames(tmpDir), ['attr.txt']);
		assert.deepEqual(nativeMod.listDirectoryNames(path.join(tmpDir, 'missing')), []);
		assert.deepEqual(await nativeMod.listDirNamesAsync(tmpDir), ['attr.txt']);
		assert.deepEqual(await nativeMod.listDirNamesAsync(path.join(tmpDir, 'missing')), []);

		const execRes = await nativeMod.execWithStdin(
			['node', '-e', 'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(d.toUpperCase()));'],
			'hello-stdin',
			{ timeoutMs: 5000 }
		);
		assert.equal(execRes.ok, true);
		assert.equal(execRes.stdout, 'HELLO-STDIN');
		assert.equal(execRes.exitStatus, 0);

		const events = [];
		let startCount = 0;
		let daemon;
		await new Promise((resolve, reject) => {
			const safety = setTimeout(() => reject(new Error('spawnNdjsonDaemon timed out')), 5000);
			daemon = nativeMod.spawnNdjsonDaemon({
				argv: [
					'node',
					'-e',
					'const rl=require("readline").createInterface({input:process.stdin});rl.on("line",l=>{if(l==="quit"){process.exit(0);}process.stdout.write(JSON.stringify({echo:JSON.parse(l)})+"\\n");});'
				],
				onStart() {
					startCount++;
				},
				onMessage(msg) {
					events.push(msg);
					if (msg?.echo?.ping === 1) {
						daemon.stop();
					}
				},
				onExit(info) {
					clearTimeout(safety);
					assert.equal(info.intentional, true);
					assert.equal(info.willRestart, false);
					resolve();
				}
			});
			daemon.sendLine('{"ping":1}');
		});

		assert.equal(startCount, 1);
		assert.deepEqual(events, [{ echo: { ping: 1 } }]);
		assert.equal(daemon.running, false);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('sampleWidgetPalette disconnects all notify::* and ancestor signals on unmap and widget disposal with zero leaks', async () => {
	const bundled = await esbuild.build({
		stdin: {
			contents: `
				export { sampleWidgetPalette, disposeWidgetPalette } from './src/ui/lib/cairo-colors.ts';
				export { gtkBackend } from './src/gtk/renderer/gtk-backend.ts';
			`,
			resolveDir: root,
			loader: 'ts'
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		write: false,
		plugins: [
			{
				name: 'stub-gtk-for-palette-test',
				setup(build) {
					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk-palette'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk-palette' }, () => ({
						contents: `
							export { getGI } from './src/gtk/runtime/gi.ts';
							export { registerWidgetDisposer } from './src/gtk/renderer/gtk-backend.ts';
							export const desktopStyle = { highContrast: false, themeRevision: 1 };
						`,
						resolveDir: root,
						loader: 'ts'
					}));
				}
			}
		]
	});

	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
	);
	const { sampleWidgetPalette, disposeWidgetPalette, gtkBackend } = mod;

	const makeEmitter = (name, extras = {}) => {
		const signals = new Map();
		const connectedNames = [];
		let nextId = 1;
		return {
			name,
			signals,
			connectedNames,
			connect(sig, cb) {
				connectedNames.push(sig);
				const id = nextId++;
				signals.set(id, { sig, cb });
				return id;
			},
			disconnect(id) {
				signals.delete(id);
			},
			emit(sig, ...args) {
				for (const entry of Array.from(signals.values())) {
					if (entry.sig === sig) entry.cb(this, ...args);
				}
			},
			...extras
		};
	};

	const rootWin = makeEmitter('rootWin');
	const parentBox = makeEmitter('parentBox', {
		get_parent: () => rootWin
	});
	const drawingArea = makeEmitter('drawingArea', {
		get_parent: () => parentBox,
		get_root: () => rootWin,
		get_native: () => rootWin,
		get_color: () => ({ red: 1, green: 1, blue: 1, alpha: 1 }),
		drawFuncs: ['initial'],
		set_draw_func(fn) {
			this.drawFuncs.push(fn);
		}
	});

	// 1. Sampling subscribes to widget + ancestor signals, never GTK3 'destroy'
	const pal1 = sampleWidgetPalette(drawingArea);
	assert.equal(pal1.isLight, false);
	assert.equal(drawingArea.connectedNames.includes('destroy'), false);
	assert.ok(drawingArea.signals.size >= 5, 'Expected notify::* and unmap signals on drawingArea');
	assert.equal(parentBox.signals.size, 2, 'Expected notify::css-classes + state-flags-changed on parent');
	assert.equal(rootWin.signals.size, 2, 'Expected notify::css-classes + state-flags-changed on root');

	// Cache hit should not add duplicate signal handlers
	const countBefore = drawingArea.signals.size;
	const pal2 = sampleWidgetPalette(drawingArea);
	assert.equal(pal2, pal1);
	assert.equal(drawingArea.signals.size, countBefore);

	// 2. Unmap disconnects ALL widget and ancestor signals cleanly
	drawingArea.emit('unmap');
	assert.equal(drawingArea.signals.size, 0, 'All drawingArea signals must disconnect on unmap');
	assert.equal(parentBox.signals.size, 0, 'All parent signals must disconnect on unmap');
	assert.equal(rootWin.signals.size, 0, 'All root signals must disconnect on unmap');

	// 3. Remapping + sampling lazily re-subscribes
	const pal3 = sampleWidgetPalette(drawingArea);
	assert.notEqual(pal3, pal1);
	assert.ok(drawingArea.signals.size >= 5);
	assert.equal(parentBox.signals.size, 2);
	assert.equal(rootWin.signals.size, 2);

	// 4. gtkBackend.disposeWidget() disconnects ALL signals and clears draw_func even without unmap
	const fakeNode = {
		inlineStyleClass: null,
		userClasses: [],
		appliedClasses: [],
		getEffectiveClasses() { return []; }
	};
	gtkBackend.disposeWidget(fakeNode, drawingArea);
	assert.equal(drawingArea.signals.size, 0, 'All drawingArea signals must disconnect on disposeWidget');
	assert.equal(parentBox.signals.size, 0, 'All parent signals must disconnect on disposeWidget');
	assert.equal(rootWin.signals.size, 0, 'All root signals must disconnect on disposeWidget');
	assert.equal(drawingArea.drawFuncs.at(-1), null);

	// Idempotent manual call should not throw
	disposeWidgetPalette(drawingArea);
});
