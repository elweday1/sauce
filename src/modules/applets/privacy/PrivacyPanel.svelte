<script lang="ts">
	import type { AudioContract, AudioPrivacyApp, AudioStreamInfo } from '#modules/pipewire/types';
	import type { CastSessionInfo, CompositorContract, WindowInfo } from '#modules/niri/types';
	import type { LocationContract } from '#modules/geoclue/types';
	import { announce, setup } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host';
	import { MatIcon, PopoverHeader, truncate } from '#ui';
	import { getPrivacyContext, type PrivacyModuleConfig } from './index.ts';

	let {
		presentation = 'popover',
		onBack,
		onback,
		ctx,
		audio: audioProp,
		compositor: compositorProp,
		location: locationProp
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<PrivacyModuleConfig>;
		audio?: AudioContract | null;
		compositor?: CompositorContract | null;
		location?: LocationContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getPrivacyContext());
	const audio = $derived(audioProp ?? resolvedCtx?.useOptional<AudioContract>('audio') ?? null);
	const compositor = $derived(
		compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);
	const location = $derived(
		locationProp ?? resolvedCtx?.useOptional<LocationContract>('location') ?? null
	);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const privacy = $derived(
		audio?.privacy ?? {
			micActive: false,
			cameraActive: false,
			cameraBlocked: false,
			cameraCanBlock: false,
			screenShareActive: false,
			screenBlocked: false,
			screenCanBlock: false,
			apps: [] as AudioPrivacyApp[]
		}
	);

	const activeRecorders = $derived<AudioStreamInfo[]>(
		(audio?.recorders ?? []).filter((r) => r.active && !r.isMonitor)
	);
	const micApps = $derived.by(() => {
		const list = privacy.apps.filter((a) => a.kind === 'mic').map((a) => a.name);
		if (list.length > 0) return list;
		return activeRecorders.map((r) => r.name);
	});
	const cameraApps = $derived(privacy.apps.filter((a) => a.kind === 'camera').map((a) => a.name));
	const screenApps = $derived(privacy.apps.filter((a) => a.kind === 'screen').map((a) => a.name));

	const screencast = $derived(compositor?.screencast ?? null);
	const casts = $derived<CastSessionInfo[]>(screencast?.casts ?? []);
	const dynamicCasts = $derived(casts.filter((c) => c.isDynamicTarget));
	const hasDynamicCast = $derived(dynamicCasts.length > 0);
	const isDynamicBlank = $derived(
		hasDynamicCast && dynamicCasts.every((c) => c.kind === 'nothing')
	);
	const windows = $derived<WindowInfo[]>(compositor?.windows ?? []);

	const cameraBlocked = $derived(Boolean(privacy.cameraBlocked));
	const cameraCanBlock = $derived(Boolean(privacy.cameraCanBlock || cameraBlocked));
	const cameraVisible = $derived(privacy.cameraActive || cameraBlocked);

	const screenBlocked = $derived(Boolean(privacy.screenBlocked));
	const screenCanBlock = $derived(Boolean(privacy.screenCanBlock || screenBlocked));
	const screenVisible = $derived(privacy.screenShareActive || screenBlocked || casts.length > 0);

	const locationActive = $derived(Boolean(location?.inUse));
	const anySensor = $derived(
		privacy.micActive || cameraVisible || screenVisible || locationActive
	);

	const singleCast = $derived(casts.length === 1 ? casts[0] : null);
	const singleStoppableSessionId = $derived(
		singleCast && typeof singleCast.sessionId === 'number' && screencast?.stopCast
			? singleCast.sessionId
			: null
	);

	let showWindowPicker = $state(false);
	let busyCast = $state(false);
	let panelWidget: any = null;

	$effect(() => {
		if (!hasDynamicCast && showWindowPicker) {
			showWindowPicker = false;
		}
	});

	function describeCastTarget(cast: CastSessionInfo): string {
		if (cast.kind === 'window') {
			const win = windows.find((w) => w.id === cast.targetId);
			return win ? truncate(win.title || win.appId, 24) : `Window #${cast.targetId ?? '?'}`;
		}
		if (cast.kind === 'output') {
			return cast.output || 'Display';
		}
		return 'Blank';
	}

	const micSubtitle = $derived.by(() => {
		if (audio?.micMuted) return 'Muted';
		if (activeRecorders.length === 1) {
			const rec = activeRecorders[0];
			return rec.muted ? `${rec.name} · Muted` : rec.name;
		}
		if (activeRecorders.length > 1) return `${activeRecorders.length} apps`;
		if (micApps.length > 0) return micApps.join(', ');
		return privacy.micActive ? 'In use' : 'Idle';
	});

	const cameraSubtitle = $derived.by(() => {
		const names = cameraApps.join(', ');
		if (cameraBlocked) return names ? `Paused · ${names}` : 'Paused';
		if (!cameraCanBlock) return names ? `${names} · Direct` : 'Direct device';
		return names || 'Active';
	});

	const screenSubtitle = $derived.by(() => {
		const names = screenApps.join(', ');
		if (screenBlocked) return names ? `Paused · ${names}` : 'Paused';
		if (singleCast) {
			const target = describeCastTarget(singleCast);
			return singleCast.isDynamicTarget ? `Dynamic · ${target}` : target;
		}
		if (casts.length > 1) return `${casts.length} streams`;
		return names || 'Sharing';
	});

	async function toggleMicMute() {
		if (!audio) return;
		await audio.toggleMicMute();
		announce(panelWidget, audio.micMuted ? 'Microphone muted' : 'Microphone unmuted', 'medium');
	}

	async function toggleRecorderMute(rec: AudioStreamInfo) {
		if (!audio) return;
		const nextMuted = !rec.muted;
		await audio.toggleRecorderMute(rec.id);
		announce(panelWidget, `${rec.name} microphone ${nextMuted ? 'muted' : 'unmuted'}`, 'medium');
	}

	async function toggleCameraPause() {
		if (!audio?.toggleCameraBlock) return;
		const nextBlocked = !cameraBlocked;
		await audio.toggleCameraBlock();
		announce(panelWidget, nextBlocked ? 'Camera paused' : 'Camera resumed', 'medium');
	}

	async function toggleScreenPause() {
		if (!audio?.toggleScreenBlock) return;
		const nextBlocked = !screenBlocked;
		await audio.toggleScreenBlock();
		announce(panelWidget, nextBlocked ? 'Screen share paused' : 'Screen share resumed', 'medium');
	}

	async function stopCastSession(sessionId: number) {
		if (!screencast?.stopCast || busyCast) return;
		busyCast = true;
		try {
			await screencast.stopCast(sessionId);
			showWindowPicker = false;
			announce(panelWidget, 'Screen share stopped', 'medium');
		} finally {
			busyCast = false;
		}
	}

	async function bindCastWindow(winId?: number | string, label?: string) {
		if (!screencast || busyCast) return;
		busyCast = true;
		try {
			await screencast.setDynamicCastWindow(winId);
			showWindowPicker = false;
			announce(
				panelWidget,
				label ? `Casting ${label}` : 'Casting focused window',
				'medium'
			);
		} finally {
			busyCast = false;
		}
	}

	async function bindCastOutput() {
		if (!screencast || busyCast) return;
		busyCast = true;
		try {
			await screencast.setDynamicCastOutput();
			showWindowPicker = false;
			announce(panelWidget, 'Casting active display', 'medium');
		} finally {
			busyCast = false;
		}
	}

	async function clearCast() {
		if (!screencast || busyCast) return;
		busyCast = true;
		try {
			await screencast.clearDynamicCast();
			showWindowPicker = false;
			announce(panelWidget, 'Dynamic cast blanked', 'medium');
		} finally {
			busyCast = false;
		}
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="priv-panel"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 288 : undefined}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	accessible-role="region"
	aria-label="Privacy sensors and screen share controls"
>
	<PopoverHeader title="Privacy" icon="shield" {showBack} onback={handleBack}>
		{#snippet actions()}
			<label class="shell-badge" class:accent={anySensor} class:success={!anySensor}>
				{anySensor ? 'Active' : 'Clear'}
			</label>
		{/snippet}
	</PopoverHeader>

	<box class="shell-card compact" orientation="vertical" spacing={8}>
		<!-- Microphone (global + per-app mute) -->
		{#if privacy.micActive || audio}
			<box orientation="vertical" spacing={5}>
				<centerbox>
					<box type="start" spacing={9} valign="center" hexpand>
						<box
							class="priv-badge-icon"
							class:priv-mic-bg={privacy.micActive && !audio?.micMuted}
							width-request={30}
							height-request={30}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<MatIcon
								name={audio?.micMuted ? 'mic_off' : 'mic'}
								size={15}
								filled={privacy.micActive}
								center
								class={privacy.micActive && !audio?.micMuted ? 'priv-mic-icon' : 'shell-muted'}
							/>
						</box>
						<box orientation="vertical" spacing={0} hexpand>
							<label xalign={0} class="priv-row-title">Microphone</label>
							<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
								{micSubtitle}
							</label>
						</box>
					</box>
					{#if audio}
						<button
							type="end"
							class="shell-chip sm"
							class:on={audio.micMuted}
							valign="center"
							focusable
							aria-pressed={audio.micMuted}
							aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
							onclick={() => void toggleMicMute()}
						>
							{audio.micMuted ? 'Unmute' : 'Mute'}
						</button>
					{/if}
				</centerbox>

				{#if audio && activeRecorders.length > 0 && !audio.micMuted}
					<box orientation="vertical" spacing={3}>
						{#each activeRecorders as rec (rec.id)}
							<box class="priv-sub-row" spacing={6} valign="center">
								<MatIcon
									name={rec.muted ? 'mic_off' : 'graphic_eq'}
									size={13}
									class={rec.muted ? 'shell-muted' : 'priv-mic-icon'}
								/>
								<label xalign={0} hexpand ellipsize="end" width-chars={1} class="shell-pop-sub">
									{rec.name}
								</label>
								<button
									class="priv-mini-btn"
									class:on={rec.muted}
									focusable
									aria-pressed={rec.muted}
									aria-label={rec.muted ? `Unmute ${rec.name}` : `Mute ${rec.name}`}
									onclick={() => void toggleRecorderMute(rec)}
								>
									{rec.muted ? 'Unmute' : 'Mute'}
								</button>
							</box>
						{/each}
					</box>
				{/if}
			</box>
		{/if}

		<!-- Camera (temporary pause/resume for PipeWire camera links) -->
		{#if cameraVisible}
			<centerbox>
				<box type="start" spacing={9} valign="center" hexpand>
					<box
						class="priv-badge-icon"
						class:priv-cam-bg={privacy.cameraActive && !cameraBlocked}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon
							name={cameraBlocked ? 'videocam_off' : 'videocam'}
							size={15}
							filled={privacy.cameraActive && !cameraBlocked}
							center
							class={privacy.cameraActive && !cameraBlocked ? 'priv-cam-icon' : 'shell-muted'}
						/>
					</box>
					<box orientation="vertical" spacing={0} hexpand>
						<label xalign={0} class="priv-row-title">Camera</label>
						<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
							{cameraSubtitle}
						</label>
					</box>
				</box>
				{#if cameraCanBlock && audio?.toggleCameraBlock}
					<button
						type="end"
						class="shell-chip sm"
						class:on={cameraBlocked}
						valign="center"
						focusable
						aria-pressed={cameraBlocked}
						aria-label={cameraBlocked ? 'Resume camera' : 'Pause camera'}
						onclick={() => void toggleCameraPause()}
					>
						{cameraBlocked ? 'Resume' : 'Pause'}
					</button>
				{/if}
			</centerbox>
		{/if}

		<!-- Screen Share (consolidated pause/stop + inline Dynamic Cast controls ONLY when dynamic) -->
		{#if screenVisible}
			<box orientation="vertical" spacing={6}>
				<centerbox>
					<box type="start" spacing={9} valign="center" hexpand>
						<box
							class="priv-badge-icon"
							class:priv-screen-bg={!screenBlocked && !isDynamicBlank}
							width-request={30}
							height-request={30}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<MatIcon
								name={screenBlocked || isDynamicBlank ? 'stop_screen_share' : 'screen_share'}
								size={15}
								filled={!screenBlocked && !isDynamicBlank}
								center
								class={!screenBlocked && !isDynamicBlank ? 'priv-screen-icon' : 'shell-muted'}
							/>
						</box>
						<box orientation="vertical" spacing={0} hexpand>
							<label xalign={0} class="priv-row-title">Screen</label>
							<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
								{screenSubtitle}
							</label>
						</box>
					</box>

					<box type="end" spacing={4} valign="center">
						{#if !hasDynamicCast && screenCanBlock && audio?.toggleScreenBlock}
							<button
								class="shell-chip sm"
								class:on={screenBlocked}
								valign="center"
								focusable
								aria-pressed={screenBlocked}
								aria-label={screenBlocked ? 'Resume screen share' : 'Pause screen share'}
								onclick={() => void toggleScreenPause()}
							>
								{screenBlocked ? 'Resume' : 'Pause'}
							</button>
						{/if}
						{#if singleStoppableSessionId !== null}
							<button
								class="priv-stop-chip"
								disabled={busyCast}
								valign="center"
								focusable
								aria-label="Stop screen share"
								tooltip="End screen share"
								onclick={() => void stopCastSession(singleStoppableSessionId)}
							>
								Stop
							</button>
						{/if}
					</box>
				</centerbox>

				{#if casts.length > 1}
					<box orientation="vertical" spacing={3}>
						{#each casts as cast (cast.streamId)}
							<box class="priv-sub-row" spacing={6} valign="center">
								<MatIcon
									name={cast.kind === 'window'
										? 'web_asset'
										: cast.kind === 'output'
											? 'desktop_windows'
											: 'pause_presentation'}
									size={13}
									class="priv-screen-icon"
								/>
								<label xalign={0} hexpand ellipsize="end" width-chars={1} class="shell-pop-sub">
									{cast.isDynamicTarget ? `Dynamic · ${describeCastTarget(cast)}` : describeCastTarget(cast)}
								</label>
								{#if typeof cast.sessionId === 'number' && screencast?.stopCast}
									<button
										class="priv-mini-btn danger"
										disabled={busyCast}
										focusable
										aria-label={`Stop casting ${describeCastTarget(cast)}`}
										onclick={() => void stopCastSession(cast.sessionId as number)}
									>
										Stop
									</button>
								{/if}
							</box>
						{/each}
					</box>
				{/if}

				{#if hasDynamicCast && screencast}
					<box orientation="vertical" spacing={5}>
						<box spacing={4} homogeneous>
							<button
								class="priv-cast-btn"
								disabled={busyCast}
								focusable
								aria-label="Cast focused window"
								tooltip="Cast focused window"
								onclick={() => void bindCastWindow()}
							>
								<box spacing={3} halign="center" valign="center">
									<MatIcon name="web_asset" size={12} />
									<label>Win</label>
								</box>
							</button>
							<button
								class="priv-cast-btn"
								disabled={busyCast}
								focusable
								aria-label="Cast active display"
								tooltip="Cast active display"
								onclick={() => void bindCastOutput()}
							>
								<box spacing={3} halign="center" valign="center">
									<MatIcon name="desktop_windows" size={12} />
									<label>Screen</label>
								</box>
							</button>
							{#if windows.length > 0}
								<button
									class="priv-cast-btn"
									class:on={showWindowPicker}
									focusable
									aria-expanded={showWindowPicker}
									aria-label="Pick a window to cast"
									tooltip="Pick window"
									onclick={() => (showWindowPicker = !showWindowPicker)}
								>
									<box spacing={3} halign="center" valign="center">
										<MatIcon name="tab" size={12} />
										<label>Pick</label>
									</box>
								</button>
							{/if}
							<button
								class="priv-cast-btn"
								class:on={isDynamicBlank}
								disabled={busyCast}
								focusable
								aria-pressed={isDynamicBlank}
								aria-label="Blank dynamic cast stream"
								tooltip="Temporarily blank cast"
								onclick={() => void clearCast()}
							>
								<box spacing={3} halign="center" valign="center">
									<MatIcon name="visibility_off" size={12} />
									<label>Blank</label>
								</box>
							</button>
						</box>

						<revealer
							reveal-child={showWindowPicker}
							transition-type="slide-down"
							transition-duration={150}
						>
							{#if showWindowPicker}
								<scrolledwindow
									height-request={124}
									overlay-scrolling={true}
									vscrollbar-policy="automatic"
									hscrollbar-policy="never"
								>
									<box orientation="vertical" spacing={2}>
										{#each windows as win (win.id)}
											<button
												class="shell-list-btn"
												focusable
												aria-label={`Cast window ${win.title || win.appId}`}
												onclick={() => void bindCastWindow(win.id, win.title || win.appId)}
											>
												<box spacing={6} valign="center">
													<MatIcon name="web_asset" size={13} class="priv-screen-icon" />
													<label xalign={0} hexpand ellipsize="end" width-chars={1}>
														{win.title || win.appId}
													</label>
												</box>
											</button>
										{/each}
									</box>
								</scrolledwindow>
							{/if}
						</revealer>
					</box>
				{/if}
			</box>
		{/if}

		<!-- Location (only when an external app is actively querying GeoClue2) -->
		{#if locationActive}
			<box spacing={9} valign="center">
				<box
					class="priv-badge-icon priv-loc-bg"
					width-request={30}
					height-request={30}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<MatIcon name="location_on" size={15} filled center class="shell-primary-icon" />
				</box>
				<box orientation="vertical" spacing={0} hexpand>
					<label xalign={0} class="priv-row-title">Location</label>
					<label xalign={0} class="shell-pop-sub">Active</label>
				</box>
			</box>
		{/if}

		{#if !audio && !anySensor}
			<box spacing={8} valign="center">
				<MatIcon name="verified_user" size={16} class="shell-good-icon" />
				<label xalign={0} class="shell-pop-sub">No active sensors</label>
			</box>
		{/if}
	</box>
</box>
