<script lang="ts">
	import type { NetworkContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, truncate } from '#ui';
	import { formatVpnKind, getVpnContext, type VpnModuleConfig } from './index.ts';

	interface HostLike {
		readonly registry?: { useOptional<T>(token: string): T | undefined };
	}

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
		host?: HostLike | null;
		config?: Partial<VpnModuleConfig>;
		network?: NetworkContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getVpnContext());
	const network = $derived(
		networkProp ??
			resolvedCtx?.useOptional<NetworkContract>('network') ??
			host?.registry?.useOptional<NetworkContract>('network') ??
			null
	);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel ?? onOpenSubpage);
	const preferredId = $derived(
		(config?.preferredId ?? resolvedCtx?.config?.preferredId ?? '').trim()
	);

	const vpns = $derived(network?.vpns ?? []);
	const activeVpns = $derived(vpns.filter((v) => v.active));
	const connectingVpns = $derived(vpns.filter((v) => v.connecting));
	const needsSecret = $derived(Boolean(network?.pendingSecret?.isVpn));
	const isActive = $derived(activeVpns.length > 0);
	const isConnecting = $derived(!isActive && connectingVpns.length > 0);

	const preferredTarget = $derived(
		(preferredId ? vpns.find((v) => v.id === preferredId || v.name === preferredId) : null) ??
			vpns[0] ??
			null
	);

	const subtitle = $derived.by(() => {
		if (!network) return 'Unavailable';
		if (needsSecret) return 'Secret required';
		if (activeVpns.length > 1) return `${activeVpns.length} tunnels active`;
		if (activeVpns.length === 1) return activeVpns[0].name;
		if (isConnecting) return `Connecting ${truncate(connectingVpns[0].name, 14)}…`;
		if (vpns.length === 0) return 'No profiles';
		return `${vpns.length} saved`;
	});

	const shortTitle = $derived.by(() => {
		if (activeVpns.length > 1) return `${activeVpns.length} VPNs`;
		if (activeVpns.length === 1) return formatVpnKind(activeVpns[0].kind);
		if (isConnecting) return 'Conn…';
		return 'VPN';
	});

	const tooltip = $derived.by(() => {
		if (!network) return 'Network service unavailable';
		if (needsSecret) {
			return `VPN authentication required: ${network.pendingSecret?.connectionId ?? 'Tunnel'}`;
		}
		if (activeVpns.length === 1) {
			const v = activeVpns[0];
			return `Connected: ${v.name} (${formatVpnKind(v.kind)})${v.ipAddress ? ` · ${v.ipAddress}` : ''}`;
		}
		if (activeVpns.length > 1) {
			return `Connected: ${activeVpns.map((v) => v.name).join(', ')}`;
		}
		if (isConnecting) {
			return `Connecting: ${connectingVpns.map((v) => v.name).join(', ')}`;
		}
		return `${vpns.length} VPN profile${vpns.length === 1 ? '' : 's'} available`;
	});

	const actionTooltip = $derived.by(() => {
		if (!network || vpns.length === 0) return 'Open VPN profiles';
		if (activeVpns.length > 1) return 'Disconnect all VPN tunnels';
		if (activeVpns.length === 1) return `Disconnect ${activeVpns[0].name}`;
		if (preferredTarget) return `Connect ${preferredTarget.name}`;
		return 'Connect default VPN profile';
	});

	let busy = false;

	async function handleQuickToggle() {
		if (!network || busy) return;
		busy = true;
		try {
			if (activeVpns.length > 0) {
				if (network.disconnectAllVpns) {
					await network.disconnectAllVpns();
				} else {
					await Promise.all(activeVpns.map((v) => network.toggleVpn(v.id)));
				}
				return;
			}
			if (preferredTarget && !preferredTarget.connecting) {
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
