/**
 * Multi-provider Synchronized Karaoke Lyrics Engine (`src/modules/media/lyrics.ts`).
 *
 * Re-exports pure parsing/timing/normalization helpers from `./lyrics-shared.ts` and provides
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
	fetchLyricsPipeline,
	findActiveGroupIndex,
	findCentreItemIndex,
	isRtlText,
	legacyCacheKeyFor,
	LYRICS_USER_AGENT,
	MAX_LYRICS_BYTES,
	normalizeTrackQuery,
	parseLrc,
	parseLyricsPlus,
	parseTtml,
	prepareLyricGroups,
	readCachedLyricsFromPaths,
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
} from './lyrics-shared.ts';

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
	const stateBase = `${getStateDir('shell')}/lyrics_cache`;
	const paths = [getCachePath(key), `${stateBase}/${key}`];
	if (legacyKey && legacyKey !== key) {
		paths.push(getCachePath(legacyKey), `${stateBase}/${legacyKey}`);
	}
	return readCachedLyricsFromPaths(paths, safeReadTextAsync);
}

async function writeCachedLyrics(key: string, result: LyricsResult): Promise<void> {
	try {
		await writeText(getCachePath(key), JSON.stringify(result), { mkdir: true });
	} catch {
		// ignore cache write errors
	}
}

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

/** Fetches lyrics for `query` from the selected provider (`auto` prefers local -> BetterLyrics -> LyricsPlus -> LRCLIB -> embedded). */
export async function fetchLyrics(
	query: LyricsQuery,
	preferred: LyricsProviderId = 'auto',
	cancellable?: any
): Promise<LyricsResult> {
	return fetchLyricsPipeline(query, preferred, {
		readText: safeReadTextAsync,
		readCached: readCachedLyrics,
		writeCached: (key, result) => {
			void writeCachedLyrics(key, result);
		},
		fetchJson: (url, timeoutSec) => fetchJson(url, timeoutSec, cancellable),
		isAborted: () => isAborted(cancellable)
	});
}
