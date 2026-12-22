<script lang="ts">
	/**
	 * Uniform Battery Bar Pill (`src/modules/battery/BatteryPill.svelte`).
	 */
	import type { BatteryContract, BrightnessContract, SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import type { ModuleContext } from '#host/types';
	import {
		createHardwareBusClient,
		MatIcon,
		StatusPill,
		useCapability,
		useConfigRev,
		type CapabilityHostLike,
		type ContextMenuItem,
		type HardwareBusClient
	} from '#ui';
	import {
		formatProfileIcon,
		formatProfileLabel,
		formatRemainingTime,
		getBatteryContext,
		resolveBatteryIcon,
		resolveBatteryThresholds,
		type BatteryConfig
	} from './index.ts';
	import BatteryPanel from './BatteryPanel.svelte';

	let {
		ctx,
		host,
		config,
		active = false,
		orientation = 'horizontal',
		onTogglePanel,
		onOpenPanel
	}: {
		ctx?: ModuleContext<BatteryConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<BatteryConfig>;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onTogglePanel?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBatteryContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const mergedConfig = $derived.by(() => {
		void cfgRev.value;
		const cCtx = resolvedCtx?.config;
		const showWatts = Boolean(
			config?.showWatts ?? config?.['show-watts'] ?? cCtx?.showWatts ?? cCtx?.['show-watts'] ?? false
		);
		return { showWatts, ...resolveBatteryThresholds(config, cCtx) };
	});

	const batteryCap = useCapability<BatteryContract>(() => resolvedCtx, () => host, 'battery');
	const brightnessCap = useCapability<BrightnessContract>(() => resolvedCtx, () => host, 'brightness');
	const sessionCap = useCapability<SessionContract>(() => resolvedCtx, () => host, 'session');
	const battery = $derived(batteryCap.value);
	const brightness = $derived(brightnessCap.value);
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

	const externalToggle = $derived(onTogglePanel ?? onOpenPanel);
	const pct = $derived(Math.round(battery?.percent ?? 0));
	const onBattery = $derived(Boolean(battery?.present && !battery.charging && !battery.pluggedIn));
	const isCritical = $derived(onBattery && pct <= mergedConfig.criticalThreshold);
	const isLow = $derived(onBattery && !isCritical && pct <= mergedConfig.lowThreshold);
	const iconName = $derived(
		battery ? resolveBatteryIcon(pct, battery.charging, battery.pluggedIn) : 'battery_unknown'
	);
	const iconClass = $derived(
		isCritical ? 'shell-danger-icon' : isLow ? 'shell-warn-icon' : battery?.charging ? 'shell-primary-icon' : ''
	);
	const liveWattsText = $derived(
		battery && battery.powerWatts >= 0.5
			? `${battery.charging ? '+' : ''}${battery.powerWatts.toFixed(1)}W`
			: ''
	);
	const pillWattsText = $derived(mergedConfig.showWatts ? liveWattsText : '');
	const remaining = $derived(
		battery
			? formatRemainingTime(battery.charging ? battery.timeToFullSec : battery.timeToEmptySec, battery.charging)
			: ''
	);

	const ariaLabel = $derived.by(() => {
		if (!battery || !battery.present) return 'Battery not present';
		const state = battery.charging
			? 'Charging'
			: battery.pluggedIn
				? 'Plugged in'
				: isCritical
					? 'Critical battery'
					: isLow
						? 'Low battery'
						: 'Discharging';
		return `Battery ${pct}%, ${state}${remaining ? `, ${remaining}` : ''}${liveWattsText ? `, ${liveWattsText}` : ''}`;
	});

	const tooltipText = $derived(
		`${ariaLabel} (${[
			brightness ? 'Scroll: Brightness' : '',
			(hardware?.powerProfiles?.available.length ?? 0) > 1 ? 'Middle-click: Profile' : '',
			'Right-click: Menu'
		]
			.filter(Boolean)
			.join(' · ')})`
	);

	function cyclePowerProfile() {
		const profs = hardware?.powerProfiles;
		if (!profs || profs.available.length < 2) return;
		const next = profs.available[(profs.available.indexOf(profs.active) + 1) % profs.available.length];
		if (next) void profs.set(next);
	}

	function handleScroll({ dy }: { dy: number }) {
		if (!brightness) return;
		if (dy < 0) void brightness.adjustPrimary(5);
		else if (dy > 0) void brightness.adjustPrimary(-5);
	}

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!battery) return [];
		const items: ContextMenuItem[] = [];
		const profs = hardware?.powerProfiles;
		if (profs && profs.available.length > 0) {
			items.push(
				{ id: 'hdr-prof', label: 'Power Profile', section: true },
				...profs.available.map((p) => ({
					id: `prof-${p}`,
					label: formatProfileLabel(p),
					icon: formatProfileIcon(p),
					checked: profs.active === p,
					action: () => void profs.set(p)
				})),
				{ id: 'sep1', label: '', separator: true }
			);
		}
		if (hardware?.chargeLimit?.supported) {
			const cl = hardware.chargeLimit;
			items.push({
				id: 'charge-lim',
				label: cl.enabled ? `Disable ${cl.threshold}% Charge Cap` : 'Enable 80% Charge Cap',
				icon: 'battery_saver',
				checked: cl.enabled,
				action: () => void cl.set(!cl.enabled, cl.enabled ? 100 : 80)
			});
		}
		if (session) {
			items.push({
				id: 'caffeine',
				label: session.idleInhibited ? 'Disable Keep Awake' : 'Enable Keep Awake',
				icon: 'coffee',
				checked: session.idleInhibited,
				action: () =>
					void session.setIdleInhibit(
						!session.idleInhibited,
						session.idleInhibited ? undefined : 'User enabled Keep Awake'
					)
			});
		}
		items.push({
			id: 'copy',
			label: 'Copy Battery Status',
			icon: 'content_copy',
			action: () => clipboard.writeText(ariaLabel)
		});
		return items;
	});
</script>

{#if battery && battery.present}
	<StatusPill
		class="bat-pill"
		warn={isLow}
		danger={isCritical}
		{active}
		{ariaLabel}
		tooltip={tooltipText}
		onOpenPanel={externalToggle}
		onmiddleclick={cyclePowerProfile}
		onscroll={handleScroll}
		menuItems={ctxItems}
		menuLabel="Battery and power actions"
	>
		{#snippet popover(close)}
			<BatteryPanel ctx={resolvedCtx} {host} {config} presentation="popover" onClose={close} />
		{/snippet}

		<box
			orientation={orientation === 'vertical' ? 'vertical' : 'horizontal'}
			spacing={orientation === 'vertical' ? 2 : 4}
			halign={orientation === 'vertical' ? 'center' : undefined}
			valign="center"
		>
			<MatIcon name={iconName} size={orientation === 'vertical' ? 15 : 16} class={iconClass} />
			<label class="shell-num bat-pill-pct">{pct}%</label>
			{#if orientation !== 'vertical'}
				{#if pillWattsText}
					<label class="shell-num shell-pop-sub bat-pill-watts">{pillWattsText}</label>
				{/if}
				{#if isCritical}
					<MatIcon name="warning" size={12} class="shell-danger-icon" />
				{/if}
				{#if session?.idleInhibited}
					<MatIcon name="coffee" size={13} class="shell-primary-icon" />
				{/if}
			{/if}
		</box>
	</StatusPill>
{/if}
