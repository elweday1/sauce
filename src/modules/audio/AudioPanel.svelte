<script lang="ts">
	/**
	 * Flagship PipeWire Audio Mixer Panel (`src/modules/audio/AudioPanel.svelte`).
	 *
	 * - Hero Master Output Card: Active device icon + name + instant mute button + full-width
	 *   Slider with 100% sticky detent (up to 150% overdrive) + percentage badge +
	 *   1-click expandable output device list (`<revealer transition-type="slide-down">`).
	 * - Clean Segmented Tabs (`Output` | `Input` | `Apps`) via `SegmentedControl`:
	 *   - `Output`: Output Ports, Bluetooth A2DP Codecs, Mono Audio downmix, and collapsible Card Profiles.
	 *   - `Input`: Microphone hero card (mute, input volume slider, noise suppression) + Input Device switcher.
	 *   - `Apps`: Per-App Streams Mixer with icon/glyph, name, mute toggle, per-stream slider, and 1-click routing.
	 */
	import type { AudioContract, AudioStreamInfo } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { scaleDuration } from '#ui/motion';
	import { hasBinary } from '#host';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		MatIcon,
		Slider,
		PopoverHeader,
		SegmentedControl,
		truncate,
		type ContextMenuItem,
		type SegmentOption
	} from '#ui';
	import {
		audioVolumeIcon,
		getAudioContext,
		resolveEndpointCategory,
		resolveEndpointIcon,
		type AudioConfig
	} from './index.ts';

	let {
		ctx,
		host,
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

	type AudioTab = 'output' | 'input' | 'apps';

	let activeTab = $state<AudioTab>('output');
	let volDragging = $state(false);
	let micDragging = $state(false);
	let outputPickerOpen = $state(false);
	let routingStreamId = $state<string | number | null>(null);
	let expandedCardIndex = $state<number | null>(null);
	let listReady = $state(true);

	// Defer heavy tab body mount by 1 frame when popover opens so open animation stays silky
	$effect(() => {
		if (!active) {
			listReady = false;
			outputPickerOpen = false;
			routingStreamId = null;
			return;
		}
		const id = setTimeout(() => {
			listReady = true;
		}, 16);
		return () => clearTimeout(id);
	});

	const volIcon = $derived(audio ? audioVolumeIcon(audio.volume, audio.muted) : 'volume_off');
	const isOverdriveActive = $derived(Boolean(audio && !audio.muted && audio.volume > 100));
	const hasPactl = hasBinary('pactl');

	const defaultSinkIcon = $derived(
		audio?.defaultSink ? resolveEndpointIcon(audio.defaultSink, 'sink') : 'speaker'
	);
	const defaultSinkCategory = $derived(
		audio?.defaultSink ? resolveEndpointCategory(audio.defaultSink, 'sink') : 'Output'
	);

	const tabOptions = $derived<Array<SegmentOption<AudioTab>>>([
		{ id: 'output', label: 'Output', icon: 'speaker' },
		{ id: 'input', label: 'Input', icon: audio?.micMuted ? 'mic_off' : 'mic' },
		{
			id: 'apps',
			label: (audio?.streams.length ?? 0) > 0 ? `Apps (${audio!.streams.length})` : 'Apps',
			icon: 'graphic_eq'
		}
	]);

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

<box
	class="audio-panel audio-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 356 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Audio Mixer and Devices"
>
	{#if presentation !== 'popover'}
		<PopoverHeader
			title="Audio"
			subtitle={audio ? truncate(audio.defaultSink?.name ?? 'Default Output', 28) : 'Unavailable'}
			icon="volume_up"
			showBack={Boolean(handleBack)}
			onback={handleBack}
		>
			{#snippet actions()}
				{#if audio}
					<button
						class="shell-icon-btn sm"
						class:on={audio.micMuted}
						focusable
						aria-pressed={audio.micMuted}
						aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
						tooltip={audio.micMuted ? 'Microphone Muted · Click to Unmute' : 'Mute Microphone'}
						onclick={() => void audio.toggleMicMute()}
					>
						<MatIcon name={audio.micMuted ? 'mic_off' : 'mic'} size={15} />
					</button>
				{/if}
			{/snippet}
		</PopoverHeader>
	{/if}

	{#if !audio}
		<box class="shell-card audio-empty-state" orientation="vertical" spacing={6} halign="fill">
			<MatIcon name="volume_off" size={24} class="shell-muted" />
			<label class="shell-pop-sub" halign="center">No audio provider connected</label>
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

		<!-- 1. HERO MASTER OUTPUT CARD (with 1-click expandable output device list) -->
		<box
			class="audio-hero-card"
			class:overdrive={isOverdriveActive}
			class:muted={audio.muted}
			orientation="vertical"
			spacing={8}
		>
			<!-- Active Output Selector Header -->
			<button
				class="audio-device-picker-btn"
				class:open={outputPickerOpen}
				hexpand
				focusable
				disabled={audio.sinks.length === 0}
				aria-expanded={outputPickerOpen}
				aria-label={`Active output ${audio.defaultSink?.name ?? 'Default Output'}. Click to switch output device.`}
				tooltip={audio.sinks.length > 1 ? 'Click to switch output device' : audio.defaultSink?.name ?? 'Default Output'}
				onclick={() => (outputPickerOpen = !outputPickerOpen)}
			>
				<centerbox>
					<box type="start" spacing={9} valign="center">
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
						<box orientation="vertical" spacing={0} valign="center">
							<label xalign={0} class="shell-pop-title" ellipsize="end" max-width-chars={23}>
								{audio.defaultSink?.name ?? 'Default Output'}
							</label>
							<label xalign={0} class="shell-pop-sub">
								{audio.defaultSink?.isBluetooth ? 'Bluetooth' : defaultSinkCategory}{audio.sinks.length > 1 ? ` · ${audio.sinks.length} outputs` : ''}
							</label>
						</box>
					</box>
					{#if audio.sinks.length > 1}
						<MatIcon
							type="end"
							name={outputPickerOpen ? 'expand_less' : 'expand_more'}
							size={17}
							class="shell-muted"
						/>
					{/if}
				</centerbox>
			</button>

			<!-- Master Volume Slider Row -->
			<box spacing={8} valign="center">
				<button
					class="shell-icon-btn sm"
					class:on={!audio.muted}
					focusable
					aria-pressed={audio.muted}
					aria-label={audio.muted ? 'Unmute audio output' : 'Mute audio output'}
					tooltip={audio.muted ? 'Unmute' : 'Mute'}
					onclick={() => void audio.toggleMute()}
				>
					<MatIcon name={volIcon} size={16} />
				</button>
				<Slider
					label="Master Output Volume"
					valueText={audio.muted ? 'Muted' : `${audio.volume}%`}
					min={0}
					max={150}
					step={1}
					wheelStep={5}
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

			{#if isOverdriveActive}
				<box class="audio-overdrive-warn" spacing={6} valign="center" accessible-role="status">
					<MatIcon name="bolt" size={14} class="shell-warn-icon" />
					<label xalign={0} hexpand wrap class="shell-pop-sub">
						Overdrive {audio.volume}% — pull back to the 100% detent for nominal output.
					</label>
				</box>
			{/if}

			<!-- 1-Click Expandable Output Device List -->
			<revealer
				reveal-child={outputPickerOpen && audio.sinks.length > 0}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="audio-picker-reveal" orientation="vertical" spacing={3}>
					{#each audio.sinks as sink (sink.id)}
						{@const icon = resolveEndpointIcon(sink, 'sink')}
						{@const cat = resolveEndpointCategory(sink, 'sink')}
						<ActionRow
							selected={sink.isDefault}
							label={`${sink.name}, ${cat}${sink.isDefault ? ', default output' : ''}`}
							tooltip={`${sink.name} · ${cat}`}
							onclick={() => {
								void audio.setDefaultSink(sink.id);
								outputPickerOpen = false;
							}}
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
										width-request={26}
										height-request={26}
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
									>
										<MatIcon name={icon} size={14} center class={sink.isDefault ? '' : 'shell-muted'} />
									</box>
									<box orientation="vertical" spacing={0} valign="center">
										<label xalign={0} ellipsize="end" max-width-chars={22}>{sink.name}</label>
										<label xalign={0} class="shell-pop-sub">
											{sink.isBluetooth ? 'Bluetooth' : cat}{sink.muted ? ' · Muted' : sink.volume !== undefined ? ` · ${sink.volume}%` : ''}
										</label>
									</box>
								</box>
								{#if sink.isDefault}
									<MatIcon type="end" name="check_circle" size={15} class="shell-primary-icon" />
								{/if}
							</centerbox>
						</ActionRow>
					{/each}
				</box>
			</revealer>
		</box>

		<!-- 2. CLEAN SEGMENTED TABS (Output | Input | Apps) -->
		<SegmentedControl
			label="Audio section"
			options={tabOptions}
			value={activeTab}
			onchange={(tab: AudioTab) => (activeTab = tab)}
		/>

		<!-- 3. TAB CONTENT -->
		<scrolledwindow
			vexpand={presentation !== 'popover'}
			min-content-height={presentation === 'subpage' || presentation === 'settings' ? 220 : undefined}
			max-content-height={presentation === 'subpage' ? 420 : presentation === 'popover' ? 300 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage' || presentation === 'settings'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={10} valign="start">
				{#if listReady}
					{#if activeTab === 'output'}
						<!-- OUTPUT DEVICES LIST -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="shell-section-label">OUTPUT DEVICES ({audio.sinks.length})</label>
							{#if audio.sinks.length === 0}
								<box class="shell-card audio-empty-state" orientation="vertical" spacing={4} halign="fill">
									<label class="shell-pop-sub" halign="center">No output devices detected</label>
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
														<label xalign={0} ellipsize="end" max-width-chars={21}>{sink.name}</label>
														<label xalign={0} class="shell-pop-sub">
															{sink.isBluetooth ? 'Bluetooth' : cat}{sink.muted ? ' · Muted' : sink.volume !== undefined ? ` · ${sink.volume}%` : ''}
														</label>
													</box>
												</box>
												{#if sink.isDefault}
													<MatIcon type="end" name="check_circle" size={15} class="shell-primary-icon" />
												{/if}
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
													<label xalign={0} ellipsize="end" max-width-chars={24}>{port.description}</label>
												</box>
												{#if isActivePort}
													<MatIcon type="end" name="check" size={14} class="shell-primary-icon" />
												{/if}
											</centerbox>
										</button>
									{/each}
								</box>
							</box>
						{/if}

						{#if activeBtCard && activeBtCodecs.length > 0}
							<box orientation="vertical" spacing={5}>
								<label xalign={0} class="shell-section-label">BLUETOOTH CODEC</label>
								<box class="shell-card compact" orientation="vertical" spacing={4}>
									<box spacing={5} halign="start" accessible-role="group" aria-label={`A2DP codecs for ${activeBtCard.description}`}>
										{#each activeBtCodecs as codec (codec.name)}
											{@const selected = activeBtCodec === codec.name}
											<button
												class="shell-chip sm"
												class:on={selected}
												focusable
												aria-pressed={selected}
												aria-label={`Switch Bluetooth codec to ${codec.description}`}
												tooltip={codec.description}
												onclick={() => void audio.setBluetoothCodec?.(activeBtCard.name, codec.name)}
											>
												{codec.name.toUpperCase().replace(/_/g, '-')}
											</button>
										{/each}
									</box>
								</box>
							</box>
						{/if}

						<!-- MONO AUDIO QUICK ROW -->
						{#if audio.nativeHelperAvailable || hasPactl}
							<box class="shell-card compact" orientation="vertical" spacing={0}>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<MatIcon
											name="hearing"
											size={15}
											class={audio.monoAudio ? 'shell-primary-icon' : 'shell-muted'}
										/>
										<box orientation="vertical" spacing={0}>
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
															<label xalign={0} ellipsize="end" max-width-chars={22}>{card.description}</label>
															<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={24}>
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
												transition-duration={scaleDuration(160)}
											>
												<box class="audio-route-well" orientation="vertical" spacing={2}>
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
																<label type="start" xalign={0} ellipsize="end" max-width-chars={25}>
																	{prof.description}
																</label>
																{#if isActiveProf}
																	<MatIcon type="end" name="check" size={14} class="shell-primary-icon" />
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
					{:else if activeTab === 'input'}
						<!-- INPUT / MICROPHONE CARD -->
						<box class="audio-hero-card" class:muted={audio.micMuted} orientation="vertical" spacing={8}>
							<centerbox>
								<box type="start" spacing={8} valign="center">
									<box
										class="cc-device-avatar"
										class:on={!audio.micMuted}
										width-request={28}
										height-request={28}
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
									>
										<MatIcon
											name={audio.micMuted ? 'mic_off' : 'mic'}
											size={15}
											center
											class={audio.micMuted ? 'shell-muted' : ''}
										/>
									</box>
									<box orientation="vertical" spacing={0}>
										<label xalign={0} class="shell-pop-title" ellipsize="end" max-width-chars={22}>
											{audio.defaultSource?.name ?? 'Default Microphone'}
										</label>
										<label xalign={0} class="shell-pop-sub">
											{audio.micMuted ? 'Muted' : audio.privacy.micActive ? 'In use' : 'Ready'}
										</label>
									</box>
								</box>
								<label
									type="end"
									xalign={0.5}
									class="audio-pct-badge shell-num"
									class:dragging={micDragging}
									class:muted={audio.micMuted}
								>
									{audio.micMuted ? 'Mute' : `${audio.micVolume}%`}
								</label>
							</centerbox>

							<box spacing={8} valign="center">
								<button
									class="shell-icon-btn sm"
									class:on={!audio.micMuted}
									focusable
									aria-pressed={audio.micMuted}
									aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
									tooltip={audio.micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
									onclick={() => void audio.toggleMicMute()}
								>
									<MatIcon name={audio.micMuted ? 'mic_off' : 'mic'} size={15} />
								</button>
								<Slider
									size="sm"
									label="Microphone Input Volume"
									valueText={audio.micMuted ? 'Muted' : `${audio.micVolume}%`}
									min={0}
									max={150}
									step={1}
									wheelStep={5}
									stickyDetent={100}
									detentPullPx={14}
									muted={audio.micMuted}
									value={audio.micVolume}
									oninput={(v: number) => void audio.setMicVolume(v)}
									ondragstate={(dragging: boolean) => (micDragging = dragging)}
								/>
							</box>

							{#if audio.noiseSuppressionAvailable && audio.setNoiseSuppression}
								<centerbox margin-top={2}>
									<box type="start" spacing={7} valign="center">
										<MatIcon
											name="noise_control_off"
											size={14}
											class={audio.noiseSuppression ? 'shell-primary-icon' : 'shell-muted'}
										/>
										<label xalign={0} class="shell-pop-sub">Noise Suppression</label>
									</box>
									<switch
										type="end"
										active={Boolean(audio.noiseSuppression)}
										valign="center"
										aria-label="Toggle microphone noise suppression"
										onstate-set={(_w: any, next: boolean) => {
											if (next !== Boolean(audio.noiseSuppression)) {
												void audio.setNoiseSuppression?.(next);
											}
											return false;
										}}
									/>
								</centerbox>
							{/if}
						</box>

						<!-- INPUT DEVICES SWITCHER -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="shell-section-label">INPUT DEVICES ({audio.sources.length})</label>
							{#if audio.sources.length === 0}
								<box class="shell-card audio-empty-state" orientation="vertical" spacing={4} halign="fill">
									<MatIcon name="mic_off" size={22} class="shell-muted" />
									<label class="shell-pop-sub" halign="center">No input microphones detected</label>
								</box>
							{:else}
								<box class="shell-card compact" orientation="vertical" spacing={2}>
									{#each audio.sources as src (src.id)}
										{@const icon = resolveEndpointIcon(src, 'source')}
										{@const cat = resolveEndpointCategory(src, 'source')}
										<ActionRow
											selected={src.isDefault}
											label={`${src.name}, ${cat}${src.isDefault ? ', default input' : ''}`}
											tooltip={`${src.name} · ${cat}`}
											onclick={() => void audio.setDefaultSource(src.id)}
											menuItems={[
												{
													id: 'def-src',
													label: 'Set as Default Input',
													icon: 'check_circle',
													checked: src.isDefault,
													action: () => void audio.setDefaultSource(src.id)
												},
												{
													id: 'copy-src',
													label: 'Copy Device Name',
													icon: 'content_copy',
													action: () => clipboard.writeText(src.name)
												}
											]}
										>
											<centerbox>
												<box type="start" spacing={8} valign="center">
													<box
														class="cc-device-avatar"
														class:on={src.isDefault}
														width-request={28}
														height-request={28}
														hexpand={false}
														vexpand={false}
														halign="center"
														valign="center"
													>
														<MatIcon name={icon} size={15} center class={src.isDefault ? '' : 'shell-muted'} />
													</box>
													<box orientation="vertical" spacing={0} valign="center">
														<label xalign={0} ellipsize="end" max-width-chars={21}>{src.name}</label>
														<label xalign={0} class="shell-pop-sub">
															{src.isBluetooth ? 'Bluetooth' : cat}{src.muted ? ' · Muted' : src.volume !== undefined ? ` · ${src.volume}%` : ''}
														</label>
													</box>
												</box>
												{#if src.isDefault}
													<MatIcon type="end" name="check_circle" size={15} class="shell-primary-icon" />
												{/if}
											</centerbox>
										</ActionRow>
									{/each}
								</box>
							{/if}
						</box>
					{:else}
						<!-- PER-APP STREAMS MIXER -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="shell-section-label">ACTIVE STREAMS ({audio.streams.length})</label>
							{#if audio.streams.length === 0}
								<box class="shell-card audio-empty-state" orientation="vertical" spacing={6} halign="fill">
									<MatIcon name="graphic_eq" size={24} class="shell-muted" />
									<label class="shell-pop-title" halign="center">No Active Audio Streams</label>
									<label class="shell-pop-sub" halign="center" wrap justify="center">
										Play audio in any app to control per-app volume and output routing here.
									</label>
								</box>
							{:else}
								<box orientation="vertical" spacing={6}>
									{#each audio.streams as st (st.id)}
										{@const currentSink = audio.sinks.find((s) => s.id === st.endpointId) ?? audio.defaultSink}
										{@const isRouting = routingStreamId === st.id && audio.sinks.length > 1}
										<box orientation="vertical" spacing={6} class="audio-stream-card">
											<ActionRow
												showMenuButton={true}
												label={`${st.name}${st.mediaName ? ` — ${st.mediaName}` : ''}, ${st.muted ? 'muted' : `${st.volume}%`}`}
												tooltip={`${st.name}${st.mediaName ? ` · ${st.mediaName}` : ''} · Click to mute, right-click to route`}
												menuItems={streamMenuItems(st)}
												onclick={() => void audio.toggleStreamMute(st.id)}
											>
												<centerbox>
													<box type="start" spacing={8} valign="center">
														<box
															class="cc-device-avatar"
															class:on={!st.muted && st.active}
															width-request={26}
															height-request={26}
															hexpand={false}
															vexpand={false}
															halign="center"
															valign="center"
														>
															<MatIcon
																name={st.muted ? 'volume_off' : 'graphic_eq'}
																size={14}
																center
																class={st.muted ? 'shell-muted' : st.active ? '' : 'shell-primary-icon'}
															/>
														</box>
														<box orientation="vertical" spacing={0}>
															<label xalign={0} ellipsize="end" max-width-chars={18}>{st.name}</label>
															{#if st.mediaName}
																<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={20}>
																	{st.mediaName}
																</label>
															{/if}
														</box>
													</box>
													<label type="end" class="shell-pop-sub shell-num">
														{st.muted ? 'Muted' : `${st.volume}%`}
													</label>
												</centerbox>
											</ActionRow>

											<box spacing={6} valign="center">
												<button
													class="shell-icon-btn sm"
													class:on={!st.muted}
													focusable
													aria-pressed={st.muted}
													aria-label={st.muted ? `Unmute ${st.name}` : `Mute ${st.name}`}
													onclick={() => void audio.toggleStreamMute(st.id)}
												>
													<MatIcon name={st.muted ? 'volume_off' : 'volume_up'} size={14} />
												</button>
												<Slider
													size="xs"
													label={`${st.name} volume`}
													valueText={st.muted ? 'Muted' : `${st.volume}%`}
													min={0}
													max={150}
													step={1}
													wheelStep={5}
													stickyDetent={100}
													detentPullPx={14}
													muted={st.muted}
													value={st.volume}
													oninput={(v: number) => void audio.setStreamVolume(st.id, v)}
												/>
												{#if audio.sinks.length > 1}
													<button
														class="shell-chip sm"
														class:on={isRouting}
														focusable
														aria-expanded={isRouting}
														aria-label={`Route ${st.name} output device`}
														tooltip={`Output: ${currentSink?.name ?? 'Default'}`}
														onclick={() => (routingStreamId = routingStreamId === st.id ? null : st.id)}
													>
														<box spacing={3} valign="center">
															<MatIcon name="alt_route" size={13} />
															<label>{truncate(currentSink?.name ?? 'Route', 8)}</label>
														</box>
													</button>
												{/if}
											</box>

											<revealer
												reveal-child={isRouting}
												transition-type="slide-down"
												transition-duration={scaleDuration(160)}
											>
												<box class="audio-route-well" orientation="vertical" spacing={3}>
													<label xalign={0} class="shell-section-label">ROUTE {st.name.toUpperCase()} TO</label>
													{#each audio.sinks as sink (sink.id)}
														{@const isRouted = st.endpointId === sink.id}
														<button
															class="shell-list-btn"
															class:selected={isRouted}
															focusable
															role="option"
															aria-selected={isRouted}
															aria-label={`Route ${st.name} to ${sink.name}`}
															onclick={() => {
																void audio.moveStream(st.id, sink.id);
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
																	<label xalign={0} ellipsize="end" max-width-chars={24}>{sink.name}</label>
																</box>
																{#if isRouted}
																	<MatIcon type="end" name="check" size={14} class="shell-primary-icon" />
																{/if}
															</centerbox>
														</button>
													{/each}
												</box>
											</revealer>
										</box>
									{/each}
								</box>
							{/if}
						</box>
					{/if}
				{/if}
			</box>
		</scrolledwindow>
	{/if}
</box>
