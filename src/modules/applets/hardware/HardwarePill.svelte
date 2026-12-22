<script lang="ts">
	/**
	 * Generic Hardware Telemetry Bar Pill (`src/modules/applets/hardware/HardwarePill.svelte`).
	 */
	import type { ChargeLimitPayload, HardwareSensor, PowerProfilesPayload, TelemetryPayload } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import type { ModuleContext } from '#host/types';
	import {
		createRetainedList,
		createRetainedValue,
		MatIcon,
		StatusPill,
		type ContextMenuItem,
		type RetainedListStore,
		type RetainedValueStore
	} from '#ui';
	import {
		configRevision,
		formatHardwareProfileIcon,
		formatHardwareProfileLabel,
		formatHardwareSensorReading,
		getHardwareContext,
		resolveHardwareCapThresholds,
		resolvePreferredSensorId,
		selectPrimaryHardwareSensor,
		type HardwarePillConfig
	} from './index.ts';

	let {
		ctx,
		config,
		monitorKey,
		orientation = 'horizontal',
		active = false
	}: {
		ctx?: ModuleContext<HardwarePillConfig> | null;
		config?: Partial<HardwarePillConfig>;
		monitorKey?: string;
		orientation?: 'horizontal' | 'vertical';
		active?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getHardwareContext());

	interface HardwareStores {
		pp: RetainedValueStore<PowerProfilesPayload>;
		tel: RetainedListStore<TelemetryPayload>;
		cl: RetainedValueStore<ChargeLimitPayload>;
	}

	let stores = $state.raw<HardwareStores | null>(null);
	$effect(() => {
		const c = resolvedCtx;
		const pp = createRetainedValue<PowerProfilesPayload>(c, 'hardware:power-profiles', {
			deviceName: 'Linux',
			active: 'balanced',
			available: []
		});
		const tel = createRetainedList<TelemetryPayload>(c, 'hardware:telemetry');
		const cl = createRetainedValue<ChargeLimitPayload>(c, 'hardware:charge-limit', {
			supported: false,
			enabled: false,
			threshold: 100,
			availableThresholds: []
		});
		const next: HardwareStores = { pp, tel, cl };
		stores = next;
		return () => {
			pp.dispose();
			tel.dispose();
			cl.dispose();
			if (stores === next) stores = null;
		};
	});

	const preferredSensorId = $derived.by(() => {
		void configRevision();
		return resolvePreferredSensorId(config, resolvedCtx?.config);
	});

	let pillWidget: unknown = null;
	const telemetry = $derived<HardwareSensor[]>(
		(stores?.tel.items ?? []).flatMap((entry) =>
			Array.isArray(entry?.sensors) ? entry.sensors.filter((s) => Boolean(s && s.label)) : []
		)
	);
	const availableProfiles = $derived(stores?.pp.value.available ?? []);
	const activeProfile = $derived(stores?.pp.value.active ?? 'balanced');
	const deviceName = $derived(stores?.pp.value.deviceName || 'Hardware');
	const chargeLimit = $derived<ChargeLimitPayload>(
		stores?.cl.value ?? { supported: false, enabled: false, threshold: 100, availableThresholds: [] }
	);
	const hasProfiles = $derived(availableProfiles.length > 0);
	const primarySensor = $derived(selectPrimaryHardwareSensor(telemetry, preferredSensorId));
	const severity = $derived(primarySensor?.severity ?? 'normal');
	const pillIcon = $derived(primarySensor?.icon || 'deployed_code');
	const pillText = $derived(
		primarySensor
			? formatHardwareSensorReading(primarySensor)
			: hasProfiles
				? formatHardwareProfileLabel(activeProfile)
				: ''
	);
	const iconClass = $derived(
		severity === 'danger' ? 'shell-danger-icon' : severity === 'warn' ? 'shell-warn-icon' : 'shell-primary-icon'
	);

	const summaryText = $derived.by(() => {
		const parts = telemetry.map((s) => {
			const reading = formatHardwareSensorReading(s);
			return reading ? `${s.label} ${reading}` : s.label;
		});
		if (hasProfiles) parts.push(`Profile: ${formatHardwareProfileLabel(activeProfile)}`);
		if (chargeLimit.supported) {
			parts.push(chargeLimit.enabled ? `Charge Cap: ${chargeLimit.threshold ?? 80}%` : 'Charge Cap: Off');
		}
		return `${deviceName}${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`;
	});

	const tooltipText = $derived(
		`${summaryText} (${['Click: Hardware Panel', availableProfiles.length > 1 ? 'Middle-click: Profile' : '', 'Right-click: Menu'].filter(Boolean).join(' · ')})`
	);

	const openHardwarePanel = () => resolvedCtx?.emit('panel:toggle', { capability: 'battery', monitorKey });
	const setProfile = (profile: string) => resolvedCtx?.emit('hardware:set-power-profile', { profile });

	function cyclePowerProfile() {
		if (availableProfiles.length < 2) return;
		const next = availableProfiles[(availableProfiles.indexOf(activeProfile) + 1) % availableProfiles.length];
		if (next) {
			setProfile(next);
			announce(pillWidget, `Power profile: ${formatHardwareProfileLabel(next)}`, 'medium');
		}
	}

	function buildCtxItems(): ContextMenuItem[] {
		const items: ContextMenuItem[] = [];
		if (availableProfiles.length > 0) {
			items.push(
				{ id: 'hdr-prof', label: 'Power Profile', section: true },
				...availableProfiles.map((p) => ({
					id: `prof-${p}`,
					label: formatHardwareProfileLabel(p),
					icon: formatHardwareProfileIcon(p),
					checked: activeProfile === p,
					action: () => setProfile(p)
				})),
				{ id: 'sep1', label: '', separator: true }
			);
		}
		if (chargeLimit.supported) {
			const cl = chargeLimit;
			const { thresholds: capThresholds, defaultCap } = resolveHardwareCapThresholds(cl.availableThresholds);
			if (capThresholds.length > 1) {
				items.push(
					{ id: 'hdr-cl', label: 'Battery Charge Limit', section: true },
					...[...capThresholds, 100].map((t) => ({
						id: `cl-${t}`,
						label: t >= 100 ? '100% Full Charge' : `${t}% Longevity Cap`,
						icon: 'battery_saver',
						checked: cl.enabled ? cl.threshold === t : t >= 100,
						action: () => resolvedCtx?.emit('hardware:set-charge-limit', { enabled: t < 100, threshold: t })
					}))
				);
			} else {
				const activeCap = cl.threshold && cl.threshold < 100 ? cl.threshold : defaultCap;
				items.push({
					id: 'charge-lim',
					label: cl.enabled ? `Disable ${activeCap}% Charge Cap` : `Enable ${defaultCap}% Charge Cap`,
					icon: 'battery_saver',
					checked: Boolean(cl.enabled),
					action: () =>
						resolvedCtx?.emit('hardware:set-charge-limit', {
							enabled: !cl.enabled,
							threshold: cl.enabled ? 100 : defaultCap
						})
				});
			}
			items.push({ id: 'sep2', label: '', separator: true });
		}
		items.push(
			{ id: 'open-panel', label: 'Open Hardware & Power Panel', icon: 'tune', action: openHardwarePanel },
			{ id: 'refresh', label: 'Refresh Sensors', icon: 'refresh', action: () => resolvedCtx?.emit('hardware:refresh', {}) },
			{
				id: 'copy',
				label: 'Copy Hardware Telemetry',
				icon: 'content_copy',
				action: () => {
					clipboard.writeText(summaryText);
					announce(pillWidget, 'Copied hardware telemetry summary', 'medium');
				}
			}
		);
		return items;
	}
</script>

{#if telemetry.length > 0 || hasProfiles}
	<StatusPill
		class="hw-pill"
		warn={severity === 'warn'}
		danger={severity === 'danger'}
		{active}
		ariaLabel={summaryText}
		ariaHaspopup={true}
		tooltip={active ? '' : tooltipText}
		onclick={openHardwarePanel}
		onmiddleclick={cyclePowerProfile}
		menuItems={buildCtxItems}
		menuLabel="Hardware controls and power profiles"
		onbind={(w) => (pillWidget = w)}
	>
		<box
			orientation={orientation === 'vertical' ? 'vertical' : 'horizontal'}
			spacing={orientation === 'vertical' ? 2 : 4}
			halign={orientation === 'vertical' ? 'center' : undefined}
			valign="center"
		>
			<MatIcon name={pillIcon} size={15} class={iconClass} />
			{#if pillText}
				<label
					class="shell-num"
					ellipsize={orientation === 'vertical' ? 'end' : undefined}
					max-width-chars={orientation === 'vertical' ? 10 : undefined}
				>{pillText}</label>
			{/if}
			{#if orientation !== 'vertical' && severity === 'danger'}
				<MatIcon name="warning" size={12} class="shell-danger-icon" />
			{/if}
		</box>
	</StatusPill>
{/if}
