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

async function loadTestBundle(stateDir) {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export {
					createUnifiedLauncher,
					fuzzyScore,
					looksLikeNavigableUrl,
					parseBrowserSearchScope
				} from './src/modules/launcher/unified.svelte.ts';
				export {
					launcherModule,
					getLauncherState,
					subscribeLauncherState,
					openLauncher,
					closeLauncher
				} from './src/modules/launcher/index.ts';
				export {
					notificationsDaemonModule,
					updateQuietSources
				} from './src/modules/notifications/daemon-provider.svelte.ts';
				export {
					createBrowserLauncherProvider
				} from './src/modules/browser/launcher-provider.ts';
			`,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__launcher_browser_test__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'launcher-browser-test-harness',
				setup(build) {
					build.onResolve({ filter: /\.(svelte|css)$/ }, (args) => ({
						path: args.path,
						namespace: 'stub-surface'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-surface' }, () => ({
						contents: 'export default {};',
						loader: 'js'
					}));

					build.onResolve({ filter: /^#sys\/(fs|types|app-identity)$/ }, (args) => ({
						path: path.join(root, `src/sys/${args.path.slice('#sys/'.length)}.ts`)
					}));

					build.onResolve({ filter: /^#sys\/dbus$/ }, () => ({
						path: '#sys/dbus',
						namespace: 'stub-dbus'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-dbus' }, () => ({
						contents: `
							export const call = async () => null;
							export const callDbusMethod = async () => null;
							export const hasDbusBus = () => false;
							export const t = { str: 's', u32: 'u', i32: 'i', variant: 'v', array: (x) => x, dict: (x) => x };
							export const unpackVariant = (v) => v;
							export function exportDbusService(opts) {
								globalThis.__CAPTURED_NOTIF_DBUS__ = opts.implementation;
								return {
									emitSignal() {},
									notifyPropertiesChanged() {},
									unexport() {}
								};
							}
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#sys\/desktop$/ }, () => ({
						path: '#sys/desktop',
						namespace: 'stub-desktop'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-desktop' }, () => ({
						contents: `
							export const apps = {
								list: () => [],
								launch: () => false,
								launchAction: () => false,
								watchInstalled: () => () => {}
							};
							export const clipboard = {
								writeText: (text) => { globalThis.__LAST_CLIPBOARD__ = text; }
							};
							export const env = {};
							export const monitors = { all: [], primary: null };
							export const paths = {
								config: (...parts) => '/tmp/' + parts.join('/'),
								data: (...parts) => '/tmp/' + parts.join('/'),
								cache: (...parts) => '/tmp/' + parts.join('/'),
								state: (...parts) => '/tmp/' + parts.join('/'),
								home: (...parts) => '/tmp/' + parts.join('/')
							};
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#sys\/process$/ }, () => ({
						path: '#sys/process',
						namespace: 'stub-process'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-process' }, () => ({
						contents: `
							export const exec = async () => {
								globalThis.__SUBPROCESS_CALLS__ = (globalThis.__SUBPROCESS_CALLS__ || 0) + 1;
								return { ok: false, stdout: '', stderr: '' };
							};
							export const spawn = () => {
								globalThis.__SUBPROCESS_CALLS__ = (globalThis.__SUBPROCESS_CALLS__ || 0) + 1;
								return null;
							};
							export const which = () => null;
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#sys\/storage$/ }, () => ({
						path: '#sys/storage',
						namespace: 'stub-storage'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-storage' }, () => ({
						contents: `
							const DIR = ${JSON.stringify(stateDir)};
							export const getCacheDir = () => DIR;
							export const getStateDir = () => DIR;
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
							export function announce() {}
							export function copyToClipboard(text) { globalThis.__LAST_CLIPBOARD__ = text; }
							export const desktopStyle = { reducedMotion: false, highContrast: false };
							export function getApp() { return null; }
							export function getMonitors() { return []; }
							export function isReducedMotion() { return false; }
							export class MonitorQuery {}
							export async function readClipboardText() { return globalThis.__LAST_CLIPBOARD__ ?? null; }
							export function watchClipboard() { return () => {}; }
							export function openUriInAppScope() { return false; }
							export function launchDesktopApp() { return false; }
							export function spawnInAppScope() {
								globalThis.__SUBPROCESS_CALLS__ = (globalThis.__SUBPROCESS_CALLS__ || 0) + 1;
								return false;
							}
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#ui\/lib\/(math-eval|emoji-data)(\.ts)?$/ }, (args) => {
						const sub = args.path.replace(/^#ui\//, '').replace(/(\.ts)?$/, '.ts');
						return { path: path.join(root, 'src', 'ui', sub) };
					});
					build.onResolve({ filter: /^#ui(\/.*)?$/ }, () => ({
						path: '#ui',
						namespace: 'stub-ui'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ui' }, () => ({
						contents: `
							export function imageFromRgbaBytes() { return null; }
							export function releaseImage() {}
							export async function saveImagePng() { return false; }
							export function scaleImage() { return null; }
							export function launchDesktopApp() { return false; }
							export function openUriInAppScope() { return false; }
							export function registerGlance() { return () => {}; }
							export function getLayerOverride() { return null; }
							export function spawnInAppScope() {
								globalThis.__SUBPROCESS_CALLS__ = (globalThis.__SUBPROCESS_CALLS__ || 0) + 1;
								return false;
							}
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#host$/ }, () => ({
						path: '#host',
						namespace: 'stub-host'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-host' }, () => ({
						resolveDir: root,
						contents: `
							export * from './src/host/helpers.ts';
							export { defineSettings, owned } from './src/host/settings.ts';
							export const HOST_API_VERSION = 1;
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#host\/(state-store|env)$/ }, () => ({
						path: '#host-sub',
						namespace: 'stub-host-sub'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-host-sub' }, () => ({
						contents: `
							export const getHomeDir = () => '/tmp';
							export const readTextFileSync = () => null;
							export const createShellStore = (_file, def = {}) => ({
								current: def,
								load: () => def,
								save: () => {},
								saveSync: () => {},
								set: () => {},
								destroy: () => {}
							});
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

	const code = out.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

function createMockCtx(initialCaps = {}, config = {}) {
	const handlers = new Map();
	const emitted = [];
	const provided = new Map(Object.entries(initialCaps));
	const scopeDisposers = [];

	const ctx = {
		id: 'test-mod',
		config,
		scope: {
			add(fn) {
				scopeDisposers.push(fn);
			}
		},
		register: () => null,
		provide(key, impl) {
			provided.set(key, impl);
		},
		use(key) {
			if (!provided.has(key)) throw new Error(`Missing capability: ${key}`);
			return provided.get(key);
		},
		useOptional(key) {
			return provided.get(key);
		},
		has(key) {
			return provided.has(key);
		},
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, new Set());
			handlers.get(event).add(fn);
			return () => handlers.get(event)?.delete(fn);
		},
		emit(event, payload) {
			emitted.push({ event, payload });
			const set = handlers.get(event);
			if (set) {
				for (const fn of [...set]) {
					fn(payload, {
						id: 'ev',
						disposed: false,
						onUpdate: () => () => {},
						onDispose: () => () => {},
						dispose() {}
					});
				}
			}
			return { id: 'ev', disposed: false, dispose() {} };
		},
		setProvided(key, impl) {
			if (impl === undefined) provided.delete(key);
			else provided.set(key, impl);
		},
		disposeScope() {
			for (const fn of scopeDisposers.splice(0)) fn();
		},
		emitted
	};
	return ctx;
}

function flattenPanel(panel) {
	const out = [];
	for (const entry of panel?.items ?? []) {
		if (entry.kind === 'action') out.push(entry);
		else if (entry.kind === 'section') out.push(...flattenPanel({ items: entry.items }));
	}
	return out;
}

const tmpStateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sauce-launcher-browser-test-'));
const mod = await loadTestBundle(tmpStateDir);

test.after(async () => {
	await new Promise((r) => setTimeout(r, 60));
	await fs.promises.rm(tmpStateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
});

test('1. looksLikeNavigableUrl normalizes URLs, localhost, IPv4, domains and rejects non-URLs', () => {
	assert.equal(mod.looksLikeNavigableUrl('https://github.com/foo?a=1'), 'https://github.com/foo?a=1');
	assert.equal(mod.looksLikeNavigableUrl('HTTP://example.org/bar'), 'http://example.org/bar');
	assert.equal(mod.looksLikeNavigableUrl('localhost:3000'), 'http://localhost:3000');
	assert.equal(mod.looksLikeNavigableUrl('localhost:5173/dashboard'), 'http://localhost:5173/dashboard');
	assert.equal(mod.looksLikeNavigableUrl('127.0.0.1:8080/api'), 'http://127.0.0.1:8080/api');
	assert.equal(mod.looksLikeNavigableUrl('x.com'), 'https://x.com');
	assert.equal(mod.looksLikeNavigableUrl('github.com/foo'), 'https://github.com/foo');
	assert.equal(mod.looksLikeNavigableUrl('docs.rs/tokio'), 'https://docs.rs/tokio');

	assert.equal(mod.looksLikeNavigableUrl(''), null);
	assert.equal(mod.looksLikeNavigableUrl('hello world'), null);
	assert.equal(mod.looksLikeNavigableUrl('/etc/hosts'), null);
	assert.equal(mod.looksLikeNavigableUrl('~/Downloads'), null);
	assert.equal(mod.looksLikeNavigableUrl('t:github.com'), null);
	assert.equal(mod.looksLikeNavigableUrl('bm:x.com'), null);
	assert.equal(mod.looksLikeNavigableUrl('1.5'), null);
	assert.equal(mod.looksLikeNavigableUrl('package.json'), null);
	assert.equal(mod.looksLikeNavigableUrl('LauncherOverlay.svelte'), null);
	assert.equal(mod.looksLikeNavigableUrl('localhost:'), null);
	assert.equal(mod.looksLikeNavigableUrl('https://'), null);
});

test('2. parseBrowserSearchScope parses tabs, bookmarks, history, closed, downloads, and root queries', () => {
	assert.deepEqual(mod.parseBrowserSearchScope('t:github'), {
		scope: 'tabs',
		explicitPrefix: true,
		queryBody: 'github'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('tab:  youtube '), {
		scope: 'tabs',
		explicitPrefix: true,
		queryBody: 'youtube'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('tabs:'), {
		scope: 'tabs',
		explicitPrefix: true,
		queryBody: ''
	});
	assert.deepEqual(mod.parseBrowserSearchScope('bm:svelte'), {
		scope: 'bookmarks',
		explicitPrefix: true,
		queryBody: 'svelte'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('bookmark: docs'), {
		scope: 'bookmarks',
		explicitPrefix: true,
		queryBody: 'docs'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('h:rust'), {
		scope: 'history',
		explicitPrefix: true,
		queryBody: 'rust'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('hist: mdn'), {
		scope: 'history',
		explicitPrefix: true,
		queryBody: 'mdn'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('history:'), {
		scope: 'history',
		explicitPrefix: true,
		queryBody: ''
	});
	assert.deepEqual(mod.parseBrowserSearchScope('closed:reddit'), {
		scope: 'closed',
		explicitPrefix: true,
		queryBody: 'reddit'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('reopen: news'), {
		scope: 'closed',
		explicitPrefix: true,
		queryBody: 'news'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('dl:iso'), {
		scope: 'downloads',
		explicitPrefix: true,
		queryBody: 'iso'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('download: pdf'), {
		scope: 'downloads',
		explicitPrefix: true,
		queryBody: 'pdf'
	});
	assert.deepEqual(mod.parseBrowserSearchScope('downloads:'), {
		scope: 'downloads',
		explicitPrefix: true,
		queryBody: ''
	});
	assert.deepEqual(mod.parseBrowserSearchScope('github.com/foo'), {
		scope: 'all',
		explicitPrefix: false,
		queryBody: 'github.com/foo'
	});
});

test('3. Unified browser provider covers URLs, tabs (with existsSync icons & Ctrl+K), bookmarks, history abort, closed, and downloads', async () => {
	const existingFavicon = path.join(tmpStateDir, 'favicon.png');
	await fs.promises.writeFile(existingFavicon, 'png');
	const missingFavicon = path.join(tmpStateDir, 'missing-favicon.png');

	const calls = [];
	const historyQueries = [];

	const mockBrowser = {
		id: 'browser',
		connected: false,
		tabs: [
			{
				id: 11,
				windowId: 1,
				title: 'Svelte Docs',
				url: 'https://svelte.dev/docs',
				hostname: 'svelte.dev',
				siteName: 'Svelte',
				iconPath: existingFavicon,
				active: true,
				focused: true,
				audible: false,
				muted: false,
				loading: false
			},
			{
				id: 12,
				windowId: 1,
				title: 'Lo-Fi Radio Stream',
				url: 'https://music.example.com/live',
				hostname: 'music.example.com',
				siteName: 'ExampleMusic',
				iconPath: missingFavicon,
				active: false,
				focused: false,
				audible: true,
				muted: false,
				loading: false
			},
			{
				id: 13,
				windowId: 2,
				title: 'Muted Video Call',
				url: 'https://meet.example.com/room',
				hostname: 'meet.example.com',
				siteName: 'Meet',
				iconPath: null,
				active: false,
				focused: false,
				audible: false,
				muted: true,
				loading: false
			}
		],
		focusedTab: null,
		downloads: [
			{
				id: 201,
				filename: '/home/nasser/Downloads/arch.iso',
				basename: 'arch.iso',
				url: 'https://mirrors.example.org/arch.iso',
				state: 'complete',
				paused: false,
				progress: 1,
				speedBps: 0,
				etaSec: 0,
				exists: true
			},
			{
				id: 202,
				filename: '/home/nasser/Downloads/bundle.tar.gz',
				basename: 'bundle.tar.gz',
				url: 'https://cdn.example.org/bundle.tar.gz',
				state: 'in_progress',
				paused: false,
				progress: 0.42,
				speedBps: 1024000,
				etaSec: 12,
				exists: true
			}
		],
		recentSessions: [
			{
				sessionId: 'sess-99',
				title: 'Hacker News',
				url: 'https://news.ycombinator.com',
				hostname: 'news.ycombinator.com',
				iconPath: null,
				closedAtMs: Date.now() - 30_000
			}
		],
		tabAction: async (tabId, action, opts) => calls.push(['tabAction', tabId, action, opts]),
		navigate: async (url, opts) => calls.push(['navigate', url, opts]),
		downloadAction: async (id, action) => calls.push(['downloadAction', id, action]),
		listBookmarks: async () => [
			{
				id: 'bm-1',
				title: 'Rust Async Book',
				url: 'https://rust-lang.github.io/async-book/',
				folder: 'Programming',
				iconPath: null
			}
		],
		bookmarkAdd: async (url, title) => calls.push(['bookmarkAdd', url, title]),
		bookmarkRemove: async (target) => calls.push(['bookmarkRemove', target]),
		searchHistory: async (query, limit) => {
			historyQueries.push(query);
			calls.push(['searchHistory', query, limit]);
			return [
				{
					id: 'hist-1',
					title: 'Tokio Runtime Guide',
					url: 'https://tokio.rs/tokio/tutorial',
					hostname: 'tokio.rs',
					visitCount: 7,
					lastVisitTime: Date.now() - 120_000,
					iconPath: null
				}
			];
		},
		restoreSession: async (sessionId) => calls.push(['restoreSession', sessionId])
	};
	mockBrowser.focusedTab = mockBrowser.tabs[0];

	const ctx = createMockCtx({ browser: mockBrowser }, { gnomeSearch: false });
	const svc = mod.createUnifiedLauncher(ctx);
	await svc.start();
	const unsubBrowserProvider = svc.registerProvider(
		mod.createBrowserLauncherProvider(mockBrowser, {
			closeLauncher: () => ctx.emit('launcher:close')
		})
	);
	try {
		// Disconnected browser yields zero browser results and zero RPCs
		const disconnectedRes = await svc.query('t:svelte');
		assert.equal(disconnectedRes.some((r) => r.provider === 'browser'), false);
		assert.equal(historyQueries.length, 0);

		// Connect dynamically without restarting launcher
		mockBrowser.connected = true;

		// 3a. Direct URL / Omnibox result + Ctrl+K actions
		const urlRes = await svc.query('github.com/foo');
		const goItem = urlRes[0];
		assert.equal(goItem?.id, 'browser-url:https://github.com/foo');
		assert.equal(goItem?.title, 'Go to https://github.com/foo');
		await goItem.activate();
		assert.deepEqual(calls.at(-1), ['navigate', 'https://github.com/foo', undefined]);

		const urlActions = flattenPanel(goItem.actionPanel);
		const newWinAct = urlActions.find((a) => a.title === 'Open in New Window');
		const copyUrlAct = urlActions.find((a) => a.title === 'Copy URL');
		const bmUrlAct = urlActions.find((a) => a.title === 'Bookmark');
		assert.ok(newWinAct && copyUrlAct && bmUrlAct);
		await newWinAct.onAction();
		assert.deepEqual(calls.at(-1), ['navigate', 'https://github.com/foo', { newWindow: true }]);
		assert.equal(copyUrlAct.content, 'https://github.com/foo');
		await bmUrlAct.onAction();
		assert.deepEqual(calls.at(-1), ['bookmarkAdd', 'https://github.com/foo', undefined]);

		// 3b. Open tabs (`t:` prefix, existsSync check, Audible/Muted tags, Ctrl+K actions)
		const tabsRes = await svc.query('t:');
		const svelteTab = tabsRes.find((r) => r.id === 'browser-tab:11');
		const radioTab = tabsRes.find((r) => r.id === 'browser-tab:12');
		const mutedTab = tabsRes.find((r) => r.id === 'browser-tab:13');
		assert.ok(svelteTab && radioTab && mutedTab);
		assert.equal(svelteTab.subtitle, 'svelte.dev/docs');
		assert.equal(svelteTab.icon, existingFavicon);
		assert.equal(radioTab.icon, undefined, 'missing iconPath must not be exposed as icon');
		assert.equal(radioTab.irIcon, 'Globe');
		assert.ok(radioTab.accessories?.some((a) => a.tag?.value === 'Audible'));
		assert.ok(mutedTab.accessories?.some((a) => a.tag?.value === 'Muted'));

		await radioTab.activate();
		assert.deepEqual(calls.at(-1), ['tabAction', 12, 'focus', undefined]);

		const tabActions = flattenPanel(radioTab.actionPanel);
		for (const title of ['Mute Tab', 'Reload Tab', 'Copy URL', 'Bookmark Page', 'Duplicate Window', 'Close Tab']) {
			assert.ok(tabActions.some((a) => a.title === title), `expected tab action ${title}`);
		}
		await tabActions.find((a) => a.title === 'Mute Tab').onAction();
		assert.deepEqual(calls.at(-1), ['tabAction', 12, 'mute_toggle', undefined]);
		await tabActions.find((a) => a.title === 'Close Tab').onAction();
		assert.deepEqual(calls.at(-1), ['tabAction', 12, 'close', undefined]);

		// Root fuzzy tab query (`>= 2` chars)
		const rootTabRes = await svc.query('Lo-Fi');
		assert.ok(rootTabRes.some((r) => r.id === 'browser-tab:12'));

		// 3c. Bookmarks (`bm:` prefix + Ctrl+K Remove Bookmark)
		const bmRes = await svc.query('bm:async');
		const bmItem = bmRes.find((r) => r.id === 'browser-bm:bm-1');
		assert.ok(bmItem);
		await bmItem.activate();
		assert.deepEqual(calls.at(-1), ['navigate', 'https://rust-lang.github.io/async-book/', undefined]);
		const bmActions = flattenPanel(bmItem.actionPanel);
		assert.ok(bmActions.some((a) => a.title === 'Open in New Window'));
		assert.ok(bmActions.some((a) => a.title === 'Copy URL'));
		await bmActions.find((a) => a.title === 'Remove Bookmark').onAction();
		assert.deepEqual(calls.at(-1), [
			'bookmarkRemove',
			{ id: 'bm-1', url: 'https://rust-lang.github.io/async-book/' }
		]);

		// 3d. History (`h:` prefix + rapid keystroke cancellation before debounce)
		historyQueries.length = 0;
		const abortedPromise = svc.query('h:tok');
		const activePromise = svc.query('h:tokio');
		const [abortedRes, histRes] = await Promise.all([abortedPromise, activePromise]);
		assert.deepEqual(abortedRes, []);
		assert.deepEqual(historyQueries, ['tokio'], 'superseded history query must abort before hitting searchHistory');
		assert.deepEqual(calls.at(-1), ['searchHistory', 'tokio', 40]);
		const histItem = histRes.find((r) => r.id === 'browser-hist:hist-1');
		assert.ok(histItem);
		const histActions = flattenPanel(histItem.actionPanel);
		assert.ok(histActions.some((a) => a.title === 'Open in Current Tab'));
		assert.ok(histActions.some((a) => a.title === 'Open in New Window'));
		assert.ok(histActions.some((a) => a.title === 'Copy URL'));
		await histItem.activate();
		assert.deepEqual(calls.at(-1), ['navigate', 'https://tokio.rs/tokio/tutorial', undefined]);

		// 3e. Recently closed (`closed:` + root `reopen`)
		const closedRes = await svc.query('closed:hacker');
		const closedItem = closedRes.find((r) => r.id === 'browser-closed:sess-99');
		assert.ok(closedItem);
		await closedItem.activate();
		assert.deepEqual(calls.at(-1), ['restoreSession', 'sess-99']);
		const reopenRootRes = await svc.query('reopen');
		assert.ok(reopenRootRes.some((r) => r.id === 'browser-closed:sess-99'));

		// 3f. Downloads (`dl:` prefix, Enter open vs show, Ctrl+K actions)
		const dlRes = await svc.query('dl:');
		const completeDl = dlRes.find((r) => r.id === 'browser-dl:201');
		const activeDl = dlRes.find((r) => r.id === 'browser-dl:202');
		assert.ok(completeDl && activeDl);
		await completeDl.activate();
		assert.deepEqual(calls.at(-1), ['downloadAction', 201, 'open']);
		await activeDl.activate();
		assert.deepEqual(calls.at(-1), ['downloadAction', 202, 'show']);

		const dlActions = flattenPanel(activeDl.actionPanel);
		for (const title of ['Open', 'Show in Folder', 'Pause Download', 'Cancel Download', 'Copy Path']) {
			assert.ok(dlActions.some((a) => a.title === title), `expected download action ${title}`);
		}
		await dlActions.find((a) => a.title === 'Pause Download').onAction();
		assert.deepEqual(calls.at(-1), ['downloadAction', 202, 'pause']);
		await dlActions.find((a) => a.title === 'Cancel Download').onAction();
		assert.deepEqual(calls.at(-1), ['downloadAction', 202, 'cancel']);
	} finally {
		unsubBrowserProvider();
		svc.stop();
	}
});

test('4. launcherModule IPC omnibox/reopen-tab and launcher:open/launcher:omnibox events work with zero subprocess forks', async () => {
	const restoreCalls = [];
	const mockBrowser = {
		id: 'browser',
		connected: true,
		tabs: [],
		focusedTab: {
			id: 7,
			windowId: 1,
			title: 'GitHub',
			url: 'https://github.com/sveltejs/svelte',
			hostname: 'github.com',
			siteName: 'GitHub',
			iconPath: null,
			active: true,
			focused: true,
			audible: false,
			muted: false,
			loading: false
		},
		downloads: [],
		recentSessions: [],
		tabAction: async () => {},
		navigate: async () => {},
		downloadAction: async () => {},
		listBookmarks: async () => [],
		bookmarkAdd: async () => {},
		bookmarkRemove: async () => {},
		searchHistory: async () => [],
		restoreSession: async (sessionId) => {
			restoreCalls.push(sessionId);
		}
	};

	globalThis.__SUBPROCESS_CALLS__ = 0;
	const ctx = createMockCtx({ browser: mockBrowser }, {});
	const stop = await mod.launcherModule.start(ctx);
	try {
		const ipc = mod.launcherModule.ipc(ctx);

		// omnibox IPC pre-fills focused tab URL with selectAll
		const omniRes = await ipc.omnibox();
		assert.deepEqual(omniRes, { open: true, external: false, tab: 'all' });
		assert.equal(mod.getLauncherState().open, true);
		assert.equal(mod.getLauncherState().initialQuery, 'https://github.com/sveltejs/svelte');
		assert.equal(mod.getLauncherState().selectAll, true);
		assert.equal(globalThis.__SUBPROCESS_CALLS__, 0);

		mod.closeLauncher();
		assert.equal(mod.getLauncherState().open, false);

		// launcher:open object payload + legacy string payload
		ctx.emit('launcher:open', { category: 'all', initialQuery: 't:radio', selectAll: false });
		assert.equal(mod.getLauncherState().open, true);
		assert.equal(mod.getLauncherState().initialQuery, 't:radio');
		assert.equal(mod.getLauncherState().selectAll, false);

		ctx.emit('launcher:open', 'clipboard');
		assert.equal(mod.getLauncherState().tab, 'clipboard');
		assert.equal(mod.getLauncherState().initialQuery, '');

		// launcher:omnibox event
		ctx.emit('launcher:omnibox');
		assert.equal(mod.getLauncherState().tab, 'all');
		assert.equal(mod.getLauncherState().initialQuery, 'https://github.com/sveltejs/svelte');
		assert.equal(mod.getLauncherState().selectAll, true);

		// reopen-tab and reopenTab IPC when connected vs disconnected
		assert.deepEqual(await ipc['reopen-tab']('sess-42'), { restored: true, sessionId: 'sess-42' });
		assert.deepEqual(await ipc.reopenTab(), { restored: true, sessionId: null });
		assert.deepEqual(restoreCalls, ['sess-42', undefined]);

		mockBrowser.connected = false;
		assert.deepEqual(await ipc['reopen-tab']('sess-99'), { restored: false, sessionId: 'sess-99' });
		assert.equal(restoreCalls.length, 2, 'must not call restoreSession while disconnected');
	} finally {
		stop?.();
		ctx.disposeScope();
	}
});

test('5. notifications:quiet composes multiple sources cleanly without clobbering manual DND', async () => {
	// 5a. Pure multi-source set logic
	const sources = new Set();
	assert.deepEqual(mod.updateQuietSources(sources, { active: true }), {
		active: true,
		source: 'fullscreen',
		quietMode: true
	});
	assert.deepEqual(mod.updateQuietSources(sources, { active: true, source: 'browser-call' }), {
		active: true,
		source: 'browser-call',
		quietMode: true
	});
	assert.deepEqual(mod.updateQuietSources(sources, { active: false }), {
		active: false,
		source: 'fullscreen',
		quietMode: true
	});
	assert.deepEqual(mod.updateQuietSources(sources, { active: false, source: 'browser-call' }), {
		active: false,
		source: 'browser-call',
		quietMode: false
	});

	// 5b. Behavior test with NotificationsDaemonProvider
	globalThis.__CAPTURED_NOTIF_DBUS__ = null;
	const ctx = createMockCtx({}, { autoPresentation: false });
	const stop = await mod.notificationsDaemonModule.start(ctx);
	try {
		const notifs = ctx.use('notifications');
		const dbusImpl = globalThis.__CAPTURED_NOTIF_DBUS__;
		assert.ok(dbusImpl && typeof dbusImpl.Notify === 'function');

		// Enable both browser-call and fullscreen quiet sources
		ctx.emit('notifications:quiet', { active: true, source: 'browser-call' });
		ctx.emit('notifications:quiet', { active: true });
		assert.equal(notifs.quietMode, true);
		assert.equal(notifs.dnd, false);

		dbusImpl.Notify('Mail', 0, '', 'New Email', 'Hello', [], {}, 5000);
		assert.equal(notifs.items.length, 1);
		assert.equal(notifs.popups.length, 0);

		// Clearing fullscreen alone MUST NOT un-silence active browser-call
		ctx.emit('notifications:quiet', { active: false });
		assert.equal(notifs.quietMode, true);
		dbusImpl.Notify('Chat', 0, '', 'Ping', 'Body', [], {}, 5000);
		assert.equal(notifs.items.length, 2);
		assert.equal(notifs.popups.length, 0);

		// Clearing browser-call re-enables popups cleanly while manual DND stays false
		ctx.emit('notifications:quiet', { active: false, source: 'browser-call' });
		assert.equal(notifs.quietMode, false);
		assert.equal(notifs.dnd, false);
		dbusImpl.Notify('Chat', 0, '', 'Ping 2', 'Body 2', [], {}, 5000);
		assert.equal(notifs.items.length, 3);
		assert.equal(notifs.popups.length, 1);
	} finally {
		stop?.();
		ctx.disposeScope();
	}
});

test('6. NotificationsDaemonProvider notify() and registerEnricher() generic extension points', async () => {
	globalThis.__CAPTURED_NOTIF_DBUS__ = null;
	const ctx = createMockCtx({}, { autoPresentation: false });
	const stop = await mod.notificationsDaemonModule.start(ctx);
	try {
		const notifs = ctx.use('notifications');
		const dbusImpl = globalThis.__CAPTURED_NOTIF_DBUS__;

		// Enricher intercepts generic Chromium D-Bus notification cleanly
		const unsubEnricher = notifs.registerEnricher((input) => {
			if (input.appName === 'Helium' && input.hints['x-kde-origin-name'] === 'chat.example') {
				return { appName: 'Example Chat' };
			}
			return null;
		});
		dbusImpl.Notify(
			'Helium',
			0,
			'',
			'New message',
			'Hey there',
			[],
			{ 'x-kde-origin-name': 'chat.example' },
			5000
		);
		assert.equal(notifs.items[0].appName, 'Example Chat');

		// Unsubscribing stops enrichment
		unsubEnricher();
		dbusImpl.Notify('Helium', 0, '', 'Plain', 'Body', [], { 'x-kde-origin-name': 'chat.example' }, 5000);
		assert.equal(notifs.items[0].appName, 'Helium');

		// Local notify() replaces by replacesKey and fires onAction + onDismiss callbacks
		const actionCalls = [];
		let dismissCalls = 0;
		const num1 = notifs.notify({
			appName: 'Web App',
			summary: 'First',
			body: 'v1',
			replacesKey: 'k1',
			actions: [{ id: 'open', label: 'Open' }],
			onAction: (aid) => actionCalls.push(aid),
			onDismiss: () => {
				dismissCalls += 1;
			}
		});
		const countBeforeReplace = notifs.items.length;
		const num2 = notifs.notify({
			appName: 'Web App',
			summary: 'Second',
			body: 'v2',
			replacesKey: 'k1',
			actions: [{ id: 'open', label: 'Open' }],
			onAction: (aid) => actionCalls.push(`r:${aid}`),
			onDismiss: () => {
				dismissCalls += 1;
			}
		});
		assert.equal(num2, num1);
		assert.equal(notifs.items.length, countBeforeReplace);
		const replacedItem = notifs.items.find((n) => n.summary === 'Second');
		assert.ok(replacedItem);
		await notifs.invokeAction(replacedItem.id, 'open');
		assert.deepEqual(actionCalls, ['r:open']);
		await notifs.dismiss(replacedItem.id);
		assert.equal(dismissCalls, 1);
	} finally {
		stop?.();
		ctx.disposeScope();
	}
});
