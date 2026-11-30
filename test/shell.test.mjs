import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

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
					build.onResolve({ filter: /^svelte-gjs$/ }, () => ({
						path: 'svelte-gjs-stub',
						namespace: 'stub'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export const getGI = () => null;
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
	} = await loadTsModule('src/shell/lib/lyrics.ts');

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
		'src/shell/lib/battery-history.ts'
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

test('3. Shell IPC dispatcher routes commands, lists targets, and validates errors', async () => {
	const { createIpcDispatcher } = await loadTsModule('src/ipc/dispatcher.ts');

	let volume = 50;
	let locked = false;

	const dispatcher = createIpcDispatcher({
		shell: {
			ping: () => 'pong'
		},
		audio: {
			increment: (step = '5') => {
				volume += Number(step);
				return { volume };
			},
			status: () => ({ volume })
		},
		lock: {
			lock: () => {
				locked = true;
				return { locked };
			},
			isLocked: () => locked
		}
	});

	const listed = dispatcher.list();
	assert.deepEqual(Object.keys(listed), ['audio', 'lock', 'shell']);
	assert.deepEqual(listed.audio, ['increment', 'status']);

	const ping = await dispatcher.dispatch({ target: 'shell', fn: 'ping' });
	assert.deepEqual(ping, { ok: true, result: 'pong' });

	const inc = await dispatcher.dispatch({ target: 'audio', fn: 'increment', args: ['12'] });
	assert.deepEqual(inc, { ok: true, result: { volume: 62 } });

	const lockResp = await dispatcher.dispatch({ target: 'lock', fn: 'lock' });
	assert.deepEqual(lockResp, { ok: true, result: { locked: true } });

	const badTarget = await dispatcher.dispatch({ target: 'nope', fn: 'run' });
	assert.equal(badTarget.ok, false);
	assert.match(badTarget.error, /Unknown target/);

	const badFn = await dispatcher.dispatch({ target: 'audio', fn: 'fly' });
	assert.equal(badFn.ok, false);
	assert.match(badFn.error, /Unknown function/);
});
