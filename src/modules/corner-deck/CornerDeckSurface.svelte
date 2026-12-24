<script lang="ts">
	import { onMount, type Component, type Snippet } from 'svelte';
	import {
		batteryLevelIcon,
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PillPopover,
		useCapability,
		useConfigRev,
		type ContextMenuApi,
		dismissPopover,
		type ContextMenuItem,
		resolveSurfaceLoader
	} from '#ui';
	import { blurTarget } from '#ui/theme';
	import { getCornerDeckContext, type CornerDeckConfig } from './index.ts';

	interface MediaLike { readonly activePlayer?: unknown; readonly playing?: boolean; readonly title?: string; readonly artist?: string }
	interface AudioLike { readonly volume?: number; readonly muted?: boolean }
	interface NetworkLike {
		readonly primaryKind?: 'ethernet' | 'wifi' | 'wwan' | 'disconnected';
		readonly online?: boolean;
		readonly airplaneMode?: boolean;
		readonly wifi?: { readonly enabled?: boolean; readonly connected?: boolean; readonly signal?: number };
		readonly ethernet?: { readonly connected?: boolean };
	}
	interface BatteryLike { readonly present?: boolean; readonly percent?: number; readonly charging?: boolean; readonly pluggedIn?: boolean }
	interface NotificationsLike {
		readonly unreadCount?: number;
		readonly dnd?: boolean;
		readonly dndUntilMs?: number | null;
		readonly items?: readonly unknown[];
		setDnd?(on: boolean, durationMs?: number): Promise<void>;
		clearAll?(): Promise<void>;
		markRead?(): void;
	}
	interface TrayLike { readonly items?: ReadonlyArray<{ readonly visibility?: string }> }
	type PanelKey = 'tray' | 'cc' | 'notif';
	type LoadedSurface = { comp: Component<any>; ctx: any };

	const PANEL_MODULE_IDS: Record<PanelKey, string> = {
		tray: 'tray',
		cc: 'control-center',
		notif: 'notifications'
	};
	const PANEL_KEYS: readonly PanelKey[] = ['tray', 'cc', 'notif'];

	const ctx = getCornerDeckContext();
	const configRev = useConfigRev(() => ctx);
	const cfg = $derived<CornerDeckConfig>((void configRev.value, ctx?.config ?? {}));
	const pillHeight = $derived(Number(cfg.height ?? 46));
	const marginBottom = $derived(Number(cfg.marginBottom ?? 0));
	const marginSide = $derived(Number(cfg.marginSide ?? 16));
	const showLauncher = $derived(cfg.showLauncherButton !== false);
	const showMedia = $derived(cfg.showMediaPill !== false);
	const showStatus = $derived(cfg.showStatusPill !== false);

	const mediaCap = useCapability<MediaLike>(() => ctx, null, 'media');
	const audioCap = useCapability<AudioLike>(() => ctx, null, 'audio');
	const networkCap = useCapability<NetworkLike>(() => ctx, null, 'network');
	const batteryCap = useCapability<BatteryLike>(() => ctx, null, 'battery');
	const notificationsCap = useCapability<NotificationsLike>(() => ctx, null, 'notifications');
	const trayCap = useCapability<TrayLike>(() => ctx, null, 'tray');

	const media = $derived(mediaCap.value ?? null);
	const audio = $derived(audioCap.value ?? null);
	const network = $derived(networkCap.value ?? null);
	const battery = $derived(batteryCap.value ?? null);
	const notifications = $derived(notificationsCap.value ?? null);
	const tray = $derived(trayCap.value ?? null);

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
		if (!active) {
			clearMediaPauseTimer();
			wasMediaPlaying = false;
			mediaPauseGrace = false;
			return;
		}
		if (playing || mediaPopOpen) {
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
		Array.isArray(tray?.items) ? tray.items.filter((i) => i.visibility !== 'disabled').length : 0
	);
	const mediaLeftMargin = $derived(showLauncher ? marginSide + pillHeight + 8 : marginSide);

	let openState = $state<Record<PanelKey, boolean>>({ tray: false, cc: false, notif: false });
	let panels = $state.raw<Record<PanelKey, LoadedSurface | null>>({ tray: null, cc: null, notif: null });
	const popoverWidgets: Record<PanelKey, any> = { tray: null, cc: null, notif: null };
	const gestureActive: Record<PanelKey, boolean> = { tray: false, cc: false, notif: false };
	let notifPendingOpen = false;
	let launcherOpen = $state(false);
	let launcherSurfaceVisible = $state(false);
	let hasSeenLauncherSurfaceEvent = false;
	let mediaSurface = $state.raw<LoadedSurface | null>(null);
	let notifCtxMenu: ContextMenuApi | null = null;

	const unreadCount = $derived(Math.max(0, Number(notifications?.unreadCount ?? 0)));
	const isDnd = $derived(Boolean(notifications?.dnd));

	function msUntilTomorrow(hour = 8): number {
		const cur = new Date();
		const target = new Date(cur);
		target.setDate(cur.getDate() + 1);
		target.setHours(hour, 0, 0, 0);
		return Math.max(60_000, target.getTime() - cur.getTime());
	}

	const notifMenuItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Do Not Disturb', section: true },
		{ id: 'dnd-off', label: 'Off', icon: 'notifications_active', checked: !isDnd, action: () => void notifications?.setDnd?.(false) },
		{ id: 'dnd-15m', label: 'For 15 minutes', icon: 'timer', action: () => void notifications?.setDnd?.(true, 15 * 60_000) },
		{ id: 'dnd-1h', label: 'For 1 hour', icon: 'schedule', action: () => void notifications?.setDnd?.(true, 60 * 60_000) },
		{ id: 'dnd-tomorrow', label: 'Until tomorrow, 8:00 AM', icon: 'bedtime', action: () => void notifications?.setDnd?.(true, msUntilTomorrow(8)) },
		{ id: 'dnd-indef', label: 'Until turned off', icon: 'do_not_disturb_on', action: () => void notifications?.setDnd?.(true) },
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'clear',
			label: 'Clear All Notifications',
			icon: 'delete_sweep',
			danger: true,
			disabled: (notifications?.items?.length ?? 0) === 0,
			action: () => void notifications?.clearAll?.()
		}
	]);

	async function loadModuleSurface(moduleId: string, kind: 'pill' | 'panel'): Promise<LoadedSurface | null> {
		if (!ctx) return null;
		const handle =
			ctx.getChildModule?.(moduleId) ?? ctx.getActiveModules?.().find((m) => m.id === moduleId);
		const loader =
			kind === 'pill' ? resolveSurfaceLoader(handle, 'strip') : resolveSurfaceLoader(handle, 'detail');
		if (typeof loader !== 'function') return null;
		const loaded = await loader();
		const comp = (loaded as any)?.default ?? loaded;
		return comp ? { comp, ctx: (handle as any)?.ctx ?? null } : null;
	}

	async function ensurePanelLoaded(key: PanelKey): Promise<boolean> {
		if (panels[key]) return true;
		const loaded = await loadModuleSurface(PANEL_MODULE_IDS[key], 'panel');
		if (!loaded) return false;
		panels = { ...panels, [key]: loaded };
		return true;
	}

	function closePanel(key: PanelKey): void {
		if (openState[key]) dismissPopover(popoverWidgets[key], () => (openState[key] = false));
		else openState[key] = false;
	}

	function closeAllPopovers(except?: PanelKey): void {
		for (const k of PANEL_KEYS) {
			if (k !== except) closePanel(k);
		}
	}

	async function togglePanel(key: PanelKey): Promise<void> {
		closeAllPopovers(key);
		if (openState[key]) {
			if (key === 'notif') notifPendingOpen = false;
			closePanel(key);
			return;
		}
		if (key === 'notif') {
			if (notifPendingOpen) return;
			notifPendingOpen = true;
			try {
				if (!(await ensurePanelLoaded('notif')) || !notifPendingOpen) return;
				notifications?.markRead?.();
				openState.notif = true;
			} finally {
				notifPendingOpen = false;
			}
			return;
		}
		if (await ensurePanelLoaded(key)) openState[key] = true;
	}

	function setPopoverDrag(widget: any, progress: number | null): void {
		if (!widget) return;
		try {
			if (progress === null) {
				widget.set_opacity?.(1);
				widget.set_offset?.(0, 0);
				return;
			}
			const p = Math.max(0, Math.min(1, Number(progress) || 0));
			widget.set_opacity?.(0.25 + 0.75 * p);
			widget.set_offset?.(0, Math.round((1 - p) * 28));
		} catch {
			// ignore unsupported popover methods
		}
	}

	function handlePanelGesture(key: 'cc' | 'notif', phase: string, progress: number, committed: boolean): void {
		if (phase === 'begin' || phase === 'update') {
			gestureActive[key] = true;
			closeAllPopovers(key);
			if (!openState[key]) {
				void ensurePanelLoaded(key).then((ok) => {
					if (ok && gestureActive[key]) {
						openState[key] = true;
						setPopoverDrag(popoverWidgets[key], progress);
					}
				});
			} else {
				setPopoverDrag(popoverWidgets[key], progress);
			}
		} else if (phase === 'end') {
			gestureActive[key] = false;
			setPopoverDrag(popoverWidgets[key], null);
			if (!committed) {
				closePanel(key);
			} else if (!openState[key]) {
				void ensurePanelLoaded(key).then((ok) => {
					if (!ok) return;
					setPopoverDrag(popoverWidgets[key], null);
					if (key === 'notif') notifications?.markRead?.();
					openState[key] = true;
				});
			} else if (key === 'notif') {
				notifications?.markRead?.();
			}
		} else if (phase === 'cancel') {
			gestureActive[key] = false;
			setPopoverDrag(popoverWidgets[key], null);
			closePanel(key);
		}
	}

	let now = $state(new Date());
	onMount(() => {
		const stopClock = ctx?.every?.(15_000, () => { now = new Date(); });
		void loadModuleSurface('media', 'pill').then((loaded) => {
			if (loaded) mediaSurface = loaded;
		});
		const offCloseAll = ctx?.on('surface:close-all', () => closeAllPopovers());
		const offLauncher = ctx?.on('launcher:state', (payload: any) => {
			launcherOpen = Boolean(payload?.open);
			if (!launcherOpen && !hasSeenLauncherSurfaceEvent) launcherSurfaceVisible = false;
		});
		const offLauncherSurface = ctx?.on('launcher:surface', (payload: any) => {
			hasSeenLauncherSurfaceEvent = true;
			launcherSurfaceVisible = Boolean(payload?.visible);
		});
		const offGesture = ctx?.on('compositor:gesture', (ev: any) => {
			if (!ev || typeof ev !== 'object') return;
			const key =
				ev.id === 'shell:control-center' ? 'cc' : ev.id === 'shell:notifications' ? 'notif' : null;
			if (key) {
				handlePanelGesture(key, String(ev.phase ?? ''), Number(ev.progress ?? 0), Boolean(ev.committed));
			}
		});
		ctx?.emit('notifications:register-controller', {
			id: 'corner-deck',
			controller: {
				open: () => { if (!openState.notif && !notifPendingOpen) void togglePanel('notif'); },
				close: () => { notifPendingOpen = false; closePanel('notif'); },
				toggle: () => void togglePanel('notif'),
				isOpen: () => Boolean(openState.notif || notifPendingOpen)
			}
		});
		return () => {
			stopClock?.();
			clearMediaPauseTimer();
			ctx?.emit('notifications:register-controller', { id: 'corner-deck', unregister: true });
			offCloseAll?.();
			offLauncher?.();
			offLauncherSurface?.();
			offGesture?.();
		};
	});

	const timeLabel = $derived(now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }));
	const dateLabel = $derived(now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }));

	const wifiIcon = $derived.by(() => {
		if (network?.airplaneMode) return 'airplanemode_active';
		if (network?.primaryKind === 'ethernet' || network?.ethernet?.connected) return 'lan';
		if (network?.primaryKind === 'wifi' || network?.wifi?.connected) {
			const sig = Number(network.wifi?.signal ?? 100);
			return sig >= 66 ? 'wifi' : sig >= 33 ? 'wifi_2_bar' : 'wifi_1_bar';
		}
		return network?.online ? 'language' : 'wifi_off';
	});

	const volumeIcon = $derived.by(() => {
		if (audio?.muted) return 'volume_off';
		const raw = Number(audio?.volume ?? 0.5);
		const vol = raw > 1 ? raw / 100 : raw;
		return vol <= 0.01 ? 'volume_mute' : vol < 0.5 ? 'volume_down' : 'volume_up';
	});

	const batteryPct = $derived(Math.round(Number(battery?.percent ?? 0)));
	const batteryIcon = $derived(battery?.present ? batteryLevelIcon(batteryPct, Boolean(battery.charging)) : '');
	const notifTooltip = $derived(
		isDnd
			? 'Do Not Disturb · Middle-click: Toggle DND · Right-click: Presets'
			: unreadCount > 0
				? `${unreadCount} unread notifications · Middle-click: DND · Right-click: Presets`
				: 'Notifications · Middle-click: DND · Right-click: Presets'
	);

	function openLauncher() {
		closeAllPopovers();
		ctx?.emit('launcher:toggle', { position: 'bottom-left' });
	}
	function openRadialMenu() {
		closeAllPopovers();
		ctx?.emit('radial:toggle', { mode: 'half' });
	}
</script>

{#snippet panelSlot(key: PanelKey, popClass: string, popAria: string, trigger: Snippet)}
	{@const loaded = panels[key]}
	<box class="cdeck-inner-transparent" valign="fill">
		<PillPopover
			bind:open={openState[key]}
			position="top"
			class={popClass}
			ariaLabel={popAria}
			onbind={(w) => (popoverWidgets[key] = w)}
		>
			{#if loaded}
				{@const PanelComp = loaded.comp}
				<PanelComp
					ctx={loaded.ctx}
					presentation="popover"
					active={openState[key]}
					onClose={() => closePanel(key)}
				/>
			{/if}
		</PillPopover>
		{@render trigger()}
	</box>
{/snippet}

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
{#if showMedia && hasActiveMedia && mediaSurface}
	{@const MediaPillComp = mediaSurface.comp}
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
				ctx={mediaSurface.ctx}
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
				{#snippet trayTrigger()}
					<button
						class="cdeck-pill-btn cdeck-compact-btn"
						vexpand={true}
						aria-label="System tray"
						tooltip={`System Tray (${trayCount})`}
						onclick={() => void togglePanel('tray')}
					>
						<MatIcon name="expand_less" size={16} />
					</button>
				{/snippet}
				{@render panelSlot('tray', 'tray-popover', 'System Tray', trayTrigger)}
				<box class="cdeck-divider" width-request={1} vexpand={true} />
			{/if}

			{#snippet ccTrigger()}
				<button
					class="cdeck-pill-btn"
					vexpand={true}
					aria-label="Open Control Center"
					tooltip="Control Center"
					onclick={() => void togglePanel('cc')}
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
			{/snippet}
			{@render panelSlot('cc', 'control-center-popover', 'Control Center', ccTrigger)}

			<box class="cdeck-divider" width-request={1} vexpand={true} />

			{#snippet notifTrigger()}
				<button
					class="cdeck-pill-btn"
					vexpand={true}
					aria-label="Notifications and clock"
					tooltip={notifTooltip}
					{@attach contextMenuTrigger(() => notifCtxMenu)}
					onpointerdowncapture={(e: { button?: number; preventDefault?(): void; stopPropagation?(): void }) => {
						if (e.button === 1) {
							e.preventDefault?.();
							e.stopPropagation?.();
							void notifications?.setDnd?.(!isDnd);
						}
					}}
					onclick={() => void togglePanel('notif')}
				>
					<ContextMenu
						items={notifMenuItems}
						minWidth={228}
						label="Notification options"
						onbind={(api) => (notifCtxMenu = api)}
					/>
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
			{/snippet}
			{@render panelSlot('notif', 'notifications-popover', 'Notifications', notifTrigger)}
		</box>
	</window>
{/if}
