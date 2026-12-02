/**
 * Uniform Media Player Applet Module (`src/modules/applets/media/index.ts`).
 *
 * - Requires `'media'`, enhances `'audio'` and `'session'`.
 * - IPC commands: `play-pause`, `next`, `prev`, `status` (plus convenience `'mpris'` IPC alias).
 * - ZERO import-time side effects.
 */

import type { MediaContract, MediaLoopStatus } from '#modules/mpris/types';
import type { ModuleBehavior, ModuleContext } from '#host';
import { disposeCavaSpectrumStream } from './cava-stream.svelte.ts';
import { disposeMediaLyricsStore, getMediaLyricsStore } from './lyrics-state.svelte.ts';

export interface MediaConfig {
	/** Set `visualizer #false` in config.kdl to disable the CAVA audio visualizer (falls back to a play/pause button). */
	visualizer?: boolean;
	showVisualizer?: boolean;
	'show-visualizer'?: boolean;
	showBarLyrics?: boolean;
	/** Set `lyrics #false` in config.kdl to completely disable the lyrics engine, fetching, and UI. */
	lyrics?: boolean;
	lyricsEnabled?: boolean;
	'lyrics-enabled'?: boolean;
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

export const mediaModule: ModuleBehavior<MediaConfig> = {
	surfaces: {
		pill: () => import('./MediaPill.svelte').then((m) => m.default),
		tile: () => import('./MediaTile.svelte').then((m) => m.default),
		panel: () => import('./MediaPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	start(ctx) {
		activeCtx = ctx;
		const store = getMediaLyricsStore();
		store.setEngineEnabled(isLyricsEngineEnabled(ctx.config));
		if (store.engineEnabled) {
			store.initPrefs();
		}
		ctx.scope.add(() => {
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
		ctx.registerIpc?.(
			{
				...handlers,
				playPause: () => handlers['play-pause']()
			},
			'mpris'
		);
		return handlers;
	}
};

export default mediaModule;
