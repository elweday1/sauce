import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadBrowserBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/modules/browser/asset-cache.ts';
				export * from './src/modules/browser/match.ts';
				export * from './src/modules/browser/provider.svelte.ts';
				export * from './src/modules/browser/webapp-desktop.ts';
				export * from './src/modules/browser/launcher-provider.ts';
				export * from './src/modules/browser/window-decorator.ts';
				export {
					registerWindowDecorator,
					resolveWindowDecoration,
					collectWindowMenuItems
				} from './src/ui/lib/window-decorators.svelte.ts';
				export { browserModule, getBrowserContext } from './src/modules/browser/index.ts';
			`,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__browser_test_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['browser', 'module', 'main'],
		conditions: ['browser'],
		write: false,
		plugins: [
			{
				name: 'browser-test-harness',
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
							export * from './src/host/helpers.ts';
							export { defineSettings, owned } from './src/host/settings.ts';
							export const HOST_API_VERSION = 1;
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#ui$/ }, () => ({
						path: '#ui',
						namespace: 'stub-ui'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ui' }, () => ({
						resolveDir: root,
						contents: `
							export {
								registerWindowDecorator,
								resolveWindowDecoration,
								collectWindowMenuItems
							} from './src/ui/lib/window-decorators.svelte.ts';
						`,
						loader: 'js'
					}));

					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						resolveDir: root,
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

const mod = await loadBrowserBundle();

function createMockCtx(config = {}) {
	const handlers = new Map();
	const emitted = [];
	const provided = new Map();
	const ipcTargets = new Map();

	const ctx = {
		id: 'browser',
		config,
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
				for (const fn of [...set]) fn(payload, { id: 'ev', disposed: false, dispose() {} });
			}
			const handle = {
				id: `ev-${emitted.length}`,
				disposed: false,
				emit(nextPayload) {
					emitted.push({ event, payload: nextPayload });
				},
				dispose() {
					handle.disposed = true;
				},
				onUpdate() {
					return () => {};
				},
				onDispose() {
					return () => {};
				}
			};
			return handle;
		},
		register(topic, opts = {}) {
			return (payload) => ctx.emit(topic, { ...opts, ...payload });
		},
		registerIpc(map, target = 'browser', meta = {}) {
			ipcTargets.set(target, { map, meta });
		}
	};

	return {
		ctx,
		emitted,
		provided,
		ipcTargets,
		dispatch(event, payload) {
			const set = handlers.get(event);
			if (!set) return;
			for (const fn of [...set]) fn(payload);
		}
	};
}

function makeTab(overrides = {}) {
	return {
		id: 1,
		windowId: 10,
		title: 'Example Page',
		url: 'https://example.com',
		hostname: 'example.com',
		siteName: 'Example',
		iconPath: null,
		favIconUrl: '',
		active: true,
		focused: true,
		audible: false,
		muted: false,
		loading: false,
		pinned: false,
		themeColor: null,
		lastAudibleAt: 0,
		lastFocusedAt: 100,
		...overrides
	};
}

function makePlayer(overrides = {}) {
	return {
		id: 'browser:tab:1',
		tabId: 1,
		windowId: 10,
		url: 'https://music.youtube.com/watch?v=abc',
		hostname: 'music.youtube.com',
		siteName: 'YouTube Music',
		iconPath: null,
		title: 'Track Name',
		artist: 'Artist',
		album: 'Album',
		artUrl: '',
		artLocalPath: null,
		playing: true,
		muted: false,
		positionSec: 10,
		durationSec: 200,
		rate: 1,
		volume: 1,
		canNext: true,
		canPrev: true,
		canSeek: true,
		updatedAtMs: 1000,
		isMusic: true,
		isCall: false,
		...overrides
	};
}

function makeDownload(overrides = {}) {
	return {
		id: 1,
		filename: '/tmp/archive.tar.gz',
		basename: 'archive.tar.gz',
		url: 'https://example.com/archive.tar.gz',
		state: 'in_progress',
		paused: false,
		bytesReceived: 512,
		totalBytes: 1024,
		progress: 0.5,
		speedBps: 256,
		etaSec: 2,
		mime: 'application/gzip',
		exists: true,
		startTime: '2026-12-16T00:00:00.000Z',
		...overrides
	};
}

async function waitFor(predicate, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((r) => setTimeout(r, 15));
	}
	throw new Error('Timed out waiting for condition');
}

function startMockBridgeServer(sockPath, onClient) {
	const clients = new Set();
	const server = net.createServer((sock) => {
		clients.add(sock);
		sock.on('close', () => clients.delete(sock));
		let buf = '';
		const send = (obj) => {
			if (!sock.destroyed) sock.write(`${JSON.stringify(obj)}\n`);
		};
		sock.on('data', (chunk) => {
			buf += chunk.toString('utf8');
			for (;;) {
				const idx = buf.indexOf('\n');
				if (idx === -1) break;
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (!line) continue;
				const msg = JSON.parse(line);
				onClient(msg, send, sock);
			}
		});
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(sockPath, () => {
			resolve({
				server,
				broadcast(obj) {
					for (const s of clients) {
						if (!s.destroyed) s.write(`${JSON.stringify(obj)}\n`);
					}
				},
				close() {
					for (const s of clients) s.destroy();
					return new Promise((res) => server.close(() => res()));
				}
			});
		});
	});
}

test('match.ts: appId, site labels, theme colors, music & call detection', () => {
	assert.equal(mod.isBrowserWindowAppId('helium'), true);
	assert.equal(mod.isBrowserWindowAppId('net.imput.helium'), true);
	assert.equal(mod.isBrowserWindowAppId('chrome-music.youtube.com__-Default'), true);
	assert.equal(mod.isBrowserWindowAppId('firefox'), false);
	assert.equal(mod.isBrowserWindowAppId('kitty'), false);
	assert.equal(mod.isBrowserWindowAppId(''), false);

	assert.equal(mod.formatSiteLabel('music.youtube.com'), 'YouTube Music');
	assert.equal(mod.formatSiteLabel('github.com', 'GitHub'), 'GitHub');
	assert.equal(mod.formatSiteLabel('custom.internal', 'Engineering Portal'), 'Engineering Portal');
	assert.equal(mod.formatSiteLabel('docs.rs'), 'Docs');
	assert.equal(mod.formatSiteLabel('my-service.io'), 'My Service');

	assert.equal(mod.validateThemeColorHex('#1a2b3c'), '#1a2b3c');
	assert.equal(mod.validateThemeColorHex('  #AbC '), '#aabbcc');
	assert.equal(mod.validateThemeColorHex('#1234'), null);
	assert.equal(mod.validateThemeColorHex('red'), null);
	assert.equal(mod.validateThemeColorHex('rgb(10, 20, 30)'), null);
	assert.equal(mod.validateThemeColorHex(null), null);

	assert.equal(mod.isMusicHostOrAlbum('music.youtube.com', ''), true);
	assert.equal(mod.isMusicHostOrAlbum('open.spotify.com', ''), true);
	assert.equal(mod.isMusicHostOrAlbum('qobuz.com', ''), true);
	assert.equal(mod.isMusicHostOrAlbum('youtube.com', ''), false);
	assert.equal(mod.isMusicHostOrAlbum('youtube.com', 'youtube.com'), false);
	assert.equal(mod.isMusicHostOrAlbum('youtube.com', 'YouTube'), false);
	assert.equal(mod.isMusicHostOrAlbum('youtube.com', 'Random Access Memories'), true);

	assert.equal(mod.isCallHostOrTitle('meet.google.com', ''), true);
	assert.equal(mod.isCallHostOrTitle('zoom.us', ''), true);
	assert.equal(mod.isCallHostOrTitle('teams.microsoft.com', ''), true);
	assert.equal(mod.isCallHostOrTitle('discord.com', ''), true);
	assert.equal(mod.isCallHostOrTitle('app.slack.com', ''), true);
	assert.equal(mod.isCallHostOrTitle('webex.com', ''), true);
	assert.equal(mod.isCallHostOrTitle('youtube.com', 'Google Meet Tutorial'), false);
	assert.equal(mod.isCallHostOrTitle('intranet.company', 'Zoom Meeting - Standup'), true);
});

test('match.ts: matchBrowserTabForWindow cascades cleanly', () => {
	const tabs = [
		makeTab({
			id: 1,
			title: 'Pull Requests · org/repo',
			url: 'https://github.com/org/repo/pulls',
			hostname: 'github.com',
			focused: false,
			active: true
		}),
		makeTab({
			id: 2,
			title: 'Alice on X: "This is a very long announcement post that gets truncated in the window title"',
			url: 'https://x.com/alice/status/1',
			hostname: 'x.com',
			focused: false,
			active: true
		}),
		makeTab({
			id: 3,
			title: 'YouTube Music',
			url: 'https://music.youtube.com/',
			hostname: 'music.youtube.com',
			focused: true,
			active: true
		})
	];

	// Skips non-browser windows
	assert.equal(
		mod.matchBrowserTabForWindow({ appId: 'kitty', title: 'YouTube Music' }, tabs),
		null
	);

	// Strips - Helium and (12) prefix for exact match
	assert.equal(
		mod.matchBrowserTabForWindow(
			{ appId: 'helium', title: '(12) Pull Requests · org/repo - Helium' },
			tabs
		)?.id,
		1
	);

	// Truncated X / quote prefix (>= 16 chars)
	assert.equal(
		mod.matchBrowserTabForWindow(
			{
				appId: 'helium',
				title: 'Alice on X: "This is a very long announcement post… - Helium'
			},
			tabs
		)?.id,
		2
	);

	// chrome-<host> PWA host match
	assert.equal(
		mod.matchBrowserTabForWindow(
			{ appId: 'chrome-music.youtube.com__-Default', title: 'Track Playing' },
			tabs
		)?.id,
		3
	);

	// Focused single-candidate fallback
	assert.equal(
		mod.matchBrowserTabForWindow({ appId: 'helium', title: 'Loading… - Helium' }, tabs)?.id,
		3
	);

	// Ambiguous active tabs without focused tab returns null
	const ambiguousTabs = [
		makeTab({ id: 10, title: 'Alpha', focused: false, active: true }),
		makeTab({ id: 11, title: 'Beta', focused: false, active: true })
	];
	assert.equal(
		mod.matchBrowserTabForWindow({ appId: 'helium', title: 'Gamma - Helium' }, ambiguousTabs),
		null
	);
});

test('match.ts: computeAutoPauseDecision pauses & resumes within 30 minutes', () => {
	const musicPlaying = makePlayer({ tabId: 1, isMusic: true, playing: true });
	const musicPaused = makePlayer({ tabId: 1, isMusic: true, playing: false });
	const videoPlaying = makePlayer({
		id: 'browser:tab:2',
		tabId: 2,
		url: 'https://youtube.com/watch?v=xyz',
		hostname: 'youtube.com',
		isMusic: false,
		playing: true
	});
	const videoPaused = { ...videoPlaying, playing: false };

	// Video starts -> pause music
	const d1 = mod.computeAutoPauseDecision(
		[musicPlaying],
		[musicPlaying, videoPlaying],
		mod.INITIAL_AUTO_PAUSE_STATE,
		100_000
	);
	assert.deepEqual(d1.action, { type: 'pause', tabId: 1 });
	assert.equal(d1.nextState.pausedMusicTabId, 1);

	// Music reflects paused while video still plays -> no action
	const d2 = mod.computeAutoPauseDecision(
		[musicPlaying, videoPlaying],
		[musicPaused, videoPlaying],
		d1.nextState,
		110_000
	);
	assert.equal(d2.action, null);
	assert.equal(d2.nextState.pausedMusicTabId, 1);

	// Video stops 5 min later -> resume music
	const d3 = mod.computeAutoPauseDecision(
		[musicPaused, videoPlaying],
		[musicPaused, videoPaused],
		d2.nextState,
		110_000 + 5 * 60 * 1000
	);
	assert.deepEqual(d3.action, { type: 'resume', tabId: 1 });
	assert.equal(d3.nextState.pausedMusicTabId, null);

	// Video stops after >30 min -> do NOT resume
	const dExpired = mod.computeAutoPauseDecision(
		[musicPaused, videoPlaying],
		[musicPaused, videoPaused],
		d2.nextState,
		100_000 + 31 * 60 * 1000
	);
	assert.equal(dExpired.action, null);
	assert.equal(dExpired.nextState.pausedMusicTabId, null);
});

test('match.ts: detectDownloadTransitions tracks active, progress, and complete', () => {
	const oldComplete = makeDownload({ id: 9, state: 'complete', progress: 1 });
	const d1Start = makeDownload({ id: 1, bytesReceived: 100, progress: 0.1 });
	const d1Step = makeDownload({ id: 1, bytesReceived: 500, progress: 0.5 });
	const d1Done = makeDownload({ id: 1, state: 'complete', bytesReceived: 1024, progress: 1 });

	const t1 = mod.detectDownloadTransitions([oldComplete], [oldComplete, d1Start]);
	assert.deepEqual(
		t1.newlyActive.map((d) => d.id),
		[1]
	);
	assert.equal(t1.progressUpdated.length, 0);
	assert.equal(t1.newlyCompleted.length, 0);

	const t2 = mod.detectDownloadTransitions([oldComplete, d1Start], [oldComplete, d1Step]);
	assert.equal(t2.newlyActive.length, 0);
	assert.deepEqual(
		t2.progressUpdated.map((d) => d.id),
		[1]
	);

	const t3 = mod.detectDownloadTransitions([oldComplete, d1Step], [oldComplete, d1Done]);
	assert.deepEqual(
		t3.newlyCompleted.map((d) => d.id),
		[1]
	);
});

test('BrowserBridgeProvider: NDJSON subscribe, multiplexed RPCs, alerts, call DND, auto-pause & stop', async (t) => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-bridge-test-'));
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	t.after(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	const receivedRpcCommands = [];
	const srv = await startMockBridgeServer(sockPath, (msg, send) => {
		if (msg.cmd === 'subscribe') {
			send({
				type: 'snapshot',
				config: { noTabsEnabled: true },
				tabs: [
					makeTab({
						id: 1,
						title: 'YouTube Music',
						url: 'https://music.youtube.com/',
						hostname: 'music.youtube.com',
						themeColor: '#abc',
						focused: true
					})
				],
				media: [makePlayer({ tabId: 1, isMusic: true, playing: true })],
				downloads: [
					makeDownload({ id: 99, state: 'complete', basename: 'old.pdf', progress: 1 })
				],
				privacy: [],
				sessions: [
					{
						sessionId: 's-1',
						title: 'Closed Tab',
						url: 'https://example.org',
						closedAtMs: 12345
					}
				]
			});
			return;
		}

		receivedRpcCommands.push(msg);

		if (msg.cmd === 'bookmarks_list') {
			// Respond after slight delay to verify multiplexed out-of-order RPC resolution
			setTimeout(() => {
				send({
					type: 'rpc_response',
					id: msg.id,
					ok: true,
					result: [
						{ id: 'b1', title: 'GitHub', url: 'https://github.com', folder: 'Bookmarks Bar' }
					]
				});
			}, 30);
			return;
		}
		if (msg.cmd === 'history_search') {
			send({
				type: 'rpc_response',
				id: msg.id,
				ok: true,
				result: [
					{
						id: 'h1',
						title: 'Docs',
						url: 'https://docs.rs',
						visitCount: 4,
						lastVisitTime: 5000
					}
				]
			});
			return;
		}
		if (msg.cmd === 'set_config') {
			send({
				type: 'rpc_response',
				id: msg.id,
				ok: true,
				result: { noTabsEnabled: Boolean(msg.params?.noTabsEnabled) }
			});
			return;
		}
		if (msg.cmd === 'tab_action' && msg.params?.action === 'close') {
			send({
				type: 'rpc_response',
				id: msg.id,
				ok: false,
				error: 'Tab already closed'
			});
			return;
		}
		send({ type: 'rpc_response', id: msg.id, ok: true, result: { ok: true } });
	});
	t.after(() => srv.close());

	const mock = createMockCtx({
		noTabsEnabled: true,
		showDownloadAlerts: true,
		autoCallDnd: true,
		autoPauseMusic: true
	});
	const provider = new mod.BrowserBridgeProvider(mock.ctx, {
		sockPath,
		rpcTimeoutMs: 1500,
		cacheDir: path.join(tmpDir, 'cache'),
		fetchAssets: false
	});
	t.after(() => provider.stop());

	await provider.start();
	await waitFor(() => provider.connected && provider.tabs.length === 1);

	assert.equal(provider.noTabsEnabled, true);
	assert.equal(provider.tabs[0].themeColor, '#aabbcc');
	assert.equal(provider.tabs[0].siteName, 'YouTube Music');
	assert.equal(provider.focusedTab?.id, 1);
	assert.equal(provider.recentSessions[0].hostname, 'example.org');
	// Snapshot historical complete download must NOT emit preview alert
	assert.equal(
		mock.emitted.filter((e) => e.event === 'preview').length,
		0
	);

	// Multiplexed concurrent RPCs (bookmarks_list resolves slower than history_search)
	const [bookmarks, history] = await Promise.all([
		provider.listBookmarks(),
		provider.searchHistory('docs', 10)
	]);
	assert.equal(bookmarks.length, 1);
	assert.equal(bookmarks[0].title, 'GitHub');
	assert.equal(history.length, 1);
	assert.equal(history[0].hostname, 'docs.rs');

	// Cached bookmarks hit without extra RPC, invalidated by bookmarkAdd
	const cachedBookmarks = await provider.listBookmarks();
	assert.equal(cachedBookmarks.length, 1);
	assert.equal(
		receivedRpcCommands.filter((c) => c.cmd === 'bookmarks_list').length,
		1
	);
	await provider.bookmarkAdd('https://svelte.dev', 'Svelte');
	await provider.listBookmarks();
	assert.equal(
		receivedRpcCommands.filter((c) => c.cmd === 'bookmarks_list').length,
		2
	);

	// RPC error propagation
	await assert.rejects(() => provider.tabAction(99, 'close'), /Tab already closed/);

	// Live call privacy transition -> notifications:quiet active true -> false
	srv.broadcast({
		type: 'privacy_updated',
		privacy: [
			{
				tabId: 5,
				windowId: 20,
				origin: 'https://meet.google.com',
				title: 'Meet - Standup',
				mic: true,
				camera: true,
				screen: false
			}
		]
	});
	await waitFor(() => provider.activeCallTabs.length === 1);
	assert.deepEqual(
		mock.emitted.filter((e) => e.event === 'notifications:quiet').map((e) => e.payload),
		[{ active: true, source: 'browser-call' }]
	);

	// Live download progress -> active preview card -> completion preview card
	srv.broadcast({
		type: 'downloads_updated',
		downloads: [makeDownload({ id: 42, basename: 'report.pdf', filename: '/tmp/report.pdf', progress: 0.4 })]
	});
	await waitFor(() => provider.activeDownloads.length === 1);
	assert.ok(
		mock.emitted.some(
			(e) => e.event === 'preview' && e.payload.source === 'browser-download' && e.payload.status === 'active'
		)
	);

	srv.broadcast({
		type: 'downloads_updated',
		downloads: [
			makeDownload({
				id: 42,
				basename: 'report.pdf',
				filename: '/tmp/report.pdf',
				state: 'complete',
				bytesReceived: 1024,
				progress: 1
			})
		]
	});
	await waitFor(() => provider.activeDownloads.length === 0);
	const previewEv = mock.emitted.find(
		(e) => e.event === 'preview' && e.payload.title === 'Download Complete'
	);
	assert.ok(previewEv);
	assert.equal(previewEv.payload.source, 'browser-download');
	assert.equal(previewEv.payload.title, 'Download Complete');
	assert.ok(String(previewEv.payload.statusNote).includes('report.pdf'));
	assert.deepEqual(
		previewEv.payload.actions.map((a) => a.label),
		['Open', 'Show in Folder', 'Copy Path']
	);

	// Opt-in autoPauseMusic triggers media_control pause RPC when video tab starts playing
	srv.broadcast({
		type: 'media_updated',
		media: [
			makePlayer({ tabId: 1, isMusic: true, playing: true }),
			makePlayer({
				id: 'browser:tab:7',
				tabId: 7,
				url: 'https://youtube.com/watch?v=123',
				hostname: 'youtube.com',
				isMusic: false,
				playing: true
			})
		]
	});
	await waitFor(() =>
		receivedRpcCommands.some(
			(c) => c.cmd === 'media_control' && c.params?.tabId === 1 && c.params?.action === 'pause'
		)
	);

	// Reflect paused music, then stop video -> autoPauseMusic sends 'play' RPC to resume music
	srv.broadcast({
		type: 'media_updated',
		media: [
			makePlayer({ tabId: 1, isMusic: true, playing: false }),
			makePlayer({
				id: 'browser:tab:7',
				tabId: 7,
				url: 'https://youtube.com/watch?v=123',
				hostname: 'youtube.com',
				isMusic: false,
				playing: true
			})
		]
	});
	await waitFor(() => !provider.mediaPlayers.find((p) => p.tabId === 1)?.playing);

	srv.broadcast({
		type: 'media_updated',
		media: [makePlayer({ tabId: 1, isMusic: true, playing: false })]
	});
	await waitFor(() =>
		receivedRpcCommands.some(
			(c) => c.cmd === 'media_control' && c.params?.tabId === 1 && c.params?.action === 'play'
		)
	);

	// Stop clears call quiet state cleanly
	provider.stop();
	assert.equal(provider.connected, false);
	assert.equal(provider.tabs.length, 0);
	const quietEvents = mock.emitted
		.filter((e) => e.event === 'notifications:quiet')
		.map((e) => e.payload);
	assert.deepEqual(quietEvents[quietEvents.length - 1], {
		active: false,
		source: 'browser-call'
	});
});

test('browserModule: settings page, start/IPC handlers, and setting-changed sync', async (t) => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-mod-test-'));
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	const prevRuntimeDir = process.env.XDG_RUNTIME_DIR;
	process.env.XDG_RUNTIME_DIR = tmpDir;
	t.after(() => {
		if (prevRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = prevRuntimeDir;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	const rpcs = [];
	const srv = await startMockBridgeServer(sockPath, (msg, send) => {
		if (msg.cmd === 'subscribe') {
			send({
				type: 'snapshot',
				config: { noTabsEnabled: true },
				tabs: [makeTab({ id: 3, title: 'Docs', focused: true })],
				media: [makePlayer({ tabId: 3, isMusic: false, playing: true })],
				downloads: [],
				privacy: [],
				sessions: []
			});
			return;
		}
		rpcs.push(msg);
		send({
			type: 'rpc_response',
			id: msg.id,
			ok: true,
			result: msg.cmd === 'set_config' ? { noTabsEnabled: Boolean(msg.params?.noTabsEnabled) } : { ok: true }
		});
	});
	t.after(() => srv.close());

	assert.equal(mod.browserModule.probe(), true);
	assert.equal(mod.browserModule.settings.page, 'workspace/browser');

	const mock = createMockCtx({ noTabsEnabled: true });
	const cleanup = await mod.browserModule.start(mock.ctx);
	t.after(() => cleanup());

	const browser = mock.ctx.use('browser');
	await waitFor(() => browser.connected);

	const ipc = mock.ipcTargets.get('browser')?.map;
	assert.ok(ipc);
	for (const key of [
		'status',
		'tabs',
		'media',
		'downloads',
		'privacy',
		'sessions',
		'restore',
		'mute',
		'navigate',
		'media-control',
		'config'
	]) {
		assert.equal(typeof ipc[key], 'function', `Missing IPC handler: ${key}`);
	}

	assert.equal(ipc.status().tabsCount, 1);
	await ipc.mute('3', 'on');
	await ipc.navigate('https://example.org', 'new-window');
	await ipc['media-control']('3', 'seek', '42');
	await ipc.restore('sess-9');
	await ipc.config('noTabs', 'off');
	assert.equal(browser.noTabsEnabled, false);

	// host:setting-changed syncs noTabsEnabled back to true
	mock.dispatch('host:setting-changed', {
		moduleId: 'browser',
		key: 'noTabsEnabled',
		value: true
	});
	await waitFor(() => browser.noTabsEnabled === true);
	assert.ok(rpcs.some((r) => r.cmd === 'set_config' && r.params?.noTabsEnabled === true));
	assert.equal(browser.tabThemeTint, true);

	// Re-emitting equivalent tabs_updated (even with bumped timestamps) or media_updated keeps array refs stable
	const prevTabsRef = browser.tabs;
	const prevMediaRef = browser.mediaPlayers;
	srv.broadcast({
		type: 'tabs_updated',
		tabs: [{ ...makeTab({ id: 3, title: 'Docs', focused: true }), lastFocusedAt: Date.now() + 5000 }]
	});
	srv.broadcast({
		type: 'media_updated',
		media: [makePlayer({ tabId: 3, isMusic: false, playing: true })]
	});
	await new Promise((r) => setTimeout(r, 40));
	assert.equal(browser.tabs, prevTabsRef);
	assert.equal(browser.mediaPlayers, prevMediaRef);

	mock.ctx.config.tabThemeTint = false;
	mock.dispatch('host:setting-changed', {
		moduleId: 'browser',
		key: 'tabThemeTint',
		value: false
	});
	await waitFor(() => browser.tabThemeTint === false);
});

const SAMPLE_PNG_B64 =
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=';

test('BrowserAssetCache: format sniffing, dimension probing, data URI cache, LRU & explicit overrides', async (t) => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-asset-cache-'));
	t.after(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	// PNG 128x128 header
	const pngHdr = new Uint8Array(24);
	pngHdr.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
	pngHdr.set([0x49, 0x48, 0x44, 0x52], 12);
	pngHdr[19] = 128;
	pngHdr[23] = 96;
	assert.equal(mod.detectImageFormat(pngHdr), 'png');
	assert.equal(mod.probeImageMaxEdge(pngHdr, 'png'), 128);

	// JPEG SOF0 200x100
	const jpgHdr = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x07, 0x08, 0x00, 100, 0x00, 200]);
	assert.equal(mod.detectImageFormat(jpgHdr), 'jpeg');
	assert.equal(mod.probeImageMaxEdge(jpgHdr, 'jpeg'), 200);

	// GIF89a 64x32
	const gifHdr = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 64, 0, 32, 0]);
	assert.equal(mod.detectImageFormat(gifHdr), 'gif');
	assert.equal(mod.probeImageMaxEdge(gifHdr, 'gif'), 64);

	// ICO 32x32
	const icoHdr = new Uint8Array([0, 0, 1, 0, 1, 0, 32, 32, 0, 0]);
	assert.equal(mod.detectImageFormat(icoHdr), 'ico');
	assert.equal(mod.probeImageMaxEdge(icoHdr, 'ico'), 32);

	// WEBP VP8X 320x180
	const webpHdr = new Uint8Array(30);
	webpHdr.set([0x52, 0x49, 0x46, 0x46], 0);
	webpHdr.set([0x57, 0x45, 0x42, 0x50], 8);
	webpHdr.set([0x56, 0x50, 0x38, 0x58], 12);
	webpHdr[24] = 319 & 0xff;
	webpHdr[25] = (319 >> 8) & 0xff;
	webpHdr[27] = 179 & 0xff;
	webpHdr[28] = (179 >> 8) & 0xff;
	assert.equal(mod.detectImageFormat(webpHdr), 'webp');
	assert.equal(mod.probeImageMaxEdge(webpHdr, 'webp'), 320);

	// AVIF ftyp box
	const avifHdr = new Uint8Array([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
	assert.equal(mod.detectImageFormat(avifHdr), 'avif');

	// SVG
	const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
	assert.equal(mod.detectImageFormat(svgBytes), 'svg');

	// data: URI caching + LRU eviction (> 80 files in art/)
	const cacheDir = path.join(tmpDir, 'cache');
	const artDir = path.join(cacheDir, 'art');
	fs.mkdirSync(artDir, { recursive: true });
	for (let i = 0; i < 82; i++) {
		const f = path.join(artDir, `old-${String(i).padStart(3, '0')}.png`);
		fs.writeFileSync(f, pngHdr);
		const t = new Date(1_700_000_000_000 + i * 1000);
		fs.utimesSync(f, t, t);
	}

	let readyCount = 0;
	const cache = new mod.BrowserAssetCache({
		cacheDir,
		fetchEnabled: false,
		onAssetReady: () => {
			readyCount += 1;
		}
	});
	t.after(() => cache.dispose());

	const dataFav = `data:image/png;base64,${SAMPLE_PNG_B64}`;
	const dataArt = `data:image/png;base64,${SAMPLE_PNG_B64}#cover`;
	cache.scheduleFaviconFetch(dataFav, 'https://example.org/watch', 'Example Video');
	cache.scheduleArtworkFetch(dataArt);

	await waitFor(() => readyCount >= 2);
	const cachedFav = cache.resolveIconFast(dataFav, 'https://example.org/watch', 'Example Video');
	const cachedArt = cache.getCachedArtworkPath(dataArt);
	assert.ok(cachedFav && fs.existsSync(cachedFav));
	assert.ok(cachedArt && fs.existsSync(cachedArt));
	assert.deepEqual([...fs.readFileSync(cachedArt).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

	// LRU trimmed art/ to 80 files and removed the oldest seeded files
	const remainingArt = fs.readdirSync(artDir).filter((n) => !n.startsWith('.'));
	assert.equal(remainingArt.length, 80);
	assert.equal(fs.existsSync(path.join(artDir, 'old-000.png')), false);
	assert.equal(fs.existsSync(path.join(artDir, 'old-001.png')), false);
	assert.equal(fs.existsSync(path.join(artDir, 'old-002.png')), false);

	// Explicit iconPath / artLocalPath in incoming snapshot are preserved instead of overwritten
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	const srv = await startMockBridgeServer(sockPath, (msg, send) => {
		if (msg.cmd === 'subscribe') {
			send({
				type: 'snapshot',
				tabs: [
					makeTab({
						id: 7,
						url: 'https://example.org/watch',
						favIconUrl: dataFav,
						iconPath: '/explicit/tab-icon.png'
					})
				],
				media: [
					makePlayer({
						tabId: 7,
						artUrl: dataArt,
						artLocalPath: '/explicit/cover.png'
					})
				]
			});
		}
	});
	t.after(() => srv.close());

	const mock = createMockCtx();
	const prov = new mod.BrowserBridgeProvider(mock.ctx, {
		sockPath,
		cacheDir,
		fetchAssets: false
	});
	t.after(() => prov.stop());
	await prov.start();
	await waitFor(() => prov.tabs.length === 1);
	assert.equal(prov.tabs[0].iconPath, '/explicit/tab-icon.png');
	assert.equal(prov.mediaPlayers[0].artLocalPath, '/explicit/cover.png');
});

test('C11 browser-bridge: Native Messaging stdio <-> Unix socket snapshot, dedupe & multiplexed RPCs', async (t) => {
	const binPath = path.join(root, 'dist', 'native', 'browser-bridge');
	assert.ok(fs.existsSync(binPath), `Missing compiled native relay at ${binPath}; run 'sauce build' first`);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-c11-relay-'));
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	t.after(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	const proc = spawn(binPath, [], {
		env: { ...process.env, SAUCE_BROWSER_SOCK: sockPath },
		stdio: ['pipe', 'pipe', 'pipe']
	});
	t.after(() => {
		if (proc.exitCode === null) proc.kill('SIGKILL');
	});

	const writeNative = (obj) => {
		const payload = Buffer.from(JSON.stringify(obj), 'utf8');
		const hdr = Buffer.alloc(4);
		hdr.writeUInt32LE(payload.length, 0);
		proc.stdin.write(Buffer.concat([hdr, payload]));
	};

	const nativeOut = [];
	let stdoutBuf = Buffer.alloc(0);
	proc.stdout.on('data', (chunk) => {
		stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
		while (stdoutBuf.length >= 4) {
			const msgLen = stdoutBuf.readUInt32LE(0);
			if (stdoutBuf.length < 4 + msgLen) break;
			const jsonText = stdoutBuf.subarray(4, 4 + msgLen).toString('utf8');
			stdoutBuf = stdoutBuf.subarray(4 + msgLen);
			nativeOut.push(JSON.parse(jsonText));
		}
	});

	await waitFor(() => fs.existsSync(sockPath));

	// Connect subscriber and read initial snapshot
	const subSock = net.createConnection({ path: sockPath });
	t.after(() => subSock.destroy());
	const subFrames = [];
	let subBuf = '';
	subSock.on('data', (chunk) => {
		subBuf += chunk.toString('utf8');
		for (;;) {
			const nl = subBuf.indexOf('\n');
			if (nl === -1) break;
			const line = subBuf.slice(0, nl).trim();
			subBuf = subBuf.slice(nl + 1);
			if (line) subFrames.push(JSON.parse(line));
		}
	});
	subSock.write('{"cmd":"subscribe"}\n');
	await waitFor(() => subFrames.length >= 1);
	assert.equal(subFrames[0].type, 'snapshot');
	assert.deepEqual(subFrames[0].tabs, []);
	assert.deepEqual(subFrames[0].config, { noTabsEnabled: true });

	// Native tabs_updated -> broadcast; duplicate payload -> byte-deduped
	const sampleTabs = [{ id: 10, windowId: 1, title: 'Tab A', url: 'https://a.test' }];
	writeNative({ type: 'tabs_updated', tabs: sampleTabs });
	await waitFor(() => subFrames.length >= 2);
	assert.equal(subFrames[1].type, 'tabs_updated');
	assert.deepEqual(subFrames[1].tabs, sampleTabs);

	writeNative({ type: 'tabs_updated', tabs: sampleTabs });
	writeNative({ type: 'favicon_sync', tabs: sampleTabs });
	writeNative({ type: 'media_updated', media: [{ tabId: 10, playing: true, title: 'Song' }] });
	await waitFor(() => subFrames.length >= 3);
	assert.equal(subFrames.length, 3);
	assert.equal(subFrames[2].type, 'media_updated');

	// Subscriber multiplexed RPC roundtrip
	subSock.write(JSON.stringify({ id: 'sub-req-1', cmd: 'ping', params: { ok: 1 } }) + '\n');
	await waitFor(() => nativeOut.length >= 1);
	assert.equal(nativeOut[0].cmd, 'ping');
	assert.deepEqual(nativeOut[0].params, { ok: 1 });
	writeNative({ type: 'rpc_response', id: nativeOut[0].id, ok: true, result: { pong: true } });
	await waitFor(() => subFrames.length >= 4);
	assert.deepEqual(subFrames[3], {
		type: 'rpc_response',
		id: 'sub-req-1',
		ok: true,
		result: { pong: true },
		error: null
	});

	// One-shot RPC roundtrip + close
	const oneSock = net.createConnection({ path: sockPath });
	let oneReply = '';
	let oneEnded = false;
	oneSock.on('data', (chunk) => {
		oneReply += chunk.toString('utf8');
	});
	oneSock.on('end', () => {
		oneEnded = true;
	});
	oneSock.write('{"cmd":"one_shot","params":{"n":7}}\n');
	await waitFor(() => nativeOut.length >= 2);
	assert.equal(nativeOut[1].cmd, 'one_shot');
	writeNative({ type: 'rpc_response', id: nativeOut[1].id, ok: true, result: { n: 7 } });
	await waitFor(() => oneEnded);
	assert.deepEqual(JSON.parse(oneReply.trim()), {
		ok: true,
		result: { n: 7 },
		error: null
	});

	// Stdin EOF exits cleanly and removes socket
	const exited = new Promise((resolve) => proc.once('exit', resolve));
	proc.stdin.end();
	const code = await exited;
	assert.equal(code, 0);
	assert.equal(fs.existsSync(sockPath), false);
});

test('C11 browser-bridge: manifests_updated broadcast, byte-dedupe & snapshot persistence', async (t) => {
	const binPath = path.join(root, 'dist', 'native', 'browser-bridge');
	assert.ok(fs.existsSync(binPath), `Missing compiled native relay at ${binPath}; run 'sauce build' first`);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-c11-manifests-'));
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	t.after(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	const proc = spawn(binPath, [], {
		env: { ...process.env, SAUCE_BROWSER_SOCK: sockPath },
		stdio: ['pipe', 'pipe', 'pipe']
	});
	t.after(() => {
		if (proc.exitCode === null) proc.kill('SIGKILL');
	});

	const writeNative = (obj) => {
		const payload = Buffer.from(JSON.stringify(obj), 'utf8');
		const hdr = Buffer.alloc(4);
		hdr.writeUInt32LE(payload.length, 0);
		proc.stdin.write(Buffer.concat([hdr, payload]));
	};

	await waitFor(() => fs.existsSync(sockPath));

	const sub1 = net.createConnection({ path: sockPath });
	t.after(() => sub1.destroy());
	const frames1 = [];
	let buf1 = '';
	sub1.on('data', (chunk) => {
		buf1 += chunk.toString('utf8');
		for (;;) {
			const nl = buf1.indexOf('\n');
			if (nl === -1) break;
			const line = buf1.slice(0, nl).trim();
			buf1 = buf1.slice(nl + 1);
			if (line) frames1.push(JSON.parse(line));
		}
	});
	sub1.write('{"cmd":"subscribe"}\n');
	await waitFor(() => frames1.length >= 1);
	assert.equal(frames1[0].type, 'snapshot');
	assert.deepEqual(frames1[0].manifests, []);

	const sampleManifests = [
		{
			origin: 'https://notes.example',
			manifestUrl: 'https://notes.example/app.webmanifest',
			name: 'Notes App',
			shortName: 'Notes',
			startUrl: 'https://notes.example/',
			scope: 'https://notes.example/',
			themeColor: '#3b82f6'
		}
	];
	writeNative({ type: 'manifests_updated', manifests: sampleManifests });
	await waitFor(() => frames1.length >= 2);
	assert.equal(frames1[1].type, 'manifests_updated');
	assert.deepEqual(frames1[1].manifests, sampleManifests);

	// Duplicate payload is deduped cleanly; second subscriber sees manifests in initial snapshot
	writeNative({ type: 'manifests_updated', manifests: sampleManifests });
	const sub2 = net.createConnection({ path: sockPath });
	t.after(() => sub2.destroy());
	const frames2 = [];
	let buf2 = '';
	sub2.on('data', (chunk) => {
		buf2 += chunk.toString('utf8');
		for (;;) {
			const nl = buf2.indexOf('\n');
			if (nl === -1) break;
			const line = buf2.slice(0, nl).trim();
			buf2 = buf2.slice(nl + 1);
			if (line) frames2.push(JSON.parse(line));
		}
	});
	sub2.write('{"cmd":"subscribe"}\n');
	await waitFor(() => frames2.length >= 1);
	assert.equal(frames2[0].type, 'snapshot');
	assert.deepEqual(frames2[0].manifests, sampleManifests);
	assert.equal(frames1.length, 2);

	const exited = new Promise((resolve) => proc.once('exit', resolve));
	proc.stdin.end();
	const code = await exited;
	assert.equal(code, 0);
});

test('Web App Manifests: normalizeBrowserManifest, matchManifestForUrl & buildShareTargetUrl', () => {
	assert.equal(mod.normalizeBrowserManifest(null), null);
	assert.equal(
		mod.normalizeBrowserManifest({ origin: 'chrome://settings', manifestUrl: 'chrome://settings/m.json' }),
		null
	);

	const rawShortcuts = Array.from({ length: 14 }, (_, i) => ({
		name: `Action ${i}`,
		shortName: `Act ${i}`,
		description: `Desc ${i}`,
		url: `https://app.example/do/${i}`,
		iconUrl: `https://app.example/ic/${i}.png`
	}));
	rawShortcuts.push({
		name: 'Bad JS URL',
		url: 'javascript:alert(1)'
	});

	const normalized = mod.normalizeBrowserManifest({
		origin: 'https://app.example/sub/page',
		manifestUrl: 'https://app.example/manifest.json',
		name: 'Super Workspace App',
		themeColor: '#abc',
		backgroundColor: '#112233',
		categories: ['productivity', 'notes', 'productivity'],
		shortcuts: rawShortcuts,
		shareTarget: {
			action: 'https://app.example/share',
			method: 'get',
			params: { title: 't', text: 'body', url: 'link' }
		},
		protocolHandlers: [
			{ protocol: 'web+note', url: 'https://app.example/open?uri=%s' },
			{ protocol: 'bad!proto', url: 'https://app.example/open?uri=%s' },
			{ protocol: 'web+noplace', url: 'https://app.example/open' }
		],
		updatedAtMs: 5000
	});

	assert.ok(normalized);
	assert.equal(normalized.origin, 'https://app.example');
	assert.equal(normalized.hostname, 'app.example');
	assert.equal(normalized.themeColor, '#aabbcc');
	assert.equal(normalized.backgroundColor, '#112233');
	assert.deepEqual(normalized.categories, ['productivity', 'notes']);
	assert.equal(normalized.shortcuts.length, 10);
	assert.deepEqual(normalized.shareTarget, {
		action: 'https://app.example/share',
		method: 'GET',
		params: { title: 't', text: 'body', url: 'link' }
	});
	assert.deepEqual(normalized.protocolHandlers, [
		{ protocol: 'web+note', url: 'https://app.example/open?uri=%s' }
	]);

	// POST shareTarget is rejected cleanly
	const postManifest = mod.normalizeBrowserManifest({
		origin: 'https://post.example',
		manifestUrl: 'https://post.example/m.json',
		shareTarget: {
			action: 'https://post.example/share',
			method: 'POST',
			params: { text: 'body' }
		}
	});
	assert.equal(postManifest?.shareTarget, null);

	// Longest scope prefix wins on same origin; cross-origin never leaks
	const rootMf = mod.normalizeBrowserManifest({
		origin: 'https://suite.example',
		manifestUrl: 'https://suite.example/m.json',
		name: 'Suite Home',
		scope: 'https://suite.example/'
	});
	const docsMf = mod.normalizeBrowserManifest({
		origin: 'https://suite.example',
		manifestUrl: 'https://suite.example/docs/m.json',
		name: 'Suite Docs',
		scope: 'https://suite.example/docs/'
	});
	const matchedDocs = mod.matchManifestForUrl('https://suite.example/docs/123', [rootMf, docsMf]);
	assert.equal(matchedDocs?.name, 'Suite Docs');
	assert.equal(mod.matchManifestForUrl('https://other.example/docs/123', [rootMf, docsMf]), null);

	// buildShareTargetUrl formatting
	assert.equal(
		mod.buildShareTargetUrl(normalized.shareTarget, {
			title: 'Hello',
			url: 'https://sauce.local'
		}),
		'https://app.example/share?t=Hello&link=https%3A%2F%2Fsauce.local'
	);
	assert.equal(
		mod.buildShareTargetUrl(
			{ action: 'https://app.example/share', method: 'GET', params: { text: 'body' } },
			{ url: 'https://sauce.local' }
		),
		'https://app.example/share?body=https%3A%2F%2Fsauce.local'
	);
	assert.equal(mod.buildShareTargetUrl(normalized.shareTarget, {}), null);
	assert.equal(mod.buildShareTargetUrl(null, { text: 'hi' }), null);
});

test('BrowserBridgeProvider: manifest persistence, cold hydration, window matching & shareToManifest', async (t) => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-manifest-prov-'));
	const cacheDir = path.join(tmpDir, 'cache');
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	t.after(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	const samplePngBase64 =
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=';
	const iconDataUrl = `data:image/png;base64,${samplePngBase64}`;

	const rpcs = [];
	const srv = await startMockBridgeServer(sockPath, (msg, send) => {
		if (msg.cmd === 'subscribe') {
			send({
				type: 'snapshot',
				tabs: [
					makeTab({
						id: 42,
						title: 'Compose - Mail',
						url: 'https://mail.example/inbox',
						hostname: 'mail.example',
						focused: true
					})
				],
				manifests: [
					{
						origin: 'https://mail.example',
						manifestUrl: 'https://mail.example/manifest.json',
						name: 'Example Mail',
						shortName: 'Mail',
						startUrl: 'https://mail.example/',
						scope: 'https://mail.example/',
						themeColor: '#2563eb',
						iconUrl: iconDataUrl,
						shortcuts: [
							{
								name: 'New Message',
								url: 'https://mail.example/compose',
								iconUrl: iconDataUrl
							}
						],
						shareTarget: {
							action: 'https://mail.example/compose',
							method: 'GET',
							params: { text: 'body', url: 'url' }
						},
						updatedAtMs: 9999
					}
				]
			});
			return;
		}
		rpcs.push(msg);
		send({ type: 'rpc_response', id: msg.id, ok: true, result: { ok: true } });
	});
	t.after(() => srv.close());

	const mock = createMockCtx();
	const prov = new mod.BrowserBridgeProvider(mock.ctx, {
		sockPath,
		cacheDir,
		fetchAssets: false
	});
	await prov.start();
	await waitFor(() => prov.manifests.length === 1 && prov.manifests[0].iconPath !== null);

	const mf = prov.manifests[0];
	assert.equal(mf.shortName, 'Mail');
	assert.ok(mf.iconPath && fs.existsSync(mf.iconPath));
	assert.equal(prov.tabs[0].themeColor, '#2563eb');
	assert.equal(prov.tabs[0].iconPath, mf.iconPath);

	// Matches by focused tab URL AND by chrome-<host> PWA appId
	assert.equal(
		prov.findManifestForWindow({ appId: 'net.imput.helium', title: 'Compose - Mail' })?.origin,
		'https://mail.example'
	);
	assert.equal(
		prov.findManifestForWindow({ appId: 'chrome-mail.example__-Default', title: 'Other' })?.origin,
		'https://mail.example'
	);

	// shareToManifest sends navigate RPC with encoded query params
	const shared = await prov.shareToManifest(mf, { text: 'check link', url: 'https://sauce.dev' });
	assert.equal(shared, true);
	const navRpc = rpcs.find((r) => r.cmd === 'navigate');
	assert.ok(navRpc);
	assert.equal(
		navRpc.params.url,
		'https://mail.example/compose?url=https%3A%2F%2Fsauce.dev&body=check+link'
	);

	// Stopping flushes persisted manifests; a cold offline provider hydrates from disk immediately
	prov.stop();
	assert.ok(fs.existsSync(path.join(cacheDir, 'manifests.json')));

	const coldProv = new mod.BrowserBridgeProvider(mock.ctx, {
		sockPath: path.join(tmpDir, 'offline.sock'),
		cacheDir,
		fetchAssets: false
	});
	t.after(() => coldProv.stop());
	assert.equal(coldProv.manifests.length, 1);
	assert.equal(coldProv.manifests[0].shortName, 'Mail');
	assert.equal(coldProv.manifests[0].iconPath, mf.iconPath);
});

test('PWA helpers: isLikelyWebApp, resolveProtocolUri & normalizeBrowserTab badges/wakelock', () => {
	const standaloneMf = mod.normalizeBrowserManifest({
		origin: 'https://mail.google.com',
		manifestUrl: 'https://mail.google.com/mail/u/0/manifest.json',
		name: 'Gmail',
		shortName: 'Gmail',
		display: 'standalone'
	});
	const browserOnlyMf = mod.normalizeBrowserManifest({
		origin: 'https://blog.example',
		manifestUrl: 'https://blog.example/manifest.json',
		name: 'Example Blog',
		display: 'browser'
	});
	const customProtoMf = mod.normalizeBrowserManifest({
		origin: 'https://notes.example',
		manifestUrl: 'https://notes.example/manifest.json',
		name: 'WebNotes',
		display: 'minimal-ui',
		protocolHandlers: [{ protocol: 'web+note', url: 'https://notes.example/open?q=%s' }]
	});

	assert.equal(mod.isLikelyWebApp(standaloneMf), true);
	assert.equal(mod.isLikelyWebApp(browserOnlyMf), false);
	assert.equal(mod.isLikelyWebApp(customProtoMf), true);

	const mailto = mod.resolveProtocolUri('mailto:alex@example.com', [standaloneMf]);
	assert.equal(mailto?.protocol, 'mailto');
	assert.equal(mailto?.appName, 'Gmail');
	assert.match(mailto?.url ?? '', /^https:\/\/mail\.google\.com\/mail\/\?extsrc=mailto&url=/);

	const webcal = mod.resolveProtocolUri('webcal://cal.example/team.ics', []);
	assert.equal(webcal?.protocol, 'webcal');
	assert.match(webcal?.url ?? '', /^https:\/\/calendar\.google\.com\/calendar\/r\?cid=/);

	const calQuery = mod.resolveProtocolUri('cal:dentist', []);
	assert.equal(calQuery?.protocol, 'cal');
	assert.equal(
		calQuery?.url,
		'https://calendar.google.com/calendar/u/0/r/search?q=dentist'
	);

	const geo = mod.resolveProtocolUri('geo:37.7749,-122.4194', []);
	assert.equal(geo?.protocol, 'geo');
	assert.equal(
		geo?.url,
		'https://www.google.com/maps/search/?api=1&query=37.7749%2C-122.4194'
	);

	const docsNew = mod.resolveProtocolUri('docs:new', []);
	assert.equal(docsNew?.protocol, 'docs');
	assert.equal(docsNew?.url, 'https://docs.google.com/document/create');

	const docsSearch = mod.resolveProtocolUri('docs:quarterly plan', []);
	assert.equal(docsSearch?.url, 'https://docs.google.com/document/u/0/?q=quarterly%20plan');

	const custom = mod.resolveProtocolUri('web+note:hello', [customProtoMf]);
	assert.equal(custom?.appName, 'WebNotes');
	assert.equal(custom?.url, 'https://notes.example/open?q=web%2Bnote%3Ahello');

	assert.equal(mod.resolveProtocolUri('https://example.com', []), null);
	assert.equal(mod.resolveProtocolUri('mailto:', []), null);

	const badged = mod.normalizeBrowserTab({
		id: 5,
		url: 'https://mail.google.com/',
		badgeCount: 7,
		wakeLockActive: true
	});
	assert.equal(badged?.badgeCount, 7);
	assert.equal(badged?.badgeFlag, true);
	assert.equal(badged?.wakeLockActive, true);

	const dotOnly = mod.normalizeBrowserTab({
		id: 6,
		url: 'https://slack.example/',
		badgeFlag: true
	});
	assert.equal(dotOnly?.badgeCount, null);
	assert.equal(dotOnly?.badgeFlag, true);
	assert.equal(dotOnly?.wakeLockActive, false);
});

test('BrowserBridgeProvider: wake lock idle-inhibit, web_notification bridge, openAppWindow & protocol routing', async (t) => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-pwa-caps-'));
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	t.after(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	let pushFrame = null;
	const rpcs = [];
	const srv = await startMockBridgeServer(sockPath, (msg, send) => {
		if (msg.cmd === 'subscribe') {
			pushFrame = send;
			send({
				type: 'snapshot',
				tabs: [
					makeTab({
						id: 9,
						url: 'https://meet.google.com/abc',
						siteName: 'Google Meet',
						wakeLockActive: true,
						badgeCount: 3
					})
				],
				manifests: [
					{
						origin: 'https://meet.google.com',
						manifestUrl: 'https://meet.google.com/manifest.json',
						name: 'Google Meet',
						shortName: 'Meet',
						display: 'standalone',
						startUrl: 'https://meet.google.com/'
					}
				]
			});
			return;
		}
		rpcs.push(msg);
		send({ type: 'rpc_response', id: msg.id, ok: true, result: { ok: true } });
	});
	t.after(() => srv.close());

	const mock = createMockCtx();
	const notifCalls = [];
	const registeredEnrichers = [];
	mock.ctx.provide('notifications', {
		notify(opts) {
			notifCalls.push(opts);
			return notifCalls.length;
		},
		registerEnricher(fn) {
			registeredEnrichers.push(fn);
			return () => {
				const idx = registeredEnrichers.indexOf(fn);
				if (idx >= 0) registeredEnrichers.splice(idx, 1);
			};
		}
	});
	const trackedHandles = [];
	const origEmit = mock.ctx.emit;
	mock.ctx.emit = (event, payload) => {
		const h = origEmit(event, payload);
		const wrap = {
			...h,
			disposedReasons: [],
			emit(next) {
				mock.emitted.push({ event: `${event}:update`, payload: next });
			},
			dispose(reason) {
				wrap.disposed = true;
				wrap.disposedReasons.push(reason);
			}
		};
		trackedHandles.push({ event, handle: wrap });
		return wrap;
	};

	const prov = new mod.BrowserBridgeProvider(mock.ctx, {
		sockPath,
		cacheDir: path.join(tmpDir, 'cache'),
		fetchAssets: false
	});
	t.after(() => prov.stop());
	await prov.start();
	await waitFor(() => prov.activeWakeLockTabs.length === 1);

	// Registered Chromium D-Bus push notification enricher rewrites appName via manifest
	assert.equal(registeredEnrichers.length, 1);
	const enriched = registeredEnrichers[0]({
		appName: 'Helium',
		summary: 'Call invite',
		body: 'Join meeting',
		appIcon: '',
		imagePath: null,
		desktopEntry: 'chrome-meet.google.com__-Default',
		category: '',
		hints: {}
	});
	assert.equal(enriched?.appName, 'Meet');

	const inhibitEntry = trackedHandles.find((h) => h.event === 'idle-inhibit');
	assert.ok(inhibitEntry && !inhibitEntry.handle.disposed);
	const inhibitPayload = mock.emitted.find((e) => e.event === 'idle-inhibit');
	assert.match(inhibitPayload?.payload?.reason ?? '', /Google Meet/);

	// Releasing wake lock disposes idle-inhibit handle
	pushFrame({
		type: 'tabs_updated',
		tabs: [makeTab({ id: 9, url: 'https://meet.google.com/abc', wakeLockActive: false })]
	});
	await waitFor(() => prov.activeWakeLockTabs.length === 0);
	assert.equal(inhibitEntry.handle.disposed, true);

	// web_notification frame calls notifications.notify() and wires onAction/onDismiss RPCs
	pushFrame({
		type: 'web_notification',
		notification: {
			id: 'wn_1',
			tabId: 9,
			windowId: 10,
			origin: 'https://meet.google.com',
			url: 'https://meet.google.com/abc',
			title: 'Sarah joined',
			body: 'Tap to switch to call',
			tag: 'join'
		}
	});
	await waitFor(() => notifCalls.length === 1);
	assert.equal(notifCalls[0].appName, 'Meet');
	assert.equal(notifCalls[0].summary, 'Sarah joined');
	assert.equal(notifCalls[0].replacesKey, 'browser:https://meet.google.com:join');
	assert.equal(mock.emitted.some((e) => e.event === 'browser:notification'), false);

	notifCalls[0].onAction?.('default');
	await waitFor(() => rpcs.some((r) => r.cmd === 'notification_action'));
	const actionRpc = rpcs.find((r) => r.cmd === 'notification_action');
	assert.deepEqual(actionRpc.params, { tabId: 9, notifId: 'wn_1', action: 'click' });

	notifCalls[0].onDismiss?.();
	await waitFor(() => rpcs.some((r) => r.cmd === 'notification_action' && r.params?.action === 'close'));

	// openAppWindow & openProtocolUri dispatch expected RPCs
	await prov.openAppWindow('https://meet.google.com/');
	const openAppRpc = rpcs.find((r) => r.cmd === 'open_app');
	assert.equal(openAppRpc?.params?.url, 'https://meet.google.com/');

	const opened = await prov.openProtocolUri('geo:40.7,-74.0');
	assert.equal(opened, true);
	const navProto = rpcs.find((r) => r.cmd === 'navigate');
	assert.equal(navProto?.params?.url, 'https://www.google.com/maps/search/?api=1&query=40.7%2C-74.0');
});

test('C11 browser-bridge: transient web_notification broadcast without channel pollution', async (t) => {
	const binPath = path.join(root, 'dist', 'native', 'browser-bridge');
	assert.ok(fs.existsSync(binPath), `Missing compiled native relay at ${binPath}`);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-c11-webnotif-'));
	const sockPath = path.join(tmpDir, 'sauce-browser.sock');
	t.after(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	const proc = spawn(binPath, [], {
		env: { ...process.env, SAUCE_BROWSER_SOCK: sockPath },
		stdio: ['pipe', 'pipe', 'pipe']
	});
	t.after(() => {
		if (proc.exitCode === null) proc.kill('SIGKILL');
	});

	const writeNative = (obj) => {
		const payload = Buffer.from(JSON.stringify(obj), 'utf8');
		const hdr = Buffer.alloc(4);
		hdr.writeUInt32LE(payload.length, 0);
		proc.stdin.write(Buffer.concat([hdr, payload]));
	};

	await waitFor(() => fs.existsSync(sockPath));

	const sub = net.createConnection({ path: sockPath });
	t.after(() => sub.destroy());
	const frames = [];
	let buf = '';
	sub.on('data', (chunk) => {
		buf += chunk.toString('utf8');
		for (;;) {
			const nl = buf.indexOf('\n');
			if (nl === -1) break;
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (line) frames.push(JSON.parse(line));
		}
	});
	sub.write('{"cmd":"subscribe"}\n');
	await waitFor(() => frames.length >= 1);

	const payload = {
		id: 'wn_99',
		tabId: 12,
		title: 'New DM',
		body: 'Ping!',
		origin: 'https://chat.example'
	};
	writeNative({ type: 'web_notification', notification: payload });
	await waitFor(() => frames.length >= 2);
	assert.equal(frames[1].type, 'web_notification');
	assert.deepEqual(frames[1].notification, payload);

	const exited = new Promise((resolve) => proc.once('exit', resolve));
	proc.stdin.end();
	const code = await exited;
	assert.equal(code, 0);
});

test('webapp-desktop generates XDG .desktop files with escaped Exec args and shortcuts', () => {
	const id = mod.webappDesktopIdForOrigin('https://www.youtube.com');
	assert.match(id, /^sauce-webapp-youtube-com-[0-9a-f]{8}\.desktop$/);
	assert.equal(mod.webappDesktopIdForOrigin('https://www.youtube.com/'), id);

	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webapp-desktop-test-'));
	try {
		const iconPath = path.join(tmpDir, 'yt.png');
		fs.writeFileSync(iconPath, 'PNG');

		const manifest = {
			origin: 'https://www.youtube.com',
			hostname: 'www.youtube.com',
			manifestUrl: 'https://www.youtube.com/manifest.webmanifest',
			name: 'YouTube',
			shortName: 'YouTube',
			description: 'Videos & Music',
			startUrl: 'https://www.youtube.com/?feature=100%safe',
			scope: 'https://www.youtube.com/',
			display: 'standalone',
			themeColor: '#ff0000',
			iconUrl: 'https://www.youtube.com/icon.png',
			iconPath,
			categories: ['video'],
			shortcuts: [
				{
					name: 'Subscriptions',
					shortName: 'Subs',
					description: '',
					url: 'https://www.youtube.com/feed/subscriptions',
					iconUrl: '',
					iconPath: null
				}
			],
			shareTarget: null,
			protocolHandlers: []
		};

		const entryText = mod.formatWebAppDesktopEntry(
			manifest,
			'/home/user/.local/bin/sauce-browser-bridge'
		);
		assert.match(entryText, /^\[Desktop Entry\]/m);
		assert.match(entryText, /^Name=YouTube$/m);
		assert.match(entryText, /^StartupWMClass=chrome-www\.youtube\.com__-Default$/m);
		assert.match(
			entryText,
			/^Exec="\/home\/user\/\.local\/bin\/sauce-browser-bridge" --open-app "https:\/\/www\.youtube\.com\/\?feature=100%%safe"$/m
		);
		assert.match(entryText, /^Actions=shortcut-0;$/m);
		assert.match(entryText, /^\[Desktop Action shortcut-0\]$/m);
		assert.match(entryText, /^Name=Subscriptions$/m);

		const writtenId = mod.ensureWebAppDesktopEntry(manifest, {
			applicationsDir: tmpDir,
			bridgeBinPath: '/home/user/.local/bin/sauce-browser-bridge'
		});
		assert.equal(writtenId, id);
		assert.ok(fs.existsSync(path.join(tmpDir, id)));
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('browser launcher provider handles apps:, share:, protocol URIs, and window decorator exposes metadata & menu items', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-decoupled-test-'));
	try {
		const iconPath = path.join(tmpDir, 'mail.png');
		fs.writeFileSync(iconPath, 'PNG');

		const mailManifest = {
			origin: 'https://mail.example.com',
			hostname: 'mail.example.com',
			manifestUrl: 'https://mail.example.com/manifest.json',
			name: 'Example Mail',
			shortName: 'Mail',
			description: 'Fast Webmail',
			startUrl: 'https://mail.example.com/',
			scope: 'https://mail.example.com/',
			display: 'standalone',
			themeColor: '#1a73e8',
			iconUrl: 'https://mail.example.com/icon.png',
			iconPath,
			categories: ['productivity'],
			shortcuts: [
				{
					name: 'Compose Message',
					shortName: 'Compose',
					description: 'New email',
					url: 'https://mail.example.com/#compose',
					iconUrl: '',
					iconPath: null
				}
			],
			shareTarget: {
				action: 'https://mail.example.com/share',
				method: 'GET',
				params: { title: 'subject', text: 'body', url: 'url' }
			},
			protocolHandlers: [{ protocol: 'mailto', url: 'https://mail.example.com/?mailto=%s' }]
		};

		const tab = {
			id: 77,
			windowId: 12,
			title: 'Inbox - Example Mail',
			url: 'https://mail.example.com/inbox',
			hostname: 'mail.example.com',
			siteName: 'Example Mail',
			iconPath: null,
			active: true,
			focused: true,
			audible: false,
			muted: false,
			loading: false,
			pinned: false,
			themeColor: '#1a73e8',
			badgeCount: 5,
			badgeFlag: false,
			wakeLockActive: true
		};

		const launchedCalls = [];
		const mockBrowser = {
			connected: true,
			tabThemeTint: true,
			tabs: [tab],
			manifests: [mailManifest],
			findTabForWindow: (w) => (w.id === 12 || w.id === 77 ? tab : null),
			findManifestForUrl: (u) => (u.startsWith('https://mail.example.com') ? mailManifest : null),
			findManifestForWindow: () => null,
			async tabAction(tabId, action) {
				launchedCalls.push(['tabAction', tabId, action]);
			},
			async launchManifestApp(mf, opts) {
				launchedCalls.push(['launchManifestApp', mf.origin, opts]);
			},
			async openAppWindow(url) {
				launchedCalls.push(['openAppWindow', url]);
			},
			async shareToManifest(mf, payload) {
				launchedCalls.push(['shareToManifest', mf.origin, payload]);
				return true;
			},
			resolveProtocolUri: (uri) =>
				uri.startsWith('mailto:')
					? {
							protocol: 'mailto',
							url: `https://mail.example.com/?mailto=${encodeURIComponent(uri)}`,
							appName: 'Example Mail',
							manifest: mailManifest,
							iconPath
						}
					: null,
			async openProtocolUri(uri) {
				launchedCalls.push(['openProtocolUri', uri]);
				return true;
			}
		};

		let closedCount = 0;
		const launcherProvider = mod.createBrowserWebAppsLauncherProvider(mockBrowser, {
			closeLauncher: () => {
				closedCount += 1;
			}
		});

		const appResults = launcherProvider.search('apps:');
		assert.equal(appResults[0].id, 'browser-app:https://mail.example.com');
		assert.equal(appResults[0].icon, iconPath);

		const scResults = launcherProvider.search('compose');
		assert.ok(scResults.some((r) => r.id.startsWith('browser-app-shortcut:')));

		const shareResults = launcherProvider.search('share:hello');
		assert.equal(shareResults.length, 1);
		await shareResults[0].activate();
		assert.equal(launchedCalls[0][0], 'shareToManifest');

		const protoResults = launcherProvider.search('mailto:test@example.com');
		assert.equal(protoResults[0].id, 'browser-proto:mailto:mailto:test@example.com');
		await protoResults[0].activate();
		assert.equal(launchedCalls[1][0], 'openProtocolUri');

		// Built-in browser sub-scopes like `t:` must not emit web apps (tabs only)
		const tabScopeResults = launcherProvider.search('t:mail');
		assert.equal(tabScopeResults.some((r) => r.id.startsWith('browser-app:')), false);
		assert.ok(tabScopeResults.some((r) => r.id === 'browser-tab:77'));
		assert.equal(closedCount, 0);

		const pinnedIds = [];
		const decorator = mod.createBrowserWindowDecorator(mockBrowser, (desktopId) => {
			pinnedIds.push(desktopId);
		});
		const unsub = mod.registerWindowDecorator(decorator);
		try {
			const decor = mod.resolveWindowDecoration({ id: 77, appId: 'helium', title: tab.title });
			assert.equal(decor.iconPath, iconPath);
			assert.equal(decor.subtitle, 'mail.example.com');
			assert.equal(decor.themeColor, '#1a73e8');
			assert.equal(decor.badgeCount, 5);
			assert.equal(decor.statusIcon, 'visibility');
			assert.match(decor.statusTooltip, /Wake Lock/);
			assert.equal(decor.audio?.owned, true);
			await decor.audio?.toggleMute?.();
			assert.deepEqual(launchedCalls[launchedCalls.length - 1], ['tabAction', 77, 'mute_toggle']);

			const menu = mod.collectWindowMenuItems({ id: 77, appId: 'helium', title: tab.title });
			const flatMenu = menu.flatMap((i) => (Array.isArray(i.iconRow) ? [i, ...i.iconRow] : [i]));
			for (const [id, action] of [
				['page-back', 'back'],
				['page-forward', 'forward'],
				['page-reload', 'reload'],
				['page-bookmark', 'bookmark'],
				['page-toggle-chrome', 'toggle_chrome']
			]) {
				const item = flatMenu.find((i) => i.id === id);
				assert.ok(item, `missing page menu item ${id}`);
				item.action();
				assert.deepEqual(launchedCalls[launchedCalls.length - 1], ['tabAction', 77, action]);
			}
			assert.ok(flatMenu.some((i) => i.id === 'page-copy-url'));

			const scItem = menu.find((i) => i.id === 'webapp-shortcut-0');
			assert.ok(scItem && scItem.label === 'Compose Message');
			scItem.action();
			assert.equal(launchedCalls[launchedCalls.length - 1][0], 'launchManifestApp');

			assert.ok(menu.some((i) => i.id === 'webapp-share-clipboard'));
			assert.ok(menu.some((i) => i.id === 'webapp-pin-dock'));
		} finally {
			unsub();
		}
		assert.deepEqual(mod.resolveWindowDecoration({ id: 77, appId: 'helium' }), {});
		assert.deepEqual(mod.collectWindowMenuItems({ id: 77, appId: 'helium' }), []);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
