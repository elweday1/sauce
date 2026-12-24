import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadTestBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					compileThemeManifestCss,
					compileThemeManifestLayers,
					resolveThemeAxes
				} from './src/host/theme-compiler.ts';
				export { HostCssLoader, HOST_CSS_PRIORITY } from './src/host/css-loader.ts';
				export {
					DevHudProfiler,
					computeFrameStats,
					parseStatmRssMb,
					parseProcStatTicks
				} from './src/modules/dev-hud/profiler.svelte.ts';
			`,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__theme_split_dev_hud_test_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['browser', 'module', 'main'],
		conditions: ['browser'],
		write: false,
		plugins: [
			{
				name: 'theme-split-dev-hud-harness',
				setup(build) {
					build.onResolve({ filter: /^#sys\/fs$/ }, () => ({
						path: '#sys/fs',
						namespace: 'stub-fs'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-fs' }, () => ({
						contents: `
							export async function readText(p) {
								if (p === '/proc/self/statm') return '102400 25600 4096 0 0 0 0';
								if (p === '/proc/self/stat') return '1234 (gjs) S 1 1 1 0 -1 4194304 0 0 0 0 50 10 0 0';
								return '';
							}
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#host$/ }, () => ({
						path: '#host',
						namespace: 'stub-host'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-host' }, () => ({
						contents: 'export const HOST_API_VERSION = 1;',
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
						`,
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

	const dataUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(dataUrl);
}

const mod = await loadTestBundle();

test('compileThemeManifestLayers splits :root tokens from structural rules and skips structure re-apply on color swaps', () => {
	const axes = mod.resolveThemeAxes({
		id: 'test-glass',
		name: 'Test Glass',
		shape: { morph: true, corner: 'rounded', radius: 24 },
		icons: { family: 'rounded', weight: 400, fill: 'filled' }
	});

	const palA = {
		bg: '#0d0f14',
		surface: '#161922',
		card: '#1d2230',
		fg: '#f4f4f6',
		muted: '#9aa4b2',
		primary: '#f59e0b',
		onPrimary: '#111111',
		primaryContainer: '#3f2e10',
		secondary: '#38bdf8',
		border: '#2d3345',
		error: '#ef4444',
		warning: '#f59e0b',
		info: '#38bdf8'
	};
	const palB = {
		...palA,
		primary: '#10b981',
		primaryContainer: '#0f3f2c',
		secondary: '#60a5fa'
	};

	const layersA = mod.compileThemeManifestLayers(axes, palA, false);
	const layersB = mod.compileThemeManifestLayers(axes, palB, false);
	const combinedA = mod.compileThemeManifestCss(axes, palA, false);

	assert.equal(`${layersA.varsCss}${layersA.structureCss}`, combinedA);
	assert.ok(layersA.varsCss.includes('--shell-primary: #f59e0b;'));
	assert.ok(!layersA.varsCss.includes('.mat-icon'));
	assert.ok(layersA.structureCss.includes('.mat-icon'));
	assert.ok(!layersA.structureCss.includes('--shell-primary:'));
	assert.equal(layersA.structureCss, layersB.structureCss);
	assert.notEqual(layersA.varsCss, layersB.varsCss);

	const applyCounts = new Map();
	const appliedPriority = new Map();
	const loader = new mod.HostCssLoader({
		backend: {
			applyCss(layerId, _css, priority) {
				applyCounts.set(layerId, (applyCounts.get(layerId) ?? 0) + 1);
				appliedPriority.set(layerId, priority);
			},
			removeCss() {}
		}
	});

	loader.setManifestThemeLayers(layersA.structureCss, layersA.varsCss);
	loader.setManifestThemeLayers(layersB.structureCss, layersB.varsCss);

	assert.equal(applyCounts.get('theme:manifest:structure'), 1);
	assert.equal(applyCounts.get('theme:manifest:vars'), 2);
	assert.ok(
		appliedPriority.get('theme:manifest:structure') < appliedPriority.get('theme:manifest:vars')
	);
});

test('DevHudProfiler computes frame stats, parses /proc files, tracks live bus events, and stays 0 Hz when closed', async () => {
	const emptyStats = mod.computeFrameStats([]);
	assert.equal(emptyStats.fps, 0);
	assert.equal(emptyStats.jankCount, 0);

	const stats = mod.computeFrameStats([10, 10, 25, 10]);
	assert.equal(stats.avgMs, 13.8);
	assert.equal(stats.maxMs, 25);
	assert.equal(stats.jankCount, 1);
	assert.ok(stats.fps >= 70 && stats.fps <= 75);

	assert.equal(mod.parseStatmRssMb('102400 25600 4096 0 0 0 0', 4096), 100);
	assert.equal(mod.parseProcStatTicks('123 (gjs) S 1 1 1 0 -1 4194304 0 0 0 0 50 10 0 0'), 60);

	let nowMs = 1_000_000;
	const listeners = new Map();
	const mockCtx = {
		id: 'dev-hud',
		on(topic, fn) {
			let set = listeners.get(topic);
			if (!set) {
				set = new Set();
				listeners.set(topic, set);
			}
			// Simulate synchronous retained replay for wm:windows (must NOT be counted as live emission)
			if (topic === 'wm:windows') {
				fn({ windows: [] }, { onUpdate: () => () => {} });
			}
			set.add(fn);
			return () => {
				set.delete(fn);
				if (set.size === 0) listeners.delete(topic);
			};
		}
	};

	const profiler = new mod.DevHudProfiler(mockCtx, { nowFn: () => nowMs });
	try {
		// Closed -> 0 Hz: no listeners, frame/event recording ignored
		profiler.recordFrame(16);
		profiler.recordEvent('wm:windows');
		assert.equal(profiler.open, false);
		assert.equal(profiler.frameTimesMs.length, 0);
		assert.equal(listeners.size, 0);

		profiler.show();
		assert.equal(profiler.open, true);
		assert.ok(listeners.size > 0);
		await profiler.sampleProc();
		assert.equal(profiler.rssMb, 100);
		// Synchronous replay of wm:windows during subscribe should not pollute initial window
		assert.equal(profiler.eventsPerSec, 0);

		// Emit live events over 2 seconds
		const wmListeners = listeners.get('wm:windows');
		const mediaListeners = listeners.get('media:updated');
		for (const fn of wmListeners) fn({ windows: [1] });
		for (const fn of wmListeners) fn({ windows: [2] });
		for (const fn of mediaListeners) fn({});
		profiler.recordFrame(8.3);
		profiler.recordFrame(24.5);

		nowMs += 2000;
		profiler.flushWindow(nowMs);
		assert.equal(profiler.eventsPerSec, 1.5);
		assert.equal(profiler.topTopics[0]?.topic, 'wm:windows');
		assert.equal(profiler.topTopics[0]?.count, 2);
		assert.equal(profiler.frameStats.jankCount, 1);

		// Hide returns cleanly to 0 Hz with all event listeners detached
		profiler.hide();
		assert.equal(profiler.open, false);
		assert.equal(listeners.size, 0);
	} finally {
		profiler.stop();
	}
});
