/**
 * Media Lyrics Supervised Worker (`src/modules/media/worker.ts`).
 *
 * Runs inside the `sauce-core` worker daemon (`platform: 'node'`) with ZERO GTK/GJS deps:
 * - Local `.lrc` sidecar files next to `file://` audio tracks
 * - Persistent XDG disk cache (`~/.cache/shell/lyrics/`, `~/.local/state/shell/lyrics_cache/`)
 * - BetterLyrics TTML, LyricsPlus v2, and LRCLIB parallel fetch with `AbortController` + 2 MiB cap
 * - Embedded MPRIS `xesam:asText` fallback
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
	LyricGroup,
	LyricPart,
	LyricRawLine,
	LyricsProviderId,
	LyricsQuery,
	LyricsResult,
	LyricVoiceMeta,
	LyricWord
} from './lyrics.ts';

export interface MediaLyricsWorkerQuery extends LyricsQuery {
	readonly preferred?: LyricsProviderId;
	readonly cacheDir?: string;
	readonly stateDir?: string;
	readonly endpoints?: {
		readonly betterlyrics?: string;
		readonly lyricsplus?: string;
		readonly lrclib?: string;
	};
}

interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
}

const LYRICS_USER_AGENT = 'WaylandShell/1.0';
const MAX_LYRICS_BYTES = 2 * 1024 * 1024;
const TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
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

		const times: number[] = [];
		let lastEnd = 0;
		TIMESTAMP_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = TIMESTAMP_RE.exec(trimmed)) !== null) {
			times.push(Math.max(0, parseTimeTag(m[1]!, m[2]!, m[3]) - offsetSec));
			lastEnd = m.index + m[0].length;
		}
		if (times.length === 0) continue;

		const body = trimmed.slice(lastEnd).trim();
		if (!body) continue;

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
			const words: LyricWord[] = [];
			let fullText = '';
			const prefix = body.slice(0, wordMatches[0]!.index);
			if (prefix) {
				words.push({ t: times[0]!, e: wordMatches[0]!.t, x: prefix });
				fullText += prefix;
			}
			for (let i = 0; i < wordMatches.length; i++) {
				const cur = wordMatches[i]!;
				const next = wordMatches[i + 1];
				const segText = body.slice(cur.end, next ? next.index : body.length);
				if (!segText) continue;
				const endT = next ? next.t : cur.t + 0.45;
				words.push({ t: cur.t, e: Math.max(cur.t, endT), x: segText });
				fullText += segText;
			}
			const cleanText = fullText.trim();
			if (cleanText) {
				plainParts.push(cleanText);
				for (const t of times) {
					const shift = t - times[0]!;
					rawLines.push({
						t,
						x: fullText,
						w: words.map((w) => ({ t: w.t + shift, e: w.e + shift, x: w.x }))
					});
				}
			}
		} else {
			plainParts.push(body);
			for (const t of times) {
				rawLines.push({ t, x: body });
			}
		}
	}

	rawLines.sort((a, b) => a.t - b.t);
	return { lines: rawLines, plain: plainParts.join('\n'), hasWordSync };
}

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
		if (!timed || typeof src?.time !== 'number' || src.time < 0) continue;

		const startSec = src.time / 1000;
		const endSec = src.duration > 0 ? (src.time + src.duration) / 1000 : 0;
		const voice = typeof src?.element?.singer === 'string' ? src.element.singer : '';

		const rawWords: Array<{ t: number; e: number; x: string; bg: boolean }> = [];
		if (payload.type === 'Word' && Array.isArray(src.syllabus) && src.syllabus.length > 0) {
			let valid = true;
			let joined = '';
			for (const s of src.syllabus) {
				if (typeof s?.time !== 'number' || s.time < src.time || typeof s?.text !== 'string') {
					valid = false;
					break;
				}
				const wt = s.time / 1000;
				const we = s.duration > 0 ? (s.time + s.duration) / 1000 : wt;
				rawWords.push({ t: wt, e: we, x: s.text, bg: Boolean(s.isBackground) });
				joined += s.text;
			}
			if (!valid || joined !== text) rawWords.length = 0;
		}

		if (rawWords.length === 0) {
			lines.push({ t: startSec, e: endSec, x: text, voice });
			continue;
		}

		hasWordSync = true;
		const hasBg = rawWords.some((w) => w.bg);
		if (!hasBg) {
			lines.push({
				t: startSec,
				e: endSec,
				x: text,
				voice,
				w: rawWords.map(({ t, e, x }) => ({ t, e, x }))
			});
			continue;
		}

		for (const isBg of [false, true]) {
			const subset = rawWords.filter((w) => w.bg === isBg);
			if (subset.length === 0) continue;
			const partText = subset.map((w) => w.x).join('').trim();
			if (!partText) continue;
			const pStart = Math.min(...subset.map((w) => w.t));
			const pEnd = Math.max(...subset.map((w) => w.e));
			lines.push({
				t: pStart,
				e: pEnd,
				x: subset.map((w) => w.x).join(''),
				w: subset.map(({ t, e, x }) => ({ t, e, x })),
				voice,
				background: isBg,
				group: idx + 1
			});
		}
	}

	lines.sort((a, b) => a.t - b.t);
	return { lines, voices, plain: plain.join('\n'), hasWordSync };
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
		const leadWords: LyricWord[] = [];
		const bgWords: LyricWord[] = [];
		const bgRe = /<span\b[^>]*ttm:role="x-bg"[^>]*>([\s\S]*?)<\/span>/gi;
		const bodyWithoutBg = pBody.replace(bgRe, (_full, inner: string) => {
			const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>(\s*)/gi;
			let sm: RegExpExecArray | null;
			while ((sm = spanRe.exec(inner)) !== null) {
				const wt = parseTtmlTimestamp(sm[1]!.match(/\bbegin="([^"]+)"/)?.[1] ?? '');
				const we = parseTtmlTimestamp(sm[1]!.match(/\bend="([^"]+)"/)?.[1] ?? '');
				const txt = decodeXmlEntities(sm[2]!.replace(/<[^>]+>/g, '')) + (sm[3] ? ' ' : '');
				if (Number.isFinite(wt) && txt) {
					bgWords.push({ t: wt, e: Number.isFinite(we) ? we : wt, x: txt });
				}
			}
			return '';
		});

		const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>(\s*)/gi;
		let sm: RegExpExecArray | null;
		while ((sm = spanRe.exec(bodyWithoutBg)) !== null) {
			const wt = parseTtmlTimestamp(sm[1]!.match(/\bbegin="([^"]+)"/)?.[1] ?? '');
			const we = parseTtmlTimestamp(sm[1]!.match(/\bend="([^"]+)"/)?.[1] ?? '');
			const txt = decodeXmlEntities(sm[2]!.replace(/<[^>]+>/g, '')) + (sm[3] ? ' ' : '');
			if (Number.isFinite(wt) && txt) {
				leadWords.push({ t: wt, e: Number.isFinite(we) ? we : wt, x: txt });
			}
		}

		if (leadWords.length > 0) {
			hasWordSync = true;
			const leadText = leadWords.map((w) => w.x).join('').trim();
			if (leadText) {
				plain.push(leadText);
				lines.push({
					t,
					e: Number.isFinite(e) ? e : undefined,
					x: leadWords.map((w) => w.x).join('').trimEnd(),
					w: leadWords,
					voice,
					background: false,
					group: bgWords.length > 0 ? groupIdx : 0
				});
			}
			if (bgWords.length > 0) {
				const bgText = bgWords.map((w) => w.x).join('').trim();
				if (bgText) {
					lines.push({
						t: Math.min(...bgWords.map((w) => w.t)),
						e: Math.max(...bgWords.map((w) => w.e)),
						x: bgWords.map((w) => w.x).join('').trimEnd(),
						w: bgWords,
						voice,
						background: true,
						group: groupIdx
					});
				}
			}
		} else {
			const cleanText = decodeXmlEntities(bodyWithoutBg.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
			if (cleanText) {
				plain.push(cleanText);
				lines.push({
					t,
					e: Number.isFinite(e) ? e : undefined,
					x: cleanText,
					voice
				});
			}
		}
	}

	lines.sort((a, b) => a.t - b.t);
	return { lines, voices, plain: plain.join('\n'), hasWordSync };
}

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
		const lastWord = part.w[part.w.length - 1];

		if (part.e <= part.t) {
			const trackEnd = trackDuration > part.t ? trackDuration : Infinity;
			part.e =
				lastWord && lastWord.e > lastWord.t
					? Math.max(...part.w.map((w) => w.e))
					: next > part.t
						? Math.min(next, trackEnd)
						: trackEnd;
		}
		if (next > part.t) {
			part.e = Math.min(part.e, next);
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
		const pOut: LyricPart = {
			t: part.t,
			e: part.e,
			x: part.x,
			w: part.w,
			voice: part.voice,
			voiceIndex: part.voiceIndex,
			side: part.side,
			chorus: part.chorus,
			background: part.background
		};
		grp.parts.push(pOut);
	}

	const groups = [...groupMap.values()].sort((a, b) => a.t - b.t);
	for (const grp of groups) {
		grp.parts.sort((a, b) => Number(a.background) - Number(b.background) || a.t - b.t);
		grp.x = grp.parts.map((p) => p.x).join('\n');
	}
	return groups;
}

function defaultCacheDir(): string {
	const base = (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')).replace(/\/+$/, '');
	return path.join(base, 'shell', 'lyrics');
}

function defaultStateCacheDir(): string {
	const base = (process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')).replace(/\/+$/, '');
	return path.join(base, 'shell', 'lyrics_cache');
}

function cacheKeyFor(q: LyricsQuery, provider: LyricsProviderId): string {
	const clean = (s: string) =>
		s
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '_')
			.replace(/^_|_$/g, '')
			.slice(0, 40);
	const dur = q.durationSec ? Math.round(q.durationSec) : 0;
	return `${provider}__${clean(q.artist)}__${clean(q.title)}__${dur}.json`;
}

function encodeParams(params: Record<string, string | number | undefined>): string {
	const parts: string[] = [];
	for (const [k, v] of Object.entries(params)) {
		if (v === undefined || v === '' || v === 0) continue;
		parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
	}
	return parts.join('&');
}

async function safeReadTextAsync(filePath: string): Promise<string | null> {
	try {
		return await fsp.readFile(filePath, 'utf8');
	} catch {
		return null;
	}
}

function decodeLrclibRecord(rec: any, durationSec: number): LyricsResult | null {
	if (!rec) return null;
	if (rec.instrumental) {
		return {
			found: true,
			instrumental: true,
			source: 'lrclib',
			syncKind: 'instrumental',
			attributionName: 'LRCLIB',
			groups: [],
			plainLines: [],
			durationSec: Number(rec.duration) || durationSec
		};
	}
	const parsed = parseLrc(String(rec.syncedLyrics ?? ''));
	const groups = prepareLyricGroups(parsed.lines, {}, Number(rec.duration) || durationSec);
	const plainRaw = String(rec.plainLyrics ?? parsed.plain ?? '').trim();
	const plainLines = plainRaw ? plainRaw.split('\n') : [];
	if (groups.length === 0 && plainLines.length === 0) return null;
	return {
		found: true,
		instrumental: false,
		source: 'lrclib',
		syncKind: groups.length > 0 ? (parsed.hasWordSync ? 'word' : 'line') : 'plain',
		attributionName: 'LRCLIB',
		groups,
		plainLines,
		durationSec: Number(rec.duration) || durationSec
	};
}

export function createWorkerService(_ctx?: WorkerServiceContext) {
	const activeControllers = new Set<AbortController>();
	let disposed = false;

	async function fetchJson(url: string, timeoutSec = 5): Promise<any | null> {
		if (disposed) return null;
		const trimmed = String(url ?? '').trim();
		if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
			return null;
		}
		const ac = new AbortController();
		activeControllers.add(ac);
		const tid = setTimeout(() => ac.abort(), Math.max(1000, timeoutSec * 1000));
		try {
			const resp = await fetch(trimmed, {
				headers: {
					'User-Agent': LYRICS_USER_AGENT,
					Accept: 'application/json'
				},
				signal: ac.signal
			});
			if (!resp.ok || ac.signal.aborted || disposed) {
				return null;
			}
			const cl = Number(resp.headers.get('content-length') ?? 0);
			if (Number.isFinite(cl) && cl > MAX_LYRICS_BYTES) {
				ac.abort();
				return null;
			}
			const buf = await resp.arrayBuffer();
			if (buf.byteLength === 0 || buf.byteLength > MAX_LYRICS_BYTES || ac.signal.aborted || disposed) {
				return null;
			}
			return JSON.parse(new TextDecoder('utf-8').decode(buf));
		} catch {
			return null;
		} finally {
			clearTimeout(tid);
			activeControllers.delete(ac);
		}
	}

	async function trySidecar(q: LyricsQuery): Promise<LyricsResult | null> {
		if (!q.fileUrl?.startsWith('file://')) return null;
		let localPath = q.fileUrl.slice(7);
		try {
			localPath = decodeURIComponent(localPath);
		} catch {
			return null;
		}
		const lrcPath = localPath.replace(/\.[^/.]+$/, '.lrc');
		const raw = await safeReadTextAsync(lrcPath);
		if (!raw) return null;
		const parsed = parseLrc(raw);
		const groups = prepareLyricGroups(parsed.lines, {}, q.durationSec ?? 0);
		const plainLines = parsed.plain ? parsed.plain.split('\n') : raw.trim().split('\n');
		if (groups.length === 0 && plainLines.length === 0) return null;
		return {
			found: true,
			instrumental: false,
			source: 'sidecar',
			syncKind: groups.length > 0 ? (parsed.hasWordSync ? 'word' : 'line') : 'plain',
			attributionName: 'Local .lrc',
			groups,
			plainLines,
			durationSec: q.durationSec ?? 0
		};
	}

	async function readCachedLyrics(
		key: string,
		cacheDir: string,
		stateDir: string
	): Promise<LyricsResult | null> {
		const raw =
			(await safeReadTextAsync(path.join(cacheDir, key))) ??
			(await safeReadTextAsync(path.join(stateDir, key)));
		if (!raw) return null;
		try {
			const parsed = JSON.parse(raw) as LyricsResult;
			if (
				!parsed ||
				typeof parsed !== 'object' ||
				(!Array.isArray(parsed.groups) && !Array.isArray(parsed.plainLines))
			) {
				return null;
			}
			return parsed;
		} catch {
			return null;
		}
	}

	async function writeCachedLyrics(key: string, result: LyricsResult, cacheDir: string): Promise<void> {
		try {
			await fsp.mkdir(cacheDir, { recursive: true });
			const outPath = path.join(cacheDir, key);
			const tmpPath = path.join(cacheDir, `.${key}.tmp-${process.pid}-${Date.now()}`);
			await fsp.writeFile(tmpPath, JSON.stringify(result), 'utf8');
			await fsp.rename(tmpPath, outPath);
		} catch {
			// ignore cache write errors
		}
	}

	async function fetchFromBetterLyrics(
		q: MediaLyricsWorkerQuery
	): Promise<LyricsResult | null> {
		const baseUrl = q.endpoints?.betterlyrics ?? 'https://lyrics-api.boidu.dev/getLyrics';
		const norm = normalizeTrackQuery(q);
		const qs = encodeParams({
			s: norm.title,
			a: norm.artist,
			al: norm.album || undefined,
			d: q.durationSec ? Math.round(q.durationSec) : undefined
		});
		const json = await fetchJson(`${baseUrl}?${qs}`, 5);
		if (!json || typeof json.ttml !== 'string' || !json.ttml.trim()) return null;
		const parsed = parseTtml(json.ttml);
		const groups = prepareLyricGroups(parsed.lines, parsed.voices, q.durationSec ?? 0);
		const plainLines = parsed.plain ? parsed.plain.split('\n') : [];
		if (groups.length === 0 && plainLines.length === 0) return null;
		return {
			found: true,
			instrumental: false,
			source: 'betterlyrics',
			syncKind: groups.length > 0 ? (parsed.hasWordSync ? 'word' : 'line') : 'plain',
			attributionName: 'BetterLyrics',
			groups,
			plainLines,
			durationSec: q.durationSec ?? 0
		};
	}

	async function fetchFromLyricsPlus(
		q: MediaLyricsWorkerQuery
	): Promise<LyricsResult | null> {
		const baseUrl = q.endpoints?.lyricsplus ?? 'https://lyricsplus.binimum.org/v2/lyrics/get';
		const norm = normalizeTrackQuery(q);
		const qs = encodeParams({
			title: norm.title,
			artist: norm.artist,
			album: norm.album || undefined,
			duration: q.durationSec ? Math.round(q.durationSec) : undefined
		});
		const json = await fetchJson(`${baseUrl}?${qs}`, 5);
		if (!json) return null;
		const parsed = parseLyricsPlus(json);
		const groups = prepareLyricGroups(parsed.lines, parsed.voices, q.durationSec ?? 0);
		const plainLines = parsed.plain ? parsed.plain.split('\n') : [];
		if (groups.length === 0 && plainLines.length === 0) return null;
		return {
			found: true,
			instrumental: false,
			source: 'lyricsplus',
			syncKind: groups.length > 0 ? (parsed.hasWordSync ? 'word' : 'line') : 'plain',
			attributionName: 'LyricsPlus',
			groups,
			plainLines,
			durationSec: q.durationSec ?? 0
		};
	}

	async function fetchFromLrclib(q: MediaLyricsWorkerQuery): Promise<LyricsResult | null> {
		const base = (q.endpoints?.lrclib ?? 'https://lrclib.net/api').replace(/\/+$/, '');
		const norm = normalizeTrackQuery(q);
		const dur = q.durationSec ? Math.round(q.durationSec) : 0;
		const exactQs = encodeParams({
			track_name: norm.title,
			artist_name: norm.artist,
			album_name: norm.album || undefined,
			duration: dur || undefined
		});
		const exact = await fetchJson(`${base}/get?${exactQs}`, 6);
		if (exact && (exact.instrumental || exact.syncedLyrics)) {
			const res = decodeLrclibRecord(exact, dur);
			if (res) return res;
		}
		if (disposed) return null;

		const searchQs = encodeParams({ track_name: norm.title, artist_name: norm.artist });
		let records = await fetchJson(`${base}/search?${searchQs}`, 6);
		if ((!Array.isArray(records) || records.length === 0) && !disposed) {
			const broadQ = encodeParams({ q: `${norm.artist} ${norm.title}`.trim() || q.title });
			records = await fetchJson(`${base}/search?${broadQ}`, 6);
		}
		if (Array.isArray(records) && records.length > 0) {
			const artistLow = norm.artist.toLowerCase().replace(/\s*-\s*topic$/, '').trim();
			const sorted = records
				.filter((r: any) => r && (r.syncedLyrics || r.plainLyrics || r.instrumental))
				.sort((a: any, b: any) => {
					const aSync = a.syncedLyrics ? 1 : 0;
					const bSync = b.syncedLyrics ? 1 : 0;
					if (aSync !== bSync) return bSync - aSync;
					const aArt = artistLow && String(a.artistName ?? '').toLowerCase().includes(artistLow) ? 1 : 0;
					const bArt = artistLow && String(b.artistName ?? '').toLowerCase().includes(artistLow) ? 1 : 0;
					if (aArt !== bArt) return bArt - aArt;
					if (dur > 0) {
						return Math.abs((a.duration || 0) - dur) - Math.abs((b.duration || 0) - dur);
					}
					return 0;
				});
			if (sorted[0]) {
				const res = decodeLrclibRecord(sorted[0], dur);
				if (res) return res;
			}
		}

		return exact ? decodeLrclibRecord(exact, dur) : null;
	}

	async function fetchLyrics(
		query: MediaLyricsWorkerQuery,
		preferredArg?: LyricsProviderId
	): Promise<LyricsResult> {
		const preferred: LyricsProviderId = preferredArg ?? query?.preferred ?? 'auto';
		const durationSec = query?.durationSec ?? 0;
		const empty: LyricsResult = {
			found: false,
			instrumental: false,
			source: 'lrclib',
			syncKind: 'plain',
			attributionName: '',
			groups: [],
			plainLines: [],
			durationSec
		};

		if (disposed || !query || (!String(query.title ?? '').trim() && !query.fileUrl)) {
			return empty;
		}

		if (preferred === 'auto' || preferred === 'sidecar') {
			const local = await trySidecar(query);
			if (local) return local;
			if (preferred === 'sidecar') return empty;
		}

		const cacheDir = query.cacheDir?.trim() ? query.cacheDir.trim() : defaultCacheDir();
		const stateDir = query.stateDir?.trim() ? query.stateDir.trim() : defaultStateCacheDir();
		const cKey = cacheKeyFor(query, preferred);
		const cached = await readCachedLyrics(cKey, cacheDir, stateDir);
		if (cached) return cached;

		let result: LyricsResult | null = null;
		if (preferred === 'betterlyrics') {
			result = await fetchFromBetterLyrics(query);
		} else if (preferred === 'lyricsplus') {
			result = await fetchFromLyricsPlus(query);
		} else if (preferred === 'lrclib') {
			result = await fetchFromLrclib(query);
		} else if (preferred === 'auto') {
			const [bl, lp, lrc] = await Promise.all([
				fetchFromBetterLyrics(query),
				fetchFromLyricsPlus(query),
				fetchFromLrclib(query)
			]);
			const rank = (r: LyricsResult | null) =>
				!r ? -1 : r.syncKind === 'word' ? 4 : r.syncKind === 'line' ? 3 : r.syncKind === 'instrumental' ? 2 : 1;
			const candidates = [bl, lp, lrc].filter((x): x is LyricsResult => x !== null);
			candidates.sort((a, b) => rank(b) - rank(a));
			result = candidates[0] ?? null;
		}

		if (disposed) return empty;

		if (!result && query.embeddedText?.trim()) {
			result = {
				found: true,
				instrumental: false,
				source: 'embedded',
				syncKind: 'plain',
				attributionName: 'Embedded tags',
				groups: [],
				plainLines: query.embeddedText.trim().split('\n'),
				durationSec
			};
		}

		if (result) {
			await writeCachedLyrics(cKey, result, cacheDir);
			return result;
		}
		return empty;
	}

	function dispose(): void {
		disposed = true;
		for (const ac of [...activeControllers]) {
			try {
				ac.abort();
			} catch {
				// ignore
			}
		}
		activeControllers.clear();
	}

	return {
		methods: {
			fetchLyrics,
			normalizeTrackQuery
		},
		dispose
	};
}
