<script lang="ts">
	/**
	 * Clean High-Real-Estate Media Bar Pill (`src/modules/media/MediaPill.svelte`).
	 *
	 * - Removes inline prev/play/next clutter so lyrics and track titles have generous breathing room.
	 * - Places the real CAVA FFT visualizer at the END of the pill (disablable via `media { visualizer #false }`
	 *   or automatically replaced with a compact Play/Pause button when `cava` is not installed).
	 * - When lyrics are enabled in the Media popover, switches the pill from title-artist to live synced lyrics.
	 * - Middle-click: Play/Pause · Swipe left/right: Next/Prev · Scroll: Volume · Right-click: Full menu.
	 */
	import { untrack } from 'svelte';
	import type { AudioContract } from './deps.types.ts';
	import type { MediaContract } from './deps.types.ts';
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import { clipboard } from '#sys/desktop';
	import {
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		MatIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { swipe } from '#ui/gestures';
	import { animatePopover } from '#ui/motion';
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
		onOpenPanel,
		onTogglePanel
	}: {
		ctx?: ModuleContext<MediaConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<MediaConfig>;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
	} = $props();

	let cfgRev = $state(0);
	const resolvedCtx = $derived(ctx ?? getMediaContext());
	const mergedConfig = $derived.by<MediaConfig>(() => {
		void cfgRev;
		return {
			visualizer: true,
			...(resolvedCtx?.config ?? {}),
			...(config ?? {})
		};
	});

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		return c.on('host:setting-changed', (ev: any) => {
			if (ev?.moduleId === 'media') cfgRev++;
		});
	});
	const delegateToggle = $derived(onTogglePanel ?? onOpenPanel);
	const media = $derived<MediaContract | undefined>(
		resolvedCtx?.useOptional<MediaContract>('media') ?? host?.registry?.useOptional<MediaContract>('media')
	);
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);

	const lyrics = getMediaLyricsStore();
	const cava = getCavaSpectrumStream();

	let popOpen = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;
	const isPanelOpen = $derived(Boolean(active || popOpen));

	// Track monotonic position anchor for smooth 0-timer interpolation
	let posAnchorSec = 0;
	let posAnchorTimeMs = Date.now();
	$effect(() => {
		void media?.playing;
		void media?.rate;
		void media?.activePlayer?.busName;
		posAnchorSec = media?.positionSec ?? 0;
		posAnchorTimeMs = Date.now();
	});

	function getLivePositionSec(): number {
		if (!media) return 0;
		if (!media.playing || isPaused) return media.positionSec;
		const elapsed = (Date.now() - posAnchorTimeMs) / 1000;
		const rate = Math.max(0.25, media.rate ?? 1);
		const next = posAnchorSec + Math.max(0, elapsed) * rate;
		return media.durationSec > 0 ? Math.min(media.durationSec, next) : next;
	}

	const isActive = $derived(Boolean(media?.activePlayer));
	const isPaused = $derived(Boolean(session?.dpmsOff || session?.locked));
	let pillMapped = $state(false);
	const attachPill = setup((widget: any) => {
		const scope = new SignalScope();
		pillMapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => {
			pillMapped = true;
		});
		scope.connect(widget, 'unmap', () => {
			pillMapped = false;
		});
		return () => {
			scope.dispose();
			pillMapped = false;
		};
	});
	const clean = $derived(
		normalizeTrackQuery({
			title: media?.title ?? '',
			artist: media?.artist ?? '',
			album: media?.album ?? ''
		})
	);
	const accent = $derived(extractArtAccent(media?.artLocalPath ?? null));
	const accentRgb = $derived<[number, number, number]>(accent.rgb);
	const playerIdentity = $derived(media?.activePlayer?.identity || 'Media Player');

	// Wider real estate now that inline transport buttons are removed from the pill
	const summary = $derived(
		clean.title && clean.artist
			? `${truncate(clean.title, 22)} · ${truncate(clean.artist, 15)}`
			: truncate(clean.title || clean.artist || playerIdentity, 30)
	);

	// Use real CAVA spectrum ONLY when enabled in config AND `cava` binary is installed
	const showCavaVisualizer = $derived(isVisualizerEnabled(mergedConfig) && cava.available);
	const showLiveVisualizer = $derived(Boolean(showCavaVisualizer && isActive && media?.playing));
	const shouldAcquireCava = $derived(Boolean(showLiveVisualizer && !isPaused && pillMapped));

	// Ref-counted acquisition: stops `cava` immediately when 0 mapped/playing/unlocked visualizers need it
	$effect(() => {
		if (!shouldAcquireCava) return;
		return untrack(() => cava.acquire());
	});

	const lyricsEnabled = $derived(isLyricsEngineEnabled(mergedConfig) && lyrics.engineEnabled);
	const barLyricsPref = $derived(resolveShowBarLyrics(mergedConfig));
	const wantsBarLyrics = $derived(
		barLyricsPref !== false &&
			Boolean(barLyricsPref === true || lyrics.barLyricsEnabled || lyrics.lyricsOpen)
	);
	const showBarLyric = $derived(
		Boolean(
			isActive &&
				lyricsEnabled &&
				barLyricsPref !== false &&
				wantsBarLyrics &&
				lyrics.synced &&
				media?.playing
		)
	);

	// Load lyrics lazily when lyrics engine & lyrics display are enabled and track changes
	$effect(() => {
		if (!isActive || !media || !lyricsEnabled || !wantsBarLyrics || isPaused) return;
		const track = {
			title: media.title,
			artist: media.artist,
			album: media.album,
			durationSec: media.durationSec
		};
		untrack(() => {
			lyrics.ensureLoaded(track);
		});
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!media || !isActive) return [];
		return [
			{ id: 'hdr', label: truncate(playerIdentity, 22), section: true },
			{
				id: 'play',
				label: media.playing ? 'Pause' : 'Play',
				icon: media.playing ? 'pause' : 'play_arrow',
				action: () => void media.playPause()
			},
			{
				id: 'next',
				label: 'Next Track',
				icon: 'skip_next',
				disabled: !media.canNext,
				action: () => void media.next()
			},
			{
				id: 'prev',
				label: 'Previous Track',
				icon: 'skip_previous',
				disabled: !media.canPrev,
				action: () => void media.prev()
			},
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
			...(media.setShuffle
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
			...(media.setLoopStatus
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
				action: () =>
					clipboard.writeText(
						[clean.title, clean.artist, clean.album].filter(Boolean).join(' — ') || playerIdentity
					)
			}
		];
	});

	function openPanelOrPopover() {
		if (delegateToggle) {
			delegateToggle();
			return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else popOpen = true;
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if media && isActive}
	<!-- Non-clickable outer pill container holding semantic <button>s (ZERO <box onclick>!) -->
	<box
		{@attach attachPill}
		class="shell-pill media-pill media-applet-pill"
		class:open={isPanelOpen}
		class:active={isPanelOpen}
		spacing={4}
		hexpand={false}
		valign="center"
		{@attach swipe({
			minVelocity: 160,
			onSwipe: (ev) => {
				if (ev.direction === 'left' && media.canNext) void media.next();
				else if (ev.direction === 'right' && media.canPrev) void media.prev();
			}
		})}
		onscroll={({ dy }: { dy: number }) => {
			if (!audio) return;
			if (dy < 0) void audio.adjustVolume(5);
			else if (dy > 0) void audio.adjustVolume(-5);
		}}
	>
		{#if popOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover media-popover media-applet-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<MediaPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					active={popOpen}
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<!-- Primary semantic <button>: Cover Art + Wide Title/Live Lyrics (+ CAVA Visualizer at end when enabled) -->
		<button
			class="media-pill-main-btn"
			valign="center"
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
			<box class="media-info-strip" spacing={7} valign="center">
				{#if media.artLocalPath}
					<CoverImage file={media.artLocalPath} width={18} height={18} radius={4} />
				{:else}
					<MatIcon name="music_note" size={15} class="shell-primary-icon" />
				{/if}

				{#if showBarLyric}
					<BarLyricLine
						groups={lyrics.groups}
						playing={media.playing}
						paused={isPaused}
						rate={media.rate ?? 1}
						maxWidth={210}
						{accentRgb}
						fallbackText={summary}
						getTime={getLivePositionSec}
					/>
				{:else}
					<label class="media-summary media-pill-summary" ellipsize="end" max-width-chars={30}>
						{summary}
					</label>
				{/if}
			</box>
		</button>

		<!-- Single unified Play/Pause button: swaps inner content without recreating GTK widgets/controllers -->
		<button
			class={showLiveVisualizer ? 'media-bar-vis-btn' : 'media-bar-play-btn'}
			class:playing={!showLiveVisualizer && media.playing}
			valign="center"
			focusable
			cursor="pointer"
			aria-label={media.playing ? 'Pause playback' : 'Resume playback'}
			aria-pressed={media.playing}
			tooltip={showLiveVisualizer ? 'Pause playback' : media.playing ? 'Pause' : 'Play'}
			onclick={() => void media.playPause()}
		>
			{#if showLiveVisualizer}
				<MediaVisualizer
					playing={media.playing}
					paused={isPaused}
					levels={cava.levels}
					barCount={6}
					width={24}
					height={15}
					{accentRgb}
				/>
			{:else}
				<MatIcon name={media.playing ? 'pause' : 'play_arrow'} size={14} filled />
			{/if}
		</button>
	</box>
{/if}
