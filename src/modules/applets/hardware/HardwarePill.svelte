<script lang="ts">
	/**
	 * Generic Hardware Telemetry Bar Pill (`src/modules/applets/hardware/HardwarePill.svelte`).
	 *
	 * Pure event-bus integration (ZERO `hardware` capability coupling!):
	 * - Subscribes to retained `hardware:power-profiles`, `hardware:telemetry`, and `hardware:charge-limit`.
	 * - Emits `hardware:set-power-profile`, `hardware:set-charge-limit`, and `hardware:refresh` intents.
	 */
	import type {
		ChargeLimitPayload,
		HardwareSensor,
		PowerProfilesPayload,
		TelemetryPayload
	} from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		createRetainedList,
		createRetainedValue,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem,
		type RetainedListStore,
		type RetainedValueStore
	} from '#ui';
	import { configRevision } from './config-rev.svelte.ts';
	import {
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
		const targetCtx = resolvedCtx;
		const pp = createRetainedValue<PowerProfilesPayload>(targetCtx, 'hardware:power-profiles', {
			deviceName: 'Linux',
			active: 'balanced',
			available: []
		});
		const tel = createRetainedList<TelemetryPayload>(targetCtx, 'hardware:telemetry');
		const cl = createRetainedValue<ChargeLimitPayload>(targetCtx, 'hardware:charge-limit', {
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

	let ctxMenu: ContextMenuApi | null = null;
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
		stores?.cl.value ?? {
			supported: false,
			enabled: false,
			threshold: 100,
			availableThresholds: []
		}
	);
	const hasProfiles = $derived(availableProfiles.length > 0);
	const shouldRender = $derived(telemetry.length > 0 || hasProfiles);

	const primarySensor = $derived(selectPrimaryHardwareSensor(telemetry, preferredSensorId));
	const severity = $derived(primarySensor?.severity ?? 'normal');
	const pillIcon = $derived(primarySensor?.icon || 'deployed_code');

	const pillText = $derived.by(() => {
		if (primarySensor) return formatHardwareSensorReading(primarySensor);
		if (hasProfiles) return formatHardwareProfileLabel(activeProfile);
		return '';
	});

	const iconClass = $derived(
		severity === 'danger'
			? 'shell-danger-icon'
			: severity === 'warn'
				? 'shell-warn-icon'
				: 'shell-primary-icon'
	);

	const summaryText = $derived.by(() => {
		const parts: string[] = [];
		for (const s of telemetry) {
			const reading = formatHardwareSensorReading(s);
			parts.push(reading ? `${s.label} ${reading}` : s.label);
		}
		if (hasProfiles) {
			parts.push(`Profile: ${formatHardwareProfileLabel(activeProfile)}`);
		}
		if (chargeLimit.supported) {
			parts.push(
				chargeLimit.enabled ? `Charge Cap: ${chargeLimit.threshold ?? 80}%` : 'Charge Cap: Off'
			);
		}
		return `${deviceName}${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`;
	});

	const tooltipText = $derived.by(() => {
		const hints = ['Click: Hardware Panel'];
		if (availableProfiles.length > 1) hints.push('Middle-click: Profile');
		hints.push('Right-click: Menu');
		return `${summaryText} (${hints.join(' · ')})`;
	});

	function openHardwarePanel() {
		resolvedCtx?.emit('panel:toggle', { capability: 'battery', monitorKey });
	}

	function setProfile(profile: string) {
		resolvedCtx?.emit('hardware:set-power-profile', { profile });
	}

	function cyclePowerProfile() {
		if (availableProfiles.length < 2) return;
		const idx = availableProfiles.indexOf(activeProfile);
		const next = availableProfiles[(idx + 1) % availableProfiles.length];
		if (next) {
			setProfile(next);
			announce(pillWidget, `Power profile: ${formatHardwareProfileLabel(next)}`, 'medium');
		}
	}

	const attachPill = setup((widget: unknown) => {
		pillWidget = widget;
		return () => {
			if (pillWidget === widget) pillWidget = null;
		};
	});

	function buildCtxItems(): ContextMenuItem[] {
		const items: ContextMenuItem[] = [];

		if (availableProfiles.length > 0) {
			items.push({ id: 'hdr-prof', label: 'Power Profile', section: true });
			for (const p of availableProfiles) {
				items.push({
					id: `prof-${p}`,
					label: formatHardwareProfileLabel(p),
					icon: formatHardwareProfileIcon(p),
					checked: activeProfile === p,
					action: () => setProfile(p)
				});
			}
			items.push({ id: 'sep1', label: '', separator: true });
		}

		if (chargeLimit.supported) {
			const cl = chargeLimit;
			const { thresholds: capThresholds, defaultCap } = resolveHardwareCapThresholds(
				cl.availableThresholds
			);
			if (capThresholds.length > 1) {
				items.push({ id: 'hdr-cl', label: 'Battery Charge Limit', section: true });
				for (const t of [...capThresholds, 100]) {
					items.push({
						id: `cl-${t}`,
						label: t >= 100 ? '100% Full Charge' : `${t}% Longevity Cap`,
						icon: 'battery_saver',
						checked: cl.enabled ? cl.threshold === t : t >= 100,
						action: () =>
							resolvedCtx?.emit('hardware:set-charge-limit', { enabled: t < 100, threshold: t })
					});
				}
			} else {
				const activeCap = cl.threshold && cl.threshold < 100 ? cl.threshold : defaultCap;
				items.push({
					id: 'charge-lim',
					label: cl.enabled
						? `Disable ${activeCap}% Charge Cap`
						: `Enable ${defaultCap}% Charge Cap`,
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

		items.push({
			id: 'open-panel',
			label: 'Open Hardware & Power Panel',
			icon: 'tune',
			action: openHardwarePanel
		});

		items.push({
			id: 'refresh',
			label: 'Refresh Sensors',
			icon: 'refresh',
			action: () => resolvedCtx?.emit('hardware:refresh', {})
		});

		items.push({
			id: 'copy',
			label: 'Copy Hardware Telemetry',
			icon: 'content_copy',
			action: () => {
				clipboard.writeText(summaryText);
				announce(pillWidget, 'Copied hardware telemetry summary', 'medium');
			}
		});

		return items;
	}
</script>

{#if shouldRender}
	<button
		class="shell-pill hw-pill"
		class:warn={severity === 'warn'}
		class:danger={severity === 'danger'}
		class:active
		valign="center"
		focusable
		aria-label={summaryText}
		aria-haspopup={true}
		tooltip={active ? undefined : tooltipText}
		{@attach contextMenuTrigger(() => ctxMenu)}
		{@attach attachPill}
		onpointerdowncapture={(e: { button: number; preventDefault(): void; stopPropagation(): void }) => {
			if (e.button === 1) {
				e.preventDefault();
				e.stopPropagation();
				cyclePowerProfile();
			}
		}}
		onclick={openHardwarePanel}
	>
		<ContextMenu label="Hardware controls and power profiles" items={buildCtxItems} onbind={(api) => (ctxMenu = api)} />

		{#if orientation === 'vertical'}
			<box orientation="vertical" spacing={2} halign="center" valign="center">
				<MatIcon name={pillIcon} size={15} class={iconClass} />
				{#if pillText}
					<label class="shell-num" ellipsize="end" max-width-chars={10}>{pillText}</label>
				{/if}
			</box>
		{:else}
			<box spacing={4} valign="center">
				<MatIcon name={pillIcon} size={15} class={iconClass} />
				{#if pillText}
					<label class="shell-num">{pillText}</label>
				{/if}
				{#if severity === 'danger'}
					<MatIcon name="warning" size={12} class="shell-danger-icon" />
				{/if}
			</box>
		{/if}
	</button>
{/if}
