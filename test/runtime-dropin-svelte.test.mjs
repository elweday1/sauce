import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import * as svelteCompiler from 'svelte/compiler';

import {
	ModuleLoader,
	ShellHost,
	compileUserspaceModule,
	getEnvModuleRoots,
	parseHostConfig,
	watchUserspaceModules,
	SHELL_RUNTIME_ABI_STAMP,
	SHELL_RUNTIME_BRIDGE_VERSION,
	HOST_API_VERSION
} from '../src/host/index.ts';
import {
	cmdModuleNew,
	cmdModuleAdd,
	cmdModuleRemove,
	cmdModuleDoctor
} from '../tools/module-cli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function hasGjs() {
	const res = spawnSync('gjs', ['--version'], { encoding: 'utf8' });
	return res.status === 0;
}

function installMockRuntime(extra = {}) {
	const g = globalThis;
	const prev = g.__SHELL_RUNTIME__;
	const registeredCss = [];

	g.__SHELL_RUNTIME__ = {
		bridgeVersion: SHELL_RUNTIME_BRIDGE_VERSION,
		abiStamp: SHELL_RUNTIME_ABI_STAMP,
		'#gtk/renderer': {
			mockRenderer: true
		},
		'#gtk/css': {
			registerComponentCss(id, css) {
				registeredCss.push({ id, css });
			}
		},
		'#ui': {
			Pill: function MockUiPill() {}
		},
		'svelte/internal/client': {
			from_tree: () => () => ({ mockNode: true }),
			is_crossing: () => false,
			cross: () => {},
			push_renderer: () => null,
			pop_renderer: () => {},
			append: () => {},
			state: (v) => ({ v }),
			derived: (fn) => ({ fn }),
			get: (s) => (typeof s.fn === 'function' ? s.fn() : s.v),
			set: (s, v) => {
				s.v = v;
			},
			if: () => {},
			await: () => {}
		},
		...extra
	};

	return {
		registeredCss,
		restore() {
			if (prev === undefined) {
				delete g.__SHELL_RUNTIME__;
			} else {
				g.__SHELL_RUNTIME__ = prev;
			}
		}
	};
}

test('1. compileUserspaceModule compiles multi-file .svelte/.svelte.ts/.ts/.css drop-ins with ESM shims, CSS normalization, and fingerprint caching', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-dropin-comp-'));
	const modDir = path.join(tmpDir, 'dropin-widget');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	try {
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(
			path.join(modDir, 'manifest.json'),
			JSON.stringify({ id: 'dropin-widget', apiVersion: HOST_API_VERSION, provides: 'widget' })
		);
		await fs.writeFile(
			path.join(modDir, 'store.svelte.ts'),
			`export class CounterState {
	count = $state<number>(1);
	doubled = $derived<number>(this.count * 2);
	inc(step = 1): number {
		this.count += step;
		return this.count;
	}
}
`
		);
		await fs.writeFile(
			path.join(modDir, 'Pill.svelte'),
			`<script lang="ts">
	import { Pill as UiPill } from '#ui';
	let { title = 'hello' }: { title?: string } = $props();
	let clicks = $state<number>(0);
	void UiPill;
	void clicks;
</script>
<box class="pill"><label text={title} /></box>
<style>.pill label { padding: 4px; }</style>
`
		);
		await fs.writeFile(path.join(modDir, 'style.css'), '.dropin-root { color: #fff; }\n');
		await fs.writeFile(
			path.join(modDir, 'index.ts'),
			`import Pill from './Pill.svelte';
import { CounterState } from './store.svelte.ts';
import styleCss from './style.css';

export interface WidgetHandle {
	readonly ok: boolean;
}

const stateObj = new CounterState();

export default {
	start(): WidgetHandle {
		return {
			ok:
				typeof Pill === 'function' &&
				typeof stateObj.inc === 'function' &&
				styleCss.includes('.dropin-root')
		};
	}
};
`
		);

		let loadCalls = 0;
		const res1 = await compileUserspaceModule({
			moduleId: 'dropin-widget',
			moduleDir: modDir,
			cacheDir,
			loadCompiler: async () => {
				loadCalls++;
				return svelteCompiler;
			}
		});

		assert.equal(loadCalls, 1);
		assert.equal(res1.compiled, true);
		assert.equal(res1.cached, false);
		assert.equal(res1.fileCount, 4);
		assert.ok(fsSync.existsSync(res1.entryPath));

		// Check normalized CSS + registerComponentCss in compiled Pill.svelte.mjs
		const compiledPill = await fs.readFile(path.join(cacheDir, 'dropin-widget', 'Pill.svelte.mjs'), 'utf8');
		assert.ok(compiledPill.includes('registerComponentCss'), 'compiled Svelte should call registerComponentCss');
		assert.ok(!/:where\(\.svelte-[a-z0-9_-]+\)/i.test(compiledPill), 'GTK4 CSS must strip :where(.svelte-...)');
		assert.ok(/label\.svelte-[a-z0-9_-]+/i.test(compiledPill), 'descendant selector should keep .svelte-* class');

		// Check CSS module output
		const compiledCss = await fs.readFile(path.join(cacheDir, 'dropin-widget', 'style.css.mjs'), 'utf8');
		assert.ok(compiledCss.includes('.dropin-root { color: #fff; }'));

		// Check ESM bridge shim preserves reserved keyword export aliases (`if`, `await`) and is valid ESM
		const clientBridgePath = path.join(cacheDir, '_bridge', 'svelte__internal__client.mjs');
		const clientBridge = await fs.readFile(clientBridgePath, 'utf8');
		assert.match(clientBridge, /export\s+\{\s*__exp_\d+\s+as\s+if\s*\};/);
		assert.match(clientBridge, /export\s+\{\s*__exp_\d+\s+as\s+await\s*\};/);
		const syntaxCheck = spawnSync(process.execPath, ['--check', clientBridgePath], { encoding: 'utf8' });
		assert.equal(syntaxCheck.status, 0, `ESM bridge syntax check failed: ${syntaxCheck.stderr}`);

		// Check TS stripping on index.ts.mjs & store.svelte.ts.mjs
		const compiledEntry = await fs.readFile(res1.entryPath, 'utf8');
		assert.ok(!compiledEntry.includes('interface WidgetHandle'), 'TypeScript interfaces should be stripped');
		const entrySyntaxCheck = spawnSync(process.execPath, ['--check', res1.entryPath], { encoding: 'utf8' });
		assert.equal(entrySyntaxCheck.status, 0, `Entry ESM syntax check failed: ${entrySyntaxCheck.stderr}`);

		// Cache hit must NOT invoke loadCompiler
		const res2 = await compileUserspaceModule({
			moduleId: 'dropin-widget',
			moduleDir: modDir,
			cacheDir,
			loadCompiler: async () => {
				throw new Error('loadCompiler must not be called on cache hit');
			}
		});
		assert.equal(res2.compiled, false);
		assert.equal(res2.cached, true);
		assert.equal(res2.entryPath, res1.entryPath);

		// Modify source file + bump mtime to test invalidation
		const pillPath = path.join(modDir, 'Pill.svelte');
		await fs.writeFile(
			pillPath,
			`<script lang="ts">
	export let title: string = 'updated';
</script>
<box class="pill"><label text={title} /></box>
<style>.pill label { padding: 8px; }</style>
`
		);
		const future = new Date(Date.now() + 2000);
		await fs.utimes(pillPath, future, future);

		const res3 = await compileUserspaceModule({
			moduleId: 'dropin-widget',
			moduleDir: modDir,
			cacheDir,
			loadCompiler: async () => {
				loadCalls++;
				return svelteCompiler;
			}
		});
		assert.equal(loadCalls, 2);
		assert.equal(res3.compiled, true);
		assert.equal(res3.cached, false);
		const updatedPill = await fs.readFile(path.join(cacheDir, 'dropin-widget', 'Pill.svelte.mjs'), 'utf8');
		assert.ok(updatedPill.includes('padding: 8px;'));
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('2. ModuleLoader discovers multi-root drop-in modules and wraps single-file index.svelte variants', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-dropin-loader-'));
	const userRoot = path.join(tmpDir, 'user-modules');
	const systemRoot = path.join(tmpDir, 'system-modules');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	try {
		// System module overridden by higher-priority root (userRoot)
		await fs.mkdir(path.join(systemRoot, 'widget'), { recursive: true });
		await fs.writeFile(
			path.join(systemRoot, 'widget', 'manifest.json'),
			JSON.stringify({ id: 'widget', apiVersion: 1, provides: 'widget', priority: 50 })
		);
		await fs.writeFile(
			path.join(systemRoot, 'widget', 'index.ts'),
			`export default { start() { return 'system'; } };\n`
		);

		await fs.mkdir(path.join(userRoot, 'widget'), { recursive: true });
		await fs.writeFile(
			path.join(userRoot, 'widget', 'manifest.json'),
			JSON.stringify({ id: 'widget', apiVersion: 1, provides: 'widget', priority: 200 })
		);
		await fs.writeFile(
			path.join(userRoot, 'widget', 'index.ts'),
			`export const origin = 'user';\nexport default { start() { return 'user'; } };\n`
		);

		// Single-file index.svelte with meta.defaultSection -> surfaces.pill
		await fs.mkdir(path.join(userRoot, 'pill-only'), { recursive: true });
		await fs.writeFile(
			path.join(userRoot, 'pill-only', 'manifest.json'),
			JSON.stringify({
				id: 'pill-only',
				apiVersion: 1,
				provides: 'status-pill',
				meta: { defaultSection: 'right' }
			})
		);
		await fs.writeFile(
			path.join(userRoot, 'pill-only', 'index.svelte'),
			`<script lang="ts">export let label = 'pill';</script><box><label text={label} /></box>\n`
		);

		// Single-file index.svelte without defaultSection -> surfaces.overlay
		await fs.mkdir(path.join(userRoot, 'overlay-only'), { recursive: true });
		await fs.writeFile(
			path.join(userRoot, 'overlay-only', 'manifest.json'),
			JSON.stringify({
				id: 'overlay-only',
				apiVersion: 1,
				provides: 'custom-overlay'
			})
		);
		await fs.writeFile(
			path.join(userRoot, 'overlay-only', 'index.svelte'),
			`<script lang="ts">let open = true;</script><box><label text={open ? 'yes' : 'no'} /></box>\n`
		);

		// Single-file index.svelte with <script module lang="ts"> exporting start()
		await fs.mkdir(path.join(systemRoot, 'scripted-svelte'), { recursive: true });
		await fs.writeFile(
			path.join(systemRoot, 'scripted-svelte', 'manifest.json'),
			JSON.stringify({
				id: 'scripted-svelte',
				apiVersion: 1,
				provides: 'scripted-cap'
			})
		);
		await fs.writeFile(
			path.join(systemRoot, 'scripted-svelte', 'index.svelte'),
			`<script module lang="ts">
	export function start(): string {
		return 'scripted-started';
	}
</script>
<box><label text="view" /></box>
`
		);

		const loader = new ModuleLoader({
			moduleRoots: [userRoot, systemRoot],
			compileExternalModule: async (moduleDir, id, bustCache) => {
				const out = await compileUserspaceModule({
					moduleId: id,
					moduleDir,
					cacheDir,
					forceRecompile: bustCache,
					loadCompiler: async () => svelteCompiler
				});
				return out.entryPath;
			}
		});

		const registered = loader.listRegisteredModules();
		assert.deepEqual(registered, ['overlay-only', 'pill-only', 'scripted-svelte', 'widget']);
		assert.equal(loader.hasModule('pill-only'), true);
		assert.equal(loader.hasModule('scripted-svelte'), true);

		const widgetCaps = loader.getCapabilityCandidates('widget');
		assert.equal(widgetCaps.length, 1);
		assert.equal(widgetCaps[0].priority, 200);
		assert.equal(widgetCaps[0].userPath, path.join(userRoot, 'widget', 'index.ts'));

		const widgetLoaded = await loader.loadModule('widget');
		assert.equal(widgetLoaded.source, 'user');
		assert.equal(widgetLoaded.def.start?.({}), 'user');

		const pillLoaded = await loader.loadModule('pill-only');
		assert.equal(pillLoaded.source, 'user');
		assert.equal(typeof pillLoaded.def.surfaces?.pill, 'function');
		const pillComp = await pillLoaded.def.surfaces.pill();
		assert.equal(typeof pillComp, 'function');

		const overlayLoaded = await loader.loadModule('overlay-only');
		assert.equal(overlayLoaded.source, 'user');
		assert.equal(typeof overlayLoaded.def.surfaces?.overlay, 'function');

		const scriptedLoaded = await loader.loadModule('scripted-svelte');
		assert.equal(scriptedLoaded.source, 'builtin');
		assert.equal(scriptedLoaded.def.start?.({}), 'scripted-started');
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('3. Real GJS (gjs -m) compiles and executes multi-file .svelte + .svelte.ts + .ts via dist/svelte-compiler.js', async (t) => {
	if (!hasGjs()) {
		t.skip('gjs binary not available in environment');
		return;
	}
	const compilerBundlePath = path.join(root, 'dist', 'svelte-compiler.js');
	if (!fsSync.existsSync(compilerBundlePath)) {
		t.skip('dist/svelte-compiler.js not built yet (run npm run build first)');
		return;
	}

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-gjs-runtime-comp-'));
	const polyfillsBundlePath = path.join(tmpDir, 'polyfills.mjs');
	const compilerWrapperPath = path.join(tmpDir, 'runtime-compiler.mjs');
	const svelteRtBundlePath = path.join(tmpDir, 'svelte-rt.mjs');
	const modDir = path.join(tmpDir, 'gjs-mod');
	const cacheDir = path.join(tmpDir, 'cache');
	const driverPath = path.join(tmpDir, 'driver.mjs');

	try {
		await esbuild.build({
			entryPoints: [path.join(root, 'src', 'gtk', 'runtime', 'polyfills.ts')],
			outfile: polyfillsBundlePath,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			mainFields: ['browser', 'module', 'main'],
			external: ['gi://*', 'system', 'cairo', 'gettext']
		});

		// Bundle real `runtime-compiler.ts` (including Gio/GLib createDefaultCompilerFs) for GJS
		await esbuild.build({
			entryPoints: [path.join(root, 'src', 'host', 'runtime-compiler.ts')],
			outfile: compilerWrapperPath,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			mainFields: ['browser', 'module', 'main'],
			external: ['gi://*', 'system', 'cairo', 'gettext', 'node:*']
		});

		// Bundle real Svelte 5 runtime modules so GJS tests authentic `$state`/`$derived` & reserved `if`/`await` exports
		await esbuild.build({
			stdin: {
				contents: `import * as svelteCore from 'svelte';
import * as svelteInternalClient from 'svelte/internal/client';
import * as svelteReactivity from 'svelte/reactivity';
import * as svelteStore from 'svelte/store';
export { svelteCore, svelteInternalClient, svelteReactivity, svelteStore };
`,
				resolveDir: root,
				loader: 'js'
			},
			outfile: svelteRtBundlePath,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			mainFields: ['browser', 'module', 'main'],
			conditions: ['browser', 'module', 'default']
		});

		// Write multi-file userspace drop-in module
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(
			path.join(modDir, 'manifest.json'),
			JSON.stringify({ id: 'gjs-mod', apiVersion: 1, provides: 'gjs-widget' })
		);
		await fs.writeFile(
			path.join(modDir, 'store.svelte.ts'),
			`export class BadgeState {
	value = $state<number>(5);
	tripled = $derived<number>(this.value * 3);
	add(n: number): number {
		this.value += n;
		return this.tripled;
	}
}
`
		);
		await fs.writeFile(
			path.join(modDir, 'Badge.svelte'),
			`<script lang="ts">
	export let text: string = 'badge';
</script>
<box class="badge"><label text={text} /></box>
<style>.badge label { color: #abcdef; }</style>
`
		);
		await fs.writeFile(
			path.join(modDir, 'index.ts'),
			`import Badge from './Badge.svelte';
import { BadgeState } from './store.svelte.ts';

export interface RunSummary {
	hasComponent: boolean;
	tripledValue: number;
}

export default {
	runCheck(): RunSummary {
		const st = new BadgeState();
		const tripledValue = st.add(2);
		return {
			hasComponent: typeof Badge === 'function',
			tripledValue
		};
	}
};
`
		);

		const driverSource = `
import GLib from 'gi://GLib';
import { installPolyfills } from ${JSON.stringify(pathToFileURL(polyfillsBundlePath).href)};
installPolyfills();

const svelteRt = await import(${JSON.stringify(pathToFileURL(svelteRtBundlePath).href)});
const { compileUserspaceModule } = await import(${JSON.stringify(pathToFileURL(compilerWrapperPath).href)});

const registeredCss = [];
globalThis.__SHELL_RUNTIME__ = {
	bridgeVersion: ${SHELL_RUNTIME_BRIDGE_VERSION},
	abiStamp: ${JSON.stringify(SHELL_RUNTIME_ABI_STAMP)},
	'svelte': svelteRt.svelteCore,
	'svelte/internal/client': svelteRt.svelteInternalClient,
	'svelte/reactivity': svelteRt.svelteReactivity,
	'svelte/store': svelteRt.svelteStore,
	'#gtk/renderer': { mockRenderer: true },
	'#gtk/css': {
		registerComponentCss(id, css) {
			registeredCss.push({ id, css });
		}
	},
	'#ui': {}
};

const compilerUrl = ${JSON.stringify(pathToFileURL(compilerBundlePath).href)};
let compilerLoads = 0;
const res1 = await compileUserspaceModule({
	moduleId: 'gjs-mod',
	moduleDir: ${JSON.stringify(modDir)},
	cacheDir: ${JSON.stringify(cacheDir)},
	loadCompiler: async () => {
		compilerLoads += 1;
		return await import(compilerUrl);
	}
});

if (!res1.compiled || res1.cached || compilerLoads !== 1) {
	throw new Error('Expected initial GJS compile to run once: ' + JSON.stringify({ res1, compilerLoads }));
}

const modUrl = GLib.filename_to_uri(res1.entryPath, null);
const loaded = await import(modUrl);
const summary = loaded.default.runCheck();

if (!summary.hasComponent || summary.tripledValue !== 21) {
	throw new Error('Unexpected GJS execution summary: ' + JSON.stringify(summary));
}
if (registeredCss.length !== 1 || registeredCss[0].id !== 'gjs-mod:Badge.svelte') {
	throw new Error('Expected CSS registration from compiled Badge.svelte: ' + JSON.stringify(registeredCss));
}
if (registeredCss[0].css.includes(':where(')) {
	throw new Error('CSS normalization failed in GJS: ' + registeredCss[0].css);
}

const res2 = await compileUserspaceModule({
	moduleId: 'gjs-mod',
	moduleDir: ${JSON.stringify(modDir)},
	cacheDir: ${JSON.stringify(cacheDir)},
	loadCompiler: async () => {
		throw new Error('loadCompiler must not execute on cached warm GJS boot');
	}
});
if (res2.compiled || !res2.cached) {
	throw new Error('Expected cache hit on second GJS call: ' + JSON.stringify(res2));
}

print('GJS_DROPIN_OK ' + JSON.stringify({ summary, cssCount: registeredCss.length, cached: res2.cached }));
`;
		await fs.writeFile(driverPath, driverSource);

		const res = spawnSync('gjs', ['-m', driverPath], {
			encoding: 'utf8',
			timeout: 30000
		});

		assert.equal(res.status, 0, `gjs -m exited ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
		assert.match(res.stdout, /GJS_DROPIN_OK/);
		assert.doesNotMatch(
			res.stderr,
			/(Gjs-CRITICAL|GLib-CRITICAL|Gtk-CRITICAL|WARNING \*\*:)/,
			`Unexpected GJS/GLib warnings or criticals:\n${res.stderr}`
		);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

async function collectMjsFiles(dir, out = []) {
	if (!fsSync.existsSync(dir)) return out;
	for (const ent of await fs.readdir(dir, { withFileTypes: true })) {
		const full = path.join(dir, ent.name);
		if (ent.isDirectory()) {
			await collectMjsFiles(full, out);
		} else if (ent.isFile() && ent.name.endsWith('.mjs')) {
			out.push(full);
		}
	}
	return out;
}

test('4. Representative stock modules staged in dist/modules/ fast-path prebuilt bundles and compile from source via compileUserspaceModule', async (t) => {
	const distModulesDir = path.join(root, 'dist', 'modules');
	if (!fsSync.existsSync(distModulesDir)) {
		t.skip('dist/modules/ not staged yet (run npm run build first)');
		return;
	}

	const sampleIds = [
		'clock',
		'battery',
		'panels',
		'audio',
		'launcher',
		'notifications',
		'calendar',
		'nl-planner',
		'logind-idle'
	];
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-stock-dropin-'));
	const cacheDir = path.join(tmpDir, 'cache');
	const srcDropinsDir = path.join(tmpDir, 'src-dropins');
	const rt = installMockRuntime();

	try {
		// Part A: pre-bundled dist/modules/<id>/index.mjs executes directly without invoking svelte-compiler
		for (const id of sampleIds) {
			const modDir = path.join(distModulesDir, id);
			assert.ok(fsSync.existsSync(modDir), `Missing staged stock module: ${modDir}`);
			const prebuiltPath = path.join(modDir, 'index.mjs');
			assert.ok(fsSync.existsSync(prebuiltPath), `Missing prebuilt index.mjs for ${id}`);
			const res = await compileUserspaceModule({
				moduleId: id,
				moduleDir: modDir,
				cacheDir,
				loadCompiler: async () => {
					throw new Error(`loadCompiler must not execute for prebuilt module ${id}`);
				}
			});
			assert.equal(res.compiled, false, `Expected prebuilt ${id} to bypass compilation`);
			assert.equal(res.cached, false, `Expected prebuilt ${id} to bypass runtime cache`);
			assert.equal(res.entryPath, prebuiltPath);
			const chk = spawnSync(process.execPath, ['--check', res.entryPath], { encoding: 'utf8' });
			assert.equal(chk.status, 0, `Syntax check failed for prebuilt ${res.entryPath}:\n${chk.stderr}`);
		}

		// Part B: stripping index.mjs exercises full runtime drop-in compilation from stock source
		for (const id of sampleIds) {
			const modDir = path.join(distModulesDir, id);
			const rawCopyDir = path.join(srcDropinsDir, id);
			await fs.cp(modDir, rawCopyDir, {
				recursive: true,
				filter: (src) => path.relative(modDir, src) !== 'index.mjs'
			});
			const res = await compileUserspaceModule({
				moduleId: id,
				moduleDir: rawCopyDir,
				cacheDir,
				loadCompiler: async () => svelteCompiler
			});
			assert.equal(res.compiled, true, `Expected unbuilt ${id} to compile cleanly`);
			assert.ok(fsSync.existsSync(res.entryPath), `Missing compiled entry for ${id}`);
		}

		assert.ok(
			fsSync.existsSync(path.join(cacheDir, 'panels', 'PanelsSurface.svelte.mjs')),
			'dynamic import("./PanelsSurface.svelte") inside exported object must compile'
		);
		assert.ok(
			fsSync.existsSync(path.join(cacheDir, 'panels', 'style.css.mjs')),
			'dynamic import("./style.css") inside exported object must compile'
		);
		const compiledPanelsEntry = await fs.readFile(path.join(cacheDir, 'panels', 'index.ts.mjs'), 'utf8');
		assert.ok(compiledPanelsEntry.includes('./PanelsSurface.svelte.mjs'));
		assert.ok(compiledPanelsEntry.includes('./style.css.mjs'));

		const mjsFiles = await collectMjsFiles(cacheDir);
		assert.ok(mjsFiles.length >= sampleIds.length);
		for (const file of mjsFiles) {
			const chk = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
			assert.equal(chk.status, 0, `Syntax check failed for ${file}:\n${chk.stderr}`);
		}
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('5. watchUserspaceModules debounces edits, hot-reloads active modules, and isolates syntax errors cleanly', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-watch-hotreload-'));
	const modRoot = path.join(tmpDir, 'modules');
	const modDir = path.join(modRoot, 'live-pill');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	await fs.mkdir(modDir, { recursive: true });
	await fs.writeFile(
		path.join(modDir, 'manifest.json'),
		JSON.stringify({ id: 'live-pill', apiVersion: HOST_API_VERSION })
	);
	const entryFile = path.join(modDir, 'index.ts');
	await fs.writeFile(
		entryFile,
		`import type { ModuleBehavior } from '#host';

export default {
	start(ctx) {
		ctx.registerIpc({ ver: () => 1 });
		return () => {};
	}
} satisfies ModuleBehavior;
`
	);

	const loader = new ModuleLoader({
		moduleRoots: [modRoot],
		compileExternalModule: async (dir, id, bustCache) => {
			const compiled = await compileUserspaceModule({
				moduleId: id,
				moduleDir: dir,
				cacheDir,
				forceRecompile: bustCache,
				loadCompiler: async () => svelteCompiler
			});
			return compiled.entryPath;
		}
	});

	const warnings = [];
	const cfg = parseHostConfig({
		mode: 'minimal',
		modules: { 'live-pill': true }
	}).config;
	const host = new ShellHost({
		config: cfg,
		loader,
		onWarn: (msg) => warnings.push(msg),
		onError: () => {}
	});

	const listenersByDir = new Map();
	let watcher;
	try {
		await host.start();
		const resV1 = await host.ipc.dispatch({ target: 'live-pill', method: 'ver', args: [] });
		assert.equal(resV1.ok, true);
		assert.equal(resV1.result, 1);

		watcher = watchUserspaceModules({
			host,
			roots: [modRoot],
			debounceMs: 25,
			onWarn: (msg) => warnings.push(msg),
			watchDir: (dirPath, onChange) => {
				listenersByDir.set(dirPath, onChange);
				return () => {
					listenersByDir.delete(dirPath);
				};
			}
		});

		assert.ok(listenersByDir.has(modRoot));
		assert.ok(listenersByDir.has(modDir));

		// Trigger live reload to version 2
		const reloadedPromise = new Promise((resolve) => {
			const off = host.on('host:module-reloaded', (ev) => {
				if (ev.id === 'live-pill') {
					off();
					resolve(ev);
				}
			});
		});

		await fs.writeFile(
			entryFile,
			`export default {
	start(ctx) {
		ctx.registerIpc({ ver: () => 2 });
		return () => {};
	}
};
`
		);
		const future1 = new Date(Date.now() + 2000);
		await fs.utimes(entryFile, future1, future1);
		listenersByDir.get(modDir)('index.ts', 'changed');
		const reloadedEv = await reloadedPromise;
		assert.equal(reloadedEv.id, 'live-pill');

		const resV2 = await host.ipc.dispatch({ target: 'live-pill', method: 'ver', args: [] });
		assert.equal(resV2.ok, true);
		assert.equal(resV2.result, 2);

		// Inject invalid syntax -> must emit host:module-reload-error and an error toast without crashing host
		const errPromise = new Promise((resolve) => {
			const off = host.on('host:module-reload-error', (ev) => {
				if (ev.moduleId === 'live-pill') {
					off();
					resolve(ev);
				}
			});
		});
		const errToastPromise = new Promise((resolve) => {
			const off = host.on('toast', (payload) => {
				if (payload?.id === 'module-reload:live-pill' && payload?.level === 'error') {
					off();
					resolve(payload);
				}
			});
		});

		await fs.writeFile(entryFile, 'export default {{{ invalid syntax :::\n');
		const future2 = new Date(Date.now() + 4000);
		await fs.utimes(entryFile, future2, future2);
		listenersByDir.get(modDir)('index.ts', 'changed');

		const [reloadErr, errToast] = await Promise.all([errPromise, errToastPromise]);
		assert.equal(reloadErr.moduleId, 'live-pill');
		assert.ok(typeof reloadErr.error === 'string' && reloadErr.error.length > 0);
		assert.equal(errToast.danger, true);
		assert.equal(errToast.title, 'Hot-reload failed: live-pill');
		assert.ok(typeof errToast.body === 'string' && errToast.body.length > 0);
		assert.equal(host.running, true);

		// Fix syntax -> must auto-recover cleanly to v3 and emit a recovery success toast
		const recoverPromise = new Promise((resolve) => {
			const off = host.on('host:module-reloaded', (ev) => {
				if (ev.id === 'live-pill') {
					off();
					resolve(ev);
				}
			});
		});
		const recoverToastPromise = new Promise((resolve) => {
			const off = host.on('toast', (payload) => {
				if (payload?.id === 'module-reload:live-pill' && payload?.level === 'success') {
					off();
					resolve(payload);
				}
			});
		});

		await fs.writeFile(
			entryFile,
			`export default {
	start(ctx) {
		ctx.registerIpc({ ver: () => 3 });
		return () => {};
	}
};
`
		);
		const future3 = new Date(Date.now() + 6000);
		await fs.utimes(entryFile, future3, future3);
		listenersByDir.get(modDir)('index.ts', 'changed');

		const [recoveredEv, recoverToast] = await Promise.all([recoverPromise, recoverToastPromise]);
		assert.equal(recoveredEv.id, 'live-pill');
		assert.equal(recoverToast.title, 'Hot-reloaded: live-pill');

		const resV3 = await host.ipc.dispatch({ target: 'live-pill', method: 'ver', args: [] });
		assert.equal(resV3.ok, true);
		assert.equal(resV3.result, 3);
	} finally {
		watcher?.dispose();
		await host.stop();
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('6. Userspace module CLI (new, add, doctor, remove) manages drop-in modules cleanly in isolated XDG roots', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-mod-cli-'));
	const homeDir = path.join(tmpDir, 'home');
	const cfgHome = path.join(tmpDir, 'config');
	const dataHome = path.join(tmpDir, 'data');
	const cacheHome = path.join(tmpDir, 'cache');
	const extSrc = path.join(tmpDir, 'external-mod');

	const savedEnv = {
		HOME: process.env.HOME,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		XDG_DATA_HOME: process.env.XDG_DATA_HOME,
		XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
		XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
		SHELL_IPC_SOCK: process.env.SHELL_IPC_SOCK
	};
	process.env.HOME = homeDir;
	process.env.XDG_CONFIG_HOME = cfgHome;
	process.env.XDG_DATA_HOME = dataHome;
	process.env.XDG_CACHE_HOME = cacheHome;
	process.env.XDG_RUNTIME_DIR = path.join(tmpDir, 'runtime');
	delete process.env.SHELL_IPC_SOCK;

	try {
		await fs.mkdir(homeDir, { recursive: true });

		// 1. `new` (default multi-file & --single-file)
		const created = await cmdModuleNew(['my-pill']);
		assert.equal(created.id, 'my-pill');
		assert.ok(fsSync.existsSync(path.join(cfgHome, 'shell', 'modules', 'my-pill', 'manifest.json')));
		assert.ok(fsSync.existsSync(path.join(cfgHome, 'shell', 'modules', 'my-pill', 'index.ts')));
		assert.ok(fsSync.existsSync(path.join(cfgHome, 'shell', 'modules', 'my-pill', 'Pill.svelte')));

		const createdSingle = await cmdModuleNew(['mini-pill', '--single-file']);
		assert.equal(createdSingle.singleFile, true);
		assert.ok(fsSync.existsSync(path.join(cfgHome, 'shell', 'modules', 'mini-pill', 'index.svelte')));

		// 2. `add` from local directory
		await fs.mkdir(extSrc, { recursive: true });
		await fs.writeFile(
			path.join(extSrc, 'manifest.json'),
			JSON.stringify({ id: 'ext-mod', apiVersion: 1 })
		);
		await fs.writeFile(
			path.join(extSrc, 'index.svelte'),
			'<box><label text="external" /></box>\n'
		);
		const added = await cmdModuleAdd([extSrc]);
		assert.equal(added.id, 'ext-mod');
		assert.equal(added.destDir, path.join(dataHome, 'sauce', 'modules', 'ext-mod'));
		assert.ok(fsSync.existsSync(path.join(added.destDir, 'index.svelte')));

		await assert.rejects(() => cmdModuleAdd([extSrc]), /already exists/i);
		const forced = await cmdModuleAdd([extSrc, '--force']);
		assert.equal(forced.id, 'ext-mod');

		// 3. `doctor` healthy check + banned `#gtk` leak detection
		const docHealthy = await cmdModuleDoctor(['my-pill', '--json']);
		assert.equal(docHealthy.ok, true);
		assert.equal(docHealthy.modules[0].entrypoint, 'index.ts');

		await fs.writeFile(
			path.join(cfgHome, 'shell', 'modules', 'mini-pill', 'index.svelte'),
			`<script lang="ts">import { setup } from '#gtk'; void setup;</script><box />\n`
		);
		const docLeaky = await cmdModuleDoctor(['mini-pill', '--json']);
		assert.equal(docLeaky.ok, false);
		assert.equal(docLeaky.unhealthy, 1);
		assert.match(docLeaky.modules[0].issues.join('\n'), /Banned GTK\/GI usage/);

		// 4. `remove` deletes module & clears cache
		const fakeCache = path.join(cacheHome, 'sauce', 'compiled-modules', 'ext-mod');
		await fs.mkdir(fakeCache, { recursive: true });
		await fs.writeFile(path.join(fakeCache, '.meta.json'), '{}');

		await cmdModuleRemove(['my-pill']);
		assert.equal(fsSync.existsSync(path.join(cfgHome, 'shell', 'modules', 'my-pill')), false);

		await cmdModuleRemove(['ext-mod']);
		assert.equal(fsSync.existsSync(path.join(dataHome, 'sauce', 'modules', 'ext-mod')), false);
		assert.equal(fsSync.existsSync(fakeCache), false);
	} finally {
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('7. safeRemoveController sets propagation phase NONE immediately and defers remove_controller via GLib.idle_add', async () => {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { safeRemoveController } from './src/gtk/runtime/signal-scope.ts';
				export { registerGINamespace, resetGINamespaces } from './src/gtk/runtime/gi.ts';
			`,
			resolveDir: root,
			loader: 'ts'
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`
	);
	const { safeRemoveController, registerGINamespace, resetGINamespaces } = mod;

	try {
		// 1. Deferred idle path when GLib.idle_add is present
		const queued = [];
		registerGINamespace('GLib', {
			PRIORITY_DEFAULT_IDLE: 200,
			SOURCE_REMOVE: false,
			idle_add(prio, cb) {
				queued.push({ prio, cb });
				return queued.length;
			}
		});
		registerGINamespace('Gtk', {
			PropagationPhase: { NONE: 0, BUBBLE: 2 }
		});

		const calls = [];
		const widget = {
			remove_controller(c) {
				calls.push(c);
			}
		};
		const ctrl = {
			phase: 2,
			owner: widget,
			set_propagation_phase(p) {
				this.phase = p;
			},
			get_widget() {
				return this.owner;
			}
		};

		safeRemoveController(widget, ctrl);
		// Propagation phase becomes NONE synchronously, removal is deferred to idle callback
		assert.equal(ctrl.phase, 0);
		assert.equal(calls.length, 0);
		assert.equal(queued.length, 1);
		assert.equal(queued[0].prio, 200);

		// Flush idle callback -> removes controller and returns false (SOURCE_REMOVE)
		const keep = queued[0].cb();
		assert.equal(keep, false);
		assert.equal(calls.length, 1);
		assert.equal(calls[0], ctrl);

		// 2. Skips removal if controller was already detached or moved to another widget
		const otherCtrl = {
			phase: 2,
			set_propagation_phase(p) {
				this.phase = p;
			},
			get_widget() {
				return {};
			}
		};
		safeRemoveController(widget, otherCtrl);
		assert.equal(otherCtrl.phase, 0);
		assert.equal(queued.length, 2);
		assert.equal(queued[1].cb(), false);
		assert.equal(calls.length, 1);

		// 3. Synchronous fallback in headless Node when GLib.idle_add is unavailable
		resetGINamespaces();
		registerGINamespace('GLib', null);
		registerGINamespace('Gtk', null);
		const nodeCtrl = {
			phase: 2,
			set_propagation_phase(p) {
				this.phase = p;
			},
			get_widget() {
				return widget;
			}
		};
		safeRemoveController(widget, nodeCtrl);
		assert.equal(nodeCtrl.phase, 0);
		assert.equal(calls.length, 2);
		assert.equal(calls[1], nodeCtrl);
	} finally {
		resetGINamespaces();
	}
});

test('8. SAUCE_MODULES_DIR / SHELL_MODULES_DIR env parsing and 1-level grouped module discovery & hot-reload', async () => {
	const rt = installMockRuntime();
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-grouped-mod-'));
	const modRoot = path.join(tmpDir, 'src-modules');
	const cacheDir = path.join(tmpDir, 'cache');
	const groupDir = path.join(modRoot, 'applets');
	const appletDir = path.join(groupDir, 'demo-applet');

	const prevSauce = process.env.SAUCE_MODULES_DIR;
	const prevShell = process.env.SHELL_MODULES_DIR;
	const prevHome = process.env.HOME;

	try {
		process.env.HOME = tmpDir;
		process.env.SAUCE_MODULES_DIR = `${modRoot}:~/extra-mods:/tmp//dup/../dup`;
		process.env.SHELL_MODULES_DIR = `~/extra-mods:${modRoot}/fallback`;

		const parsedRoots = getEnvModuleRoots();
		assert.deepEqual(parsedRoots, [
			modRoot,
			path.join(tmpDir, 'extra-mods'),
			'/tmp/dup',
			`${modRoot}/fallback`
		]);

		await fs.mkdir(appletDir, { recursive: true });
		await fs.writeFile(
			path.join(appletDir, 'manifest.json'),
			JSON.stringify({
				id: 'demo-applet-id',
				apiVersion: HOST_API_VERSION,
				provides: ['demo:widget'],
				priority: 42
			})
		);
		const entryFile = path.join(appletDir, 'index.ts');
		await fs.writeFile(
			entryFile,
			`export default {
	start(ctx) {
		ctx.registerIpc({ ver: () => 1 });
		return () => {};
	}
};
`
		);

		const loader = new ModuleLoader({
			moduleRoots: [modRoot],
			compileExternalModule: async (dir, id, bustCache) => {
				const compiled = await compileUserspaceModule({
					moduleId: id,
					moduleDir: dir,
					cacheDir,
					forceRecompile: bustCache,
					loadCompiler: async () => svelteCompiler
				});
				return compiled.entryPath;
			}
		});

		assert.ok(loader.listRegisteredModules().includes('demo-applet-id'));
		assert.equal(loader.hasModule('demo-applet-id'), true);
		assert.equal(loader.hasModule('demo-applet'), true);

		const caps = loader.getCapabilityCandidates('demo:widget');
		assert.equal(caps.length, 1);
		assert.equal(caps[0].id, 'demo-applet-id');
		assert.equal(caps[0].priority, 42);

		const cfg = parseHostConfig({
			mode: 'minimal',
			modules: { 'demo-applet-id': true }
		}).config;
		const host = new ShellHost({ config: cfg, loader, onWarn: () => {}, onError: () => {} });

		const listenersByDir = new Map();
		let watcher;
		try {
			await host.start();
			const v1 = await host.ipc.dispatch({ target: 'demo-applet-id', method: 'ver', args: [] });
			assert.equal(v1.ok, true);
			assert.equal(v1.result, 1);

			watcher = watchUserspaceModules({
				host,
				roots: [modRoot],
				debounceMs: 25,
				watchDir: (dirPath, onChange) => {
					listenersByDir.set(dirPath, onChange);
					return () => listenersByDir.delete(dirPath);
				}
			});

			assert.ok(listenersByDir.has(modRoot));
			assert.ok(listenersByDir.has(groupDir));
			assert.ok(listenersByDir.has(appletDir));

			const reloaded = new Promise((resolve) => {
				const off = host.on('host:module-reloaded', (ev) => {
					if (ev.id === 'demo-applet-id') {
						off();
						resolve(ev);
					}
				});
			});

			await fs.writeFile(
				entryFile,
				`export default {
	start(ctx) {
		ctx.registerIpc({ ver: () => 2 });
		return () => {};
	}
};
`
			);
			const future = new Date(Date.now() + 2000);
			await fs.utimes(entryFile, future, future);
			listenersByDir.get(appletDir)('index.ts', 'changed');

			await reloaded;
			const v2 = await host.ipc.dispatch({ target: 'demo-applet-id', method: 'ver', args: [] });
			assert.equal(v2.ok, true);
			assert.equal(v2.result, 2);
		} finally {
			watcher?.dispose();
			await host.stop();
		}
	} finally {
		if (prevSauce === undefined) delete process.env.SAUCE_MODULES_DIR;
		else process.env.SAUCE_MODULES_DIR = prevSauce;
		if (prevShell === undefined) delete process.env.SHELL_MODULES_DIR;
		else process.env.SHELL_MODULES_DIR = prevShell;
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('9. Concurrent parallel compiles during bridgeSig invalidation never race on _bridge/ and self-heal on cache hit', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-hmr-bridge-'));
	const cacheDir = path.join(tmpDir, 'cache');
	const bridgeDir = path.join(cacheDir, '_bridge');
	const rt = installMockRuntime();

	try {
		await fs.mkdir(bridgeDir, { recursive: true });
		await fs.writeFile(path.join(cacheDir, '.bridge-sig'), 'stale-signature\n', 'utf8');
		await fs.writeFile(
			path.join(bridgeDir, '__gtk__renderer.mjs'),
			'export const __stale = true;\n',
			'utf8'
		);

		const modDirs = [];
		for (let i = 0; i < 10; i++) {
			const dir = path.join(tmpDir, `mod-${i}`);
			modDirs.push({ id: `mod-${i}`, dir });
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(
				path.join(dir, 'helper.ts'),
				`export const tag = 'mod-${i}';\n`
			);
			await fs.writeFile(
				path.join(dir, 'index.ts'),
				`import { mockRenderer } from '#gtk/renderer';
import { tag } from './helper.ts';
export default {
	start(ctx) {
		ctx.registerIpc({ who: () => tag + ':' + String(Boolean(mockRenderer)) });
	}
};
`
			);
		}

		const results = await Promise.all(
			modDirs.map((m) =>
				compileUserspaceModule({
					moduleId: m.id,
					moduleDir: m.dir,
					cacheDir,
					loadCompiler: async () => svelteCompiler
				})
			)
		);

		for (const res of results) {
			assert.equal(res.compiled, true);
			const check = spawnSync(process.execPath, ['--check', res.entryPath], { encoding: 'utf8' });
			assert.equal(check.status, 0, `Entry check failed for ${res.entryPath}: ${check.stderr}`);
		}

		const bridgeRendererPath = path.join(bridgeDir, '__gtk__renderer.mjs');
		assert.equal(fsSync.existsSync(bridgeRendererPath), true);
		const bridgeCheck = spawnSync(process.execPath, ['--check', bridgeRendererPath], {
			encoding: 'utf8'
		});
		assert.equal(bridgeCheck.status, 0, `Bridge check failed: ${bridgeCheck.stderr}`);

		// Delete a bridge shim behind the cache and confirm a warm cache hit self-heals it without invoking compiler
		await fs.unlink(bridgeRendererPath);
		assert.equal(fsSync.existsSync(bridgeRendererPath), false);

		const warm = await compileUserspaceModule({
			moduleId: 'mod-0',
			moduleDir: modDirs[0].dir,
			cacheDir,
			loadCompiler: async () => {
				throw new Error('Warm cache hit should not re-run Svelte compiler');
			}
		});
		assert.equal(warm.cached, true);
		assert.equal(fsSync.existsSync(bridgeRendererPath), true, 'Warm cache hit must self-heal _bridge shims');
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('10. Transactional compile keeps disk cache and live module intact on TS syntax error, bad JSON, or missing relative import', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-hmr-tx-'));
	const modRoot = path.join(tmpDir, 'modules');
	const modDir = path.join(modRoot, 'tx-mod');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	try {
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(
			path.join(modDir, 'manifest.json'),
			JSON.stringify({ id: 'tx-mod', apiVersion: HOST_API_VERSION })
		);
		const writeWorking = async (ver, label) => {
			await fs.writeFile(path.join(modDir, 'data.json'), JSON.stringify({ label }));
			await fs.writeFile(path.join(modDir, 'helper.ts'), `export const ver = ${ver};\n`);
			await fs.writeFile(
				path.join(modDir, 'index.ts'),
				`import data from './data.json';
import { ver } from './helper.ts';
export default {
	start(ctx) {
		ctx.registerIpc({
			ver: () => ver,
			label: () => data.label
		});
	}
};
`
			);
			const t = new Date(Date.now() + ver * 2000);
			await fs.utimes(path.join(modDir, 'data.json'), t, t);
			await fs.utimes(path.join(modDir, 'helper.ts'), t, t);
			await fs.utimes(path.join(modDir, 'index.ts'), t, t);
		};

		await writeWorking(1, 'v1');

		const loader = new ModuleLoader({
			moduleRoots: [modRoot],
			compileExternalModule: async (dir, id, bustCache) => {
				const compiled = await compileUserspaceModule({
					moduleId: id,
					moduleDir: dir,
					cacheDir,
					forceRecompile: bustCache,
					loadCompiler: async () => svelteCompiler
				});
				return `${pathToFileURL(compiled.entryPath).href}?v=${encodeURIComponent(
					compiled.importToken ?? compiled.fingerprint
				)}`;
			}
		});
		const cfg = parseHostConfig({ mode: 'minimal', modules: { 'tx-mod': true } }).config;
		const host = new ShellHost({ config: cfg, loader, onWarn: () => {}, onError: () => {} });

		try {
			await host.start();
			await writeWorking(2, 'v2');
			await host.reloadModule('tx-mod');
			const v2 = await host.ipc.dispatch({ target: 'tx-mod', method: 'ver', args: [] });
			const l2 = await host.ipc.dispatch({ target: 'tx-mod', method: 'label', args: [] });
			assert.equal(v2.result, 2);
			assert.equal(l2.result, 'v2');

			const cachedIndexPath = path.join(cacheDir, 'tx-mod', 'index.ts.mjs');
			const prevCachedContent = await fs.readFile(cachedIndexPath, 'utf8');

			// (a) Syntax error mid-edit
			await fs.writeFile(path.join(modDir, 'index.ts'), 'export default { start( { broken ???\n');
			await fs.utimes(path.join(modDir, 'index.ts'), new Date(Date.now() + 8000), new Date(Date.now() + 8000));
			await assert.rejects(() => host.reloadModule('tx-mod'));
			assert.equal(
				(await host.ipc.dispatch({ target: 'tx-mod', method: 'ver', args: [] })).result,
				2
			);
			assert.equal(await fs.readFile(cachedIndexPath, 'utf8'), prevCachedContent);

			// (b) Invalid JSON
			await writeWorking(2, 'v2');
			await fs.writeFile(path.join(modDir, 'data.json'), '{ invalid json ');
			await fs.utimes(path.join(modDir, 'data.json'), new Date(Date.now() + 10000), new Date(Date.now() + 10000));
			await assert.rejects(() => host.reloadModule('tx-mod'));
			assert.equal(
				(await host.ipc.dispatch({ target: 'tx-mod', method: 'label', args: [] })).result,
				'v2'
			);
			assert.equal(await fs.readFile(cachedIndexPath, 'utf8'), prevCachedContent);

			// (c) Unresolved relative import
			await writeWorking(2, 'v2');
			await fs.writeFile(
				path.join(modDir, 'index.ts'),
				`import './missing-file.ts';\nexport default { start() {} };\n`
			);
			await fs.utimes(path.join(modDir, 'index.ts'), new Date(Date.now() + 12000), new Date(Date.now() + 12000));
			await assert.rejects(() => host.reloadModule('tx-mod'), /Unresolved local import/);
			assert.equal(
				(await host.ipc.dispatch({ target: 'tx-mod', method: 'ver', args: [] })).result,
				2
			);
			assert.equal(await fs.readFile(cachedIndexPath, 'utf8'), prevCachedContent);

			// Fix and verify clean recovery to v3
			await writeWorking(3, 'v3');
			await host.reloadModule('tx-mod');
			assert.equal(
				(await host.ipc.dispatch({ target: 'tx-mod', method: 'ver', args: [] })).result,
				3
			);
			assert.equal(
				(await host.ipc.dispatch({ target: 'tx-mod', method: 'label', args: [] })).result,
				'v3'
			);
		} finally {
			await host.stop();
		}
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('11. ShellHost.reloadModule rolls back automatically to previous working instance when new start() throws', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-hmr-rb-'));
	const modRoot = path.join(tmpDir, 'modules');
	const modDir = path.join(modRoot, 'rb-mod');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	try {
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(
			path.join(modDir, 'manifest.json'),
			JSON.stringify({ id: 'rb-mod', apiVersion: HOST_API_VERSION, provides: 'rb:cap' })
		);
		await fs.writeFile(
			path.join(modDir, 'index.ts'),
			`export default {
	start(ctx) {
		ctx.provide('rb:cap', { ok: true });
		ctx.registerIpc({ ver: () => 1 });
	}
};
`
		);

		const loader = new ModuleLoader({
			moduleRoots: [modRoot],
			compileExternalModule: async (dir, id, bustCache) => {
				const compiled = await compileUserspaceModule({
					moduleId: id,
					moduleDir: dir,
					cacheDir,
					forceRecompile: bustCache,
					loadCompiler: async () => svelteCompiler
				});
				return `${pathToFileURL(compiled.entryPath).href}?v=${encodeURIComponent(
					compiled.importToken ?? compiled.fingerprint
				)}`;
			}
		});
		const cfg = parseHostConfig({ mode: 'minimal', modules: { 'rb-mod': true } }).config;
		const warnings = [];
		const reloadEvents = [];
		const host = new ShellHost({
			config: cfg,
			loader,
			onWarn: (msg) => warnings.push(msg),
			onError: () => {}
		});
		host.on('host:module-reloaded', (ev) => reloadEvents.push(ev.id));

		try {
			await host.start();
			assert.equal(host.registry.has('rb:cap'), true);
			assert.equal((await host.ipc.dispatch({ target: 'rb-mod', method: 'ver', args: [] })).result, 1);

			// Synchronous throw inside start()
			await fs.writeFile(
				path.join(modDir, 'index.ts'),
				`export default {
	start() {
		throw new Error('sync boom');
	}
};
`
			);
			await fs.utimes(path.join(modDir, 'index.ts'), new Date(Date.now() + 3000), new Date(Date.now() + 3000));
			await assert.rejects(() => host.reloadModule('rb-mod'), /sync boom/);

			assert.equal(host.registry.has('rb:cap'), true, 'Rollback must restore provided capability');
			assert.equal(
				(await host.ipc.dispatch({ target: 'rb-mod', method: 'ver', args: [] })).result,
				1,
				'Rollback must keep v1 IPC responding'
			);
			assert.equal(host.getFailedModules().length, 0);
			assert.ok(reloadEvents.includes('rb-mod'));
			assert.ok(warnings.some((w) => w.includes('rolled back')));

			// Asynchronous rejection inside start()
			await fs.writeFile(
				path.join(modDir, 'index.ts'),
				`export default {
	async start() {
		await Promise.resolve();
		throw new Error('async boom');
	}
};
`
			);
			await fs.utimes(path.join(modDir, 'index.ts'), new Date(Date.now() + 6000), new Date(Date.now() + 6000));
			await assert.rejects(() => host.reloadModule('rb-mod'), /async boom/);
			assert.equal(host.registry.has('rb:cap'), true);
			assert.equal(
				(await host.ipc.dispatch({ target: 'rb-mod', method: 'ver', args: [] })).result,
				1
			);
		} finally {
			await host.stop();
		}
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('12. forceRecompile mints distinct importToken and rewrites sub-module ?v= query even with identical mtime and size', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-hmr-token-'));
	const modDir = path.join(tmpDir, 'token-mod');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	try {
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(path.join(modDir, 'sub.ts'), 'export const val = 42;\n');
		await fs.writeFile(
			path.join(modDir, 'index.ts'),
			"import { val } from './sub.ts';\nexport default { start: () => val };\n"
		);

		const res1 = await compileUserspaceModule({
			moduleId: 'token-mod',
			moduleDir: modDir,
			cacheDir,
			loadCompiler: async () => svelteCompiler
		});
		const code1 = await fs.readFile(res1.entryPath, 'utf8');

		const res2 = await compileUserspaceModule({
			moduleId: 'token-mod',
			moduleDir: modDir,
			cacheDir,
			forceRecompile: true,
			loadCompiler: async () => svelteCompiler
		});
		const code2 = await fs.readFile(res2.entryPath, 'utf8');

		assert.equal(res2.compiled, true);
		assert.ok(res1.importToken && res2.importToken);
		assert.notEqual(res1.importToken, res2.importToken);
		assert.ok(code1.includes(`?v=${res1.importToken}`));
		assert.ok(code2.includes(`?v=${res2.importToken}`));
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('13. watchUserspaceModules cleans up deleted subtrees, detects pre-populated new subdirs, ignores temp probes, and attaches deferred roots', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-hmr-watch-'));
	const modRoot = path.join(tmpDir, 'mods');
	const modDir = path.join(modRoot, 'watch-mod');
	const deferredRoot = path.join(tmpDir, 'deferred-mods');
	const reloads = [];
	const listenersByDir = new Map();

	try {
		await fs.mkdir(modDir, { recursive: true });
		await fs.writeFile(
			path.join(modDir, 'manifest.json'),
			JSON.stringify({ id: 'watch-mod', apiVersion: HOST_API_VERSION })
		);
		await fs.writeFile(path.join(modDir, 'index.ts'), 'export default { start() {} };\n');

		const mockHost = {
			config: { modules: { 'watch-mod': true, 'later-mod': true } },
			getActiveModule: () => undefined,
			isModuleProtected: () => false,
			enableModule: async (id) => {
				reloads.push(id);
				return {};
			},
			reloadModule: async (id) => {
				reloads.push(id);
				return {};
			},
			emit: () => {}
		};

		const watcher = watchUserspaceModules({
			host: mockHost,
			roots: [modRoot, deferredRoot],
			debounceMs: 15,
			watchDir: (dirPath, onChange) => {
				listenersByDir.set(dirPath, onChange);
				return () => listenersByDir.delete(dirPath);
			}
		});

		try {
			assert.equal(listenersByDir.has(modDir), true);
			assert.equal(listenersByDir.has(tmpDir), true, 'Parent of non-existent deferredRoot should be watched');

			// Editor temp probes must NOT trigger reload
			for (const tmpName of ['4913', '.#index.ts', 'index.ts.part', 'foo.tmp']) {
				listenersByDir.get(modDir)(tmpName, 'changed');
			}
			await new Promise((r) => setTimeout(r, 45));
			assert.equal(reloads.length, 0, 'Editor temp probes should not schedule reloads');

			// Subdir created with source file already inside before CREATED event fires
			const subDir = path.join(modDir, 'components');
			await fs.mkdir(subDir, { recursive: true });
			await fs.writeFile(path.join(subDir, 'Tile.svelte'), '<box />\n');
			listenersByDir.get(modDir)('components', 'created');
			await new Promise((r) => setTimeout(r, 45));
			assert.equal(listenersByDir.has(subDir), true, 'New subdir watcher should attach');
			assert.ok(reloads.includes('watch-mod'), 'Pre-populated new subdir should trigger reload');

			// Deleted subdir disposes subtree watchers cleanly
			await fs.rm(subDir, { recursive: true, force: true });
			listenersByDir.get(modDir)('components', 'deleted');
			assert.equal(listenersByDir.has(subDir), false, 'Deleted subdir watcher must be disposed');

			// Deferred root created later attaches watcher and detects created drop-in module
			const laterModDir = path.join(deferredRoot, 'later-mod');
			await fs.mkdir(laterModDir, { recursive: true });
			await fs.writeFile(
				path.join(laterModDir, 'manifest.json'),
				JSON.stringify({ id: 'later-mod', apiVersion: HOST_API_VERSION })
			);
			await fs.writeFile(path.join(laterModDir, 'index.ts'), 'export default { start() {} };\n');
			reloads.length = 0;
			listenersByDir.get(tmpDir)(path.basename(deferredRoot), 'created');
			await new Promise((r) => setTimeout(r, 45));
			assert.equal(listenersByDir.has(tmpDir), false, 'Parent watcher should dispose once deferredRoot attaches');
			assert.equal(listenersByDir.has(deferredRoot), true);
			assert.equal(listenersByDir.has(laterModDir), true);
			assert.ok(reloads.includes('later-mod'));
		} finally {
			watcher.dispose();
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('14. Deleting a watched userspace module dir automatically disables it and unregisters IPC when no fallback exists', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-watch-remove-'));
	const modRoot = path.join(tmpDir, 'modules');
	const flatDir = path.join(modRoot, 'removable-mod');
	const groupDir = path.join(modRoot, 'applets');
	const groupedDir = path.join(groupDir, 'grouped-removable');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	try {
		await fs.mkdir(flatDir, { recursive: true });
		await fs.writeFile(
			path.join(flatDir, 'manifest.json'),
			JSON.stringify({ id: 'removable-mod', apiVersion: HOST_API_VERSION })
		);
		await fs.writeFile(
			path.join(flatDir, 'index.ts'),
			`export default {
	start(ctx) {
		ctx.registerIpc({ ping: () => 'pong-flat' });
		return () => {};
	}
};
`
		);

		await fs.mkdir(groupedDir, { recursive: true });
		await fs.writeFile(
			path.join(groupedDir, 'manifest.json'),
			JSON.stringify({ id: 'grouped-removable', apiVersion: HOST_API_VERSION })
		);
		await fs.writeFile(
			path.join(groupedDir, 'index.ts'),
			`export default {
	start(ctx) {
		ctx.registerIpc({ ping: () => 'pong-grouped' });
		return () => {};
	}
};
`
		);

		const loader = new ModuleLoader({
			moduleRoots: [modRoot],
			compileExternalModule: async (dir, id, bustCache) => {
				const compiled = await compileUserspaceModule({
					moduleId: id,
					moduleDir: dir,
					cacheDir,
					forceRecompile: bustCache,
					loadCompiler: async () => svelteCompiler
				});
				return `${pathToFileURL(compiled.entryPath).href}?v=${encodeURIComponent(
					compiled.importToken ?? compiled.fingerprint
				)}`;
			}
		});

		const cfg = parseHostConfig({
			mode: 'minimal',
			modules: { 'removable-mod': true, 'grouped-removable': true }
		}).config;
		const host = new ShellHost({ config: cfg, loader, onWarn: () => {}, onError: () => {} });
		const disabledEvents = [];
		host.on('host:module-disabled', (ev) => disabledEvents.push(ev.id));

		const listenersByDir = new Map();
		let watcher;
		try {
			await host.start();
			assert.equal(host.ipc.hasTarget('removable-mod'), true);
			assert.equal(host.ipc.hasTarget('grouped-removable'), true);

			watcher = watchUserspaceModules({
				host,
				roots: [modRoot],
				debounceMs: 15,
				watchDir: (dirPath, onChange) => {
					listenersByDir.set(dirPath, onChange);
					return () => listenersByDir.delete(dirPath);
				}
			});

			const waitDisabled = (id) =>
				new Promise((resolve) => {
					const off = host.on('host:module-disabled', (ev) => {
						if (ev.id === id) {
							off();
							resolve(ev);
						}
					});
				});

			// Delete flat userspace module directory
			const flatDisabledP = waitDisabled('removable-mod');
			await fs.rm(flatDir, { recursive: true, force: true });
			listenersByDir.get(modRoot)('removable-mod', 'deleted');
			assert.equal(listenersByDir.has(flatDir), false, 'Deleted flat module watcher must dispose immediately');
			await flatDisabledP;

			assert.equal(host.getActiveModule('removable-mod'), undefined);
			assert.equal(host.ipc.hasTarget('removable-mod'), false);
			assert.equal(host.config.modules['removable-mod']?.enabled, false);
			assert.equal(host.hasModule('removable-mod'), false);

			// Delete grouped userspace module directory
			const groupedDisabledP = waitDisabled('grouped-removable');
			await fs.rm(groupedDir, { recursive: true, force: true });
			listenersByDir.get(groupDir)('grouped-removable', 'deleted');
			assert.equal(listenersByDir.has(groupedDir), false, 'Deleted grouped module watcher must dispose immediately');
			await groupedDisabledP;

			assert.equal(host.getActiveModule('grouped-removable'), undefined);
			assert.equal(host.ipc.hasTarget('grouped-removable'), false);
			assert.equal(host.config.modules['grouped-removable']?.enabled, false);
			assert.deepEqual(disabledEvents, ['removable-mod', 'grouped-removable']);
		} finally {
			watcher?.dispose();
			await host.stop();
		}
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('15. Deleting a userspace override when a fallback exists calls reloadModule to revert cleanly', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-watch-fallback-'));
	const userRoot = path.join(tmpDir, 'user-modules');
	const userModDir = path.join(userRoot, 'overridable');
	const cacheDir = path.join(tmpDir, 'cache');
	const rt = installMockRuntime();

	try {
		await fs.mkdir(userModDir, { recursive: true });
		await fs.writeFile(
			path.join(userModDir, 'manifest.json'),
			JSON.stringify({ id: 'overridable', apiVersion: HOST_API_VERSION })
		);
		await fs.writeFile(
			path.join(userModDir, 'index.ts'),
			`export default {
	start(ctx) {
		ctx.registerIpc({ origin: () => 'user-override' });
		return () => {};
	}
};
`
		);

		const loader = new ModuleLoader({
			moduleRoots: [userRoot],
			compileExternalModule: async (dir, id, bustCache) => {
				const compiled = await compileUserspaceModule({
					moduleId: id,
					moduleDir: dir,
					cacheDir,
					forceRecompile: bustCache,
					loadCompiler: async () => svelteCompiler
				});
				return `${pathToFileURL(compiled.entryPath).href}?v=${encodeURIComponent(
					compiled.importToken ?? compiled.fingerprint
				)}`;
			}
		});
		loader.registerModule('overridable', {
			manifest: { id: 'overridable', apiVersion: HOST_API_VERSION },
			load: async () => ({
				start(ctx) {
					ctx.registerIpc({ origin: () => 'builtin-fallback' });
				}
			})
		});

		const cfg = parseHostConfig({
			mode: 'minimal',
			modules: { overridable: true }
		}).config;
		const host = new ShellHost({ config: cfg, loader, onWarn: () => {}, onError: () => {} });
		const disabled = [];
		host.on('host:module-disabled', (ev) => disabled.push(ev.id));

		const listenersByDir = new Map();
		let watcher;
		try {
			await host.start();
			const before = await host.ipc.dispatch({ target: 'overridable', method: 'origin', args: [] });
			assert.equal(before.ok, true);
			assert.equal(before.result, 'user-override');

			watcher = watchUserspaceModules({
				host,
				roots: [userRoot],
				debounceMs: 15,
				watchDir: (dirPath, onChange) => {
					listenersByDir.set(dirPath, onChange);
					return () => listenersByDir.delete(dirPath);
				}
			});

			const reloadedPromise = new Promise((resolve) => {
				const off = host.on('host:module-reloaded', (ev) => {
					if (ev.id === 'overridable') {
						off();
						resolve(ev);
					}
				});
			});

			await fs.rm(userModDir, { recursive: true, force: true });
			listenersByDir.get(userRoot)('overridable', 'deleted');
			await reloadedPromise;

			const after = await host.ipc.dispatch({ target: 'overridable', method: 'origin', args: [] });
			assert.equal(after.ok, true);
			assert.equal(after.result, 'builtin-fallback');
			assert.equal(disabled.length, 0);
			assert.equal(host.config.modules.overridable?.enabled, true);
		} finally {
			watcher?.dispose();
			await host.stop();
		}
	} finally {
		rt.restore();
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});

test('16. cmdModuleRemove updates settings.json and notifies running daemon when no fallback remains', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-cli-remove-settings-'));
	const homeDir = path.join(tmpDir, 'home');
	const cfgHome = path.join(tmpDir, 'config');
	const dataHome = path.join(tmpDir, 'data');
	const cacheHome = path.join(tmpDir, 'cache');
	const rtDir = path.join(tmpDir, 'runtime');
	const shellCfgDir = path.join(cfgHome, 'shell');
	const settingsPath = path.join(shellCfgDir, 'settings.json');
	const sockPath = path.join(rtDir, 'shell.sock');

	const savedEnv = {
		HOME: process.env.HOME,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		XDG_DATA_HOME: process.env.XDG_DATA_HOME,
		XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
		XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
		SHELL_IPC_SOCK: process.env.SHELL_IPC_SOCK
	};
	process.env.HOME = homeDir;
	process.env.XDG_CONFIG_HOME = cfgHome;
	process.env.XDG_DATA_HOME = dataHome;
	process.env.XDG_CACHE_HOME = cacheHome;
	process.env.XDG_RUNTIME_DIR = rtDir;
	delete process.env.SHELL_IPC_SOCK;

	const receivedIpc = [];
	let server;
	try {
		await fs.mkdir(homeDir, { recursive: true });
		await fs.mkdir(rtDir, { recursive: true });

		// Spin up a lightweight Unix socket server to capture best-effort daemon notification
		server = net.createServer((conn) => {
			let buf = '';
			conn.on('data', (chunk) => {
				buf += chunk.toString('utf8');
				const nl = buf.indexOf('\n');
				if (nl >= 0) {
					const msg = JSON.parse(buf.slice(0, nl));
					receivedIpc.push(msg);
					conn.end(`${JSON.stringify({ ok: true, result: { ok: true } })}\n`);
				}
			});
		});
		await new Promise((resolve) => server.listen(sockPath, resolve));

		await cmdModuleNew(['custom-mod']);
		await cmdModuleNew(['fallback-mod']);
		// Place a second copy of fallback-mod in userDataModules
		const fallbackDataDir = path.join(dataHome, 'sauce', 'modules', 'fallback-mod');
		await fs.cp(path.join(shellCfgDir, 'modules', 'fallback-mod'), fallbackDataDir, { recursive: true });

		await fs.writeFile(
			settingsPath,
			JSON.stringify(
				{
					schemaVersion: 1,
					mode: 'desktop',
					modules: {
						'custom-mod': { enabled: true, options: { foo: 'bar' } },
						'fallback-mod': { enabled: true, options: {} },
						clock: { enabled: true, options: {} }
					}
				},
				null,
				2
			)
		);

		// 1. Removing custom-mod (no copy left) notifies daemon host.disable AND removes from settings.json
		await cmdModuleRemove(['custom-mod']);
		const afterCustom = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
		assert.equal(Object.hasOwn(afterCustom.modules, 'custom-mod'), false);
		assert.equal(afterCustom.modules.clock?.enabled, true);
		assert.deepEqual(receivedIpc[0], { target: 'host', fn: 'disable', args: ['custom-mod'] });

		// 2. Removing userConfig copy of fallback-mod when dataDir copy still exists notifies host.reload & keeps settings.json
		await cmdModuleRemove(['fallback-mod']);
		const afterFallback = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
		assert.equal(afterFallback.modules['fallback-mod']?.enabled, true);
		assert.deepEqual(receivedIpc[1], { target: 'host', fn: 'reload', args: ['fallback-mod'] });
	} finally {
		if (server) {
			await new Promise((resolve) => server.close(resolve));
		}
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
