<script lang="ts">
	/**
	 * Uniform Battery ControlTile (`src/modules/applets/battery/BatteryTile.svelte`).
	 */
	import type { BatteryContract } from '#modules/upower/types';
	import type { HardwareContract } from '#modules/rog-z13/types';
	import type { SessionContract } from '#modules/logind-idle/types';
	import { animatePopover, setup } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import { ControlTile } from '#ui';
	import {
		getBatteryContext,
		resolveBatteryIcon,
		type BatteryConfig
	} from './index.ts';
	import BatteryPanel from './BatteryPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<BatteryConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<BatteryConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBatteryContext());
	const battery = $derived<BatteryContract | undefined>(
		resolvedCtx?.useOptional<BatteryContract>('battery') ?? host?.registry?.useOptional<BatteryContract>('battery')
	);
	const hardware = $derived<HardwareContract | undefined>(
		resolvedCtx?.useOptional<HardwareContract>('hardware') ?? host?.registry?.useOptional<HardwareContract>('hardware')
	);
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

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
					: 'Plugged in'
	);

	function cycleProfileOrKeepAwake() {
		const profs = hardware?.powerProfiles;
		if (profs && profs.available.length > 1) {
			const idx = profs.available.indexOf(profs.active);
			const next = profs.available[(idx + 1) % profs.available.length];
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

	function handleExpand() {
		if (externalExpand) {
			externalExpand();
			return;
		}
		if (localPopOpen && popoverWidget) popoverWidget.popdown?.();
		else localPopOpen = true;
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

{#if battery}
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
				<BatteryPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					onClose={() => (localPopOpen = false)}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			{icon}
			iconFilled={battery.charging || Boolean(session?.idleInhibited)}
			title={battery.present ? `Battery ${pct}%` : 'AC Power'}
			shortTitle={battery.present ? `${pct}%` : 'AC'}
			{subtitle}
			active={battery.charging || Boolean(session?.idleInhibited)}
			expanded={expanded || localPopOpen}
			actionTooltip={hardware?.powerProfiles ? 'Cycle Power Profile' : 'Toggle Keep Awake'}
			tooltip={battery.present ? `Battery ${pct}% · ${subtitle}` : `AC Power · ${subtitle}`}
			onAction={hardware?.powerProfiles || session ? cycleProfileOrKeepAwake : undefined}
			onExpand={handleExpand}
		/>
	</box>
{/if}
