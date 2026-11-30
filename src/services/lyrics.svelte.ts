/**
 * Reactive Synchronized Lyrics Service (Svelte 5 reactive class) wrapping `shell/lib/lyrics.ts`.
 */

import { getGI } from 'svelte-gjs';
import {
	createDemoLyricsResult,
	fetchLyrics,
	findActiveGroupIndex,
	type LyricGroup,
	type LyricsProviderId,
	type LyricsSyncKind
} from '../shell/lib/lyrics.js';
import { readShellState, writeShellState } from '../shell/lib/state-store.js';
import { media } from './media.svelte.ts';

interface LyricsPrefs {
	lyricsOpen: boolean;
	barLyricsEnabled: boolean;
	provider: LyricsProviderId;
}

const DEFAULT_PREFS: LyricsPrefs = {
	lyricsOpen: false,
	barLyricsEnabled: false,
	provider: 'auto'
};

export class LyricsService {
	state = $state<'idle' | 'loading' | 'ready' | 'instrumental' | 'none' | 'error'>('idle');
	groups = $state<LyricGroup[]>([]);
	plainLines = $state<string[]>([]);
	syncKind = $state<LyricsSyncKind>('line');
	source = $state<string>('');
	attributionName = $state<string>('');
	lyricsOpen = $state<boolean>(false);
	barLyricsEnabled = $state<boolean>(false);
	provider = $state<LyricsProviderId>('auto');

	synced = $derived(this.state === 'ready' && this.groups.length > 0);

	#lastFetchedKey = '';
	#fetchSerial = 0;

	constructor() {
		const envForceLyrics = Boolean(getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_MEDIA_LYRICS'));
		const envDemo = Boolean(getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_MEDIA_DEMO'));
		const stored = readShellState<LyricsPrefs>('lyrics_prefs.json', DEFAULT_PREFS);

		this.lyricsOpen = envForceLyrics ? true : Boolean(stored.lyricsOpen);
		this.barLyricsEnabled = stored.barLyricsEnabled ?? true;
		this.provider = stored.provider && stored.provider !== 'sidecar' ? stored.provider : 'auto';

		if (envDemo) {
			const demoRes = createDemoLyricsResult();
			this.state = 'ready';
			this.groups = demoRes.groups;
			this.plainLines = demoRes.plainLines;
			this.syncKind = demoRes.syncKind;
			this.source = demoRes.source;
			this.attributionName = demoRes.attributionName;
		}
	}

	#persistPrefs() {
		writeShellState<LyricsPrefs>('lyrics_prefs.json', {
			lyricsOpen: this.lyricsOpen,
			barLyricsEnabled: this.barLyricsEnabled,
			provider: this.provider
		});
	}

	async #performFetch(force = false): Promise<void> {
		const m = media.current;
		if (!m.active) {
			this.#lastFetchedKey = '';
			this.state = 'idle';
			this.groups = [];
			this.plainLines = [];
			return;
		}

		if (m.isDemo) {
			const res = createDemoLyricsResult();
			this.groups = res.groups;
			this.plainLines = res.plainLines;
			this.syncKind = res.syncKind;
			this.source = this.provider === 'auto' ? 'lyricsplus' : this.provider;
			this.attributionName = this.provider === 'lrclib' ? 'LRCLIB' : 'LyricsPlus';
			this.state = 'ready';
			return;
		}

		const key = `${this.provider}|${m.title}|${m.artist}|${m.album}|${m.lengthSec}|${m.trackUrl}`;
		if (!force && key === this.#lastFetchedKey) return;
		this.#lastFetchedKey = key;

		const token = ++this.#fetchSerial;
		this.state = 'loading';

		try {
			const res = await fetchLyrics(
				{
					title: m.title,
					artist: m.artist,
					album: m.album,
					durationSec: m.lengthSec,
					fileUrl: m.trackUrl,
					embeddedText: m.embeddedLyrics
				},
				this.provider
			);
			if (token !== this.#fetchSerial) return;

			if (!res.found) {
				this.groups = [];
				this.plainLines = [];
				this.source = '';
				this.attributionName = '';
				this.state = 'none';
				return;
			}
			if (res.instrumental) {
				this.groups = [];
				this.plainLines = [];
				this.syncKind = 'instrumental';
				this.source = res.source;
				this.attributionName = res.attributionName;
				this.state = 'instrumental';
				return;
			}
			this.groups = res.groups;
			this.plainLines = res.plainLines;
			this.syncKind = res.syncKind;
			this.source = res.source;
			this.attributionName = res.attributionName;
			this.state = 'ready';
		} catch {
			if (token !== this.#fetchSerial) return;
			this.state = 'error';
		}
	}

	hasActiveLineNow(): boolean {
		if (!this.barLyricsEnabled || this.state !== 'ready' || this.groups.length === 0) return false;
		return findActiveGroupIndex(this.groups, media.getExactPosition()) >= 0;
	}

	ensureLoaded() {
		const m = media.current;
		media.setPositionSyncWanted(m.active && (this.barLyricsEnabled || this.lyricsOpen));
		if (m.active && (this.barLyricsEnabled || this.lyricsOpen)) {
			void this.#performFetch(false);
		}
	}

	toggleLyricsOpen() {
		this.lyricsOpen = !this.lyricsOpen;
		this.#persistPrefs();
		if (this.lyricsOpen) void this.#performFetch(false);
	}

	setLyricsOpen(open: boolean) {
		this.lyricsOpen = open;
		this.#persistPrefs();
		if (open) void this.#performFetch(false);
	}

	toggleBarLyrics() {
		this.barLyricsEnabled = !this.barLyricsEnabled;
		this.#persistPrefs();
		this.ensureLoaded();
	}

	setProvider(p: LyricsProviderId) {
		this.provider = p;
		this.#persistPrefs();
		void this.#performFetch(true);
	}

	retry() {
		void this.#performFetch(true);
	}
}

export const lyrics = new LyricsService();
