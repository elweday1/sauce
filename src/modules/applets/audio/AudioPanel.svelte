<script lang="ts">
	/**
	 * Uniform Audio Panel (`src/modules/applets/audio/AudioPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + `onBack?`.
	 * - Output sinks, Input sources + mic volume/mute, Per-App Stream Mixer (volume, mute, sink routing),
	 *   real Mono Audio downmix toggle, and >100% Overdrive toggle (up to 150%) with explicit speaker warning.
	 */
	import type { AudioContract, AudioStreamInfo } from '#modules/pipewire/types';
	import { copyToClipboard } from '#gtk';
	import { hasBinary } from '#host';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		MatIcon,
		MaterialSlider,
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

	type AudioTab = 'output' | 'input' | 'apps';

	let {
		ctx,
		host,
		presentation = 'popover',
		onBack,
		onback
	}: {
		ctx?: ModuleContext<AudioConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<AudioConfig>;
		presentation?: PresentationMode;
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

	let activeTab = $state<AudioTab>('output');
	let volDragging = $state(false);
	let micDragging = $state(false);
	let routingStreamId = $state<string | number | null>(null);
	let expandedCardIndex = $state<number | null>(null);

	const volIcon = $derived(audio ? audioVolumeIcon(audio.volume, audio.muted) : 'volume_off');
	const isOverdriveActive = $derived(Boolean(audio && !audio.muted && audio.volume > 100));
	const hasPactl = hasBinary('pactl');

	const defaultSinkPorts = $derived(
		(audio?.defaultSink?.ports ?? []).filter((p) => p.available)
	);
	const defaultSourcePorts = $derived(
		(audio?.defaultSource?.ports ?? []).filter((p) => p.available)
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

	const tabOptions = $derived<Array<SegmentOption<AudioTab>>>([
		{ id: 'output', label: 'Output', icon: 'speaker' },
		{ id: 'input', label: 'Input', icon: 'mic' },
		{
			id: 'apps',
			label: audio && audio.streams.length > 0 ? `Apps (${audio.streams.length})` : 'Apps',
			icon: 'tune'
		}
	]);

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
			action: () => copyToClipboard(st.name)
		});
		return items;
	}
</script>

<box
	class="audio-panel audio-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 352 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Audio Mixer and Devices"
>
	<PopoverHeader
		title="Audio"
		subtitle={truncate(audio?.defaultSink?.name ?? 'Default Output', 28)}
		icon="volume_up"
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if audio}
				{#if audio.nativeHelperAvailable || hasPactl}
					<button
						class="shell-icon-btn sm"
						class:on={audio.monoAudio}
						focusable
						aria-pressed={audio.monoAudio}
						aria-label="Toggle Mono Audio downmix"
						tooltip={audio.monoAudio ? 'Mono Audio: On · Click for Stereo' : 'Mono Audio Downmix'}
						onclick={() => void audio.setMonoAudio(!audio.monoAudio)}
					>
						<MatIcon name="hearing" size={15} />
					</button>
				{/if}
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

	{#if !audio}
		<box class="shell-card" orientation="vertical" spacing={6} halign="center" margin={14}>
			<MatIcon name="volume_off" size={24} class="shell-muted" />
			<label class="shell-pop-sub">No audio provider connected</label>
		</box>
	{:else}
		{#if audio.nativeHelperAvailable === false}
			<box class="shell-card accent compact" spacing={8} valign="center" accessible-role="status">
				<MatIcon name="warning" size={16} class="shell-warn-icon" />
				<label xalign={0} hexpand wrap class="shell-pop-sub">
					Native audio helper missing — using basic wpctl fallback (build shell-audio for full device &amp; stream lists).
				</label>
			</box>
		{/if}

		<!-- MASTER OUTPUT SLIDER -->
		<box class="shell-card audio-slider-card" orientation="vertical" spacing={6}>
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
				<MaterialSlider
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
					ondragstate={(active: boolean) => (volDragging = active)}
				/>
				<label
					width-request={42}
					xalign={1}
					class="shell-pop-sub shell-num"
					class:shell-accent-text={volDragging}
					class:shell-warn-icon={!audio.muted && audio.volume > 100}
				>
					{audio.muted ? 'Mute' : `${audio.volume}%`}
				</label>
			</box>

			{#if isOverdriveActive}
				<box class="audio-overdrive-warn" spacing={6} valign="center" accessible-role="status">
					<MatIcon name="bolt" size={14} class="shell-warn-icon" />
					<label xalign={0} hexpand wrap class="shell-pop-sub">
						Overdrive {audio.volume}% — pull back to the 100% marker for nominal output.
					</label>
				</box>
			{/if}
		</box>

		<!-- SECTION SWITCHER -->
		<SegmentedControl
			label="Audio section"
			options={tabOptions}
			value={activeTab}
			onchange={(tab: AudioTab) => (activeTab = tab)}
		/>

		<scrolledwindow
			vexpand={presentation !== 'popover'}
			min-content-height={presentation === 'subpage' ? 210 : undefined}
			max-content-height={presentation === 'subpage' ? 380 : presentation === 'popover' ? 300 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={8} valign="start">
				{#if activeTab === 'output'}
					<label xalign={0} class="shell-section-label">OUTPUT DEVICES ({audio.sinks.length})</label>
					{#if audio.sinks.length === 0}
						<box class="shell-card" halign="fill">
							<label class="shell-pop-sub" halign="center">No output sinks detected</label>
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
											action: () => copyToClipboard(sink.name)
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
													{sink.isBluetooth ? 'Bluetooth' : cat}{sink.volume !== undefined ? ` · ${sink.volume}%` : ''}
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

					{#if audio.defaultSink && defaultSinkPorts.length > 1}
						{@const activeSink = audio.defaultSink}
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
					{/if}

					{#if activeBtCard && activeBtCodecs.length > 0}
						<label xalign={0} class="shell-section-label">BLUETOOTH CODEC</label>
						<box class="shell-card compact" orientation="vertical" spacing={4}>
							<box spacing={4} halign="start" accessible-role="group" aria-label={`A2DP codecs for ${activeBtCard.description}`}>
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
					{/if}

					{#if switchableCards.length > 0}
						<label xalign={0} class="shell-section-label">AUDIO PROFILES</label>
						<box class="shell-card compact" orientation="vertical" spacing={4}>
							{#each switchableCards as { card, availableProfiles } (card.index)}
								{@const activeProfObj = card.profiles.find((p) => p.name === card.activeProfile)}
								{@const isExpanded = expandedCardIndex === card.index}
								<box orientation="vertical" spacing={3}>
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

									{#if isExpanded}
										<box class="shell-card well compact" orientation="vertical" spacing={2} margin-start={4} margin-end={4}>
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
									{/if}
								</box>
							{/each}
						</box>
					{/if}
				{:else if activeTab === 'input'}
					<!-- MICROPHONE LEVEL & MUTE -->
					<box class="shell-card audio-slider-card" spacing={8} valign="center">
						<button
							class="shell-icon-btn sm"
							class:on={!audio.micMuted}
							focusable
							aria-pressed={audio.micMuted}
							aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
							onclick={() => void audio.toggleMicMute()}
						>
							<MatIcon name={audio.micMuted ? 'mic_off' : 'mic'} size={16} />
						</button>
						<MaterialSlider
							label="Microphone Gain"
							valueText={audio.micMuted ? 'Muted' : `${audio.micVolume}%`}
							min={0}
							max={100}
							step={1}
							wheelStep={5}
							muted={audio.micMuted}
							value={audio.micVolume}
							oninput={(v: number) => void audio.setMicVolume(v)}
							ondragstate={(active: boolean) => (micDragging = active)}
						/>
						<label width-request={40} xalign={1} class="shell-pop-sub shell-num" class:shell-accent-text={micDragging}>
							{audio.micMuted ? 'Mute' : `${audio.micVolume}%`}
						</label>
					</box>

					<label xalign={0} class="shell-section-label">INPUT DEVICES ({audio.sources.length})</label>
					{#if audio.sources.length === 0}
						<box class="shell-card" halign="fill">
							<label class="shell-pop-sub" halign="center">No microphones detected</label>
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
											id: 'def',
											label: 'Set as Default Input',
											icon: 'check_circle',
											checked: src.isDefault,
											action: () => void audio.setDefaultSource(src.id)
										},
										{
											id: 'copy',
											label: 'Copy Device Name',
											icon: 'content_copy',
											action: () => copyToClipboard(src.name)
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
													{src.isBluetooth ? 'Bluetooth' : cat}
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

					{#if audio.defaultSource && defaultSourcePorts.length > 1}
						{@const activeSrc = audio.defaultSource}
						<label xalign={0} class="shell-section-label">INPUT PORT</label>
						<box class="shell-card compact" orientation="vertical" spacing={2}>
							{#each defaultSourcePorts as port (port.name)}
								{@const isActivePort = activeSrc.activePort === port.name}
								<button
									class="shell-list-btn"
									class:selected={isActivePort}
									focusable
									role="option"
									aria-selected={isActivePort}
									aria-label={`Switch input port to ${port.description}`}
									tooltip={port.description}
									onclick={() => void audio.setSourcePort(activeSrc.id, port.name)}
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
					{/if}

					{#if audio.recorders.length > 0}
						<label xalign={0} class="shell-section-label">RECORDING APPS ({audio.recorders.length})</label>
						<box class="shell-card compact" orientation="vertical" spacing={6}>
							{#each audio.recorders as rec (rec.id)}
								<box spacing={8} valign="center">
									<button
										class="shell-icon-btn sm"
										class:on={!rec.muted}
										focusable
										aria-pressed={rec.muted}
										aria-label={rec.muted ? `Unmute ${rec.name} recording` : `Mute ${rec.name} recording`}
										tooltip={rec.muted ? `Unmute ${rec.name}` : `Mute ${rec.name}`}
										onclick={() => void audio.toggleRecorderMute(rec.id)}
									>
										<MatIcon
											name={rec.muted ? 'mic_off' : 'mic'}
											size={14}
											class={rec.muted ? 'shell-muted' : 'shell-danger-icon'}
										/>
									</button>
									<label xalign={0} hexpand ellipsize="end" max-width-chars={20}>{rec.name}</label>
									<label class="shell-badge {rec.muted ? '' : 'danger'}">
										{rec.muted ? 'Muted' : 'Live'}
									</label>
								</box>
							{/each}
						</box>
					{/if}
				{:else}
					<!-- PER-APP STREAM MIXER -->
					<label xalign={0} class="shell-section-label">APP MIXER ({audio.streams.length})</label>
					{#if audio.streams.length === 0}
						<box class="shell-card audio-empty-state" orientation="vertical" spacing={6} halign="fill">
							<MatIcon name="graphic_eq" size={24} class="shell-muted" />
							<label class="shell-pop-title" halign="center">No Active Audio Streams</label>
							<label class="shell-pop-sub" halign="center">Play audio in any app to control volume and routing here.</label>
						</box>
					{:else}
						<box class="shell-card compact" orientation="vertical" spacing={8}>
							{#each audio.streams as st (st.id)}
								{@const currentSink = audio.sinks.find((s) => s.id === st.endpointId) ?? audio.defaultSink}
								<box orientation="vertical" spacing={4} class="audio-stream-item">
									<ActionRow
										showMenuButton={true}
										label={`${st.name}${st.mediaName ? ` — ${st.mediaName}` : ''}, ${st.muted ? 'muted' : `${st.volume}%`}`}
										tooltip={`${st.name}${st.mediaName ? ` · ${st.mediaName}` : ''} · Right-click to route`}
										menuItems={streamMenuItems(st)}
										onclick={() => void audio.toggleStreamMute(st.id)}
									>
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<MatIcon
													name={st.muted ? 'volume_off' : 'graphic_eq'}
													size={15}
													class={st.muted ? 'shell-muted' : st.active ? 'shell-primary-icon' : ''}
												/>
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

									<box spacing={6} valign="center" margin-start={4} margin-end={4}>
										<MaterialSlider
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
												class:on={routingStreamId === st.id}
												focusable
												aria-expanded={routingStreamId === st.id}
												aria-label={`Route ${st.name} output device`}
												tooltip={`Output: ${currentSink?.name ?? 'Default'}`}
												onclick={() => (routingStreamId = routingStreamId === st.id ? null : st.id)}
											>
												<box spacing={3} valign="center">
													<MatIcon name="alt_route" size={13} />
													<label>{truncate(currentSink?.name ?? 'Route', 9)}</label>
												</box>
											</button>
										{/if}
									</box>

									{#if routingStreamId === st.id && audio.sinks.length > 1}
										<box class="shell-card well compact" orientation="vertical" spacing={3} margin-start={4} margin-end={4}>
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
									{/if}
								</box>
							{/each}
						</box>
					{/if}
				{/if}
			</box>
		</scrolledwindow>
	{/if}
</box>
