<script lang="ts">
	import { POPOVER_WIDTH_COMPACT, popoverMaxBodyHeight } from '#ui/lib/popover-metrics.ts';
	/**
	 * Flagship PipeWire Audio Output & Stream Mixer Panel (`src/modules/audio/AudioPanel.svelte`).
	 *
	 * - Clean single-flow Output panel with zero tabs and zero microphone/input duplication
	 *   (input controls live cleanly in `applets/audio-input/AudioInputPanel.svelte`).
	 * - Hero Master Output Card: active device header, mute button, Control Center parity slider
	 *   with 100% sticky detent (up to 150% overdrive), percentage readout, and 100% reset banner.
	 * - Continuous vertical layout inside `<PanelScroll>`: Output Devices, Output Port,
	 *   App Volumes (when active streams exist), Mono Audio, and Card Profiles.
	 */
	import { useConfigRev } from './config-rev.svelte.ts';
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
		ActionRow,
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		MatIcon,
		PanelScroll,
		PopoverHeader,
		Slider,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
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
		onback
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
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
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
		const offEn = c.on('host:module-enabled', bump);
		const offDis = c.on('host:module-disabled', bump);
		const offRel = c.on('host:module-reloaded', bump);
		const offStart = c.on('host:started', bump);
		return () => {
			offEn();
			offDis();
			offRel();
			offStart();
		};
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
	let listReady = $state(true);
	let streamCtxMenus: Record<string, ContextMenuApi | null> = {};

	const showSections = $derived(presentation === 'settings' ? true : listReady);

	$effect(() => {
		const liveKeys = new Set((audio?.streams ?? []).map((st) => `stream-${String(st.id)}`));
		for (const key of Object.keys(streamCtxMenus)) {
			if (!liveKeys.has(key)) {
				delete streamCtxMenus[key];
			}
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
		const rankStream = (st: AudioStreamInfo): number => {
			if (st.muted) return 2;
			return isStreamPausedState(st, getStreamMediaBinding(st.id)) ? 1 : 0;
		};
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
		if (dragging) {
			draggingTargetKey = key;
		} else if (draggingTargetKey === key) {
			draggingTargetKey = null;
		}
	}

	// Defer heavy section mount by 1 frame when popover wakes so open animation stays silky
	$effect(() => {
		if (presentation === 'settings') {
			listReady = true;
			return;
		}
		if (!active) {
			listReady = false;
			routingStreamId = null;
			expandedCardIndex = null;
			return;
		}
		const id = setTimeout(() => {
			listReady = true;
		}, 16);
		return () => clearTimeout(id);
	});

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

	const defaultSinkPorts = $derived(
		(audio?.defaultSink?.ports ?? []).filter((p) => p.available)
	);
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
				const aBt = a.card.isBluetooth ? 1 : 0;
				const bBt = b.card.isBluetooth ? 1 : 0;
				return bBt - aBt;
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

{#snippet renderAppIcon(
	hint: { iconName?: string | null; appId?: string; name?: string },
	muted: boolean,
	activeStream: boolean,
	size: number,
	role: 'playback' | 'capture' = 'playback',
	artPath: string | null = null,
	artLabel?: string
)}
	{@const resolved = !artPath ? resolveStreamAppIcon(hint, role) : null}
	{@const px = size >= 32 ? 20 : size >= 28 ? 18 : 15}
	<box
		class="audio-app-avatar"
		class:sm={size < 28}
		class:has-art={Boolean(artPath)}
		class:active={!muted && activeStream}
		class:muted={muted}
		width-request={size}
		height-request={size}
		hexpand={false}
		vexpand={false}
		halign="center"
		valign="center"
		overflow={artPath ? 'hidden' : 'visible'}
	>
		{#if artPath}
			<CoverImage
				file={artPath}
				width={size}
				height={size}
				radius={0}
				hexpand={true}
				vexpand={true}
				label={artLabel ? `${artLabel} artwork` : undefined}
			/>
		{:else if resolved?.kind === 'file'}
			<image
				file={resolved.value}
				pixel-size={px}
				hexpand={true}
				vexpand={true}
				halign="center"
				valign="center"
				accessible-role="presentation"
			/>
		{:else if resolved?.kind === 'theme'}
			<image
				icon-name={resolved.value}
				pixel-size={px}
				hexpand={true}
				vexpand={true}
				halign="center"
				valign="center"
				accessible-role="presentation"
			/>
		{:else if resolved}
			<MatIcon
				name={muted ? (role === 'capture' ? 'mic_off' : 'volume_off') : resolved.value}
				size={px - 2}
				center
				class={muted ? 'shell-muted' : activeStream ? 'shell-primary-icon' : 'shell-muted'}
			/>
		{/if}
	</box>
{/snippet}

{#snippet renderRouteWell(
	open: boolean,
	headingLabel: string,
	accessibleLabel: string,
	actionPrefix: string,
	isSinkSelected: (sinkId: number | string) => boolean,
	onSelectSink: (sinkId: number | string) => void
)}
	<revealer
		reveal-child={open}
		transition-type="slide-down"
		transition-duration={scaleDuration(180)}
	>
		<box
			class="shell-card well compact audio-route-well"
			orientation="vertical"
			spacing={3}
			accessible-role="listbox"
			aria-label={accessibleLabel}
		>
			<label xalign={0} class="shell-section-label">{headingLabel}</label>
			{#each audio?.sinks ?? [] as sink (sink.id)}
				{@const isRouted = isSinkSelected(sink.id)}
				<button
					class="shell-list-btn"
					class:selected={isRouted}
					focusable
					role="option"
					aria-selected={isRouted}
					aria-label={`${actionPrefix} ${sink.name}`}
					tooltip={sink.name}
					onclick={() => onSelectSink(sink.id)}
				>
					<centerbox>
						<box type="start" spacing={6} valign="center" margin-end={8}>
							<MatIcon
								name={resolveEndpointIcon(sink, 'sink')}
								size={14}
								class={isRouted ? 'shell-primary-icon' : 'shell-muted'}
							/>
							<label xalign={0} ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>{sink.name}</label>
						</box>
						<box type="end" spacing={4} valign="center">
							{#if sink.isDefault}
								<label class="shell-pop-sub">Default</label>
							{/if}
							{#if isRouted}
								<MatIcon name="check" size={15} class="shell-primary-icon" />
							{/if}
						</box>
					</centerbox>
				</button>
			{/each}
		</box>
	</revealer>
{/snippet}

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
				{@render renderAppIcon(
					mediaPres.iconHint,
					st.muted,
					!isPaused,
					36,
					'playback',
					validArtPath,
					displayTitle
				)}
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

		{@render renderRouteWell(
			isRouting,
			`ROUTE ${displayTitle.toUpperCase()} TO`,
			`Route ${displayTitle} output device`,
			`Route ${displayTitle} to`,
			(sinkId) => st.endpointId === sinkId,
			(sinkId) => {
				void audio?.moveStream(st.id, sinkId);
				routingStreamId = null;
			}
		)}
	</box>
{/snippet}

{#snippet headerActions()}
	{#if audio}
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

<box
	{@attach shortcut('Escape', handlePanelEscape, { scope: 'local', phase: 'capture' })}
	class="audio-panel audio-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? POPOVER_WIDTH_COMPACT : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover' && presentation !== 'settings'}
	accessible-role="region"
	aria-label="Audio Mixer and Devices"
>
	{#if presentation !== 'settings'}
		<PopoverHeader
			title="Audio"
			subtitle={headerSubtitle}
			icon={volIcon}
			showBack={Boolean(handleBack)}
			onback={handleBack}
			actions={audio && (audio.nativeHelperAvailable) ? headerActions : undefined}
		/>
	{/if}

	{#if !audio}
		<box
			class="shell-card audio-empty-state"
			orientation="vertical"
			spacing={10}
			halign="fill"
			valign={presentation === 'settings' ? 'start' : 'center'}
			vexpand={presentation !== 'popover' && presentation !== 'settings'}
		>
			<box class="cc-device-avatar lg" width-request={38} height-request={38} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name="volume_off" size={20} center class="shell-muted" />
			</box>
			<box orientation="vertical" spacing={3} halign="center">
				<label class="shell-pop-title" halign="center">Audio Unavailable</label>
				<label class="shell-pop-sub" halign="center" wrap max-width-chars={32}>
					No PipeWire or PulseAudio service is currently connected.
				</label>
			</box>
		</box>
	{:else}
		{#if audio.nativeHelperAvailable === false}
			<box class="shell-card accent compact" spacing={8} valign="center" accessible-role="status">
				<MatIcon name="warning" size={16} class="shell-warn-icon" />
				<label xalign={0} hexpand wrap class="shell-pop-sub">
					Native audio helper (pw-privacy) missing — audio controls unavailable.
				</label>
			</box>
		{/if}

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

			<!-- Master Volume Slider Row -->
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

			<!-- Overdrive Inline Status Banner -->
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

		<!-- 2. CONTINUOUS OUTPUT SECTIONS -->
		<PanelScroll
			{presentation}
			vexpand={presentation !== 'popover' && presentation !== 'settings'}
			minContentHeight={presentation === 'subpage' ? 220 : undefined}
			maxContentHeight={presentation === 'subpage' ? 440 : presentation === 'popover' ? 340 : undefined}
			propagateNaturalHeight={presentation === 'popover' || presentation === 'subpage'}
		>
			{#if showSections && audio}
				<box
					class={presentation === 'settings' ? '' : 'audio-scroll-body'}
					orientation="vertical"
					spacing={12}
					valign="start"
				>

						<!-- OUTPUTS LIST -->
						<box orientation="vertical" spacing={5}>
							<centerbox>
								<label type="start" xalign={0} class="shell-section-label">OUTPUTS</label>
								{#if audio.sinks.length > 1}
									<label type="end" class="shell-pop-sub shell-num">{audio.sinks.length}</label>
								{/if}
							</centerbox>
							{#if audio.sinks.length === 0}
								<box class="shell-card audio-empty-state" orientation="vertical" spacing={8} halign="fill">
									<box class="cc-device-avatar lg" width-request={36} height-request={36} hexpand={false} vexpand={false} halign="center" valign="center">
										<MatIcon name="speaker" size={18} center class="shell-muted" />
									</box>
									<box orientation="vertical" spacing={2} halign="center">
										<label class="shell-pop-title" halign="center">No Output Devices</label>
										<label class="shell-pop-sub" halign="center" wrap max-width-chars={30}>
											Connect speakers, headphones, or HDMI audio to select an output.
										</label>
									</box>
								</box>
							{:else}
								<box class="shell-card compact audio-list-card" orientation="vertical" spacing={2}>
									{#each audio.sinks as sink (sink.id)}
										{@const icon = resolveEndpointIcon(sink, 'sink')}
										{@const cat = resolveEndpointCategory(sink, 'sink')}
										<ActionRow
											showMenuButton={false}
											selected={sink.isDefault}
											label={`${sink.name}, ${cat}${sink.isDefault ? ', default output' : ''}`}
											tooltip={`${sink.name} · ${cat}`}
											onclick={() => void audio.setDefaultSink(sink.id)}
											menuItems={[
												{
													id: 'def',
													label: 'Set as Default Output',
													icon: 'check_circle',
													checked: sink.isDefault,
													action: () => void audio.setDefaultSink(sink.id)
												},
												{
													id: 'copy',
													label: 'Copy Device Name',
													icon: 'content_copy',
													action: () => clipboard.writeText(sink.name)
												}
											]}
										>
											<box spacing={8} valign="center">
												<box spacing={9} valign="center" hexpand={true}>
													<box
														class="audio-device-badge"
														class:on={sink.isDefault}
														width-request={30}
														height-request={30}
														hexpand={false}
														vexpand={false}
														halign="center"
														valign="center"
													>
														<MatIcon name={icon} size={15} center class={sink.isDefault ? '' : 'shell-muted'} />
													</box>
													<box orientation="vertical" spacing={0} hexpand={true} valign="center">
														<label
															xalign={0}
															hexpand={true}
															class="audio-row-title"
															class:selected={sink.isDefault}
															ellipsize="end"
															width-chars={1}
															max-width-chars={nameMaxChars}
														>
															{sink.name}
														</label>
														<label xalign={0} hexpand={true} class="shell-pop-sub">
															{sink.isBluetooth ? 'Bluetooth' : cat}{sink.muted ? ' · Muted' : sink.volume !== undefined ? ` · ${sink.volume}%` : ''}
														</label>
													</box>
												</box>
												{#if sink.isDefault}
													<MatIcon name="check" size={16} class="shell-primary-icon" />
												{/if}
											</box>
										</ActionRow>
									{/each}
								</box>
							{/if}
						</box>

						{#if audio.defaultSink && defaultSinkPorts.length > 1}
							{@const activeSink = audio.defaultSink}
							<box orientation="vertical" spacing={5}>
								<label xalign={0} class="shell-section-label">OUTPUT PORT</label>
								<box class="shell-card compact" orientation="vertical" spacing={2}>
									{#each defaultSinkPorts as port (port.name)}
										{@const isActivePort = activeSink.activePort === port.name}
										<button
											class="shell-list-btn"
											class:selected={isActivePort}
											focusable
											role="option"
											aria-selected={isActivePort}
											aria-label={`Switch output port to ${port.description}`}
											tooltip={port.description}
											onclick={() => void audio.setSinkPort(activeSink.id, port.name)}
										>
											<centerbox>
												<box type="start" spacing={6} valign="center">
													<MatIcon
														name="settings_input_component"
														size={14}
														class={isActivePort ? 'shell-primary-icon' : 'shell-muted'}
													/>
													<label xalign={0} ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>{port.description}</label>
												</box>
												{#if isActivePort}
													<MatIcon type="end" name="check_circle" size={14} class="shell-primary-icon" />
												{/if}
											</centerbox>
										</button>
									{/each}
								</box>
							</box>
						{/if}

						{#if sortedStreams.length > 0}
							<box orientation="vertical" spacing={5}>
								<centerbox>
									<label type="start" xalign={0} class="shell-section-label">APP VOLUMES</label>
									{#if sortedStreams.length > 1}
										<label type="end" class="shell-pop-sub shell-num">
											{sortedStreams.length} streams
										</label>
									{/if}
								</centerbox>
								<box class="shell-card compact audio-mixer-card" orientation="vertical" spacing={0}>
									{#each sortedStreams as st (st.id)}
										{@render renderStreamRow(st)}
									{/each}
								</box>
							</box>
						{/if}

						<!-- MONO AUDIO (SETTINGS MODE; IN POPOVER LIVES IN HEADER) -->
						{#if presentation === 'settings' && (audio.nativeHelperAvailable)}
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
												<MatIcon
													name="hearing"
													size={15}
													center
													class={audio.monoAudio ? '' : 'shell-muted'}
												/>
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

						<!-- COLLAPSIBLE CARD PROFILES -->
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
														<MatIcon
															name={isExpanded ? 'expand_less' : 'expand_more'}
															size={16}
															class="shell-muted"
														/>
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
		</PanelScroll>
	{/if}
</box>
