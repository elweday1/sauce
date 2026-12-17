/**
 * Pure TypeScript Lens Geometry, Live Text TSV, QR, Entity & Layout Helpers
 * (`src/modules/capture/cts-analysis.ts`).
 *
 * ZERO GTK/GI imports and ZERO `eval()` / `new Function()` — runs identically in GJS and Node tests.
 */

export interface CtsPoint {
	readonly x: number;
	readonly y: number;
}

export interface CtsRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface CtsWordBox {
	readonly index: number;
	readonly lineId: number;
	readonly text: string;
	readonly conf: number;
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

export interface CtsTextLine {
	readonly id: number;
	readonly blockKey: string;
	readonly text: string;
	readonly wordIndices: readonly number[];
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

export interface CtsTextSegment {
	readonly lineId: number;
	readonly wordIndices: readonly number[];
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

export interface CtsQrPayload {
	readonly raw: string;
	readonly kind: 'url' | 'wifi' | 'email' | 'phone' | 'otp' | 'vcard' | 'text';
	readonly label: string;
	readonly detail?: string;
	readonly url?: string;
	readonly wifi?: {
		readonly ssid: string;
		readonly password: string;
		readonly security: string;
		readonly hidden: boolean;
	};
}

export type CtsEntityKind =
	| 'url'
	| 'email'
	| 'phone'
	| 'color'
	| 'math'
	| 'unit'
	| 'timestamp'
	| 'hexnum';

export interface CtsEntity {
	readonly kind: CtsEntityKind;
	readonly label: string;
	readonly value: string;
	readonly copyValue: string;
	readonly actionUrl?: string;
	readonly colorHex?: string;
}

export interface CtsLineTranslation {
	readonly lineId: number;
	readonly original: string;
	readonly translated: string;
}

const MIN_CTS_SIZE = 20;

export function clampCtsRect(rect: CtsRect, canvasW: number, canvasH: number, minSize = MIN_CTS_SIZE): CtsRect {
	const maxW = Math.max(minSize, Math.round(canvasW));
	const maxH = Math.max(minSize, Math.round(canvasH));
	const w = Math.round(Math.max(minSize, Math.min(maxW, rect.w)));
	const h = Math.round(Math.max(minSize, Math.min(maxH, rect.h)));
	const x = Math.round(Math.max(0, Math.min(maxW - w, rect.x)));
	const y = Math.round(Math.max(0, Math.min(maxH - h, rect.y)));
	return { x, y, w, h };
}

/**
 * Parses standard 12-column Tesseract 5 TSV output into positioned word boxes,
 * grouped lines, and reading-order text mapped back into logical screen space.
 */
export function parseTesseractTsv(
	tsv: string,
	offsetX = 0,
	offsetY = 0,
	scaleX = 1,
	scaleY = 1
): { words: CtsWordBox[]; lines: CtsTextLine[]; fullText: string } {
	if (!tsv || !tsv.trim()) return { words: [], lines: [], fullText: '' };
	const sx = scaleX > 0 ? scaleX : 1;
	const sy = scaleY > 0 ? scaleY : 1;

	const rawLines = tsv.split(/\r?\n/);
	let colIdx = {
		level: 0,
		page_num: 1,
		block_num: 2,
		par_num: 3,
		line_num: 4,
		word_num: 5,
		left: 6,
		top: 7,
		width: 8,
		height: 9,
		conf: 10,
		text: 11
	};

	let startRow = 0;
	const firstCols = (rawLines[0] ?? '').split('\t').map((c) => c.trim());
	if (firstCols[0] === 'level' && firstCols.includes('text')) {
		const idxOf = (name: string, def: number) => {
			const i = firstCols.indexOf(name);
			return i >= 0 ? i : def;
		};
		colIdx = {
			level: idxOf('level', 0),
			page_num: idxOf('page_num', 1),
			block_num: idxOf('block_num', 2),
			par_num: idxOf('par_num', 3),
			line_num: idxOf('line_num', 4),
			word_num: idxOf('word_num', 5),
			left: idxOf('left', 6),
			top: idxOf('top', 7),
			width: idxOf('width', 8),
			height: idxOf('height', 9),
			conf: idxOf('conf', 10),
			text: idxOf('text', 11)
		};
		startRow = 1;
	}

	interface RawWord {
		lineKey: string;
		blockKey: string;
		text: string;
		conf: number;
		x: number;
		y: number;
		w: number;
		h: number;
	}

	const rawWords: RawWord[] = [];
	for (let r = startRow; r < rawLines.length; r++) {
		const line = rawLines[r];
		if (!line) continue;
		const cols = line.split('\t');
		if (cols.length <= colIdx.text) continue;

		const level = Number(cols[colIdx.level]);
		if (level !== 5) continue;

		const text = cols.slice(colIdx.text).join('\t').trim();
		if (!text) continue;

		const pxLeft = Number(cols[colIdx.left]);
		const pxTop = Number(cols[colIdx.top]);
		const pxW = Number(cols[colIdx.width]);
		const pxH = Number(cols[colIdx.height]);
		const conf = Number(cols[colIdx.conf]);

		if (!Number.isFinite(pxLeft) || !Number.isFinite(pxTop) || pxW <= 0 || pxH <= 0) continue;

		const hasAlnum = /[A-Za-z0-9\u00C0-\u024F\u0600-\u06FF\u4E00-\u9FFF]/.test(text);
		const isUsefulSymbol = /^[#@$%&*+=:/\\.,!?()[\]{}<>_-]{1,}$/.test(text);
		if (Number.isFinite(conf) && conf < 15) {
			if (!(conf >= 0 && hasAlnum)) {
				continue;
			}
		}
		// Reject lone single-pixel noise glyphs with implausible confidence
		if (!hasAlnum && !isUsefulSymbol && (!Number.isFinite(conf) || conf < 40)) continue;

		const pageNum = cols[colIdx.page_num] ?? '1';
		const blockNum = cols[colIdx.block_num] ?? '1';
		const parNum = cols[colIdx.par_num] ?? '1';
		const lineNum = cols[colIdx.line_num] ?? '1';

		rawWords.push({
			lineKey: `${pageNum}-${blockNum}-${parNum}-${lineNum}`,
			blockKey: `${pageNum}-${blockNum}-${parNum}`,
			text,
			conf: Number.isFinite(conf) ? conf : 0,
			x: offsetX + pxLeft / sx,
			y: offsetY + pxTop / sy,
			w: pxW / sx,
			h: pxH / sy
		});
	}

	if (rawWords.length === 0) return { words: [], lines: [], fullText: '' };

	// Group words into line buckets, then sort words horizontally within each line and lines top-to-bottom
	const buckets = new Map<string, RawWord[]>();
	for (const rw of rawWords) {
		const list = buckets.get(rw.lineKey);
		if (list) list.push(rw);
		else buckets.set(rw.lineKey, [rw]);
	}

	interface LineDraft {
		blockKey: string;
		words: RawWord[];
		x: number;
		y: number;
		w: number;
		h: number;
	}

	const lineDrafts: LineDraft[] = [];
	for (const group of buckets.values()) {
		group.sort((a, b) => a.x - b.x || a.y - b.y);
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const w of group) {
			if (w.x < minX) minX = w.x;
			if (w.y < minY) minY = w.y;
			if (w.x + w.w > maxX) maxX = w.x + w.w;
			if (w.y + w.h > maxY) maxY = w.y + w.h;
		}
		if (group.length >= 3) {
			const heights = group.map((w) => w.h).sort((a, b) => a - b);
			const medH = heights[Math.floor(heights.length / 2)] || 0;
			if (medH > 0) {
				let nMinY = Infinity;
				let nMaxY = -Infinity;
				let matchedCount = 0;
				for (const w of group) {
					if (w.h >= medH * 0.45 && w.h <= medH * 1.85) {
						if (w.y < nMinY) nMinY = w.y;
						if (w.y + w.h > nMaxY) nMaxY = w.y + w.h;
						matchedCount += 1;
					}
				}
				if (matchedCount >= 2 && nMaxY > nMinY) {
					minY = nMinY;
					maxY = nMaxY;
				}
			}
		}
		lineDrafts.push({
			blockKey: group[0].blockKey,
			words: group,
			x: minX,
			y: minY,
			w: Math.max(1, maxX - minX),
			h: Math.max(1, maxY - minY)
		});
	}

	lineDrafts.sort((a, b) => {
		const dy = a.y - b.y;
		if (Math.abs(dy) > Math.min(a.h, b.h) * 0.45) return dy;
		return a.x - b.x;
	});

	const words: CtsWordBox[] = [];
	const lines: CtsTextLine[] = [];
	const textChunks: string[] = [];
	let prevBlockKey = '';

	for (let li = 0; li < lineDrafts.length; li++) {
		const ld = lineDrafts[li];
		const wordIndices: number[] = [];
		const parts: string[] = [];
		for (const rw of ld.words) {
			const idx = words.length;
			words.push({
				index: idx,
				lineId: li,
				text: rw.text,
				conf: rw.conf,
				x: rw.x,
				y: rw.y,
				w: rw.w,
				h: rw.h
			});
			wordIndices.push(idx);
			parts.push(rw.text);
		}
		const lineText = parts.join(' ').trim();
		lines.push({
			id: li,
			blockKey: ld.blockKey,
			text: lineText,
			wordIndices,
			x: ld.x,
			y: ld.y,
			w: ld.w,
			h: ld.h
		});
		if (li > 0) {
			textChunks.push(ld.blockKey !== prevBlockKey ? '\n\n' : '\n');
		}
		textChunks.push(lineText);
		prevBlockKey = ld.blockKey;
	}

	return {
		words,
		lines,
		fullText: textChunks.join('')
	};
}

/** Finds the word index containing `(x, y)` or nearest within `pad` pixels, else `-1`. */
export function findWordAtPoint(words: readonly CtsWordBox[], x: number, y: number, pad = 4): number {
	let bestIdx = -1;
	let bestDist = Infinity;
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		if (x >= w.x - 1 && x <= w.x + w.w + 1 && y >= w.y - 1 && y <= w.y + w.h + 1) {
			return w.index;
		}
		const dx = x < w.x ? w.x - x : x > w.x + w.w ? x - (w.x + w.w) : 0;
		const dy = y < w.y ? w.y - y : y > w.y + w.h ? y - (w.y + w.h) : 0;
		const dist = Math.hypot(dx, dy);
		if (dist <= pad && dist < bestDist) {
			bestDist = dist;
			bestIdx = w.index;
		}
	}
	return bestIdx;
}

/**
 * Merges consecutive words on each OCR line into smooth uniform line segments
 * (using the line's normalized `y` and `h`), splitting only across wide column gaps.
 */
export function buildUniformLineSegments(
	lines: readonly CtsTextLine[],
	words: readonly CtsWordBox[]
): CtsTextSegment[] {
	if (lines.length === 0 || words.length === 0) return [];
	const wordMap = new Map<number, CtsWordBox>();
	for (const w of words) wordMap.set(w.index, w);

	const out: CtsTextSegment[] = [];
	for (const line of lines) {
		const lineWords: CtsWordBox[] = [];
		for (const idx of line.wordIndices) {
			const w = wordMap.get(idx);
			if (w) lineWords.push(w);
		}
		if (lineWords.length === 0) continue;

		const maxGap = Math.max(24, line.h * 2.4);
		let segWords: CtsWordBox[] = [lineWords[0]];
		for (let i = 1; i < lineWords.length; i++) {
			const prev = segWords[segWords.length - 1];
			const cur = lineWords[i];
			if (cur.x - (prev.x + prev.w) > maxGap) {
				out.push({
					lineId: line.id,
					wordIndices: segWords.map((item) => item.index),
					x: segWords[0].x,
					y: line.y,
					w: Math.max(1, prev.x + prev.w - segWords[0].x),
					h: line.h
				});
				segWords = [cur];
			} else {
				segWords.push(cur);
			}
		}
		const last = segWords[segWords.length - 1];
		out.push({
			lineId: line.id,
			wordIndices: segWords.map((item) => item.index),
			x: segWords[0].x,
			y: line.y,
			w: Math.max(1, last.x + last.w - segWords[0].x),
			h: line.h
		});
	}
	return out;
}

/**
 * Merges contiguous selected words on each line into continuous uniform selection bars
 * instead of noisy per-word boxes.
 */
export function buildSelectedLineRects(
	lines: readonly CtsTextLine[],
	words: readonly CtsWordBox[],
	selectedWordIndices: readonly number[]
): CtsRect[] {
	if (lines.length === 0 || words.length === 0 || selectedWordIndices.length === 0) return [];
	const selectedSet = new Set(selectedWordIndices);
	const wordMap = new Map<number, CtsWordBox>();
	for (const w of words) wordMap.set(w.index, w);

	const out: CtsRect[] = [];
	for (const line of lines) {
		const maxGap = Math.max(28, line.h * 2.6);
		let runFirst: CtsWordBox | null = null;
		let runLast: CtsWordBox | null = null;

		const flush = () => {
			if (runFirst && runLast) {
				out.push({
					x: runFirst.x,
					y: line.y,
					w: Math.max(1, runLast.x + runLast.w - runFirst.x),
					h: line.h
				});
			}
			runFirst = null;
			runLast = null;
		};

		for (const idx of line.wordIndices) {
			if (!selectedSet.has(idx)) {
				flush();
				continue;
			}
			const w = wordMap.get(idx);
			if (!w) continue;
			if (!runFirst || !runLast) {
				runFirst = w;
				runLast = w;
			} else if (w.x - (runLast.x + runLast.w) <= maxGap) {
				runLast = w;
			} else {
				flush();
				runFirst = w;
				runLast = w;
			}
		}
		flush();
	}
	return out;
}

/**
 * Hits anywhere inside a uniform line segment (including inter-word spaces) and resolves
 * the exact word at or horizontally nearest `(x, y)`.
 */
export function findTextHitForPointer(
	_lines: readonly CtsTextLine[],
	words: readonly CtsWordBox[],
	segments: readonly CtsTextSegment[],
	x: number,
	y: number,
	padX = 6,
	padY = 4
): { wordIndex: number; lineId: number; segmentIndex: number } | null {
	if (segments.length === 0 || words.length === 0) return null;
	let bestSegIdx = -1;
	let bestScore = Infinity;

	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i];
		if (
			x >= seg.x - padX &&
			x <= seg.x + seg.w + padX &&
			y >= seg.y - padY &&
			y <= seg.y + seg.h + padY
		) {
			const dx = x < seg.x ? seg.x - x : x > seg.x + seg.w ? x - (seg.x + seg.w) : 0;
			const cy = seg.y + seg.h * 0.5;
			const score = Math.abs(y - cy) + dx * 0.5;
			if (score < bestScore) {
				bestScore = score;
				bestSegIdx = i;
			}
		}
	}

	if (bestSegIdx < 0) return null;
	const seg = segments[bestSegIdx];
	const wordMap = new Map<number, CtsWordBox>();
	for (const w of words) wordMap.set(w.index, w);

	let bestWordIdx = -1;
	let bestWordDist = Infinity;
	for (const idx of seg.wordIndices) {
		const w = wordMap.get(idx);
		if (!w) continue;
		if (x >= w.x && x <= w.x + w.w) {
			return { wordIndex: w.index, lineId: seg.lineId, segmentIndex: bestSegIdx };
		}
		const dx = x < w.x ? w.x - x : x > w.x + w.w ? x - (w.x + w.w) : 0;
		if (dx < bestWordDist) {
			bestWordDist = dx;
			bestWordIdx = w.index;
		}
	}

	if (bestWordIdx < 0) return null;
	return { wordIndex: bestWordIdx, lineId: seg.lineId, segmentIndex: bestSegIdx };
}

/**
 * Continuous reading-order drag resolver: never stalls across inter-word whitespace,
 * blank line gaps, or margins outside a line.
 */
export function findWordForDragSelection(
	lines: readonly CtsTextLine[],
	words: readonly CtsWordBox[],
	x: number,
	y: number
): number {
	if (words.length === 0) return -1;
	if (lines.length === 0) {
		return findWordAtPoint(words, x, y, 240);
	}

	const wordMap = new Map<number, CtsWordBox>();
	for (const w of words) wordMap.set(w.index, w);

	let topY = Infinity;
	let bottomY = -Infinity;
	let topLine = lines[0];
	let bottomLine = lines[lines.length - 1];
	for (const l of lines) {
		if (l.y < topY) {
			topY = l.y;
			topLine = l;
		}
		if (l.y + l.h > bottomY) {
			bottomY = l.y + l.h;
			bottomLine = l;
		}
	}

	if (y < topY - Math.max(12, topLine.h * 0.8) && topLine.wordIndices.length > 0) {
		return topLine.wordIndices[0];
	}
	if (y > bottomY + Math.max(12, bottomLine.h * 0.8) && bottomLine.wordIndices.length > 0) {
		return bottomLine.wordIndices[bottomLine.wordIndices.length - 1];
	}

	let bestLine: CtsTextLine | null = null;
	let bestScore = Infinity;
	for (const l of lines) {
		const dy = y < l.y - 2 ? l.y - y : y > l.y + l.h + 2 ? y - (l.y + l.h) : 0;
		const dx = x < l.x ? l.x - x : x > l.x + l.w ? x - (l.x + l.w) : 0;
		const score = dy * 1000 + dx;
		if (score < bestScore) {
			bestScore = score;
			bestLine = l;
		}
	}

	if (!bestLine || bestLine.wordIndices.length === 0) {
		return findWordAtPoint(words, x, y, 240);
	}

	const lineWords: CtsWordBox[] = [];
	for (const idx of bestLine.wordIndices) {
		const w = wordMap.get(idx);
		if (w) lineWords.push(w);
	}
	if (lineWords.length === 0) return -1;

	if (x <= lineWords[0].x) return lineWords[0].index;
	const last = lineWords[lineWords.length - 1];
	if (x >= last.x + last.w) return last.index;

	let bestWord = lineWords[0];
	let bestDx = Infinity;
	for (const w of lineWords) {
		if (x >= w.x && x <= w.x + w.w) return w.index;
		const dx = x < w.x ? w.x - x : x - (w.x + w.w);
		if (dx < bestDx) {
			bestDx = dx;
			bestWord = w;
		}
	}
	return bestWord.index;
}

/** Returns contiguous word indices in reading order between `anchorIdx` and `currentIdx`. */
export function selectWordRange(
	words: readonly CtsWordBox[],
	anchorIdx: number,
	currentIdx: number
): number[] {
	if (words.length === 0 || anchorIdx < 0 || currentIdx < 0) return [];
	const aPos = words.findIndex((w) => w.index === anchorIdx);
	const bPos = words.findIndex((w) => w.index === currentIdx);
	if (aPos < 0 || bPos < 0) return [];
	const lo = Math.min(aPos, bPos);
	const hi = Math.max(aPos, bPos);
	const out: number[] = [];
	for (let i = lo; i <= hi; i++) {
		out.push(words[i].index);
	}
	return out;
}

/** Extracts selected words formatted cleanly by line breaks and paragraph breaks. */
export function extractSelectedText(
	words: readonly CtsWordBox[],
	lines: readonly CtsTextLine[],
	selectedIndices: readonly number[]
): string {
	if (selectedIndices.length === 0) return '';
	const selectedSet = new Set(selectedIndices);
	const wordMap = new Map<number, CtsWordBox>();
	for (const w of words) wordMap.set(w.index, w);

	if (lines.length === 0) {
		return words
			.filter((w) => selectedSet.has(w.index))
			.map((w) => w.text)
			.join(' ');
	}

	const pickedLines: Array<{ blockKey: string; text: string }> = [];
	for (const line of lines) {
		const tokens: string[] = [];
		for (const idx of line.wordIndices) {
			if (selectedSet.has(idx)) {
				const w = wordMap.get(idx);
				if (w) tokens.push(w.text);
			}
		}
		if (tokens.length > 0) {
			pickedLines.push({ blockKey: line.blockKey, text: tokens.join(' ') });
		}
	}

	let out = '';
	for (let i = 0; i < pickedLines.length; i++) {
		if (i > 0) {
			out += pickedLines[i].blockKey !== pickedLines[i - 1].blockKey ? '\n\n' : '\n';
		}
		out += pickedLines[i].text;
	}
	return out;
}

function unescapeWifiField(s: string): string {
	return s.replace(/\\([\\;,:"'])/g, '$1');
}

/** Parses QR/barcode payloads (`WIFI:`, URLs, `mailto:`, `tel:`, `otpauth:`, vCard, or raw text). */
export function parseQrPayload(rawText: string): CtsQrPayload {
	const raw = rawText.trim();
	if (/^WIFI:/i.test(raw)) {
		const body = raw.slice(5);
		// Split on unescaped semicolons
		const fields = body.split(/(?<!\\);/);
		let ssid = '';
		let password = '';
		let security = 'WPA';
		let hidden = false;
		for (const f of fields) {
			const colon = f.indexOf(':');
			if (colon <= 0) continue;
			const k = f.slice(0, colon).toUpperCase();
			const v = unescapeWifiField(f.slice(colon + 1));
			if (k === 'S') ssid = v;
			else if (k === 'P') password = v;
			else if (k === 'T') security = v || 'nopass';
			else if (k === 'H') hidden = /^true$/i.test(v);
		}
		return {
			raw,
			kind: 'wifi',
			label: ssid ? `Wi-Fi: ${ssid}` : 'Wi-Fi Network',
			detail: password ? `Pass: ${password}` : security === 'nopass' ? 'Open network' : security,
			wifi: { ssid, password, security, hidden }
		};
	}

	if (/^https?:\/\/\S+$/i.test(raw)) {
		const clean = raw.replace(/^https?:\/\//i, '');
		const short = clean.length > 34 ? `${clean.slice(0, 33)}…` : clean;
		return {
			raw,
			kind: 'url',
			label: short,
			detail: 'Open QR URL',
			url: raw
		};
	}

	if (/^mailto:([^\s?]+)/i.test(raw)) {
		const addr = raw.replace(/^mailto:/i, '').split('?')[0] ?? raw;
		return {
			raw,
			kind: 'email',
			label: addr,
			detail: 'Email from QR',
			url: raw
		};
	}

	if (/^tel:([^\s]+)/i.test(raw)) {
		const num = raw.replace(/^tel:/i, '');
		return {
			raw,
			kind: 'phone',
			label: num,
			detail: 'Call / Copy number',
			url: raw
		};
	}

	if (/^otpauth:\/\//i.test(raw)) {
		const m = raw.match(/^otpauth:\/\/(?:totp|hotp)\/([^?]+)/i);
		const account = m ? decodeURIComponent(m[1]).slice(0, 30) : 'Authenticator';
		return {
			raw,
			kind: 'otp',
			label: `2FA: ${account}`,
			detail: 'Authenticator URI'
		};
	}

	if (/BEGIN:VCARD/i.test(raw)) {
		const fn = raw.match(/^FN(?:;[^:]*)?:(.+)$/im)?.[1]?.trim();
		return {
			raw,
			kind: 'vcard',
			label: fn ? `Contact: ${fn}` : 'Contact Card',
			detail: 'vCard QR'
		};
	}

	const compact = raw.replace(/\s+/g, ' ');
	return {
		raw,
		kind: 'text',
		label: compact.length > 34 ? `${compact.slice(0, 33)}…` : compact,
		detail: 'QR / Barcode'
	};
}

/**
 * Pure recursive-descent arithmetic evaluator — ZERO `eval()` or `new Function()`.
 * Supports `+`, `-`, `*`, `×`, `/`, `÷`, `%`, `^`, parentheses, and `N% of M`.
 */
export function evaluateSafeMath(exprText: string): { value: number; formatted: string } | null {
	let s = exprText.trim();
	if (!s || s.length > 96) return null;

	// Strip trailing "=" if user circled "12 * 4 ="
	s = s.replace(/\s*=\s*$/, '').trim();
	if (!s) return null;

	// Support "15% of 240" or "12.5% of $1,200"
	const pctOf = s.match(/^([+-]?\d+(?:[.,]\d+)?)\s*%\s+of\s+\$?([+-]?[\d,]+(?:\.\d+)?)$/i);
	if (pctOf) {
		const pct = Number(pctOf[1].replace(',', '.'));
		const base = Number(pctOf[2].replace(/,/g, ''));
		if (Number.isFinite(pct) && Number.isFinite(base)) {
			const val = (pct / 100) * base;
			return { value: val, formatted: formatNumberResult(val) };
		}
		return null;
	}

	// Must contain at least one arithmetic operator so plain numbers don't trigger math chips
	const normalized = s
		.replace(/[×✕]/g, '*')
		.replace(/[÷]/g, '/')
		.replace(/[−–—]/g, '-')
		.replace(/(\d),(?=\d{3}(?:\D|$))/g, '$1')
		.trim();

	if (!/[+\-*/%^]/.test(normalized) || !/\d/.test(normalized)) return null;
	if (!/^[0-9.\s+\-*/%^()]+$/.test(normalized)) return null;

	// Reject plain phone/date patterns like "2026-12-16" or "12/16/2026" or "555-1234"
	if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(normalized.replace(/\s+/g, ''))) return null;
	if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(normalized.replace(/\s+/g, ''))) return null;

	let pos = 0;
	let sawBinaryOp = false;

	const skipWs = () => {
		while (pos < normalized.length && /\s/.test(normalized[pos])) pos++;
	};

	const parseExpr = (): number => {
		let left = parseTerm();
		for (;;) {
			skipWs();
			const ch = normalized[pos];
			if (ch === '+' || ch === '-') {
				sawBinaryOp = true;
				pos++;
				const right = parseTerm();
				left = ch === '+' ? left + right : left - right;
			} else {
				break;
			}
		}
		return left;
	};

	const parseTerm = (): number => {
		let left = parsePower();
		for (;;) {
			skipWs();
			const ch = normalized[pos];
			if (ch === '*' || ch === '/' || ch === '%') {
				sawBinaryOp = true;
				pos++;
				const right = parsePower();
				if (ch === '*') left *= right;
				else if (ch === '/') {
					if (right === 0) throw new Error('div0');
					left /= right;
				} else {
					if (right === 0) throw new Error('mod0');
					left %= right;
				}
			} else {
				break;
			}
		}
		return left;
	};

	const parsePower = (): number => {
		const base = parseUnary();
		skipWs();
		if (normalized[pos] === '^') {
			sawBinaryOp = true;
			pos++;
			const exp = parsePower();
			return Math.pow(base, exp);
		}
		return base;
	};

	const parseUnary = (): number => {
		skipWs();
		const ch = normalized[pos];
		if (ch === '+') {
			pos++;
			return parseUnary();
		}
		if (ch === '-') {
			pos++;
			return -parseUnary();
		}
		return parsePrimary();
	};

	const parsePrimary = (): number => {
		skipWs();
		if (normalized[pos] === '(') {
			pos++;
			const val = parseExpr();
			skipWs();
			if (normalized[pos] !== ')') throw new Error('paren');
			pos++;
			return val;
		}
		const start = pos;
		let dots = 0;
		while (pos < normalized.length) {
			const c = normalized[pos];
			if (c >= '0' && c <= '9') pos++;
			else if (c === '.' && dots === 0) {
				dots++;
				pos++;
			} else break;
		}
		if (pos === start || normalized.slice(start, pos) === '.') throw new Error('num');
		const n = Number(normalized.slice(start, pos));
		if (!Number.isFinite(n)) throw new Error('inf');
		return n;
	};

	try {
		const val = parseExpr();
		skipWs();
		if (pos !== normalized.length || !sawBinaryOp || !Number.isFinite(val)) return null;
		return { value: val, formatted: formatNumberResult(val) };
	} catch {
		return null;
	}
}

function formatNumberResult(val: number): string {
	if (Number.isInteger(val) && Math.abs(val) < 1e12) return String(val);
	const abs = Math.abs(val);
	if (abs > 0 && abs < 0.0001) return val.toExponential(3);
	const rounded = Math.round(val * 10000) / 10000;
	return String(rounded);
}

function toHexColor(r: number, g: number, b: number): string {
	const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
	return `#${clamp(r)}${clamp(g)}${clamp(b)}`.toUpperCase();
}

function detectUnitConversion(text: string): { label: string; copyValue: string } | null {
	// Temperature: 72°F, 72 deg F, 25 C
	const tempM = text.match(/\b(-?\d+(?:\.\d+)?)\s*(?:°|deg(?:rees?)?\s*)([CFcf])\b/);
	if (tempM) {
		const val = Number(tempM[1]);
		if (Number.isFinite(val)) {
			if (tempM[2].toUpperCase() === 'F') {
				const c = formatNumberResult(((val - 32) * 5) / 9);
				return { label: `${tempM[1]}°F = ${c}°C`, copyValue: `${c}°C` };
			}
			const f = formatNumberResult((val * 9) / 5 + 32);
			return { label: `${tempM[1]}°C = ${f}°F`, copyValue: `${f}°F` };
		}
	}

	const unitM = text.match(
		/\b(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(km|mi|miles?|m|ft|feet|foot|cm|in|inch(?:es)?|kg|lbs?|pounds?|g|oz|l|liters?|litres?|gal|gallons?|ml|fl\s*oz|mph|km\/h|kph|gib|gb|mib|mb|tb)\b/i
	);
	if (!unitM) return null;
	const num = Number(unitM[1].replace(/,/g, ''));
	if (!Number.isFinite(num)) return null;
	const u = unitM[2].toLowerCase().replace(/\s+/g, ' ');

	let resVal: number;
	let resUnit: string;
	if (u === 'km') {
		resVal = num * 0.621371;
		resUnit = 'mi';
	} else if (u === 'mi' || u === 'mile' || u === 'miles') {
		resVal = num * 1.609344;
		resUnit = 'km';
	} else if (u === 'm') {
		resVal = num * 3.28084;
		resUnit = 'ft';
	} else if (u === 'ft' || u === 'feet' || u === 'foot') {
		resVal = num * 0.3048;
		resUnit = 'm';
	} else if (u === 'cm') {
		resVal = num / 2.54;
		resUnit = 'in';
	} else if (u === 'in' || u === 'inch' || u === 'inches') {
		resVal = num * 2.54;
		resUnit = 'cm';
	} else if (u === 'kg') {
		resVal = num * 2.20462;
		resUnit = 'lb';
	} else if (u === 'lb' || u === 'lbs' || u === 'pound' || u === 'pounds') {
		resVal = num * 0.453592;
		resUnit = 'kg';
	} else if (u === 'g') {
		resVal = num * 0.035274;
		resUnit = 'oz';
	} else if (u === 'oz') {
		resVal = num * 28.3495;
		resUnit = 'g';
	} else if (u === 'l' || u === 'liter' || u === 'liters' || u === 'litre' || u === 'litres') {
		resVal = num * 0.264172;
		resUnit = 'gal';
	} else if (u === 'gal' || u === 'gallon' || u === 'gallons') {
		resVal = num * 3.78541;
		resUnit = 'L';
	} else if (u === 'ml') {
		resVal = num * 0.033814;
		resUnit = 'fl oz';
	} else if (u === 'fl oz') {
		resVal = num * 29.5735;
		resUnit = 'ml';
	} else if (u === 'mph') {
		resVal = num * 1.60934;
		resUnit = 'km/h';
	} else if (u === 'km/h' || u === 'kph') {
		resVal = num * 0.621371;
		resUnit = 'mph';
	} else if (u === 'gib') {
		resVal = num * 1.07374;
		resUnit = 'GB';
	} else if (u === 'gb') {
		resVal = num / 1.07374;
		resUnit = 'GiB';
	} else if (u === 'mib') {
		resVal = num * 1.04858;
		resUnit = 'MB';
	} else if (u === 'mb') {
		resVal = num / 1.04858;
		resUnit = 'MiB';
	} else if (u === 'tb') {
		resVal = num * 931.323;
		resUnit = 'GiB';
	} else {
		return null;
	}

	const formatted = `${formatNumberResult(resVal)} ${resUnit}`;
	return { label: `= ${formatted}`, copyValue: formatted };
}

/** Extracts high-signal actionable entities (URLs, emails, phones, colors, math, units, hex, timestamps). */
export function extractCtsEntities(text: string): CtsEntity[] {
	if (!text || !text.trim()) return [];
	const out: CtsEntity[] = [];
	const seen = new Set<string>();

	const push = (ent: CtsEntity) => {
		if (out.length >= 6) return;
		const key = `${ent.kind}:${ent.copyValue.toLowerCase()}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push(ent);
	};

	// 1. Explicit URLs
	for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>"'`)\]]+/gi)) {
		const url = m[0].replace(/[.,;:!?]+$/, '');
		const short = url.replace(/^https?:\/\//i, '');
		push({
			kind: 'url',
			label: short.length > 28 ? `${short.slice(0, 27)}…` : short,
			value: url,
			copyValue: url,
			actionUrl: url
		});
	}

	// 2. Emails
	for (const m of text.matchAll(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g)) {
		const email = m[0];
		push({
			kind: 'email',
			label: email.length > 28 ? `${email.slice(0, 27)}…` : email,
			value: email,
			copyValue: email,
			actionUrl: `mailto:${email}`
		});
	}

	// 3. Bare well-formed domains (e.g. github.com/foo/bar or docs.rs/serde) when no full URL already matched
	const commonTlds =
		'(?:com|org|net|io|dev|ai|app|rs|sh|edu|gov|co\\.uk|uk|de|fr|jp)';
	const bareRe = new RegExp(`\\b([a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.${commonTlds}(?:\\/[^\\s<>"'\`)\\]]+)?)\\b`, 'gi');
	for (const m of text.matchAll(bareRe)) {
		const dom = m[1].replace(/[.,;:!?]+$/, '');
		const idx = m.index ?? 0;
		const before = idx > 0 ? text.slice(Math.max(0, idx - 8), idx) : '';
		if (/@$/.test(before) || /:\/\//.test(before)) continue;
		const full = `https://${dom}`;
		if (seen.has(`url:${full.toLowerCase()}`)) continue;
		push({
			kind: 'url',
			label: dom.length > 28 ? `${dom.slice(0, 27)}…` : dom,
			value: full,
			copyValue: full,
			actionUrl: full
		});
	}

	// 4. Colors (#RRGGBB / #RGB or rgb(r, g, b))
	for (const m of text.matchAll(/#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g)) {
		const raw = m[1];
		const hex =
			raw.length === 3
				? `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`.toUpperCase()
				: `#${raw.toUpperCase()}`;
		push({
			kind: 'color',
			label: hex,
			value: hex,
			copyValue: hex,
			colorHex: hex
		});
	}
	for (const m of text.matchAll(/\brgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)/gi)) {
		const hex = toHexColor(Number(m[1]), Number(m[2]), Number(m[3]));
		push({
			kind: 'color',
			label: hex,
			value: hex,
			copyValue: hex,
			colorHex: hex
		});
	}

	// 5. Math expressions (check individual lines, optional label prefix like "Total: ...", or simple equations)
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const strippedPrefix = trimmed.replace(/^[A-Za-z\s]{1,24}:\s*/, '');
		const math = evaluateSafeMath(trimmed) ?? (strippedPrefix !== trimmed ? evaluateSafeMath(strippedPrefix) : null);
		if (math) {
			push({
				kind: 'math',
				label: `= ${math.formatted}`,
				value: math.formatted,
				copyValue: math.formatted
			});
		}
	}

	// 6. Unit conversions
	const unit = detectUnitConversion(text);
	if (unit) {
		push({
			kind: 'unit',
			label: unit.label,
			value: unit.copyValue,
			copyValue: unit.copyValue
		});
	}

	// 7. Hex literals (0x...)
	for (const m of text.matchAll(/\b0x([0-9a-fA-F]{2,12})\b/g)) {
		const dec = parseInt(m[1], 16);
		if (Number.isSafeInteger(dec)) {
			const decStr = String(dec);
			push({
				kind: 'hexnum',
				label: `0x${m[1]} = ${decStr}`,
				value: decStr,
				copyValue: decStr
			});
		}
	}

	// 8. Unix timestamps (plausible 2001..2099 epoch seconds or milliseconds)
	for (const m of text.matchAll(/\b(1[0-9]{9}|[23][0-9]{9}|1[0-9]{12}|[23][0-9]{12})\b/g)) {
		const raw = m[1];
		const ms = raw.length === 13 ? Number(raw) : Number(raw) * 1000;
		if (ms >= 1_000_000_000_000 && ms <= 4_102_444_800_000) {
			const d = new Date(ms);
			if (!Number.isNaN(d.getTime())) {
				const iso = d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
				push({
					kind: 'timestamp',
					label: iso,
					value: iso,
					copyValue: iso
				});
			}
		}
	}

	// 9. Phone numbers (must have separator formatting or leading + so IDs/timestamps don't match)
	for (const m of text.matchAll(/(?:^|[\s:(])(\+?\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]\d{3,4}[\s.-]?\d{3,4})(?=$|[\s.,;)])/g)) {
		const phone = m[1].trim();
		const digits = phone.replace(/\D/g, '');
		if (digits.length >= 7 && digits.length <= 15 && !/^\d{4}-\d{2}-\d{2}$/.test(phone)) {
			push({
				kind: 'phone',
				label: phone,
				value: phone,
				copyValue: phone,
				actionUrl: `tel:${phone.replace(/[^\d+]/g, '')}`
			});
		}
	}

	return out;
}

/**
 * Computes screen-clamped `{ x, y }` coordinates for floating Lens action bars.
 */
export function computeFloatingPlacement(
	sel: CtsRect,
	panelW: number,
	panelH: number,
	monW: number,
	monH: number,
	safeBottom = 92,
	preferSide: 'below' | 'beside' = 'below'
): CtsPoint {
	const margin = 12;
	const maxX = Math.max(margin, monW - panelW - margin);
	const maxY = Math.max(margin, monH - safeBottom - panelH);

	if (preferSide === 'beside') {
		const rightX = sel.x + sel.w + 14;
		const leftX = sel.x - panelW - 14;
		const clampedY = Math.round(Math.max(margin, Math.min(maxY, sel.y)));
		if (rightX <= maxX) {
			return { x: Math.round(rightX), y: clampedY };
		}
		if (leftX >= margin) {
			return { x: Math.round(leftX), y: clampedY };
		}
	}

	const centeredX = Math.round(Math.max(margin, Math.min(maxX, sel.x + (sel.w - panelW) / 2)));
	const belowY = sel.y + sel.h + 10;
	if (belowY <= maxY) {
		return { x: centeredX, y: Math.round(belowY) };
	}
	const aboveY = sel.y - panelH - 10;
	if (aboveY >= margin) {
		return { x: centeredX, y: Math.round(Math.min(maxY, aboveY)) };
	}
	return {
		x: centeredX,
		y: Math.round(Math.max(margin, Math.min(maxY, sel.y + sel.h - panelH - 10)))
	};
}
