<script lang="ts">
	/**
	 * Control Center Bar Pill (`src/modules/control-center/ControlCenterPill.svelte`).
	 *
	 * Renders a compact accessible `<button>` showing live Network, Volume, Bluetooth,
	 * and DND/Focus indicators from optional capability contracts.
	 * - Left-click toggles the Control Center panel via the bar's `SharedPopoverHost`.
	 * - Scroll adjusts volume (`±5%`); middle-click mutes.
	 * - Right-click & touch `longPress` open a lazy `ContextMenu`.
	 */
	import type { ModuleContext } from '#host';
	import type { AudioContract } from './deps.types.ts';
	import type { BluetoothContract } from './deps.types.ts';
	import type { NetworkContract } from './deps.types.ts';
	import type { NightLightContract } from './deps.types.ts';
	import type { NotificationsContract } from './deps.types.ts';
	import type { SessionContract } from './deps.types.ts';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { ccGrid } from './cc-grid.svelte.ts';

	interface ThemeStyleOption {
		readonly id: string;
		readonly label: string;
		readonly isLight?: boolean;
		readonly custom?: boolean;
	}

	interface ThemeSnapshotLike {
		readonly style?: string;
		readonly activeStyle?: string;
		readonly isLight?: boolean;
		readonly darkMode?: boolean;
		readonly snapshot?: ThemeSnapshotLike;
		readonly available?: readonly ThemeStyleOption[];
		readonly styles?: readonly ThemeStyleOption[];
		readonly availableStyles?: readonly ThemeStyleOption[];
	}

	const FALLBACK_THEME_STYLES: readonly ThemeStyleOption[] = [
		{ id: 'glass', label: 'Glass', isLight: false },
		{ id: 'glass-light', label: 'Glass Light', isLight: true },
		{ id: 'high-contrast', label: 'High Contrast', isLight: false }
	];

	function readThemeSnapshot(): ThemeSnapshotLike | null {
		const raw = (globalThis as Record<string, unknown>).__SHELL_THEME_SNAPSHOT__;
		if (raw && typeof raw === 'object') {
			return raw as ThemeSnapshotLike;
		}
		return null;
	}

	let {
		ctx = null,
		orientation = 'horizontal',
		active = false,
		onTogglePanel,
		onOpenPanel
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
		orientation?: 'horizontal' | 'vertical';
		active?: boolean;
		onTogglePanel?: (subpage?: string) => void;
		onOpenPanel?: (subpage?: string) => void;
	} = $props();

	const activeCtx = $derived(ctx ?? ccGrid.ctx);
	const network = $derived(activeCtx?.useOptional<NetworkContract>('network') ?? ccGrid.network);
	const audio = $derived(activeCtx?.useOptional<AudioContract>('audio') ?? ccGrid.audio);
	const bluetooth = $derived(
		activeCtx?.useOptional<BluetoothContract>('bluetooth') ?? ccGrid.bluetooth
	);
	const nightLight = $derived(
		activeCtx?.useOptional<NightLightContract>('night-light') ?? ccGrid.nightLight
	);
	const session = $derived(activeCtx?.useOptional<SessionContract>('session') ?? ccGrid.session);
	const notifications = $derived(
		activeCtx?.useOptional<NotificationsContract>('notifications') ?? ccGrid.notifications
	);

	let themeSnap = $state<ThemeSnapshotLike | null>(readThemeSnapshot());

	$effect(() => {
		const c = activeCtx;
		themeSnap = readThemeSnapshot();
		if (!c) return;
		return c.on('theme:changed', (payload) => {
			if (payload && typeof payload === 'object') {
				themeSnap = payload as ThemeSnapshotLike;
			} else {
				themeSnap = readThemeSnapshot();
			}
		});
	});

	const resolvedThemeSnap = $derived(
		themeSnap?.snapshot && !themeSnap.style && !themeSnap.activeStyle ? themeSnap.snapshot : themeSnap
	);
	const activeStyle = $derived(resolvedThemeSnap?.style ?? resolvedThemeSnap?.activeStyle ?? 'glass');
	const availableStyles = $derived.by<readonly ThemeStyleOption[]>(() => {
		const list =
			resolvedThemeSnap?.available ?? resolvedThemeSnap?.availableStyles ?? resolvedThemeSnap?.styles;
		if (Array.isArray(list) && list.length > 0) return list;
		return FALLBACK_THEME_STYLES;
	});
	const isLightTheme = $derived.by(() => {
		if (typeof resolvedThemeSnap?.isLight === 'boolean') return resolvedThemeSnap.isLight;
		if (typeof resolvedThemeSnap?.darkMode === 'boolean') return !resolvedThemeSnap.darkMode;
		const matched = availableStyles.find((s) => s.id === activeStyle);
		return Boolean(matched?.isLight);
	});

	let ctxMenu: ContextMenuApi | null = null;

	const netIcon = $derived.by(() => {
		if (!network) return 'tune';
		if (network.airplaneMode) return 'airplanemode_active';
		if (network.wifi.hotspot?.active) return 'wifi_tethering';
		if (network.wifi.captivePortal) return 'captive_portal';
		if (network.primaryKind === 'ethernet') return 'lan';
		if (network.primaryKind === 'wwan') return 'signal_cellular_alt';
		if (network.primaryKind === 'wifi') {
			const sig = network.wifi.signal;
			return sig >= 70 ? 'wifi' : sig >= 35 ? 'wifi_2_bar' : 'wifi_1_bar';
		}
		return 'wifi_off';
	});

	const netWarn = $derived(Boolean(network && network.wifi.captivePortal));
	const netActive = $derived(
		Boolean(network && (network.primaryKind !== 'disconnected' || network.wifi.hotspot?.active))
	);

	const volIcon = $derived.by(() => {
		if (!audio) return '';
		if (audio.muted || audio.volume === 0) return 'volume_off';
		if (audio.volume < 35) return 'volume_mute';
		if (audio.volume < 70) return 'volume_down';
		return 'volume_up';
	});
	const audioOverdrive = $derived(Boolean(audio && !audio.muted && audio.volume > 100));

	const btConnectedCount = $derived(
		bluetooth ? bluetooth.devices.filter((d) => d.connected).length : 0
	);

	const btIcon = $derived.by(() => {
		if (!bluetooth || !bluetooth.available) return '';
		if (!bluetooth.powered) return 'bluetooth_disabled';
		if (bluetooth.pendingPairing) return 'key';
		if (bluetooth.discovering) return 'bluetooth_searching';
		return btConnectedCount > 0 ? 'bluetooth_connected' : 'bluetooth';
	});

	const dndActive = $derived(Boolean(notifications?.dnd));

	const ariaSummary = $derived.by(() => {
		const parts = ['Control Center'];
		if (network) parts.push(network.online ? 'Network connected' : 'Network offline');
		if (audio) parts.push(audio.muted ? 'Audio muted' : `Volume ${audio.volume}%`);
		if (bluetooth?.available) {
			parts.push(
				bluetooth.powered
					? btConnectedCount > 0
						? `Bluetooth ${btConnectedCount} connected`
						: 'Bluetooth on'
					: 'Bluetooth off'
			);
		}
		if (dndActive) parts.push('Do Not Disturb active');
		return parts.join(', ');
	});

	const pillTooltip = $derived.by(() => {
		if (active) return undefined;
		const status: string[] = [];
		if (audio) status.push(audio.muted ? 'Muted' : `${audio.volume}%`);
		if (btConnectedCount > 0) status.push(`${btConnectedCount} BT`);
		if (dndActive) status.push('DND');
		const prefix = status.length > 0 ? `Control Center (${status.join(' · ')})` : 'Control Center';
		return `${prefix} · Scroll: Volume · Middle-click: Mute · Right-click: Menu`;
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		const items: ContextMenuItem[] = [];
		if (audio) {
			items.push(
				{
					id: 'mute',
					label: audio.muted ? 'Unmute Audio' : 'Mute Audio',
					icon: audio.muted ? 'volume_up' : 'volume_off',
					checked: audio.muted,
					action: () => void audio.toggleMute()
				},
				{
					id: 'mic',
					label: audio.micMuted ? 'Unmute Microphone' : 'Mute Microphone',
					icon: audio.micMuted ? 'mic' : 'mic_off',
					checked: audio.micMuted,
					action: () => void audio.toggleMicMute()
				}
			);
		}
		if (network || bluetooth || nightLight || session || notifications) {
			if (items.length > 0) items.push({ id: 'sep1', label: '', separator: true });
		}
		if (network) {
			items.push({
				id: 'wifi',
				label: network.wifi.enabled ? 'Disable Wi-Fi' : 'Enable Wi-Fi',
				icon: 'wifi',
				checked: network.wifi.enabled,
				action: () => void network.wifi.setEnabled(!network.wifi.enabled)
			});
		}
		if (bluetooth?.available) {
			items.push({
				id: 'bt',
				label: bluetooth.powered ? 'Disable Bluetooth' : 'Enable Bluetooth',
				icon: 'bluetooth',
				checked: bluetooth.powered,
				action: () => void bluetooth.setPowered(!bluetooth.powered)
			});
		}
		if (nightLight) {
			items.push({
				id: 'night-light',
				label: 'Night Light',
				icon: 'nightlight',
				subtitle: nightLight.enabled ? `${nightLight.kelvin}K` : undefined,
				checked: nightLight.enabled,
				action: () => void nightLight.setEnabled(!nightLight.enabled)
			});
		}
		if (session) {
			items.push({
				id: 'keep-awake',
				label: 'Keep Awake',
				icon: 'coffee',
				checked: session.idleInhibited,
				action: () =>
					void session.setIdleInhibit(
						!session.idleInhibited,
						session.idleInhibited ? undefined : 'User toggled Keep Awake'
					)
			});
		}
		if (notifications) {
			items.push({
				id: 'dnd',
				label: 'Do Not Disturb',
				icon: 'do_not_disturb_on',
				checked: notifications.dnd,
				action: () => void notifications.setDnd(!notifications.dnd)
			});
		}
		items.push(
			{ id: 'sep-style', label: '', separator: true },
			{ id: 'hdr-style', label: 'Theme Style', section: true },
			{
				id: 'theme-mode',
				label: isLightTheme ? 'Switch to Dark Mode' : 'Switch to Light Mode',
				icon: isLightTheme ? 'dark_mode' : 'light_mode',
				action: () => activeCtx?.emit('theme:toggle-dark')
			},
			...availableStyles.map((st) => ({
				id: `style-${st.id}`,
				label: st.custom ? `${st.label} (Custom)` : st.label,
				icon: st.isLight ? 'light_mode' : 'palette',
				checked: activeStyle === st.id,
				action: () => activeCtx?.emit('theme:set-style', { style: st.id, notify: true })
			})),
			{ id: 'sep2', label: '', separator: true },
			{
				id: 'customize',
				label: 'Customize Control Center',
				icon: 'dashboard_customize',
				action: () => {
					ccGrid.toggleEditMode(true);
					if (onOpenPanel) onOpenPanel('edit');
					else activeCtx?.emit('panel:open', { id: 'control-center', subpage: 'edit' });
				}
			},
			{
				id: 'power',
				label: 'Power Menu',
				icon: 'power_settings_new',
				danger: true,
				action: () => activeCtx?.emit('powermenu:open')
			}
		);
		return items;
	});

	function handleToggle(): void {
		if (onTogglePanel) onTogglePanel();
		else activeCtx?.emit('panel:toggle', { id: 'control-center' });
	}
</script>

<button
	{@attach contextMenuTrigger(() => ctxMenu)}
	class="shell-pill cc-pill"
	class:active
	valign="center"
	focusable
	aria-label={ariaSummary}
	aria-expanded={active}
	aria-haspopup="dialog"
	tooltip={pillTooltip}
	onclick={handleToggle}
	onpointerdowncapture={(e: { button: number; preventDefault(): void }) => {
		if (e.button === 1 && audio) {
			e.preventDefault();
			void audio.toggleMute();
		}
	}}
	onscroll={({ dy }: { dy: number }) => {
		if (!audio) return;
		if (dy < 0) void audio.adjustVolume(5);
		else if (dy > 0) void audio.adjustVolume(-5);
	}}
>
	<ContextMenu
		label="Control Center quick actions"
		items={ctxItems}
		onbind={(api) => (ctxMenu = api)}
	/>
	<box
		orientation={orientation === 'vertical' ? 'vertical' : 'horizontal'}
		spacing={5}
		valign="center"
		halign="center"
	>
		<MatIcon
			name={netIcon}
			size={15}
			class={netWarn ? 'cc-pill-glyph shell-warn-icon' : netActive ? 'cc-pill-glyph on' : 'cc-pill-glyph off'}
		/>
		{#if volIcon}
			<MatIcon
				name={volIcon}
				size={15}
				class={audioOverdrive
					? 'cc-pill-glyph shell-warn-icon'
					: !audio?.muted
						? 'cc-pill-glyph on'
						: 'cc-pill-glyph off'}
			/>
		{/if}
		{#if btIcon}
			<MatIcon
				name={btIcon}
				size={15}
				class={bluetooth?.powered ? 'cc-pill-glyph on' : 'cc-pill-glyph off'}
			/>
		{/if}
		{#if dndActive}
			<MatIcon name="do_not_disturb_on" size={14} filled class="cc-pill-glyph cc-pill-dnd shell-warn-icon" />
		{/if}
	</box>
</button>
