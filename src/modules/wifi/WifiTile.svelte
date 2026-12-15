<script lang="ts">
	/**
	 * Uniform Wi-Fi Split ControlTile (`src/modules/applets/wifi/WifiTile.svelte`).
	 *
	 * - Split `ControlTile`: primary button toggles Wi-Fi radio; chevron expands `WifiPanel`.
	 * - Works in Control Center, Dash, or standalone (mounts lazy popover if no `onExpand` provided).
	 */
	import type { NetworkContract } from './deps.types.ts';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, truncate } from '#ui';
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
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<WifiConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWifiContext());
	const network = $derived<NetworkContract | undefined>(
		resolvedCtx?.useOptional<NetworkContract>('network') ?? host?.registry?.useOptional<NetworkContract>('network')
	);
	const wifi = $derived(network?.wifi);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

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

	function handleExpand() {
		if (externalExpand) {
			externalExpand();
			return;
		}
		if (localPopOpen && popoverWidget) popoverWidget.popdown?.();
		else localPopOpen = true;
	}

	function closeLocalPopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else localPopOpen = false;
	}

	const attachPop = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (localPopOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if network && wifi}
	<box hexpand vexpand>
		{#if localPopOpen && !externalExpand}
			<popover
				{@attach animatePopover()}
				{@attach attachPop}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (localPopOpen = false)}
			>
				<WifiPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					active={localPopOpen}
					onClose={closeLocalPopover}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			{icon}
			iconFilled={active}
			title="Wi-Fi"
			{shortTitle}
			{subtitle}
			{active}
			expanded={expanded || localPopOpen}
			actionTooltip={wifi.enabled ? 'Turn Off Wi-Fi' : 'Turn On Wi-Fi'}
			tooltip={`Wi-Fi: ${subtitle}`}
			onAction={() => void wifi.setEnabled(!wifi.enabled).catch(() => {})}
			onExpand={handleExpand}
		/>
	</box>
{/if}
