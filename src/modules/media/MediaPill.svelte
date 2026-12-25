<script lang="ts">
	/**
	 * Clean High-Real-Estate Media Bar Pill (`src/modules/media/MediaPill.svelte`).
	 */
	import { untrack } from 'svelte';
	import type { AudioContract, MediaContract, SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import { clipboard } from '#sys/desktop';
	import {
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		dismissPopover,
		MatIcon,
		PillPopover,
		truncate,
		useCapability,
		useConfigRev,
		type CapabilityHostLike,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { swipe } from '#ui/gestures';
	import { setup, SignalScope } from '#ui/surface';
	import { extractArtAccent } from './art-accent.ts';
	import BarLyricLine from './BarLyricLine.svelte';
	import { normalizeTrackQuery } from './lyrics.ts';
	import MediaVisualizer from './MediaVisualizer.svelte';
	import { getCavaSpectrumStream } from './cava-stream.svelte.ts';
	import {
		getMediaContext,
		isLyricsEngineEnabled,
		isVisualizerEnabled,
		nextLoopStatus,
		resolveShowBarLyrics,
		type MediaConfig
	} from './index.ts';
	import { getMediaLyricsStore } from './lyrics-state.svelte.ts';
	import MediaPanel from './MediaPanel.svelte';

	let {
		ctx,
		host,
		config,
		active = false,
		popoverPosition = 'bottom',
		artSize = 18,
		artRadius = 4,
		fillHeight = false,
		onOpenPanel,
		onTogglePanel,
		onPopoverOpenChange
	}: {
		ctx?: ModuleContext<MediaConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<MediaConfig>;
		active?: boolean;
		popoverPosition?: 'top' | 'bottom' | 'left' | 'right';
		artSize?: number;
		artRadius?: number;
		fillHeight?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		onPopoverOpenChange?: (open: boolean) => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getMediaContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const mergedConfig = $derived.by<MediaConfig>(() => {
		void cfgRev.value;
		return { visualizer: true, ...(resolvedCtx?.config ?? {}), ...(config ?? {}) };
	});
	const delegateToggle = $derived(onTogglePanel ?? onOpenPanel);

	const mediaCap = useCapability<MediaContract>(() => resolvedCtx, () => host, 'media');
	const audioCap = useCapability<AudioContract>(() => resolvedCtx, () => host, 'audio');
	const sessionCap = useCapability<SessionContract>(() => resolvedCtx, () => host, 'session');
	const media = $derived(mediaCap.value);
	const audio = $derived(audioCap.value);
	const session = $derived(sessionCap.value);

	const lyrics = getMediaLyricsStore();
	const cava = getCavaSpectrumStream();

	let popOpen = $state(false);
	let visHover = $state(false);
	let pillMapped = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;
	const isPanelOpen = $derived(Boolean(active || popOpen));

	const holdId = `media-pill:${Math.random().toString(36).slice(2, 8)}`;
	$effect(() => {
		const held = isPanelOpen;
		onPopoverOpenChange?.(held);
		resolvedCtx?.emit?.('media:hold', { id: holdId, held });
		return () => {
			if (held) resolvedCtx?.emit?.('media:hold', { id: holdId, held: false });
		};
	});

	let scrollAccumPx = 0;
	let scrollAccumWheel = 0;
	let lastScrollAt = 0;

	function handlePillScroll(e: { deltaY: number; unit?: unknown; preventDefault(): void }): boolean {
		if (!audio || e.deltaY === 0) return false;
		const now = Date.now();
		if (now - lastScrollAt > 260) {
			scrollAccumPx = 0;
			scrollAccumWheel = 0;
		}
		lastScrollAt = now;
		const isPixel = e.unit === 1 || (e.unit !== 0 && Math.abs(e.deltaY) > 3);
		let steps = 0;
		if (isPixel) {
			scrollAccumPx += e.deltaY;
			if (Math.abs(scrollAccumPx) >= 36) {
				steps = Math.trunc(scrollAccumPx / 36);
				scrollAccumPx -= steps * 36;
			}
		} else {
			scrollAccumWheel += e.deltaY;
			if (Math.abs(scrollAccumWheel) >= 0.95) {
				steps = Math.trunc(scrollAccumWheel / 0.95);
				scrollAccumWheel -= steps * 0.95;
			}
		}
		if (steps !== 0) void audio.adjustVolume(-5 * Math.max(-3, Math.min(3, steps)));
		e.preventDefault();
		return true;
	}

	const attachPill = setup((widget: any) => {
		const scope = new SignalScope();
		pillMapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => (pillMapped = true));
		scope.connect(widget, 'unmap', () => (pillMapped = false));
		return () => {
			scope.dispose();
			pillMapped = false;
		};
	});

	const isActive = $derived(Boolean(media?.activePlayer));
	const isPaused = $derived(Boolean(session?.dpmsOff || session?.locked));
	const clean = $derived(
		normalizeTrackQuery({
			title: media?.title ?? '',
			artist: media?.artist ?? '',
			album: media?.album ?? ''
		})
	);
	const accentRgb = $derived<[number, number, number]>(extractArtAccent(media?.artLocalPath ?? null).rgb);
	const playerIdentity = $derived(media?.activePlayer?.identity || 'Media Player');
	const summary = $derived(
		clean.title && clean.artist
			? `${truncate(clean.title, 22)} · ${truncate(clean.artist, 15)}`
			: truncate(clean.title || clean.artist || playerIdentity, 30)
	);

	const showLiveVisualizer = $derived(Boolean(isVisualizerEnabled(mergedConfig) && cava.available && isActive && media?.playing));
	const shouldAcquireCava = $derived(Boolean(showLiveVisualizer && !isPaused && pillMapped));
	$effect(() => {
		if (!shouldAcquireCava) return;
		return untrack(() => cava.acquire());
	});

	const lyricsEnabled = $derived(isLyricsEngineEnabled(mergedConfig) && lyrics.engineEnabled);
	const barLyricsPref = $derived(resolveShowBarLyrics(mergedConfig));
	const wantsBarLyrics = $derived(
		barLyricsPref !== false && Boolean(barLyricsPref === true || lyrics.barLyricsEnabled || lyrics.lyricsOpen)
	);
	const showBarLyric = $derived(
		Boolean(isActive && lyricsEnabled && barLyricsPref !== false && wantsBarLyrics && lyrics.synced && media?.playing)
	);

	$effect(() => {
		if (!isActive || !media || !lyricsEnabled || !(wantsBarLyrics || lyrics.lyricsOpen) || isPaused) return;
		const track = { title: media.title, artist: media.artist, album: media.album, durationSec: media.durationSec };
		untrack(() => lyrics.ensureLoaded(track));
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!media || !isActive) return [];
		return [
			{ id: 'hdr', label: truncate(playerIdentity, 22), section: true },
			{ id: 'play', label: media.playing ? 'Pause' : 'Play', icon: media.playing ? 'pause' : 'play_arrow', action: () => void media.playPause() },
			{ id: 'next', label: 'Next Track', icon: 'skip_next', disabled: !media.canNext, action: () => void media.next() },
			{ id: 'prev', label: 'Previous Track', icon: 'skip_previous', disabled: !media.canPrev, action: () => void media.prev() },
			{ id: 'sep1', label: '', separator: true },
			...(lyricsEnabled
				? [
						{
							id: 'bar-lyr',
							label: wantsBarLyrics ? 'Bar: Show Title & Artist' : 'Bar: Show Live Lyrics',
							icon: wantsBarLyrics ? 'title' : 'lyrics',
							checked: wantsBarLyrics,
							action: () => lyrics.setLyricsOpen(!wantsBarLyrics)
						} satisfies ContextMenuItem
					]
				: []),
			...(media.canShuffle && media.setShuffle
				? [
						{
							id: 'shuffle',
							label: 'Shuffle',
							icon: 'shuffle',
							checked: media.shuffle,
							action: () => void media.setShuffle?.(!media.shuffle)
						} satisfies ContextMenuItem
					]
				: []),
			...(media.canLoop && media.setLoopStatus
				? [
						{
							id: 'loop',
							label: `Repeat: ${media.loopStatus}`,
							icon: media.loopStatus === 'Track' ? 'repeat_one' : 'repeat',
							checked: media.loopStatus !== 'None',
							action: () => void media.setLoopStatus?.(nextLoopStatus(media.loopStatus))
						} satisfies ContextMenuItem
					]
				: []),
			{ id: 'sep2', label: '', separator: true },
			{
				id: 'copy',
				label: 'Copy Track Info',
				icon: 'content_copy',
				action: () => clipboard.writeText([clean.title, clean.artist, clean.album].filter(Boolean).join(' — ') || playerIdentity)
			}
		];
	});

	const closePopover = () => dismissPopover(popoverWidget, () => (popOpen = false));
	function openPanelOrPopover() {
		if (delegateToggle) delegateToggle();
		else if (popOpen && popoverWidget) dismissPopover(popoverWidget);
		else popOpen = true;
	}
</script>

{#if media && isActive}
	<box
		{@attach attachPill}
		class="shell-pill media-pill media-applet-pill"
		class:open={isPanelOpen}
		class:active={isPanelOpen}
		class:paused={!media.playing}
		spacing={fillHeight ? 6 : 4}
		hexpand={false}
		vexpand={fillHeight}
		valign={fillHeight ? 'fill' : 'center'}
		{@attach swipe({
			minVelocity: 160,
			onSwipe: (ev) => {
				if (ev.direction === 'left' && media.canNext) void media.next();
				else if (ev.direction === 'right' && media.canPrev) void media.prev();
			}
		})}
		onscroll={handlePillScroll}
	>
		<PillPopover
			bind:open={popOpen}
			position={popoverPosition}
			class="media-popover media-applet-popover"
			onbind={(w) => (popoverWidget = w)}
		>
			<MediaPanel ctx={resolvedCtx} {host} {config} presentation="popover" active onClose={closePopover} />
		</PillPopover>

		<button
			class="media-pill-main-btn"
			vexpand={fillHeight}
			valign={fillHeight ? 'fill' : 'center'}
			focusable
			cursor="pointer"
			aria-label={`${media.playing ? 'Playing' : 'Paused'}: ${clean.title || playerIdentity}${clean.artist ? ` by ${clean.artist}` : ''}, open media player`}
			aria-expanded={isPanelOpen}
			aria-haspopup={true}
			tooltip={isPanelOpen ? undefined : `${clean.title || playerIdentity}${clean.artist ? ` — ${clean.artist}` : ''} · Click: Player · Middle-click: Play/Pause · Swipe: Prev/Next`}
			{@attach contextMenuTrigger(() => ctxMenu)}
			onpointerup={(e: { button: number; stopPropagation(): void }) => {
				if (e.button === 1 && media) {
					e.stopPropagation();
					void media.playPause();
				}
			}}
			onclick={openPanelOrPopover}
		>
			<ContextMenu label="Media player actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />
			<box
				class="media-info-strip"
				spacing={fillHeight ? 9 : 7}
				valign="center"
			>
				<box class="media-pill-art-wrap" valign="center">
					{#if media.artLocalPath}
						<CoverImage file={media.artLocalPath} width={artSize} height={artSize} radius={artRadius} />
					{:else}
						<box
							class="media-pill-art-fallback"
							width-request={artSize}
							height-request={artSize}
							halign="center"
							valign="center"
						>
							<MatIcon name="music_note" size={Math.max(14, Math.round(artSize * 0.56))} class="shell-primary-icon" />
						</box>
					{/if}
				</box>

				{#if showBarLyric}
					<BarLyricLine
						groups={lyrics.groups}
						playing={media.playing}
						paused={isPaused}
						rate={media.rate ?? 1}
						fontSizePx={fillHeight ? 13 : 12.5}
						maxWidth={fillHeight ? 228 : 210}
						height={fillHeight ? 24 : 22}
						{accentRgb}
						fallbackText={summary}
						getTime={() => (media ? media.positionSec : 0)}
					/>
				{:else if fillHeight}
					<box class="media-pill-stack" orientation="vertical" valign="center" spacing={1}>
						<label class="media-pill-title" xalign={0} ellipsize="end" max-width-chars={24}>{clean.title || playerIdentity}</label>
						{#if clean.artist}
							<label class="media-pill-artist" xalign={0} ellipsize="end" max-width-chars={26}>{clean.artist}</label>
						{/if}
					</box>
				{:else}
					<label class="media-summary media-pill-summary" ellipsize="end" max-width-chars={30}>{summary}</label>
				{/if}
			</box>
		</button>

		<button
			class="media-bar-action-btn"
			class:compact={!fillHeight}
			class:vis={showLiveVisualizer}
			class:playing={!showLiveVisualizer && media.playing}
			valign="center"
			focusable
			cursor="pointer"
			aria-label={media.playing ? 'Pause playback' : 'Resume playback'}
			aria-pressed={media.playing}
			tooltip={showLiveVisualizer ? 'Pause playback' : media.playing ? 'Pause' : 'Play'}
			onpointerenter={() => (visHover = true)}
			onpointerleave={() => (visHover = false)}
			onclick={() => void media.playPause()}
		>
			{#if showLiveVisualizer && !visHover}
				<MediaVisualizer playing={media.playing} paused={isPaused} levels={cava.levels} barCount={6} width={22} height={15} {accentRgb} />
			{:else}
				<MatIcon name={media.playing ? 'pause' : 'play_arrow'} size={15} filled />
			{/if}
		</button>
	</box>
{/if}
