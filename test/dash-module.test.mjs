import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { compileModule } from 'svelte/compiler';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadDashBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/modules/dash/index.ts';
				export { setDesktopAdapter, resetDesktopAdapter, paths, env, apps, clipboard, monitors, settings, a11y, icons, udev } from '#sys/desktop';
			`,
			resolveDir: root,
			loader: 'ts',
			sourcefile: path.join(root, '__dash_test_entry__.ts')
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['browser', 'module', 'main'],
		conditions: ['browser'],
		write: false,
		plugins: [
			{
				name: 'dash-test-harness',
				setup(build) {
					build.onResolve({ filter: /\.(svelte|css)$/ }, (args) => ({
						path: args.path,
						namespace: 'stub-surface'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-surface' }, () => ({
						contents: 'export default {};',
						loader: 'js'
					}));

					build.onResolve({ filter: /^#sys\/(fs|process|desktop|dbus|socket|storage|dialog|types)$/ }, (args) => ({
						path: path.join(root, `src/sys/${args.path.slice('#sys/'.length)}.ts`)
					}));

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

					build.onResolve({ filter: /^#ui\/gestures$/ }, () => ({
						path: path.join(root, 'src/gtk/dnd/layout-math.ts')
					}));

					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						resolveDir: root,
						contents: `
							export { getStateDir, getConfigDir, getDataDir, getCacheDir, JsonStore, KeyringStore, writeJsonAtomicAsync, createSchemaStore } from './src/gtk/storage/index.ts';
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

const dash = await loadDashBundle();

function createMockCtx(config = {}, extra = {}) {
	const handlers = new Map();
	const emitted = [];
	const caps = extra.capabilities ?? {};
	return {
		emitted,
		handlers,
		ctx: {
			id: 'dash',
			config,
			emit(topic, payload) {
				emitted.push({ topic, payload });
				return { emit() {}, next() {}, cancel() {}, dispose() {}, resolve() {}, result: Promise.resolve(), onUpdate: () => () => {}, onDispose: () => () => {} };
			},
			on(topic, fn) {
				handlers.set(topic, fn);
				return () => handlers.delete(topic);
			},
			useOptional(key) {
				return caps[key] ?? null;
			},
			getActiveModules() {
				return extra.activeModules ?? [];
			}
		}
	};
}

test('dash source invariants: zero #gtk imports, zero prayer/weather coupling, default activeTab', () => {
	for (const rel of [
		'src/modules/dash/deps.types.ts',
		'src/modules/dash/dash-tools.svelte.ts',
		'src/modules/dash/dash-grid.svelte.ts',
		'src/modules/dash/index.ts'
	]) {
		const content = fs.readFileSync(path.join(root, rel), 'utf8');
		assert.equal(/from\s+['"]#gtk|\bgetGI\s*\(|['"]gi:\/\//.test(content), false, `GTK leak in ${rel}`);
		assert.equal(/\b(prayer|weather)\b/i.test(content), false, `Forbidden prayer/weather reference in ${rel}`);
	}
	assert.equal(dash.dashTools.activeTab, 'today');
	assert.equal(dash.dashTools.panelOpen, false);
});

test('countdown timer ticks only when active, pauses cleanly, and emits completion event', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
	const svc = new dash.DashToolsService();
	const { ctx, emitted } = createMockCtx();
	svc.configure({}, ctx);

	try {
		assert.equal(dash.formatMmSs(0), '00:00');
		assert.equal(dash.formatMmSs(65), '01:05');
		assert.equal(dash.formatMmSs(3665), '1:01:05');

		svc.startTimerSec(30, 'Stretch');
		assert.equal(svc.timerKind, 'timer');
		assert.equal(svc.timerRunning, true);
		assert.equal(svc.timerTotalSec, 30);
		assert.equal(svc.timerRemainingSec, 30);
		assert.equal(svc.timerLabel, 'Stretch');

		t.mock.timers.tick(10_000);
		assert.equal(svc.timerRemainingSec, 20);
		assert.ok(Math.abs(svc.timerProgress - 1 / 3) < 0.001);

		svc.pauseTimer();
		assert.equal(svc.timerRunning, false);
		assert.equal(svc.timerDeadlineMs, null);

		// Advancing while paused must not count down or fire completion
		t.mock.timers.tick(60_000);
		assert.equal(svc.timerRemainingSec, 20);
		assert.equal(emitted.length, 0);

		svc.resumeTimer();
		assert.equal(svc.timerRunning, true);
		t.mock.timers.tick(20_000);
		assert.equal(svc.timerRunning, false);
		assert.equal(svc.timerRemainingSec, 0);
		assert.equal(emitted.some((e) => e.topic === 'dash:timer-done' && e.payload.label === 'Stretch'), true);
		assert.equal(emitted.some((e) => e.topic === 'toast' && e.payload.title === 'Timer Done'), true);

		svc.toggleTimer();
		assert.equal(svc.timerRunning, true);
		assert.equal(svc.timerRemainingSec, 30);
		svc.resetTimer();
		assert.equal(svc.timerRunning, false);
		assert.equal(svc.timerRemainingSec, 30);
	} finally {
		svc.teardown();
		t.mock.timers.reset();
	}
});

test('pomodoro durations, phase transitions, and focus cycle counting', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
	const svc = new dash.DashToolsService();
	const { ctx, emitted } = createMockCtx();
	svc.configure({}, ctx);

	try {
		svc.setPomodoroDurations(15, 3);
		assert.equal(svc.pomodoroFocusSec, 900);
		assert.equal(svc.pomodoroBreakSec, 180);

		svc.startPomodoro('focus');
		assert.equal(svc.timerKind, 'pomodoro');
		assert.equal(svc.pomodoroPhase, 'focus');
		assert.equal(svc.timerTotalSec, 900);
		assert.equal(svc.timerLabel, 'Focus');
		assert.equal(svc.pomodoroCycles, 0);

		t.mock.timers.tick(900_000);
		assert.equal(svc.timerRunning, false);
		assert.equal(svc.pomodoroCycles, 1);
		assert.equal(svc.pomodoroPhase, 'break');
		assert.equal(svc.timerTotalSec, 180);
		assert.equal(svc.timerRemainingSec, 180);
		assert.equal(svc.timerLabel, 'Break');
		assert.equal(emitted.at(-2)?.topic, 'dash:timer-done');

		// Updating durations while paused updates remaining/total for current phase
		svc.setPomodoroDurations(20, 4);
		assert.equal(svc.timerTotalSec, 240);
		assert.equal(svc.timerRemainingSec, 240);

		svc.startPomodoro('break');
		assert.equal(svc.timerTotalSec, 240);
		t.mock.timers.tick(240_000);
		assert.equal(svc.pomodoroCycles, 1);
		assert.equal(svc.pomodoroPhase, 'focus');
		assert.equal(svc.timerTotalSec, 1200);
		assert.equal(svc.timerLabel, 'Focus');
	} finally {
		svc.teardown();
		t.mock.timers.reset();
	}
});

test('stopwatch ticks cleanly, records laps, and identifies fastest/slowest splits', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
	const svc = new dash.DashToolsService();
	const { ctx } = createMockCtx();
	svc.configure({}, ctx);
	svc.setPanelOpen(true);

	try {
		assert.equal(dash.formatStopwatch(0), '00:00.0');
		assert.equal(dash.formatStopwatch(1250), '00:01.2');
		assert.equal(dash.formatStopwatch(3_665_300), '1:01:05.3');
		assert.equal(svc.fastestLapNumber, null);
		assert.equal(svc.slowestLapNumber, null);

		svc.startStopwatch();
		assert.equal(svc.swRunning, true);

		t.mock.timers.tick(1200);
		svc.lapStopwatch();
		assert.equal(svc.swLaps.length, 1);
		assert.equal(svc.swLaps[0].lapNumber, 1);
		assert.equal(svc.swLaps[0].splitMs, 1200);
		assert.equal(svc.fastestLapNumber, null);
		assert.equal(svc.slowestLapNumber, null);

		t.mock.timers.tick(500);
		svc.lapStopwatch();
		assert.equal(svc.swLaps.length, 2);
		assert.equal(svc.swLaps[0].lapNumber, 2);
		assert.equal(svc.swLaps[0].splitMs, 500);
		assert.equal(svc.fastestLapNumber, 2);
		assert.equal(svc.slowestLapNumber, 1);

		t.mock.timers.tick(2000);
		svc.lapStopwatch();
		assert.equal(svc.swLaps.length, 3);
		assert.equal(svc.swLaps[0].lapNumber, 3);
		assert.equal(svc.swLaps[0].totalMs, 3700);
		assert.equal(svc.swLaps[0].splitMs, 2000);
		assert.equal(svc.fastestLapNumber, 2);
		assert.equal(svc.slowestLapNumber, 3);

		svc.pauseStopwatch();
		assert.equal(svc.swRunning, false);
		t.mock.timers.tick(5000);
		assert.equal(svc.swElapsedMs, 3700);

		svc.resetStopwatch();
		assert.equal(svc.swElapsedMs, 0);
		assert.equal(svc.swLaps.length, 0);
		assert.equal(svc.fastestLapNumber, null);
		assert.equal(svc.slowestLapNumber, null);
	} finally {
		svc.teardown();
		t.mock.timers.reset();
	}
});

test('world clock validation, formatting, add/remove/reorder, and 12h/24h toggle', () => {
	const svc = new dash.DashToolsService();
	const { ctx } = createMockCtx({ worldClocks: ['UTC', 'Asia/Tokyo'] });
	svc.configure({ worldClocks: ['UTC', 'Asia/Tokyo'] }, ctx);

	try {
		assert.equal(dash.isValidTimezone('UTC'), true);
		assert.equal(dash.isValidTimezone('America/New_York'), true);
		assert.equal(dash.isValidTimezone(''), false);
		assert.equal(dash.isValidTimezone('Mars/Olympus_Mons'), false);

		const fixed = new Date('2026-06-15T12:00:00Z');
		const utcDisp = dash.formatWorldClock({ id: 'utc', label: 'UTC', tz: 'UTC' }, fixed, true);
		assert.equal(utcDisp.hourNum, 12);
		assert.equal(utcDisp.isDaytime, true);
		assert.notEqual(utcDisp.timeText, '--:--');

		const tokyoDisp = dash.formatWorldClock({ id: 'tokyo', label: 'Tokyo', tz: 'Asia/Tokyo' }, fixed, true);
		assert.equal(tokyoDisp.hourNum, 21);
		assert.equal(tokyoDisp.isDaytime, false);

		const badDisp = dash.formatWorldClock({ id: 'bad', label: 'Bad', tz: 'Invalid/Zone' }, fixed, true);
		assert.equal(badDisp.timeText, '--:--');
		assert.equal(badDisp.hourNum, 0);
		assert.equal(badDisp.isDaytime, false);

		assert.deepEqual(svc.worldClocks.map((w) => w.tz), ['UTC', 'Asia/Tokyo']);
		assert.equal(
			svc.addWorldClock({
				id: 'london',
				label: 'London',
				tz: 'Europe/London',
				lat: 51.507,
				lon: -0.128,
				country: 'United Kingdom'
			}),
			true
		);
		assert.equal(svc.addWorldClock('America/New_York', 'NYC'), true);
		assert.equal(svc.addWorldClock('Europe/London'), false); // duplicate
		assert.equal(svc.addWorldClock('Not/ATimezone'), false);
		const londonEntry = svc.worldClocks.find((w) => w.id === 'london');
		assert.equal(londonEntry?.lat, 51.507);
		assert.equal(londonEntry?.lon, -0.128);
		assert.equal(londonEntry?.country, 'United Kingdom');

		assert.equal(svc.moveWorldClock('london', -2), true);
		assert.equal(svc.worldClocks[0].id, 'london');
		assert.equal(svc.moveWorldClock('london', -1), false); // already at front
		assert.equal(svc.moveWorldClock('missing', 1), false);

		assert.equal(svc.removeWorldClock('london'), true);
		assert.equal(svc.removeWorldClock('london'), false);

		const displays24 = svc.getWorldClockDisplays(fixed);
		assert.equal(displays24.length, svc.worldClocks.length);
		assert.equal(svc.toggleFormat24h(), false);
		assert.equal(svc.format24h, false);
		const displays12 = svc.getWorldClockDisplays(fixed);
		assert.equal(displays12.length, svc.worldClocks.length);
	} finally {
		svc.teardown();
	}
});

test('isSafeMeetingUrl, parseDashConfig, resolveDashChildren, and wellbeing helpers', () => {
	assert.equal(dash.isSafeMeetingUrl('https://meet.google.com/abc-defg-hij'), true);
	assert.equal(dash.isSafeMeetingUrl('http://localhost:8080/room?p=1'), true);
	assert.equal(dash.isSafeMeetingUrl('  https://zoom.us/j/12345  '), true);
	assert.equal(dash.isSafeMeetingUrl('javascript:alert(1)'), false);
	assert.equal(dash.isSafeMeetingUrl('file:///etc/passwd'), false);
	assert.equal(dash.isSafeMeetingUrl('ftp://files.example.com'), false);
	assert.equal(dash.isSafeMeetingUrl('https://'), false);
	assert.equal(dash.isSafeMeetingUrl('https://example.com/has space'), false);
	assert.equal(dash.isSafeMeetingUrl(undefined), false);

	const cfg = dash.parseDashConfig({
		'format-24h': false,
		'show-seconds': true,
		tabs: ['today', 'calendar', 'focus', 'world', 'wallpaper'],
		externalTabs: ['media', 'wallpaper', 'notes'],
		'world-clocks': ['UTC', 'Invalid/Zone', 'Asia/Dubai'],
		wellbeingEnabled: true,
		dailyLimitEnabled: true,
		dailyLimitMinutes: 9999,
		eyesightIntervalMin: 1,
		movementIntervalMin: 500
	});
	assert.equal(cfg.format24h, false);
	assert.equal(cfg.hasExplicitFormat24h, true);
	assert.equal(cfg.showSeconds, true);
	assert.deepEqual(cfg.externalTabs, ['wallpaper', 'media', 'notes']);
	assert.deepEqual(dash.resolveDashChildren({ tabs: ['calendar', 'timer', 'media'], externalTabs: ['notes'] }), ['media', 'notes']);
	assert.deepEqual(cfg.worldClocks.map((w) => w.tz), ['UTC', 'Asia/Dubai']);
	assert.equal(cfg.dailyLimitMinutes, 1440);
	assert.equal(cfg.eyesightIntervalMin, 5);
	assert.equal(cfg.movementIntervalMin, 240);

	assert.equal(dash.formatScreenTime(0), '0m');
	assert.equal(dash.formatScreenTime(45), '45m');
	assert.equal(dash.formatScreenTime(120), '2h');
	assert.equal(dash.formatScreenTime(135), '2h 15m');

	const svc = new dash.DashToolsService();
	const { ctx } = createMockCtx();
	svc.configure({}, ctx);
	try {
		svc.setDailyLimit(true, 180);
		assert.equal(svc.dailyLimitEnabled, true);
		assert.equal(svc.dailyLimitMinutes, 180);
		svc.setDailyLimit(false);
		assert.equal(svc.dailyLimitEnabled, false);
	} finally {
		svc.teardown();
	}
});

test('wellbeing heartbeat tracks active minutes, triggers/dismisses reminders, and pauses during lock/DPMS', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
	const svc = new dash.DashToolsService();
	const mockSession = { locked: false, dpmsOff: false, suspended: false };
	const { ctx, emitted } = createMockCtx({}, { capabilities: { session: mockSession } });
	svc.configure(
		{ wellbeingEnabled: true, eyesightIntervalMin: 5, movementIntervalMin: 15, dailyLimitEnabled: true, dailyLimitMinutes: 30 },
		ctx,
		{ session: mockSession }
	);

	try {
		svc.toggleEyesightReminder(); // enable eyesight (since default persisted was false)
		assert.equal(svc.eyesightEnabled, true);

		t.mock.timers.tick(5 * 60_000);
		assert.equal(svc.activeMinutesToday, 5);
		assert.equal(svc.activeReminder?.kind, 'eyesight');
		assert.equal(emitted.some((e) => e.topic === 'dash:wellbeing-reminder'), true);

		svc.dismissReminder();
		assert.equal(svc.activeReminder, null);

		// While locked, activeMinutesToday must not increment
		mockSession.locked = true;
		t.mock.timers.tick(5 * 60_000);
		assert.equal(svc.activeMinutesToday, 5);

		// DPMS pauses stopwatch/timer UI ticks cleanly via syncPowerState()
		svc.startStopwatch();
		mockSession.dpmsOff = true;
		svc.syncPowerState();
		t.mock.timers.tick(2_000);
		assert.equal(svc.swElapsedMs, 0);
	} finally {
		svc.teardown();
		t.mock.timers.reset();
	}
});

test('dashGrid supports add, remove, toggle, move, undo, reset, and geometry helpers', () => {
	const grid = new dash.DashGridStore();
	const { ctx } = createMockCtx();
	grid.bindContext(ctx);
	grid.ensureInitialized();

	try {
		assert.equal(dash.DASH_GRID_COLS, 8);
		assert.equal(dash.DASH_ROW_HEIGHT, 68);
		assert.equal(dash.DASH_COL_GAP, 8);
		assert.equal(dash.DASH_ROW_GAP, 8);
		assert.equal(dash.DASH_ADD_SUBPAGE_ID, '__add__');
		assert.equal(dash.computeDashGridWidth(1920), 600);
		assert.equal(dash.computeDashGridWidth(300), 360);
		assert.equal(dash.computeRowSpanHeight(2), 144);
		assert.equal(dash.computeRowSpanHeight(3), 220);
		assert.equal(dash.snapAllowedNumber(6, [4, 5, 8], 4), 5);
		assert.equal(dash.isDashWidgetId('world-clocks'), true);
		assert.ok(dash.getDashWidgetDef('clock'));

		assert.deepEqual(grid.getAllowedSpans('timer'), [2, 3, 4, 5, 6, 7, 8]);
		assert.deepEqual(grid.getAllowedRowSpans('timer'), [1, 2, 3, 4]);
		assert.equal(grid.setSpan('timer', 4), true);
		assert.equal(grid.items.find((i) => i.id === 'timer')?.span, 4);
		assert.equal(grid.setSpan2D('timer', 3, 2), true);
		assert.equal(grid.items.find((i) => i.id === 'timer')?.span, 3);
		assert.equal(grid.items.find((i) => i.id === 'timer')?.rowSpan, 2);
		assert.equal(grid.setSpan2D('timer', 3, 2), false);
		assert.equal(grid.undo(), true);
		assert.equal(grid.undo(), true);

		const initialLen = grid.items.length;
		assert.equal(grid.hasUndo, false);
		assert.equal(grid.catalog.length >= dash.DASH_WIDGET_CATALOG.length, true);

		assert.equal(grid.addWidget('stopwatch'), true);
		assert.equal(grid.addWidget('stopwatch'), false); // duplicate rejected
		assert.equal(grid.items.length, initialLen + 1);
		assert.equal(grid.hasUndo, true);

		const swIdx = grid.items.findIndex((i) => i.id === 'stopwatch');
		assert.equal(grid.moveWidget('stopwatch', -2), true);
		assert.equal(grid.items.findIndex((i) => i.id === 'stopwatch'), swIdx - 2);

		assert.equal(grid.toggleWidget('battery'), true);
		assert.equal(grid.items.some((i) => i.id === 'battery'), true);
		assert.equal(grid.toggleWidget('battery'), true);
		assert.equal(grid.items.some((i) => i.id === 'battery'), false);

		assert.equal(grid.removeWidget('stopwatch'), true);
		assert.equal(grid.items.some((i) => i.id === 'stopwatch'), false);

		assert.equal(grid.undo(), true);
		assert.equal(grid.items.some((i) => i.id === 'stopwatch'), true);

		grid.reset();
		assert.equal(grid.items.length, dash.DEFAULT_DASH_LAYOUT.length);
		assert.equal(grid.hasUndo, true);
		assert.equal(grid.undo(), true); // can undo reset

		// Never remove the last remaining widget
		for (const item of [...grid.items]) {
			if (grid.items.length > 1) grid.removeWidget(item.id);
		}
		assert.equal(grid.items.length, 1);
		assert.equal(grid.removeWidget(grid.items[0].id), false);

		assert.equal(grid.toggleEditMode(true), true);
		assert.equal(grid.editMode, true);
		assert.equal(grid.toggleEditMode(), false);
	} finally {
		grid.teardown();
	}
});

test('dashModule lifecycle, children, capability binding, and dashModule.ipc()', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
	const fakeCalendar = { nextMeeting: { id: 'm1', title: 'Sync', startMs: 1, endMs: 2, allDay: false } };
	const fakeBattery = { id: 'upower', present: true, percent: 85 };
	const fakeMedia = { id: 'mpris', playing: false, title: 'Track' };
	const { ctx, emitted, handlers } = createMockCtx(
		{ tabs: ['today', 'calendar', 'wallpaper'], externalTabs: ['notes'] },
		{ capabilities: { calendar: fakeCalendar, battery: fakeBattery, media: fakeMedia } }
	);

	assert.deepEqual(dash.dashModule.children({ tabs: ['today', 'wallpaper'], externalTabs: ['notes'] }), ['wallpaper', 'notes']);
	assert.ok(dash.dashModule.surfaces.pill);
	assert.ok(dash.dashModule.surfaces.panel);
	assert.ok(dash.dashModule.style);

	const stop = await dash.dashModule.start(ctx);
	const ipc = dash.dashModule.ipc(ctx);

	try {
		assert.equal(dash.dashTools.calendar, fakeCalendar);
		assert.equal(dash.dashTools.battery, fakeBattery);
		assert.equal(dash.dashTools.media, fakeMedia);

		// Legacy tab aliases & subpage passthrough
		assert.deepEqual(ipc.open('overview'), { ok: true, tab: 'today' });
		assert.deepEqual(emitted.at(-1), { topic: 'panel:open', payload: { id: 'dash', subpage: 'today' } });

		assert.deepEqual(ipc.open('timer'), { ok: true, tab: 'focus' });
		assert.deepEqual(ipc.toggle('stopwatch'), { ok: true, tab: 'focus' });
		assert.deepEqual(ipc.open('clock-tools'), { ok: true, tab: 'focus' });
		assert.deepEqual(ipc.open('world'), { ok: true, tab: 'world' });
		assert.deepEqual(ipc.open('wallpaper'), { ok: true, tab: 'wallpaper' });
		assert.deepEqual(ipc.close(), { ok: true });
		assert.deepEqual(emitted.at(-1), { topic: 'panel:close', payload: { id: 'dash' } });

		// IPC timer commands
		const tStart = ipc.timer('5m', 'Tea');
		assert.equal(tStart.ok, true);
		assert.equal(tStart.running, true);
		assert.equal(tStart.totalSec, 300);
		assert.equal(tStart.label, 'Tea');
		assert.equal(ipc.timer('pause').running, false);
		assert.equal(ipc.timer('resume').running, true);
		assert.equal(ipc.timer('reset').running, false);
		assert.equal(ipc.timer('pomodoro').running, true);
		assert.equal(ipc.timer('bad-arg').ok, false);
		ipc.timer('reset');

		// IPC stopwatch commands
		assert.equal(ipc.stopwatch('start').running, true);
		t.mock.timers.tick(500);
		assert.equal(ipc.stopwatch('lap').laps, 1);
		assert.equal(ipc.stopwatch('pause').running, false);
		assert.equal(ipc.stopwatch('reset').laps, 0);
		assert.equal(ipc.stopwatch('bogus').ok, false);

		// Activity topic handle + surface:close-all
		let updateCb = null;
		let disposeCb = null;
		handlers.get('activity')?.({}, {
			id: 'act-1',
			data: { id: 'act-1', text: 'Recording', priority: 90 },
			disposed: false,
			onUpdate(fn) { updateCb = fn; return () => {}; },
			onDispose(fn) { disposeCb = fn; return () => {}; }
		});
		assert.equal(dash.dashTools.activities.length, 1);
		updateCb?.({ id: 'act-1', text: 'Recording 00:05', priority: 90 });
		assert.equal(dash.dashTools.activities[0].data.text, 'Recording 00:05');
		disposeCb?.();
		assert.equal(dash.dashTools.activities.length, 0);

		const st = ipc.status();
		assert.equal(st.activeTab, 'wallpaper');
		assert.ok(Array.isArray(st.widgets) && st.widgets.length > 0);
		assert.equal(st.nextMeeting?.title, 'Sync');

		handlers.get('surface:close-all')?.();
		assert.equal(dash.dashTools.panelOpen, false);
		assert.equal(emitted.at(-1)?.topic, 'panel:close');
	} finally {
		stop();
		t.mock.timers.reset();
	}
});
