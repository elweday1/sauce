<script lang="ts">
	/**
	 * Uniform Battery ControlTile (`src/modules/battery/BatteryTile.svelte`).
	 */
	import type { BatteryContract, SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import {
		ControlTile,
		createHardwareBusClient,
		useCapability,
		type CapabilityHostLike,
		type HardwareBusClient
	} from '#ui';
	import { getBatteryContext, resolveBatteryIcon, type BatteryConfig } from './index.ts';
	import BatteryPanel from './BatteryPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		rowSpan = 1,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<BatteryConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<BatteryConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBatteryContext());
	const batteryCap = useCapability<BatteryContract>(() => resolvedCtx, () => host, 'battery');
	const sessionCap = useCapability<SessionContract>(() => resolvedCtx, () => host, 'session');
	const battery = $derived(batteryCap.value);
	const session = $derived(sessionCap.value);

	let hardware = $state.raw<HardwareBusClient | null>(null);
	$effect(() => {
		const client = createHardwareBusClient(resolvedCtx);
		hardware = client;
		return () => {
			client.dispose();
			if (hardware === client) hardware = null;
		};
	});

	const externalExpand = $derived(onExpand ?? onOpenPanel);
	const canCycleProfiles = $derived((hardware?.powerProfiles?.available.length ?? 0) > 1);
	const pct = $derived(Math.round(battery?.percent ?? 0));
	const icon = $derived(
		battery ? resolveBatteryIcon(pct, battery.charging, battery.pluggedIn) : 'battery_unknown'
	);
	const subtitle = $derived(
		!battery
			? 'Unavailable'
			: battery.powerWatts >= 0.5
				? `${battery.powerWatts.toFixed(1)}W · ${battery.charging ? 'Charging' : 'Discharging'}`
				: battery.charging
					? 'Charging'
					: battery.pluggedIn
						? 'Plugged in'
						: 'Discharging'
	);

	function cycleProfileOrKeepAwake() {
		const profs = hardware?.powerProfiles;
		if (profs && profs.available.length > 1) {
			const next = profs.available[(profs.available.indexOf(profs.active) + 1) % profs.available.length];
			if (next) void profs.set(next);
			return;
		}
		if (session) {
			void session.setIdleInhibit(
				!session.idleInhibited,
				session.idleInhibited ? undefined : 'User enabled Keep Awake'
			);
		}
	}
</script>

{#if battery}
	<ControlTile
		{span}
		{rowSpan}
		{icon}
		iconFilled={battery.charging || Boolean(session?.idleInhibited)}
		title={battery.present ? `Battery ${pct}%` : 'AC Power'}
		shortTitle={battery.present ? `${pct}%` : 'AC'}
		{subtitle}
		active={battery.charging || Boolean(session?.idleInhibited)}
		{expanded}
		actionTooltip={canCycleProfiles ? 'Cycle Power Profile' : 'Toggle Keep Awake'}
		tooltip={battery.present ? `Battery ${pct}% · ${subtitle}` : `AC Power · ${subtitle}`}
		meter={battery.present
			? {
					value: pct,
					max: 100,
					label: `${pct}%`,
					tone:
						pct <= 12 && !battery.charging
							? 'error'
							: pct <= 25 && !battery.charging
								? 'warning'
								: battery.charging
									? 'success'
									: 'primary'
				}
			: null}
		onAction={canCycleProfiles || session ? cycleProfileOrKeepAwake : undefined}
		onExpand={externalExpand}
	>
		{#snippet panel(close)}
			<BatteryPanel ctx={resolvedCtx} {host} {config} presentation="popover" onClose={close} />
		{/snippet}
	</ControlTile>
{/if}
