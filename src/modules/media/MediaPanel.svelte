<script lang="ts">
	import { POPOVER_WIDTH_COMPACT, popoverMaxBodyHeight } from '#ui/lib/popover-metrics.ts';
	/**
	 * Uniform Full Media Player Panel (`src/modules/media/MediaPanel.svelte`).
	 *
	 * - Clean cover-art tinted player with `#ui/CoverImage`, `MediaSeekbar`, `LyricsView`.
	 * - Lyrics engine is 100% config-disablable (`media { lyrics false }`).
	 * - Single lyrics toggle button in the transport deck — hidden when lyrics are disabled or unavailable
	 *   (zero duplicate buttons, zero empty "No lyrics found" stage, zero 1-line mini teaser when toggled off,
	 *   zero manual source-switcher clutter). Right-click the lyrics toggle for bar lyrics.
	 */
	import { untrack } from 'svelte';
	import type { AudioContract } from './deps.types.ts';
	import type { MediaContract } from './deps.types.ts';
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import { clipboard } from '#sys/desktop';
	import { existsSync } from '#sys/fs';
	import {
		ActionRow,
		CoverImage,
		Slider,
		MatIcon,
		PopoverHeader
	} from '#ui';
	import { scaleDuration } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { extractArtAccent } from './art-accent.ts';
	import { normalizeTrackQuery } from './lyrics.ts';
	import LyricsView from './LyricsView.svelte';
	import MediaSeekbar from './MediaSeekbar.svelte';
	import {
		formatMediaDuration,
		getMediaContext,
		isLyricsEngineEnabled,
		nextLoopStatus,
		type MediaConfig
	} from './index.ts';
	import { getMediaLyricsStore } from './lyrics-state.svelte.ts';

	type SheetId = 'none' | 'players' | 'audio';

	let {
		ctx,
		host,
		config,
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<MediaConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<MediaConfig>;
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	let cfgRev = $state(0);
	const resolvedCtx = $derived(ctx ?? getMediaContext());
	const mergedConfig = $derived.by<MediaConfig>(() => {
		void cfgRev;
		return {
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

	const media = $derived<MediaContract | undefined>(
		resolvedCtx?.useOptional<MediaContract>('media') ?? host?.registry?.useOptional<MediaContract>('media')
	);
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);

	const lyrics = getMediaLyricsStore();
	const lyricsEnabled = $derived(isLyricsEngineEnabled(mergedConfig) && lyrics.engineEnabled);

	let sheet = $state<SheetId>('none');
	let previewSec = $state<number | null>(null);
	let liveTick = $state(0);
	let contentReady = $state(false);
	let panelMapped = $state(false);

	const attachPanelRoot = setup((widget: any) => {
		const scope = new SignalScope();
		panelMapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => {
			panelMapped = true;
		});
		scope.connect(widget, 'unmap', () => {
			panelMapped = false;
		});
		return () => {
			scope.dispose();
			panelMapped = false;
		};
	});

	// Defer heavy lyrics hydration & Pango layout by 1 frame so popover open animation stays 60 fps
	$effect(() => {
		if (!active) {
			contentReady = false;
			return;
		}
		let cancelled = false;
		const t = setTimeout(() => {
			if (!cancelled) contentReady = true;
		}, 16);
		return () => {
			cancelled = true;
			clearTimeout(t);
		};
	});

	// Smooth local position interpolation between provider updates
	let posAnchorSec = 0;
	let posAnchorTimeMs = Date.now();
	$effect(() => {
		if (!active) return;
		void media?.playing;
		void media?.rate;
		void media?.activePlayer?.busName;
		posAnchorSec = media?.positionSec ?? 0;
		posAnchorTimeMs = Date.now();
	});

	const isPaused = $derived(
		Boolean(!active || !panelMapped || session?.dpmsOff || session?.suspended || session?.locked)
	);
	const isActive = $derived(Boolean(media?.activePlayer));
	const isPlaying = $derived(
		Boolean(
			media?.playing &&
				(!media?.activePlayer ||
					!('status' in media.activePlayer) ||
					(media.activePlayer as { status?: string }).status === 'Playing')
		)
	);

	function getLivePositionSec(): number {
		if (!media) return 0;
		if (!isPlaying || isPaused) return media.positionSec;
		const elapsed = (Date.now() - posAnchorTimeMs) / 1000;
		const rate = Math.max(0.25, media.rate ?? 1);
		const next = posAnchorSec + Math.max(0, elapsed) * rate;
		return media.durationSec > 0 ? Math.min(media.durationSec, next) : next;
	}

	// Keep the elapsed timestamp label advancing smoothly at 1 Hz ONLY while visible & playing (0 Hz idle)
	$effect(() => {
		if (
			isPaused ||
			!isActive ||
			!isPlaying ||
			(media?.durationSec ?? 0) <= 0 ||
			sheet !== 'none' ||
			previewSec !== null
		) {
			return;
		}
		const id = setInterval(() => {
			liveTick++;
		}, 1000);
		return () => clearInterval(id);
	});

	// Close sub-sheet gracefully if its backing service/player disappears
	$effect(() => {
		if (sheet === 'audio' && !audio) sheet = 'none';
		else if (sheet === 'players' && (media?.players.length ?? 0) === 0) sheet = 'none';
	});

	const clean = $derived(
		normalizeTrackQuery({
			title: media?.title ?? '',
			artist: media?.artist ?? '',
			album: media?.album ?? ''
		})
	);
	const hasArt = $derived(Boolean(media?.artLocalPath && existsSync(media.artLocalPath)));
	const accent = $derived(hasArt ? extractArtAccent(media?.artLocalPath ?? null) : null);
	const accentRgb = $derived<[number, number, number] | undefined>(accent?.rgb);
	const accentRgb2 = $derived<[number, number, number] | undefined>(
		accent ? [accent.r2, accent.g2, accent.b2] : undefined
	);
	const shownPos = $derived.by(() => {
		void liveTick;
		if (previewSec !== null) return previewSec;
		return getLivePositionSec();
	});

	const cardW = $derived(presentation === 'popover' ? POPOVER_WIDTH_COMPACT : 340);
	const lyricsH = $derived(presentation === 'popover' ? 164 : 196);
	// Only expand lyrics stage when engine is enabled, user toggled it open, AND lyrics actually exist
	const hasFoundLyrics = $derived(lyricsEnabled && lyrics.hasLyrics);
	const showLyrics = $derived(hasFoundLyrics && lyrics.lyricsOpen && sheet === 'none');

	const volIcon = $derived.by(() => {
		if (!audio || audio.muted || audio.volume <= 0) return 'volume_off';
		if (audio.volume < 35) return 'volume_mute';
		if (audio.volume < 70) return 'volume_down';
		return 'volume_up';
	});

	function toggleSheet(target: Exclude<SheetId, 'none'>) {
		sheet = sheet === target ? 'none' : target;
	}

	// Fetch lyrics silently in the background ONLY after 1-frame open settle when lyrics engine is enabled
	$effect(() => {
		if (!active || !contentReady || !isActive || !media || !lyricsEnabled || isPaused) return;
		const track = {
			title: media.title,
			artist: media.artist,
			album: media.album,
			durationSec: media.durationSec
		};
		untrack(() => lyrics.ensureLoaded(track));
	});

	const RATE_STEPS = [0.75, 1, 1.25, 1.5, 2];
	const canAdjustRate = $derived(
		Boolean(media?.setRate && (media.maxRate ?? 1) > (media.minRate ?? 1))
	);
	function cyclePlaybackRate() {
		if (!media?.setRate) return;
		const minR = media.minRate ?? 0.5;
		const maxR = media.maxRate ?? 2;
		const cur = media.rate ?? 1;
		const valid = RATE_STEPS.filter((r) => r >= minR - 0.01 && r <= maxR + 0.01);
		if (valid.length === 0) return;
		const next = valid.find((r) => r > cur + 0.05) ?? valid[0];
		void media.setRate(next);
	}

	function handlePanelKeyDownCapture(e: { key: string; preventDefault(): void }): boolean {
		if (e.key !== 'Escape') return false;
		if (sheet !== 'none') {
			sheet = 'none';
			e.preventDefault();
			return true;
		}
		if (handleClose) {
			handleClose();
			e.preventDefault();
			return true;
		}
		if (handleBack) {
			handleBack();
			e.preventDefault();
			return true;
		}
		return false;
	}
</script>

<box
	{@attach attachPanelRoot}
	onkeydowncapture={handlePanelKeyDownCapture}
	class="media-panel media-panel-{presentation}"
	orientation="vertical"
	spacing={presentation === 'popover' ? 0 : 8}
	width-request={presentation === 'popover' ? cardW : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation === 'standalone'}
	accessible-role="region"
	aria-label="Media Player"
>
	{#if handleBack}
		<PopoverHeader
			title="Media"
			subtitle={media?.activePlayer?.identity || 'No active player'}
			icon="music_note"
			showBack={true}
			onback={handleBack}
		/>
	{/if}

	{#if !media || !isActive}
		<box
			class={presentation === 'popover' ? 'media-empty-state' : 'shell-card media-empty-state'}
			orientation="vertical"
			spacing={8}
			halign="fill"
			valign="center"
			vexpand={presentation !== 'popover'}
		>
			<box class="cc-icon-badge" width-request={42} height-request={42} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name="music_off" size={20} center class="shell-muted" />
			</box>
			<label class="shell-pop-title" halign="center">No Media Playing</label>
			<label class="shell-pop-sub" halign="center">Start playback in Spotify, browser, or any MPRIS player</label>
		</box>
	{:else}
		{#snippet playerBody()}
			{#if sheet === 'none'}
				<!-- TRACK HEADER -->
				<box class="mp-header" spacing={10} valign="center">
					<box
						class="mp-art-thumb"
						width-request={50}
						height-request={50}
						hexpand={false}
						vexpand={false}
						valign="center"
						overflow="hidden"
					>
						{#if hasArt}
							<CoverImage
								file={media.artLocalPath}
								width={50}
								height={50}
								radius={0}
								label={clean.album ? `Album art for ${clean.album}` : 'Track cover art'}
							/>
						{:else}
							<box width-request={50} height-request={50} halign="center" valign="center">
								<MatIcon name="music_note" size={22} center class="shell-muted" />
							</box>
						{/if}
					</box>

					<box orientation="vertical" spacing={2} hexpand valign="center">
						<label xalign={0} class="mp-title" ellipsize="end" width-chars={1} max-width-chars={21}>
							{clean.title || 'Unknown Track'}
						</label>
						<label xalign={0} class="mp-artist" ellipsize="end" width-chars={1} max-width-chars={24}>
							{[clean.artist, clean.album].filter(Boolean).join(' · ') || media.activePlayer?.identity || 'Unknown Artist'}
						</label>
					</box>

					<box spacing={3} valign="center">
						{#if media.canRaise && media.raise}
							<button
								class="mp-hdr-icon-btn"
								width-request={26}
								height-request={26}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-label={`Raise ${media.activePlayer?.identity ?? 'player'} window`}
								tooltip={`Open ${media.activePlayer?.identity ?? 'player'}`}
								onclick={() => void media.raise?.()}
							>
								<MatIcon name="open_in_new" size={14} />
							</button>
						{/if}
						{#if media.players.length > 1}
							<button
								class="mp-hdr-icon-btn"
								width-request={26}
								height-request={26}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-label="Switch media player"
								tooltip={`Switch player (${media.activePlayer?.identity})`}
								onclick={() => toggleSheet('players')}
							>
								<MatIcon name="queue_music" size={15} />
							</button>
						{/if}
						{#if media.canQuit && media.quit}
							<button
								class="mp-hdr-icon-btn"
								width-request={26}
								height-request={26}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-label={`Quit ${media.activePlayer?.identity ?? 'player'}`}
								tooltip={`Quit ${media.activePlayer?.identity ?? 'player'}`}
								onclick={() => void media.quit?.()}
							>
								<MatIcon name="close" size={14} />
							</button>
						{/if}
					</box>
				</box>

				<!-- INTEGRATED SYNCHRONIZED LYRICS VIEW (deferred 1 frame on open, smooth revealer) -->
				<revealer
					reveal-child={showLyrics && contentReady}
					transition-type="slide-down"
					transition-duration={scaleDuration(200)}
				>
					{#if showLyrics && contentReady}
						<box class="mp-lyrics-stage" height-request={lyricsH} hexpand>
							<LyricsView
								status={lyrics.status}
								groups={lyrics.groups}
								plainLines={lyrics.plainLines}
								syncKind={lyrics.syncKind}
								attributionName={lyrics.attributionName}
								playing={isPlaying}
								paused={isPaused}
								canSeek={media.canSeek}
								getTime={getLivePositionSec}
								{accentRgb}
								{accentRgb2}
								onseek={(t) => void media.seek(t)}
							/>
						</box>
					{/if}
				</revealer>

				<!-- PLAYBACK & UTILITY DECK -->
				<box class="mp-deck" orientation="vertical" spacing={10}>
					{#if media.durationSec > 0}
						<box orientation="vertical" spacing={2}>
							<MediaSeekbar
								value={shownPos}
								max={media.durationSec}
								playing={isPlaying}
								paused={isPaused}
								canSeek={media.canSeek}
								{accentRgb}
								getTime={getLivePositionSec}
								onpreview={(s) => (previewSec = s)}
								onseek={(s) => void media.seek(s)}
							/>
							<centerbox margin-start={3} margin-end={3}>
								<label type="start" class="mp-time shell-num">{formatMediaDuration(shownPos)}</label>
								<label type="end" class="mp-time shell-num">{formatMediaDuration(media.durationSec)}</label>
							</centerbox>
						</box>
					{/if}

					<centerbox>
						<box type="start" spacing={2} valign="center">
							{#if audio}
								<button
									class="mp-ghost-btn"
									width-request={30}
									height-request={30}
									focusable
									aria-label={`Volume and audio output, ${audio.muted ? 'muted' : `${audio.volume}%`}`}
									tooltip={`Audio (${audio.muted ? 'Muted' : `${audio.volume}%`})`}
									onclick={() => toggleSheet('audio')}
									onscroll={({ dy }: { dy: number }) => {
										if (dy < 0) void audio.adjustVolume(5);
										else if (dy > 0) void audio.adjustVolume(-5);
									}}
								>
									<MatIcon name={volIcon} size={16} />
								</button>
							{/if}
							{#if media.setShuffle}
								<button
									class="mp-ghost-btn"
									class:on={media.shuffle}
									width-request={28}
									height-request={28}
									focusable
									aria-pressed={media.shuffle}
									aria-label={media.shuffle ? 'Disable shuffle' : 'Enable shuffle'}
									tooltip={`Shuffle: ${media.shuffle ? 'On' : 'Off'}`}
									onclick={() => void media.setShuffle?.(!media.shuffle)}
								>
									<MatIcon name="shuffle" size={15} />
								</button>
							{/if}
						</box>

						<box type="center" spacing={6} valign="center">
							<button
								class="mp-ghost-btn"
								width-request={32}
								height-request={32}
								focusable
								disabled={!media.canPrev}
								aria-label="Previous track"
								tooltip="Previous"
								onclick={() => void media.prev()}
							>
								<MatIcon name="skip_previous" size={20} filled />
							</button>
							<button
								class="mp-play-btn"
								class:playing={media.playing}
								width-request={38}
								height-request={38}
								focusable
								aria-pressed={media.playing}
								aria-label={media.playing ? 'Pause' : 'Play'}
								tooltip={media.playing ? 'Pause' : 'Play'}
								onclick={() => void media.playPause()}
							>
								<MatIcon name={media.playing ? 'pause' : 'play_arrow'} size={20} filled />
							</button>
							<button
								class="mp-ghost-btn"
								width-request={32}
								height-request={32}
								focusable
								disabled={!media.canNext}
								aria-label="Next track"
								tooltip="Next"
								onclick={() => void media.next()}
							>
								<MatIcon name="skip_next" size={20} filled />
							</button>
						</box>

						<box type="end" spacing={2} valign="center">
							{#if media.setLoopStatus}
								<button
									class="mp-ghost-btn"
									class:on={media.loopStatus !== 'None'}
									width-request={28}
									height-request={28}
									focusable
									aria-pressed={media.loopStatus !== 'None'}
									aria-label={`Repeat mode ${media.loopStatus}, click to cycle`}
									tooltip={`Repeat: ${media.loopStatus}`}
									onclick={() => void media.setLoopStatus?.(nextLoopStatus(media.loopStatus))}
								>
									<MatIcon name={media.loopStatus === 'Track' ? 'repeat_one' : 'repeat'} size={15} />
								</button>
							{/if}
							{#if canAdjustRate}
								<button
									class="mp-ghost-btn mp-rate-btn"
									class:on={Math.abs((media.rate ?? 1) - 1) > 0.05}
									height-request={28}
									focusable
									cursor="pointer"
									aria-label={`Playback speed ${media.rate ?? 1}x, click to cycle`}
									tooltip={`Playback speed: ${media.rate ?? 1}× (click to cycle)`}
									onclick={cyclePlaybackRate}
								>
									<label class="mp-time shell-num">{Number((media.rate ?? 1).toFixed(2))}×</label>
								</button>
							{/if}
							{#if hasFoundLyrics}
								<button
									class="mp-ghost-btn"
									class:on={lyrics.lyricsOpen}
									width-request={30}
									height-request={30}
									focusable
									aria-pressed={lyrics.lyricsOpen}
									aria-label={lyrics.lyricsOpen ? 'Hide lyrics' : 'Show lyrics'}
									tooltip={lyrics.lyricsOpen
										? 'Hide Lyrics (also shows title in bar)'
										: 'Show Lyrics (also shows live lyrics in bar)'}
									onclick={() => lyrics.toggleLyricsOpen()}
									onrightclick={() => lyrics.toggleBarLyrics()}
								>
									<MatIcon name="lyrics" size={16} />
								</button>
							{/if}
						</box>
					</centerbox>
				</box>
			{:else}
				<!-- INLINE SHEET (Players / Audio Output) -->
				<box class="mp-sheet" orientation="vertical" spacing={8} hexpand vexpand>
					<box spacing={6} valign="center">
						<button
							class="mp-mini-icon-btn"
							width-request={28}
							height-request={28}
							focusable
							aria-label="Back to player"
							tooltip="Back"
							onclick={() => (sheet = 'none')}
						>
							<MatIcon name="arrow_back" size={15} />
						</button>
						<label hexpand xalign={0} class="shell-pop-title" accessible-role="heading" aria-level={3}>
							{sheet === 'players' ? 'Players' : 'Audio Output'}
						</label>
					</box>

					{#if sheet === 'players'}
						<scrolledwindow propagate-natural-height={true} max-content-height={156} vscrollbar-policy="automatic" hscrollbar-policy="never">
							<box orientation="vertical" spacing={4}>
								{#each media.players as pl (pl.busName)}
									{@const isCur = pl.busName === media.activePlayer?.busName}
									{@const plArt = pl.artLocalPath && existsSync(pl.artLocalPath) ? pl.artLocalPath : null}
									<box spacing={4} valign="center" hexpand>
										<ActionRow
											selected={isCur}
											showMenuButton={false}
											label={`${pl.identity}${pl.title ? `, ${pl.title}` : ''}${pl.playing ? ', playing' : ', paused'}${isCur ? ', active player' : ''}`}
											tooltip={`Switch to ${pl.identity}`}
											menuItems={[
												{
													id: 'sel',
													label: 'Select Player',
													icon: 'play_circle',
													checked: isCur,
													action: () => {
														void media.selectPlayer(pl.busName);
														sheet = 'none';
													}
												},
												{
													id: 'toggle',
													label: pl.playing ? 'Pause' : 'Play',
													icon: pl.playing ? 'pause' : 'play_arrow',
													action: () => void media.playPause(pl.busName)
												},
												{
													id: 'copy',
													label: 'Copy Player Name',
													icon: 'content_copy',
													action: () => clipboard.writeText(pl.identity)
												}
											]}
											onclick={() => {
												void media.selectPlayer(pl.busName);
												sheet = 'none';
											}}
										>
											<box spacing={8} valign="center" hexpand>
												{#if plArt}
													<CoverImage
														file={plArt}
														width={24}
														height={24}
														radius={6}
														label={`${pl.identity} cover art`}
													/>
												{:else}
													<box width-request={24} height-request={24} halign="center" valign="center">
														<MatIcon
															name={pl.playing ? 'graphic_eq' : 'music_note'}
															size={16}
															class={isCur ? 'shell-primary-icon' : 'shell-muted'}
														/>
													</box>
												{/if}
												<box orientation="vertical" spacing={0} hexpand valign="center">
													<box spacing={4} valign="center">
														<label
															xalign={0}
															ellipsize="end"
															width-chars={1}
															max-width-chars={17}
														>
															{pl.identity}
														</label>
														<MatIcon
															name={pl.playing ? 'graphic_eq' : 'pause'}
															size={12}
															class={pl.playing ? 'shell-primary-icon' : 'shell-muted'}
														/>
													</box>
													{#if pl.title}
														<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1} max-width-chars={19}>
															{pl.title}
														</label>
													{/if}
												</box>
												{#if isCur}
													<MatIcon name="check" size={14} class="shell-primary-icon" />
												{/if}
											</box>
										</ActionRow>
										<button
											class="mp-mini-icon-btn"
											class:on={pl.playing}
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											valign="center"
											focusable
											aria-pressed={pl.playing}
											aria-label={pl.playing ? `Pause ${pl.identity}` : `Play ${pl.identity}`}
											tooltip={pl.playing ? `Pause ${pl.identity}` : `Play ${pl.identity}`}
											onclick={() => void media.playPause(pl.busName)}
										>
											<MatIcon name={pl.playing ? 'pause' : 'play_arrow'} size={15} filled />
										</button>
									</box>
								{/each}
							</box>
						</scrolledwindow>
					{:else if sheet === 'audio' && audio}
						<box class="shell-card compact" spacing={8} valign="center">
							<button
								class="shell-micro-btn"
								focusable
								aria-pressed={audio.muted}
								aria-label={audio.muted ? 'Unmute output' : 'Mute output'}
								onclick={() => void audio.toggleMute()}
							>
								<MatIcon name={volIcon} size={16} class={audio.muted ? 'shell-muted' : 'shell-primary-icon'} />
							</button>
							<Slider
								label="Output volume"
								valueText={audio.muted ? 'Muted' : `${audio.volume}%`}
								value={audio.volume}
								min={0}
								max={150}
								stickyDetent={100}
								detentPullPx={16}
								muted={audio.muted}
								oninput={(v: number) => {
									if (v > 100 && !audio.overdriveEnabled) void audio.setOverdrive(true);
									else if (v <= 100 && audio.overdriveEnabled) void audio.setOverdrive(false);
									void audio.setVolume(v);
								}}
							/>
							<label width-request={36} xalign={1} class="shell-pop-sub shell-num">
								{audio.muted ? 'Mute' : `${audio.volume}%`}
							</label>
						</box>

						<scrolledwindow propagate-natural-height={true} max-content-height={118} vscrollbar-policy="automatic" hscrollbar-policy="never">
							<box orientation="vertical" spacing={3}>
								{#if audio.sinks.length === 0}
									<label class="shell-pop-sub" halign="center" margin-top={18}>
										No audio output devices found
									</label>
								{:else}
									{#each audio.sinks as sink (sink.id)}
										<button
											class="shell-list-btn"
											class:selected={sink.isDefault}
											focusable
											cursor="pointer"
											role="option"
											aria-selected={sink.isDefault}
											aria-label={`Set audio output to ${sink.name}`}
											onclick={() => {
												void audio.setDefaultSink(sink.id);
												sheet = 'none';
											}}
										>
											<centerbox>
												<box type="start" spacing={8} valign="center">
													<MatIcon
														name={sink.name.toLowerCase().includes('head') ? 'headphones' : 'speaker'}
														size={15}
														class={sink.isDefault ? 'shell-primary-icon' : 'shell-muted'}
													/>
													<label xalign={0} ellipsize="end" max-width-chars={22}>{sink.name}</label>
												</box>
												{#if sink.isDefault}
													<MatIcon type="end" name="check" size={14} class="shell-primary-icon" />
												{/if}
											</centerbox>
										</button>
									{/each}
								{/if}
							</box>
						</scrolledwindow>
					{/if}
				</box>
			{/if}
		{/snippet}

		<box
			class="mp-card"
			overflow="hidden"
			orientation="vertical"
			spacing={0}
			width-request={presentation === 'popover' ? cardW : undefined}
			hexpand={presentation !== 'popover'}
		>
			<box
				class="mp-tint-layer"
				orientation="vertical"
				spacing={0}
				halign="fill"
				valign="fill"
			>
				{@render playerBody()}
			</box>
		</box>
	{/if}
</box>
