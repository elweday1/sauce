<script lang="ts">
	import type {
		AudioContract,
		AudioPrivacyApp,
		AudioStreamInfo,
		BrowserContract,
		BrowserPrivacyEntry,
		CastSessionInfo,
		CompositorContract,
		LocationContract,
		WindowInfo
	} from './deps.types.ts';
	import { SvelteMap } from 'svelte/reactivity';
	import { icons } from '#sys/desktop';
	import { exists } from '#sys/fs';
	import { announce } from '#ui/a11y';
	import { scaleDuration } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		CoverImage,
		createWmBusClient,
		getSharedWmBusClient,
		MatIcon,
		PanelScroll,
		PopoverHeader,
		type WmBusClient
	} from '#ui';
	import { getPrivacyContext, type PrivacyModuleConfig } from './index.ts';

	let {
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		ctx,
		audio: audioProp,
		compositor: compositorProp,
		location: locationProp,
		browser: browserProp
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<PrivacyModuleConfig>;
		audio?: AudioContract | null;
		compositor?: CompositorContract | null;
		location?: LocationContract | null;
		browser?: BrowserContract | null;
	} = $props();

	let browserRev = $state(0);
	const resolvedCtx = $derived(ctx ?? getPrivacyContext());
	$effect(() => {
		const c = resolvedCtx;
		if (!c?.on) return;
		const bump = () => {
			browserRev += 1;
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

	const audio = $derived(audioProp ?? resolvedCtx?.useOptional<AudioContract>('audio') ?? null);
	const browser = $derived.by<BrowserContract | null>(() => {
		void browserRev;
		return browserProp ?? resolvedCtx?.useOptional<BrowserContract>('browser') ?? null;
	});
	const directCompositor = $derived(
		compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);

	let fallbackWmBus = $state<WmBusClient | null>(null);
	$effect(() => {
		const c = resolvedCtx;
		if (directCompositor || !c) {
			fallbackWmBus = null;
			return;
		}
		if (c.scope) {
			fallbackWmBus = getSharedWmBusClient(c) ?? null;
			return;
		}
		const client = createWmBusClient(c);
		fallbackWmBus = client;
		return () => {
			client.dispose();
			if (fallbackWmBus === client) fallbackWmBus = null;
		};
	});

	const compositor = $derived(
		directCompositor ?? (fallbackWmBus as unknown as CompositorContract | null)
	);
	const location = $derived(
		locationProp ?? resolvedCtx?.useOptional<LocationContract>('location') ?? null
	);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));
	const isPopover = $derived(presentation === 'popover');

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
		const list = [...new Set(privacy.apps.filter((a) => a.kind === 'mic').map((a) => a.name).filter(Boolean))];
		if (list.length > 0) return list;
		return [...new Set(activeRecorders.map((r) => r.name).filter(Boolean))];
	});
	const cameraApps = $derived(
		[...new Set(privacy.apps.filter((a) => a.kind === 'camera').map((a) => a.name).filter(Boolean))]
	);
	const screenApps = $derived(
		[...new Set(privacy.apps.filter((a) => a.kind === 'screen').map((a) => a.name).filter(Boolean))]
	);
	const browserPrivacyEntries = $derived<BrowserPrivacyEntry[]>(
		browser?.connected ? (browser.privacyEntries ?? []) : []
	);
	const browserIconExists = new SvelteMap<string, boolean>();
	$effect(() => {
		if (!active || browserPrivacyEntries.length === 0) return;
		const pathsToCheck = [
			...new Set(
				browserPrivacyEntries
					.map((e) => e.iconPath?.trim() || '')
					.filter((p) => p.length > 0 && !browserIconExists.has(p))
			)
		];
		if (pathsToCheck.length === 0) return;
		let cancelled = false;
		void Promise.all(
			pathsToCheck.map(async (path) => [path, await exists(path)] as const)
		).then((results) => {
			if (cancelled) return;
			for (const [path, ok] of results) {
				browserIconExists.set(path, ok);
			}
		});
		return () => {
			cancelled = true;
		};
	});
	const browserMicEntries = $derived(browserPrivacyEntries.filter((e) => e.mic));
	const browserCameraEntries = $derived(browserPrivacyEntries.filter((e) => e.camera));
	const browserScreenEntries = $derived(browserPrivacyEntries.filter((e) => e.screen));

	const screencast = $derived(compositor?.screencast ?? null);
	const casts = $derived<CastSessionInfo[]>(screencast?.casts ?? []);
	const dynamicCasts = $derived(casts.filter((c) => c.isDynamicTarget));
	const primaryDynamicCast = $derived(dynamicCasts[0] ?? null);
	const hasDynamicCast = $derived(dynamicCasts.length > 0);
	const isDynamicBlank = $derived(
		hasDynamicCast && dynamicCasts.every((c) => c.kind === 'nothing')
	);
	const canSwitchDynamicCast = $derived(
		Boolean(
			hasDynamicCast &&
				typeof screencast?.setDynamicCastWindow === 'function' &&
				typeof screencast?.setDynamicCastOutput === 'function'
		)
	);
	const canPauseDynamicCast = $derived(
		Boolean(hasDynamicCast && typeof screencast?.clearDynamicCast === 'function')
	);
	const windows = $derived<WindowInfo[]>(compositor?.windows ?? []);

	const micVisible = $derived(privacy.micActive || Boolean(audio) || browserMicEntries.length > 0);
	const cameraBlocked = $derived(Boolean(privacy.cameraBlocked));
	const cameraCanBlock = $derived(Boolean(privacy.cameraCanBlock || cameraBlocked));
	const cameraCanKill = $derived(Boolean(privacy.cameraCanKill || cameraCanBlock));
	const cameraVisible = $derived(
		privacy.cameraActive || cameraBlocked || browserCameraEntries.length > 0
	);

	const screenBlocked = $derived(Boolean(privacy.screenBlocked));
	const screenCanBlock = $derived(Boolean(privacy.screenCanBlock || screenBlocked));
	const screenVisible = $derived(
		privacy.screenShareActive || screenBlocked || casts.length > 0 || browserScreenEntries.length > 0
	);

	const locationActive = $derived(Boolean(location?.inUse));
	const locationBlocked = $derived(Boolean(location?.blocked));
	const locationVisible = $derived(locationActive || locationBlocked);

	const anySensor = $derived(
		privacy.micActive ||
			cameraVisible ||
			screenVisible ||
			locationVisible ||
			browserMicEntries.length > 0
	);

	const singleCast = $derived(casts.length === 1 ? casts[0] : null);
	const singleStoppableSessionId = $derived(
		singleCast && typeof singleCast.sessionId === 'number' && typeof screencast?.stopCast === 'function'
			? singleCast.sessionId
			: null
	);

	// Right-side clearance inside full-width expandable overlay rows so labels ellipsize cleanly before pills
	const micOverlayMarginEnd = $derived(audio ? (audio.micMuted ? 82 : 70) : 6);
	const screenOverlayMarginEnd = $derived.by(() => {
		const hasPause = canPauseDynamicCast && !isDynamicBlank;
		const hasStop = singleStoppableSessionId !== null;
		if (hasPause && hasStop) return 118;
		if (hasPause) return 68;
		if (hasStop) return 60;
		return 6;
	});

	let micExpanded = $state(false);
	let castExpanded = $state(false);
	let busyMic = $state(false);
	let busyCamera = $state(false);
	let busyScreen = $state(false);
	let busyCast = $state(false);
	let busyLocation = $state(false);
	let panelWidget: any = null;

	const iconNameCache = new Map<string, string | null>();

	$effect(() => {
		if (!active) {
			micExpanded = false;
			castExpanded = false;
		}
	});

	$effect(() => {
		if (activeRecorders.length === 0 && micExpanded) {
			micExpanded = false;
		}
	});

	$effect(() => {
		if (!canSwitchDynamicCast && castExpanded) {
			castExpanded = false;
		}
	});

	function resolveAppIcon(...hints: Array<string | null | undefined>): string | null {
		const key = hints.filter(Boolean).join('|');
		if (!key) return null;
		if (iconNameCache.has(key)) return iconNameCache.get(key) ?? null;
		let resolved: string | null = null;
		for (const raw of hints) {
			const clean = String(raw ?? '').trim();
			if (!clean) continue;
			const lower = clean.toLowerCase();
			const last = lower.split('.').pop() ?? lower;
			const base = last.split(/\s+/)[0] ?? last;
			for (const cand of [clean, lower, last, base]) {
				if (cand && icons.exists(cand)) {
					resolved = cand;
					break;
				}
			}
			if (resolved) break;
		}
		if (iconNameCache.size > 128) iconNameCache.clear();
		iconNameCache.set(key, resolved);
		return resolved;
	}

	function describeCastTarget(cast: CastSessionInfo): string {
		if (cast.kind === 'window') {
			const win = windows.find((w) => w.id === cast.targetId);
			return win ? win.title || win.appId || `Window #${cast.targetId ?? '?'}` : `Window #${cast.targetId ?? '?'}`;
		}
		if (cast.kind === 'output') {
			return cast.output || 'Display';
		}
		return 'Paused';
	}

	const micSubtitle = $derived.by(() => {
		if (audio?.micMuted) return 'Muted';
		if (browserMicEntries.length > 0 && activeRecorders.length <= 1) {
			const siteNames =
				micApps.length > 0
					? micApps.join(', ')
					: browserMicEntries
							.map((e) => e.siteName || e.hostname)
							.filter(Boolean)
							.join(', ');
			if (siteNames) return activeRecorders[0]?.muted ? `${siteNames} · Muted` : siteNames;
		}
		if (activeRecorders.length === 1) {
			const rec = activeRecorders[0];
			return rec.muted ? `${rec.name} · Muted` : rec.name;
		}
		if (activeRecorders.length > 1) return `${activeRecorders.length} apps`;
		if (micApps.length > 0) return micApps.join(', ');
		return privacy.micActive ? 'In use' : 'Idle';
	});

	const cameraSubtitle = $derived.by(() => {
		const names =
			cameraApps.join(', ') ||
			browserCameraEntries
				.map((e) => e.siteName || e.hostname)
				.filter(Boolean)
				.join(', ');
		if (cameraBlocked) return names ? `Paused · ${names}` : 'Paused';
		if (!cameraCanBlock && !cameraCanKill) return names ? `${names} · Direct` : 'Direct device';
		return names || 'Active';
	});

	const screenSubtitle = $derived.by(() => {
		const names =
			screenApps.join(', ') ||
			browserScreenEntries
				.map((e) => e.siteName || e.hostname)
				.filter(Boolean)
				.join(', ');
		if (screenBlocked) return names ? `Paused · ${names}` : 'Paused';
		if (singleCast) {
			return describeCastTarget(singleCast);
		}
		if (casts.length > 1) return `${casts.length} streams`;
		return names || 'Sharing';
	});

	function focusBrowserEntry(entry: BrowserPrivacyEntry): void {
		if (browser?.connected) {
			void browser.tabAction(entry.tabId, 'focus');
		}
		const entryTitle = entry.title.trim().toLowerCase();
		const entryHost = entry.hostname.trim().toLowerCase();
		const entrySite = (entry.siteName || entry.hostname).trim().toLowerCase();
		const matchedWin =
			windows.find((w) => {
				const wTitle = (w.title ?? '').trim().toLowerCase();
				const wApp = (w.appId ?? '').trim().toLowerCase();
				if (entryTitle && wTitle.includes(entryTitle)) return true;
				if (entryHost && (wApp.includes(entryHost) || wTitle.includes(entryHost))) return true;
				if (entrySite && (wTitle.includes(entrySite) || wApp.includes(entrySite))) return true;
				return false;
			}) ?? null;
		if (matchedWin) {
			resolvedCtx?.emit?.('wm:focus-window', { id: matchedWin.id });
		}
	}

	async function toggleMicMute() {
		if (!audio || busyMic) return;
		busyMic = true;
		try {
			const nextMuted = !audio.micMuted;
			await audio.toggleMicMute();
			announce(
				panelWidget,
				(audio.micMuted ?? nextMuted) ? 'Microphone muted' : 'Microphone unmuted',
				'medium'
			);
		} catch {
			// ignore transient audio backend failure
		} finally {
			busyMic = false;
		}
	}

	async function toggleRecorderMute(rec: AudioStreamInfo) {
		if (!audio || busyMic) return;
		busyMic = true;
		try {
			const nextMuted = !rec.muted;
			await audio.toggleRecorderMute(rec.id);
			announce(panelWidget, `${rec.name} microphone ${nextMuted ? 'muted' : 'unmuted'}`, 'medium');
		} catch {
			// ignore transient audio backend failure
		} finally {
			busyMic = false;
		}
	}

	async function toggleCameraPause() {
		if (!audio?.toggleCameraBlock || busyCamera) return;
		busyCamera = true;
		try {
			const nextBlocked = !cameraBlocked;
			await audio.toggleCameraBlock();
			announce(panelWidget, nextBlocked ? 'Camera paused' : 'Camera resumed', 'medium');
		} catch {
			// ignore transient camera backend failure
		} finally {
			busyCamera = false;
		}
	}

	async function stopCameraShare() {
		if (!audio?.killCameraShare || busyCamera) return;
		busyCamera = true;
		try {
			await audio.killCameraShare();
			announce(panelWidget, 'Camera stopped', 'medium');
		} catch {
			// ignore transient camera backend failure
		} finally {
			busyCamera = false;
		}
	}

	async function toggleScreenPause() {
		if (!audio?.toggleScreenBlock || busyScreen) return;
		busyScreen = true;
		try {
			const nextBlocked = !screenBlocked;
			await audio.toggleScreenBlock();
			announce(panelWidget, nextBlocked ? 'Screen share paused' : 'Screen share resumed', 'medium');
		} catch {
			// ignore transient screen-share backend failure
		} finally {
			busyScreen = false;
		}
	}

	async function stopCastSession(sessionId: number) {
		if (!screencast?.stopCast || busyCast) return;
		busyCast = true;
		try {
			await screencast.stopCast(sessionId);
			castExpanded = false;
			announce(panelWidget, 'Screen share stopped', 'medium');
		} catch {
			// ignore transient screencast IPC failure
		} finally {
			busyCast = false;
		}
	}

	async function bindCastWindow(winId: number | string, label: string) {
		if (!screencast?.setDynamicCastWindow || busyCast) return;
		busyCast = true;
		try {
			await screencast.setDynamicCastWindow(winId);
			announce(panelWidget, `Casting ${label}`, 'medium');
		} catch {
			// ignore transient screencast IPC failure
		} finally {
			busyCast = false;
		}
	}

	async function bindCastOutput() {
		if (!screencast?.setDynamicCastOutput || busyCast) return;
		busyCast = true;
		try {
			await screencast.setDynamicCastOutput();
			announce(panelWidget, 'Casting display', 'medium');
		} catch {
			// ignore transient screencast IPC failure
		} finally {
			busyCast = false;
		}
	}

	async function pauseDynamicCast() {
		if (!screencast?.clearDynamicCast || busyCast) return;
		busyCast = true;
		try {
			await screencast.clearDynamicCast();
			announce(panelWidget, 'Screen share paused', 'medium');
		} catch {
			// ignore transient screencast IPC failure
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
		} catch {
			// ignore transient location backend failure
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
		} catch {
			// ignore transient location backend failure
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

{#snippet browserSiteRows(entries: readonly BrowserPrivacyEntry[], kind: 'mic' | 'camera' | 'screen')}
	<box class="priv-tray" orientation="vertical" spacing={2}>
		{#each entries as entry (`${kind}-${entry.tabId}`)}
			{@const siteLabel = entry.siteName || entry.hostname || entry.origin || 'Browser Tab'}
			{@const rawIconPath = entry.iconPath?.trim() || ''}
			{@const validIcon = rawIconPath && browserIconExists.get(rawIconPath) ? rawIconPath : null}
			{@const sensorIcon = kind === 'mic' ? 'mic' : kind === 'camera' ? 'videocam' : 'screen_share'}
			{@const sensorClass =
				kind === 'mic' ? 'priv-mic-icon' : kind === 'camera' ? 'priv-cam-icon' : 'priv-screen-icon'}
			<button
				class="shell-list-btn priv-target-btn"
				focusable
				aria-label={`Focus ${siteLabel} tab`}
				tooltip={entry.title
					? `${siteLabel} — ${entry.title} · Click to focus tab`
					: `${siteLabel} · Click to focus tab`}
				onclick={() => focusBrowserEntry(entry)}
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
						{#if validIcon}
							<CoverImage
								file={validIcon}
								width={16}
								height={16}
								radius={4}
								label={`${siteLabel} icon`}
							/>
						{:else}
							<MatIcon name={sensorIcon} size={14} center class={sensorClass} />
						{/if}
					</box>
					<box orientation="vertical" spacing={0} hexpand valign="center">
						<label
							xalign={0}
							ellipsize="end"
							width-chars={1}
							max-width-chars={isPopover ? 20 : 40}
							class="priv-app-name"
						>
							{siteLabel}
						</label>
						{#if entry.title && entry.title.trim().toLowerCase() !== siteLabel.trim().toLowerCase()}
							<label
								xalign={0}
								ellipsize="end"
								width-chars={1}
								max-width-chars={isPopover ? 20 : 40}
								class="shell-pop-sub"
							>
								{entry.title}
							</label>
						{/if}
					</box>
					<MatIcon name="open_in_new" size={13} class="shell-muted" />
				</box>
			</button>
		{/each}
	</box>
{/snippet}

{#snippet castWindowRow(win: WindowInfo)}
	{@const isTarget =
		primaryDynamicCast?.kind === 'window' && primaryDynamicCast.targetId === win.id}
	{@const winIcon = resolveAppIcon(win.appId)}
	{@const winLabel = win.title || win.appId || `Window #${win.id}`}
	<button
		class="shell-list-btn priv-target-btn"
		class:selected={isTarget}
		disabled={busyCast}
		focusable
		role="option"
		aria-selected={isTarget}
		aria-label={`Cast window ${winLabel}`}
		tooltip={winLabel}
		onclick={() => void bindCastWindow(win.id, winLabel)}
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
				max-width-chars={isPopover ? 21 : 42}
				class="priv-app-name"
			>
				{winLabel}
			</label>
			{#if isTarget}
				<MatIcon name="check" size={14} class="priv-screen-icon" />
			{/if}
		</box>
	</button>
{/snippet}

<box
	{@attach attachPanel}
	class="priv-panel"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={8}
	width-request={isPopover ? 296 : undefined}
	hexpand={!isPopover}
	vexpand={presentation === 'tab' ||
		presentation === 'subpage' ||
		presentation === 'standalone'}
	accessible-role="region"
	aria-label="Privacy sensors and share controls"
>
	<PopoverHeader title="Privacy" icon="shield" {showBack} onback={handleBack}>
		{#snippet actions()}
			<label
				class="shell-badge"
				class:accent={anySensor}
				class:success={!anySensor}
				accessible-role="status"
				aria-label={anySensor ? 'Privacy status: active sensors' : 'Privacy status: clear'}
			>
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
							tooltip={micExpanded
								? 'Hide per-app microphone controls'
								: 'Show per-app microphone controls'}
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
										max-width-chars={isPopover ? 18 : 42}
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
								disabled={busyMic}
								valign="center"
								focusable
								aria-pressed={audio.micMuted}
								aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
								tooltip={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
								onclick={() => void toggleMicMute()}
							>
								{audio.micMuted ? 'Unmute' : 'Mute'}
							</button>
						</box>
					</overlay>

					<revealer
						reveal-child={micExpanded}
						transition-type="slide-down"
						transition-duration={scaleDuration(150)}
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
											max-width-chars={isPopover ? 18 : 42}
											class="priv-app-name"
										>
											{rec.name}
										</label>
										<button
											class="priv-action-chip compact"
											class:on={rec.muted}
											disabled={busyMic}
											hexpand={false}
											focusable
											aria-pressed={rec.muted}
											aria-label={rec.muted ? `Unmute ${rec.name}` : `Mute ${rec.name}`}
											tooltip={rec.muted ? `Unmute ${rec.name}` : `Mute ${rec.name}`}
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
									max-width-chars={isPopover ? 18 : 42}
								>
									{micSubtitle}
								</label>
							</box>
						</box>
						{#if audio}
							<button
								class="priv-action-chip"
								class:on={audio.micMuted}
								disabled={busyMic}
								valign="center"
								hexpand={false}
								focusable
								aria-pressed={audio.micMuted}
								aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
								tooltip={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
								onclick={() => void toggleMicMute()}
							>
								{audio.micMuted ? 'Unmute' : 'Mute'}
							</button>
						{/if}
					</box>
				{/if}
				{#if browserMicEntries.length > 0}
					{@render browserSiteRows(browserMicEntries, 'mic')}
				{/if}
			</box>
		{/if}

		<!-- Camera (Pause/Resume + Stop) -->
		{#if cameraVisible}
			{#if micVisible}
				<box class="priv-divider" />
			{/if}
			<box orientation="vertical" spacing={4}>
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
								max-width-chars={isPopover ? 16 : 42}
							>
								{cameraSubtitle}
							</label>
						</box>
					</box>

					<box spacing={4} valign="center" hexpand={false}>
						{#if cameraBlocked && audio?.toggleCameraBlock}
							<button
								class="priv-action-chip on"
								disabled={busyCamera}
								valign="center"
								focusable
								aria-pressed={true}
								aria-label="Resume camera"
								tooltip="Resume camera access"
								onclick={() => void toggleCameraPause()}
							>
								Resume
							</button>
						{:else}
							{#if cameraCanBlock && audio?.toggleCameraBlock}
								<button
									class="priv-action-chip"
									disabled={busyCamera}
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
									disabled={busyCamera}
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
				{#if browserCameraEntries.length > 0}
					{@render browserSiteRows(browserCameraEntries, 'camera')}
				{/if}
			</box>
		{/if}

		<!-- Screen Share (full-row expand target for Dynamic Cast + overlaid Pause/Stop pills) -->
		{#if screenVisible}
			{#if micVisible || cameraVisible}
				<box class="priv-divider" />
			{/if}
			<box orientation="vertical" spacing={4}>
				{#if canSwitchDynamicCast}
					<overlay hexpand>
						<button
							class="priv-row-trigger"
							hexpand
							focusable
							aria-expanded={castExpanded}
							aria-label={`Screen: ${screenSubtitle}. Switch dynamic cast target`}
							tooltip={castExpanded ? 'Hide dynamic cast targets' : 'Choose dynamic cast target'}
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
										max-width-chars={isPopover ? 15 : 42}
									>
										{screenSubtitle}
									</label>
								</box>
							</box>
						</button>

						<box type="overlay" halign="end" valign="center" margin-end={6} spacing={4}>
							{#if canPauseDynamicCast && !isDynamicBlank}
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
								<label xalign={0} class="priv-row-title">Screen</label>
								<label
									xalign={0}
									class="shell-pop-sub"
									ellipsize="end"
									width-chars={1}
									max-width-chars={isPopover ? 15 : 42}
								>
									{screenSubtitle}
								</label>
							</box>
						</box>

						<box spacing={4} valign="center" hexpand={false}>
							{#if canPauseDynamicCast && !isDynamicBlank}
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
							{:else if screenCanBlock && audio?.toggleScreenBlock}
								<button
									class="priv-action-chip"
									class:on={screenBlocked}
									disabled={busyScreen}
									valign="center"
									focusable
									aria-pressed={screenBlocked}
									aria-label={screenBlocked ? 'Resume screen share' : 'Pause screen share'}
									tooltip={screenBlocked ? 'Resume screen share' : 'Pause screen share'}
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
						{#each casts as cast, idx (`${cast.streamId ?? 's'}-${cast.sessionId ?? idx}`)}
							{@const targetDesc = describeCastTarget(cast)}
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
										class={cast.kind === 'nothing' ? 'shell-muted' : 'priv-screen-icon'}
									/>
								</box>
								<label
									xalign={0}
									hexpand
									ellipsize="end"
									width-chars={1}
									max-width-chars={isPopover ? 18 : 42}
									class="priv-app-name"
								>
									{targetDesc}
								</label>
								{#if typeof cast.sessionId === 'number' && typeof screencast?.stopCast === 'function'}
									<button
										class="priv-action-chip compact danger"
										disabled={busyCast}
										hexpand={false}
										focusable
										aria-label={`Stop casting ${targetDesc}`}
										tooltip={`Stop casting ${targetDesc}`}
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
				{#if canSwitchDynamicCast}
					<revealer
						reveal-child={castExpanded}
						transition-type="slide-down"
						transition-duration={scaleDuration(150)}
					>
						{#if castExpanded}
							{@const isDisplayTarget = primaryDynamicCast?.kind === 'output'}
							<box
								class="priv-tray"
								orientation="vertical"
								spacing={2}
								accessible-role="listbox"
								aria-label="Dynamic cast targets"
							>
								<button
									class="shell-list-btn priv-target-btn"
									class:selected={isDisplayTarget}
									disabled={busyCast}
									focusable
									role="option"
									aria-selected={isDisplayTarget}
									aria-label="Cast active display"
									tooltip="Cast active display"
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
											max-width-chars={isPopover ? 22 : 44}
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
										<PanelScroll
											{presentation}
											hexpand={!isPopover}
											minContentHeight={136}
											maxContentHeight={136}
											propagateNaturalHeight
										>
											<box
												orientation="vertical"
												spacing={2}
												width-request={isPopover ? 252 : undefined}
												hexpand={!isPopover}
											>
												{#each windows as win (win.id)}
													{@render castWindowRow(win)}
												{/each}
											</box>
										</PanelScroll>
									{:else}
										{#each windows as win (win.id)}
											{@render castWindowRow(win)}
										{/each}
									{/if}
								{/if}
							</box>
						{/if}
					</revealer>
				{/if}

				{#if browserScreenEntries.length > 0}
					{@render browserSiteRows(browserScreenEntries, 'screen')}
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
							max-width-chars={isPopover ? 18 : 42}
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
							tooltip="Resume location sharing"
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
			<box class="priv-row-static" spacing={8} valign="center" accessible-role="status">
				<MatIcon name="verified_user" size={16} class="shell-good-icon" />
				<label xalign={0} class="shell-pop-sub">No active sensors</label>
			</box>
		{/if}
	</box>
</box>
