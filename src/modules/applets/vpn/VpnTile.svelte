<script lang="ts">
	import type { NetworkContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, truncate, useCapability, type CapabilityHostLike } from '#ui';
	import { formatVpnKind, getVpnContext, type VpnModuleConfig } from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		onOpenSubpage,
		ctx,
		host,
		config,
		network: networkProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		onOpenSubpage?: () => void;
		ctx?: ModuleContext<VpnModuleConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<VpnModuleConfig>;
		network?: NetworkContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getVpnContext());
	const networkCap = useCapability<NetworkContract>(() => resolvedCtx, () => host, 'network');
	const network = $derived(networkProp ?? networkCap.value ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel ?? onOpenSubpage);
	const preferredId = $derived((config?.preferredId ?? resolvedCtx?.config?.preferredId ?? '').trim());

	const vpns = $derived(network?.vpns ?? []);
	const activeVpns = $derived(vpns.filter((v) => v.active));
	const connectingVpns = $derived(vpns.filter((v) => v.connecting));
	const needsSecret = $derived(Boolean(network?.pendingSecret?.isVpn));
	const isActive = $derived(activeVpns.length > 0);
	const isConnecting = $derived(!isActive && connectingVpns.length > 0);
	const preferredTarget = $derived(
		(preferredId ? vpns.find((v) => v.id === preferredId || v.name === preferredId) : null) ?? vpns[0] ?? null
	);

	const subtitle = $derived.by(() => {
		if (!network) return 'Unavailable';
		if (needsSecret) return 'Secret required';
		if (activeVpns.length > 1) return `${activeVpns.length} tunnels active`;
		if (activeVpns.length === 1) return activeVpns[0].name;
		if (isConnecting) return `Connecting ${truncate(connectingVpns[0].name, 14)}…`;
		return vpns.length === 0 ? 'No profiles' : `${vpns.length} saved`;
	});

	const shortTitle = $derived(
		activeVpns.length > 1
			? `${activeVpns.length} VPNs`
			: activeVpns.length === 1
				? formatVpnKind(activeVpns[0].kind)
				: isConnecting
					? 'Conn…'
					: 'VPN'
	);

	const tooltip = $derived.by(() => {
		if (!network) return 'Network service unavailable';
		if (needsSecret) return `VPN authentication required: ${network.pendingSecret?.connectionId ?? 'Tunnel'}`;
		if (activeVpns.length === 1) {
			const v = activeVpns[0];
			return `Connected: ${v.name} (${formatVpnKind(v.kind)})${v.ipAddress ? ` · ${v.ipAddress}` : ''}`;
		}
		if (activeVpns.length > 1) return `Connected: ${activeVpns.map((v) => v.name).join(', ')}`;
		if (isConnecting) return `Connecting: ${connectingVpns.map((v) => v.name).join(', ')}`;
		return `${vpns.length} VPN profile${vpns.length === 1 ? '' : 's'} available`;
	});

	const actionTooltip = $derived(
		!network || vpns.length === 0
			? 'Open VPN profiles'
			: activeVpns.length > 1
				? 'Disconnect all VPN tunnels'
				: activeVpns.length === 1
					? `Disconnect ${activeVpns[0].name}`
					: preferredTarget
						? `Connect ${preferredTarget.name}`
						: 'Connect default VPN profile'
	);

	let busy = false;
	async function handleQuickToggle() {
		if (!network || busy) return;
		busy = true;
		try {
			if (activeVpns.length > 0) {
				if (network.disconnectAllVpns) await network.disconnectAllVpns();
				else await Promise.all(activeVpns.map((v) => network.toggleVpn(v.id)));
			} else if (preferredTarget && !preferredTarget.connecting) {
				await network.toggleVpn(preferredTarget.id);
			} else if (!preferredTarget) {
				triggerExpand?.();
			}
		} catch (err) {
			console.warn('[vpn] Quick toggle failed:', err);
		} finally {
			busy = false;
		}
	}
</script>

<ControlTile
	{span}
	icon={!network ? 'vpn_key_off' : isActive ? 'vpn_lock' : 'vpn_key'}
	tone="success"
	iconFilled={isActive}
	title="VPN"
	{shortTitle}
	{subtitle}
	active={isActive}
	{expanded}
	{tooltip}
	{actionTooltip}
	onAction={network && vpns.length > 0 ? () => void handleQuickToggle() : undefined}
	onExpand={triggerExpand}
/>
