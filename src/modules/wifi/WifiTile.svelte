<script lang="ts">
	/**
	 * Uniform Wi-Fi Split ControlTile (`src/modules/wifi/WifiTile.svelte`).
	 */
	import type { NetworkContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, truncate, useCapability, type CapabilityHostLike } from '#ui';
	import { getWifiContext, wifiSignalIcon, type WifiConfig } from './index.ts';
	import WifiPanel from './WifiPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<WifiConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<WifiConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWifiContext());
	const networkCap = useCapability<NetworkContract>(() => resolvedCtx, () => host, 'network');
	const network = $derived(networkCap.value);
	const wifi = $derived(network?.wifi);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	const isEthernet = $derived(network?.primaryKind === 'ethernet' && Boolean(network?.ethernet.connected));
	const active = $derived(Boolean(wifi?.enabled && (wifi.connected || wifi.hotspot.active || !network?.airplaneMode)));

	const icon = $derived.by(() => {
		if (!network || !wifi) return 'wifi_off';
		if (network.airplaneMode) return 'airplanemode_active';
		if (wifi.hotspot.active) return 'wifi_tethering';
		if (isEthernet && !wifi.connected) return 'lan';
		return wifiSignalIcon(wifi.signal, wifi.enabled, wifi.connected);
	});

	const shortTitle = $derived.by(() => {
		if (!network || !wifi) return 'Off';
		if (network.airplaneMode) return 'Plane';
		if (wifi.hotspot.active) return 'AP';
		if (wifi.connected) return `${wifi.signal}%`;
		if (isEthernet) return 'LAN';
		if (!wifi.enabled) return 'Off';
		return wifi.scanning ? 'Scan' : 'On';
	});

	const subtitle = $derived.by(() => {
		if (!network || !wifi) return 'Unavailable';
		if (network.airplaneMode) return 'Airplane Mode';
		if (wifi.hotspot.active) return `Hotspot · ${wifi.hotspot.ssid || 'Active'}`;
		if (!wifi.enabled) return 'Off';
		if (wifi.captivePortal) return `${truncate(wifi.ssid || 'Wi-Fi', 12)} · Sign in`;
		if (wifi.connected) {
			return `${truncate(wifi.ssid, 14)} · ${wifi.signal}%${wifi.metered ? ' · Metered' : ''}`;
		}
		if (isEthernet) return 'Ethernet Connected';
		return wifi.scanning ? 'Scanning…' : 'Not connected';
	});
</script>

{#if network && wifi}
	<ControlTile
		{span}
		{icon}
		iconFilled={active}
		tone="info"
		title="Wi-Fi"
		{shortTitle}
		{subtitle}
		{active}
		{expanded}
		actionTooltip={wifi.enabled ? 'Turn Off Wi-Fi' : 'Turn On Wi-Fi'}
		tooltip={`Wi-Fi: ${subtitle}`}
		onAction={() => void wifi.setEnabled(!wifi.enabled).catch(() => {})}
		onExpand={externalExpand}
	>
		{#snippet panel(close)}
			<WifiPanel ctx={resolvedCtx} {host} {config} presentation="popover" active onClose={close} />
		{/snippet}
	</ControlTile>
{/if}
