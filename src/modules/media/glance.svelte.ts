/**
 * Media Glance & Visibility Lifecycle (`src/modules/media/glance.svelte.ts`).
 *
 * Owns whether the media pill/glance is worth showing right now:
 * - active player is playing
 * - playback paused within `MEDIA_PAUSE_GRACE_MS` (so the user can hit play again)
 * - any host is actively holding it open (e.g. popover open via `media:hold`)
 */
import { untrack } from 'svelte';
import { registerGlance } from '#ui';
import type { ModuleContext } from '#host';
import type { MediaContract } from './deps.types.ts';

const MEDIA_PAUSE_GRACE_MS = 18_000;

export function startMediaGlance(ctx: ModuleContext): () => void {
	let pauseGrace = $state(false);
	let holdCount = $state(0);
	const holds = new Set<string>();
	let wasPlaying = false;
	let timer: ReturnType<typeof setTimeout> | null = null;

	function clearTimer(): void {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	}

	const offHold = ctx.on('media:hold', (payload: unknown) => {
		if (!payload || typeof payload !== 'object') return;
		const { id, held } = payload as { id?: unknown; held?: unknown };
		const key = typeof id === 'string' && id.trim() ? id.trim() : 'default';
		if (held) holds.add(key);
		else holds.delete(key);
		holdCount = holds.size;
	});

	const stopRoot = $effect.root(() => {
		$effect(() => {
			const media = ctx.useOptional<MediaContract>('media');
			const active = Boolean(media?.activePlayer);
			const playing = Boolean(media?.playing);
			const held = holdCount > 0;
			untrack(() => {
				if (!active) {
					clearTimer();
					wasPlaying = false;
					pauseGrace = false;
				} else if (playing || held) {
					clearTimer();
					if (playing) wasPlaying = true;
					pauseGrace = false;
				} else if (wasPlaying && timer === null) {
					pauseGrace = true;
					timer = setTimeout(() => {
						timer = null;
						pauseGrace = false;
						wasPlaying = false;
					}, MEDIA_PAUSE_GRACE_MS);
				}
			});
		});
	});

	const stopGlance = registerGlance('media', {
		glance: () => {
			const media = ctx.useOptional<MediaContract>('media');
			if (!media?.activePlayer) return { icon: 'music_note', available: false };
			const available = Boolean(media.playing || holdCount > 0 || pauseGrace);
			const title = media.title || media.activePlayer.identity || 'Media';
			const artist = media.artist || '';
			return {
				icon: media.playing ? 'pause' : 'play_arrow',
				label: title,
				sublabel: artist || undefined,
				active: media.playing,
				available,
				preferStrip: true,
				tooltip: artist ? `${title} — ${artist}` : title,
				primary: () => void media.playPause(),
				secondary: () => void media.next()
			};
		},
		actions: () => {
			const media = ctx.useOptional<MediaContract>('media');
			if (!media?.activePlayer) return [];
			return [
				{
					id: 'play-pause',
					icon: media.playing ? 'pause' : 'play_arrow',
					label: media.playing ? 'Pause' : 'Play',
					run: () => void media.playPause()
				},
				{
					id: 'next',
					icon: 'skip_next',
					label: 'Next track',
					run: () => void media.next()
				},
				{
					id: 'prev',
					icon: 'skip_previous',
					label: 'Previous track',
					run: () => void media.prev()
				}
			];
		}
	});

	return () => {
		clearTimer();
		offHold();
		stopRoot();
		stopGlance();
	};
}
