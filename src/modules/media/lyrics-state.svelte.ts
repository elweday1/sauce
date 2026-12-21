/**
 * Shared Lazy Lyrics State for the Media Applet (`src/modules/media/lyrics-state.svelte.ts`).
 *
 * - ZERO import-time side effects: state store & fetches initialize strictly on demand.
 * - Consumes `#host/state-store` and local `./lyrics.ts`.
 */

import type { WorkerRuntimeBridge } from '#host/types';
import { createShellStore } from '#host/state-store';
import {
	disposeLyricsHttpSession,
	fetchLyrics,
	normalizeTrackQuery,
	type LyricGroup,
	type LyricsProviderId,
	type LyricsResult,
	type LyricsSyncKind
} from './lyrics.ts';

export type LyricsLoadState = 'idle' | 'loading' | 'ready' | 'instrumental' | 'none' | 'error';

interface LyricsPrefs {
	barLyricsEnabled: boolean;
	lyricsOpen: boolean;
	provider: LyricsProviderId;
}

const DEFAULT_PREFS: LyricsPrefs = {
	barLyricsEnabled: false,
	lyricsOpen: false,
	provider: 'auto'
};

export class MediaLyricsStore {
	engineEnabled = $state(true);
	barLyricsEnabled = $state(false);
	lyricsOpen = $state(false);
	provider = $state<LyricsProviderId>('auto');

	status = $state<LyricsLoadState>('idle');
	groups = $state.raw<LyricGroup[]>([]);
	plainLines = $state.raw<string[]>([]);
	syncKind = $state<LyricsSyncKind>('line');
	attributionName = $state('');

	#prefsStore: ReturnType<typeof createShellStore<LyricsPrefs>> | null = null;
	#worker: Pick<WorkerRuntimeBridge, 'running' | 'call'> | null = null;
	#loadedKey = '';
	#loadedDurBucket = 0;
	#pendingZeroKey = '';
	#zeroDurTimer: ReturnType<typeof setTimeout> | null = null;
	#fetchSeq = 0;
	#activeAbort: AbortController | null = null;

	setWorker(worker: Pick<WorkerRuntimeBridge, 'running' | 'call'> | null): void {
		this.#worker = worker;
	}

	#clearZeroDurTimer(): void {
		if (this.#zeroDurTimer !== null) {
			clearTimeout(this.#zeroDurTimer);
			this.#zeroDurTimer = null;
		}
		this.#pendingZeroKey = '';
	}

	#cancelInFlight(): void {
		const c = this.#activeAbort;
		this.#activeAbort = null;
		if (!c) return;
		try {
			c.abort();
		} catch {
			// ignore
		}
	}

	get synced(): boolean {
		return this.engineEnabled && this.status === 'ready' && this.groups.length > 0;
	}

	get hasLyrics(): boolean {
		return (
			this.engineEnabled &&
			this.status === 'ready' &&
			(this.groups.length > 0 || this.plainLines.length > 0)
		);
	}

	setEngineEnabled(enabled: boolean): void {
		this.engineEnabled = enabled;
		if (!enabled) {
			this.clear();
			this.barLyricsEnabled = false;
			this.lyricsOpen = false;
		}
	}

	initPrefs(): void {
		if (!this.engineEnabled || this.#prefsStore) return;
		try {
			this.#prefsStore = createShellStore<LyricsPrefs>('media_lyrics_prefs.json', DEFAULT_PREFS, {
				debounceMs: 250
			});
			const cur = this.#prefsStore.current;
			this.barLyricsEnabled = Boolean(cur.barLyricsEnabled);
			this.lyricsOpen = Boolean(cur.lyricsOpen);
			// Always use smart automatic source resolution (no manual source switcher)
			this.provider = 'auto';
		} catch {
			// Headless / read-only environment fallback
		}
	}

	dispose(): void {
		this.#fetchSeq++;
		this.#clearZeroDurTimer();
		this.#cancelInFlight();
		this.#worker = null;
		this.#prefsStore?.destroy();
		this.#prefsStore = null;
	}

	#savePrefs(): void {
		this.#prefsStore?.set({
			barLyricsEnabled: this.barLyricsEnabled,
			lyricsOpen: this.lyricsOpen,
			provider: this.provider
		});
	}

	toggleBarLyrics(): void {
		this.barLyricsEnabled = !this.barLyricsEnabled;
		this.#savePrefs();
	}

	setLyricsOpen(open: boolean): void {
		this.lyricsOpen = open;
		// Enabling/disabling lyrics from the popover also toggles live synced lyrics in the bar pill
		this.barLyricsEnabled = open;
		this.#savePrefs();
	}

	toggleLyricsOpen(): void {
		this.setLyricsOpen(!this.lyricsOpen);
	}

	setProvider(provider: LyricsProviderId): void {
		if (this.provider === provider) return;
		this.provider = provider;
		this.#loadedKey = '';
		this.#loadedDurBucket = 0;
		this.#savePrefs();
	}

	clear(): void {
		this.#fetchSeq++;
		this.#clearZeroDurTimer();
		this.#cancelInFlight();
		this.#loadedKey = '';
		this.#loadedDurBucket = 0;
		this.status = 'idle';
		this.groups = [];
		this.plainLines = [];
		this.attributionName = '';
	}

	#startFetch(
		clean: { title: string; artist: string; album: string },
		key: string,
		rawDur: number,
		durBucket: number
	): void {
		this.#clearZeroDurTimer();
		this.#cancelInFlight();
		const controller = new AbortController();
		this.#activeAbort = controller;

		this.#loadedKey = key;
		this.#loadedDurBucket = durBucket;
		const seq = ++this.#fetchSeq;
		this.status = 'loading';
		this.groups = [];
		this.plainLines = [];
		this.attributionName = '';

		const queryPayload = {
			title: clean.title,
			artist: clean.artist,
			album: clean.album,
			durationSec: rawDur > 0 ? rawDur : undefined
		};
		const activeWorker = this.#worker;
		const reqPromise: Promise<LyricsResult> = activeWorker?.running
			? activeWorker.call<LyricsResult>('media', 'fetchLyrics', queryPayload, this.provider)
			: fetchLyrics(queryPayload, this.provider, controller.signal);

		void reqPromise
			.then((res) => {
				if (this.#activeAbort === controller) {
					this.#activeAbort = null;
				}
				if (seq !== this.#fetchSeq) return;
				if (!res) {
					this.status = 'none';
					return;
				}
				if (res.instrumental) {
					this.status = 'instrumental';
					this.attributionName = res.attributionName ?? '';
					return;
				}
				if (res.groups.length > 0 || res.plainLines.length > 0) {
					this.groups = res.groups;
					this.plainLines = res.plainLines;
					this.syncKind = res.syncKind;
					this.attributionName = res.attributionName ?? '';
					this.status = 'ready';
				} else {
					this.status = 'none';
				}
			})
			.catch(() => {
				if (this.#activeAbort === controller) {
					this.#activeAbort = null;
				}
				if (seq !== this.#fetchSeq) return;
				this.status = 'error';
			});
	}

	ensureLoaded(
		track: { title: string; artist: string; album: string; durationSec: number },
		force = false
	): void {
		if (!this.engineEnabled) {
			if (this.status !== 'idle') this.clear();
			return;
		}
		const clean = normalizeTrackQuery({
			title: track.title,
			artist: track.artist,
			album: track.album
		});
		if (!clean.title) {
			if (this.status !== 'idle') this.clear();
			return;
		}

		const rawDur =
			Number.isFinite(track.durationSec) && track.durationSec > 0 ? track.durationSec : 0;
		const hasRealDur = rawDur > 0 && rawDur <= 1200;
		const durBucket = hasRealDur ? Math.round(rawDur / 5) * 5 : 0;
		const key = `${this.provider}|${clean.title}|${clean.artist}|${clean.album}`;

		if (!force && key === this.#loadedKey && this.status !== 'error') {
			if (!(this.#loadedDurBucket === 0 && hasRealDur)) {
				return;
			}
		}

		if (!force && rawDur <= 0) {
			if (this.#pendingZeroKey === key && this.#zeroDurTimer !== null) return;
			this.#clearZeroDurTimer();
			this.#pendingZeroKey = key;
			this.#zeroDurTimer = setTimeout(() => {
				this.#zeroDurTimer = null;
				this.#pendingZeroKey = '';
				this.#startFetch(clean, key, 0, 0);
			}, 180);
			return;
		}

		this.#startFetch(clean, key, rawDur, durBucket);
	}
}

let sharedLyrics: MediaLyricsStore | null = null;

export function getMediaLyricsStore(
	worker?: Pick<WorkerRuntimeBridge, 'running' | 'call'> | null
): MediaLyricsStore {
	if (!sharedLyrics) {
		sharedLyrics = new MediaLyricsStore();
	}
	if (worker !== undefined) {
		sharedLyrics.setWorker(worker);
	}
	return sharedLyrics;
}

export function disposeMediaLyricsStore(): void {
	sharedLyrics?.dispose();
	sharedLyrics = null;
	disposeLyricsHttpSession();
}
