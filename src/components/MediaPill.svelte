<script lang="ts">
	import { animatePopover, copyToClipboard, setup } from 'svelte-gjs';
	import { middleClick, horizontalSwipe } from '../lib/gestures.js';
	import {
		AdvancedMediaPlayer,
		BarLyricLine,
		ContextMenu,
		CoverImage,
		MatIcon,
		MediaVisualizer,
		extractArtAccent,
		normalizeTrackQuery,
		shouldAutoOpen,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '../shell/index.js';
	import { media } from '../services/media.svelte.ts';
	import { lyrics } from '../services/lyrics.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';
	import { control } from '../services/control.svelte.ts';
	import type { GtkPopoverLike } from '../lib/gtk-types.js';

	let ctxMenu: ContextMenuApi | null = null;
	let popoverWidget: GtkPopoverLike | null = null;

	const m = $derived(media.current);
	const clean = $derived(normalizeTrackQuery({ title: m.title, artist: m.artist, album: m.album }));
	const accent = $derived(extractArtAccent(m.artPath));
	const accentRgb = $derived<[number, number, number]>([accent.r, accent.g, accent.b]);
	const summary = $derived(
		clean.title && clean.artist
			? `${truncate(clean.title, 15)} · ${truncate(clean.artist, 11)}`
			: truncate(clean.title || clean.artist || m.player, 20)
	);

	// Show live karaoke lyric ticker in the top bar when synced lyrics are active & enabled
	const showBarLyric = $derived(
		m.active && lyrics.barLyricsEnabled && lyrics.synced && (m.playing || m.isDemo)
	);

	// Keep lyrics fetched whenever a track is active and bar lyrics are enabled
	$effect(() => {
		void m.active;
		void m.title;
		void m.artist;
		void lyrics.barLyricsEnabled;
		lyrics.ensureLoaded();
	});

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: truncate(m.player || 'Media Player', 22), section: true },
		{
			id: 'play',
			label: m.playing ? 'Pause' : 'Play',
			icon: m.playing ? 'pause' : 'play_arrow',
			action: () => media.playPause()
		},
		{ id: 'next', label: 'Next Track', icon: 'skip_next', action: () => media.next() },
		{ id: 'prev', label: 'Previous Track', icon: 'skip_previous', action: () => media.previous() },
		{ id: 'sep1', label: '', separator: true },
		{ id: 'hdr-lyr', label: 'Bar & Lyrics', section: true },
		{
			id: 'bar-lyr',
			label: lyrics.barLyricsEnabled
				? 'Bar: Show Title & Artist'
				: 'Bar: Show Live Lyrics',
			icon: lyrics.barLyricsEnabled ? 'title' : 'subtitles',
			checked: lyrics.barLyricsEnabled,
			action: () => lyrics.toggleBarLyrics()
		},
		{
			id: 'pop-lyr',
			label: lyrics.lyricsOpen ? 'Collapse Lyrics in Player' : 'Expand Lyrics in Player',
			icon: 'lyrics',
			checked: lyrics.lyricsOpen,
			action: () => lyrics.toggleLyricsOpen()
		},
		{
			id: 'pin',
			label: m.pinnedPlayer === m.player ? 'Unpin Player' : `Pin ${truncate(m.player, 14)}`,
			icon: 'push_pin',
			checked: Boolean(m.player && m.pinnedPlayer === m.player),
			action: () => m.player && media.togglePinPlayer(m.player)
		},
		{ id: 'sep2', label: '', separator: true },
		{
			id: 'shuf',
			label: 'Shuffle',
			icon: 'shuffle',
			checked: m.shuffle,
			action: () => media.toggleShuffle()
		},
		{
			id: 'loop',
			label: `Loop: ${m.loop}`,
			icon: m.loop === 'Track' ? 'repeat_one' : 'repeat',
			checked: m.loop !== 'None',
			action: () => media.cycleLoop()
		},
		{
			id: 'copy',
			label: 'Copy Track Info',
			icon: 'content_copy',
			action: () =>
				copyToClipboard(
					[clean.title, clean.artist, clean.album].filter(Boolean).join(' — ') || m.player
				)
		}
	]);

	let mediaPopOpen = $state(false);
	const autoOpen = shouldAutoOpen('media');

	function toggleMediaPopover() {
		if (!popoverWidget) return;
		if (popoverWidget.get_visible?.()) {
			popoverWidget.popdown?.();
		} else {
			popoverWidget.popup?.();
		}
	}

	const attachAuto = setup((w: GtkPopoverLike) => {
		popoverWidget = w;
		const unregister = popouts.register('media', {
			open: () => { if (!w.get_visible?.()) w.popup?.(); },
			close: () => w.popdown?.(),
			isOpen: () => Boolean(w.get_visible?.())
		});
		const t = autoOpen ? setTimeout(() => w.popup?.(), 600) : null;
		return () => {
			if (popoverWidget === w) popoverWidget = null;
			unregister();
			if (t) clearTimeout(t);
		};
	});
</script>

{#if m.active}
	<box
		{@attach middleClick(() => media.playPause())}
		{@attach horizontalSwipe({ onLeft: () => media.next(), onRight: () => media.previous(), thresholdPx: 36 })}
		class="dms-pill dms-media-pill"
		class:open={mediaPopOpen}
		spacing={4}
		hexpand={false}
		valign="center"
		cursor="pointer"
		tooltip="{clean.title} — {clean.artist} (Click: Player · Middle-click: Play/Pause · Scroll: Volume · Swipe: Track)"
		onclick={toggleMediaPopover}
		onrightclick={() => ctxMenu?.open()}
		onscroll={({ dy }: { dy: number }) => {
			if (dy < 0) control.stepVolume(5);
			else if (dy > 0) control.stepVolume(-5);
		}}
	>
		<ContextMenu items={ctxItems} onbind={(api) => (ctxMenu = api)} />

		<popover
			{@attach animatePopover()}
			{@attach attachAuto}
			autohide={!autoOpen}
			hexpand={false}
			class="dms-popover dms-media-popover"
			position="bottom" has-arrow={false}
			onmap={() => {
				mediaPopOpen = true;
				media.setPopoverOpen(true);
				lyrics.ensureLoaded();
			}}
			onclosed={() => {
				mediaPopOpen = false;
				media.setPopoverOpen(false);
			}}
		>
			{#if mediaPopOpen}
				<AdvancedMediaPlayer />
			{:else}
				<box width-request={324} height-request={168} />
			{/if}
		</popover>

		<box class="media-info-strip" spacing={6} valign="center">
			{#if m.artPath}
				<CoverImage file={m.artPath} width={18} height={18} radius={4} />
			{/if}
			<MediaVisualizer playing={m.playing} {accentRgb} />
			{#if showBarLyric}
				<BarLyricLine
					groups={lyrics.groups}
					playing={m.playing}
					maxWidth={124}
					{accentRgb}
					fallbackText={summary}
					getTime={() => media.getExactPosition()}
				/>
			{:else}
				<label class="media-summary" ellipsize="end" max-width-chars={22}>{summary}</label>
			{/if}
		</box>

		<box class="media-transport-strip" spacing={2} valign="center">
			<button class="dms-bar-nav-btn" valign="center" tooltip="Previous" onclick={() => media.previous()}>
				<MatIcon name="skip_previous" size={14} />
			</button>
			<button
				class="dms-bar-play-btn"
				class:playing={m.playing}
				valign="center"
				tooltip={m.playing ? 'Pause' : 'Play'}
				onclick={() => media.playPause()}
			>
				<MatIcon name={m.playing ? 'pause' : 'play_arrow'} size={14} filled />
			</button>
			<button class="dms-bar-nav-btn" valign="center" tooltip="Next" onclick={() => media.next()}>
				<MatIcon name="skip_next" size={14} />
			</button>
		</box>
	</box>
{/if}