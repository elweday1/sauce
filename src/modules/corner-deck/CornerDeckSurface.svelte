<script lang="ts">
	import { onMount } from 'svelte';
	import { MatIcon } from '#ui';
	import { existsSync } from '#sys/fs';
	import type { MediaContract } from '../media/types.ts';
	import { getCornerDeckContext, type CornerDeckConfig } from './index.ts';

	interface AudioLike {
		readonly volume?: number;
		readonly muted?: boolean;
	}
	interface NetworkLike {
		readonly connected?: boolean;
		readonly ssid?: string;
		readonly signal?: number;
		readonly type?: string;
	}
	interface BatteryLike {
		readonly present?: boolean;
		readonly percentage?: number;
		readonly charging?: boolean;
	}
	interface NotificationsLike {
		readonly unreadCount?: number;
		readonly dnd?: boolean;
	}

	const ctx = getCornerDeckContext();
	const cfg = $derived<CornerDeckConfig>(ctx?.config ?? {});
	const pillHeight = $derived(Number(cfg.height ?? 50));
	const marginBottom = $derived(Number(cfg.marginBottom ?? 12));
	const marginSide = $derived(Number(cfg.marginSide ?? 16));
	const reserveSpace = $derived(cfg.reserveSpace !== false);
	const showLauncher = $derived(cfg.showLauncherButton !== false);
	const showMedia = $derived(cfg.showMediaPill !== false);
	const showStatus = $derived(cfg.showStatusPill !== false);

	const media = $derived(ctx?.useOptional<MediaContract>('media') ?? null);
	const audio = $derived(ctx?.useOptional<AudioLike>('audio') ?? null);
	const network = $derived(ctx?.useOptional<NetworkLike>('network') ?? null);
	const battery = $derived(ctx?.useOptional<BatteryLike>('battery') ?? null);
	const notifications = $derived(ctx?.useOptional<NotificationsLike>('notifications') ?? null);

	const hasActiveMedia = $derived(Boolean(media?.activePlayer && (media.title || media.artist)));
	const artPath = $derived(
		media?.artLocalPath && existsSync(media.artLocalPath) ? media.artLocalPath : ''
	);

	let now = $state(new Date());
	onMount(() => {
		const timer = setInterval(() => {
			now = new Date();
		}, 15_000);
		return () => clearInterval(timer);
	});

	const timeLabel = $derived(
		now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
	);
	const dateLabel = $derived(
		now.toLocaleDateString([], { weekday: 'short', month: '2-digit', day: '2-digit' })
	);

	const wifiIcon = $derived.by(() => {
		if (!network?.connected) return 'wifi_off';
		if (network.type === 'ethernet') return 'lan';
		const sig = Number(network.signal ?? 100);
		if (sig >= 66) return 'wifi';
		if (sig >= 33) return 'wifi_2_bar';
		return 'wifi_1_bar';
	});

	const volumeIcon = $derived.by(() => {
		if (audio?.muted) return 'volume_off';
		const vol = Number(audio?.volume ?? 0.5);
		if (vol <= 0.01) return 'volume_mute';
		if (vol < 0.5) return 'volume_down';
		return 'volume_up';
	});

	const batteryPct = $derived(Math.round(Number(battery?.percentage ?? 0)));
	const batteryIcon = $derived.by(() => {
		if (!battery?.present) return '';
		if (battery.charging) return 'battery_charging_full';
		if (batteryPct >= 90) return 'battery_full';
		if (batteryPct >= 65) return 'battery_5_bar';
		if (batteryPct >= 40) return 'battery_3_bar';
		if (batteryPct >= 15) return 'battery_1_bar';
		return 'battery_alert';
	});

	const hasUnread = $derived(Number(notifications?.unreadCount ?? 0) > 0);

	function openLauncher() {
		ctx?.emit('launcher:toggle');
	}

	function openRadialMenu() {
		ctx?.emit('radial:toggle', { mode: 'half' });
	}

	function toggleControlCenter() {
		ctx?.emit('panel:toggle', { id: 'control-center', anchor: 'bottom-right' });
	}
</script>

{#if showLauncher || (showMedia && hasActiveMedia)}
	<window
		class="cdeck-window"
		layer="top"
		anchor={['bottom', 'left']}
		exclusive-edge="bottom"
		exclusivity={reserveSpace ? 'exclusive' : 'normal'}
		keymode="none"
		namespace="shell-corner-deck-left"
		layer-margin-bottom={marginBottom}
		layer-margin-left={marginSide}
		visible={true}
		title="Corner Deck Left"
	>
		<box class="cdeck-row" orientation="horizontal" spacing={8} valign="center">
			{#if showLauncher}
				<button
					class="cdeck-launcher-btn"
					width-request={pillHeight}
					height-request={pillHeight}
					aria-label="Open launcher"
					tooltip="Launcher (Right-click for quick wheel)"
					onclick={openLauncher}
					oncontextmenu={openRadialMenu}
				>
					<MatIcon name="add" size={22} />
				</button>
			{/if}

			{#if showMedia && hasActiveMedia && media}
				<box
					class="cdeck-pill cdeck-media-pill"
					orientation="horizontal"
					spacing={8}
					height-request={pillHeight}
					valign="center"
				>
					{#if artPath}
						<image
							class="cdeck-media-art"
							file={artPath}
							pixel-size={Math.max(28, pillHeight - 12)}
						/>
					{:else}
						<MatIcon name="music_note" size={18} />
					{/if}

					<box orientation="vertical" spacing={0} valign="center">
						<label
							class="cdeck-media-title"
							label={media.title || 'Playing'}
							ellipsize="end"
							max-width-chars={18}
							xalign={0}
						/>
						{#if media.artist}
							<label
								class="cdeck-media-artist"
								label={media.artist}
								ellipsize="end"
								max-width-chars={18}
								xalign={0}
							/>
						{/if}
					</box>

					<box orientation="horizontal" spacing={2} valign="center">
						<button
							class="cdeck-icon-btn"
							aria-label="Previous track"
							onclick={() => void media.prev()}
						>
							<MatIcon name="skip_previous" size={16} />
						</button>
						<button
							class="cdeck-icon-btn"
							aria-label={media.playing ? 'Pause' : 'Play'}
							onclick={() => void media.playPause()}
						>
							<MatIcon name={media.playing ? 'pause' : 'play_arrow'} size={18} />
						</button>
						<button
							class="cdeck-icon-btn"
							aria-label="Next track"
							onclick={() => void media.next()}
						>
							<MatIcon name="skip_next" size={16} />
						</button>
					</box>
				</box>
			{/if}
		</box>
	</window>
{/if}

{#if showStatus}
	<window
		class="cdeck-window"
		layer="top"
		anchor={['bottom', 'right']}
		exclusivity="normal"
		keymode="none"
		namespace="shell-corner-deck-right"
		layer-margin-bottom={marginBottom}
		layer-margin-right={marginSide}
		visible={true}
		title="Corner Deck Status"
	>
		<button
			class="cdeck-status-btn"
			height-request={pillHeight}
			aria-label="Open Control Center"
			tooltip="Control Center"
			onclick={toggleControlCenter}
		>
			<box orientation="horizontal" spacing={10} valign="center">
				<MatIcon name={wifiIcon} size={16} />
				<MatIcon name={volumeIcon} size={16} />
				{#if battery?.present && batteryIcon}
					<box orientation="horizontal" spacing={3} valign="center">
						<MatIcon name={batteryIcon} size={16} />
						<label class="cdeck-status-bat" label={`${batteryPct}%`} />
					</box>
				{/if}
				{#if hasUnread}
					<box class="cdeck-notif-dot" width-request={6} height-request={6} valign="center" />
				{/if}
				<box orientation="vertical" spacing={0} valign="center">
					<label class="cdeck-status-time" label={timeLabel} xalign={1} />
					<label class="cdeck-status-date" label={dateLabel} xalign={1} />
				</box>
			</box>
		</button>
	</window>
{/if}
