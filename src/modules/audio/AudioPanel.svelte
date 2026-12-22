<script lang="ts">
	/**
	 * Flagship PipeWire Audio Output & Stream Mixer Panel (`src/modules/audio/AudioPanel.svelte`).
	 *
	 * - Clean single-flow Output panel with zero tabs and zero microphone/input duplication.
	 * - Hero Master Output Card: active device header, mute button, Control Center parity slider
	 *   with 100% sticky detent (up to 150% overdrive), percentage readout, and 100% reset banner.
	 * - Continuous vertical layout inside `<PanelShell>`: Output Devices, Output Port,
	 *   App Volumes (when active streams exist), Mono Audio, and Card Profiles.
	 */
	import type {
		AudioContract,
		AudioStreamInfo,
		BrowserContract,
		MediaContract,
		MediaPlayerInfo
	} from './deps.types.ts';
	import {
		isBrowserApp,
		isGenericMediaName,
		matchMediaPlayerForApp,
		parseCardProfileSummary,
		resolveStreamMediaPresentation
	} from './stream-media.ts';
	import { getStreamMediaBinding } from './stream-media-tracker.svelte.ts';
	import { clipboard } from '#sys/desktop';
	import { existsSync } from '#sys/fs';
	import { shortcut } from '#ui/a11y';
	import { scaleDuration } from '#ui/motion';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		EmptyState,
		MatIcon,
		PanelShell,
		Slider,
		truncate,
		useCapability,
		useConfigRev,
		useDeferredReady,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import AudioDeviceList from './AudioDeviceList.svelte';
	import AudioRouteWell from './AudioRouteWell.svelte';
	import {
		audioVolumeIcon,
		getAudioContext,
		resolveEndpointCategory,
		resolveEndpointIcon,
		resolveStreamAppIcon,
		type AudioConfig
	} from './index.ts';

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
		ctx?: ModuleContext<AudioConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<AudioConfig>;
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioContext());
	const audioCap = useCapability<AudioContract>(() => resolvedCtx, () => host, 'audio');
	const audio = $derived(audioCap.value);
	let mediaRev = $state(0);
	const media = $derived.by<MediaContract | undefined>(() => {
		void mediaRev;
		return (
			resolvedCtx?.useOptional<MediaContract>('media') ??
			host?.registry?.useOptional<MediaContract>('media')
		);
	});
	const browser = $derived.by<BrowserContract | undefined>(() => {
		void mediaRev;
		return (
			resolvedCtx?.useOptional<BrowserContract>('browser') ??
			host?.registry?.useOptional<BrowserContract>('browser')
		);
	});

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		const bump = () => {
			mediaRev += 1;
		};
		const offs = [
			c.on('host:module-enabled', bump),
			c.on('host:module-disabled', bump),
			c.on('host:module-reloaded', bump),
			c.on('host:started', bump)
		];
		return () => offs.forEach((off) => off());
	});

	const handleBack = $derived(onBack ?? onback);
	const cfgRev = useConfigRev(() => resolvedCtx);
	const wheelStep = $derived.by(() => {
		void cfgRev.value;
		const raw = Number(config?.stepPercent ?? resolvedCtx?.config?.stepPercent);
		return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.min(25, Math.round(raw))) : 5;
	});
	const nameMaxChars = $derived(
		presentation === 'popover' ? 28 : presentation === 'subpage' ? 42 : undefined
	);
	const compactNameMaxChars = $derived(
		presentation === 'popover' ? 22 : presentation === 'subpage' ? 34 : undefined
	);

	let volDragging = $state(false);
	let draggingTargetKey = $state<string | null>(null);
	let routingStreamId = $state<string | number | null>(null);
	let expandedCardIndex = $state<number | null>(null);
	let streamCtxMenus: Record<string, ContextMenuApi | null> = {};

	const deferred = useDeferredReady(() => presentation === 'settings' || active, 16);
	const showSections = $derived(presentation === 'settings' || deferred.ready);

	$effect(() => {
		if (!active && presentation !== 'settings') {
			routingStreamId = null;
			expandedCardIndex = null;
		}
	});

	$effect(() => {
		const liveKeys = new Set((audio?.streams ?? []).map((st) => `stream-${String(st.id)}`));
		for (const key of Object.keys(streamCtxMenus)) {
			if (!liveKeys.has(key)) delete streamCtxMenus[key];
		}
	});

	function isStreamPausedState(
		st: AudioStreamInfo,
		binding: { busName: string; identity: string; title: string; livePlaying: boolean } | null
	): boolean {
		if (!st.active) return true;
		if (!binding) return st.audible === false;
		const activePl = media?.activePlayer;
		const matchesActive = Boolean(
			activePl &&
			binding.busName === activePl.busName &&
			binding.identity.trim().toLowerCase() === activePl.identity.trim().toLowerCase() &&
			binding.title.trim().toLowerCase() === activePl.title.trim().toLowerCase()
		);
		return matchesActive ? !binding.livePlaying : st.audible === false || !binding.livePlaying;
	}

	const sortedStreams = $derived.by((): AudioStreamInfo[] => {
		const streams = audio?.streams ?? [];
		if (streams.length <= 1) return streams;
		const rankStream = (st: AudioStreamInfo): number =>
			st.muted ? 2 : isStreamPausedState(st, getStreamMediaBinding(st.id)) ? 1 : 0;
		return [...streams].sort((a, b) => {
			const ra = rankStream(a);
			const rb = rankStream(b);
			if (ra !== rb) return ra - rb;
			const na = typeof a.id === 'number' ? a.id : Number(a.id);
			const nb = typeof b.id === 'number' ? b.id : Number(b.id);
			if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
			return a.name.localeCompare(b.name);
		});
	});

	function setDragTarget(key: string, dragging: boolean): void {
		if (dragging) draggingTargetKey = key;
		else if (draggingTargetKey === key) draggingTargetKey = null;
	}

	function handlePanelEscape(): boolean {
		if (routingStreamId !== null) {
			routingStreamId = null;
			return true;
		}
		if (expandedCardIndex !== null) {
			expandedCardIndex = null;
			return true;
		}
		return false;
	}

	const volIcon = $derived(audio ? audioVolumeIcon(audio.volume, audio.muted) : 'volume_off');
	const isOverdriveActive = $derived(Boolean(audio && !audio.muted && audio.volume > 100));
	const defaultSinkIcon = $derived(
		audio?.defaultSink ? resolveEndpointIcon(audio.defaultSink, 'sink') : 'speaker'
	);
	const defaultSinkCategory = $derived(
		audio?.defaultSink ? resolveEndpointCategory(audio.defaultSink, 'sink') : 'Output'
	);

	const activeCardProfileSummary = $derived.by(() => {
		const cardIdx = audio?.defaultSink?.cardIndex;
		if (cardIdx === undefined || !audio) return null;
		const card = audio.cards.find((c) => c.index === cardIdx);
		if (!card) return null;
		const activeProfObj = card.profiles.find((p) => p.name === card.activeProfile);
		const desc = activeProfObj?.description ?? card.activeProfile;
		return desc ? parseCardProfileSummary(desc) : null;
	});

	const heroSubtitle = $derived.by(() => {
		if (!audio) return 'Unavailable';
		const parts = [audio.defaultSink?.isBluetooth ? 'Bluetooth' : defaultSinkCategory];
		if (activeCardProfileSummary?.badge) parts.push(activeCardProfileSummary.badge);
		if (audio.monoAudio) parts.push('Mono');
		return parts.join(' · ');
	});

	const headerSubtitle = $derived.by(() => {
		if (!audio) return 'Unavailable';
		if (audio.muted) return 'Muted';
		if (isOverdriveActive) return 'Overdrive active';
		const nOut = audio.sinks.length;
		const nApps = audio.streams.length;
		if (nOut > 1 || nApps > 0) {
			const parts = [`${nOut} output${nOut === 1 ? '' : 's'}`];
			if (nApps > 0) parts.push(`${nApps} app${nApps === 1 ? '' : 's'}`);
			return parts.join(' · ');
		}
		return heroSubtitle;
	});

	const switchableCards = $derived.by(() => {
		if (!audio) return [];
		const activeCardIdx = audio.defaultSink?.cardIndex;
		return audio.cards
			.map((card) => ({
				card,
				availableProfiles: card.profiles.filter((p) => p.available)
			}))
			.filter((entry) => entry.availableProfiles.length > 1)
			.sort((a, b) => {
				const aActive = a.card.index === activeCardIdx ? 1 : 0;
				const bActive = b.card.index === activeCardIdx ? 1 : 0;
				if (aActive !== bActive) return bActive - aActive;
				return (b.card.isBluetooth ? 1 : 0) - (a.card.isBluetooth ? 1 : 0);
			});
	});

	function streamMenuItems(st: AudioStreamInfo, displayTitle?: string): ContextMenuItem[] {
		if (!audio) return [];
		const items: ContextMenuItem[] = [
			{
				id: 'mute',
				label: st.muted ? 'Unmute App' : 'Mute App',
				icon: st.muted ? 'volume_up' : 'volume_off',
				checked: st.muted,
				action: () => void audio.toggleStreamMute(st.id)
			},
			{
				id: 'reset',
				label: 'Reset Volume (100%)',
				icon: 'restart_alt',
				action: () => void audio.setStreamVolume(st.id, 100)
			}
		];

		if (audio.sinks.length > 1) {
			items.push({ id: 'sep-route', label: '', separator: true });
			items.push({ id: 'hdr-route', label: 'Route Output To', section: true });
			for (const sink of audio.sinks) {
				items.push({
					id: `route-${String(sink.id)}`,
					label: truncate(sink.name, 26),
					icon: resolveEndpointIcon(sink, 'sink'),
					checked: st.endpointId !== undefined && st.endpointId === sink.id,
					action: () => void audio.moveStream(st.id, sink.id)
				});
			}
		}

		const copyText = displayTitle?.trim() || st.name;
		items.push({ id: 'sep-cp', label: '', separator: true });
		items.push({
			id: 'copy',
			label: copyText !== st.name ? 'Copy Name' : 'Copy App Name',
			icon: 'content_copy',
			action: () => clipboard.writeText(copyText)
		});
		return items;
	}
</script>

{#snippet renderStreamRow(st: AudioStreamInfo)}
	{@const currentSink = audio?.sinks.find((s) => s.id === st.endpointId) ?? audio?.defaultSink}
	{@const isRouting = routingStreamId === st.id && (audio?.sinks.length ?? 0) > 1}
	{@const isCustomRouted = Boolean(
		currentSink &&
		audio?.defaultSink &&
		st.endpointId !== undefined &&
		currentSink.id !== audio.defaultSink.id
	)}
	{@const mediaClean = st.mediaName?.trim() ?? ''}
	{@const hasMeaningfulMedia = !isGenericMediaName(mediaClean, st.name)}
	{@const binding = getStreamMediaBinding(st.id)}
	{@const appGroupKey = (st.appId || st.name || String(st.id)).trim().toLowerCase()}
	{@const siblingCount = (audio?.streams ?? []).filter(
		(other) => (other.appId || other.name || String(other.id)).trim().toLowerCase() === appGroupKey
	).length}
	{@const boundPlayer: MediaPlayerInfo | null = binding
		? {
				busName: binding.busName,
				identity: binding.identity,
				desktopEntry: binding.desktopEntry,
				tabId: binding.tabId,
				playing: binding.livePlaying,
				title: binding.title,
				artist: binding.artist,
				album: binding.album,
				artLocalPath: binding.artLocalPath
			}
		: siblingCount <= 1 && st.active && st.audible !== false
			? matchMediaPlayerForApp(st, media)
			: null}
	{@const activePl = media?.activePlayer}
	{@const matchesActiveTrack = Boolean(
		boundPlayer &&
		activePl &&
		boundPlayer.busName === activePl.busName &&
		boundPlayer.identity.trim().toLowerCase() === activePl.identity.trim().toLowerCase() &&
		boundPlayer.title.trim().toLowerCase() === activePl.title.trim().toLowerCase()
	)}
	{@const fallbackArt = matchesActiveTrack ? media?.artLocalPath ?? null : null}
	{@const mediaPres = resolveStreamMediaPresentation(st, boundPlayer, {
		allowPromote: true,
		fallbackArtPath: fallbackArt
	})}
	{@const primaryArtPath = mediaPres.artPath && existsSync(mediaPres.artPath) ? mediaPres.artPath : null}
	{@const browserTabIcon = (() => {
		if (primaryArtPath || !browser?.connected || !isBrowserApp(st)) return null;
		const matchedTab =
			(boundPlayer?.tabId !== undefined
				? browser.tabs.find((t) => t.id === boundPlayer.tabId) ?? null
				: null) ??
			browser.findTabForWindow({ title: boundPlayer?.title || st.mediaName });
		const iconPath = matchedTab?.iconPath?.trim() || null;
		return iconPath && existsSync(iconPath) ? iconPath : null;
	})()}
	{@const validArtPath = primaryArtPath ?? browserTabIcon}
	{@const resolvedAppIcon = !validArtPath ? resolveStreamAppIcon(mediaPres.iconHint, 'playback') : null}
	{@const trackText = mediaPres.trackText}
	{@const trackTooltip = mediaPres.tooltip}
	{@const displayTitle = mediaPres.title}
	{@const isPaused = isStreamPausedState(st, binding)}
	{@const dragKey = `stream-${String(st.id)}`}
	{@const isDragging = draggingTargetKey === dragKey}
	{@const isOver = !st.muted && st.volume > 100}
	<box
		orientation="vertical"
		spacing={6}
		class="audio-mixer-item"
		class:active-stream={!st.muted && !isPaused}
		class:paused-stream={!st.muted && isPaused}
		class:muted-stream={st.muted}
		{@attach contextMenuTrigger(() => streamCtxMenus[dragKey] ?? null)}
	>
		<box spacing={8} valign="center">
			<box spacing={8} valign="center" hexpand={true}>
				<box
					class="audio-app-avatar"
					class:has-art={Boolean(validArtPath)}
					class:active={!st.muted && !isPaused}
					class:muted={st.muted}
					width-request={36}
					height-request={36}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
					overflow={validArtPath ? 'hidden' : 'visible'}
				>
					{#if validArtPath}
						<CoverImage
							file={validArtPath}
							width={36}
							height={36}
							radius={0}
							hexpand={true}
							vexpand={true}
							label={displayTitle ? `${displayTitle} artwork` : undefined}
						/>
					{:else if resolvedAppIcon?.kind === 'file'}
						<image
							file={resolvedAppIcon.value}
							pixel-size={20}
							hexpand={true}
							vexpand={true}
							halign="center"
							valign="center"
							accessible-role="presentation"
						/>
					{:else if resolvedAppIcon?.kind === 'theme'}
						<image
							icon-name={resolvedAppIcon.value}
							pixel-size={20}
							hexpand={true}
							vexpand={true}
							halign="center"
							valign="center"
							accessible-role="presentation"
						/>
					{:else if resolvedAppIcon}
						<MatIcon
							name={st.muted ? 'volume_off' : resolvedAppIcon.value}
							size={18}
							center
							class={st.muted ? 'shell-muted' : !isPaused ? 'shell-primary-icon' : 'shell-muted'}
						/>
					{/if}
				</box>
				<box orientation="vertical" spacing={0} hexpand={true} valign="center">
					<box
						spacing={5}
						valign="center"
						tooltip={mediaPres.promotedService ? mediaPres.tooltip : undefined}
					>
						<label
							xalign={0}
							hexpand={!isPaused || st.muted}
							class="audio-stream-title"
							ellipsize="end"
							width-chars={1}
							max-width-chars={compactNameMaxChars}
						>
							{displayTitle}
						</label>
						{#if isPaused && !st.muted}
							<label class="audio-idle-pill">Paused</label>
						{/if}
					</box>
					{#if trackText && (mediaPres.promotedService || !hasMeaningfulMedia)}
						<box spacing={4} valign="center" hexpand={true} tooltip={trackTooltip}>
							<MatIcon
								name="music_note"
								size={12}
								class={isPaused ? 'audio-track-icon paused' : 'audio-track-icon'}
							/>
							<label
								xalign={0}
								hexpand={true}
								class="audio-track-sub"
								ellipsize="end"
								width-chars={1}
								max-width-chars={nameMaxChars}
							>
								{trackText}
							</label>
						</box>
					{:else if hasMeaningfulMedia}
						<label
							xalign={0}
							hexpand={true}
							class="shell-pop-sub"
							ellipsize="end"
							width-chars={1}
							max-width-chars={nameMaxChars}
						>
							{mediaClean}
						</label>
					{:else}
						<label
							xalign={0}
							hexpand={true}
							class="shell-pop-sub"
							ellipsize="end"
							width-chars={1}
							max-width-chars={nameMaxChars}
						>
							{isPaused ? 'Paused' : 'Playing'}{currentSink ? ` · ${currentSink.name}` : ''}
						</label>
					{/if}
				</box>
			</box>
			<box spacing={4} valign="center" hexpand={false}>
				{#if (audio?.sinks.length ?? 0) > 1}
					{#if isCustomRouted || isRouting}
						<button
							class="audio-route-pill"
							class:on={isRouting || isCustomRouted}
							valign="center"
							focusable
							aria-expanded={isRouting}
							aria-label={`Route ${displayTitle} output device`}
							tooltip={`Output: ${currentSink?.name ?? 'Default'} · Click to route`}
							onclick={() => (routingStreamId = routingStreamId === st.id ? null : st.id)}
						>
							<box spacing={4} valign="center">
								<MatIcon name={currentSink ? resolveEndpointIcon(currentSink, 'sink') : 'alt_route'} size={13} />
								<label>{truncate(currentSink?.name ?? 'Route', 12)}</label>
								<MatIcon name={isRouting ? 'expand_less' : 'expand_more'} size={13} />
							</box>
						</button>
					{:else}
						<button
							class="audio-stream-action-btn"
							width-request={28}
							height-request={28}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable
							aria-expanded={false}
							aria-label={`Route ${displayTitle} output device`}
							tooltip={`Output: ${currentSink?.name ?? 'Default'} · Click to route`}
							onclick={() => (routingStreamId = st.id)}
						>
							<MatIcon name="alt_route" size={14} />
						</button>
					{/if}
				{/if}
				<button
					class="audio-stream-action-btn"
					width-request={28}
					height-request={28}
					hexpand={false}
					vexpand={false}
					valign="center"
					focusable
					aria-label={`More actions for ${displayTitle}`}
					aria-haspopup={true}
					tooltip="Stream actions"
					onclick={() => streamCtxMenus[dragKey]?.open()}
				>
					<ContextMenu
						label={`${displayTitle} stream actions`}
						items={streamMenuItems(st, displayTitle)}
						onbind={(api) => (streamCtxMenus[dragKey] = api)}
					/>
					<MatIcon name="more_vert" size={14} class="shell-muted" />
				</button>
			</box>
		</box>

		<box spacing={8} valign="center">
			<button
				class="audio-mute-btn"
				class:muted={st.muted}
				width-request={28}
				height-request={28}
				hexpand={false}
				vexpand={false}
				valign="center"
				focusable
				aria-pressed={st.muted}
				aria-label={st.muted ? `Unmute ${displayTitle}` : `Mute ${displayTitle}`}
				tooltip={st.muted ? `Unmute ${displayTitle}` : `Mute ${displayTitle}`}
				onclick={() => void audio?.toggleStreamMute(st.id)}
			>
				<MatIcon name={st.muted ? 'volume_off' : 'volume_up'} size={14} />
			</button>
			<Slider
				size="sm"
				label={`${displayTitle} volume`}
				valueText={st.muted ? 'Muted' : `${st.volume}%`}
				min={0}
				max={150}
				step={1}
				{wheelStep}
				stickyDetent={100}
				detentPullPx={14}
				muted={st.muted}
				value={st.volume}
				oninput={(v: number) => void audio?.setStreamVolume(st.id, v)}
				ondragstate={(d: boolean) => setDragTarget(dragKey, d)}
			/>
			<label
				xalign={0.5}
				valign="center"
				class="audio-stream-pct shell-num"
				class:dragging={isDragging}
				class:overdrive={isOver}
				class:muted={st.muted}
			>
				{st.muted ? 'Mute' : `${st.volume}%`}
			</label>
		</box>

		<AudioRouteWell
			open={isRouting}
			endpoints={audio?.sinks ?? []}
			selectedId={st.endpointId}
			headingLabel={`ROUTE ${displayTitle.toUpperCase()} TO`}
			accessibleLabel={`Route ${displayTitle} output device`}
			actionPrefix={`Route ${displayTitle} to`}
			maxChars={nameMaxChars}
			showDefaultTag={true}
			resolveIcon={(ep) => resolveEndpointIcon(ep, 'sink')}
			onSelect={(sink) => {
				void audio?.moveStream(st.id, sink.id);
				routingStreamId = null;
			}}
		/>
	</box>
{/snippet}

{#snippet headerActions()}
	{#if audio?.nativeHelperAvailable}
		<button
			class="shell-icon-btn sm audio-hdr-mono-btn"
			class:on={audio.monoAudio}
			width-request={34}
			height-request={34}
			hexpand={false}
			vexpand={false}
			valign="center"
			focusable
			aria-pressed={audio.monoAudio}
			aria-label={audio.monoAudio ? 'Disable Mono Audio downmix' : 'Enable Mono Audio downmix'}
			tooltip={audio.monoAudio
				? 'Mono Audio: On · Click to restore stereo'
				: 'Mono Audio: Off · Combine left & right channels'}
			onclick={() => void audio.setMonoAudio(!audio.monoAudio)}
		>
			<MatIcon name="hearing" size={16} />
		</button>
	{/if}
{/snippet}

<PanelShell
	title="Audio"
	subtitle={headerSubtitle}
	icon={volIcon}
	{presentation}
	showHeader={presentation !== 'settings'}
	showBack={Boolean(handleBack)}
	width="compact"
	spacing={8}
	class={`audio-panel audio-panel-${presentation}`}
	ariaLabel="Audio Mixer and Devices"
	scrollable={Boolean(audio)}
	scrollVexpand={presentation !== 'popover' && presentation !== 'settings'}
	minBodyHeight={presentation === 'subpage' ? 220 : undefined}
	maxBodyHeight={presentation === 'subpage' ? 440 : 340}
	banner={audio && audio.nativeHelperAvailable === false
		? {
				message: 'Native audio helper (pw-privacy) missing — audio controls unavailable.',
				tone: 'warn',
				icon: 'warning'
			}
		: null}
	{onBack}
	{onback}
	onClose={() => {
		if (!handlePanelEscape()) (onClose ?? onclose)?.();
	}}
	headerActions={audio?.nativeHelperAvailable ? headerActions : undefined}
>
	{#snippet top()}
		{#if audio}
			{#if presentation === 'settings'}
				<label xalign={0} class="shell-section-label">AUDIO OUTPUT</label>
			{/if}

			<!-- 1. HERO MASTER OUTPUT CARD -->
			<box
				class="shell-card audio-hero-card"
				class:overdrive={isOverdriveActive}
				class:muted={audio.muted}
				orientation="vertical"
				spacing={10}
			>
				<box spacing={10} valign="center">
					<box spacing={10} valign="center" hexpand={true}>
						<box
							class="audio-hero-avatar"
							class:on={!audio.muted}
							width-request={36}
							height-request={36}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<MatIcon name={defaultSinkIcon} size={17} center class={audio.muted ? 'shell-muted' : ''} />
						</box>
						<box orientation="vertical" spacing={0} hexpand={true} valign="center">
							<label
								xalign={0}
								hexpand={true}
								class="shell-pop-title"
								ellipsize="end"
								width-chars={1}
								max-width-chars={nameMaxChars}
							>
								{audio.defaultSink?.name ?? 'Default Output'}
							</label>
							<label xalign={0} hexpand={true} class="shell-pop-sub" ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>
								{heroSubtitle}
							</label>
						</box>
					</box>
					<label
						valign="center"
						xalign={1}
						hexpand={false}
						class="audio-hero-pct shell-num"
						class:dragging={volDragging}
						class:overdrive={isOverdriveActive}
						class:muted={audio.muted}
					>
						{audio.muted ? 'Muted' : `${audio.volume}%`}
					</label>
				</box>

				<box spacing={10} valign="center">
					<button
						class="audio-mute-btn hero"
						class:muted={audio.muted}
						width-request={32}
						height-request={32}
						hexpand={false}
						vexpand={false}
						valign="center"
						focusable
						aria-pressed={audio.muted}
						aria-label={audio.muted ? 'Unmute audio output' : 'Mute audio output'}
						tooltip={audio.muted ? 'Unmute Output' : 'Mute Output'}
						onclick={() => void audio.toggleMute()}
					>
						<MatIcon name={volIcon} size={16} />
					</button>
					<Slider
						size="md"
						label="Master Output Volume"
						valueText={audio.muted ? 'Muted' : `${audio.volume}%`}
						min={0}
						max={150}
						step={1}
						{wheelStep}
						stickyDetent={100}
						detentPullPx={16}
						muted={audio.muted}
						value={audio.volume}
						oninput={(v: number) => void audio.setVolume(v)}
						ondragstate={(dragging: boolean) => (volDragging = dragging)}
					/>
				</box>

				<revealer
					reveal-child={isOverdriveActive}
					transition-type="slide-down"
					transition-duration={scaleDuration(180)}
				>
					<box class="audio-overdrive-warn" spacing={6} valign="center" accessible-role="status">
						<MatIcon name="bolt" size={14} class="shell-warn-icon" />
						<label xalign={0} hexpand wrap class="shell-pop-sub">
							Overdrive active — amplified above 100% nominal output.
						</label>
						<button
							class="shell-chip sm"
							focusable
							aria-label="Reset output volume to 100%"
							tooltip="Reset to 100%"
							onclick={() => void audio.setVolume(100)}
						>
							100%
						</button>
					</box>
				</revealer>
			</box>
		{/if}
	{/snippet}

	{#if !audio}
		<EmptyState
			class="shell-card audio-empty-state"
			icon="volume_off"
			iconSize={20}
			title="Audio Unavailable"
			subtitle="No PipeWire or PulseAudio service is currently connected."
			maxWidthChars={32}
		/>
	{:else if showSections}
		<box
			{@attach shortcut('Escape', handlePanelEscape, { scope: 'local', phase: 'capture' })}
			class={presentation === 'settings' ? '' : 'audio-scroll-body'}
			orientation="vertical"
			spacing={12}
			valign="start"
		>
			<AudioDeviceList
				kind="sink"
				endpoints={audio.sinks}
				activeEndpoint={audio.defaultSink}
				ports={audio.defaultSink?.ports ?? []}
				{nameMaxChars}
				resolveIcon={(ep) => resolveEndpointIcon(ep, 'sink')}
				resolveCategory={(ep) => resolveEndpointCategory(ep, 'sink')}
				onSelectEndpoint={(ep) => void audio.setDefaultSink(ep.id)}
				onSelectPort={(id, port) => void audio.setSinkPort(id, port.name)}
			/>

			{#if sortedStreams.length > 0}
				<box orientation="vertical" spacing={5}>
					<centerbox>
						<label type="start" xalign={0} class="shell-section-label">APP VOLUMES</label>
						{#if sortedStreams.length > 1}
							<label type="end" class="shell-pop-sub shell-num">{sortedStreams.length} streams</label>
						{/if}
					</centerbox>
					<box class="shell-card compact audio-mixer-card" orientation="vertical" spacing={0}>
						{#each sortedStreams as st (st.id)}
							{@render renderStreamRow(st)}
						{/each}
					</box>
				</box>
			{/if}

			{#if presentation === 'settings' && audio.nativeHelperAvailable}
				<box orientation="vertical" spacing={5}>
					<label xalign={0} class="shell-section-label">OPTIONS</label>
					<box class="shell-card compact" orientation="vertical" spacing={0}>
						<centerbox>
							<box type="start" spacing={9} valign="center">
								<box
									class="audio-device-badge"
									class:on={audio.monoAudio}
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									halign="center"
									valign="center"
								>
									<MatIcon name="hearing" size={15} center class={audio.monoAudio ? '' : 'shell-muted'} />
								</box>
								<box orientation="vertical" spacing={0} valign="center">
									<label xalign={0}>Mono Audio</label>
									<label xalign={0} class="shell-pop-sub">Combine left &amp; right channels</label>
								</box>
							</box>
							<switch
								type="end"
								active={audio.monoAudio}
								valign="center"
								aria-label="Toggle Mono Audio downmix"
								onstate-set={(_w: any, next: boolean) => {
									if (next !== audio.monoAudio) void audio.setMonoAudio(next);
									return false;
								}}
							/>
						</centerbox>
					</box>
				</box>
			{/if}

			{#if switchableCards.length > 0}
				<box orientation="vertical" spacing={5}>
					<label xalign={0} class="shell-section-label">CARD PROFILES</label>
					<box class="shell-card compact audio-list-card" orientation="vertical" spacing={2}>
						{#each switchableCards as { card, availableProfiles } (card.index)}
							{@const activeProfObj = card.profiles.find((p) => p.name === card.activeProfile)}
							{@const activeProfRaw = activeProfObj?.description ?? card.activeProfile ?? 'Default'}
							{@const activeProfSummary = parseCardProfileSummary(activeProfRaw)}
							{@const isCurrentCard = card.index === audio.defaultSink?.cardIndex}
							{@const isExpanded = expandedCardIndex === card.index}
							<box orientation="vertical" spacing={0}>
								<button
									class="shell-list-btn"
									class:selected={isExpanded}
									focusable
									aria-expanded={isExpanded}
									aria-label={`Change audio profile for ${card.description}`}
									tooltip={`${card.description} · ${activeProfRaw}`}
									onclick={() => (expandedCardIndex = isExpanded ? null : card.index)}
								>
									<box spacing={8} valign="center">
										<box spacing={9} valign="center" hexpand={true}>
											<box
												class="audio-device-badge"
												class:on={isCurrentCard}
												width-request={30}
												height-request={30}
												hexpand={false}
												vexpand={false}
												halign="center"
												valign="center"
											>
												<MatIcon
													name={card.isBluetooth ? 'bluetooth_audio' : 'tune'}
													size={15}
													center
													class={isCurrentCard ? '' : 'shell-muted'}
												/>
											</box>
											<box orientation="vertical" spacing={0} hexpand={true} valign="center">
												<label
													xalign={0}
													hexpand={true}
													class="audio-row-title"
													class:selected={isCurrentCard}
													ellipsize="end"
													width-chars={1}
													max-width-chars={nameMaxChars}
												>
													{card.description}
												</label>
												<label xalign={0} hexpand={true} class="shell-pop-sub" ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>
													{activeProfSummary.label}
												</label>
											</box>
										</box>
										<box spacing={6} valign="center" hexpand={false}>
											{#if activeProfSummary.badge}
												<label class="audio-profile-badge shell-num" class:active={isCurrentCard}>
													{activeProfSummary.badge}
												</label>
											{/if}
											<MatIcon name={isExpanded ? 'expand_less' : 'expand_more'} size={16} class="shell-muted" />
										</box>
									</box>
								</button>

								<revealer
									reveal-child={isExpanded}
									transition-type="slide-down"
									transition-duration={scaleDuration(180)}
								>
									<box class="shell-card well compact audio-route-well" orientation="vertical" spacing={2}>
										{#each availableProfiles as prof (prof.name)}
											{@const isActiveProf = card.activeProfile === prof.name}
											{@const profSummary = parseCardProfileSummary(prof.description)}
											<button
												class="shell-list-btn"
												class:selected={isActiveProf}
												focusable
												role="option"
												aria-selected={isActiveProf}
												aria-label={`Set ${card.description} profile to ${prof.description}`}
												tooltip={prof.description}
												onclick={() => {
													void audio.setCardProfile(card.index, prof.name);
													expandedCardIndex = null;
												}}
											>
												<centerbox>
													<label type="start" xalign={0} ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>
														{profSummary.label}
													</label>
													<box type="end" spacing={6} valign="center">
														{#if profSummary.badge}
															<label class="audio-profile-badge shell-num" class:active={isActiveProf}>
																{profSummary.badge}
															</label>
														{/if}
														{#if isActiveProf}
															<MatIcon name="check" size={14} class="shell-primary-icon" />
														{/if}
													</box>
												</centerbox>
											</button>
										{/each}
									</box>
								</revealer>
							</box>
						{/each}
					</box>
				</box>
			{/if}
		</box>
	{/if}
</PanelShell>
