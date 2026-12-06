<script lang="ts">
	/**
	 * Uniform Bluetooth Bar Pill (`src/modules/applets/bluetooth/BluetoothPill.svelte`).
	 *
	 * - Semantic `<button>` pill showing adapter power, connected device / count + battery %,
	 *   and prominent non-color-only pairing alert badge when `pendingPairing` is active.
	 * - Lazy `ContextMenu` + touch `longPress` & right-click via `contextMenuTrigger`.
	 */
	import type { BluetoothContract } from './deps.types.ts';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import {
		batteryLevelIcon,
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getBluetoothContext, type BluetoothConfig } from './index.ts';
	import BluetoothPanel from './BluetoothPanel.svelte';

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<BluetoothConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<BluetoothConfig>;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBluetoothContext());
	const mergedConfig = $derived<BluetoothConfig>({
		showLabel: true,
		...(resolvedCtx?.config ?? {}),
		...(config ?? {})
	});
	const bt = $derived<BluetoothContract | undefined>(
		resolvedCtx?.useOptional<BluetoothContract>('bluetooth') ?? host?.registry?.useOptional<BluetoothContract>('bluetooth')
	);

	type PopoverLike = { popup?: () => void; popdown?: () => void };

	let popOpen = $state(false);
	let popoverWidget: PopoverLike | null = null;
	let ctxMenu: ContextMenuApi | null = null;

	const connected = $derived((bt?.devices ?? []).filter((d) => d.connected));
	const singleConnected = $derived(connected.length === 1 ? connected[0] : null);
	const singleBat = $derived(
		singleConnected?.batteryPercent !== undefined && singleConnected?.batteryPercent !== null
			? singleConnected.batteryPercent
			: null
	);
	const pending = $derived(bt?.pendingPairing ?? null);

	const iconName = $derived.by(() => {
		if (!bt || !bt.available || !bt.powered) return 'bluetooth_disabled';
		if (pending) return 'key';
		if (bt.discovering) return 'bluetooth_searching';
		if (connected.length > 0) return 'bluetooth_connected';
		return 'bluetooth';
	});

	const summaryLabel = $derived.by(() => {
		if (!bt || !bt.available) return 'Unavailable';
		if (!bt.powered) return 'Off';
		if (pending) return `Pair ${truncate(pending.deviceName, 10)}`;
		if (singleConnected) return truncate(singleConnected.name, 12);
		if (connected.length > 1) return `${connected.length} connected`;
		return bt.discovering ? 'Scanning…' : 'On';
	});

	const ariaLabel = $derived.by(() => {
		if (!bt || !bt.available) return 'Bluetooth unavailable';
		if (pending) return `Bluetooth pairing request from ${pending.deviceName}`;
		if (!bt.powered) return 'Bluetooth off';
		if (singleConnected) {
			return `Bluetooth connected to ${singleConnected.name}${singleBat !== null ? `, battery ${singleBat}%` : ''}`;
		}
		if (connected.length > 1) return `Bluetooth, ${connected.length} devices connected`;
		return 'Bluetooth on, no devices connected';
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!bt) return [];
		const paired = bt.devices.filter((d) => d.paired).slice(0, 5);
		return [
			{ id: 'hdr', label: 'Bluetooth', section: true },
			{
				id: 'power',
				label: bt.powered ? 'Turn Off Bluetooth' : 'Turn On Bluetooth',
				icon: bt.powered ? 'bluetooth_disabled' : 'bluetooth',
				action: () => void bt.setPowered(!bt.powered).catch(() => {})
			},
			...(bt.powered
				? [
						{
							id: 'scan',
							label: bt.discovering ? 'Stop Scanning' : 'Scan for Devices',
							icon: 'radar',
							checked: bt.discovering,
							action: () => void (bt.discovering ? bt.stopDiscovery() : bt.startDiscovery()).catch(() => {})
						} satisfies ContextMenuItem
					]
				: []),
			...(bt.powered && paired.length > 0
				? [
						{ id: 'sep1', label: '', separator: true } satisfies ContextMenuItem,
						{ id: 'hdr-dev', label: 'Paired Devices', section: true } satisfies ContextMenuItem,
						...paired.map(
							(dev): ContextMenuItem => ({
								id: `dev-${dev.address}`,
								label: truncate(dev.name, 22),
								subtitle: dev.connected ? 'Connected' : undefined,
								icon: dev.connected ? 'bluetooth_connected' : 'bluetooth',
								checked: dev.connected,
								action: () =>
									void (dev.connected ? bt.disconnect(dev.address) : bt.connect(dev.address)).catch(() => {})
							})
						)
					]
				: [])
		];
	});

	function handleClick() {
		if (onOpenPanel) {
			onOpenPanel();
			return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else popOpen = true;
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

{#if bt && bt.available}
	<button
		class="shell-pill bt-pill"
		class:active={bt.powered && connected.length > 0}
		class:accent={Boolean(pending)}
		valign="center"
		focusable
		aria-label={ariaLabel}
		aria-expanded={popOpen}
		aria-haspopup={true}
		tooltip={ariaLabel}
		{@attach contextMenuTrigger(() => ctxMenu)}
		onclick={handleClick}
	>
		<ContextMenu label="Bluetooth quick actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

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
				<BluetoothPanel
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
				class={pending
					? 'shell-warn-icon'
					: bt.powered && connected.length > 0
						? 'shell-primary-icon'
						: 'shell-muted'}
			/>
			{#if pending}
				<box class="shell-badge warn" spacing={3} valign="center">
					<label>Pair</label>
				</box>
			{:else if mergedConfig.showLabel}
				<label class="bt-pill-lbl" ellipsize="end" max-width-chars={12}>{summaryLabel}</label>
			{/if}
			{#if !pending && singleBat !== null}
				<box spacing={2} valign="center">
					<MatIcon
						name={batteryLevelIcon(singleBat)}
						size={13}
						class={singleBat <= 20 ? 'shell-danger-icon' : 'shell-primary-icon'}
					/>
					<label class="shell-num bt-pill-bat">{singleBat}%</label>
				</box>
			{/if}
		</box>
	</button>
{/if}
