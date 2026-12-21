/**
 * Multi-provider Synchronized Karaoke Lyrics Engine (`src/modules/media/lyrics.ts`).
 *
 * Re-exports pure parsing/timing/normalization helpers from `./lyrics-core.ts` and provides
 * the in-process `#sys/fs` + `fetch()` fallback used when the supervised media worker is offline.
 */

import { readText, writeText } from '#sys/fs';
import { getCacheDir, getStateDir } from '#sys/storage';
import {
	buildLyricsItems,
	buildWordSyncMarkup,
	cacheKeyFor,
	computePartFillRatio,
	escapePangoMarkup,
	findActiveGroupIndex,
	findCentreItemIndex,
	isRtlText,
	legacyCacheKeyFor,
	normalizeTrackQuery,
	parseLrc,
	parseLyricsPlus,
	parseTtml,
	prepareLyricGroups,
	type LyricDisplayItem,
	type LyricGroup,
	type LyricPart,
	type LyricRawLine,
	type LyricsChoiceInfo,
	type LyricsProviderId,
	type LyricsQuery,
	type LyricsResult,
	type LyricsSyncKind,
	type LyricVoiceMeta,
	type LyricWord
} from './lyrics-core.ts';

export {
	buildLyricsItems,
	buildWordSyncMarkup,
	cacheKeyFor,
	computePartFillRatio,
	escapePangoMarkup,
	findActiveGroupIndex,
	findCentreItemIndex,
	isRtlText,
	legacyCacheKeyFor,
	normalizeTrackQuery,
	parseLrc,
	parseLyricsPlus,
	parseTtml,
	prepareLyricGroups,
	type LyricDisplayItem,
	type LyricGroup,
	type LyricPart,
	type LyricRawLine,
	type LyricsChoiceInfo,
	type LyricsProviderId,
	type LyricsQuery,
	type LyricsResult,
	type LyricsSyncKind,
	type LyricVoiceMeta,
	type LyricWord
};

// ==================== Disk Cache & Network Providers ====================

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

async function readCachedLyrics(key: string, legacyKey?: string): Promise<LyricsResult | null> {
	const raw =
		(await safeReadTextAsync(getCachePath(key))) ??
		(await safeReadTextAsync(`${getStateDir('shell')}/lyrics_cache/${key}`)) ??
		(legacyKey && legacyKey !== key
			? ((await safeReadTextAsync(getCachePath(legacyKey))) ??
				(await safeReadTextAsync(`${getStateDir('shell')}/lyrics_cache/${legacyKey}`)))
			: null);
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

	if (preferred === 'auto' || preferred === 'sidecar') {
		const local = await trySidecar(query);
		if (local) return local;
		if (preferred === 'sidecar') return empty;
	}

	const cKey = cacheKeyFor(query, preferred);
	const legacyKey = legacyCacheKeyFor(query, preferred);
	const cached = await readCachedLyrics(cKey, legacyKey);
	if (cached) return cached;

	let result: LyricsResult | null = null;
	if (preferred === 'betterlyrics') {
		result = await fetchFromBetterLyrics(query, cancellable);
	} else if (preferred === 'lyricsplus') {
		result = await fetchFromLyricsPlus(query, cancellable);
	} else if (preferred === 'lrclib') {
		result = await fetchFromLrclib(query, cancellable);
	} else if (preferred === 'auto') {
		const [bl, lp, lrc] = await Promise.all([
			fetchFromBetterLyrics(query, cancellable),
			fetchFromLyricsPlus(query, cancellable),
			fetchFromLrclib(query, cancellable)
		]);
		const qDur =
			query.durationSec &&
			Number.isFinite(query.durationSec) &&
			query.durationSec > 0 &&
			query.durationSec <= 1200
				? query.durationSec
				: 0;
		const rank = (r: LyricsResult) => {
			const tier =
				r.syncKind === 'word' ? 4 : r.syncKind === 'line' ? 3 : r.syncKind === 'instrumental' ? 2 : 1;
			if (qDur <= 0 || !r.durationSec || !Number.isFinite(r.durationSec) || r.durationSec <= 0) {
				return tier * 10;
			}
			const close = Math.abs(r.durationSec - qDur) <= 25;
			return tier * 10 + (close ? 15 : 0);
		};
		const candidates = [bl, lp, lrc].filter((x): x is LyricsResult => x !== null);
		candidates.sort((a, b) => {
			const diff = rank(b) - rank(a);
			if (diff !== 0) return diff;
			if (qDur > 0 && a.durationSec > 0 && b.durationSec > 0) {
				return Math.abs(a.durationSec - qDur) - Math.abs(b.durationSec - qDur);
			}
			return 0;
		});
		result = candidates[0] ?? null;
	}

	if (isAborted(cancellable)) return empty;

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
