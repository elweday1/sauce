<script lang="ts">
	/**
	 * Uniform Bluetooth Split ControlTile (`src/modules/applets/bluetooth/BluetoothTile.svelte`).
	 */
	import type { BluetoothContract } from './deps.types.ts';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, truncate } from '#ui';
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
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<BluetoothConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBluetoothContext());
	const bt = $derived<BluetoothContract | undefined>(
		resolvedCtx?.useOptional<BluetoothContract>('bluetooth') ?? host?.registry?.useOptional<BluetoothContract>('bluetooth')
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	type PopoverLike = { popup?: () => void; popdown?: () => void };

	let localPopOpen = $state(false);
	let popoverWidget: PopoverLike | null = null;

	const connected = $derived((bt?.devices ?? []).filter((d) => d.connected));
	const pending = $derived(bt?.pendingPairing ?? null);

	const icon = $derived.by(() => {
		if (!bt || !bt.powered) return 'bluetooth_disabled';
		if (pending) return 'key';
		if (bt.discovering) return 'bluetooth_searching';
		if (connected.length > 0) return 'bluetooth_connected';
		return 'bluetooth';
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

	function handleExpand() {
		if (externalExpand) {
			externalExpand();
			return;
		}
		if (localPopOpen && popoverWidget) popoverWidget.popdown?.();
		else localPopOpen = true;
	}

	function closePopover() {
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

{#if bt && bt.available}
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
				<BluetoothPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					active={localPopOpen}
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			{icon}
			iconFilled={bt.powered}
			title="Bluetooth"
			{shortTitle}
			{subtitle}
			active={bt.powered}
			expanded={expanded || localPopOpen}
			actionTooltip={bt.powered ? 'Turn Off Bluetooth' : 'Turn On Bluetooth'}
			tooltip={`Bluetooth: ${subtitle}`}
			onAction={() => void bt.setPowered(!bt.powered).catch(() => {})}
			onExpand={handleExpand}
		/>
	</box>
{/if}
