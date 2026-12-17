/**
 * Multi-provider Synchronized Karaoke Lyrics Engine (ported from upstream Dux Shell `dux-go/lyrics`
 * + `LyricsModel.js` + `LyricsController.qml`) for the DMS Shell Shared Library.
 *
 * Supports:
 * - Local `.lrc` sidecar files next to `file://` audio tracks
 * - LyricsPlus v2 (`https://lyricsplus.binimum.org/v2/lyrics/get`) with word/syllable karaoke timing,
 *   duet singer alignment, and background vocals
 * - LRCLIB (`https://lrclib.net/api/get` + `/api/search` duration-matched fallback) for synced LRC,
 *   plain lyrics, and instrumental detection
 * - Enhanced LRC (`<mm:ss.xx>`) word-level karaoke parsing + `[offset:ms]` support
 * - Embedded MPRIS `xesam:asText` fallback
 * - Persistent on-disk cache (`~/.local/state/shell/lyrics_cache/`)
 */

import { readText, writeText } from '#sys/fs';
import { getCacheDir, getStateDir } from '#sys/storage';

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

const TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const WORD_TAG_RE = /<(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?>/g;
const OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;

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

		// Collect all leading/inline `[mm:ss.xx]` timestamps on this line
		const times: number[] = [];
		let lastEnd = 0;
		TIMESTAMP_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = TIMESTAMP_RE.exec(trimmed)) !== null) {
			times.push(Math.max(0, parseTimeTag(m[1], m[2], m[3]) - offsetSec));
			lastEnd = m.index + m[0].length;
		}
		if (times.length === 0) continue;

		const body = trimmed.slice(lastEnd).trim();
		if (!body) continue;

		// Check for enhanced LRC word tags: `<00:12.34>Word <00:12.70>next`
		WORD_TAG_RE.lastIndex = 0;
		const wordMatches: Array<{ index: number; end: number; t: number }> = [];
		let wm: RegExpExecArray | null;
		while ((wm = WORD_TAG_RE.exec(body)) !== null) {
			wordMatches.push({
				index: wm.index,
				end: wm.index + wm[0].length,
				t: Math.max(0, parseTimeTag(wm[1], wm[2], wm[3]) - offsetSec)
			});
		}

		if (wordMatches.length > 0) {
			hasWordSync = true;
			const words: LyricWord[] = [];
			let fullText = '';
			const prefix = body.slice(0, wordMatches[0].index);
			if (prefix) {
				words.push({ t: times[0], e: wordMatches[0].t, x: prefix });
				fullText += prefix;
			}
			for (let i = 0; i < wordMatches.length; i++) {
				const cur = wordMatches[i];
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
					const shift = t - times[0];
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

/** Decodes a LyricsPlus v2 JSON payload (matching `dux-go/lyrics/lyricsplus.go`). */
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

		// Split lead & background parts into one synchronized group (matches splitBackground in lyricsplus.go)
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

/** Groups simultaneous parts, computes end times & duet alignment (ported from `LyricsController.prepareLines`). */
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
		const part = parts[i];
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
		const g = groups[i];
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
		if (groups[mid].t <= timeSec) {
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
		const item = items[i];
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
 * - For word-timed lyrics (`part.w.length > 0`), glides continuously through each word's exact `(t..e)` span.
 * - For line-timed lyrics, smoothly sweeps or fills cleanly.
 */
export function computePartFillRatio(part: LyricPart, timeSec: number): number {
	if (timeSec < part.t) return 0;
	if (part.w.length === 0) {
		if (!Number.isFinite(part.e) || part.e <= part.t) return 1;
		return Math.max(0, Math.min(1, (timeSec - part.t) / Math.max(0.25, part.e - part.t)));
	}

	const totalChars = Math.max(1, part.x.length);
	let offset = 0;
	let filledChars = 0;
	for (let i = 0; i < part.w.length; i++) {
		const w = part.w[i];
		const nextT = part.w[i + 1]?.t ?? part.e;
		const endT = Math.min(part.e, nextT, w.e > w.t ? w.e : nextT);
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
	return Math.max(0, Math.min(1, filledChars / totalChars));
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

// ==================== Disk Cache & Network Providers ====================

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

function getCachePath(key: string): string {
	return `${getCacheDir('shell')}/lyrics/${key}`;
}

async function safeReadTextAsync(path: string): Promise<string | null> {
	try {
		return await readText(path);
	} catch {
		return null;
	}
}

async function readCachedLyrics(key: string): Promise<LyricsResult | null> {
	const raw =
		(await safeReadTextAsync(getCachePath(key))) ??
		(await safeReadTextAsync(`${getStateDir('shell')}/lyrics_cache/${key}`));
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

async function writeCachedLyrics(key: string, result: LyricsResult): Promise<void> {
	try {
		await writeText(getCachePath(key), JSON.stringify(result), { mkdir: true });
	} catch {
		// ignore cache write errors
	}
}

const LYRICS_USER_AGENT = 'WaylandShell/1.0';
const MAX_LYRICS_BYTES = 2 * 1024 * 1024;

export function disposeLyricsHttpSession(): void {
	// Web fetch() manages HTTP connections automatically; retained for lifecycle symmetry.
}

function isAborted(signalOrCancellable?: any): boolean {
	return Boolean(signalOrCancellable?.aborted || signalOrCancellable?.is_cancelled?.());
}

async function fetchJson(url: string, timeoutSec = 5, signalOrCancellable?: any): Promise<any | null> {
	if (isAborted(signalOrCancellable)) return null;

	const timeoutSig = AbortSignal.timeout(Math.max(1000, timeoutSec * 1000));
	const extSig =
		signalOrCancellable && typeof signalOrCancellable.addEventListener === 'function'
			? (signalOrCancellable as AbortSignal)
			: null;
	const signal = extSig ? AbortSignal.any([extSig, timeoutSig]) : timeoutSig;

	try {
		const resp = await fetch(url, {
			headers: {
				'User-Agent': LYRICS_USER_AGENT,
				Accept: 'application/json'
			},
			signal
		});
		if (!resp.ok || isAborted(signalOrCancellable)) {
			return null;
		}
		const bytes = await resp.bytes();
		if (bytes.byteLength === 0 || bytes.byteLength > MAX_LYRICS_BYTES) {
			return null;
		}
		const text = new TextDecoder('utf-8').decode(bytes);
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function encodeParams(params: Record<string, string | number | undefined>): string {
	const parts: string[] = [];
	for (const [k, v] of Object.entries(params)) {
		if (v === undefined || v === '' || v === 0) continue;
		parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
	}
	return parts.join('&');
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

const NOISE_PARENS_RE =
	/\s*[([（【](?:official\s*(?:music\s*)?(?:video|audio|lyric(?:s)?|visualizer|mv)|lyric(?:s)?\s*(?:video)?|audio|hd|4k|hq|explicit|clean|remastered(?:\s*\d{4})?|full\s*song|mv)[^)\]）】]*[)\]）】]/gi;
const CHANNEL_NOISE_RE = /\s*(?:-\s*topic|vevo|official|music|records|tv)$/i;

/**
 * Cleans browser / YouTube / VEVO MPRIS metadata into clean `{ title, artist }` pairs
 * (e.g. `title="J. Cole - Wet Dreamz (Official Video)", artist="JColeVEVO"` -> `artist="J. Cole", title="Wet Dreamz"`).
 */
export function normalizeTrackQuery(q: LyricsQuery): { title: string; artist: string; album: string } {
	let title = (q.title || '').trim();
	let artist = (q.artist || '').trim();
	const album = (q.album || '').trim();

	// Strip YouTube/MV noise in brackets/parens
	title = title.replace(NOISE_PARENS_RE, '').replace(/\s{2,}/g, ' ').trim();

	// Split "Artist - Title" (very common on YouTube / Chromium / Firefox / SoundCloud)
	const sepMatch = title.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
	if (sepMatch) {
		const left = sepMatch[1].trim();
		const right = sepMatch[2].trim();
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

	// Clean "Artist - Topic" or trailing "VEVO"
	artist = artist.replace(/\s*-\s*Topic$/i, '').trim();
	if (/vevo$/i.test(artist) && !artist.includes(' ')) {
		artist = artist.replace(/vevo$/i, '').trim();
	}

	// Strip trailing "ft. ..." / "feat. ..." from title for cleaner exact lookup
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
	if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
	if (parts.length === 2) return parts[0] * 60 + parts[1];
	return parts[0];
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
 * Parses Apple Music / BetterLyrics TTML word-synced & line-synced XML
 * (matching `dux-go/lyrics/ttml.go` + `betterlyrics.go`).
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
		const attrs = am[1];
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
		const pAttrs = pm[1];
		const pBody = pm[2];
		const beginStr = pAttrs.match(/\bbegin="([^"]+)"/)?.[1] ?? '';
		const endStr = pAttrs.match(/\bend="([^"]+)"/)?.[1] ?? '';
		const voice = pAttrs.match(/ttm:agent="([^"]+)"/)?.[1] ?? '';
		const t = parseTtmlTimestamp(beginStr);
		const e = parseTtmlTimestamp(endStr);
		if (!Number.isFinite(t)) continue;

		groupIdx++;
		// Extract timed word spans (supporting nested background `ttm:role="x-bg"` spans)
		const leadWords: LyricWord[] = [];
		const bgWords: LyricWord[] = [];
		const bgRe = /<span\b[^>]*ttm:role="x-bg"[^>]*>([\s\S]*?)<\/span>/gi;
		const bodyWithoutBg = pBody.replace(bgRe, (_full, inner: string) => {
			const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>(\s*)/gi;
			let sm: RegExpExecArray | null;
			while ((sm = spanRe.exec(inner)) !== null) {
				const wt = parseTtmlTimestamp(sm[1].match(/\bbegin="([^"]+)"/)?.[1] ?? '');
				const we = parseTtmlTimestamp(sm[1].match(/\bend="([^"]+)"/)?.[1] ?? '');
				const txt = decodeXmlEntities(sm[2].replace(/<[^>]+>/g, '')) + (sm[3] ? ' ' : '');
				if (Number.isFinite(wt) && txt) {
					bgWords.push({ t: wt, e: Number.isFinite(we) ? we : wt, x: txt });
				}
			}
			return '';
		});

		const spanRe = /<span\b([^>]*)>([\s\S]*?)<\/span>(\s*)/gi;
		let sm: RegExpExecArray | null;
		while ((sm = spanRe.exec(bodyWithoutBg)) !== null) {
			const wt = parseTtmlTimestamp(sm[1].match(/\bbegin="([^"]+)"/)?.[1] ?? '');
			const we = parseTtmlTimestamp(sm[1].match(/\bend="([^"]+)"/)?.[1] ?? '');
			const txt = decodeXmlEntities(sm[2].replace(/<[^>]+>/g, '')) + (sm[3] ? ' ' : '');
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

async function fetchFromBetterLyrics(q: LyricsQuery, cancellable?: any): Promise<LyricsResult | null> {
	const norm = normalizeTrackQuery(q);
	const qs = encodeParams({
		s: norm.title,
		a: norm.artist,
		al: norm.album || undefined,
		d: q.durationSec ? Math.round(q.durationSec) : undefined
	});
	const json = await fetchJson(`https://lyrics-api.boidu.dev/getLyrics?${qs}`, 5, cancellable);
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

async function fetchFromLyricsPlus(q: LyricsQuery, cancellable?: any): Promise<LyricsResult | null> {
	const norm = normalizeTrackQuery(q);
	const qs = encodeParams({
		title: norm.title,
		artist: norm.artist,
		album: norm.album || undefined,
		duration: q.durationSec ? Math.round(q.durationSec) : undefined
	});
	const json = await fetchJson(`https://lyricsplus.binimum.org/v2/lyrics/get?${qs}`, 5, cancellable);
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

async function fetchFromLrclib(q: LyricsQuery, cancellable?: any): Promise<LyricsResult | null> {
	const norm = normalizeTrackQuery(q);
	const dur = q.durationSec ? Math.round(q.durationSec) : 0;
	const exactQs = encodeParams({
		track_name: norm.title,
		artist_name: norm.artist,
		album_name: norm.album || undefined,
		duration: dur || undefined
	});
	const exact = await fetchJson(`https://lrclib.net/api/get?${exactQs}`, 6, cancellable);
	if (exact && (exact.instrumental || exact.syncedLyrics)) {
		const res = decodeLrclibRecord(exact, dur);
		if (res) return res;
	}
	if (isAborted(cancellable)) return null;

	// Fallback to /api/search with cleaned title+artist, then broad ?q= search (handles YouTube/VEVO titles!)
	const searchQs = encodeParams({ track_name: norm.title, artist_name: norm.artist });
	let records = await fetchJson(`https://lrclib.net/api/search?${searchQs}`, 6, cancellable);
	if ((!Array.isArray(records) || records.length === 0) && !isAborted(cancellable)) {
		const broadQ = encodeParams({ q: `${norm.artist} ${norm.title}`.trim() || q.title });
		records = await fetchJson(`https://lrclib.net/api/search?${broadQ}`, 6, cancellable);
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

/** Fetches lyrics for `query` from the selected provider (`auto` prefers local -> BetterLyrics -> LyricsPlus -> LRCLIB -> embedded). */
export async function fetchLyrics(
	query: LyricsQuery,
	preferred: LyricsProviderId = 'auto',
	cancellable?: any
): Promise<LyricsResult> {
	const empty: LyricsResult = {
		found: false,
		instrumental: false,
		source: 'lrclib',
		syncKind: 'plain',
		attributionName: '',
		groups: [],
		plainLines: [],
		durationSec: query.durationSec ?? 0
	};

	if (!query.title.trim() && !query.fileUrl) return empty;

	// 1. Check local sidecar first when auto or sidecar
	if (preferred === 'auto' || preferred === 'sidecar') {
		const local = await trySidecar(query);
		if (local) return local;
		if (preferred === 'sidecar') return empty;
	}

	// 2. Check on-disk cache
	const cKey = cacheKeyFor(query, preferred);
	const cached = await readCachedLyrics(cKey);
	if (cached) return cached;

	let result: LyricsResult | null = null;
	if (preferred === 'betterlyrics') {
		result = await fetchFromBetterLyrics(query, cancellable);
	} else if (preferred === 'lyricsplus') {
		result = await fetchFromLyricsPlus(query, cancellable);
	} else if (preferred === 'lrclib') {
		result = await fetchFromLrclib(query, cancellable);
	} else if (preferred === 'auto') {
		// Query BetterLyrics (Apple Music word-synced TTML), LyricsPlus, and LRCLIB in parallel!
		const [bl, lp, lrc] = await Promise.all([
			fetchFromBetterLyrics(query, cancellable),
			fetchFromLyricsPlus(query, cancellable),
			fetchFromLrclib(query, cancellable)
		]);
		const rank = (r: LyricsResult | null) =>
			!r ? -1 : r.syncKind === 'word' ? 4 : r.syncKind === 'line' ? 3 : r.syncKind === 'instrumental' ? 2 : 1;
		const candidates = [bl, lp, lrc].filter((x): x is LyricsResult => x !== null);
		candidates.sort((a, b) => rank(b) - rank(a));
		result = candidates[0] ?? null;
	}

	if (isAborted(cancellable)) return empty;

	// 3. Embedded MPRIS xesam:asText fallback
	if (!result && query.embeddedText?.trim()) {
		result = {
			found: true,
			instrumental: false,
			source: 'embedded',
			syncKind: 'plain',
			attributionName: 'Embedded tags',
			groups: [],
			plainLines: query.embeddedText.trim().split('\n'),
			durationSec: query.durationSec ?? 0
		};
	}

	if (result) {
		void writeCachedLyrics(cKey, result);
		return result;
	}
	return empty;
}

/** Rich word-synced sample lyrics used when `SVELTE_GJS_MEDIA_DEMO=1` is set for visual verification. */
export function createDemoLyricsResult(): LyricsResult {
	const rawLines: LyricRawLine[] = [
		{
			t: 12.0,
			e: 15.8,
			x: 'City lights dissolve across the glass',
			w: [
				{ t: 12.0, e: 12.6, x: 'City ' },
				{ t: 12.6, e: 13.3, x: 'lights ' },
				{ t: 13.3, e: 14.1, x: 'dissolve ' },
				{ t: 14.1, e: 14.8, x: 'across ' },
				{ t: 14.8, e: 15.1, x: 'the ' },
				{ t: 15.1, e: 15.8, x: 'glass' }
			],
			voice: 'v1'
		},
		{
			t: 16.0,
			e: 19.6,
			x: 'Chasing every shadow as we pass',
			w: [
				{ t: 16.0, e: 16.7, x: 'Chasing ' },
				{ t: 16.7, e: 17.3, x: 'every ' },
				{ t: 17.3, e: 18.1, x: 'shadow ' },
				{ t: 18.1, e: 18.5, x: 'as ' },
				{ t: 18.5, e: 18.9, x: 'we ' },
				{ t: 18.9, e: 19.6, x: 'pass' }
			],
			voice: 'v1'
		},
		{
			t: 20.0,
			e: 24.4,
			x: 'Midnight frequencies in neon blue',
			w: [
				{ t: 20.0, e: 20.9, x: 'Midnight ' },
				{ t: 20.9, e: 22.1, x: 'frequencies ' },
				{ t: 22.1, e: 22.6, x: 'in ' },
				{ t: 22.6, e: 23.4, x: 'neon ' },
				{ t: 23.4, e: 24.4, x: 'blue' }
			],
			voice: 'v1'
		},
		{
			t: 24.6,
			e: 28.5,
			x: 'Every signal leading back to you',
			w: [
				{ t: 24.6, e: 25.3, x: 'Every ' },
				{ t: 25.3, e: 26.1, x: 'signal ' },
				{ t: 26.1, e: 26.9, x: 'leading ' },
				{ t: 26.9, e: 27.5, x: 'back ' },
				{ t: 27.5, e: 27.9, x: 'to ' },
				{ t: 27.9, e: 28.5, x: 'you' }
			],
			voice: 'v2'
		},
		{
			t: 28.8,
			e: 33.2,
			x: 'Hold the horizon before it fades away',
			w: [
				{ t: 28.8, e: 29.5, x: 'Hold ' },
				{ t: 29.5, e: 29.9, x: 'the ' },
				{ t: 29.9, e: 30.8, x: 'horizon ' },
				{ t: 30.8, e: 31.5, x: 'before ' },
				{ t: 31.5, e: 31.9, x: 'it ' },
				{ t: 31.9, e: 32.5, x: 'fades ' },
				{ t: 32.5, e: 33.2, x: 'away' }
			],
			voice: 'v1'
		},
		{
			t: 33.6,
			e: 38.0,
			x: 'Still alive in the afterglow',
			w: [
				{ t: 33.6, e: 34.4, x: 'Still ' },
				{ t: 34.4, e: 35.3, x: 'alive ' },
				{ t: 35.3, e: 35.8, x: 'in ' },
				{ t: 35.8, e: 36.3, x: 'the ' },
				{ t: 36.3, e: 38.0, x: 'afterglow' }
			],
			voice: 'v2'
		}
	];
	const groups = prepareLyricGroups(
		rawLines,
		{ v1: { name: 'Lead', type: 'person' }, v2: { name: 'Duet', type: 'person' } },
		214
	);
	return {
		found: true,
		instrumental: false,
		source: 'lyricsplus',
		syncKind: 'word',
		attributionName: 'LyricsPlus',
		groups,
		plainLines: rawLines.map((r) => r.x),
		durationSec: 214
	};
}
