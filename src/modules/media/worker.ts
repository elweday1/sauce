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
import {
	cacheKeyFor,
	legacyCacheKeyFor,
	normalizeTrackQuery,
	parseLrc,
	parseLyricsPlus,
	parseTtml,
	prepareLyricGroups,
	type LyricsProviderId,
	type LyricsQuery,
	type LyricsResult
} from './lyrics-core.ts';

export { normalizeTrackQuery, parseLrc, parseLyricsPlus, parseTtml, prepareLyricGroups };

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

function defaultCacheDir(): string {
	const base = (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')).replace(/\/+$/, '');
	return path.join(base, 'shell', 'lyrics');
}

function defaultStateCacheDir(): string {
	const base = (process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')).replace(/\/+$/, '');
	return path.join(base, 'shell', 'lyrics_cache');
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
		legacyKey: string,
		cacheDir: string,
		stateDir: string
	): Promise<LyricsResult | null> {
		const raw =
			(await safeReadTextAsync(path.join(cacheDir, key))) ??
			(await safeReadTextAsync(path.join(stateDir, key))) ??
			(legacyKey !== key
				? ((await safeReadTextAsync(path.join(cacheDir, legacyKey))) ??
					(await safeReadTextAsync(path.join(stateDir, legacyKey))))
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
		const legacyKey = legacyCacheKeyFor(query, preferred);
		const cached = await readCachedLyrics(cKey, legacyKey, cacheDir, stateDir);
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
