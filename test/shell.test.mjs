import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

import { HostIpcRouter } from '../src/host/ipc-router.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
	const abs = path.join(ROOT, relPath);
	const res = await esbuild.build({
		entryPoints: [abs],
		bundle: true,
		write: false,
		format: 'esm',
		platform: 'node',
		target: 'node22',
		external: ['gi://*'],
		plugins: [
			{
				name: 'stub-svelte-gjs',
				setup(build) {
					build.onResolve({ filter: /^(?:svelte-gjs|#gtk)$/ }, () => ({
						path: 'svelte-gjs-stub',
						namespace: 'stub'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export const getGI = () => null;
							export const isGjsEnvironment = () => false;
							export const getDbusConnection = () => null;
							export const buildInterfaceXml = () => '<node/>';
							export const packVariant = (_s, v) => v;
							export const unpackVariant = (v) => v;
							export const callDbusMethod = async () => null;
							export const getDbusProperty = async () => null;
							export const setDbusProperty = async () => {};
							export const getAllDbusProperties = async () => ({});
							export const watchDbusName = () => () => {};
							export const watchObjectManager = () => () => {};
							export const createDbusProxy = () => ({});
							export const exportDbusService = () => ({ emitSignal() {}, notifyPropertiesChanged() {}, unexport() {} });
							export const announce = () => {};
							export const desktopStyle = { reducedMotion: false, highContrast: false };
							export const getApp = () => null;
							export const getMonitors = () => [];
							export const isReducedMotion = () => false;
							export class MonitorQuery {}
							export const readClipboardText = async () => null;
							export const watchClipboard = () => () => {};
							export class SignalScope { connect() {} add() {} timeout() { return () => {}; } dispose() {} }
							export const getCacheDir = () => '/tmp';
							export const getConfigDir = () => '/tmp';
							export const getDataDir = () => '/tmp';
							export const getStateDir = () => '/tmp';
							export const createSchemaStore = (_id, def = {}) => ({ load: () => def, save() {} });
							export class JsonStore {}
							export class KeyringStore {}
							export const writeJsonAtomicAsync = async () => {};
							export const readFileText = () => null;
							export const execAsync = async () => '';
							export const copyToClipboard = () => {};
						`,
						loader: 'js'
					}));
				}
			}
		]
	});
	const code = res.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return await import(dataUrl);
}

test('1. Shell lyrics engine (LRC, enhanced karaoke, BetterLyrics TTML, LyricsPlus duets/breaks)', async () => {
	const {
		normalizeTrackQuery,
		parseLrc,
		parseTtml,
		parseLyricsPlus,
		prepareLyricGroups,
		buildLyricsItems,
		computePartFillRatio
	} = await loadTsModule('src/modules/media/lyrics.ts');

	const norm = normalizeTrackQuery({
		title: 'J. Cole - Wet Dreamz (Official Music Video)',
		artist: 'JColeVEVO'
	});
	assert.deepEqual(norm, { title: 'Wet Dreamz', artist: 'J. Cole', album: '' });

	const ttml = parseTtml(
		'<tt><head><metadata><ttm:agent type="person" xml:id="v1"/></metadata></head><body><div>' +
			'<p begin="00:10.000" end="00:13.000" ttm:agent="v1"><span begin="00:10.000" end="00:11.000">Cole</span> <span begin="00:11.000" end="00:13.000">world</span></p>' +
			'</div></body></tt>'
	);
	assert.equal(ttml.hasWordSync, true);
	assert.equal(ttml.lines.length, 1);
	assert.equal(ttml.lines[0].w.length, 2);
	assert.equal(ttml.lines[0].x, 'Cole world');

	const lrc = parseLrc('[00:10.00]<00:10.00>Hello <00:10.50>world\n[00:20.00]Second line');
	assert.equal(lrc.hasWordSync, true);
	const groups = prepareLyricGroups(lrc.lines, {}, 60);
	assert.equal(groups.length, 2);

	const midFill = computePartFillRatio(groups[0].parts[0], 10.25);
	assert.ok(midFill > 0.2 && midFill < 0.7);

	const items = buildLyricsItems(groups, [], 4.5);
	assert.equal(items[0].kind, 'break');
	assert.equal(items[1].kind, 'line');

	const lp = parseLyricsPlus({
		type: 'Word',
		metadata: {
			agents: {
				v1: { name: 'Lead', type: 'person', alias: 'v1' },
				v2: { name: 'Guest', type: 'person', alias: 'v2' }
			}
		},
		lyrics: [
			{
				time: 1000,
				duration: 2000,
				text: 'Lead (echo)',
				element: { singer: 'v1' },
				syllabus: [
					{ time: 1000, duration: 900, text: 'Lead ', isBackground: false },
					{ time: 1900, duration: 1100, text: '(echo)', isBackground: true }
				]
			},
			{
				time: 4000,
				duration: 1500,
				text: 'Answer',
				element: { singer: 'v2' },
				syllabus: [{ time: 4000, duration: 1500, text: 'Answer', isBackground: false }]
			}
		]
	});
	const lpGroups = prepareLyricGroups(lp.lines, lp.voices, 30);
	assert.equal(lpGroups.length, 2);
	assert.equal(lpGroups[0].parts.length, 2);
	assert.equal(lpGroups[0].parts[0].side, -1);
	assert.equal(lpGroups[1].parts[0].side, 1);
});

test('2. Shell UPower battery history parsing & suspend gap segmentation', async () => {
	const { parseGdbusHistoryOutput, segmentBatterySamples } = await loadTsModule(
		'src/modules/battery/battery-history.ts'
	);

	const samples = parseGdbusHistoryOutput(
		'([(uint32 1000, 18.0, uint32 2), (uint32 1300, 45.0, uint32 1), (uint32 4000, 82.0, uint32 1)],)'
	);
	assert.equal(samples.length, 3);
	const { segments, gaps } = segmentBatterySamples(samples, 20, 1200);
	assert.equal(segments[0].kind, 'low');
	assert.equal(segments[1].kind, 'plugged');
	assert.equal(gaps.length, 1);
});

test('3. HostIpcRouter routes commands, preserves JSON-RPC ids, broadcasts pub-sub, and validates errors', async () => {
	const router = new HostIpcRouter();

	let volume = 50;
	let locked = false;

	const disposeAudio = router.registerTarget('audio', {
		increment: (step = '5') => {
			volume += Number(step);
			return { volume };
		},
		status: () => ({ volume })
	});

	router.registerTarget('lock', {
		lock: () => {
			locked = true;
			return { locked };
		},
		status: () => ({ locked })
	});

	router.registerHostBuiltins({
		status: () => ({ running: true, mode: 'desktop' }),
		modules: () => ['audio', 'lock'],
		reload: (id) => ({ reloaded: id }),
		enable: (id) => ({ enabled: id }),
		disable: (id) => ({ disabled: id }),
		doctor: () => ({ ok: true, timestamp: '2026-01-01T00:00:00Z', summary: { ok: 1, warn: 0, fail: 0, info: 0 }, checks: [] })
	});

	const listed = router.listTargets();
	// `registerHostBuiltins` registers `host` plus the dot-grammar `module` target; `shell.*` must NOT be a
	// registered target (it is a boot.ts forwarder to `host`, see host-architecture test).
	assert.deepEqual(Object.keys(listed), ['audio', 'host', 'lock', 'module']);
	assert.deepEqual(listed.module, ['disable', 'enable', 'list', 'reload']);
	assert.deepEqual(listed.audio, ['increment', 'status']);
	assert.ok(listed.host.includes('doctor') && listed.host.includes('status'));

	const ping = await router.dispatch({ id: 'p1', op: 'ping' });
	assert.deepEqual(ping, { id: 'p1', ok: true, result: { pong: true } });

	const inc = await router.dispatch({ id: 10, target: 'audio', fn: 'increment', args: ['12'] });
	assert.deepEqual(inc, { id: 10, ok: true, result: { volume: 62 } });

	// Dotted JSON-RPC method dispatch
	const dotted = await router.dispatch({ id: 11, method: 'audio.status' });
	assert.deepEqual(dotted, { id: 11, ok: true, result: { volume: 62 } });

	// Raw JSON string dispatch
	const lockResp = await router.dispatch(JSON.stringify({ id: 12, target: 'lock', fn: 'lock' }));
	assert.deepEqual(lockResp, { id: 12, ok: true, result: { locked: true } });

	// Host builtin target
	const hostStatus = await router.dispatch({ id: 13, target: 'host', fn: 'status' });
	assert.deepEqual(hostStatus, { id: 13, ok: true, result: { running: true, mode: 'desktop' } });

	// Pub-sub topic + wildcard subscription
	const received = [];
	const unsubExact = router.subscribe('audio:changed', (frame) => received.push(['exact', frame.event, frame.data]));
	const unsubAll = router.subscribe('*', (frame) => received.push(['wild', frame.event, frame.data]));
	const delivered = router.broadcast('audio:changed', { volume: 62 });
	assert.equal(delivered, 2);
	assert.deepEqual(received, [
		['exact', 'audio:changed', { volume: 62 }],
		['wild', 'audio:changed', { volume: 62 }]
	]);
	unsubExact();
	unsubAll();

	// Error handling & security policy
	const badTarget = await router.dispatch({ id: 14, target: 'nope', fn: 'run' });
	assert.equal(badTarget.ok, false);
	assert.equal(badTarget.id, 14);
	assert.equal(badTarget.code, 'UNKNOWN_TARGET');
	assert.match(badTarget.error, /Unknown IPC target/);

	const badFn = await router.dispatch({ id: 15, target: 'audio', fn: 'fly' });
	assert.equal(badFn.ok, false);
	assert.equal(badFn.code, 'UNKNOWN_METHOD');
	assert.match(badFn.error, /Unknown method/);

	const badJson = await router.dispatch('{not-json');
	assert.equal(badJson.ok, false);
	assert.equal(badJson.code, 'BAD_REQUEST');

	const forbidden = await router.dispatch({ id: 16, target: 'lock', fn: 'unlock' });
	assert.equal(forbidden.ok, false);
	assert.equal(forbidden.code, 'FORBIDDEN');

	// Disposer cleanly unregisters target
	disposeAudio();
	assert.equal(router.hasTarget('audio'), false);
});
