import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const compositorRepo = path.resolve(root, '..', 'sauce-compositor');
const compositorBin = path.join(compositorRepo, 'target', 'release', 'sauce-compositor');
const shadersDir = path.join(compositorRepo, 'shaders');

async function loadSauceCompositorModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from './src/modules/sauce-compositor/index.svelte.ts';`,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__sauce_e2e_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		write: false,
		plugins: [
			{
				name: 'sauce-e2e-harness',
				setup(build) {
					build.onResolve({ filter: /\.(svelte|css)$/ }, (args) => ({
						path: args.path,
						external: true
					}));
					build.onResolve(
						{ filter: /^#sys\/(fs|process|desktop|dbus|socket|storage|dialog|types)$/ },
						(args) => ({
							path: path.join(root, `src/sys/${args.path.slice('#sys/'.length)}.ts`)
						})
					);
					build.onResolve({ filter: /^#host\/(native|env)$/ }, (args) => ({
						path: path.join(root, `src/host/${args.path.slice('#host/'.length)}.ts`)
					}));
					build.onResolve({ filter: /^#host$/ }, () => ({
						path: '#host',
						namespace: 'stub-host'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-host' }, () => ({
						contents: `export const HOST_API_VERSION = 1;`,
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
						contents: `export {};`,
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
	return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((r) => setTimeout(r, stepMs));
	}
	return Boolean(predicate());
}

test('sauce-compositor E2E: live --headless Rust binary over real Unix socket (Phase 1 + 2 + 3)', async (t) => {
	if (!fs.existsSync(compositorBin)) {
		t.skip(`sauce-compositor release binary not built at ${compositorBin}`);
		return;
	}

	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-comp-e2e-'));
	const runtimeDir = path.join(tmpRoot, 'run');
	const configDir = path.join(tmpRoot, 'cfg');
	fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(configDir, { recursive: true });
	const sockPath = path.join(runtimeDir, 'sauce-compositor.sock');

	const childEnv = {
		...process.env,
		XDG_RUNTIME_DIR: runtimeDir,
		XDG_CONFIG_HOME: configDir,
		SAUCE_COMPOSITOR_SOCKET: sockPath,
		RUST_LOG: 'warn'
	};
	delete childEnv.WAYLAND_DISPLAY;
	delete childEnv.DISPLAY;
	delete childEnv.NIRI_SOCKET;

	const child = spawn(compositorBin, ['--headless'], {
		env: childEnv,
		stdio: ['ignore', 'pipe', 'pipe']
	});

	let stderrBuf = '';
	child.stderr?.on('data', (chunk) => {
		stderrBuf += chunk.toString('utf8');
	});

	const prevSockEnv = process.env.SAUCE_COMPOSITOR_SOCKET;
	process.env.SAUCE_COMPOSITOR_SOCKET = sockPath;

	try {
		const sockReady = await waitFor(() => fs.existsSync(sockPath) || child.exitCode !== null, 5000, 25);
		assert.ok(
			sockReady && fs.existsSync(sockPath),
			`sauce-compositor --headless socket did not appear (exit=${child.exitCode}, stderr=${stderrBuf})`
		);

		const mod = await loadSauceCompositorModule();
		assert.equal(mod.sauceCompositorModule.probe(), true);

		let provider = null;
		const busEvents = [];
		const stop = await mod.sauceCompositorModule.start({
			id: 'sauce-compositor',
			config: {},
			scope: { add() {} },
			provide(cap, impl) {
				if (cap === 'compositor') provider = impl;
			},
			register() {
				const fn = () => ({ emit() {}, dispose() {} });
				fn.dispose = () => {};
				return fn;
			},
			on() {
				return () => {};
			},
			emit(topic, data) {
				busEvents.push({ topic, data });
			}
		});

		// Also verify raw IPC subscribe directly against the running Rust daemon
		const rawEvents = [];
		const rawClient = new mod.SauceIpcClient({ resolvePath: () => sockPath });
		let rawConnected = false;
		const rawSub = rawClient.subscribe((ev) => rawEvents.push(ev), {
			onConnect: () => {
				rawConnected = true;
			}
		});

		try {
			assert.ok(provider, 'provider registered');
			assert.ok(await waitFor(() => rawConnected, 3000), 'NDJSON EventStream connected');

			// --- Phase 1: GetState, ephemeral PatchState + RevertState, committed PatchState + SaveState ---
			const st0 = await provider.getState();
			assert.equal(typeof st0.layout.gaps, 'number');
			const origGaps = st0.layout.gaps;

			await provider.patchState({ layout: { gaps: 28 } }, { ephemeral: true });
			const stEphemeral = await provider.getState();
			assert.equal(stEphemeral.layout.gaps, 28);

			await provider.revertState();
			const stReverted = await provider.getState();
			assert.equal(stReverted.layout.gaps, origGaps);

			await provider.patchState({ layout: { gaps: 12 } }, { ephemeral: false });
			const savedPath = await provider.saveState();
			assert.ok(savedPath.endsWith('state.json'), `expected state.json path, got ${savedPath}`);
			const splitLayoutPath = path.join(path.dirname(savedPath), 'layout.json');
			const persistedPath = fs.existsSync(savedPath) ? savedPath : splitLayoutPath;
			assert.ok(
				fs.existsSync(persistedPath),
				`expected persisted state file at ${savedPath} or ${splitLayoutPath}`
			);
			const persisted = JSON.parse(fs.readFileSync(persistedPath, 'utf8'));
			assert.equal(persisted.layout?.gaps, 12);

			// --- Phase 2: Workspace layouts, scratchpads, gaming mode, DWT ---
			await provider.setWorkspaceLayout('scroll-vertical');
			await provider.cycleWorkspaceLayout();
			assert.ok(
				await waitFor(
					() =>
						busEvents.filter((e) => e.topic === 'compositor:workspace-layout').length >= 2,
					3000
				),
				'expected WorkspaceLayoutChanged events on bus'
			);
			const layoutModes = busEvents
				.filter((e) => e.topic === 'compositor:workspace-layout')
				.map((e) => e.data?.layoutMode);
			assert.ok(
				layoutModes.includes('ScrollVertical') &&
					layoutModes.some((m) => m === 'SplitTree' || m === 'ScrollHorizontal'),
				`expected ScrollVertical + cycled layout in ${JSON.stringify(layoutModes)}`
			);

			await provider.toggleScratchpad('term');
			const pads = await provider.listScratchpads();
			const termPad = pads.find((p) => p.name === 'term');
			assert.ok(termPad, 'term scratchpad returned by listScratchpads');
			assert.equal(termPad.visible, true);

			await provider.setGamingMode(true);
			const gmOn = await provider.getGamingMode();
			assert.equal(gmOn.active, true);
			assert.equal(gmOn.manual_override, true);
			await provider.setGamingMode(null);

			await provider.toggleDwt();
			assert.ok(
				await waitFor(() => busEvents.some((e) => e.topic === 'compositor:dwt'), 3000),
				'expected DwtToggled event on bus'
			);

			// --- Phase 3: Programmable GLSL shaders + Luminance probes ---
			const glassShader = path.join(shadersDir, 'liquid-glass.frag');
			const squircleShader = path.join(shadersDir, 'squircle-mask.frag');
			assert.ok(fs.existsSync(glassShader), `missing ${glassShader}`);
			assert.ok(fs.existsSync(squircleShader), `missing ${squircleShader}`);

			await provider.setShader('backdrop', {
				path: glassShader,
				enabled: true,
				uniforms: { u_blur_radius: { Float: 12.0 } }
			});
			await provider.setShader('clip-mask', {
				path: squircleShader,
				enabled: true,
				uniforms: { u_radius: { Float: 16.0 } }
			});

			const shadersAfterSet = await provider.listShaders();
			const backdropSlot = shadersAfterSet.find((s) => s.slot === 'Backdrop');
			const clipMaskSlot = shadersAfterSet.find((s) => s.slot === 'ClipMask');
			assert.equal(backdropSlot?.enabled, true);
			assert.equal(backdropSlot?.uniform_count, 1);
			assert.equal(clipMaskSlot?.enabled, true);
			assert.equal(clipMaskSlot?.uniform_count, 1);

			await provider.clearShader('backdrop');
			const shadersAfterClear = await provider.listShaders();
			assert.equal(shadersAfterClear.find((s) => s.slot === 'Backdrop')?.enabled, false);

			await provider.registerLuminanceProbe('bar-top', { x: 0, y: 0, width: 1920, height: 36 });
			await provider.unregisterLuminanceProbe('bar-top');

			// Verify real NDJSON EventStream delivered ShaderUpdated, ScratchpadToggled, GamingModeChanged
			assert.ok(
				await waitFor(
					() =>
						rawEvents.some((e) => e && typeof e === 'object' && 'ShaderUpdated' in e) &&
						rawEvents.some((e) => e && typeof e === 'object' && 'ScratchpadToggled' in e) &&
						rawEvents.some((e) => e && typeof e === 'object' && 'GamingModeChanged' in e),
					3000
				),
				'expected real ShaderUpdated, ScratchpadToggled, and GamingModeChanged events from Rust daemon'
			);
			assert.ok(
				busEvents.some((e) => e.topic === 'compositor:shader-updated'),
				'expected compositor:shader-updated on bus'
			);
			assert.ok(
				busEvents.some((e) => e.topic === 'compositor:scratchpad'),
				'expected compositor:scratchpad on bus'
			);
			assert.ok(
				busEvents.some((e) => e.topic === 'compositor:gaming-mode'),
				'expected compositor:gaming-mode on bus'
			);
		} finally {
			rawSub.close();
			rawClient.dispose();
			stop();
		}
	} finally {
		if (child.exitCode === null) {
			child.kill('SIGTERM');
			await waitFor(() => child.exitCode !== null, 3000, 20);
			if (child.exitCode === null) {
				child.kill('SIGKILL');
			}
		}
		if (prevSockEnv === undefined) delete process.env.SAUCE_COMPOSITOR_SOCKET;
		else process.env.SAUCE_COMPOSITOR_SOCKET = prevSockEnv;
		fs.rmSync(tmpRoot, { recursive: true, force: true });
	}
});
