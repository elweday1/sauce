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

async function loadScreenTimeBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/modules/screen-time/analytics.ts';
				export { ScreenTimeProvider } from './src/modules/screen-time/provider.svelte.ts';
				export { registerWindowDecorator, resolveWindowDecoration } from './src/ui/lib/window-decorators.svelte.ts';
			`,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__screen_time_test_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['browser', 'module', 'main'],
		conditions: ['browser'],
		write: false,
		plugins: [
			{
				name: 'screen-time-test-harness',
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
						contents: 'export const HOST_API_VERSION = 1;',
						loader: 'js'
					}));

					build.onResolve({ filter: /^#ui$/ }, () => ({
						path: '#ui',
						namespace: 'stub-ui'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ui' }, () => ({
						resolveDir: root,
						contents: `
							export { createWmBusClient } from './src/ui/lib/wm-bus.svelte.ts';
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
							import { JsonStore as RealJsonStore } from './src/gtk/storage/index.ts';
							export { getStateDir, getConfigDir, getDataDir, getCacheDir } from './src/gtk/storage/index.ts';
							export { SignalScope } from './src/gtk/runtime/signal-scope.ts';
							export class JsonStore extends RealJsonStore {
								constructor(opts) {
									super({
										...opts,
										fs: opts?.fs ?? globalThis.__SCREEN_TIME_TEST_FS__
									});
								}
							}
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
							export const apps = {
								find() { return null; },
								list() { return []; },
								watchInstalled() { return () => {}; }
							};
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

const mod = await loadScreenTimeBundle();

globalThis.__SCREEN_TIME_TEST_FS__ = {
	readText(filePath) {
		try {
			return fs.readFileSync(filePath, 'utf8');
		} catch {
			return null;
		}
	},
	writeAtomic(filePath, text) {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, text, 'utf8');
		return true;
	}
};

function makeMockContext(services = {}, initialConfig = {}) {
	const listeners = new Map();
	return {
		id: 'screen-time',
		config: initialConfig,
		useOptional(cap) {
			return services[cap] ?? undefined;
		},
		on(event, fn) {
			let set = listeners.get(event);
			if (!set) {
				set = new Set();
				listeners.set(event, set);
			}
			set.add(fn);
			return () => {
				set.delete(fn);
			};
		},
		emit(event, payload) {
			const set = listeners.get(event);
			if (!set) return;
			const handle = {
				onUpdate: () => () => {},
				onDispose: () => () => {}
			};
			for (const fn of [...set]) fn(payload, handle);
		}
	};
}

function makeTempStoreFile(prefix = 'screen-time-test-') {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	return {
		dir,
		storagePath: path.join(dir, 'screen_time.json'),
		cleanup() {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	};
}

test('analytics helpers classify targets, normalize site hosts, and split hour/day boundaries', () => {
	assert.equal(mod.normalizeAppKey('org.gnome.Nautilus.desktop'), 'org.gnome.nautilus');
	assert.equal(mod.humanizeAppLabel('org.gnome.Nautilus.desktop'), 'Nautilus');
	assert.equal(mod.normalizeAppKey('com.mitchellh.ghostty'), 'com.mitchellh.ghostty');
	assert.equal(mod.normalizeSiteHost('www.YouTube.com/'), 'youtube.com');
	assert.equal(mod.normalizeSiteHost('music.youtube.com'), 'music.youtube.com');
	assert.equal(mod.normalizeSiteHost('not a host'), null);
	assert.equal(mod.formatSiteLabel('github.com'), 'GitHub');
	assert.equal(mod.formatSiteLabel('youtube.com'), 'YouTube');
	assert.equal(mod.formatDurationCompact(0), '0m');
	assert.equal(mod.formatDurationCompact(45), '<1m');
	assert.equal(mod.formatDurationCompact(45, true), '45s');
	assert.equal(mod.formatDurationCompact(5400), '1h 30m');

	const devTarget = mod.resolveTrackingTarget({
		appId: 'com.mitchellh.ghostty',
		title: '~/scratch/shell'
	});
	assert.equal(devTarget.kind, 'app');
	assert.equal(devTarget.key, 'app:com.mitchellh.ghostty');
	assert.equal(devTarget.label, 'Ghostty');
	assert.equal(devTarget.category, 'dev');

	const siteTarget = mod.resolveTrackingTarget(
		{
			appId: 'helium',
			title: 'Watch Video'
		},
		{
			subtitle: 'www.youtube.com',
			iconPath: '/tmp/yt.png'
		}
	);
	assert.equal(siteTarget.kind, 'site');
	assert.equal(siteTarget.key, 'site:youtube.com');
	assert.equal(siteTarget.label, 'YouTube');
	assert.equal(siteTarget.category, 'media');
	assert.equal(siteTarget.iconPath, '/tmp/yt.png');

	// Span crossing local hour boundary (10:55:00 -> 11:10:00)
	const t1 = new Date(2026, 5, 10, 10, 55, 0, 0).getTime();
	const t2 = new Date(2026, 5, 10, 11, 10, 0, 0).getTime();
	const hourly = Array.from({ length: 24 }, () => 0);
	const added = mod.addElapsedToHourlyBuckets(hourly, t1, t2);
	assert.equal(added, 900);
	assert.equal(hourly[10], 300);
	assert.equal(hourly[11], 600);

	// Span crossing local midnight boundary (23:55:00 -> next day 00:05:00)
	const m1 = new Date(2026, 5, 10, 23, 55, 0, 0).getTime();
	const m2 = new Date(2026, 5, 11, 0, 5, 0, 0).getTime();
	const chunks = mod.splitSpanByLocalDay(m1, m2);
	assert.equal(chunks.length, 2);
	assert.equal(chunks[0].dateKey, '2026-06-10');
	assert.equal(chunks[0].endMs - chunks[0].startMs, 300_000);
	assert.equal(chunks[1].dateKey, '2026-06-11');
	assert.equal(chunks[1].endMs - chunks[1].startMs, 300_000);
});

test('ScreenTimeProvider tracks app & decorator site usage, honors idle locks, rolls over midnight, and triggers limits & break alerts', () => {
	const tmp = makeTempStoreFile();
	let nowMs = new Date(2026, 5, 10, 10, 0, 0, 0).getTime();
	const compositor = {
		windows: [
			{
				id: 1,
				title: 'Ghostty Terminal',
				appId: 'com.mitchellh.ghostty',
				workspaceId: 1,
				output: 'DP-1',
				focused: true,
				floating: false,
				fullscreen: false,
				urgent: false
			}
		],
		get focusedWindow() {
			return this.windows.find((w) => w.focused) ?? null;
		}
	};
	const session = { locked: false, dpmsOff: false, suspended: false };
	const notificationsSent = [];
	const notifications = {
		notify(opts) {
			notificationsSent.push(opts);
			return notificationsSent.length;
		}
	};

	let browserHost = 'github.com';
	const unsubDec = mod.registerWindowDecorator({
		id: 'test-site-decorator',
		decorate(win) {
			if (win.appId === 'helium') {
				return {
					subtitle: browserHost,
					iconPath: browserHost === 'github.com' ? '/tmp/gh.png' : '/tmp/yt.png'
				};
			}
			return null;
		}
	});

	let provider = null;
	let reloaded = null;
	try {
		const ctx = makeMockContext(
			{ compositor, session, notifications },
			{
				dailyGoalEnabled: true,
				dailyGoalMinutes: 15,
				breakRemindersEnabled: true,
				breakIntervalMinutes: 5
			}
		);
		provider = new mod.ScreenTimeProvider(ctx, {
			storagePath: tmp.storagePath,
			nowFn: () => nowMs
		});
		provider.start();

		assert.equal(provider.trackingActive, true);
		assert.equal(provider.activeTarget?.key, 'app:com.mitchellh.ghostty');

		// Advance 60 seconds in Ghostty
		nowMs += 60_000;
		provider.sampleNow(nowMs);
		assert.equal(provider.todayTotalSeconds, 60);
		assert.equal(provider.todayEntries[0]?.key, 'app:com.mitchellh.ghostty');
		assert.equal(provider.todayEntries[0]?.seconds, 60);

		// Switch focus to browser window on github.com
		compositor.windows = [
			{
				id: 2,
				title: 'GitHub',
				appId: 'helium',
				workspaceId: 1,
				output: 'DP-1',
				focused: true,
				floating: false,
				fullscreen: false,
				urgent: false
			}
		];
		ctx.emit('wm:windows', compositor.windows);
		assert.equal(provider.activeTarget?.key, 'site:github.com');
		assert.equal(provider.activeTarget?.iconPath, '/tmp/gh.png');

		// Advance 120s on github.com (within 120s tick cap)
		nowMs += 120_000;
		provider.sampleNow(nowMs);
		assert.equal(provider.todayTotalSeconds, 180);

		// Update decorator subtitle without compositor changing focused window -> switches to youtube.com
		browserHost = 'youtube.com';
		nowMs += 60_000;
		provider.sampleNow(nowMs);
		const ghEntry = provider.todayEntries.find((e) => e.key === 'site:github.com');
		assert.equal(ghEntry?.seconds, 180);

		// Lock screen stops tracking; advancing 1 hour while locked adds 0 seconds
		ctx.emit('session:locked');
		assert.equal(provider.trackingActive, false);
		nowMs += 3_600_000;
		provider.sampleNow(nowMs);
		assert.equal(provider.todayTotalSeconds, 240);

		// Unlock screen resumes cleanly without crediting locked interval (also resets break clock since away >= 3m)
		ctx.emit('session:unlocked');
		assert.equal(provider.trackingActive, true);
		nowMs += 60_000;
		provider.sampleNow(nowMs);
		assert.equal(provider.todayTotalSeconds, 300);

		// Set 10m limit on YouTube (currently has 120s used) and advance 8 minutes total -> triggers:
		// 1) 5-minute eye break reminder
		// 2) "5m Left in YouTube"
		// 3) "YouTube Limit Reached" with snooze-15 action
		// 4) Daily Goal reached (780s+ out of 900s = 85% warn, then 900s+ = daily goal)
		provider.setTargetLimit('site:youtube.com', 10);
		for (let i = 0; i < 4; i++) {
			nowMs += 60_000;
			provider.sampleNow(nowMs);
		}
		assert.ok(
			notificationsSent.some((n) => n.summary === '5m Left in YouTube'),
			'Expected 5m Left in YouTube notification'
		);
		assert.ok(
			notificationsSent.some((n) => n.summary === 'Time for a 20-Second Eye Break'),
			'Expected 20-20-20 eye-break notification'
		);

		for (let i = 0; i < 7; i++) {
			nowMs += 60_000;
			provider.sampleNow(nowMs);
		}
		const hitNotif = notificationsSent.find((n) => n.summary === 'YouTube Limit Reached');
		assert.ok(hitNotif, 'Expected YouTube Limit Reached notification');
		assert.ok(
			notificationsSent.some((n) => n.summary === 'Daily Screen Time Goal Reached'),
			'Expected Daily Screen Time Goal Reached notification'
		);

		const ytOver = provider.todayEntries.find((e) => e.key === 'site:youtube.com');
		assert.equal(ytOver?.overLimit, true);

		// Trigger Snooze 15m notification action
		hitNotif.onAction?.('snooze-15');
		const ytSnoozed = provider.todayEntries.find((e) => e.key === 'site:youtube.com');
		assert.equal(ytSnoozed?.overLimit, false);

		// Midnight rollover test: anchor at 23:59:30, then cross midnight to 00:00:30
		nowMs = new Date(2026, 5, 10, 23, 59, 30, 0).getTime();
		provider.setPaused(true);
		provider.setPaused(false);
		nowMs += 60_000; // 2026-06-11 00:00:30
		provider.sampleNow(nowMs);
		assert.equal(provider.todayKey, '2026-06-11');
		assert.equal(provider.todayTotalSeconds, 30);
		assert.equal(provider.weekDays.length, 7);
		assert.ok(provider.weekAverageSeconds > 0);

		// Persistence reload check
		provider.stop();
		reloaded = new mod.ScreenTimeProvider(ctx, {
			storagePath: tmp.storagePath,
			nowFn: () => nowMs
		});
		assert.equal(reloaded.todayTotalSeconds, 30);
		assert.equal(reloaded.limits['site:youtube.com']?.limitMinutes, 10);

		// Reset today clears todayTotalSeconds while keeping limit rules
		reloaded.resetToday();
		assert.equal(reloaded.todayTotalSeconds, 0);
		assert.equal(reloaded.limits['site:youtube.com']?.limitMinutes, 10);
	} finally {
		provider?.stop();
		reloaded?.stop();
		unsubDec();
		tmp.cleanup();
	}
});
