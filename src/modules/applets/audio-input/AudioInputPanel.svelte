<script lang="ts">
	/**
	 * Uniform Audio Input / Microphone Subpage Panel
	 * (`src/modules/applets/audio-input/AudioInputPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + `onBack?`.
	 * - Accessible mic gain slider, mute toggle, input source switcher, and live recording apps.
	 */
	import type { AudioContract } from '#modules/pipewire/types';
	import { copyToClipboard } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ActionRow,
		MatIcon,
		MaterialSlider,
		PopoverHeader,
		truncate
	} from '#ui';
	import {
		getAudioInputContext,
		resolveSourceCategory,
		resolveSourceIcon,
		type AudioInputConfig
	} from './index.ts';

	let {
		ctx,
		host,
		presentation = 'subpage',
		onBack,
		onback
	}: {
		ctx?: ModuleContext<AudioInputConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<AudioInputConfig>;
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioInputContext());
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
	const handleBack = $derived(onBack ?? onback);

	let micDragging = $state(false);
	let routingRecorderId = $state<string | number | null>(null);

	const defaultSourcePorts = $derived(
		(audio?.defaultSource?.ports ?? []).filter((p) => p.available)
	);

	// Run peak-detect VU meter stream ONLY while this panel is visible
	$effect(() => {
		const svc = audio;
		if (!svc?.setMicMeterActive) return;
		svc.setMicMeterActive(true);
		return () => {
			svc.setMicMeterActive?.(false);
		};
	});
</script>

<box
	class="audio-input-panel audio-input-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 352 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Audio Input and Microphone Settings"
>
	<PopoverHeader
		title="Audio Input"
		subtitle={truncate(audio?.defaultSource?.name ?? 'Default Microphone', 28)}
		icon="mic"
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if audio}
				{#if audio.noiseSuppressionAvailable}
					<button
						class="shell-icon-btn sm"
						class:on={Boolean(audio.noiseSuppression)}
						focusable
						aria-pressed={Boolean(audio.noiseSuppression)}
						aria-label={audio.noiseSuppression ? 'Disable microphone noise suppression' : 'Enable microphone noise suppression'}
						tooltip={audio.noiseSuppression ? 'Noise Suppression (RNNoise): On' : 'Noise Suppression (RNNoise): Off'}
						onclick={() => void audio.setNoiseSuppression?.(!audio.noiseSuppression)}
					>
						<MatIcon name="noise_control_off" size={15} />
					</button>
				{/if}
				<button
					class="shell-chip sm"
					class:on={audio.micMuted}
					focusable
					aria-pressed={audio.micMuted}
					aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
					tooltip={audio.micMuted ? 'Microphone Muted · Click to Unmute' : 'Mute Microphone'}
					onclick={() => void audio.toggleMicMute()}
				>
					{audio.micMuted ? 'Muted' : 'Active'}
				</button>
			{/if}
		{/snippet}
	</PopoverHeader>

	{#if !audio}
		<box class="shell-card audio-input-empty" orientation="vertical" spacing={6} halign="center">
			<MatIcon name="mic_off" size={24} class="shell-muted" />
			<label class="shell-pop-sub">No audio provider connected</label>
		</box>
	{:else}
		{#if audio.nativeHelperAvailable === false}
			<box class="shell-card accent compact" spacing={8} valign="center" accessible-role="status">
				<MatIcon name="warning" size={16} class="shell-warn-icon" />
				<label xalign={0} hexpand wrap class="shell-pop-sub">
					Native audio helper missing — using basic wpctl fallback (build shell-audio for input lists &amp; live mic meter).
				</label>
			</box>
		{/if}

		<!-- MICROPHONE GAIN, MUTE & LIVE VU METER -->
		<box class="shell-card audio-input-slider-card" orientation="vertical" spacing={6}>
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
					<MatIcon name={audio.micMuted ? 'mic_off' : 'mic'} size={16} />
				</button>
				<MaterialSlider
					label="Microphone Volume"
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
				<label
					width-request={40}
					xalign={1}
					class="shell-pop-sub shell-num"
					class:shell-accent-text={micDragging}
				>
					{audio.micMuted ? 'Mute' : `${audio.micVolume}%`}
				</label>
			</box>
			{#if audio.nativeHelperAvailable !== false}
				<box spacing={8} valign="center" aria-label="Microphone input level">
					<MatIcon name="graphic_eq" size={13} class="shell-muted" />
					<progressbar
						class="shell-progress"
						hexpand
						fraction={audio.micMuted ? 0 : Math.max(0, Math.min(1, audio.micLevel ?? 0))}
					/>
				</box>
			{/if}
		</box>

		<scrolledwindow
			vexpand={presentation !== 'popover'}
			min-content-height={presentation === 'subpage' ? 210 : undefined}
			max-content-height={presentation === 'subpage' ? 380 : presentation === 'popover' ? 300 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={8} valign="start">
				<label xalign={0} class="shell-section-label">INPUT DEVICES ({audio.sources.length})</label>
				{#if audio.sources.length === 0}
					<box class="shell-card audio-input-empty" halign="fill">
						<label class="shell-pop-sub" halign="center">No microphones detected</label>
					</box>
				{:else}
					<box class="shell-card compact" orientation="vertical" spacing={2}>
						{#each audio.sources as src (src.id)}
							{@const icon = resolveSourceIcon(src)}
							{@const cat = resolveSourceCategory(src)}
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
												{src.isBluetooth ? 'Bluetooth' : cat}{src.volume !== undefined ? ` · ${src.volume}%` : ''}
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
								aria-label={`Use input port ${port.description}`}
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
					<box class="shell-card compact" orientation="vertical" spacing={8}>
						{#each audio.recorders as rec (rec.id)}
							{@const currentSource = audio.sources.find((s) => s.id === rec.endpointId) ?? audio.defaultSource}
							<box orientation="vertical" spacing={4}>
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
									<box orientation="vertical" spacing={0} hexpand valign="center">
										<label xalign={0} ellipsize="end" max-width-chars={20}>{rec.name}</label>
										{#if rec.mediaName && rec.mediaName !== rec.name}
											<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={22}>
												{rec.mediaName}
											</label>
										{/if}
									</box>
									<label class="shell-pop-sub shell-num">
										{rec.muted ? 'Muted' : `${rec.volume}%`}
									</label>
									<label class="shell-badge {rec.muted ? '' : 'danger'}">
										{rec.muted ? 'Muted' : 'Live'}
									</label>
								</box>

								<box spacing={6} valign="center" margin-start={4} margin-end={4}>
									<MaterialSlider
										size="xs"
										label={`${rec.name} recording volume`}
										valueText={rec.muted ? 'Muted' : `${rec.volume}%`}
										min={0}
										max={100}
										step={1}
										wheelStep={5}
										muted={rec.muted}
										value={rec.volume}
										oninput={(v: number) => void audio.setRecorderVolume(rec.id, v)}
									/>
									{#if audio.sources.length > 1}
										<button
											class="shell-chip sm"
											class:on={routingRecorderId === rec.id}
											focusable
											aria-expanded={routingRecorderId === rec.id}
											aria-label={`Route ${rec.name} input device`}
											tooltip={`Input: ${currentSource?.name ?? 'Default'}`}
											onclick={() => (routingRecorderId = routingRecorderId === rec.id ? null : rec.id)}
										>
											<box spacing={3} valign="center">
												<MatIcon name="alt_route" size={13} />
												<label>{truncate(currentSource?.name ?? 'Source', 9)}</label>
											</box>
										</button>
									{/if}
								</box>

								{#if routingRecorderId === rec.id && audio.sources.length > 1}
									<box class="shell-card well compact" orientation="vertical" spacing={3} margin-start={4} margin-end={4}>
										<label xalign={0} class="shell-section-label">RECORD {rec.name.toUpperCase()} FROM</label>
										{#each audio.sources as src (src.id)}
											{@const isRouted = rec.endpointId === src.id}
											<button
												class="shell-list-btn"
												class:selected={isRouted}
												focusable
												role="option"
												aria-selected={isRouted}
												aria-label={`Route ${rec.name} input from ${src.name}`}
												onclick={() => {
													void audio.moveRecorder(rec.id, src.id);
													routingRecorderId = null;
												}}
											>
												<centerbox>
													<box type="start" spacing={6} valign="center">
														<MatIcon
															name={resolveSourceIcon(src)}
															size={14}
															class={isRouted ? 'shell-primary-icon' : 'shell-muted'}
														/>
														<label xalign={0} ellipsize="end" max-width-chars={24}>{src.name}</label>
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
			</box>
		</scrolledwindow>
	{/if}
</box>
