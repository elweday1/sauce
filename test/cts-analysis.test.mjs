import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

registerHooks({
	resolve(specifier, ctx, next) {
		if (specifier === '#ui/lib/math-eval.ts') {
			return {
				url: pathToFileURL(path.join(ROOT, 'src/ui/lib/math-eval.ts')).href,
				shortCircuit: true
			};
		}
		return next(specifier, ctx);
	}
});

const {
	clampCtsRect,
	parseTesseractTsv,
	findWordAtPoint,
	selectWordRange,
	extractSelectedText,
	buildUniformLineSegments,
	buildSelectedLineRects,
	findTextHitForPointer,
	findWordForDragSelection,
	parseQrPayload,
	evaluateSafeMath,
	extractCtsEntities,
	computeFloatingPlacement
} = await import(path.join(ROOT, 'src/modules/capture/cts-analysis.ts'));

const {
	TRANSLATE_LANGUAGES,
	alignTranslationsToLines,
	filterTranslateLanguages
} = await import(path.join(ROOT, 'src/modules/capture/translate.ts'));

const {
	clampSelectionRect,
	hitTestSelectionBox,
	isCornerHit,
	isResizeHit,
	cursorForBoxHit,
	computeBoxDragRect
} = await import(path.join(ROOT, 'src/modules/capture/selection.ts'));

test('1. selection geometry hitTestSelectionBox, cursorForBoxHit & computeBoxDragRect', () => {
	assert.equal(hitTestSelectionBox(null, 100, 100), 'outside');
	assert.equal(hitTestSelectionBox({ x: 10, y: 10, w: 8, h: 8 }, 12, 12), 'outside');

	const box = { x: 100, y: 100, w: 200, h: 120 };
	// Circular corners prioritized cleanly
	assert.equal(hitTestSelectionBox(box, 102, 102), 'nw');
	assert.equal(hitTestSelectionBox(box, 298, 102), 'ne');
	assert.equal(hitTestSelectionBox(box, 102, 218), 'sw');
	assert.equal(hitTestSelectionBox(box, 298, 218), 'se');
	assert.equal(isCornerHit('nw'), true);
	assert.equal(isCornerHit('n'), false);
	assert.equal(isResizeHit('n'), true);
	assert.equal(isResizeHit('inside'), false);

	// Outward-biased edges trigger outside border up to 12px but avoid deep interior text
	assert.equal(hitTestSelectionBox(box, 200, 91), 'n');
	assert.equal(hitTestSelectionBox(box, 200, 229), 's');
	assert.equal(hitTestSelectionBox(box, 91, 160), 'w');
	assert.equal(hitTestSelectionBox(box, 309, 160), 'e');
	assert.equal(hitTestSelectionBox(box, 200, 114), 'inside');
	assert.equal(hitTestSelectionBox(box, 200, 160), 'inside');
	assert.equal(hitTestSelectionBox(box, 40, 40), 'outside');

	// Cursor resolution
	assert.equal(cursorForBoxHit('se'), 'nwse-resize');
	assert.equal(cursorForBoxHit('ne'), 'nesw-resize');
	assert.equal(cursorForBoxHit('n'), 'ns-resize');
	assert.equal(cursorForBoxHit('w'), 'ew-resize');
	assert.equal(cursorForBoxHit('inside', { overText: true }), 'text');
	assert.equal(cursorForBoxHit('inside', { canMoveInside: true }), 'grab');
	assert.equal(cursorForBoxHit('inside', { canMoveInside: true, draggingMove: true }), 'grabbing');
	assert.equal(cursorForBoxHit('outside'), 'crosshair');

	// Box drag math
	const squareDraw = computeBoxDragRect('draw', box, 100, 100, 220, 150, 1920, 1080, {
		shiftHeld: true
	});
	assert.deepEqual(squareDraw, { x: 100, y: 100, w: 120, h: 120 });

	const moved = computeBoxDragRect('move', box, 150, 150, 1900, 1070, 1920, 1080);
	assert.equal(moved.w, 200);
	assert.equal(moved.h, 120);
	assert.ok(moved.x + moved.w <= 1920 && moved.y + moved.h <= 1080);

	const resized = computeBoxDragRect('se', box, 300, 220, 350, 260, 1920, 1080);
	assert.deepEqual(resized, { x: 100, y: 100, w: 250, h: 160 });

	const clamped = clampSelectionRect({ x: -10, y: 5, w: 4, h: 8 }, 1920, 1080);
	assert.deepEqual(clamped, { x: 0, y: 5, w: 14, h: 14 });
});

test('2. parseTesseractTsv & uniform line segments / continuous drag text selection', () => {
	const tsv = [
		'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
		'1\t1\t0\t0\t0\t0\t0\t0\t800\t300\t-1\t',
		'5\t1\t1\t1\t1\t1\t20\t20\t80\t24\t96\tHello',
		'5\t1\t1\t1\t1\t2\t116\t20\t90\t24\t94\tworld!',
		'5\t1\t1\t1\t1\t3\t420\t20\t90\t24\t95\tColumn2',
		'5\t1\t1\t1\t2\t1\t20\t60\t120\t24\t92\tSecond',
		'5\t1\t2\t1\t1\t1\t20\t120\t100\t24\t91\tNext',
		'5\t1\t2\t1\t1\t2\t130\t120\t80\t24\t5\t--',
		'5\t1\t2\t1\t1\t3\t135\t120\t90\t24\t89\tBlock'
	].join('\n');

	// Offset (100, 50), 2x upscale/HiDPI scale
	const parsed = parseTesseractTsv(tsv, 100, 50, 2, 2);
	assert.equal(parsed.lines.length, 3);
	assert.equal(parsed.words.length, 6);
	assert.equal(parsed.words[0].text, 'Hello');
	assert.equal(parsed.words[0].x, 110);
	assert.equal(parsed.words[0].y, 60);
	assert.equal(parsed.words[0].w, 40);
	assert.equal(parsed.words[0].h, 12);

	// Uniform line segments unify "Hello world!" into one ribbon and split distant "Column2"
	const segs = buildUniformLineSegments(parsed.lines, parsed.words);
	assert.equal(segs.length, 4);
	assert.deepEqual(segs[0].wordIndices, [0, 1]);
	assert.equal(segs[0].y, parsed.lines[0].y);
	assert.equal(segs[0].h, parsed.lines[0].h);
	assert.deepEqual(segs[1].wordIndices, [2]);

	// Hitting blank inter-word space between Hello (x=110..150) and world! (x=158..203) still hits text!
	const spaceHit = findTextHitForPointer(parsed.lines, parsed.words, segs, 154, 66);
	assert.ok(spaceHit !== null);
	assert.equal(spaceHit.lineId, 0);

	// Selected line bars merge contiguous selected words into one ribbon per segment (splitting across column gap)
	const range = selectWordRange(parsed.words, 0, 3);
	const selRects = buildSelectedLineRects(parsed.lines, parsed.words, range);
	assert.equal(selRects.length, 3);
	assert.equal(selRects[0].x, parsed.words[0].x);
	assert.ok(selRects[0].w > parsed.words[0].w + parsed.words[1].w);
	assert.equal(selRects[1].x, parsed.words[2].x);
	assert.equal(selRects[2].x, parsed.words[3].x);
	assert.equal(extractSelectedText(parsed.words, parsed.lines, range), 'Hello world! Column2\nSecond');

	// Dragging off the right margin or below bottom keeps extending cleanly
	assert.equal(findWordForDragSelection(parsed.lines, parsed.words, 900, 86), 3);
	assert.equal(findWordForDragSelection(parsed.lines, parsed.words, 50, 10), 0);
	assert.equal(findWordForDragSelection(parsed.lines, parsed.words, 500, 900), 5);
	assert.equal(findWordAtPoint(parsed.words, 120, 66), 0);
});

test('3. clampCtsRect, parseQrPayload, safe math, and entity extraction', () => {
	const clamped = clampCtsRect({ x: -20, y: -10, w: 5, h: 8 }, 1920, 1080);
	assert.deepEqual(clamped, { x: 0, y: 0, w: 20, h: 20 });

	const wifi = parseQrPayload('WIFI:T:WPA;S:My\\;Home\\:Net;P:s3cr\\;et\\\\pw;H:true;;');
	assert.equal(wifi.kind, 'wifi');
	assert.equal(wifi.wifi?.ssid, 'My;Home:Net');
	assert.equal(wifi.wifi?.password, 's3cr;et\\pw');
	assert.equal(wifi.wifi?.hidden, true);

	const url = parseQrPayload('https://sauce.desktop/docs');
	assert.equal(url.kind, 'url');
	assert.equal(url.url, 'https://sauce.desktop/docs');

	const otp = parseQrPayload('otpauth://totp/GitHub:nasser?secret=JBSWY3DPEHPK3PXP');
	assert.equal(otp.kind, 'otp');
	assert.match(otp.label, /GitHub:nasser/);

	const vcard = parseQrPayload('BEGIN:VCARD\nVERSION:3.0\nFN:Nasser Test\nEND:VCARD');
	assert.equal(vcard.kind, 'vcard');
	assert.match(vcard.label, /Nasser Test/);

	assert.equal(evaluateSafeMath('(12 + 8) * 3 / 4')?.value, 15);
	assert.equal(evaluateSafeMath('15% of 240')?.value, 36);
	assert.equal(evaluateSafeMath('2^10 =')?.formatted, '1024');
	assert.equal(evaluateSafeMath('2026-12-16'), null);

	const sampleWeb = [
		'Visit github.com/elweday1/sauce or email dev@example.org',
		'Accent #67E8F9 and rgb(255, 142, 150)',
		'Total: (40 + 5) * 2'
	].join('\n');
	const webKinds = new Set(extractCtsEntities(sampleWeb).map((e) => e.kind));
	assert.ok(webKinds.has('url'));
	assert.ok(webKinds.has('email'));
	assert.ok(webKinds.has('color'));
	assert.ok(webKinds.has('math'));

	const sampleTech = [
		'Distance 10 km and temp 77°F',
		'Offset 0xff at +1 (555) 234-5678 ts 1700000000'
	].join('\n');
	const techKinds = new Set(extractCtsEntities(sampleTech).map((e) => e.kind));
	assert.ok(techKinds.has('unit'));
	assert.ok(techKinds.has('hexnum'));
	assert.ok(techKinds.has('phone'));
	assert.ok(techKinds.has('timestamp'));
});

test('4. computeFloatingPlacement, alignTranslationsToLines & TRANSLATE_LANGUAGES picker filter', () => {
	const pos = computeFloatingPlacement({ x: 500, y: 1000, w: 300, h: 60 }, 420, 48, 1920, 1080, 92, 'below');
	assert.ok(pos.y <= 1080 - 92 - 48, 'floating bar must avoid bottom capture dock');

	const lines = [
		{ id: 0, blockKey: '1:1', text: 'Hello world', wordIndices: [0, 1], x: 0, y: 0, w: 100, h: 20 },
		{ id: 1, blockKey: '1:1', text: 'Second line', wordIndices: [2, 3], x: 0, y: 24, w: 100, h: 20 }
	];
	const exact = alignTranslationsToLines(lines, ['Bonjour monde', 'Deuxième ligne']);
	assert.equal(exact.length, 2);
	assert.equal(exact[0].translated, 'Bonjour monde');
	assert.equal(exact[1].translated, 'Deuxième ligne');

	const merged = alignTranslationsToLines(lines, ['One two three four']);
	assert.equal(merged.length, 2);
	assert.equal(
		merged.map((m) => m.translated).join(' ').replace(/\s+/g, ' ').trim(),
		'One two three four'
	);

	assert.ok(TRANSLATE_LANGUAGES.length >= 15);
	assert.equal(filterTranslateLanguages('').length, TRANSLATE_LANGUAGES.length);
	assert.ok(filterTranslateLanguages('arabic').some((l) => l.code === 'ar'));
	assert.ok(filterTranslateLanguages('日本語').some((l) => l.code === 'ja'));
	assert.ok(filterTranslateLanguages('zh-cn').some((l) => l.code === 'zh-CN'));
	assert.equal(filterTranslateLanguages('klingon-xyz').length, 0);
});

test('5. Security & performance invariants across capture Lens & selection modules', () => {
	for (const rel of [
		'src/modules/capture/cts-analysis.ts',
		'src/modules/capture/translate.ts',
		'src/modules/capture/selection.ts'
	]) {
		const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
		assert.equal(/\beval\s*\(/.test(stripped), false, `${rel} must not use eval()`);
		assert.equal(/\bnew\s+Function\s*\(/.test(stripped), false, `${rel} must not use new Function()`);
		assert.equal(/['"`]bash['"`]\s*,\s*['"`]-l?c['"`]/.test(stripped), false, `${rel} must not use bash -c`);
		assert.equal(/\bcurl\b/.test(stripped), false, `${rel} must not shell out to curl`);
		assert.equal(/\/tmp\/shell-/.test(stripped), false, `${rel} must not touch /tmp/shell-`);
		assert.equal(/gi:\/\//.test(stripped), false, `${rel} must remain GTK/GI-free`);
	}

	for (const rel of [
		'src/modules/capture/CaptureOverlay.svelte',
		'src/modules/capture/capture-engine.svelte.ts'
	]) {
		const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.equal(/\bsampleImagePixel\b/.test(raw), false, `${rel} must not sample pixels from full framebuffers`);
		assert.equal(/\bdrawImageZoomed\b/.test(raw), false, `${rel} must not draw pixel-picker zoom loupe`);
	}

	const engineSrc = fs.readFileSync(path.join(ROOT, 'src/modules/capture/capture-engine.svelte.ts'), 'utf8');
	assert.equal(
		/export type CaptureMode = 'screenshot' \| 'record';/.test(engineSrc),
		true,
		'CaptureMode must unify Lens/Scan into Screenshot (only screenshot | record)'
	);

	for (const rel of [
		'src/modules/capture/CaptureOverlay.svelte',
		'src/modules/capture/style.css'
	]) {
		const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.equal(/\bcap-annot-bar\b/.test(raw), false, `${rel} must not define a 3rd cap-annot-bar toolbar`);
		assert.equal(/\bcap-cts-bar\b/.test(raw), false, `${rel} must not duplicate cap-cts-bar alongside cap-sel-bar`);
	}
});
