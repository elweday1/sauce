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
	createEmptyLyricsResult,
	fetchLyricsPipeline,
	LYRICS_USER_AGENT,
	MAX_LYRICS_BYTES,
	normalizeTrackQuery,
	parseLrc,
	parseLyricsPlus,
	parseTtml,
	prepareLyricGroups,
	readCachedLyricsFromPaths,
	type LyricsEndpoints,
	type LyricsProviderId,
	type LyricsQuery,
	type LyricsResult
} from './lyrics-shared.ts';

export { normalizeTrackQuery, parseLrc, parseLyricsPlus, parseTtml, prepareLyricGroups };

export interface MediaLyricsWorkerQuery extends LyricsQuery {
	readonly preferred?: LyricsProviderId;
	readonly cacheDir?: string;
	readonly stateDir?: string;
	readonly endpoints?: LyricsEndpoints;
}

interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
}

function defaultCacheDir(): string {
	const base = (process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')).replace(/\/+$/, '');
	return path.join(base, 'shell', 'lyrics');
}

function defaultStateCacheDir(): string {
	const base = (process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')).replace(/\/+$/, '');
	return path.join(base, 'shell', 'lyrics_cache');
}

async function safeReadTextAsync(filePath: string): Promise<string | null> {
	try {
		return await fsp.readFile(filePath, 'utf8');
	} catch {
		return null;
	}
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

	async function readCachedLyrics(
		key: string,
		legacyKey: string,
		cacheDir: string,
		stateDir: string
	): Promise<LyricsResult | null> {
		const paths = [path.join(cacheDir, key), path.join(stateDir, key)];
		if (legacyKey !== key) {
			paths.push(path.join(cacheDir, legacyKey), path.join(stateDir, legacyKey));
		}
		return readCachedLyricsFromPaths(paths, safeReadTextAsync);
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

	async function fetchLyrics(
		query: MediaLyricsWorkerQuery,
		preferredArg?: LyricsProviderId
	): Promise<LyricsResult> {
		if (disposed || !query) {
			return createEmptyLyricsResult(query?.durationSec ?? 0);
		}
		const preferred: LyricsProviderId = preferredArg ?? query.preferred ?? 'auto';
		const cacheDir = query.cacheDir?.trim() ? query.cacheDir.trim() : defaultCacheDir();
		const stateDir = query.stateDir?.trim() ? query.stateDir.trim() : defaultStateCacheDir();

		return fetchLyricsPipeline(query, preferred, {
			readText: safeReadTextAsync,
			readCached: (key, legacyKey) => readCachedLyrics(key, legacyKey, cacheDir, stateDir),
			writeCached: (key, result) => writeCachedLyrics(key, result, cacheDir),
			fetchJson,
			isAborted: () => disposed,
			endpoints: query.endpoints
		});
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
