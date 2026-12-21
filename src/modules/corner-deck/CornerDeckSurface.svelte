<script lang="ts">
	import type { Component } from 'svelte';
	import { onMount } from 'svelte';
	import { MatIcon, PillPopover } from '#ui';
	import { blurTarget } from '#ui/theme';
	import { getCornerDeckContext, type CornerDeckConfig } from './index.ts';

	interface MediaLike {
		readonly activePlayer?: unknown;
		readonly playing?: boolean;
		readonly title?: string;
		readonly artist?: string;
	}
	interface AudioLike {
		readonly volume?: number;
		readonly muted?: boolean;
	}
	interface NetworkLike {
		readonly primaryKind?: 'ethernet' | 'wifi' | 'wwan' | 'disconnected';
		readonly online?: boolean;
		readonly airplaneMode?: boolean;
		readonly wifi?: {
			readonly enabled?: boolean;
			readonly connected?: boolean;
			readonly signal?: number;
		};
		readonly ethernet?: {
			readonly connected?: boolean;
		};
	}
	interface BatteryLike {
		readonly present?: boolean;
		readonly percent?: number;
		readonly charging?: boolean;
		readonly pluggedIn?: boolean;
	}
	interface NotificationsLike {
		readonly unreadCount?: number;
		readonly dnd?: boolean;
	}
	interface TrayLike {
		readonly items?: ReadonlyArray<{ readonly visibility?: string }>;
	}

	const ctx = getCornerDeckContext();
	const cfg = $derived<CornerDeckConfig>(ctx?.config ?? {});
	const pillHeight = $derived(Number(cfg.height ?? 46));
	const marginBottom = $derived(Number(cfg.marginBottom ?? 0));
	const marginSide = $derived(Number(cfg.marginSide ?? 16));
	const showLauncher = $derived(cfg.showLauncherButton !== false);
	const showMedia = $derived(cfg.showMediaPill !== false);
	const showStatus = $derived(cfg.showStatusPill !== false);

	const media = $derived(ctx?.useOptional<MediaLike>('media') ?? null);
	const audio = $derived(ctx?.useOptional<AudioLike>('audio') ?? null);
	const network = $derived(ctx?.useOptional<NetworkLike>('network') ?? null);
	const battery = $derived(ctx?.useOptional<BatteryLike>('battery') ?? null);
	const notifications = $derived(ctx?.useOptional<NotificationsLike>('notifications') ?? null);
	const tray = $derived(ctx?.useOptional<TrayLike>('tray') ?? null);

	let mediaPopOpen = $state(false);
	let mediaPauseGrace = $state(false);
	let wasMediaPlaying = false;
	let mediaPauseTimer: ReturnType<typeof setTimeout> | null = null;

	function clearMediaPauseTimer(): void {
		if (mediaPauseTimer !== null) {
			clearTimeout(mediaPauseTimer);
			mediaPauseTimer = null;
		}
	}

	$effect(() => {
		const active = Boolean(media?.activePlayer);
		const playing = Boolean(media?.playing);
		const popOpen = mediaPopOpen;
		if (!active) {
			clearMediaPauseTimer();
			wasMediaPlaying = false;
			mediaPauseGrace = false;
			return;
		}
		if (playing || popOpen) {
			clearMediaPauseTimer();
			if (playing) wasMediaPlaying = true;
			mediaPauseGrace = false;
			return;
		}
		if (wasMediaPlaying && mediaPauseTimer === null) {
			mediaPauseGrace = true;
			mediaPauseTimer = setTimeout(() => {
				mediaPauseTimer = null;
				mediaPauseGrace = false;
				wasMediaPlaying = false;
			}, 18_000);
		}
	});

	const hasActiveMedia = $derived(
		Boolean(media?.activePlayer && (media.playing || mediaPopOpen || mediaPauseGrace))
	);
	const trayCount = $derived(
		Array.isArray(tray?.items)
			? tray.items.filter((i) => i.visibility !== 'disabled').length
			: 0
	);
	const mediaLeftMargin = $derived(showLauncher ? marginSide + pillHeight + 8 : marginSide);

	let trayOpen = $state(false);
	let trayPopoverWidget: any = null;
	let ccOpen = $state(false);
	let ccPopoverWidget: any = null;
	let notifOpen = $state(false);
	let notifPopoverWidget: any = null;
	let launcherOpen = $state(false);
	let launcherSurfaceVisible = $state(false);
	let hasSeenLauncherSurfaceEvent = false;

	let TrayPanelComp = $state<Component<any> | null>(null);
	let ControlCenterPanelComp = $state<Component<any> | null>(null);
	let NotificationsPanelComp = $state<Component<any> | null>(null);
	let MediaPillComp = $state<Component<any> | null>(null);
	let trayCtx = $state<any>(null);
	let ccCtx = $state<any>(null);
	let notifCtx = $state<any>(null);
	let mediaCtx = $state<any>(null);

	async function loadModuleSurface(
		moduleId: string,
		kind: 'pill' | 'panel'
	): Promise<{ comp: Component<any>; ctx: any } | null> {
		if (!ctx) return null;
		const handle =
			ctx.getChildModule?.(moduleId) ??
			ctx.getActiveModules?.().find((m) => m.id === moduleId);
		const loader =
			kind === 'pill' ? handle?.surfaces?.pill : (handle?.surfaces?.detail ?? handle?.surfaces?.panel);
		if (typeof loader !== 'function') return null;
		const loaded = await loader();
		const comp = (loaded as any)?.default ?? loaded;
		if (!comp) return null;
		return { comp, ctx: (handle as any)?.ctx ?? null };
	}

	let now = $state(new Date());
	onMount(() => {
		const timer = setInterval(() => {
			now = new Date();
		}, 15_000);
		void loadModuleSurface('media', 'pill').then((loaded) => {
			if (loaded) {
				MediaPillComp = loaded.comp;
				mediaCtx = loaded.ctx;
			}
		});
		const offCloseAll = ctx?.on('surface:close-all', () => {
			closeAllPopovers();
		});
		const offLauncher = ctx?.on('launcher:state', (payload: any) => {
			launcherOpen = Boolean(payload?.open);
			if (!launcherOpen && !hasSeenLauncherSurfaceEvent) {
				launcherSurfaceVisible = false;
			}
		});
		const offLauncherSurface = ctx?.on('launcher:surface', (payload: any) => {
			hasSeenLauncherSurfaceEvent = true;
			launcherSurfaceVisible = Boolean(payload?.visible);
		});
		return () => {
			clearInterval(timer);
			clearMediaPauseTimer();
			offCloseAll?.();
			offLauncher?.();
			offLauncherSurface?.();
		};
	});

	const timeLabel = $derived(
		now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
	);
	const dateLabel = $derived(
		now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
	);

	const wifiIcon = $derived.by(() => {
		if (network?.airplaneMode) return 'airplanemode_active';
		if (network?.primaryKind === 'ethernet' || network?.ethernet?.connected) return 'lan';
		if (network?.primaryKind === 'wifi' || network?.wifi?.connected) {
			const sig = Number(network.wifi?.signal ?? 100);
			if (sig >= 66) return 'wifi';
			if (sig >= 33) return 'wifi_2_bar';
			return 'wifi_1_bar';
		}
		if (network?.online) return 'language';
		return 'wifi_off';
	});

	const volumeIcon = $derived.by(() => {
		if (audio?.muted) return 'volume_off';
		const raw = Number(audio?.volume ?? 0.5);
		const vol = raw > 1 ? raw / 100 : raw;
		if (vol <= 0.01) return 'volume_mute';
		if (vol < 0.5) return 'volume_down';
		return 'volume_up';
	});

	const batteryPct = $derived(Math.round(Number(battery?.percent ?? 0)));
	const batteryIcon = $derived.by(() => {
		if (!battery?.present) return '';
		if (battery.charging) return 'battery_charging_full';
		if (batteryPct >= 90) return 'battery_full';
		if (batteryPct >= 65) return 'battery_5_bar';
		if (batteryPct >= 40) return 'battery_3_bar';
		if (batteryPct >= 15) return 'battery_1_bar';
		return 'battery_alert';
	});

	const unreadCount = $derived(Math.max(0, Number(notifications?.unreadCount ?? 0)));
	const isDnd = $derived(Boolean(notifications?.dnd));

	function closeTray() {
		if (trayOpen && trayPopoverWidget?.popdown) trayPopoverWidget.popdown();
		else trayOpen = false;
	}
	function closeControlCenter() {
		if (ccOpen && ccPopoverWidget?.popdown) ccPopoverWidget.popdown();
		else ccOpen = false;
	}
	function closeNotifs() {
		if (notifOpen && notifPopoverWidget?.popdown) notifPopoverWidget.popdown();
		else notifOpen = false;
	}
	function closeAllPopovers(except?: 'tray' | 'cc' | 'notif') {
		if (except !== 'tray') closeTray();
		if (except !== 'cc') closeControlCenter();
		if (except !== 'notif') closeNotifs();
	}

	function openLauncher() {
		closeAllPopovers();
		ctx?.emit('launcher:toggle', { position: 'bottom-left' });
	}

	function openRadialMenu() {
		closeAllPopovers();
		ctx?.emit('radial:toggle', { mode: 'half' });
	}

	async function toggleTray() {
		closeAllPopovers('tray');
		if (trayOpen) {
			closeTray();
			return;
		}
		if (!TrayPanelComp) {
			const loaded = await loadModuleSurface('tray', 'panel');
			if (!loaded) return;
			TrayPanelComp = loaded.comp;
			trayCtx = loaded.ctx;
		}
		trayOpen = true;
	}

	async function toggleControlCenter() {
		closeAllPopovers('cc');
		if (ccOpen) {
			closeControlCenter();
			return;
		}
		if (!ControlCenterPanelComp) {
			const loaded = await loadModuleSurface('control-center', 'panel');
			if (!loaded) return;
			ControlCenterPanelComp = loaded.comp;
			ccCtx = loaded.ctx;
		}
		ccOpen = true;
	}

	async function toggleNotifs() {
		closeAllPopovers('notif');
		if (notifOpen) {
			closeNotifs();
			return;
		}
		if (!NotificationsPanelComp) {
			const loaded = await loadModuleSurface('notifications', 'panel');
			if (!loaded) return;
			NotificationsPanelComp = loaded.comp;
			notifCtx = loaded.ctx;
		}
		notifOpen = true;
	}
</script>

<!-- Bottom-left: + Launcher button -->
{#if showLauncher}
	<window
		class="cdeck-window"
		layer="top"
		anchor={['bottom', 'left']}
		exclusivity="ignore"
		keymode="none"
		namespace="shell-corner-deck-launcher"
		layer-margin-bottom={marginBottom}
		layer-margin-left={marginSide}
		visible={!launcherSurfaceVisible}
		title="Launcher Button"
	>
		<box
			class="cdeck-glass-surface"
			width-request={pillHeight}
			height-request={pillHeight}
			valign="center"
			halign="center"
			{@attach blurTarget('bar')}
		>
			<button
				class="cdeck-pill-btn cdeck-launcher-hit"
				hexpand={true}
				vexpand={true}
				aria-label="Open launcher"
				tooltip="Search & Launcher (Right-click for quick wheel)"
				onclick={openLauncher}
				oncontextmenu={openRadialMenu}
			>
				<MatIcon name="search" size={19} />
			</button>
		</box>
	</window>
{/if}

<!-- Bottom-left next to +: REAL MediaPill with native upward PillPopover -->
{#if showMedia && hasActiveMedia && MediaPillComp}
	<window
		class="cdeck-window"
		layer="top"
		anchor={['bottom', 'left']}
		exclusivity="ignore"
		keymode="on-demand"
		namespace="shell-corner-deck-media-pill"
		layer-margin-bottom={marginBottom}
		layer-margin-left={mediaLeftMargin}
		visible={!launcherSurfaceVisible}
		title="Media Pill"
	>
		<box
			class="cdeck-glass-surface cdeck-media-shell"
			orientation="horizontal"
			height-request={pillHeight}
			valign="fill"
			{@attach blurTarget('bar')}
		>
			<MediaPillComp
				ctx={mediaCtx}
				popoverPosition="top"
				artSize={Math.max(26, pillHeight - 10)}
				artRadius={8}
				fillHeight={true}
				onPopoverOpenChange={(o: boolean) => (mediaPopOpen = o)}
			/>
		</box>
	</window>
{/if}

<!-- Bottom-right: [^ Tray (when active)] | System/CC | Clock/Dash | Bell/Notifications -->
{#if showStatus}
	<window
		class="cdeck-window"
		layer="top"
		anchor={['bottom', 'right']}
		exclusivity="ignore"
		keymode="on-demand"
		namespace="shell-corner-deck-right"
		layer-margin-bottom={marginBottom}
		layer-margin-right={marginSide}
		visible={true}
		title="Corner Deck Status"
	>
		<box
			class="cdeck-glass-surface"
			orientation="horizontal"
			spacing={0}
			height-request={pillHeight}
			valign="center"
			{@attach blurTarget('bar')}
		>
			{#if trayCount > 0}
				<box class="cdeck-inner-transparent" valign="fill">
					<PillPopover
						bind:open={trayOpen}
						position="top"
						class="tray-popover"
						ariaLabel="System Tray"
						onbind={(w) => (trayPopoverWidget = w)}
					>
						{#if TrayPanelComp}
							<TrayPanelComp
								ctx={trayCtx}
								presentation="popover"
								active={trayOpen}
								onClose={closeTray}
							/>
						{/if}
					</PillPopover>

					<button
						class="cdeck-pill-btn cdeck-compact-btn"
						vexpand={true}
						aria-label="System tray"
						tooltip={`System Tray (${trayCount})`}
						onclick={() => void toggleTray()}
					>
						<MatIcon name="expand_less" size={16} />
					</button>
				</box>

				<box class="cdeck-divider" width-request={1} vexpand={true} />
			{/if}

			<!-- System cluster → Control Center -->
			<box class="cdeck-inner-transparent" valign="fill">
				<PillPopover
					bind:open={ccOpen}
					position="top"
					class="control-center-popover"
					ariaLabel="Control Center"
					onbind={(w) => (ccPopoverWidget = w)}
				>
					{#if ControlCenterPanelComp}
						<ControlCenterPanelComp
							ctx={ccCtx}
							presentation="popover"
							active={ccOpen}
							onClose={closeControlCenter}
						/>
					{/if}
				</PillPopover>

				<button
					class="cdeck-pill-btn"
					vexpand={true}
					aria-label="Open Control Center"
					tooltip="Control Center"
					onclick={() => void toggleControlCenter()}
				>
					<box class="cdeck-inner-transparent" orientation="horizontal" spacing={8} valign="center">
						<MatIcon name={wifiIcon} size={15} />
						<MatIcon name={volumeIcon} size={15} />
						{#if battery?.present && batteryIcon}
							<box class="cdeck-inner-transparent" orientation="horizontal" spacing={3} valign="center">
								<MatIcon name={batteryIcon} size={15} />
								<label class="cdeck-status-bat" label={`${batteryPct}%`} />
							</box>
						{/if}
					</box>
				</button>
			</box>

			<box class="cdeck-divider" width-request={1} vexpand={true} />

			<!-- Clock + Bell → Notifications -->
			<box class="cdeck-inner-transparent" valign="fill">
				<PillPopover
					bind:open={notifOpen}
					position="top"
					class="notifications-popover"
					ariaLabel="Notifications"
					onbind={(w) => (notifPopoverWidget = w)}
				>
					{#if NotificationsPanelComp}
						<NotificationsPanelComp
							ctx={notifCtx}
							presentation="popover"
							active={notifOpen}
							onClose={closeNotifs}
						/>
					{/if}
				</PillPopover>

				<button
					class="cdeck-pill-btn"
					vexpand={true}
					aria-label="Notifications and clock"
					tooltip={isDnd ? 'Do Not Disturb' : unreadCount > 0 ? `${unreadCount} unread notifications` : 'Notifications'}
					onclick={() => void toggleNotifs()}
				>
					<box class="cdeck-inner-transparent" orientation="horizontal" spacing={8} valign="center">
						<box class="cdeck-inner-transparent" orientation="vertical" spacing={1} valign="center">
							<label class="cdeck-status-time" label={timeLabel} xalign={1} />
							<label class="cdeck-status-date" label={dateLabel} xalign={1} />
						</box>
						<box class="cdeck-inner-transparent" orientation="horizontal" spacing={4} valign="center">
							<MatIcon
								name={isDnd ? 'notifications_off' : unreadCount > 0 ? 'notifications_active' : 'notifications'}
								size={15}
							/>
							{#if !isDnd && unreadCount > 0}
								<label
									class="cdeck-notif-badge"
									label={unreadCount > 9 ? '9+' : String(unreadCount)}
									valign="center"
								/>
							{/if}
						</box>
					</box>
				</button>
			</box>
		</box>
	</window>
{/if}
