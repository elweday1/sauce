/**
 * Uniform Media Player Applet Module (`src/modules/media/index.ts`).
 *
 * - Requires `'media'`, enhances `'audio'` and `'session'`.
 * - IPC commands: `play-pause`, `next`, `prev`, `status` (plus convenience `'mpris'` IPC alias).
 * - ZERO import-time side effects.
 */

import type { MediaContract, MediaLoopStatus } from './deps.types.ts';
import {
	defineSettings,
	owned,
	type IpcActionMetaMap,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { mprisModule } from './mpris-provider.svelte.ts';
import { disposeCavaSpectrumStream } from './cava-stream.svelte.ts';
import { disposeMediaLyricsStore, getMediaLyricsStore } from './lyrics-state.svelte.ts';

export interface MediaConfig {
	/** Set `visualizer #false` in config.kdl to disable the CAVA audio visualizer (falls back to a play/pause button). */
	visualizer?: boolean;
	showVisualizer?: boolean;
	'show-visualizer'?: boolean;
	showBarLyrics?: boolean;
	'show-bar-lyrics'?: boolean;
	/** Set `lyrics #false` in config.kdl to completely disable the lyrics engine, fetching, and UI. */
	lyrics?: boolean;
	lyricsEnabled?: boolean;
	'lyrics-enabled'?: boolean;
}

export function resolveShowBarLyrics(cfg?: Partial<MediaConfig> | null): boolean | undefined {
	if (!cfg) return undefined;
	if (typeof cfg.showBarLyrics === 'boolean') return cfg.showBarLyrics;
	if (typeof cfg['show-bar-lyrics'] === 'boolean') return cfg['show-bar-lyrics'];
	return undefined;
}

export function isVisualizerEnabled(cfg?: Partial<MediaConfig> | null): boolean {
	if (!cfg) return true;
	if (typeof cfg.visualizer === 'boolean') return cfg.visualizer;
	if (typeof cfg.showVisualizer === 'boolean') return cfg.showVisualizer;
	if (typeof cfg['show-visualizer'] === 'boolean') return cfg['show-visualizer'];
	return true;
}

export function isLyricsEngineEnabled(cfg?: Partial<MediaConfig> | null): boolean {
	if (!cfg) return true;
	if (typeof cfg.lyrics === 'boolean') return cfg.lyrics;
	if (typeof cfg.lyricsEnabled === 'boolean') return cfg.lyricsEnabled;
	if (typeof cfg['lyrics-enabled'] === 'boolean') return cfg['lyrics-enabled'];
	return true;
}

let activeCtx: ModuleContext<MediaConfig> | null = null;

export function getMediaContext(): ModuleContext<MediaConfig> | null {
	return activeCtx;
}

export function formatMediaDuration(seconds: number): string {
	const clamped = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
	const h = Math.floor(clamped / 3600);
	const m = Math.floor((clamped % 3600) / 60);
	const s = clamped % 60;
	const ss = s < 10 ? `0${s}` : `${s}`;
	if (h > 0) {
		const mm = m < 10 ? `0${m}` : `${m}`;
		return `${h}:${mm}:${ss}`;
	}
	return `${m}:${ss}`;
}

export function nextLoopStatus(current: MediaLoopStatus): MediaLoopStatus {
	if (current === 'None') return 'Playlist';
	if (current === 'Playlist') return 'Track';
	return 'None';
}

function buildMediaStatus(media: MediaContract) {
	return {
		active: Boolean(media.activePlayer),
		player: media.activePlayer?.identity ?? null,
		busName: media.activePlayer?.busName ?? null,
		playing: media.playing,
		title: media.title,
		artist: media.artist,
		album: media.album,
		positionSec: media.positionSec,
		durationSec: media.durationSec,
		shuffle: media.shuffle,
		loopStatus: media.loopStatus,
		playersCount: media.players.length
	};
}

const MEDIA_IPC_META: IpcActionMetaMap = {
	'play-pause': {
		label: 'Play / Pause Media',
		description: 'Toggle playback on the active media player',
		bindable: true,
		phrases: ['play pause', 'toggle playback', 'pause media', 'resume music']
	},
	next: {
		label: 'Next Track',
		description: 'Skip to the next media track',
		bindable: true,
		phrases: ['next track', 'skip song']
	},
	prev: {
		label: 'Previous Track',
		description: 'Return to the previous media track',
		bindable: true,
		phrases: ['previous track', 'prev song']
	},
	status: {
		label: 'Media Status',
		description: 'Report active player, track metadata, and playback position',
		bindable: false
	}
};

const MPRIS_IPC_META: IpcActionMetaMap = {
	...MEDIA_IPC_META,
	playPause: {
		label: 'Play / Pause Media',
		description: 'Alias for play-pause on the active MPRIS player',
		bindable: false
	}
};

export const mediaModule: ModuleBehavior<MediaConfig> = {
	surfaces: {
		pill: () => import('./MediaPill.svelte').then((m) => m.default),
		tile: () => import('./MediaTile.svelte').then((m) => m.default),
		panel: () => import('./MediaPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'media',
		page: 'workspace/media',
		pages: [
			{
				id: 'workspace/media',
				category: 'workspace',
				label: 'Media & Lyrics',
				description: 'CAVA audio spectrum visualizer, synchronized lyrics, and bar playback pill',
				icon: 'music_note',
				order: 35
			}
		],
		groups: [
			{
				id: 'media-display',
				page: 'workspace/media',
				title: 'Playback & Visualizer',
				order: 10,
				fields: [
					owned.toggle('visualizer', true, {
						label: 'Audio Spectrum Visualizer (CAVA)',
						description: 'Show live frequency bars in the media player and bar pill',
						icon: 'graphic_eq',
						keywords: ['media', 'cava', 'visualizer', 'spectrum', 'music']
					}),
					owned.toggle('lyrics', true, {
						label: 'Synchronized Lyrics Engine',
						description: 'Fetch and display time-synced lyrics for playing tracks',
						icon: 'lyrics',
						keywords: ['media', 'lyrics', 'music', 'karaoke', 'synced']
					}),
					owned.toggle('showBarLyrics', false, {
						label: 'Show Active Lyric Line in Bar',
						description: 'Display the current lyric line inside the status bar media pill',
						icon: 'subtitles',
						keywords: ['media', 'lyrics', 'bar', 'pill']
					})
				]
			}
		]
	}),
	async start(ctx) {
		activeCtx = ctx;
		const stopMpris = await mprisModule.start?.(ctx as unknown as ModuleContext);
		const store = getMediaLyricsStore(ctx.worker ?? null);
		store.setEngineEnabled(isLyricsEngineEnabled(ctx.config));
		if (store.engineEnabled) {
			store.initPrefs();
		}
		const offSetting = ctx.on('host:setting-changed', (ev) => {
			if (ev?.moduleId !== 'media') return;
			const nextLyrics = isLyricsEngineEnabled(ctx.config);
			store.setEngineEnabled(nextLyrics);
			if (nextLyrics) {
				store.initPrefs();
			}
		});
		ctx.scope.add(() => {
			offSetting();
			if (typeof stopMpris === 'function') void stopMpris();
			if (activeCtx === ctx) activeCtx = null;
			disposeCavaSpectrumStream();
			disposeMediaLyricsStore();
		});
	},
	ipc(ctx) {
		const getMedia = () => ctx.use<MediaContract>('media');
		const handlers = {
			async 'play-pause'() {
				const media = getMedia();
				await media.playPause();
				return buildMediaStatus(media);
			},
			async next() {
				const media = getMedia();
				await media.next();
				return buildMediaStatus(media);
			},
			async prev() {
				const media = getMedia();
				await media.prev();
				return buildMediaStatus(media);
			},
			status() {
				return buildMediaStatus(getMedia());
			}
		};
		if (typeof ctx?.registerIpc === 'function') {
			ctx.registerIpc(handlers, ctx?.id || 'media', MEDIA_IPC_META);
			ctx.registerIpc(
				{
					...handlers,
					playPause: () => handlers['play-pause']()
				},
				'mpris',
				MPRIS_IPC_META
			);
			return {};
		}
		return handlers;
	}
};

export default mediaModule;
