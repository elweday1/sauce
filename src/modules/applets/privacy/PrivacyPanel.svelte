<script lang="ts">
	import type { AudioContract, AudioPrivacyApp, AudioStreamInfo } from '#modules/pipewire/types';
	import type { CastSessionInfo, CompositorContract, WindowInfo } from '#modules/niri/types';
	import type { LocationContract } from '#modules/geoclue/types';
	import { announce, getGI, setup } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host';
	import { MatIcon, PopoverHeader } from '#ui';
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
			cameraCanKill: false,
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
	const primaryDynamicCast = $derived(dynamicCasts[0] ?? null);
	const hasDynamicCast = $derived(dynamicCasts.length > 0);
	const isDynamicBlank = $derived(
		hasDynamicCast && dynamicCasts.every((c) => c.kind === 'nothing')
	);
	const windows = $derived<WindowInfo[]>(compositor?.windows ?? []);

	const micVisible = $derived(privacy.micActive || Boolean(audio));
	const cameraBlocked = $derived(Boolean(privacy.cameraBlocked));
	const cameraCanBlock = $derived(Boolean(privacy.cameraCanBlock || cameraBlocked));
	const cameraCanKill = $derived(Boolean(privacy.cameraCanKill || cameraCanBlock));
	const cameraVisible = $derived(privacy.cameraActive || cameraBlocked);

	const screenBlocked = $derived(Boolean(privacy.screenBlocked));
	const screenCanBlock = $derived(Boolean(privacy.screenCanBlock || screenBlocked));
	const screenVisible = $derived(privacy.screenShareActive || screenBlocked || casts.length > 0);

	const locationActive = $derived(Boolean(location?.inUse));
	const locationBlocked = $derived(Boolean(location?.blocked));
	const locationVisible = $derived(locationActive || locationBlocked);

	const anySensor = $derived(
		privacy.micActive || cameraVisible || screenVisible || locationVisible
	);

	const singleCast = $derived(casts.length === 1 ? casts[0] : null);
	const singleStoppableSessionId = $derived(
		singleCast && typeof singleCast.sessionId === 'number' && screencast?.stopCast
			? singleCast.sessionId
			: null
	);

	// Right-side clearance inside full-width expandable overlay rows so labels ellipsize cleanly before pills
	const micOverlayMarginEnd = $derived(audio ? (audio.micMuted ? 82 : 70) : 6);
	const screenOverlayMarginEnd = $derived.by(() => {
		const hasPause = hasDynamicCast && Boolean(screencast) && !isDynamicBlank;
		const hasStop = singleStoppableSessionId !== null;
		if (hasPause && hasStop) return 118;
		if (hasPause) return 68;
		if (hasStop) return 60;
		return 6;
	});

	let micExpanded = $state(false);
	let castExpanded = $state(false);
	let busyCast = $state(false);
	let busyLocation = $state(false);
	let panelWidget: any = null;

	const iconNameCache = new Map<string, string | null>();

	$effect(() => {
		if (activeRecorders.length === 0 && micExpanded) {
			micExpanded = false;
		}
	});

	$effect(() => {
		if (!hasDynamicCast && castExpanded) {
			castExpanded = false;
		}
	});

	function resolveAppIcon(...hints: Array<string | null | undefined>): string | null {
		const key = hints.filter(Boolean).join('|');
		if (!key) return null;
		if (iconNameCache.has(key)) return iconNameCache.get(key) ?? null;
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		let resolved: string | null = null;
		try {
			const display = Gdk?.Display?.get_default?.();
			const theme = display ? Gtk?.IconTheme?.get_for_display?.(display) : null;
			if (theme) {
				for (const raw of hints) {
					const clean = String(raw ?? '').trim();
					if (!clean) continue;
					const lower = clean.toLowerCase();
					const last = lower.split('.').pop() ?? lower;
					const base = last.split(/\s+/)[0] ?? last;
					for (const cand of [clean, lower, last, base]) {
						if (cand && theme.has_icon(cand)) {
							resolved = cand;
							break;
						}
					}
					if (resolved) break;
				}
			}
		} catch {
			// ignore headless
		}
		if (iconNameCache.size > 128) iconNameCache.clear();
		iconNameCache.set(key, resolved);
		return resolved;
	}

	function describeCastTarget(cast: CastSessionInfo): string {
		if (cast.kind === 'window') {
			const win = windows.find((w) => w.id === cast.targetId);
			return win ? win.title || win.appId : `Window #${cast.targetId ?? '?'}`;
		}
		if (cast.kind === 'output') {
			return cast.output || 'Display';
		}
		return 'Paused';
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
		if (!cameraCanBlock && !cameraCanKill) return names ? `${names} · Direct` : 'Direct device';
		return names || 'Active';
	});

	const screenSubtitle = $derived.by(() => {
		const names = screenApps.join(', ');
		if (screenBlocked) return names ? `Paused · ${names}` : 'Paused';
		if (singleCast) {
			return describeCastTarget(singleCast);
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

	async function stopCameraShare() {
		if (!audio?.killCameraShare) return;
		await audio.killCameraShare();
		announce(panelWidget, 'Camera stopped', 'medium');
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
			castExpanded = false;
			announce(panelWidget, 'Screen share stopped', 'medium');
		} finally {
			busyCast = false;
		}
	}

	async function bindCastWindow(winId: number | string, label: string) {
		if (!screencast || busyCast) return;
		busyCast = true;
		try {
			await screencast.setDynamicCastWindow(winId);
			announce(panelWidget, `Casting ${label}`, 'medium');
		} finally {
			busyCast = false;
		}
	}

	async function bindCastOutput() {
		if (!screencast || busyCast) return;
		busyCast = true;
		try {
			await screencast.setDynamicCastOutput();
			announce(panelWidget, 'Casting display', 'medium');
		} finally {
			busyCast = false;
		}
	}

	async function pauseDynamicCast() {
		if (!screencast || busyCast) return;
		busyCast = true;
		try {
			await screencast.clearDynamicCast();
			announce(panelWidget, 'Screen share paused', 'medium');
		} finally {
			busyCast = false;
		}
	}

	async function stopLocationShare() {
		if (!location?.killShare || busyLocation) return;
		busyLocation = true;
		try {
			await location.killShare();
			announce(panelWidget, 'Location stopped', 'medium');
		} finally {
			busyLocation = false;
		}
	}

	async function resumeLocationShare() {
		if (!location?.resumeShare || busyLocation) return;
		busyLocation = true;
		try {
			await location.resumeShare();
			announce(panelWidget, 'Location resumed', 'medium');
		} finally {
			busyLocation = false;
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
	width-request={presentation === 'popover' ? 296 : undefined}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	accessible-role="region"
	aria-label="Privacy sensors and share controls"
>
	<PopoverHeader title="Privacy" icon="shield" {showBack} onback={handleBack}>
		{#snippet actions()}
			<label class="shell-badge" class:accent={anySensor} class:success={!anySensor}>
				{anySensor ? 'Active' : 'Clear'}
			</label>
		{/snippet}
	</PopoverHeader>

	<box class="shell-card priv-card" orientation="vertical" spacing={4}>
		<!-- Microphone (full-row expand target + overlaid Mute pill + clean per-app list) -->
		{#if micVisible}
			<box orientation="vertical" spacing={4}>
				{#if audio && activeRecorders.length > 0}
					<overlay hexpand>
						<button
							class="priv-row-trigger"
							hexpand
							focusable
							aria-expanded={micExpanded}
							aria-label={`Microphone: ${micSubtitle}. Toggle per-app microphone mute`}
							onclick={() => (micExpanded = !micExpanded)}
						>
							<box spacing={9} valign="center" hexpand margin-end={micOverlayMarginEnd}>
								<box
									class="priv-badge-icon"
									class:priv-mic-bg={privacy.micActive && !audio.micMuted}
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									halign="center"
									valign="center"
								>
									<MatIcon
										name={audio.micMuted ? 'mic_off' : 'mic'}
										size={15}
										filled={privacy.micActive}
										center
										class={privacy.micActive && !audio.micMuted ? 'priv-mic-icon' : 'shell-muted'}
									/>
								</box>
								<box orientation="vertical" spacing={0} hexpand valign="center">
									<box spacing={2} valign="center">
										<label xalign={0} class="priv-row-title">Microphone</label>
										<MatIcon
											name={micExpanded ? 'expand_less' : 'expand_more'}
											size={14}
											class="priv-inline-caret"
										/>
									</box>
									<label
										xalign={0}
										class="shell-pop-sub"
										ellipsize="end"
										width-chars={1}
										max-width-chars={18}
									>
										{micSubtitle}
									</label>
								</box>
							</box>
						</button>

						<box type="overlay" halign="end" valign="center" margin-end={6} spacing={4}>
							<button
								class="priv-action-chip"
								class:on={audio.micMuted}
								valign="center"
								focusable
								aria-pressed={audio.micMuted}
								aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
								onclick={() => void toggleMicMute()}
							>
								{audio.micMuted ? 'Unmute' : 'Mute'}
							</button>
						</box>
					</overlay>

					<revealer
						reveal-child={micExpanded}
						transition-type="slide-down"
						transition-duration={150}
					>
						{#if micExpanded}
							<box class="priv-tray" orientation="vertical" spacing={2}>
								{#each activeRecorders as rec (rec.id)}
									{@const appIcon = resolveAppIcon(rec.iconName, rec.appId, rec.name)}
									<box class="priv-app-row" class:muted={rec.muted} spacing={8} valign="center" hexpand>
										<box
											class="priv-app-icon-box"
											width-request={24}
											height-request={24}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										>
											{#if appIcon}
												<image
													icon-name={appIcon}
													pixel-size={16}
													halign="center"
													valign="center"
													accessible-role="presentation"
												/>
											{:else}
												<MatIcon
													name={rec.muted ? 'mic_off' : 'mic'}
													size={14}
													center
													class={rec.muted ? 'shell-muted' : 'priv-mic-icon'}
												/>
											{/if}
										</box>
										<label
											xalign={0}
											hexpand
											ellipsize="end"
											width-chars={1}
											max-width-chars={18}
											class="priv-app-name"
										>
											{rec.name}
										</label>
										<button
											class="priv-action-chip compact"
											class:on={rec.muted}
											hexpand={false}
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
					</revealer>
				{:else}
					<box class="priv-row-static" spacing={8} valign="center" hexpand>
						<box spacing={9} valign="center" hexpand>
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
							<box orientation="vertical" spacing={0} hexpand valign="center">
								<label xalign={0} class="priv-row-title">Microphone</label>
								<label
									xalign={0}
									class="shell-pop-sub"
									ellipsize="end"
									width-chars={1}
									max-width-chars={18}
								>
									{micSubtitle}
								</label>
							</box>
						</box>
						{#if audio}
							<button
								class="priv-action-chip"
								class:on={audio.micMuted}
								valign="center"
								hexpand={false}
								focusable
								aria-pressed={audio.micMuted}
								aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
								onclick={() => void toggleMicMute()}
							>
								{audio.micMuted ? 'Unmute' : 'Mute'}
							</button>
						{/if}
					</box>
				{/if}
			</box>
		{/if}

		<!-- Camera (Pause/Resume + Stop) -->
		{#if cameraVisible}
			{#if micVisible}
				<box class="priv-divider" />
			{/if}
			<box class="priv-row-static" spacing={8} valign="center" hexpand>
				<box spacing={9} valign="center" hexpand>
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
					<box orientation="vertical" spacing={0} hexpand valign="center">
						<label xalign={0} class="priv-row-title">Camera</label>
						<label
							xalign={0}
							class="shell-pop-sub"
							ellipsize="end"
							width-chars={1}
							max-width-chars={16}
						>
							{cameraSubtitle}
						</label>
					</box>
				</box>

				<box spacing={4} valign="center" hexpand={false}>
					{#if cameraBlocked && audio?.toggleCameraBlock}
						<button
							class="priv-action-chip on"
							valign="center"
							focusable
							aria-pressed={true}
							aria-label="Resume camera"
							onclick={() => void toggleCameraPause()}
						>
							Resume
						</button>
					{:else}
						{#if cameraCanBlock && audio?.toggleCameraBlock}
							<button
								class="priv-action-chip"
								valign="center"
								focusable
								aria-pressed={false}
								aria-label="Pause camera access until resumed"
								tooltip="Pause camera until resumed"
								onclick={() => void toggleCameraPause()}
							>
								Pause
							</button>
						{/if}
						{#if cameraCanKill && audio?.killCameraShare}
							<button
								class="priv-action-chip danger"
								valign="center"
								focusable
								aria-label="Stop camera share"
								tooltip="Stop camera share"
								onclick={() => void stopCameraShare()}
							>
								Stop
							</button>
						{/if}
					{/if}
				</box>
			</box>
		{/if}

		<!-- Screen Share (full-row expand target for Dynamic Cast + overlaid Pause/Stop pills) -->
		{#if screenVisible}
			{#if micVisible || cameraVisible}
				<box class="priv-divider" />
			{/if}
			<box orientation="vertical" spacing={4}>
				{#if hasDynamicCast && screencast}
					<overlay hexpand>
						<button
							class="priv-row-trigger"
							hexpand
							focusable
							aria-expanded={castExpanded}
							aria-label={`Screen: ${screenSubtitle}. Switch dynamic cast target`}
							onclick={() => (castExpanded = !castExpanded)}
						>
							<box spacing={9} valign="center" hexpand margin-end={screenOverlayMarginEnd}>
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
								<box orientation="vertical" spacing={0} hexpand valign="center">
									<box spacing={2} valign="center">
										<label xalign={0} class="priv-row-title">Screen</label>
										<MatIcon
											name={castExpanded ? 'expand_less' : 'expand_more'}
											size={14}
											class="priv-inline-caret"
										/>
									</box>
									<label
										xalign={0}
										class="shell-pop-sub"
										ellipsize="end"
										width-chars={1}
										max-width-chars={15}
									>
										{screenSubtitle}
									</label>
								</box>
							</box>
						</button>

						<box type="overlay" halign="end" valign="center" margin-end={6} spacing={4}>
							{#if !isDynamicBlank}
								<button
									class="priv-action-chip"
									disabled={busyCast}
									valign="center"
									focusable
									aria-label="Pause screen share"
									tooltip="Blank cast stream"
									onclick={() => void pauseDynamicCast()}
								>
									Pause
								</button>
							{/if}
							{#if singleStoppableSessionId !== null}
								<button
									class="priv-action-chip danger"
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
					</overlay>
				{:else}
					<box class="priv-row-static" spacing={8} valign="center" hexpand>
						<box spacing={9} valign="center" hexpand>
							<box
								class="priv-badge-icon"
								class:priv-screen-bg={!screenBlocked}
								width-request={30}
								height-request={30}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon
									name={screenBlocked ? 'stop_screen_share' : 'screen_share'}
									size={15}
									filled={!screenBlocked}
									center
									class={!screenBlocked ? 'priv-screen-icon' : 'shell-muted'}
								/>
							</box>
							<box orientation="vertical" spacing={0} hexpand valign="center">
								<label xalign={0} class="priv-row-title">Screen</label>
								<label
									xalign={0}
									class="shell-pop-sub"
									ellipsize="end"
									width-chars={1}
									max-width-chars={15}
								>
									{screenSubtitle}
								</label>
							</box>
						</box>

						<box spacing={4} valign="center" hexpand={false}>
							{#if screenCanBlock && audio?.toggleScreenBlock}
								<button
									class="priv-action-chip"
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
									class="priv-action-chip danger"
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
					</box>
				{/if}

				{#if casts.length > 1}
					<box class="priv-tray" orientation="vertical" spacing={2}>
						{#each casts as cast (cast.streamId)}
							<box class="priv-app-row" spacing={8} valign="center" hexpand>
								<box
									class="priv-app-icon-box"
									width-request={24}
									height-request={24}
									hexpand={false}
									vexpand={false}
									halign="center"
									valign="center"
								>
									<MatIcon
										name={cast.kind === 'window'
											? 'web_asset'
											: cast.kind === 'output'
												? 'desktop_windows'
												: 'pause_presentation'}
										size={14}
										center
										class="priv-screen-icon"
									/>
								</box>
								<label
									xalign={0}
									hexpand
									ellipsize="end"
									width-chars={1}
									max-width-chars={18}
									class="priv-app-name"
								>
									{describeCastTarget(cast)}
								</label>
								{#if typeof cast.sessionId === 'number' && screencast?.stopCast}
									<button
										class="priv-action-chip compact danger"
										disabled={busyCast}
										hexpand={false}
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

				<!-- Simplified single-level Dynamic Cast target list -->
				{#if hasDynamicCast && screencast}
					<revealer
						reveal-child={castExpanded}
						transition-type="slide-down"
						transition-duration={150}
					>
						{#if castExpanded}
							{@const isDisplayTarget = primaryDynamicCast?.kind === 'output'}
							<box class="priv-tray" orientation="vertical" spacing={2}>
								<button
									class="shell-list-btn priv-target-btn"
									class:selected={isDisplayTarget}
									disabled={busyCast}
									focusable
									aria-label="Cast active display"
									onclick={() => void bindCastOutput()}
								>
									<box spacing={8} valign="center" hexpand>
										<box
											class="priv-app-icon-box"
											width-request={22}
											height-request={22}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										>
											<MatIcon
												name="desktop_windows"
												size={14}
												center
												class={isDisplayTarget ? 'priv-screen-icon' : 'shell-muted'}
											/>
										</box>
										<label
											xalign={0}
											hexpand
											ellipsize="end"
											width-chars={1}
											max-width-chars={22}
											class="priv-app-name"
										>
											Active Display
										</label>
										{#if isDisplayTarget}
											<MatIcon name="check" size={14} class="priv-screen-icon" />
										{/if}
									</box>
								</button>

								{#if windows.length > 0}
									{#if windows.length > 4}
										<scrolledwindow
											width-request={252}
											height-request={136}
											propagate-natural-width={false}
											propagate-natural-height={false}
											overlay-scrolling={true}
											vscrollbar-policy="automatic"
											hscrollbar-policy="never"
										>
											<box orientation="vertical" spacing={2}>
												{#each windows as win (win.id)}
													{@const isTarget =
														primaryDynamicCast?.kind === 'window' &&
														primaryDynamicCast.targetId === win.id}
													{@const winIcon = resolveAppIcon(win.appId)}
													<button
														class="shell-list-btn priv-target-btn"
														class:selected={isTarget}
														disabled={busyCast}
														focusable
														aria-label={`Cast window ${win.title || win.appId}`}
														onclick={() => void bindCastWindow(win.id, win.title || win.appId)}
													>
														<box spacing={8} valign="center" hexpand>
															<box
																class="priv-app-icon-box"
																width-request={22}
																height-request={22}
																hexpand={false}
																vexpand={false}
																halign="center"
																valign="center"
															>
																{#if winIcon}
																	<image
																		icon-name={winIcon}
																		pixel-size={16}
																		halign="center"
																		valign="center"
																		accessible-role="presentation"
																	/>
																{:else}
																	<MatIcon
																		name="web_asset"
																		size={14}
																		center
																		class={isTarget ? 'priv-screen-icon' : 'shell-muted'}
																	/>
																{/if}
															</box>
															<label
																xalign={0}
																hexpand
																ellipsize="end"
																width-chars={1}
																max-width-chars={21}
																class="priv-app-name"
															>
																{win.title || win.appId}
															</label>
															{#if isTarget}
																<MatIcon name="check" size={14} class="priv-screen-icon" />
															{/if}
														</box>
													</button>
												{/each}
											</box>
										</scrolledwindow>
									{:else}
										{#each windows as win (win.id)}
											{@const isTarget =
												primaryDynamicCast?.kind === 'window' &&
												primaryDynamicCast.targetId === win.id}
											{@const winIcon = resolveAppIcon(win.appId)}
											<button
												class="shell-list-btn priv-target-btn"
												class:selected={isTarget}
												disabled={busyCast}
												focusable
												aria-label={`Cast window ${win.title || win.appId}`}
												onclick={() => void bindCastWindow(win.id, win.title || win.appId)}
											>
												<box spacing={8} valign="center" hexpand>
													<box
														class="priv-app-icon-box"
														width-request={22}
														height-request={22}
														hexpand={false}
														vexpand={false}
														halign="center"
														valign="center"
													>
														{#if winIcon}
															<image
																icon-name={winIcon}
																pixel-size={16}
																halign="center"
																valign="center"
																accessible-role="presentation"
															/>
														{:else}
															<MatIcon
																name="web_asset"
																size={14}
																center
																class={isTarget ? 'priv-screen-icon' : 'shell-muted'}
															/>
														{/if}
													</box>
													<label
														xalign={0}
														hexpand
														ellipsize="end"
														width-chars={1}
														max-width-chars={21}
														class="priv-app-name"
													>
														{win.title || win.appId}
													</label>
													{#if isTarget}
														<MatIcon name="check" size={14} class="priv-screen-icon" />
													{/if}
												</box>
											</button>
										{/each}
									{/if}
								{/if}
							</box>
						{/if}
					</revealer>
				{/if}
			</box>
		{/if}

		<!-- Location (Stop / Resume) -->
		{#if locationVisible}
			{#if micVisible || cameraVisible || screenVisible}
				<box class="priv-divider" />
			{/if}
			<box class="priv-row-static" spacing={8} valign="center" hexpand>
				<box spacing={9} valign="center" hexpand>
					<box
						class="priv-badge-icon"
						class:priv-loc-bg={locationActive && !locationBlocked}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon
							name={locationBlocked ? 'location_off' : 'location_on'}
							size={15}
							filled={locationActive && !locationBlocked}
							center
							class={locationActive && !locationBlocked ? 'shell-primary-icon' : 'shell-muted'}
						/>
					</box>
					<box orientation="vertical" spacing={0} hexpand valign="center">
						<label xalign={0} class="priv-row-title">Location</label>
						<label
							xalign={0}
							class="shell-pop-sub"
							ellipsize="end"
							width-chars={1}
							max-width-chars={18}
						>
							{locationBlocked ? 'Paused' : 'Active'}
						</label>
					</box>
				</box>

				<box spacing={4} valign="center" hexpand={false}>
					{#if locationBlocked && location?.resumeShare}
						<button
							class="priv-action-chip on"
							disabled={busyLocation}
							valign="center"
							focusable
							aria-label="Resume location sharing"
							onclick={() => void resumeLocationShare()}
						>
							Resume
						</button>
					{:else if locationActive && location?.killShare}
						<button
							class="priv-action-chip danger"
							disabled={busyLocation}
							valign="center"
							focusable
							aria-label="Stop location sharing"
							tooltip="Stop & block location sharing"
							onclick={() => void stopLocationShare()}
						>
							Stop
						</button>
					{/if}
				</box>
			</box>
		{/if}

		{#if !audio && !anySensor}
			<box class="priv-row-static" spacing={8} valign="center">
				<MatIcon name="verified_user" size={16} class="shell-good-icon" />
				<label xalign={0} class="shell-pop-sub">No active sensors</label>
			</box>
		{/if}
	</box>
</box>
