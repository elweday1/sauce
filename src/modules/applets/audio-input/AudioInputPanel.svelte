<script lang="ts">
	/**
	 * Uniform Audio Input / Microphone Panel
	 * (`src/modules/applets/audio-input/AudioInputPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'settings' | 'standalone'` + `onBack?`.
	 * - Accessible mic gain slider, mute toggle, noise suppression switch, input source switcher,
	 *   recording apps router, and on-demand Cairo segmented level visualizer (zero idle capture).
	 */
	import type { AudioContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce, shortcut } from '#ui/a11y';
	import { isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import { ref, setup, SignalScope } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette } from '#ui/theme';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ActionRow,
		MatIcon,
		PanelScroll,
		PopoverHeader,
		Slider,
		truncate
	} from '#ui';
	import { configRevision } from './config-rev.svelte.ts';
	import {
		getAudioInputContext,
		resolveMicStepPercent,
		resolveSourceCategory,
		resolveSourceIcon,
		type AudioInputConfig
	} from './index.ts';

	let {
		ctx,
		host,
		config,
		presentation = 'subpage',
		onBack,
		onback,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<AudioInputConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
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
	const handleClose = $derived(onClose ?? onclose);
	const wheelStep = $derived.by(() => {
		void configRevision();
		return resolveMicStepPercent(config, resolvedCtx?.config);
	});
	const nameMaxChars = $derived(presentation === 'popover' ? 21 : 34);
	const portMaxChars = $derived(presentation === 'popover' ? 24 : 38);

	let micDragging = $state(false);
	let testingMic = $state(false);
	let routingRecorderId = $state<string | number | null>(null);
	let busyNoiseSuppression = $state(false);
	let panelWidget: unknown = null;

	// Cairo segmented level visualizer state (0.0% idle CPU when inactive or unmapped)
	let meterArea: any = null;
	let stopMeterFrame: (() => void) | null = null;
	let targetLevel = 0;
	let displayLevel = 0;
	let peakHold = 0;
	let peakAge = 0;

	const defaultSourceIcon = $derived(
		audio?.defaultSource ? resolveSourceIcon(audio.defaultSource) : 'mic'
	);
	const defaultSourceCategory = $derived(
		audio?.defaultSource ? resolveSourceCategory(audio.defaultSource) : 'Microphone'
	);
	const defaultSourcePorts = $derived(
		(audio?.defaultSource?.ports ?? []).filter((p) => p.available)
	);
	const rawMicLevel = $derived(
		audio && !audio.micMuted && Number.isFinite(audio.micLevel)
			? Math.max(0, Math.min(1, audio.micLevel!))
			: 0
	);
	const isMicInUse = $derived(
		Boolean(audio && !audio.micMuted && (audio.privacy?.micActive || (audio.recorders?.length ?? 0) > 0))
	);
	const canTestMic = $derived(
		Boolean(audio && !audio.micMuted && audio.nativeHelperAvailable !== false)
	);
	const meterActive = $derived(Boolean(canTestMic && (testingMic || isMicInUse)));

	function stopMeterLoop(): void {
		stopMeterFrame?.();
		stopMeterFrame = null;
	}

	function resetMeterState(): void {
		stopMeterLoop();
		targetLevel = 0;
		displayLevel = 0;
		peakHold = 0;
		peakAge = 0;
		meterArea?.queue_draw?.();
	}

	function syncMeterLoop(): void {
		if (!meterActive || !meterArea) {
			if (!meterActive) resetMeterState();
			else stopMeterLoop();
			return;
		}
		const mapped = typeof meterArea.get_mapped !== 'function' || meterArea.get_mapped();
		if (!mapped) {
			stopMeterLoop();
			return;
		}
		if (isReducedMotion()) {
			stopMeterLoop();
			displayLevel = targetLevel;
			peakHold = targetLevel;
			peakAge = 0;
			meterArea.queue_draw?.();
			return;
		}
		if (stopMeterFrame !== null) return;
		const wRef = meterArea;
		stopMeterFrame = onFrame(wRef, (dt) => {
			if (!meterActive || (typeof wRef.get_mapped === 'function' && !wRef.get_mapped())) {
				stopMeterFrame = null;
				return false;
			}
			const safeDt = Math.min(0.05, Math.max(0.001, dt));
			const rate = targetLevel >= displayLevel ? 28 : 11;
			displayLevel += (targetLevel - displayLevel) * (1 - Math.exp(-rate * safeDt));
			if (Math.abs(targetLevel - displayLevel) < 0.002) displayLevel = targetLevel;

			if (displayLevel >= peakHold) {
				peakHold = displayLevel;
				peakAge = 0;
			} else {
				peakAge += safeDt;
				if (peakAge > 0.55) {
					peakHold = Math.max(displayLevel, peakHold - safeDt * 0.5);
				}
			}
			wRef.queue_draw?.();
			return true;
		});
	}

	function roundedRect(
		cr: any,
		x: number,
		y: number,
		w: number,
		h: number,
		r: number
	): void {
		const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI * 0.5, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI * 0.5);
		cr.arc(x + rad, y + h - rad, rad, Math.PI * 0.5, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, Math.PI * 1.5);
		cr.closePath();
	}

	function drawMeter(widget: any, cr: any, width: number, height: number): void {
		if (width <= 8 || height <= 4) return;
		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const segments = 24;
		const gap = Math.max(2, Math.min(4, Math.round(width * 0.01)));
		const segW = Math.max(2, (width - gap * (segments - 1)) / segments);
		const segH = Math.max(6, Math.min(10, height - 2));
		const y = (height - segH) * 0.5;
		const rad = Math.min(3, segW * 0.45, segH * 0.45);
		const level = Math.max(0, Math.min(1, displayLevel));
		const peak = Math.max(0, Math.min(1, peakHold));
		const litCount = level > 0.01 ? Math.max(1, Math.round(level * segments)) : 0;
		const peakIdx = peak > 0.02 ? Math.min(segments - 1, Math.floor(peak * segments)) : -1;

		cr.save();
		for (let i = 0; i < segments; i++) {
			const x = i * (segW + gap);
			const ratio = (i + 1) / segments;
			const isLit = i < litCount;
			const isPeak = !isLit && i === peakIdx;

			if (isLit || isPeak) {
				const [r, g, b] =
					ratio >= 0.88 ? pal.error : ratio >= 0.68 ? pal.warning : pal.primary;
				cr.setSourceRGBA(r, g, b, isLit ? 0.94 : 0.72);
			} else {
				cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.24 : pal.isLight ? 0.13 : 0.1);
			}

			roundedRect(cr, x, y, segW, segH, rad);
			cr.fill();
		}
		cr.restore();
	}

	const attachMeterDraw = setup((widget: any) => {
		meterArea = widget;
		widget.set_draw_func?.(drawMeter);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => syncMeterLoop());
		scope.connect(widget, 'unmap', () => stopMeterLoop());
		syncMeterLoop();
		return () => {
			stopMeterLoop();
			scope.dispose();
			widget.set_draw_func?.(null);
			if (meterArea === widget) meterArea = null;
		};
	});

	// Stop manual mic test automatically when muted or helper disconnects
	$effect(() => {
		if (!canTestMic && testingMic) {
			testingMic = false;
		}
	});

	// Run PipeWire peak-detect mic meter ONLY while user explicitly tests mic or an app uses it
	$effect(() => {
		const svc = audio;
		if (!svc?.setMicMeterActive) return;
		svc.setMicMeterActive(meterActive);
		return () => {
			svc.setMicMeterActive?.(false);
		};
	});

	// Feed live sample target & start/stop smoothing loop cleanly
	$effect(() => {
		targetLevel = rawMicLevel;
		void meterActive;
		void desktopStyle.themeRevision;
		syncMeterLoop();
		if (isReducedMotion() && meterActive) {
			displayLevel = rawMicLevel;
			peakHold = rawMicLevel;
			meterArea?.queue_draw?.();
		}
	});

	// Close the inline routing drawer if the recorder vanishes or only one source remains
	$effect(() => {
		if (routingRecorderId === null) return;
		const stillExists = audio?.recorders?.some((r) => r.id === routingRecorderId);
		if (!stillExists || (audio?.sources?.length ?? 0) <= 1) {
			routingRecorderId = null;
		}
	});

	async function setNoiseSuppression(next: boolean) {
		if (!audio?.setNoiseSuppression || busyNoiseSuppression) return;
		if (next === Boolean(audio.noiseSuppression)) return;
		busyNoiseSuppression = true;
		try {
			await audio.setNoiseSuppression(next);
			announce(
				panelWidget,
				next ? 'Noise suppression enabled' : 'Noise suppression disabled',
				'medium'
			);
		} finally {
			busyNoiseSuppression = false;
		}
	}

	async function selectDefaultSource(id: number | string, name: string, isDefault: boolean) {
		if (!audio || isDefault) return;
		await audio.setDefaultSource(id);
		announce(panelWidget, `Default microphone set to ${name}`, 'medium');
	}

	async function selectSourcePort(
		sourceId: number | string,
		portName: string,
		portDesc: string,
		isActive: boolean
	) {
		if (!audio || isActive) return;
		await audio.setSourcePort(sourceId, portName);
		announce(panelWidget, `Input port set to ${portDesc}`, 'medium');
	}

	function toggleMicTest() {
		if (!canTestMic) return;
		testingMic = !testingMic;
		announce(
			panelWidget,
			testingMic ? 'Microphone test monitor started' : 'Microphone test monitor stopped',
			'medium'
		);
	}

	function handleEscape(): boolean {
		if (routingRecorderId !== null) {
			routingRecorderId = null;
			return true;
		}
		if (testingMic) {
			testingMic = false;
			return true;
		}
		if (presentation === 'popover' && handleClose) {
			handleClose();
			return true;
		}
		return false;
	}
</script>

{#snippet headerActions()}
	{#if audio}
		{#if audio.noiseSuppressionAvailable}
			<button
				class="shell-icon-btn sm"
				class:on={Boolean(audio.noiseSuppression)}
				focusable={!busyNoiseSuppression}
				disabled={busyNoiseSuppression}
				aria-disabled={busyNoiseSuppression || undefined}
				aria-pressed={Boolean(audio.noiseSuppression)}
				aria-label={audio.noiseSuppression ? 'Disable microphone noise suppression' : 'Enable microphone noise suppression'}
				tooltip={audio.noiseSuppression ? 'Noise Suppression (RNNoise): On' : 'Noise Suppression (RNNoise): Off'}
				onclick={() => void setNoiseSuppression(!audio.noiseSuppression)}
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

<box
	{@attach ref((w) => (panelWidget = w))}
	{@attach shortcut('Escape', handleEscape, { scope: 'local', phase: 'capture' })}
	class="audio-input-panel audio-input-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 352 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	accessible-role="region"
	aria-label="Audio Input and Microphone Settings"
>
	<PopoverHeader
		title="Audio Input"
		subtitle={audio ? truncate(audio.defaultSource?.name ?? 'Default Microphone', 28) : 'Unavailable'}
		icon="mic"
		showBack={Boolean(handleBack)}
		onback={handleBack}
		actions={presentation !== 'settings' ? headerActions : undefined}
	/>

	{#if !audio}
		<box class="shell-card audio-input-empty" orientation="vertical" spacing={6} halign="fill">
			<box halign="center"><MatIcon name="mic_off" size={24} class="shell-muted" /></box>
			<label class="shell-pop-sub" halign="center">No audio provider connected</label>
		</box>
	{:else}
		{#if audio.nativeHelperAvailable === false}
			<box class="shell-card accent compact" spacing={8} valign="center" accessible-role="status">
				<MatIcon name="warning" size={16} class="shell-warn-icon" />
				<label xalign={0} hexpand wrap class="shell-pop-sub">
					Native audio helper missing — using basic wpctl fallback (build dist/native/audio for input lists &amp; live mic test).
				</label>
			</box>
		{/if}

		{#if presentation === 'settings'}
			<label xalign={0} class="shell-section-label">AUDIO INPUT</label>
		{/if}

		<!-- MICROPHONE HERO CARD (Gain, Mute, On-Demand Test Visualizer & Noise Suppression) -->
		<box class="shell-card audio-input-slider-card" orientation="vertical" spacing={8}>
			<centerbox>
				<box type="start" spacing={9} valign="center">
					<box
						class="cc-device-avatar"
						class:on={!audio.micMuted}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon
							name={audio.micMuted ? 'mic_off' : defaultSourceIcon}
							size={15}
							center
							class={audio.micMuted ? 'shell-muted' : ''}
						/>
					</box>
					<box orientation="vertical" spacing={0} valign="center">
						<label
							xalign={0}
							class="shell-pop-title"
							ellipsize="end"
							width-chars={1}
							max-width-chars={nameMaxChars}
						>
							{audio.defaultSource?.name ?? 'Default Microphone'}
						</label>
						<label xalign={0} class="shell-pop-sub">
							{audio.micMuted
								? 'Muted'
								: testingMic
									? 'Testing input'
									: isMicInUse
										? 'In use'
										: 'Ready'} · {defaultSourceCategory}
						</label>
					</box>
				</box>
				{#if audio.nativeHelperAvailable !== false}
					<button
						type="end"
						class="shell-chip sm"
						class:on={testingMic}
						disabled={audio.micMuted}
						focusable={!audio.micMuted}
						aria-pressed={testingMic}
						aria-label={testingMic ? 'Stop microphone test' : 'Test microphone input level'}
						tooltip={audio.micMuted
							? 'Unmute microphone to test input level'
							: testingMic
								? 'Stop live microphone test'
								: 'Monitor live microphone input level'}
						onclick={toggleMicTest}
					>
						<box spacing={4} valign="center">
							<MatIcon name={testingMic ? 'stop_circle' : 'graphic_eq'} size={14} />
							<label>{testingMic ? 'Stop Test' : 'Test Mic'}</label>
						</box>
					</button>
				{/if}
			</centerbox>

			<box spacing={8} valign="center">
				<button
					class="shell-icon-btn sm"
					class:on={!audio.micMuted}
					focusable
					aria-pressed={!audio.micMuted}
					aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
					tooltip={audio.micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
					onclick={() => void audio.toggleMicMute()}
				>
					<MatIcon name={audio.micMuted ? 'mic_off' : 'mic'} size={16} />
				</button>
				<Slider
					label="Microphone Volume"
					valueText={audio.micMuted ? 'Muted' : `${audio.micVolume}%`}
					min={0}
					max={100}
					step={1}
					{wheelStep}
					muted={audio.micMuted}
					value={audio.micVolume}
					oninput={(v: number) => void audio.setMicVolume(v)}
					ondragstate={(active: boolean) => (micDragging = active)}
				/>
				<label
					width-request={42}
					xalign={1}
					class="shell-pop-sub shell-num"
					class:shell-accent-text={micDragging}
				>
					{audio.micMuted ? 'Mute' : `${audio.micVolume}%`}
				</label>
			</box>

			{#if audio.nativeHelperAvailable !== false}
				<revealer
					reveal-child={meterActive}
					transition-type="slide-down"
					transition-duration={scaleDuration(160)}
				>
					<box orientation="vertical" spacing={4} accessible-role="status">
						<centerbox>
							<box type="start" spacing={5} valign="center">
								<MatIcon name="graphic_eq" size={13} class="shell-primary-icon" />
								<label xalign={0} class="shell-pop-sub">
									{testingMic ? 'Testing microphone level' : 'Microphone input active'}
								</label>
							</box>
							<label type="end" class="shell-pop-sub shell-num">
								{Math.round(rawMicLevel * 100)}%
							</label>
						</centerbox>
						<drawingarea
							{@attach attachMeterDraw}
							height-request={14}
							hexpand
							accessible-role="meter"
							aria-label="Live microphone input level"
							aria-valuenow={Math.round(rawMicLevel * 100)}
							aria-valuemin={0}
							aria-valuemax={100}
							aria-valuetext={`${Math.round(rawMicLevel * 100)}%`}
						/>
					</box>
				</revealer>
			{/if}

			{#if audio.noiseSuppressionAvailable && audio.setNoiseSuppression}
				<separator class="shell-divider" />
				<centerbox>
					<box type="start" spacing={8} valign="center">
						<MatIcon
							name="noise_control_off"
							size={15}
							class={audio.noiseSuppression ? 'shell-primary-icon' : 'shell-muted'}
						/>
						<box orientation="vertical" spacing={0}>
							<label xalign={0}>Noise Suppression (RNNoise)</label>
							<label xalign={0} class="shell-pop-sub">Reduce background noise on calls &amp; recordings</label>
						</box>
					</box>
					<switch
						type="end"
						active={Boolean(audio.noiseSuppression)}
						sensitive={!busyNoiseSuppression}
						valign="center"
						aria-label="Toggle microphone noise suppression"
						onstate-set={(_w: any, next: boolean) => {
							void setNoiseSuppression(next);
							return false;
						}}
					/>
				</centerbox>
			{/if}
		</box>

		<PanelScroll
			{presentation}
			vexpand={presentation === 'tab' || presentation === 'subpage'}
			minContentHeight={presentation === 'subpage' ? 210 : undefined}
			maxContentHeight={presentation === 'subpage' ? 380 : presentation === 'popover' ? 300 : undefined}
			propagateNaturalHeight={presentation === 'popover' || presentation === 'subpage'}
		>
			<box orientation="vertical" spacing={8} valign="start">
				<label xalign={0} class="shell-section-label">INPUT DEVICES ({audio.sources.length})</label>
				{#if audio.sources.length === 0}
					<box class="shell-card audio-input-empty" orientation="vertical" spacing={6} halign="fill">
						<box halign="center"><MatIcon name="mic_none" size={22} class="shell-muted" /></box>
						<label class="shell-pop-sub" halign="center">No microphones detected</label>
					</box>
				{:else}
					<box
						class="shell-card compact"
						orientation="vertical"
						spacing={2}
						accessible-role="listbox"
						aria-label="Input devices"
					>
						{#each audio.sources as src (src.id)}
							{@const icon = resolveSourceIcon(src)}
							{@const cat = resolveSourceCategory(src)}
							<ActionRow
								selected={src.isDefault}
								label={`${src.name}, ${cat}${src.isDefault ? ', default input' : ''}`}
								tooltip={`${src.name} · ${cat}`}
								onclick={() => void selectDefaultSource(src.id, src.name, src.isDefault)}
								menuItems={[
									{
										id: 'def',
										label: 'Set as Default Input',
										icon: 'check_circle',
										checked: src.isDefault,
										action: () => void selectDefaultSource(src.id, src.name, src.isDefault)
									},
									{
										id: 'copy',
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
											<label xalign={0} ellipsize="end" max-width-chars={nameMaxChars}>{src.name}</label>
											<label xalign={0} class="shell-pop-sub">
												{src.isBluetooth ? 'Bluetooth' : cat}{src.muted ? ' · Muted' : src.volume !== undefined ? ` · ${src.volume}%` : ''}
											</label>
										</box>
									</box>
									<box type="end" spacing={5} valign="center">
										{#if src.isDefault}
											<label class="shell-badge accent">Active</label>
											<MatIcon name="check_circle" size={15} class="shell-primary-icon" />
										{/if}
									</box>
								</centerbox>
							</ActionRow>
						{/each}
					</box>
				{/if}

				{#if audio.defaultSource && defaultSourcePorts.length > 1}
					{@const activeSrc = audio.defaultSource}
					<label xalign={0} class="shell-section-label">INPUT PORT</label>
					<box
						class="shell-card compact"
						orientation="vertical"
						spacing={2}
						accessible-role="listbox"
						aria-label="Input ports"
					>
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
								onclick={() => void selectSourcePort(activeSrc.id, port.name, port.description, isActivePort)}
							>
								<centerbox>
									<box type="start" spacing={6} valign="center">
										<MatIcon
											name="settings_input_component"
											size={14}
											class={isActivePort ? 'shell-primary-icon' : 'shell-muted'}
										/>
										<label xalign={0} ellipsize="end" max-width-chars={portMaxChars}>{port.description}</label>
									</box>
									{#if isActivePort}
										<MatIcon type="end" name="check_circle" size={14} class="shell-primary-icon" />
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
							<box class="audio-input-recorder-item" orientation="vertical" spacing={4}>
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
										<label xalign={0} ellipsize="end" max-width-chars={nameMaxChars}>{rec.name}</label>
										{#if rec.mediaName && rec.mediaName !== rec.name}
											<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={nameMaxChars}>
												{rec.mediaName}
											</label>
										{/if}
									</box>
									<label class="shell-pop-sub shell-num" class:shell-muted={rec.muted}>
										{rec.volume}%
									</label>
									<label class="shell-badge {rec.muted || !rec.active ? '' : 'danger'}">
										{rec.muted ? 'Muted' : rec.active ? 'Live' : 'Idle'}
									</label>
								</box>

								<box spacing={6} valign="center" margin-start={4} margin-end={4}>
									<Slider
										size="xs"
										label={`${rec.name} recording volume`}
										valueText={rec.muted ? 'Muted' : `${rec.volume}%`}
										min={0}
										max={100}
										step={1}
										{wheelStep}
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
											tooltip={`Input: ${currentSource?.name ?? 'Default'} · Click to change`}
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
									<box
										class="shell-card well compact"
										orientation="vertical"
										spacing={3}
										margin-start={4}
										margin-end={4}
										accessible-role="listbox"
										aria-label={`Route ${rec.name} input device`}
									>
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
												tooltip={src.name}
												onclick={() => {
													void audio.moveRecorder(rec.id, src.id);
													routingRecorderId = null;
													announce(panelWidget, `Routed ${rec.name} to ${src.name}`, 'medium');
												}}
											>
												<centerbox>
													<box type="start" spacing={6} valign="center">
														<MatIcon
															name={resolveSourceIcon(src)}
															size={14}
															class={isRouted ? 'shell-primary-icon' : 'shell-muted'}
														/>
														<label xalign={0} ellipsize="end" max-width-chars={portMaxChars}>{src.name}</label>
													</box>
													{#if isRouted}
														<MatIcon type="end" name="check_circle" size={14} class="shell-primary-icon" />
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
		</PanelScroll>
	{/if}
</box>
