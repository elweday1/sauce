<script lang="ts">
	/**
	 * Uniform Audio Input / Microphone Panel (`src/modules/audio/input/AudioInputPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'settings' | 'standalone'` + `onBack?`.
	 * - Accessible mic gain slider, mute toggle, noise suppression switch, input source switcher,
	 *   recording apps router, and on-demand GPU segmented level visualizer (zero idle capture).
	 */
	import type { AudioContract, AudioEndpoint, AudioPortInfo } from './deps.types.ts';
	import { announce, shortcut } from '#ui/a11y';
	import { isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette } from '#ui/theme';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		clearGskSnapshotFunc,
		EmptyState,
		gskFillRoundedRect,
		MatIcon,
		PanelShell,
		setGskSnapshotFunc,
		Slider,
		truncate,
		useCapability,
		type Rgb01
	} from '#ui';
	import AudioDeviceList from '../AudioDeviceList.svelte';
	import AudioRouteWell from '../AudioRouteWell.svelte';
	import {
		configRevision,
		getAudioInputContext,
		resolveMicStepPercent,
		resolveSourceCategory,
		resolveSourceIcon,
		type AudioInputConfig
	} from './audio-input.ts';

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
	const audioCap = useCapability<AudioContract>(() => resolvedCtx, () => host, 'audio');
	const audio = $derived(audioCap.value);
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

	// GPU segmented level visualizer state (0.0% idle CPU when inactive or unmapped)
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
		if (targetLevel === 0 && displayLevel === 0 && peakHold === 0) {
			stopMeterLoop();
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
			if (targetLevel === 0 && displayLevel === 0 && peakHold === 0) {
				peakAge = 0;
				stopMeterFrame = null;
				return false;
			}
			return true;
		});
	}

	function snapshotMeter(widget: any, snapshot: any, width: number, height: number): void {
		if (!snapshot || width <= 8 || height <= 4) return;
		const pal = sampleWidgetPalette(widget);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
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
		const unlitAlpha = pal.highContrast ? 0.24 : pal.isLight ? 0.13 : 0.1;

		for (let i = 0; i < segments; i++) {
			const x = i * (segW + gap);
			const ratio = (i + 1) / segments;
			const isLit = i < litCount;
			const isPeak = !isLit && i === peakIdx;

			if (isLit || isPeak) {
				const rgb =
					ratio >= 0.88 ? pal.error : ratio >= 0.68 ? pal.warning : pal.primary;
				gskFillRoundedRect(snapshot, x, y, segW, segH, rad, rgb, isLit ? 0.94 : 0.72);
			} else {
				gskFillRoundedRect(snapshot, x, y, segW, segH, rad, fgRgb, unlitAlpha);
			}
		}
	}

	const attachMeterDraw = setup((widget: any) => {
		meterArea = widget;
		setGskSnapshotFunc(widget, snapshotMeter);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => syncMeterLoop());
		scope.connect(widget, 'unmap', () => stopMeterLoop());
		syncMeterLoop();
		return () => {
			stopMeterLoop();
			scope.dispose();
			clearGskSnapshotFunc(widget);
			if (meterArea === widget) meterArea = null;
		};
	});

	$effect(() => {
		if (!canTestMic && testingMic) testingMic = false;
	});

	$effect(() => {
		const svc = audio;
		if (!svc?.setMicMeterActive) return;
		svc.setMicMeterActive(meterActive);
		return () => {
			svc.setMicMeterActive?.(false);
		};
	});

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

	async function selectDefaultSource(ep: AudioEndpoint) {
		if (!audio || ep.isDefault) return;
		await audio.setDefaultSource(ep.id);
		announce(panelWidget, `Default microphone set to ${ep.name}`, 'medium');
	}

	async function selectSourcePort(sourceId: number | string, port: AudioPortInfo, isActive: boolean) {
		if (!audio || isActive) return;
		await audio.setSourcePort(sourceId, port.name);
		announce(panelWidget, `Input port set to ${port.description}`, 'medium');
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

<PanelShell
	title="Audio Input"
	subtitle={audio ? truncate(audio.defaultSource?.name ?? 'Default Microphone', 28) : 'Unavailable'}
	icon="mic"
	{presentation}
	showHeader={presentation !== 'settings'}
	showBack={Boolean(handleBack)}
	width="compact"
	spacing={8}
	class={`audio-input-panel audio-input-panel-${presentation}`}
	ariaLabel="Audio Input and Microphone Settings"
	scrollable={Boolean(audio)}
	scrollVexpand={presentation === 'tab' || presentation === 'subpage'}
	minBodyHeight={presentation === 'subpage' ? 210 : undefined}
	maxBodyHeight={presentation === 'subpage' ? 380 : 300}
	banner={audio && audio.nativeHelperAvailable === false
		? {
				message: 'Native audio helper (pw-privacy) missing — input lists & live mic test unavailable.',
				tone: 'warn',
				icon: 'warning'
			}
		: null}
	{onBack}
	{onback}
	onClose={() => {
		if (!handleEscape() && presentation === 'popover') handleClose?.();
	}}
	onbind={(w) => (panelWidget = w)}
	{headerActions}
>
	{#snippet top()}
		{#if audio}
			{#if presentation === 'settings'}
				<label xalign={0} class="shell-section-label">AUDIO INPUT</label>
			{/if}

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
							<gsk-canvas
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
		{/if}
	{/snippet}

	{#if !audio}
		<EmptyState
			class="shell-card audio-input-empty"
			icon="mic_off"
			iconSize={24}
			title="No audio provider connected"
		/>
	{:else}
		<box
			{@attach shortcut('Escape', handleEscape, { scope: 'local', phase: 'capture' })}
			orientation="vertical"
			spacing={8}
			valign="start"
		>
			<AudioDeviceList
				kind="source"
				endpoints={audio.sources}
				activeEndpoint={audio.defaultSource}
				ports={audio.defaultSource?.ports ?? []}
				{nameMaxChars}
				{portMaxChars}
				resolveIcon={resolveSourceIcon}
				resolveCategory={resolveSourceCategory}
				onSelectEndpoint={(ep) => void selectDefaultSource(ep)}
				onSelectPort={(id, port, isActive) => void selectSourcePort(id, port, isActive)}
			/>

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

							{#if audio.sources.length > 1}
								<AudioRouteWell
									open={routingRecorderId === rec.id}
									endpoints={audio.sources}
									selectedId={rec.endpointId}
									headingLabel={`RECORD ${rec.name.toUpperCase()} FROM`}
									accessibleLabel={`Route ${rec.name} input device`}
									actionPrefix={`Route ${rec.name} input from`}
									maxChars={portMaxChars}
									checkIcon="check_circle"
									wellClass="shell-card well compact"
									marginX={4}
									resolveIcon={resolveSourceIcon}
									onSelect={(src) => {
										void audio.moveRecorder(rec.id, src.id);
										routingRecorderId = null;
										announce(panelWidget, `Routed ${rec.name} to ${src.name}`, 'medium');
									}}
								/>
							{/if}
						</box>
					{/each}
				</box>
			{/if}
		</box>
	{/if}
</PanelShell>
