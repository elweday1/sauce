<script lang="ts">
	/**
	 * Flagship PipeWire Audio Output & Stream Mixer Panel (`src/modules/audio/AudioPanel.svelte`).
	 *
	 * - Clean single-flow Output panel with zero tabs and zero microphone/input duplication
	 *   (input controls live cleanly in `applets/audio-input/AudioInputPanel.svelte`).
	 * - Hero Master Output Card: active device header, mute button, Control Center parity slider
	 *   with 100% sticky detent (up to 150% overdrive), percentage readout, and 100% reset banner.
	 * - Continuous vertical layout inside `<PanelScroll>`: Output Devices, Output Port,
	 *   App Volumes (when active streams exist), Bluetooth Codec, Mono Audio, and Card Profiles.
	 */
	import { useConfigRev } from './config-rev.svelte.ts';
	import type { AudioContract, AudioEndpoint, AudioStreamInfo } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { shortcut } from '#ui/a11y';
	import { scaleDuration } from '#ui/motion';
	import { hasBinary } from '#host';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		ContextMenu,
		contextMenuTrigger,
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
	const handleBack = $derived(onBack ?? onback);
	const cfgRev = useConfigRev(() => resolvedCtx);
	const wheelStep = $derived.by(() => {
		void cfgRev.value;
		const raw = Number(config?.stepPercent ?? resolvedCtx?.config?.stepPercent);
		return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.min(25, Math.round(raw))) : 5;
	});
	const nameMaxChars = $derived(presentation === 'popover' ? 22 : 34);
	const compactNameMaxChars = $derived(presentation === 'popover' ? 16 : 26);

	let volDragging = $state(false);
	let draggingTargetKey = $state<string | null>(null);
	let routingStreamId = $state<string | number | null>(null);
	let routingGroupKey = $state<string | null>(null);
	let expandedCardIndex = $state<number | null>(null);
	let expandedAppGroups = $state<Record<string, boolean>>({});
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

	interface AudioAppGroup {
		key: string;
		name: string;
		appId?: string;
		iconName?: string | null;
		streams: AudioStreamInfo[];
		active: boolean;
		muted: boolean;
		volume: number;
		primaryStream: AudioStreamInfo;
	}

	const groupedStreams = $derived.by((): AudioAppGroup[] => {
		const streams = audio?.streams ?? [];
		const byKey = new Map<string, AudioStreamInfo[]>();
		for (const st of streams) {
			const rawKey = (st.appId || st.name || String(st.id)).trim().toLowerCase() || String(st.id);
			const bucket = byKey.get(rawKey);
			if (bucket) bucket.push(st);
			else byKey.set(rawKey, [st]);
		}
		const groups: AudioAppGroup[] = [];
		for (const [key, list] of byKey.entries()) {
			const primaryStream = list.find((s) => s.active) ?? list[0];
			const activeStream = list.some((s) => s.active);
			const allMuted = list.every((s) => s.muted);
			const volSum = list.reduce((sum, s) => sum + s.volume, 0);
			const withIcon = list.find((s) => Boolean(s.iconName));
			groups.push({
				key,
				name: primaryStream.name,
				appId: primaryStream.appId,
				iconName: withIcon?.iconName ?? primaryStream.iconName,
				streams: list,
				active: activeStream,
				muted: allMuted,
				volume: Math.round(volSum / Math.max(1, list.length)),
				primaryStream
			});
		}
		return groups.sort((a, b) => {
			if (a.active !== b.active) return a.active ? -1 : 1;
			return a.name.localeCompare(b.name);
		});
	});

	async function toggleGroupMute(group: AudioAppGroup): Promise<void> {
		if (!audio) return;
		const targetMuted = !group.muted;
		const toFlip = group.streams.filter((s) => s.muted !== targetMuted);
		const targets = toFlip.length > 0 ? toFlip : group.streams;
		await Promise.all(targets.map((s) => audio.toggleStreamMute(s.id)));
	}

	async function setGroupVolume(group: AudioAppGroup, percent: number): Promise<void> {
		if (!audio) return;
		await Promise.all(group.streams.map((s) => audio.setStreamVolume(s.id, percent)));
	}

	async function routeGroupToSink(group: AudioAppGroup, sinkId: number | string): Promise<void> {
		if (!audio) return;
		await Promise.all(group.streams.map((s) => audio.moveStream(s.id, sinkId)));
	}

	function resolveGroupSink(group: AudioAppGroup): AudioEndpoint | undefined {
		const ids = new Set(
			group.streams.map((s) => s.endpointId).filter((id): id is number | string => id !== undefined)
		);
		if (ids.size === 1) {
			const onlyId = [...ids][0];
			return audio?.sinks.find((s) => s.id === onlyId) ?? audio?.defaultSink ?? undefined;
		}
		return audio?.defaultSink ?? undefined;
	}

	function hasGroupUniformSink(group: AudioAppGroup, sinkId: number | string): boolean {
		return group.streams.length > 0 && group.streams.every((s) => s.endpointId === sinkId);
	}

	function toggleAppGroupExpanded(key: string): void {
		expandedAppGroups = { ...expandedAppGroups, [key]: !expandedAppGroups[key] };
	}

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
			routingGroupKey = null;
			expandedCardIndex = null;
			expandedAppGroups = {};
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
		if (routingGroupKey !== null) {
			routingGroupKey = null;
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
	const hasPactl = hasBinary('pactl');

	const defaultSinkIcon = $derived(
		audio?.defaultSink ? resolveEndpointIcon(audio.defaultSink, 'sink') : 'speaker'
	);
	const defaultSinkCategory = $derived(
		audio?.defaultSink ? resolveEndpointCategory(audio.defaultSink, 'sink') : 'Output'
	);

	const headerSubtitle = $derived.by(() => {
		if (!audio) return 'Unavailable';
		const sinkShort = truncate(audio.defaultSink?.name ?? 'Default Output', presentation === 'popover' ? 22 : 32);
		if (audio.muted) return `Muted · ${sinkShort}`;
		if (isOverdriveActive) return `${audio.volume}% Overdrive · ${sinkShort}`;
		return `${audio.volume}% · ${sinkShort}`;
	});

	const defaultSinkPorts = $derived(
		(audio?.defaultSink?.ports ?? []).filter((p) => p.available)
	);
	const activeBtCard = $derived.by(() => {
		if (!audio) return null;
		const defCardIdx = audio.defaultSink?.cardIndex;
		const byDef =
			defCardIdx !== undefined
				? audio.cards.find((c) => c.index === defCardIdx && c.isBluetooth)
				: undefined;
		return byDef ?? audio.cards.find((c) => c.isBluetooth && c.activeProfile?.includes('a2dp')) ?? null;
	});
	const activeBtCodecs = $derived(
		activeBtCard ? (audio?.btCodecs?.[activeBtCard.name] ?? []) : []
	);
	const activeBtCodec = $derived(
		activeBtCard ? (audio?.btActiveCodec?.[activeBtCard.name] ?? null) : null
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

	function streamMenuItems(st: AudioStreamInfo): ContextMenuItem[] {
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

		items.push({ id: 'sep-cp', label: '', separator: true });
		items.push({
			id: 'copy',
			label: 'Copy App Name',
			icon: 'content_copy',
			action: () => clipboard.writeText(st.name)
		});
		return items;
	}
</script>

{#snippet renderAppIcon(
	hint: { iconName?: string | null; appId?: string; name?: string },
	muted: boolean,
	activeStream: boolean,
	size: number,
	role: 'playback' | 'capture' = 'playback'
)}
	{@const resolved = resolveStreamAppIcon(hint, role)}
	{@const px = size >= 28 ? 18 : 15}
	<box
		class="audio-app-avatar"
		class:sm={size < 28}
		class:active={!muted && activeStream}
		class:muted={muted}
		width-request={size}
		height-request={size}
		hexpand={false}
		vexpand={false}
		halign="center"
		valign="center"
	>
		{#if resolved.kind === 'file'}
			<image file={resolved.value} pixel-size={px} halign="center" valign="center" accessible-role="presentation" />
		{:else if resolved.kind === 'theme'}
			<image icon-name={resolved.value} pixel-size={px} halign="center" valign="center" accessible-role="presentation" />
		{:else}
			<MatIcon
				name={muted ? (role === 'capture' ? 'mic_off' : 'volume_off') : resolved.value}
				size={px - 2}
				center
				class={muted ? 'shell-muted' : activeStream ? 'shell-primary-icon' : 'shell-muted'}
			/>
		{/if}
	</box>
{/snippet}

{#snippet renderStreamRow(st: AudioStreamInfo, compactLabel = false)}
	{@const currentSink = audio?.sinks.find((s) => s.id === st.endpointId) ?? audio?.defaultSink}
	{@const isRouting = routingStreamId === st.id && (audio?.sinks.length ?? 0) > 1}
	{@const displayTitle = compactLabel ? st.mediaName || st.name : st.name}
	{@const dragKey = `stream-${String(st.id)}`}
	{@const isDragging = draggingTargetKey === dragKey}
	{@const isOver = !st.muted && st.volume > 100}
	<box
		orientation="vertical"
		spacing={6}
		class={compactLabel ? 'audio-substream-row' : 'shell-card compact audio-stream-card'}
		class:active-stream={!compactLabel && !st.muted && st.active}
		class:muted-stream={!compactLabel && st.muted}
		{@attach contextMenuTrigger(() => streamCtxMenus[dragKey] ?? null)}
	>
		<centerbox>
			<box type="start" spacing={8} valign="center">
				{#if !compactLabel}
					{@render renderAppIcon(st, st.muted, st.active, 28, 'playback')}
				{/if}
				<box orientation="vertical" spacing={0} valign="center">
					<label
						xalign={0}
						class="audio-stream-title"
						ellipsize="end"
						width-chars={1}
						max-width-chars={compactNameMaxChars}
					>
						{displayTitle}
					</label>
					{#if !compactLabel && (st.mediaName || (currentSink && (audio?.sinks.length ?? 0) === 1))}
						<label
							xalign={0}
							class="shell-pop-sub"
							ellipsize="end"
							width-chars={1}
							max-width-chars={nameMaxChars}
						>
							{st.mediaName || currentSink?.name}
						</label>
					{/if}
				</box>
			</box>
			<box type="end" spacing={4} valign="center">
				<label
					xalign={0.5}
					class="audio-pct-badge compact shell-num"
					class:dragging={isDragging}
					class:overdrive={isOver}
					class:muted={st.muted}
				>
					{st.muted ? 'Mute' : `${st.volume}%`}
				</label>
				<button
					class="shell-micro-btn"
					valign="center"
					focusable
					aria-label={`More actions for ${displayTitle}`}
					aria-haspopup={true}
					tooltip="Stream actions"
					onclick={() => streamCtxMenus[dragKey]?.open()}
				>
					<ContextMenu
						label={`${displayTitle} stream actions`}
						items={streamMenuItems(st)}
						onbind={(api) => (streamCtxMenus[dragKey] = api)}
					/>
					<MatIcon name="more_vert" size={14} class="shell-muted" />
				</button>
			</box>
		</centerbox>

		<box spacing={6} valign="center">
			<button
				class="shell-icon-btn sm"
				class:on={!st.muted}
				focusable
				aria-pressed={!st.muted}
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
			{#if (audio?.sinks.length ?? 0) > 1}
				<button
					class="shell-chip sm audio-route-btn"
					class:on={isRouting}
					focusable
					aria-expanded={isRouting}
					aria-label={`Route ${displayTitle} output device`}
					tooltip={`Output: ${currentSink?.name ?? 'Default'} · Click to route`}
					onclick={() => (routingStreamId = routingStreamId === st.id ? null : st.id)}
				>
					<box spacing={4} valign="center">
						<MatIcon name={currentSink ? resolveEndpointIcon(currentSink, 'sink') : 'alt_route'} size={13} />
						<label>{truncate(currentSink?.name ?? 'Route', 8)}</label>
						<MatIcon name={isRouting ? 'expand_less' : 'expand_more'} size={13} />
					</box>
				</button>
			{/if}
		</box>

		<revealer
			reveal-child={isRouting}
			transition-type="slide-down"
			transition-duration={scaleDuration(180)}
		>
			<box
				class="shell-card well compact audio-route-well"
				orientation="vertical"
				spacing={3}
				accessible-role="listbox"
				aria-label={`Route ${displayTitle} output device`}
			>
				<label xalign={0} class="shell-section-label">ROUTE {displayTitle.toUpperCase()} TO</label>
				{#each audio?.sinks ?? [] as sink (sink.id)}
					{@const isRouted = st.endpointId === sink.id}
					<button
						class="shell-list-btn"
						class:selected={isRouted}
						focusable
						role="option"
						aria-selected={isRouted}
						aria-label={`Route ${displayTitle} to ${sink.name}`}
						tooltip={sink.name}
						onclick={() => {
							void audio?.moveStream(st.id, sink.id);
							routingStreamId = null;
						}}
					>
						<centerbox>
							<box type="start" spacing={6} valign="center">
								<MatIcon
									name={resolveEndpointIcon(sink, 'sink')}
									size={14}
									class={isRouted ? 'shell-primary-icon' : 'shell-muted'}
								/>
								<label xalign={0} ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>{sink.name}</label>
							</box>
							<box type="end" spacing={4} valign="center">
								{#if sink.isDefault}
									<label class="shell-badge">Default</label>
								{/if}
								{#if isRouted}
									<MatIcon name="check_circle" size={14} class="shell-primary-icon" />
								{/if}
							</box>
						</centerbox>
					</button>
				{/each}
			</box>
		</revealer>
	</box>
{/snippet}

<box
	{@attach shortcut('Escape', handlePanelEscape, { scope: 'local', phase: 'capture' })}
	class="audio-panel audio-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 356 : undefined}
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
					Native audio helper missing — using basic wpctl fallback.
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
			spacing={8}
		>
			<box class="audio-device-static" spacing={9} valign="center">
				<box
					class="cc-device-avatar"
					class:on={!audio.muted}
					width-request={30}
					height-request={30}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<MatIcon name={defaultSinkIcon} size={15} center class={audio.muted ? 'shell-muted' : ''} />
				</box>
				<box orientation="vertical" spacing={0} hexpand valign="center">
					<label
						xalign={0}
						class="shell-pop-title"
						ellipsize="end"
						width-chars={1}
						max-width-chars={nameMaxChars}
					>
						{audio.defaultSink?.name ?? 'Default Output'}
					</label>
					<label xalign={0} class="shell-pop-sub">
						{audio.defaultSink?.isBluetooth ? 'Bluetooth' : defaultSinkCategory}
					</label>
				</box>
			</box>

			<!-- Master Volume Slider Row -->
			<box spacing={8} valign="center">
				<button
					class="shell-icon-btn sm"
					class:on={!audio.muted}
					focusable
					aria-pressed={!audio.muted}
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
				<label
					xalign={0.5}
					class="audio-pct-badge shell-num"
					class:dragging={volDragging}
					class:overdrive={isOverdriveActive}
					class:muted={audio.muted}
				>
					{audio.muted ? 'Mute' : `${audio.volume}%`}
				</label>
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
			maxContentHeight={presentation === 'subpage' ? 420 : presentation === 'popover' ? 300 : undefined}
			propagateNaturalHeight={presentation === 'popover' || presentation === 'subpage'}
		>
			{#if showSections && audio}
				<box orientation="vertical" spacing={10} valign="start">

						<!-- OUTPUT DEVICES LIST -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="shell-section-label">OUTPUT DEVICES ({audio.sinks.length})</label>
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
								<box class="shell-card compact" orientation="vertical" spacing={2}>
									{#each audio.sinks as sink (sink.id)}
										{@const icon = resolveEndpointIcon(sink, 'sink')}
										{@const cat = resolveEndpointCategory(sink, 'sink')}
										<ActionRow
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
											<centerbox>
												<box type="start" spacing={8} valign="center">
													<box
														class="cc-device-avatar"
														class:on={sink.isDefault}
														width-request={28}
														height-request={28}
														hexpand={false}
														vexpand={false}
														halign="center"
														valign="center"
													>
														<MatIcon name={icon} size={15} center class={sink.isDefault ? '' : 'shell-muted'} />
													</box>
													<box orientation="vertical" spacing={0} valign="center">
														<label xalign={0} ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>{sink.name}</label>
														<label xalign={0} class="shell-pop-sub">
															{sink.isBluetooth ? 'Bluetooth' : cat}{sink.muted ? ' · Muted' : sink.volume !== undefined ? ` · ${sink.volume}%` : ''}
														</label>
													</box>
												</box>
												<box type="end" spacing={5} valign="center">
													{#if sink.isDefault}
														<label class="shell-badge accent">Active</label>
														<MatIcon name="check_circle" size={15} class="shell-primary-icon" />
													{/if}
												</box>
											</centerbox>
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

						{#if groupedStreams.length > 0}
							<box orientation="vertical" spacing={5}>
								<centerbox>
									<label type="start" xalign={0} class="shell-section-label">
										APP VOLUMES ({groupedStreams.length})
									</label>
									<label type="end" class="shell-pop-sub shell-num">
										{audio.streams.length} stream{audio.streams.length === 1 ? '' : 's'}
									</label>
								</centerbox>
								<box orientation="vertical" spacing={6}>
									{#each groupedStreams as group (group.key)}
										{#if group.streams.length === 1}
											{@render renderStreamRow(group.primaryStream, false)}
										{:else}
											{@const isGroupOpen = Boolean(expandedAppGroups[group.key])}
											{@const isRoutingGrp = routingGroupKey === group.key && audio.sinks.length > 1}
											{@const groupSink = resolveGroupSink(group)}
											{@const grpDragKey = `group-${group.key}`}
											{@const grpDragging = draggingTargetKey === grpDragKey}
											{@const grpOver = !group.muted && group.volume > 100}
											<box
												orientation="vertical"
												spacing={6}
												class="shell-card compact audio-stream-card"
												class:active-stream={!group.muted && group.active}
												class:muted-stream={group.muted}
											>
												<centerbox>
													<box type="start" spacing={8} valign="center">
														{@render renderAppIcon(group, group.muted, group.active, 28, 'playback')}
														<box orientation="vertical" spacing={0} valign="center">
															<box spacing={5} valign="center">
																<label
																	xalign={0}
																	class="audio-stream-title"
																	ellipsize="end"
																	width-chars={1}
																	max-width-chars={compactNameMaxChars}
																>
																	{group.name}
																</label>
																<label class="shell-badge shell-num">{group.streams.length} streams</label>
															</box>
															<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>
																{group.active ? 'Playing' : 'Idle'}{groupSink ? ` · ${groupSink.name}` : ''}
															</label>
														</box>
													</box>
													<box type="end" spacing={4} valign="center">
														<label
															xalign={0.5}
															class="audio-pct-badge compact shell-num"
															class:dragging={grpDragging}
															class:overdrive={grpOver}
															class:muted={group.muted}
														>
															{group.muted ? 'Mute' : `${group.volume}%`}
														</label>
														<button
															class="shell-icon-btn sm"
															class:on={isGroupOpen}
															focusable
															aria-expanded={isGroupOpen}
															aria-label={`Expand ${group.streams.length} ${group.name} streams`}
															tooltip={isGroupOpen ? 'Hide individual streams' : 'Show individual streams & routing'}
															onclick={() => toggleAppGroupExpanded(group.key)}
														>
															<MatIcon name={isGroupOpen ? 'expand_less' : 'expand_more'} size={15} />
														</button>
													</box>
												</centerbox>

												<box spacing={6} valign="center">
													<button
														class="shell-icon-btn sm"
														class:on={!group.muted}
														focusable
														aria-pressed={!group.muted}
														aria-label={group.muted ? `Unmute all ${group.name}` : `Mute all ${group.name}`}
														tooltip={group.muted ? `Unmute all ${group.name}` : `Mute all ${group.name}`}
														onclick={() => void toggleGroupMute(group)}
													>
														<MatIcon name={group.muted ? 'volume_off' : 'volume_up'} size={14} />
													</button>
													<Slider
														size="sm"
														label={`${group.name} group volume`}
														valueText={group.muted ? 'Muted' : `${group.volume}%`}
														min={0}
														max={150}
														step={1}
														{wheelStep}
														stickyDetent={100}
														detentPullPx={14}
														muted={group.muted}
														value={group.volume}
														oninput={(v: number) => void setGroupVolume(group, v)}
														ondragstate={(d: boolean) => setDragTarget(grpDragKey, d)}
													/>
													{#if audio.sinks.length > 1}
														<button
															class="shell-chip sm audio-route-btn"
															class:on={isRoutingGrp}
															focusable
															aria-expanded={isRoutingGrp}
															aria-label={`Route all ${group.name} streams`}
															tooltip={`Route all ${group.name} streams`}
															onclick={() => (routingGroupKey = isRoutingGrp ? null : group.key)}
														>
															<box spacing={4} valign="center">
																<MatIcon name={groupSink ? resolveEndpointIcon(groupSink, 'sink') : 'alt_route'} size={13} />
																<label>{truncate(groupSink?.name ?? 'Route', 8)}</label>
																<MatIcon name={isRoutingGrp ? 'expand_less' : 'expand_more'} size={13} />
															</box>
														</button>
													{/if}
												</box>

												<revealer
													reveal-child={isRoutingGrp}
													transition-type="slide-down"
													transition-duration={scaleDuration(180)}
												>
													<box
														class="shell-card well compact audio-route-well"
														orientation="vertical"
														spacing={3}
														accessible-role="listbox"
														aria-label={`Route all ${group.name} streams`}
													>
														<label xalign={0} class="shell-section-label">ROUTE ALL {group.name.toUpperCase()} TO</label>
														{#each audio.sinks as sink (sink.id)}
															{@const isRouted = hasGroupUniformSink(group, sink.id)}
															<button
																class="shell-list-btn"
																class:selected={isRouted}
																focusable
																role="option"
																aria-selected={isRouted}
																aria-label={`Route all ${group.name} streams to ${sink.name}`}
																tooltip={sink.name}
																onclick={() => {
																	void routeGroupToSink(group, sink.id);
																	routingGroupKey = null;
																}}
															>
																<centerbox>
																	<box type="start" spacing={6} valign="center">
																		<MatIcon
																			name={resolveEndpointIcon(sink, 'sink')}
																			size={14}
																			class={isRouted ? 'shell-primary-icon' : 'shell-muted'}
																		/>
																		<label xalign={0} ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>{sink.name}</label>
																	</box>
																	<box type="end" spacing={4} valign="center">
																		{#if sink.isDefault}
																			<label class="shell-badge">Default</label>
																		{/if}
																		{#if isRouted}
																			<MatIcon name="check_circle" size={14} class="shell-primary-icon" />
																		{/if}
																	</box>
																</centerbox>
															</button>
														{/each}
													</box>
												</revealer>

												<revealer
													reveal-child={isGroupOpen}
													transition-type="slide-down"
													transition-duration={scaleDuration(180)}
												>
													<box class="shell-card well compact audio-group-substreams" orientation="vertical" spacing={6}>
														{#each group.streams as st (st.id)}
															{@render renderStreamRow(st, true)}
														{/each}
													</box>
												</revealer>
											</box>
										{/if}
									{/each}
								</box>
							</box>
						{/if}

						{#if activeBtCard && activeBtCodecs.length > 0}
							{@const codecCols = Math.min(3, Math.max(1, activeBtCodecs.length))}
							<box orientation="vertical" spacing={5}>
								<label xalign={0} class="shell-section-label">BLUETOOTH CODEC</label>
								<box class="shell-card compact" orientation="vertical" spacing={4}>
									<grid
										column-homogeneous
										column-spacing={5}
										row-spacing={5}
										accessible-role="group"
										aria-label={`A2DP codecs for ${activeBtCard.description}`}
									>
										{#each activeBtCodecs as codec, idx (codec.name)}
											{@const selected = activeBtCodec === codec.name}
											<button
												col={idx % codecCols}
												row={Math.floor(idx / codecCols)}
												class="shell-chip sm"
												class:on={selected}
												hexpand
												focusable
												aria-pressed={selected}
												aria-label={`Switch Bluetooth codec to ${codec.description}`}
												tooltip={codec.description}
												onclick={() => void audio.setBluetoothCodec?.(activeBtCard.name, codec.name)}
											>
												{codec.name.toUpperCase().replace(/_/g, '-')}
											</button>
										{/each}
									</grid>
								</box>
							</box>
						{/if}

						<!-- MONO AUDIO QUICK ROW -->
						{#if audio.nativeHelperAvailable || hasPactl}
							<box class="shell-card compact" orientation="vertical" spacing={0}>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<box
											class="cc-device-avatar"
											class:on={audio.monoAudio}
											width-request={28}
											height-request={28}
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
						{/if}

						<!-- COLLAPSIBLE CARD PROFILES -->
						{#if switchableCards.length > 0}
							<box orientation="vertical" spacing={5}>
								<label xalign={0} class="shell-section-label">CARD PROFILES</label>
								<box class="shell-card compact" orientation="vertical" spacing={4}>
									{#each switchableCards as { card, availableProfiles } (card.index)}
										{@const activeProfObj = card.profiles.find((p) => p.name === card.activeProfile)}
										{@const isExpanded = expandedCardIndex === card.index}
										<box orientation="vertical" spacing={0}>
											<button
												class="shell-list-btn"
												class:selected={isExpanded}
												focusable
												aria-expanded={isExpanded}
												aria-label={`Change audio profile for ${card.description}`}
												tooltip={`${card.description} · ${activeProfObj?.description ?? card.activeProfile ?? 'Default'}`}
												onclick={() => (expandedCardIndex = isExpanded ? null : card.index)}
											>
												<centerbox>
													<box type="start" spacing={7} valign="center">
														<MatIcon
															name={card.isBluetooth ? 'bluetooth_audio' : 'tune'}
															size={15}
															class={card.index === audio.defaultSink?.cardIndex ? 'shell-primary-icon' : 'shell-muted'}
														/>
														<box orientation="vertical" spacing={0}>
															<label xalign={0} ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>{card.description}</label>
															<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1} max-width-chars={nameMaxChars}>
																{activeProfObj?.description ?? card.activeProfile ?? 'Default'}
															</label>
														</box>
													</box>
													<MatIcon
														type="end"
														name={isExpanded ? 'expand_less' : 'expand_more'}
														size={16}
														class="shell-muted"
													/>
												</centerbox>
											</button>

											<revealer
												reveal-child={isExpanded}
												transition-type="slide-down"
												transition-duration={scaleDuration(180)}
											>
												<box class="shell-card well compact audio-route-well" orientation="vertical" spacing={2}>
													{#each availableProfiles as prof (prof.name)}
														{@const isActiveProf = card.activeProfile === prof.name}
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
																	{prof.description}
																</label>
																{#if isActiveProf}
																	<MatIcon type="end" name="check_circle" size={14} class="shell-primary-icon" />
																{/if}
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
