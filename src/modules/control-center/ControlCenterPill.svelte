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
	import { getGI, setup, SignalScope } from '#gtk';
	import type { ModuleContext } from '#host';
	import type { AudioContract } from '#modules/pipewire/types';
	import type { BluetoothContract } from '#modules/bluez/types';
	import type { NetworkContract } from '#modules/nm/types';
	import type { NightLightContract } from '#modules/gamma/types';
	import type { NotificationsContract } from '#modules/notifications-daemon/types';
	import type { SessionContract } from '#modules/logind-idle/types';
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

	const activeStyle = $derived(themeSnap?.style ?? themeSnap?.activeStyle ?? 'glass');
	const availableStyles = $derived.by<readonly ThemeStyleOption[]>(() => {
		const list = themeSnap?.available ?? themeSnap?.availableStyles ?? themeSnap?.styles;
		if (Array.isArray(list) && list.length > 0) return list;
		return FALLBACK_THEME_STYLES;
	});

	let ctxMenu: ContextMenuApi | null = null;

	const netIcon = $derived.by(() => {
		if (!network) return 'tune';
		if (network.airplaneMode) return 'airplanemode_active';
		if (network.primaryKind === 'ethernet') return 'lan';
		if (network.primaryKind === 'wwan') return 'signal_cellular_alt';
		if (network.primaryKind === 'wifi') {
			const sig = network.wifi.signal;
			return sig >= 70 ? 'wifi' : sig >= 35 ? 'wifi_2_bar' : 'wifi_1_bar';
		}
		return 'wifi_off';
	});

	const netActive = $derived(Boolean(network && network.primaryKind !== 'disconnected'));

	const volIcon = $derived.by(() => {
		if (!audio) return '';
		if (audio.muted || audio.volume === 0) return 'volume_off';
		if (audio.volume < 35) return 'volume_mute';
		if (audio.volume < 70) return 'volume_down';
		return 'volume_up';
	});

	const btConnectedCount = $derived(
		bluetooth ? bluetooth.devices.filter((d) => d.connected).length : 0
	);

	const btIcon = $derived.by(() => {
		if (!bluetooth || !bluetooth.available) return '';
		if (!bluetooth.powered) return 'bluetooth_disabled';
		return btConnectedCount > 0 ? 'bluetooth_connected' : 'bluetooth';
	});

	const dndActive = $derived(Boolean(notifications?.dnd));

	const ariaSummary = $derived.by(() => {
		const parts = ['Control Center'];
		if (network) parts.push(network.online ? 'Network connected' : 'Network offline');
		if (audio) parts.push(audio.muted ? 'Audio muted' : `Volume ${audio.volume}%`);
		if (bluetooth?.available) parts.push(bluetooth.powered ? 'Bluetooth on' : 'Bluetooth off');
		if (dndActive) parts.push('Do Not Disturb active');
		return parts.join(', ');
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
					if (onOpenPanel) onOpenPanel();
					else activeCtx?.emit('bar:open-panel', { id: 'control-center' });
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

	const attachMiddleClick = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureClick || !widget?.add_controller) return;
		const scope = new SignalScope();
		const gesture = new Gtk.GestureClick({ button: 2 });
		gesture.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
		scope.connect(gesture, 'pressed', (g: any) => {
			if (!audio) return;
			g.set_state?.(Gtk.EventSequenceState?.CLAIMED ?? 1);
			void audio.toggleMute();
		});
		widget.add_controller(gesture);
		scope.add(() => widget.remove_controller?.(gesture));
		return () => scope.dispose();
	});

	function handleToggle(): void {
		if (onTogglePanel) onTogglePanel();
		else activeCtx?.emit('bar:toggle-panel', { id: 'control-center' });
	}
</script>

<button
	{@attach attachMiddleClick}
	{@attach contextMenuTrigger(() => ctxMenu)}
	class="shell-pill cc-pill"
	class:active
	focusable
	aria-label={ariaSummary}
	aria-expanded={active}
	aria-haspopup="dialog"
	tooltip={active ? undefined : 'Control Center · Scroll: Volume · Middle-click: Mute · Right-click: Quick Menu'}
	onclick={handleToggle}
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
		spacing={6}
		valign="center"
		halign="center"
	>
		<MatIcon name={netIcon} size={16} class={netActive ? 'shell-primary-icon' : 'shell-muted'} />
		{#if volIcon}
			<MatIcon name={volIcon} size={16} class={!audio?.muted ? 'shell-primary-icon' : 'shell-muted'} />
		{/if}
		{#if btIcon}
			<MatIcon
				name={btIcon}
				size={16}
				class={bluetooth?.powered ? 'shell-primary-icon' : 'shell-muted'}
			/>
		{/if}
		{#if dndActive}
			<MatIcon name="do_not_disturb_on" size={14} filled class="shell-warn-icon" />
		{/if}
	</box>
</button>
