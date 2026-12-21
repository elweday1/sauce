/**
 * Pure zero-dependency lyrics parsing, timing, grouping, normalization, and cache-key engine
 * shared by `src/modules/media/lyrics.ts` and `src/modules/media/worker.ts`.
 */

export type LyricsProviderId = 'auto' | 'sidecar' | 'betterlyrics' | 'lyricsplus' | 'lrclib' | 'embedded';
export type LyricsSyncKind = 'word' | 'line' | 'plain' | 'instrumental';

export interface LyricWord {
	t: number; // start seconds
	e: number; // end seconds
	x: string; // exact text slice (including trailing space)
}

export interface LyricRawLine {
	t: number;
	e?: number;
	x: string;
	w?: LyricWord[];
	voice?: string;
	background?: boolean;
	group?: number;
}

export interface LyricVoiceMeta {
	name?: string;
	type?: string; // 'person' | 'group' | 'other'
}

export interface LyricPart {
	t: number;
	e: number;
	x: string;
	w: LyricWord[];
	voice: string;
	voiceIndex: number;
	side: -1 | 0 | 1; // duet alignment: -1 left, 0 center, +1 right
	chorus: boolean;
	background: boolean;
}

export interface LyricGroup {
	t: number;
	e: number;
	parts: LyricPart[];
	x: string;
}

export type LyricDisplayItem =
	| { kind: 'line'; lineIndex: number; t: number; e: number; group: LyricGroup }
	| { kind: 'break'; lineIndex: number; t: number; e: number }
	| { kind: 'plain'; lineIndex: number; text: string };

export interface LyricsResult {
	found: boolean;
	instrumental: boolean;
	source: Exclude<LyricsProviderId, 'auto'>;
	syncKind: LyricsSyncKind;
	attributionName: string;
	groups: LyricGroup[];
	plainLines: string[];
	durationSec: number;
}

export interface LyricsChoiceInfo {
	source: LyricsProviderId;
	label: string;
	subtitle: string;
	syncKind?: LyricsSyncKind;
	available: boolean;
}

export interface LyricsQuery {
	title: string;
	artist: string;
	album?: string;
	durationSec?: number;
	fileUrl?: string;
	embeddedText?: string;
}

const LEADING_TIMESTAMP_RE = /^\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/;
const TRAILING_TIMESTAMP_RE = /\s*\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]\s*$/;
const WORD_TAG_RE = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
const OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const NOISE_PARENS_RE =
	/\s*[([（【](?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?|visualizer|mv)|lyric(?:s)?\s*(?:video)?|audio|hd|4k|hq|explicit|clean|remastered(?:\s*\d{4})?|full\s*song|mv)[^)\]）】]*[)\]）】]/gi;
const CHANNEL_NOISE_RE = /\s*(?:-\s*topic|vevo|official|music|records|tv)$/i;

function parseTimeTag(minStr: string, secStr: string, fracStr?: string): number {
	const mins = Number(minStr) || 0;
	const secs = Number(secStr) || 0;
	let frac = 0;
	if (fracStr) {
		if (fracStr.length === 1) frac = Number(fracStr) / 10;
		else if (fracStr.length === 2) frac = Number(fracStr) / 100;
		else frac = Number(fracStr.slice(0, 3)) / 1000;
	}
	return mins * 60 + secs + frac;
}

function trimWordsEnd(words: LyricWord[]): { words: LyricWord[]; text: string } {
	const out = words.map((w) => ({ t: w.t, e: w.e, x: w.x }));
	while (out.length > 0) {
		const last = out[out.length - 1]!;
		const trimmed = last.x.trimEnd();
		if (trimmed.length === 0) {
			out.pop();
			continue;
		}
		last.x = trimmed;
		break;
	}
	return { words: out, text: out.map((w) => w.x).join('') };
}

function normalizeWs(s: string): string {
	return s.replace(/\s+/g, ' ').trim();
}

/** Parses standard LRC (`[mm:ss.xx]`) AND enhanced word-synced LRC (`<mm:ss.xx>`). */
export function parseLrc(rawText: string): {
	lines: LyricRawLine[];
	plain: string;
	hasWordSync: boolean;
} {
	if (!rawText || !rawText.trim()) return { lines: [], plain: '', hasWordSync: false };

	let offsetSec = 0;
	const rawLines: LyricRawLine[] = [];
	const plainParts: string[] = [];
	let hasWordSync = false;

	for (const line of rawText.replace(/\r\n?/g, '\n').split('\n')) {
		const trimmed = line.trim();
		if (!trimmed) continue;

		const offMatch = trimmed.match(OFFSET_RE);
		if (offMatch) {
			offsetSec = (Number(offMatch[1]) || 0) / 1000;
			continue;
		}

		// Collect only consecutive LEADING `[mm:ss.xx]` timestamps on this line
		const times: number[] = [];
		let rest = trimmed;
		while (rest.length > 0) {
			const m = LEADING_TIMESTAMP_RE.exec(rest);
			if (!m) break;
			times.push(Math.max(0, parseTimeTag(m[1]!, m[2]!, m[3]) - offsetSec));
			rest = rest.slice(m[0].length).replace(/^\s+/, '');
		}
		if (times.length === 0) continue;

		let body = rest.trim();
		if (!body) continue;

		// Preserve optional trailing end-timestamp `[mm:ss.xx]` instead of dropping the whole line
		let explicitEndSec: number | undefined;
		const trailingMatch = TRAILING_TIMESTAMP_RE.exec(body);
		if (trailingMatch) {
			const parsedEnd = Math.max(
				0,
				parseTimeTag(trailingMatch[1]!, trailingMatch[2]!, trailingMatch[3]) - offsetSec
			);
			const stripped = body.slice(0, trailingMatch.index).trim();
			if (stripped) {
				body = stripped;
				explicitEndSec = parsedEnd;
			}
		}

		// Check for enhanced LRC word tags: `<00:12.34>Word <00:12.70>next`
		WORD_TAG_RE.lastIndex = 0;
		const wordMatches: Array<{ index: number; end: number; t: number }> = [];
		let wm: RegExpExecArray | null;
		while ((wm = WORD_TAG_RE.exec(body)) !== null) {
			wordMatches.push({
				index: wm.index,
				end: wm.index + wm[0].length,
				t: Math.max(0, parseTimeTag(wm[1]!, wm[2]!, wm[3]) - offsetSec)
			});
		}

		if (wordMatches.length > 0) {
			hasWordSync = true;
			const rawWords: LyricWord[] = [];
			const prefix = body.slice(0, wordMatches[0]!.index);
			if (prefix) {
				rawWords.push({
					t: times[0]!,
					e: Math.max(times[0]!, wordMatches[0]!.t),
					x: prefix
				});
			}
			for (let i = 0; i < wordMatches.length; i++) {
				const cur = wordMatches[i]!;
				const next = wordMatches[i + 1];
				const segText = body.slice(cur.end, next ? next.index : body.length);
				if (!segText) continue;
				const endT = next
					? next.t
					: explicitEndSec !== undefined && explicitEndSec > cur.t
						? explicitEndSec
						: cur.t + 0.6;
				rawWords.push({ t: cur.t, e: Math.max(cur.t, endT), x: segText });
			}
			const { words, text } = trimWordsEnd(rawWords);
			const cleanText = text.trim();
			if (cleanText && words.length > 0) {
				plainParts.push(cleanText);
				for (const t of times) {
					const shift = t - times[0]!;
					const shiftedEnd =
						explicitEndSec !== undefined && explicitEndSec > times[0]!
							? explicitEndSec + shift
							: undefined;
					rawLines.push({
						t,
						...(shiftedEnd !== undefined ? { e: shiftedEnd } : {}),
						x: text,
						w: words.map((w) => ({ t: w.t + shift, e: w.e + shift, x: w.x }))
					});
				}
			}
		} else {
			plainParts.push(body);
			for (const t of times) {
				const shift = t - times[0]!;
				const shiftedEnd =
					explicitEndSec !== undefined && explicitEndSec > times[0]!
						? explicitEndSec + shift
						: undefined;
				rawLines.push({
					t,
					...(shiftedEnd !== undefined ? { e: shiftedEnd } : {}),
					x: body
				});
			}
		}
	}

	rawLines.sort((a, b) => a.t - b.t);
	return { lines: rawLines, plain: plainParts.join('\n'), hasWordSync };
}

/** Decodes a LyricsPlus v2 JSON payload. */
export function parseLyricsPlus(payload: any): {
	lines: LyricRawLine[];
	voices: Record<string, LyricVoiceMeta>;
	plain: string;
	hasWordSync: boolean;
} {
	if (!payload || !Array.isArray(payload.lyrics)) {
		return { lines: [], voices: {}, plain: '', hasWordSync: false };
	}

	const timed = payload.type === 'Word' || payload.type === 'Line';
	const voices: Record<string, LyricVoiceMeta> = {};
	const agents = payload.metadata?.agents ?? {};
	for (const [key, agent] of Object.entries<any>(agents)) {
		const id = String(agent?.alias || key);
		if (id) voices[id] = { name: agent?.name, type: agent?.type };
	}

	const lines: LyricRawLine[] = [];
	const plain: string[] = [];
	let hasWordSync = false;

	for (let idx = 0; idx < payload.lyrics.length; idx++) {
		const src = payload.lyrics[idx];
		const text = String(src?.text ?? '');
		if (text) plain.push(text);
		if (!timed || typeof src?.time !== 'number' || !Number.isFinite(src.time) || src.time < 0) continue;

		let startSec = src.time / 1000;
		let endSec = src.duration > 0 ? (src.time + src.duration) / 1000 : 0;
		const voice = typeof src?.element?.singer === 'string' ? src.element.singer : '';

		const rawWords: Array<{ t: number; e: number; x: string; bg: boolean }> = [];
		if (payload.type === 'Word' && Array.isArray(src.syllabus) && src.syllabus.length > 0) {
			let valid = true;
			let joined = '';
			for (const s of src.syllabus) {
				if (
					typeof s?.time !== 'number' ||
					!Number.isFinite(s.time) ||
					s.time < 0 ||
					typeof s?.text !== 'string'
				) {
					valid = false;
					break;
				}
				const wt = s.time / 1000;
				const we = s.duration > 0 ? (s.time + s.duration) / 1000 : wt;
				rawWords.push({ t: wt, e: we, x: s.text, bg: Boolean(s.isBackground) });
				joined += s.text;
			}
			const matchesText =
				joined.trim() === text.trim() || normalizeWs(joined) === normalizeWs(text);
			if (!valid || !matchesText) rawWords.length = 0;
		}

		if (rawWords.length === 0) {
			lines.push({ t: startSec, e: endSec, x: text, voice });
			continue;
		}

		hasWordSync = true;
		const hasBg = rawWords.some((w) => w.bg);
		if (!hasBg) {
			const trimmed = trimWordsEnd(rawWords.map(({ t, e, x }) => ({ t, e, x })));
			if (trimmed.words.length === 0) {
				lines.push({ t: startSec, e: endSec, x: text, voice });
				continue;
			}
			startSec = Math.min(startSec, trimmed.words[0]!.t);
			endSec = Math.max(endSec, ...trimmed.words.map((w) => w.e));
			lines.push({
				t: startSec,
				e: endSec,
				x: trimmed.text,
				voice,
				w: trimmed.words
			});
			continue;
		}

		// Split lead & background parts into one synchronized group
		for (const isBg of [false, true]) {
			const subset = rawWords.filter((w) => w.bg === isBg);
			if (subset.length === 0) continue;
			const trimmed = trimWordsEnd(subset.map(({ t, e, x }) => ({ t, e, x })));
			if (!trimmed.text.trim() || trimmed.words.length === 0) continue;
			const pStart = Math.min(...trimmed.words.map((w) => w.t));
			const pEnd = Math.max(...trimmed.words.map((w) => w.e));
			lines.push({
				t: pStart,
				e: pEnd,
				x: trimmed.text,
				w: trimmed.words,
				voice,
				background: isBg,
				group: idx + 1
			});
		}
	}

	lines.sort((a, b) => a.t - b.t);
	return { lines, voices, plain: plain.join('\n'), hasWordSync };
}

/**
 * Cleans browser / YouTube / VEVO MPRIS metadata into clean `{ title, artist }` pairs.
 */
export function normalizeTrackQuery(q: LyricsQuery): { title: string; artist: string; album: string } {
	let title = (q.title || '').trim();
	let artist = (q.artist || '').trim();
	const album = (q.album || '').trim();

	title = title.replace(NOISE_PARENS_RE, '').replace(/\s{2,}/g, ' ').trim();

	const sepMatch = title.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
	if (sepMatch) {
		const left = sepMatch[1]!.trim();
		const right = sepMatch[2]!.trim();
		const artistCompact = artist.toLowerCase().replace(/[^a-z0-9]/g, '');
		const leftCompact = left.toLowerCase().replace(/[^a-z0-9]/g, '');
		const looksLikeChannel =
			!artist ||
			CHANNEL_NOISE_RE.test(artist) ||
			artistCompact.includes(leftCompact) ||
			leftCompact.includes(artistCompact) ||
			/youtube|chrome|chromium|firefox|helium|brave/i.test(artist);
		if (looksLikeChannel && left.length > 0 && right.length > 0) {
			artist = left;
			title = right;
		}
	}

	artist = artist.replace(/\s*-\s*Topic$/i, '').trim();
	if (/vevo$/i.test(artist) && !artist.includes(' ')) {
		artist = artist.replace(/vevo$/i, '').trim();
	}

	const cleanTitle = title.replace(/\s*[([]?(?:feat\.?|ft\.?)\s+[^)\]]+[)\]]?/gi, '').trim();
	return { title: cleanTitle || title, artist, album };
}

function parseTtmlTimestamp(raw: string): number {
	const s = raw.trim();
	if (!s) return NaN;
	if (/^\d+(?:\.\d+)?s$/i.test(s)) return parseFloat(s);
	if (/^\d+(?:\.\d+)?ms$/i.test(s)) return parseFloat(s) / 1000;
	const parts = s.split(':').map(Number);
	if (parts.some((n) => !Number.isFinite(n))) return NaN;
	if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
	if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
	return parts[0]!;
}

function safeCodePoint(code: number): string {
	if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
	try {
		return String.fromCodePoint(code);
	} catch {
		return '';
	}
}

function decodeXmlEntities(s: string): string {
	return s
		.replace(/&amp;/g, '&')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&apos;|&#39;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => safeCodePoint(Number(n)))
		.replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)));
}

/**
 * Extracts balanced `<span ... ttm:role="x-bg" ...>...</span>` blocks without stopping
 * prematurely on nested word `</span>` tags.
 */
function extractBgSpans(pBody: string): { bodyWithoutBg: string; bgInners: string[] } {
	const bgInners: string[] = [];
	const tagRe = /<\/?span\b[^>]*>/gi;
	let out = '';
	let cursor = 0;
	let match: RegExpExecArray | null;

	while ((match = tagRe.exec(pBody)) !== null) {
		const tag = match[0];
		if (tag.startsWith('</') || tag.endsWith('/>')) continue;
		if (!/\bttm:role="x-bg"/i.test(tag)) continue;

		const openStart = match.index;
		const innerStart = openStart + tag.length;
		let depth = 1;
		let innerEnd = -1;
		let closeEnd = -1;

		let innerMatch: RegExpExecArray | null;
		while ((innerMatch = tagRe.exec(pBody)) !== null) {
			const t = innerMatch[0];
			if (t.startsWith('</')) {
				depth -= 1;
				if (depth === 0) {
					innerEnd = innerMatch.index;
					closeEnd = innerMatch.index + t.length;
					break;
				}
			} else if (!t.endsWith('/>')) {
				depth += 1;
			}
		}

		if (closeEnd === -1) {
			// Unbalanced tag: bail cleanly without dropping text
			break;
		}
		out += pBody.slice(cursor, openStart);
		bgInners.push(pBody.slice(innerStart, innerEnd));
		cursor = closeEnd;
	}

	out += pBody.slice(cursor);
	return { bodyWithoutBg: out, bgInners };
}

function extractTimedSpanWords(fragment: string): LyricWord[] {
	const words: LyricWord[] = [];
	const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>(\s*)/gi;
	let sm: RegExpExecArray | null;
	let lastMatchEnd = 0;
	while ((sm = spanRe.exec(fragment)) !== null) {
		const attrs = sm[1]!;
		const wt = parseTtmlTimestamp(attrs.match(/\bbegin="([^"]+)"/)?.[1] ?? '');
		const we = parseTtmlTimestamp(attrs.match(/\bend="([^"]+)"/)?.[1] ?? '');
		const txt = decodeXmlEntities(sm[2]!.replace(/<[^>]+>/g, '')) + (sm[3] ? ' ' : '');
		if (Number.isFinite(wt) && txt) {
			words.push({ t: wt, e: Number.isFinite(we) ? we : wt, x: txt });
			lastMatchEnd = spanRe.lastIndex;
		}
	}
	if (words.length > 0 && lastMatchEnd < fragment.length) {
		const trailing = decodeXmlEntities(fragment.slice(lastMatchEnd).replace(/<[^>]+>/g, ''));
		if (trailing.trim()) {
			words[words.length - 1]!.x += trailing;
		}
	}
	return words;
}

/**
 * Parses Apple Music / BetterLyrics TTML word-synced & line-synced XML.
 */
export function parseTtml(xml: string): {
	lines: LyricRawLine[];
	voices: Record<string, LyricVoiceMeta>;
	plain: string;
	hasWordSync: boolean;
} {
	if (!xml || !xml.includes('<p')) return { lines: [], voices: {}, plain: '', hasWordSync: false };

	const voices: Record<string, LyricVoiceMeta> = {};
	const agentRe = /<ttm:agent\b([^>]*)\/?>/gi;
	let am: RegExpExecArray | null;
	while ((am = agentRe.exec(xml)) !== null) {
		const attrs = am[1]!;
		const id = attrs.match(/xml:id="([^"]+)"/)?.[1] ?? '';
		const type = attrs.match(/type="([^"]+)"/)?.[1] ?? 'person';
		if (id) voices[id] = { type };
	}

	const lines: LyricRawLine[] = [];
	const plain: string[] = [];
	let hasWordSync = false;

	const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
	let pm: RegExpExecArray | null;
	let groupIdx = 0;
	while ((pm = pRe.exec(xml)) !== null) {
		const pAttrs = pm[1]!;
		const pBody = pm[2]!;
		const beginStr = pAttrs.match(/\bbegin="([^"]+)"/)?.[1] ?? '';
		const endStr = pAttrs.match(/\bend="([^"]+)"/)?.[1] ?? '';
		const voice = pAttrs.match(/ttm:agent="([^"]+)"/)?.[1] ?? '';
		const t = parseTtmlTimestamp(beginStr);
		const e = parseTtmlTimestamp(endStr);
		if (!Number.isFinite(t)) continue;

		groupIdx++;
		const { bodyWithoutBg, bgInners } = extractBgSpans(pBody);
		const bgWords: LyricWord[] = [];
		for (const inner of bgInners) {
			const extracted = extractTimedSpanWords(inner);
			if (extracted.length > 0) {
				bgWords.push(...extracted);
			} else {
				const rawBg = decodeXmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
				if (rawBg) {
					bgWords.push({
						t,
						e: Number.isFinite(e) ? e : t,
						x: rawBg
					});
				}
			}
		}

		const leadWords = extractTimedSpanWords(bodyWithoutBg);

		if (leadWords.length > 0) {
			hasWordSync = true;
			const leadTrimmed = trimWordsEnd(leadWords);
			const leadText = leadTrimmed.text.trim();
			const leadMaxEnd = Math.max(
				Number.isFinite(e) ? e : 0,
				...leadTrimmed.words.map((w) => w.e)
			);
			if (leadText) {
				plain.push(leadText);
				lines.push({
					t,
					e: leadMaxEnd > t ? leadMaxEnd : undefined,
					x: leadTrimmed.text,
					w: leadTrimmed.words,
					voice,
					background: false,
					group: bgWords.length > 0 ? groupIdx : 0
				});
			}
			if (bgWords.length > 0) {
				const bgTrimmed = trimWordsEnd(bgWords);
				const bgText = bgTrimmed.text.trim();
				if (bgText) {
					const bgStart = Math.min(...bgTrimmed.words.map((w) => w.t));
					const bgEnd = Math.max(...bgTrimmed.words.map((w) => w.e));
					lines.push({
						t: bgStart,
						e: bgEnd > bgStart ? bgEnd : undefined,
						x: bgTrimmed.text,
						w: bgTrimmed.words,
						voice,
						background: true,
						group: groupIdx
					});
				}
			}
		} else {
			const cleanText = decodeXmlEntities(bodyWithoutBg.replace(/<[^>]+>/g, ''))
				.replace(/\s+/g, ' ')
				.trim();
			if (cleanText) {
				plain.push(cleanText);
				lines.push({
					t,
					e: Number.isFinite(e) && e > t ? e : undefined,
					x: cleanText,
					voice
				});
			}
		}
	}

	lines.sort((a, b) => a.t - b.t);
	return { lines, voices, plain: plain.join('\n'), hasWordSync };
}

/** Groups simultaneous parts, computes end times & duet alignment. */
export function prepareLyricGroups(
	rawLines: LyricRawLine[],
	voices: Record<string, LyricVoiceMeta> = {},
	trackDuration = 0
): LyricGroup[] {
	const parts = rawLines
		.filter((l) => Number.isFinite(l.t) && l.t >= 0 && typeof l.x === 'string' && l.x.trim() !== '')
		.map((l) => ({
			t: l.t,
			e: l.e && Number.isFinite(l.e) && l.e > l.t ? l.e : 0,
			x: l.x,
			w: Array.isArray(l.w) ? l.w : [],
			voice: l.voice ?? '',
			background: Boolean(l.background),
			group: l.group ?? 0,
			voiceIndex: 0,
			side: 0 as -1 | 0 | 1,
			chorus: false
		}))
		.sort((a, b) => a.t - b.t);

	const singers = [
		...new Set(
			parts
				.filter((p) => p.voice && !p.background && voices[p.voice]?.type !== 'group')
				.map((p) => p.voice)
		)
	];

	const nextStarts = new Map<string, { t: number; next: number }>();
	for (let i = parts.length - 1; i >= 0; i--) {
		const part = parts[i]!;
		const lane = `${part.voice}\0${part.background}`;
		const following = nextStarts.get(lane);
		const next = following?.t === part.t ? following.next : (following?.t ?? Infinity);
		const hasWordEnds = part.w.length > 0 && part.w.some((w) => w.e > w.t);
		const maxWordEnd = hasWordEnds ? Math.max(...part.w.map((w) => w.e)) : 0;

		if (part.e <= part.t) {
			const trackEnd = trackDuration > part.t ? trackDuration : Infinity;
			if (hasWordEnds && maxWordEnd > part.t) {
				part.e = maxWordEnd;
			} else if (next > part.t && Number.isFinite(next)) {
				part.e = Math.min(next, trackEnd);
			} else {
				const estDur = Math.max(3.5, Math.min(10, part.x.length * 0.085 + 1.8));
				part.e = Number.isFinite(trackEnd) ? Math.min(trackEnd, part.t + estDur) : part.t + estDur;
			}
		} else if (hasWordEnds && maxWordEnd > part.e) {
			part.e = maxWordEnd;
		}

		if (next > part.t && Number.isFinite(next)) {
			if (!hasWordEnds || next >= maxWordEnd) {
				part.e = Math.min(part.e, next);
			}
		}
		nextStarts.set(lane, { t: part.t, next });

		const singerIndex = singers.indexOf(part.voice);
		part.voiceIndex = Math.max(0, singerIndex);
		part.chorus = singers.length > 1 && singerIndex < 0 && voices[part.voice]?.type === 'group';
		part.side = singers.length > 1 && singerIndex >= 0 ? (singerIndex % 2 === 0 ? -1 : 1) : 0;
	}

	const groupMap = new Map<string, LyricGroup>();
	for (const part of parts) {
		const key = part.group ? `group:${part.group}` : `time:${part.t.toFixed(3)}`;
		let grp = groupMap.get(key);
		if (!grp) {
			grp = { t: part.t, e: part.e, parts: [], x: '' };
			groupMap.set(key, grp);
		}
		grp.t = Math.min(grp.t, part.t);
		grp.e = Math.max(grp.e, part.e);
		grp.parts.push({
			t: part.t,
			e: part.e,
			x: part.x,
			w: part.w,
			voice: part.voice,
			voiceIndex: part.voiceIndex,
			side: part.side,
			chorus: part.chorus,
			background: part.background
		});
	}

	const groups = [...groupMap.values()].sort((a, b) => a.t - b.t);
	for (const grp of groups) {
		grp.parts.sort((a, b) => Number(a.background) - Number(b.background) || a.t - b.t);
		grp.x = grp.parts.map((p) => p.x).join('\n');
	}
	return groups;
}

/** Inserts animated instrumental break indicators for gaps > `breakGapSec` (default 4.5s). */
export function buildLyricsItems(
	groups: LyricGroup[],
	plainLines: string[],
	breakGapSec = 4.5
): LyricDisplayItem[] {
	if (groups.length === 0) {
		return plainLines.map((text, idx) => ({ kind: 'plain', lineIndex: idx, text }));
	}
	const items: LyricDisplayItem[] = [];
	let prevEnd = 0;
	for (let i = 0; i < groups.length; i++) {
		const g = groups[i]!;
		if (g.t - prevEnd > breakGapSec) {
			items.push({ kind: 'break', lineIndex: i, t: prevEnd, e: g.t });
		}
		items.push({ kind: 'line', lineIndex: i, t: g.t, e: g.e, group: g });
		if (Number.isFinite(g.e)) {
			prevEnd = Math.max(prevEnd, g.e);
		}
	}
	return items;
}

/** Binary search for the active lyric group index at `timeSec`. */
export function findActiveGroupIndex(groups: LyricGroup[], timeSec: number): number {
	let lo = 0;
	let hi = groups.length - 1;
	let found = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (groups[mid]!.t <= timeSec) {
			found = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return found;
}

/** Finds the active display item index (including instrumental breaks) at `timeSec`. */
export function findCentreItemIndex(items: LyricDisplayItem[], timeSec: number): number {
	if (items.length === 0) return -1;
	let centre = 0;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		if (item.kind === 'plain') return -1;
		if (item.t <= timeSec + 0.18) {
			centre = i;
		} else {
			break;
		}
	}
	return centre;
}

/**
 * Computes smooth character-weighted karaoke sweep progress `[0..1]` for a `LyricPart` at `timeSec`.
 */
export function computePartFillRatio(part: LyricPart, timeSec: number): number {
	if (timeSec < part.t) return 0;
	if (part.w.length === 0) {
		if (!Number.isFinite(part.e) || part.e <= part.t) return 1;
		return Math.max(0, Math.min(1, (timeSec - part.t) / Math.max(0.25, part.e - part.t)));
	}

	const totalChars = Math.max(
		1,
		part.w.reduce((sum, w) => sum + w.x.length, 0)
	);
	let offset = 0;
	let filledChars = 0;
	let lastWordEnd = part.t;
	for (let i = 0; i < part.w.length; i++) {
		const w = part.w[i]!;
		const nextT = part.w[i + 1]?.t;
		const rawEnd =
			w.e > w.t
				? w.e
				: nextT !== undefined
					? nextT
					: Number.isFinite(part.e) && part.e > w.t
						? part.e
						: w.t + 0.45;
		const endT = nextT !== undefined ? Math.min(rawEnd, Math.max(w.t + 0.04, nextT)) : rawEnd;
		if (endT > lastWordEnd) lastWordEnd = endT;

		const len = w.x.length;
		if (timeSec >= endT) {
			filledChars = offset + len;
		} else if (timeSec >= w.t) {
			const span = Math.max(0.06, endT - w.t);
			const frac = Math.max(0, Math.min(1, (timeSec - w.t) / span));
			filledChars = Math.max(filledChars, offset + len * frac);
		}
		offset += len;
	}
	if (timeSec >= lastWordEnd) return 1;
	return Math.max(0, Math.min(1, filledChars / totalChars));
}

/** Escapes plain text safely for Pango XML markup (`<label use-markup={true}>`). */
export function escapePangoMarkup(text: string): string {
	return String(text ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;');
}

/**
 * Builds surrogate-safe Pango markup for a word-synced `LyricPart` at `timeSec`.
 * Guarantees 100% highlight completion once `computePartFillRatio(part, timeSec) >= 0.999`.
 */
export function buildWordSyncMarkup(
	part: LyricPart,
	timeSec: number,
	activeHex: string,
	dimAlpha = '52%'
): string {
	const raw = String(part.x ?? '');
	if (!raw) return '';
	if (!part.w || part.w.length === 0) {
		return `<span foreground="${activeHex}">${escapePangoMarkup(raw)}</span>`;
	}
	const ratio = computePartFillRatio(part, timeSec);
	if (ratio >= 0.999) {
		return `<span foreground="${activeHex}">${escapePangoMarkup(raw)}</span>`;
	}
	if (ratio <= 0.001) {
		return `<span alpha="${dimAlpha}">${escapePangoMarkup(raw)}</span>`;
	}
	const codePoints = Array.from(raw);
	const splitChars = Math.max(0, Math.min(codePoints.length, Math.round(ratio * codePoints.length)));
	if (splitChars >= codePoints.length) {
		return `<span foreground="${activeHex}">${escapePangoMarkup(raw)}</span>`;
	}
	if (splitChars <= 0) {
		return `<span alpha="${dimAlpha}">${escapePangoMarkup(raw)}</span>`;
	}
	const sung = codePoints.slice(0, splitChars).join('');
	const unsung = codePoints.slice(splitChars).join('');
	return `<span foreground="${activeHex}">${escapePangoMarkup(sung)}</span><span alpha="${dimAlpha}">${escapePangoMarkup(unsung)}</span>`;
}

export function isRtlText(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		if ((c >= 0x0590 && c <= 0x08ff) || (c >= 0xfb1d && c <= 0xfdff) || (c >= 0xfe70 && c <= 0xfeff)) {
			return true;
		}
		if (
			(c >= 0x41 && c <= 0x5a) ||
			(c >= 0x61 && c <= 0x7a) ||
			(c >= 0xc0 && c <= 0x58f) ||
			(c >= 0x2e80 && c <= 0xa4cf)
		) {
			return false;
		}
	}
	return false;
}

function cleanCacheSegment(s: string): string {
	return s
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '_')
		.replace(/^_|_$/g, '')
		.slice(0, 40);
}

/** Cache key with 5s duration bucketing so minor MSE/metadata duration jitter hits the same entry. */
export function cacheKeyFor(q: LyricsQuery, provider: LyricsProviderId): string {
	const dur =
		q.durationSec && Number.isFinite(q.durationSec) && q.durationSec > 0
			? Math.round(q.durationSec / 5) * 5
			: 0;
	return `${provider}__${cleanCacheSegment(q.artist)}__${cleanCacheSegment(q.title)}__${dur}.json`;
}

/** Legacy 1s-rounded cache key retained for read fallback only. */
export function legacyCacheKeyFor(q: LyricsQuery, provider: LyricsProviderId): string {
	const dur =
		q.durationSec && Number.isFinite(q.durationSec) && q.durationSec > 0
			? Math.round(q.durationSec)
			: 0;
	return `${provider}__${cleanCacheSegment(q.artist)}__${cleanCacheSegment(q.title)}__${dur}.json`;
}
