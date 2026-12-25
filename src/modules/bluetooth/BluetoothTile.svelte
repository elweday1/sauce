<script lang="ts">
	/**
	 * Uniform Bluetooth Split ControlTile (`src/modules/bluetooth/BluetoothTile.svelte`).
	 */
	import type { BluetoothContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, truncate, useCapability, type CapabilityHostLike } from '#ui';
	import { getBluetoothContext, type BluetoothConfig } from './index.ts';
	import BluetoothPanel from './BluetoothPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<BluetoothConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<BluetoothConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBluetoothContext());
	const btCap = useCapability<BluetoothContract>(() => resolvedCtx, () => host, 'bluetooth');
	const bt = $derived(btCap.value);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	const connected = $derived((bt?.devices ?? []).filter((d) => d.connected));
	const pending = $derived(bt?.pendingPairing ?? null);

	const icon = $derived.by(() => {
		if (!bt || !bt.powered) return 'bluetooth_disabled';
		if (pending) return 'key';
		if (bt.discovering) return 'bluetooth_searching';
		return connected.length > 0 ? 'bluetooth_connected' : 'bluetooth';
	});

	const shortTitle = $derived.by(() => {
		if (!bt || !bt.available || !bt.powered) return 'Off';
		if (pending) return 'Pair';
		if (connected.length > 0) return `${connected.length}`;
		return bt.discovering ? 'Scan' : 'On';
	});

	const subtitle = $derived.by(() => {
		if (!bt || !bt.available) return 'No adapter';
		if (!bt.powered) return 'Off';
		if (pending) return `Pairing: ${truncate(pending.deviceName, 12)}`;
		if (connected.length === 1) {
			const d = connected[0];
			const bat = d.batteryPercent !== undefined && d.batteryPercent !== null ? ` · ${d.batteryPercent}%` : '';
			return `${truncate(d.name, 14)}${bat}`;
		}
		if (connected.length > 1) return `${connected.length} connected`;
		return bt.discovering ? 'Scanning…' : 'Ready';
	});
</script>

{#if bt && bt.available}
	<ControlTile
		{span}
		{icon}
		iconFilled={bt.powered}
		tone="secondary"
		title="Bluetooth"
		{shortTitle}
		{subtitle}
		active={bt.powered}
		{expanded}
		actionTooltip={bt.powered ? 'Turn Off Bluetooth' : 'Turn On Bluetooth'}
		tooltip={`Bluetooth: ${subtitle}`}
		onAction={() => void bt.setPowered(!bt.powered).catch(() => {})}
		onExpand={externalExpand}
	>
		{#snippet panel(close)}
			<BluetoothPanel ctx={resolvedCtx} {host} {config} presentation="popover" active onClose={close} />
		{/snippet}
	</ControlTile>
{/if}
