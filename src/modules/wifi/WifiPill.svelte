<script lang="ts">
	/**
	 * Uniform Wi-Fi Bar Pill (`src/modules/applets/wifi/WifiPill.svelte`).
	 *
	 * - Semantic `<button>` pill with signal icon, optional SSID, metered & captive-portal badges.
	 * - Lazy `ContextMenu` + touch `longPress` & right-click via `contextMenuTrigger`.
	 * - Works directly in Bar (opens lazy popover hosting `WifiPanel`) or delegates via `onOpenPanel`.
	 */
	import { useConfigRev } from './config-rev.svelte.ts';
	import type { NetworkContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		getWifiContext,
		launchCaptivePortal,
		wifiSignalIcon,
		type WifiConfig
	} from './index.ts';
	import WifiPanel from './WifiPanel.svelte';

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<WifiConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<WifiConfig>;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWifiContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const mergedConfig = $derived.by<WifiConfig>(() => {
		void cfgRev.value;
		return {
			showSsid: true,
			...(resolvedCtx?.config ?? {}),
			...(config ?? {})
		};
	});
	const network = $derived<NetworkContract | undefined>(
		resolvedCtx?.useOptional<NetworkContract>('network') ?? host?.registry?.useOptional<NetworkContract>('network')
	);

	let popOpen = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;

	const wifi = $derived(network?.wifi);
	const isEthernet = $derived(network?.primaryKind === 'ethernet' && Boolean(network?.ethernet.connected));
	const iconName = $derived.by(() => {
		if (!network || !wifi) return 'wifi_off';
		if (network.airplaneMode) return 'airplanemode_active';
		if (isEthernet) return 'lan';
		if (wifi.hotspot.active) return 'wifi_tethering';
		return wifiSignalIcon(wifi.signal, wifi.enabled, wifi.connected);
	});

	const pillLabel = $derived.by(() => {
		if (!network || !wifi) return '';
		if (network.airplaneMode) return 'Airplane';
		if (isEthernet) return 'Wired';
		if (wifi.hotspot.active) return wifi.hotspot.ssid || 'Hotspot';
		if (!wifi.enabled) return 'Off';
		if (wifi.connected) return truncate(wifi.ssid || 'Wi-Fi', 14);
		return 'Wi-Fi';
	});

	const isMetered = $derived(Boolean(wifi?.metered || (isEthernet && network?.ethernet.metered)));
	const hasPortal = $derived(Boolean(wifi?.captivePortal));

	const ariaSummary = $derived.by(() => {
		if (!network || !wifi) return 'Wi-Fi unavailable';
		if (network.airplaneMode) return 'Airplane mode active';
		if (isEthernet) {
			return [
				'Ethernet connected',
				network.ethernet.speedMbps > 0 ? `${network.ethernet.speedMbps} Mbps` : '',
				network.ethernet.ipAddress
			]
				.filter(Boolean)
				.join(' · ');
		}
		if (wifi.hotspot.active) {
			return `Hotspot active${wifi.hotspot.ssid ? ` · ${wifi.hotspot.ssid}` : ''}`;
		}
		if (!wifi.enabled) return 'Wi-Fi off';
		if (wifi.connected) {
			return [
				wifi.ssid || 'Wi-Fi',
				`${wifi.signal}%`,
				wifi.band,
				wifi.ipAddress,
				hasPortal ? 'Sign in required' : '',
				isMetered ? 'Metered' : ''
			]
				.filter(Boolean)
				.join(' · ');
		}
		return wifi.scanning ? 'Wi-Fi scanning…' : 'Wi-Fi disconnected';
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!network || !wifi) return [];
		return [
			{ id: 'hdr', label: wifi.connected ? wifi.ssid || 'Wi-Fi' : 'Wi-Fi', section: true },
			...(network.airplaneMode
				? [
						{
							id: 'airplane-off',
							label: 'Turn Off Airplane Mode',
							icon: 'airplanemode_inactive',
							action: () => void network.setAirplaneMode(false).catch(() => {})
						} satisfies ContextMenuItem
					]
				: []),
			{
				id: 'toggle',
				label: wifi.enabled ? 'Turn Off Wi-Fi' : 'Turn On Wi-Fi',
				icon: wifi.enabled ? 'wifi_off' : 'wifi',
				action: () => void wifi.setEnabled(!wifi.enabled).catch(() => {})
			},
			...(wifi.connected
				? [
						{
							id: 'disconnect',
							label: 'Disconnect',
							icon: 'link_off',
							action: () => void wifi.disconnect().catch(() => {})
						} satisfies ContextMenuItem
					]
				: []),
			...(wifi.enabled
				? [
						{
							id: 'scan',
							label: wifi.scanning ? 'Scanning…' : 'Scan Networks',
							icon: 'refresh',
							disabled: wifi.scanning,
							action: () => void wifi.scan()
						} satisfies ContextMenuItem
					]
				: []),
			...(wifi.hotspot.supported
				? [
						{
							id: 'hotspot',
							label: wifi.hotspot.active ? 'Stop Hotspot' : 'Start Hotspot',
							icon: 'wifi_tethering',
							checked: wifi.hotspot.active,
							disabled: Boolean(wifi.hotspot.busy),
							action: () => void wifi.hotspot.toggle().catch(() => {})
						} satisfies ContextMenuItem
					]
				: []),
			...(hasPortal
				? [
						{
							id: 'portal',
							label: 'Open Captive Portal Sign-In',
							icon: 'captive_portal',
							action: () => void launchCaptivePortal(mergedConfig.portalCheckUrl)
						} satisfies ContextMenuItem
					]
				: []),
			...(wifi.connected && wifi.ipAddress
				? [
						{ id: 'sep1', label: '', separator: true } satisfies ContextMenuItem,
						{
							id: 'copy-ip',
							label: `Copy IP (${wifi.ipAddress})`,
							icon: 'content_copy',
							action: () => clipboard.writeText(wifi.ipAddress)
						} satisfies ContextMenuItem
					]
				: [])
		];
	});

	function handleClick() {
		if (onOpenPanel) {
			onOpenPanel();
			return;
		}
		if (popOpen && popoverWidget) {
			popoverWidget.popdown?.();
		} else {
			popOpen = true;
		}
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if network && wifi}
	<button
		class="shell-pill wifi-pill"
		class:active={wifi.connected || isEthernet || wifi.hotspot.active}
		class:warn={hasPortal}
		valign="center"
		focusable
		aria-label={ariaSummary}
		aria-expanded={popOpen}
		aria-haspopup={true}
		tooltip={ariaSummary}
		{@attach contextMenuTrigger(() => ctxMenu)}
		onclick={handleClick}
	>
		<ContextMenu label="Wi-Fi quick actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

		{#if popOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<WifiPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					active={popOpen}
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<box spacing={5} valign="center">
			<MatIcon
				name={iconName}
				size={15}
				class={hasPortal
					? 'shell-warn-icon'
					: wifi.connected || isEthernet || wifi.hotspot.active
						? 'shell-primary-icon'
						: 'shell-muted'}
			/>
			{#if mergedConfig.showSsid && pillLabel}
				<label class="wifi-pill-ssid" ellipsize="end" max-width-chars={14}>{pillLabel}</label>
			{/if}
			{#if hasPortal}
				<box class="shell-badge warn wifi-pill-flag portal" spacing={2} valign="center">
					<MatIcon name="captive_portal" size={12} />
					<label>Sign in</label>
				</box>
			{:else if isMetered}
				<box class="shell-badge wifi-pill-flag metered" spacing={2} valign="center">
					<MatIcon name="data_saver_on" size={12} />
					<label>Metered</label>
				</box>
			{/if}
		</box>
	</button>
{/if}
