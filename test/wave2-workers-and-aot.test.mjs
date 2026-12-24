import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

import {
	SauceCoreWorkerHost,
	resolveModuleWorkerEntry
} from '../src/host/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const SAMPLE_PNG_B64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=';

async function loadSvelteModuleBundle(entryCode, options = {}) {
	const result = await esbuild.build({
		stdin: {
			contents: entryCode,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__wave2_test_entry__.svelte.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['browser', 'module', 'main'],
		conditions: ['browser'],
		write: false,
		plugins: [
			{
				name: 'wave2-svelte-test-harness',
				setup(build) {
					build.onResolve({ filter: /\.(svelte|css)$/ }, (args) => ({
						path: args.path,
						namespace: 'stub-surface'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-surface' }, () => ({
						contents: 'export default {};',
						loader: 'js'
					}));

					build.onResolve(
						{ filter: /^#sys\/(fs|process|desktop|dbus|socket|storage|dialog|types)$/ },
						(args) => ({
							path: path.join(root, `src/sys/${args.path.slice('#sys/'.length)}.ts`)
						})
					);

					build.onResolve({ filter: /^#host\/(state-store|native|env|types)$/ }, (args) => ({
						path: path.join(root, `src/host/${args.path.slice('#host/'.length)}.ts`)
					}));

					build.onResolve({ filter: /^#host$/ }, () => ({
						path: '#host',
						namespace: 'stub-host'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-host' }, () => ({
						resolveDir: root,
						contents: `
							export { defineSettings, live, owned } from './src/host/settings.ts';
							export const HOST_API_VERSION = 1;
						`,
						loader: 'js'
					}));

					if (options.stubUi !== false) {
						build.onResolve({ filter: /^#ui$/ }, () => ({
							path: path.join(root, 'src/ui/index.ts')
						}));
					}

					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						contents: `
							export function getGI() { return null; }
							export async function execAsync() { return { ok: false, code: 1, stdout: '', stderr: '' }; }
							export function isGjsEnvironment() { return false; }
							export function announce() {}
							export function copyToClipboard() {}
							export const desktopStyle = { reducedMotion: false, highContrast: false };
							export function getApp() { return null; }
							export function getMonitors() { return []; }
							export function isReducedMotion() { return false; }
							export class MonitorQuery {}
							export async function readClipboardText() { return null; }
							export function watchClipboard() { return () => {}; }
							export function getStateDir() { return ${JSON.stringify(options.stateDir ?? '/tmp')}; }
							export function getCacheDir() { return ${JSON.stringify(options.stateDir ?? '/tmp')}; }
							export function getConfigDir() { return ${JSON.stringify(options.stateDir ?? '/tmp')}; }
							export function getDataDir() { return ${JSON.stringify(options.stateDir ?? '/tmp')}; }
							export class JsonStore {
								constructor(opts) { this.current = opts.defaults; }
								set(v) { this.current = v; }
								destroy() {}
							}
							export class KeyringStore {}
							export async function writeJsonAtomicAsync() { return true; }
							export function createSchemaStore(_id, def = {}) { return { load: () => def, save() {} }; }
							export class SignalScope { connect() {} add() {} timeout() { return () => {}; } dispose() {} }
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

	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

async function startHttpFixtureServer(handler) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	return {
		baseUrl,
		close: () => new Promise((resolve) => server.close(() => resolve()))
	};
}

async function waitFor(predicate, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error('Timed out waiting for condition');
}

test('1. Worker manifests declare runtime="worker" and compiled worker.mjs artifacts exist', () => {
	for (const [id, relDir] of [
		['weather', 'src/modules/applets/weather'],
		['media', 'src/modules/media'],
		['browser', 'src/modules/browser'],
		['software-depot', 'src/modules/software-depot'],
		['launcher', 'src/modules/launcher']
	]) {
		const manifest = JSON.parse(fs.readFileSync(path.join(root, relDir, 'manifest.json'), 'utf8'));
		assert.equal(manifest.id, id);
		assert.equal(manifest.runtime, 'worker', `${id} manifest must declare runtime="worker"`);

		const entry = resolveModuleWorkerEntry(id, path.join(root, relDir), path.join(root, 'dist'));
		assert.equal(
			entry,
			path.join(root, 'dist', 'modules', id, 'worker.mjs'),
			`Expected compiled worker bundle for ${id}`
		);
		assert.equal(fs.existsSync(entry), true, `Missing compiled worker bundle: ${entry}`);
	}
});

test('2. createWorkerStateMirror: $state.raw identity preservation, lazy 0 Hz lifecycle, and worker:ready auto-resync', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-mirror-test-'));
	const driverPath = path.join(tmpDir, 'driver.svelte.ts');
	const mirrorPath = path.join(root, 'src', 'ui', 'lib', 'worker-mirror.svelte.ts');

	fs.writeFileSync(
		driverPath,
		`
		import { flushSync } from 'svelte';
		import { createWorkerStateMirror } from ${JSON.stringify(mirrorPath)};

		export function createMirrorHarness(options: any) {
			return createWorkerStateMirror(options);
		}

		export function observeMirror(mirror: any, onChange: (val: any) => void) {
			const stop = $effect.root(() => {
				$effect(() => {
					onChange(mirror.value);
				});
			});
			flushSync();
			return () => {
				stop();
				flushSync();
			};
		}
		`,
		'utf8'
	);

	try {
		const built = await esbuild.build({
			entryPoints: [driverPath],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			mainFields: ['browser', 'module', 'main'],
			conditions: ['browser'],
			nodePaths: [path.join(root, 'node_modules')],
			write: false,
			plugins: [
				{
					name: 'mirror-test-plugin',
					setup(build) {
						build.onResolve({ filter: /^#host$/ }, () => ({
							path: '#host',
							namespace: 'stub-host'
						}));
						build.onLoad({ filter: /.*/, namespace: 'stub-host' }, () => ({
							contents: 'export const HOST_API_VERSION = 1;',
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

		let subscribeCount = 0;
		let unsubscribeCount = 0;
		let onSubscribeCalls = 0;
		let onUnsubscribeCalls = 0;
		let fetchCalls = 0;
		const workerListeners = new Set();
		const readyListeners = new Set();

		const initialObj = { seq: 0, items: ['init'] };
		const firstFetchObj = { seq: 1, items: ['fetched-1', 'big-payload'] };
		const pushedObj = { seq: 2, items: ['pushed-2'] };
		const resyncObj = { seq: 3, items: ['resynced-3'] };
		let fetchReply = firstFetchObj;

		const mockWorker = {
			running: true,
			async call(service, method) {
				assert.equal(service, 'demo-worker');
				assert.equal(method, 'getState');
				fetchCalls += 1;
				return fetchReply;
			},
			subscribe(service, cb) {
				assert.equal(service, 'demo-worker');
				subscribeCount += 1;
				workerListeners.add(cb);
				return () => {
					workerListeners.delete(cb);
					unsubscribeCount += 1;
				};
			}
		};

		const eventBus = {
			on(topic, cb) {
				assert.equal(topic, 'worker:ready');
				readyListeners.add(cb);
				return () => {
					readyListeners.delete(cb);
				};
			}
		};

		const mirror = mod.createMirrorHarness({
			worker: mockWorker,
			service: 'demo-worker',
			initial: initialObj,
			fetchInitial: 'getState',
			eventBus,
			onSubscribe: () => {
				onSubscribeCalls += 1;
			},
			onUnsubscribe: () => {
				onUnsubscribeCalls += 1;
			}
		});

		// Before any reactive observer attaches: 0 subscriptions, 0 fetches, exact initial identity
		assert.equal(mirror.value, initialObj);
		assert.equal(util.types.isProxy(mirror.value), false);
		assert.equal(mirror.subscribed, false);
		assert.equal(subscribeCount, 0);
		assert.equal(fetchCalls, 0);
		assert.equal(readyListeners.size, 0);

		const observed = [];
		const stopObserve = mod.observeMirror(mirror, (val) => {
			observed.push(val);
		});

		// Subscribed lazily on first active reactive read
		assert.equal(mirror.subscribed, true);
		assert.equal(subscribeCount, 1);
		assert.equal(onSubscribeCalls, 1);
		assert.equal(readyListeners.size, 1);

		await waitFor(() => fetchCalls === 1 && observed.at(-1) === firstFetchObj);
		assert.equal(mirror.value, firstFetchObj);
		assert.equal(util.types.isProxy(mirror.value), false);
		assert.equal(util.types.isProxy(mirror.value.items), false);
		assert.equal(mirror.loading, false);
		assert.equal(mirror.error, null);

		// Worker push event updates $state.raw without Proxy wrapping
		for (const cb of workerListeners) {
			cb({ topic: 'state', payload: pushedObj });
		}
		await waitFor(() => observed.at(-1) === pushedObj);
		assert.equal(mirror.value, pushedObj);
		assert.equal(util.types.isProxy(mirror.value), false);

		// worker:ready triggers automatic fetchInitial() resync
		fetchReply = resyncObj;
		for (const cb of readyListeners) {
			cb({ pid: 999, crashCount: 1 });
		}
		await waitFor(() => fetchCalls === 2 && observed.at(-1) === resyncObj);
		assert.equal(mirror.value, resyncObj);

		// Disposing all reactive observers drops cleanly back to 0 Hz
		stopObserve();
		await new Promise((r) => queueMicrotask(r));
		await new Promise((r) => setTimeout(r, 10));

		assert.equal(mirror.subscribed, false);
		assert.equal(unsubscribeCount, 1);
		assert.equal(onUnsubscribeCalls, 1);
		assert.equal(workerListeners.size, 0);
		assert.equal(readyListeners.size, 0);

		// Local mutation preserves exact object identity even while idle
		const localObj = { seq: 4, items: ['local'] };
		mirror.setLocal(localObj);
		assert.equal(mirror.value, localObj);
		assert.equal(util.types.isProxy(mirror.value), false);
		assert.equal(fetchCalls, 2);

		mirror.destroy();
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('3. Weather, Media, and Browser compiled workers execute inside SauceCoreWorkerHost', async (t) => {
	const distDir = path.join(root, 'dist');
	const coreScriptPath = path.join(distDir, 'sauce-core.mjs');
	assert.equal(fs.existsSync(coreScriptPath), true, 'dist/sauce-core.mjs must be built first');

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-wave2-workers-'));
	t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

	const pngBytes = Buffer.from(SAMPLE_PNG_B64, 'base64');
	const bigPayload = 'x'.repeat(600 * 1024);

	const srv = await startHttpFixtureServer((req, res) => {
		const url = req.url ?? '/';
		if (url.startsWith('/geo')) {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ results: [{ latitude: 48.8566, longitude: 2.3522, name: 'Paris' }] }));
			return;
		}
		if (url.startsWith('/forecast-big')) {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(bigPayload);
			return;
		}
		if (url.startsWith('/forecast')) {
			const future = new Date(Date.now() + 2 * 3600_000);
			const pad = (n) => String(n).padStart(2, '0');
			const nowHour = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(future.getHours())}:00`;
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					timezone: 'Europe/London',
					current: {
						temperature_2m: 18.4,
						relative_humidity_2m: 62,
						apparent_temperature: 17.8,
						is_day: 1,
						weather_code: 2,
						wind_speed_10m: 14.2
					},
					hourly: {
						time: [nowHour],
						temperature_2m: [18.4],
						weather_code: [2],
						precipitation_probability: [15]
					},
					daily: {
						time: ['2026-12-17', '2026-12-18'],
						temperature_2m_max: [19.2, 16.4],
						temperature_2m_min: [11.1, 9.8],
						weather_code: [2, 61],
						sunrise: ['2026-12-17T08:01', '2026-12-18T08:02'],
						sunset: ['2026-12-17T15:52', '2026-12-18T15:52'],
						uv_index_max: [1.4, 1.1],
						precipitation_probability_max: [20, 75]
					}
				})
			);
			return;
		}
		if (url.startsWith('/betterlyrics')) {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(
				JSON.stringify({
					ttml:
						'<tt><head><metadata><ttm:agent type="person" xml:id="v1"/></metadata></head><body><div>' +
						'<p begin="00:05.000" end="00:09.000" ttm:agent="v1"><span begin="00:05.000" end="00:07.000">Starlight</span> <span begin="00:07.000" end="00:09.000">city</span></p>' +
						'</div></body></tt>'
				})
			);
			return;
		}
		if (url.startsWith('/lyricsplus') || url.startsWith('/lrclib')) {
			res.writeHead(404);
			res.end('{}');
			return;
		}
		if (url.startsWith('/favicon.png') || url.startsWith('/manifest.png')) {
			res.writeHead(200, { 'Content-Type': 'image/png' });
			res.end(pngBytes);
			return;
		}
		res.writeHead(404);
		res.end();
	});
	t.after(() => srv.close());

	const workerHost = new SauceCoreWorkerHost({ distDir, coreScriptPath });
	t.after(() => workerHost.stop());

	const weatherEntry = resolveModuleWorkerEntry(
		'weather',
		path.join(root, 'src/modules/applets/weather'),
		distDir
	);
	const mediaEntry = resolveModuleWorkerEntry('media', path.join(root, 'src/modules/media'), distDir);
	const browserEntry = resolveModuleWorkerEntry('browser', path.join(root, 'src/modules/browser'), distDir);

	assert.equal(await workerHost.loadModule('weather', weatherEntry), true);
	assert.equal(await workerHost.loadModule('media', mediaEntry), true);
	assert.equal(await workerHost.loadModule('browser', browserEntry), true);

	// --- Weather worker ---
	const directWeather = await workerHost.call('weather', 'fetchWeather', {
		lat: 51.5072,
		lon: -0.1276,
		city: 'London',
		forecastBaseUrl: `${srv.baseUrl}/forecast`
	});
	assert.equal(directWeather.location, 'London');
	assert.equal(directWeather.tempC, 18);
	assert.equal(directWeather.condition, 'Partly Cloudy');
	assert.equal(directWeather.daily.length, 2);
	assert.equal(directWeather.hourly.length, 1);

	const geocodedWeather = await workerHost.call('weather', 'fetchWeather', {
		city: 'Paris',
		geocodingBaseUrl: `${srv.baseUrl}/geo`,
		forecastBaseUrl: `${srv.baseUrl}/forecast`
	});
	assert.equal(geocodedWeather.location, 'Paris');
	assert.equal(geocodedWeather.tempC, 18);

	await assert.rejects(
		() =>
			workerHost.call('weather', 'fetchWeather', {
				lat: 51.5,
				lon: -0.1,
				forecastBaseUrl: `${srv.baseUrl}/forecast-big`
			}),
		/exceeded 524288 bytes/
	);

	// --- Media lyrics worker ---
	const audioPath = path.join(tmpDir, 'track.flac');
	fs.writeFileSync(audioPath, 'audio');
	fs.writeFileSync(
		path.join(tmpDir, 'track.lrc'),
		'[00:01.00]<00:01.00>Sidecar <00:01.50>line\n',
		'utf8'
	);
	const sidecarRes = await workerHost.call('media', 'fetchLyrics', {
		title: 'Local Track',
		artist: 'Local Artist',
		fileUrl: `file://${audioPath}`,
		durationSec: 120
	});
	assert.equal(sidecarRes.found, true);
	assert.equal(sidecarRes.source, 'sidecar');
	assert.equal(sidecarRes.syncKind, 'word');

	const lyricsCacheDir = path.join(tmpDir, 'lyrics-cache');
	const lyricsStateDir = path.join(tmpDir, 'lyrics-state');
	const remoteLyrics = await workerHost.call('media', 'fetchLyrics', {
		title: 'Starlight City',
		artist: 'Synth Wave',
		durationSec: 180,
		cacheDir: lyricsCacheDir,
		stateDir: lyricsStateDir,
		endpoints: {
			betterlyrics: `${srv.baseUrl}/betterlyrics`,
			lyricsplus: `${srv.baseUrl}/lyricsplus`,
			lrclib: `${srv.baseUrl}/lrclib`
		}
	});
	assert.equal(remoteLyrics.found, true);
	assert.equal(remoteLyrics.source, 'betterlyrics');
	assert.equal(remoteLyrics.syncKind, 'word');
	assert.equal(remoteLyrics.groups[0].parts[0].x, 'Starlight city');

	// Verify cached result serves cleanly even with offline/404 endpoints
	const cachedLyrics = await workerHost.call('media', 'fetchLyrics', {
		title: 'Starlight City',
		artist: 'Synth Wave',
		durationSec: 180,
		cacheDir: lyricsCacheDir,
		stateDir: lyricsStateDir,
		endpoints: {
			betterlyrics: `${srv.baseUrl}/missing`,
			lyricsplus: `${srv.baseUrl}/missing`,
			lrclib: `${srv.baseUrl}/missing`
		}
	});
	assert.equal(cachedLyrics.found, true);
	assert.equal(cachedLyrics.source, 'betterlyrics');

	// --- Browser assets worker ---
	const browserEvents = [];
	const unsubBrowser = workerHost.subscribe('browser', (msg) => {
		browserEvents.push(msg);
	});
	t.after(() => unsubBrowser());

	const browserCacheDir = path.join(tmpDir, 'browser-cache');
	const favRes = await workerHost.call('browser', 'ensureFavicon', {
		favUrl: `${srv.baseUrl}/favicon.png`,
		pageUrl: 'https://example.org/watch',
		title: 'Example Watch',
		cacheDir: browserCacheDir
	});
	assert.ok(favRes.path && fs.existsSync(favRes.path));
	assert.ok(favRes.uri?.startsWith('file://'));

	const artRes = await workerHost.call('browser', 'ensureArt', {
		artUrl: `data:image/png;base64,${SAMPLE_PNG_B64}`,
		cacheDir: browserCacheDir,
		fetchEnabled: false
	});
	assert.ok(artRes.path && fs.existsSync(artRes.path));
	assert.ok(artRes.uri?.startsWith('file://'));

	const manifestRes = await workerHost.call('browser', 'ensureManifestIcon', {
		iconUrl: `${srv.baseUrl}/manifest.png`,
		cacheDir: browserCacheDir
	});
	assert.ok(manifestRes.path && fs.existsSync(manifestRes.path));

	await waitFor(() => browserEvents.filter((e) => e.topic === 'assets:ready').length >= 3);
	assert.ok(browserEvents.some((e) => e.topic === 'assets:ready' && e.payload.kind === 'favicon'));
	assert.ok(browserEvents.some((e) => e.topic === 'assets:ready' && e.payload.kind === 'art'));
	assert.ok(browserEvents.some((e) => e.topic === 'assets:ready' && e.payload.kind === 'manifest'));

	const missingFav = await workerHost.call('browser', 'ensureFavicon', {
		favUrl: `${srv.baseUrl}/does-not-exist.png`,
		pageUrl: 'https://missing.example',
		cacheDir: browserCacheDir
	});
	assert.equal(missingFav.path, null);
	const cleared = await workerHost.call('browser', 'clearFailed', 'missing.example');
	assert.equal(cleared.cleared, 1);
});

test('4. WeatherAppletStore and MediaLyricsStore delegate to ctx.worker when running and preserve $state.raw', async (t) => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sauce-wave2-stores-'));
	t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

	const mod = await loadSvelteModuleBundle(
		`
		export { WeatherAppletStore } from './src/modules/applets/weather/weather-store.svelte.ts';
		export { MediaLyricsStore } from './src/modules/media/lyrics-state.svelte.ts';
		`,
		{ stateDir: tmpDir }
	);

	const workerCalls = [];
	const mockSnap = {
		tempC: 21,
		feelsLikeC: 20,
		humidity: 50,
		windKmh: 10,
		uvIndex: 3,
		precipProb: 0,
		sunrise: '06:30',
		sunset: '19:45',
		condition: 'Clear',
		iconName: 'clear_day',
		location: 'Worker City',
		hourly: [{ hourLabel: 'Now', tempC: 21, iconName: 'clear_day' }],
		daily: [{ dayLabel: 'Today', lowC: 15, highC: 23, iconName: 'clear_day' }],
		fetchedAtMs: Date.now()
	};
	const mockLyrics = {
		found: true,
		instrumental: false,
		source: 'betterlyrics',
		syncKind: 'word',
		attributionName: 'BetterLyrics',
		groups: [{ t: 1, e: 3, x: 'Line one', parts: [] }],
		plainLines: ['Line one'],
		durationSec: 120
	};

	const mockWorker = {
		running: true,
		async call(service, method, ...args) {
			workerCalls.push({ service, method, args });
			if (service === 'weather' && method === 'fetchWeather') return mockSnap;
			if (service === 'media' && method === 'fetchLyrics') return mockLyrics;
			throw new Error(`Unexpected call ${service}.${method}`);
		}
	};

	const weatherStore = new mod.WeatherAppletStore();
	t.after(() => weatherStore.dispose());
	weatherStore.start({
		config: { lat: 35.68, lon: 139.76, city: 'Tokyo' },
		getLocation: () => undefined,
		getSession: () => undefined,
		getNetwork: () => ({ online: true, wifi: { metered: false }, ethernet: { metered: false } }),
		worker: mockWorker
	});

	await waitFor(() => weatherStore.status === 'ready');
	assert.equal(weatherStore.snapshot, mockSnap);
	assert.equal(util.types.isProxy(weatherStore.snapshot), false);
	assert.equal(util.types.isProxy(weatherStore.snapshot.hourly), false);
	assert.equal(util.types.isProxy(weatherStore.snapshot.daily), false);
	assert.ok(workerCalls.some((c) => c.service === 'weather' && c.method === 'fetchWeather'));

	const lyricsStore = new mod.MediaLyricsStore();
	t.after(() => lyricsStore.dispose());
	lyricsStore.setWorker(mockWorker);
	lyricsStore.ensureLoaded({
		title: 'Worker Song',
		artist: 'Worker Artist',
		album: 'Worker Album',
		durationSec: 120
	});

	await waitFor(() => lyricsStore.status === 'ready');
	assert.equal(lyricsStore.groups, mockLyrics.groups);
	assert.equal(util.types.isProxy(lyricsStore.groups), false);
	assert.equal(util.types.isProxy(lyricsStore.plainLines), false);
	assert.ok(workerCalls.some((c) => c.service === 'media' && c.method === 'fetchLyrics'));
});
