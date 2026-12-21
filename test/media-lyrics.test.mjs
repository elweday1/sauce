import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadLyricsCore() {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/modules/media/lyrics-core.ts')],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false
	});
	const tmpFile = path.join(os.tmpdir(), `lyrics-core-${process.pid}-${Date.now()}.mjs`);
	fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf8');
	try {
		return await import(pathToFileURL(tmpFile).href);
	} finally {
		fs.unlinkSync(tmpFile);
	}
}

const {
	buildWordSyncMarkup,
	cacheKeyFor,
	escapePangoMarkup,
	legacyCacheKeyFor,
	computePartFillRatio,
	parseLrc,
	parseLyricsPlus,
	parseTtml,
	prepareLyricGroups
} = await loadLyricsCore();

test('parseLrc preserves lines with trailing end timestamps and enhanced word tags', () => {
	const lrc = [
		'[00:10.00]First line[00:13.50]',
		'[00:14.00] <00:14.00>Hello <00:14.50>world [00:16.20]',
		'[02:15.00]Final lyric line[02:19.50]'
	].join('\n');

	const parsed = parseLrc(lrc);
	assert.equal(parsed.hasWordSync, true);
	assert.equal(parsed.lines.length, 3);
	assert.equal(parsed.lines[0].x, 'First line');
	assert.equal(parsed.lines[0].e, 13.5);
	assert.equal(parsed.lines[1].x, 'Hello world');
	assert.equal(parsed.lines[1].e, 16.2);
	assert.equal(parsed.lines[1].w.length, 2);
	assert.equal(parsed.lines[1].w[1].e, 16.2);
	assert.equal(parsed.lines[1].w.map((w) => w.x).join(''), parsed.lines[1].x);
	assert.equal(parsed.lines[2].x, 'Final lyric line');
	assert.equal(parsed.lines[2].t, 135);
	assert.equal(parsed.lines[2].e, 139.5);
});

test('parseLyricsPlus keeps word sync despite minor negative syllable jitter and trailing spaces', () => {
	const payload = {
		type: 'Word',
		lyrics: [
			{
				time: 10000,
				duration: 2000,
				text: 'Hold on tight ',
				syllabus: [
					{ time: 9995, duration: 500, text: 'Hold ' },
					{ time: 10500, duration: 500, text: 'on ' },
					{ time: 11000, duration: 1100, text: 'tight ' }
				]
			},
			{
				time: 12500,
				duration: 1500,
				text: 'Last word',
				syllabus: [
					{ time: 12500, duration: 600, text: 'Last ' },
					{ time: 13100, duration: 900, text: 'word' }
				]
			}
		]
	};

	const parsed = parseLyricsPlus(payload);
	assert.equal(parsed.hasWordSync, true);
	assert.equal(parsed.lines.length, 2);
	assert.equal(parsed.lines[0].w.length, 3);
	assert.equal(parsed.lines[0].x, 'Hold on tight');
	assert.equal(parsed.lines[0].t, 9.995);
	assert.equal(parsed.lines[0].e, 12.1);
	assert.equal(parsed.lines[1].x, 'Last word');
	assert.equal(parsed.lines[1].w.length, 2);
});

test('parseTtml handles nested x-bg spans and preserves trailing untimed text', () => {
	const xml = `
		<tt xmlns:ttm="http://www.w3.org/ns/ttml#metadata">
			<body><div>
				<p begin="00:10.000" end="00:14.000" ttm:agent="v1">
					<span begin="00:10.000" end="00:11.000">Lead</span> <span begin="00:11.000" end="00:12.000">line</span>!
					<span ttm:role="x-bg"><span begin="00:11.500" end="00:12.200">ooh</span> <span begin="00:12.200" end="00:13.800">yeah</span></span>
				</p>
			</div></body>
		</tt>
	`;

	const parsed = parseTtml(xml);
	assert.equal(parsed.hasWordSync, true);
	const lead = parsed.lines.find((l) => !l.background);
	const bg = parsed.lines.find((l) => l.background);
	assert.ok(lead);
	assert.ok(bg);
	assert.equal(lead.x, 'Lead line!');
	assert.equal(bg.x, 'ooh yeah');
	assert.equal(bg.w.length, 2);
	assert.equal(bg.e, 13.8);
});

test('prepareLyricGroups bounds final line duration instead of Infinity or long outro', () => {
	const groupsNoDur = prepareLyricGroups(
		[
			{ t: 10, x: 'First' },
			{ t: 14, x: 'Final short line' }
		],
		{},
		0
	);
	assert.equal(Number.isFinite(groupsNoDur[1].e), true);
	assert.ok(groupsNoDur[1].e >= 17.5 && groupsNoDur[1].e <= 24);

	const groupsLongOutro = prepareLyricGroups(
		[
			{ t: 10, x: 'First' },
			{ t: 198, x: 'You could have got away with it if it was not for them meddling kids' }
		],
		{},
		248
	);
	assert.ok(groupsLongOutro[1].e > 198 && groupsLongOutro[1].e <= 208);

	// Word end time must never be truncated by a shorter explicit line end
	const groupsWordEnd = prepareLyricGroups(
		[
			{
				t: 10,
				e: 11.2,
				x: 'Hold on',
				w: [
					{ t: 10, e: 10.6, x: 'Hold ' },
					{ t: 10.6, e: 12.1, x: 'on' }
				]
			}
		],
		{},
		180
	);
	assert.equal(groupsWordEnd[0].parts[0].e, 12.1);
});

test('computePartFillRatio always reaches 1.0 on the final word', () => {
	const part = {
		t: 10,
		e: 11.0, // tighter than last word end
		x: 'The right hurts   ',
		w: [
			{ t: 10.0, e: 10.3, x: 'The ' },
			{ t: 10.3, e: 10.7, x: 'right ' },
			{ t: 10.7, e: 11.4, x: 'hurts' }
		],
		voice: '',
		voiceIndex: 0,
		side: 0,
		chorus: false,
		background: false
	};

	assert.equal(computePartFillRatio(part, 9.9), 0);
	assert.ok(computePartFillRatio(part, 10.5) > 0.3 && computePartFillRatio(part, 10.5) < 0.7);
	assert.ok(computePartFillRatio(part, 11.2) > 0.7 && computePartFillRatio(part, 11.2) < 1.0);
	assert.equal(computePartFillRatio(part, 11.4), 1);
	assert.equal(computePartFillRatio(part, 12.0), 1);
});

test('cacheKeyFor buckets durations to 5s while legacyCacheKeyFor keeps 1s precision', () => {
	const k1 = cacheKeyFor({ title: 'Captain Brunch', artist: 'MF DOOM', durationSec: 148 }, 'auto');
	const k2 = cacheKeyFor({ title: 'Captain Brunch', artist: 'MF DOOM', durationSec: 151 }, 'auto');
	const legacy = legacyCacheKeyFor({ title: 'Captain Brunch', artist: 'MF DOOM', durationSec: 149 }, 'auto');
	assert.equal(k1, k2);
	assert.equal(k1, 'auto__mf_doom__captain_brunch__150.json');
	assert.equal(legacy, 'auto__mf_doom__captain_brunch__149.json');
});

test('escapePangoMarkup escapes XML entities cleanly', () => {
	assert.equal(escapePangoMarkup('Rock & Roll <Live> "99"'), 'Rock &amp; Roll &lt;Live&gt; "99"');
});

test('buildWordSyncMarkup handles 0%, mid-word surrogate-safe split, escaping, and final 100%', () => {
	const part = {
		t: 10,
		e: 12,
		x: 'A & 🎵 B',
		w: [
			{ t: 10.0, e: 10.5, x: 'A ' },
			{ t: 10.5, e: 11.0, x: '& ' },
			{ t: 11.0, e: 11.5, x: '🎵 ' },
			{ t: 11.5, e: 12.0, x: 'B' }
		],
		voice: '',
		voiceIndex: 0,
		side: 0,
		chorus: false,
		background: false
	};

	assert.equal(
		buildWordSyncMarkup(part, 9.9, '#aabbcc', '50%'),
		'<span alpha="50%">A &amp; 🎵 B</span>'
	);

	const mid = buildWordSyncMarkup(part, 11.25, '#aabbcc', '50%');
	assert.ok(mid.includes('<span foreground="#aabbcc">'));
	assert.ok(mid.includes('<span alpha="50%">'));
	assert.ok(mid.includes('&amp;'));
	assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(mid));
	assert.ok(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(mid) === false);

	assert.equal(
		buildWordSyncMarkup(part, 12.0, '#aabbcc', '50%'),
		'<span foreground="#aabbcc">A &amp; 🎵 B</span>'
	);
	assert.equal(
		buildWordSyncMarkup(part, 12.5, '#aabbcc', '50%'),
		'<span foreground="#aabbcc">A &amp; 🎵 B</span>'
	);
});
