<script lang="ts">
	import type { NetworkContract } from '#modules/nm/types';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { formatVpnKind, getVpnContext, type VpnModuleConfig } from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		config,
		network: networkProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<VpnModuleConfig>;
		config?: VpnModuleConfig;
		network?: NetworkContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getVpnContext());
	const network = $derived(networkProp ?? resolvedCtx?.useOptional<NetworkContract>('network') ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const preferredId = $derived(config?.preferredId ?? resolvedCtx?.config?.preferredId);

	const vpns = $derived(network?.vpns ?? []);
	const activeVpns = $derived(vpns.filter((v) => v.active));
	const isActive = $derived(activeVpns.length > 0);

	const subtitle = $derived.by(() => {
		if (activeVpns.length > 1) return `${activeVpns.length} tunnels active`;
		if (activeVpns.length === 1) return activeVpns[0].name;
		if (vpns.length === 0) return 'No profiles';
		return `${vpns.length} saved`;
	});

	const shortTitle = $derived(
		isActive ? formatVpnKind(activeVpns[0].kind) : 'VPN'
	);

	function handleQuickToggle() {
		if (!network) return;
		if (activeVpns.length > 0) {
			void network.disconnectAllVpns?.();
			return;
		}
		const target =
			(preferredId ? vpns.find((v) => v.id === preferredId || v.name === preferredId) : null) ??
			vpns[0];
		if (target) {
			void network.toggleVpn(target.id);
		} else {
			triggerExpand?.();
		}
	}
</script>

<ControlTile
	{span}
	icon={isActive ? 'vpn_lock' : 'vpn_key'}
	iconFilled={isActive}
	title="VPN"
	{shortTitle}
	{subtitle}
	active={isActive}
	{expanded}
	tooltip={isActive
		? `Connected: ${activeVpns.map((v) => v.name).join(', ')}`
		: `${vpns.length} VPN profile${vpns.length === 1 ? '' : 's'} available`}
	actionTooltip={isActive ? 'Disconnect all VPN tunnels' : 'Connect default VPN profile'}
	onAction={vpns.length > 0 ? handleQuickToggle : undefined}
	onExpand={triggerExpand}
/>
