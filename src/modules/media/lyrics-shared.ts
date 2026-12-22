/**
 * Pure shared lyrics provider decoding, query parameter encoding, candidate ranking,
 * and fetch-pipeline orchestration used by both `src/modules/media/lyrics.ts` (GJS)
 * and `src/modules/media/worker.ts` (`sauce-core`).
 */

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

export const LYRICS_USER_AGENT = 'WaylandShell/1.0';
export const MAX_LYRICS_BYTES = 2 * 1024 * 1024;
export const DEFAULT_BETTERLYRICS_URL = 'https://lyrics-api.boidu.dev/getLyrics';
export const DEFAULT_LYRICSPLUS_URL = 'https://lyricsplus.binimum.org/v2/lyrics/get';
export const DEFAULT_LRCLIB_BASE_URL = 'https://lrclib.net/api';

export interface LyricsEndpoints {
	readonly betterlyrics?: string;
	readonly lyricsplus?: string;
	readonly lrclib?: string;
}

export interface LyricsRuntimeAdapter {
	readText(filePath: string): Promise<string | null>;
	readCached(key: string, legacyKey: string): Promise<LyricsResult | null>;
	writeCached(key: string, result: LyricsResult): Promise<void> | void;
	fetchJson(url: string, timeoutSec: number): Promise<any | null>;
	isAborted(): boolean;
	endpoints?: LyricsEndpoints;
}

export function encodeParams(params: Record<string, string | number | undefined>): string {
	const parts: string[] = [];
	for (const [k, v] of Object.entries(params)) {
		if (v === undefined || v === '' || v === 0) continue;
		parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
	}
	return parts.join('&');
}

export function createEmptyLyricsResult(durationSec = 0): LyricsResult {
	return {
		found: false,
		instrumental: false,
		source: 'lrclib',
		syncKind: 'plain',
		attributionName: '',
		groups: [],
		plainLines: [],
		durationSec
	};
}

export function parseCachedLyricsJson(raw: string | null): LyricsResult | null {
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

export async function readCachedLyricsFromPaths(
	paths: readonly string[],
	readText: (filePath: string) => Promise<string | null>
): Promise<LyricsResult | null> {
	for (const filePath of paths) {
		const raw = await readText(filePath);
		if (raw !== null) return parseCachedLyricsJson(raw);
	}
	return null;
}

export function resolveSidecarLrcPath(fileUrl?: string): string | null {
	if (!fileUrl?.startsWith('file://')) return null;
	try {
		const localPath = decodeURIComponent(fileUrl.slice(7));
		return localPath.replace(/\.[^/.]+$/, '.lrc');
	} catch {
		return null;
	}
}

export function parseSidecarLrc(raw: string, durationSec = 0): LyricsResult | null {
	const parsed = parseLrc(raw);
	const groups = prepareLyricGroups(parsed.lines, {}, durationSec);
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
		durationSec
	};
}

export function decodeBetterLyricsResponse(json: any, durationSec = 0): LyricsResult | null {
	if (!json || typeof json.ttml !== 'string' || !json.ttml.trim()) return null;
	const parsed = parseTtml(json.ttml);
	const groups = prepareLyricGroups(parsed.lines, parsed.voices, durationSec);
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
		durationSec
	};
}

export function decodeLyricsPlusResponse(json: any, durationSec = 0): LyricsResult | null {
	if (!json) return null;
	const parsed = parseLyricsPlus(json);
	const groups = prepareLyricGroups(parsed.lines, parsed.voices, durationSec);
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
		durationSec
	};
}

export function decodeLrclibRecord(rec: any, durationSec: number): LyricsResult | null {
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

export function rankLrclibRecords(records: any[], normArtist: string, dur: number): any[] {
	const artistLow = normArtist.toLowerCase().replace(/\s*-\s*topic$/, '').trim();
	return records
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
}

export function rankAutoLyricsCandidates(
	rawCandidates: Array<LyricsResult | null>,
	durationSec: number
): LyricsResult | null {
	const qDur =
		durationSec > 0 && Number.isFinite(durationSec) && durationSec <= 1200 ? durationSec : 0;
	const rank = (r: LyricsResult) => {
		const tier =
			r.syncKind === 'word' ? 4 : r.syncKind === 'line' ? 3 : r.syncKind === 'instrumental' ? 2 : 1;
		if (qDur <= 0 || !r.durationSec || !Number.isFinite(r.durationSec) || r.durationSec <= 0) {
			return tier * 10;
		}
		const close = Math.abs(r.durationSec - qDur) <= 25;
		return tier * 10 + (close ? 15 : 0);
	};
	const candidates = rawCandidates.filter((x): x is LyricsResult => x !== null);
	candidates.sort((a, b) => {
		const diff = rank(b) - rank(a);
		if (diff !== 0) return diff;
		if (qDur > 0 && a.durationSec > 0 && b.durationSec > 0) {
			return Math.abs(a.durationSec - qDur) - Math.abs(b.durationSec - qDur);
		}
		return 0;
	});
	return candidates[0] ?? null;
}

export function createEmbeddedLyricsResult(
	embeddedText: string | undefined,
	durationSec = 0
): LyricsResult | null {
	const clean = embeddedText?.trim();
	if (!clean) return null;
	return {
		found: true,
		instrumental: false,
		source: 'embedded',
		syncKind: 'plain',
		attributionName: 'Embedded tags',
		groups: [],
		plainLines: clean.split('\n'),
		durationSec
	};
}

export async function fetchFromBetterLyrics(
	q: LyricsQuery,
	adapter: Pick<LyricsRuntimeAdapter, 'fetchJson' | 'endpoints'>
): Promise<LyricsResult | null> {
	const baseUrl = adapter.endpoints?.betterlyrics ?? DEFAULT_BETTERLYRICS_URL;
	const norm = normalizeTrackQuery(q);
	const qs = encodeParams({
		s: norm.title,
		a: norm.artist,
		al: norm.album || undefined,
		d: q.durationSec ? Math.round(q.durationSec) : undefined
	});
	const json = await adapter.fetchJson(`${baseUrl}?${qs}`, 5);
	return decodeBetterLyricsResponse(json, q.durationSec ?? 0);
}

export async function fetchFromLyricsPlus(
	q: LyricsQuery,
	adapter: Pick<LyricsRuntimeAdapter, 'fetchJson' | 'endpoints'>
): Promise<LyricsResult | null> {
	const baseUrl = adapter.endpoints?.lyricsplus ?? DEFAULT_LYRICSPLUS_URL;
	const norm = normalizeTrackQuery(q);
	const qs = encodeParams({
		title: norm.title,
		artist: norm.artist,
		album: norm.album || undefined,
		duration: q.durationSec ? Math.round(q.durationSec) : undefined
	});
	const json = await adapter.fetchJson(`${baseUrl}?${qs}`, 5);
	return decodeLyricsPlusResponse(json, q.durationSec ?? 0);
}

export async function fetchFromLrclib(
	q: LyricsQuery,
	adapter: Pick<LyricsRuntimeAdapter, 'fetchJson' | 'isAborted' | 'endpoints'>
): Promise<LyricsResult | null> {
	const base = (adapter.endpoints?.lrclib ?? DEFAULT_LRCLIB_BASE_URL).replace(/\/+$/, '');
	const norm = normalizeTrackQuery(q);
	const dur = q.durationSec ? Math.round(q.durationSec) : 0;
	const exactQs = encodeParams({
		track_name: norm.title,
		artist_name: norm.artist,
		album_name: norm.album || undefined,
		duration: dur || undefined
	});
	const exact = await adapter.fetchJson(`${base}/get?${exactQs}`, 6);
	if (exact && (exact.instrumental || exact.syncedLyrics)) {
		const res = decodeLrclibRecord(exact, dur);
		if (res) return res;
	}
	if (adapter.isAborted()) return null;

	const searchQs = encodeParams({ track_name: norm.title, artist_name: norm.artist });
	let records = await adapter.fetchJson(`${base}/search?${searchQs}`, 6);
	if ((!Array.isArray(records) || records.length === 0) && !adapter.isAborted()) {
		const broadQ = encodeParams({ q: `${norm.artist} ${norm.title}`.trim() || q.title });
		records = await adapter.fetchJson(`${base}/search?${broadQ}`, 6);
	}
	if (Array.isArray(records) && records.length > 0) {
		const sorted = rankLrclibRecords(records, norm.artist, dur);
		if (sorted[0]) {
			const res = decodeLrclibRecord(sorted[0], dur);
			if (res) return res;
		}
	}

	return exact ? decodeLrclibRecord(exact, dur) : null;
}

/** Shared multi-provider lyrics lookup pipeline parameterized by runtime I/O adapter. */
export async function fetchLyricsPipeline(
	query: LyricsQuery,
	preferred: LyricsProviderId,
	adapter: LyricsRuntimeAdapter
): Promise<LyricsResult> {
	const durationSec = query?.durationSec ?? 0;
	const empty = createEmptyLyricsResult(durationSec);

	if (!query || (!String(query.title ?? '').trim() && !query.fileUrl)) {
		return empty;
	}

	if (preferred === 'auto' || preferred === 'sidecar') {
		const lrcPath = resolveSidecarLrcPath(query.fileUrl);
		if (lrcPath) {
			const raw = await adapter.readText(lrcPath);
			const local = raw ? parseSidecarLrc(raw, durationSec) : null;
			if (local) return local;
		}
		if (preferred === 'sidecar') return empty;
	}

	const cKey = cacheKeyFor(query, preferred);
	const legacyKey = legacyCacheKeyFor(query, preferred);
	const cached = await adapter.readCached(cKey, legacyKey);
	if (cached) return cached;

	let result: LyricsResult | null = null;
	if (preferred === 'betterlyrics') {
		result = await fetchFromBetterLyrics(query, adapter);
	} else if (preferred === 'lyricsplus') {
		result = await fetchFromLyricsPlus(query, adapter);
	} else if (preferred === 'lrclib') {
		result = await fetchFromLrclib(query, adapter);
	} else if (preferred === 'auto') {
		const [bl, lp, lrc] = await Promise.all([
			fetchFromBetterLyrics(query, adapter),
			fetchFromLyricsPlus(query, adapter),
			fetchFromLrclib(query, adapter)
		]);
		result = rankAutoLyricsCandidates([bl, lp, lrc], durationSec);
	}

	if (adapter.isAborted()) return empty;

	if (!result) {
		result = createEmbeddedLyricsResult(query.embeddedText, durationSec);
	}

	if (result) {
		await adapter.writeCached(cKey, result);
		return result;
	}
	return empty;
}
