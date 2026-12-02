<script lang="ts">
	/**
	 * Generic Hardware Telemetry Bar Pill (`src/modules/applets/hardware/HardwarePill.svelte`).
	 *
	 * - 100% vendor-agnostic (ZERO hardcoded model/daemon checks!).
	 * - Renders ONLY when `hardware.telemetry.length > 0` or `hardware.powerProfiles` is active;
	 *   auto-hides cleanly on machines with no telemetry or power profiles.
	 * - Left-click opens the `battery` panel (`bar:toggle-panel`) for full hardware controls.
	 * - Middle-click cycles power profiles; right-click & touch `longPress` open a lazy `ContextMenu`
	 *   for Power Profiles & Charge Limit.
	 */
	import type { HardwareContract } from '#modules/rog-z13/types';
	import { copyToClipboard, getGI, setup, SignalScope } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		formatHardwareProfileIcon,
		formatHardwareProfileLabel,
		formatHardwareSensorReading,
		getHardwareContext,
		selectPrimaryHardwareSensor,
		type HardwarePillConfig
	} from './index.ts';

	let {
		ctx,
		host,
		config,
		monitorKey,
		orientation = 'horizontal',
		active = false
	}: {
		ctx?: ModuleContext<HardwarePillConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<HardwarePillConfig>;
		monitorKey?: string;
		orientation?: 'horizontal' | 'vertical';
		active?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getHardwareContext());
	const hardware = $derived<HardwareContract | undefined>(
		resolvedCtx?.useOptional<HardwareContract>('hardware') ?? host?.registry?.useOptional<HardwareContract>('hardware')
	);
	const preferredSensorId = $derived(
		config?.sensorId ??
			config?.['sensor-id'] ??
			resolvedCtx?.config?.sensorId ??
			resolvedCtx?.config?.['sensor-id']
	);

	let ctxMenu: ContextMenuApi | null = null;

	const telemetry = $derived(hardware?.telemetry ?? []);
	const profiles = $derived(hardware?.powerProfiles ?? null);
	const hasProfiles = $derived(Boolean(profiles && profiles.available.length > 0));
	const shouldRender = $derived(Boolean(hardware && (telemetry.length > 0 || hasProfiles)));

	const primarySensor = $derived(selectPrimaryHardwareSensor(telemetry, preferredSensorId));
	const severity = $derived(primarySensor?.severity ?? 'normal');

	const pillIcon = $derived(primarySensor?.icon || 'deployed_code');

	const pillText = $derived.by(() => {
		if (primarySensor) return formatHardwareSensorReading(primarySensor);
		if (profiles) return formatHardwareProfileLabel(profiles.active);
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
		if (!hardware) return 'Hardware';
		const parts: string[] = [];
		for (const s of telemetry) {
			parts.push(`${s.label} ${formatHardwareSensorReading(s)}`);
		}
		if (profiles) {
			parts.push(`Profile: ${formatHardwareProfileLabel(profiles.active)}`);
		}
		if (hardware.chargeLimit?.supported) {
			parts.push(
				hardware.chargeLimit.enabled
					? `Charge Cap: ${hardware.chargeLimit.threshold}%`
					: 'Charge Cap: Off'
			);
		}
		return `${hardware.deviceName}${parts.length > 0 ? ` · ${parts.join(' · ')}` : ''}`;
	});

	const tooltipText = $derived.by(() => {
		const hints = ['Click: Hardware Panel'];
		if ((profiles?.available.length ?? 0) > 1) hints.push('Middle-click: Profile');
		hints.push('Right-click: Menu');
		return `${summaryText} (${hints.join(' · ')})`;
	});

	function openHardwarePanel() {
		resolvedCtx?.emit('bar:toggle-panel', { id: 'battery', monitorKey });
	}

	function cyclePowerProfile() {
		if (!profiles || profiles.available.length < 2) return;
		const idx = profiles.available.indexOf(profiles.active);
		const next = profiles.available[(idx + 1) % profiles.available.length];
		if (next) void profiles.set(next);
	}

	const attachMiddleClick = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureClick || typeof widget?.add_controller !== 'function') return;
		const scope = new SignalScope();
		const gesture = new Gtk.GestureClick({ button: 2 });
		gesture.set_propagation_phase?.(Gtk.PropagationPhase?.CAPTURE ?? 1);
		scope.connect(gesture, 'pressed', (g: any) => {
			g.set_state?.(Gtk.EventSequenceState?.CLAIMED ?? 1);
			cyclePowerProfile();
		});
		widget.add_controller(gesture);
		scope.add(() => widget.remove_controller?.(gesture));
		return () => scope.dispose();
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!hardware) return [];
		const items: ContextMenuItem[] = [];

		if (profiles && profiles.available.length > 0) {
			items.push({ id: 'hdr-prof', label: 'Power Profile', section: true });
			for (const p of profiles.available) {
				items.push({
					id: `prof-${p}`,
					label: formatHardwareProfileLabel(p),
					icon: formatHardwareProfileIcon(p),
					checked: profiles.active === p,
					action: () => void profiles.set(p)
				});
			}
			items.push({ id: 'sep1', label: '', separator: true });
		}

		if (hardware.chargeLimit?.supported) {
			const cl = hardware.chargeLimit;
			if (cl.availableThresholds && cl.availableThresholds.length > 2) {
				items.push({ id: 'hdr-cl', label: 'Battery Charge Limit', section: true });
				for (const t of cl.availableThresholds) {
					items.push({
						id: `cl-${t}`,
						label: t >= 100 ? '100% Full Charge' : `${t}% Longevity Cap`,
						icon: 'battery_saver',
						checked: cl.threshold === t && (cl.enabled || t >= 100),
						action: () => void cl.set(t < 100, t)
					});
				}
			} else {
				items.push({
					id: 'charge-lim',
					label: cl.enabled ? `Disable ${cl.threshold}% Charge Cap` : 'Enable 80% Charge Cap',
					icon: 'battery_saver',
					checked: cl.enabled,
					action: () => void cl.set(!cl.enabled, cl.enabled ? 100 : 80)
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

		if (hardware.refresh) {
			items.push({
				id: 'refresh',
				label: 'Refresh Sensors',
				icon: 'refresh',
				action: () => void hardware.refresh?.()
			});
		}

		items.push({
			id: 'copy',
			label: 'Copy Hardware Telemetry',
			icon: 'content_copy',
			action: () => copyToClipboard(summaryText)
		});

		return items;
	});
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
		tooltip={tooltipText}
		{@attach contextMenuTrigger(() => ctxMenu)}
		{@attach attachMiddleClick}
		onclick={openHardwarePanel}
	>
		<ContextMenu label="Hardware controls and power profiles" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

		{#if orientation === 'vertical'}
			<box orientation="vertical" spacing={2} halign="center" valign="center">
				<MatIcon name={pillIcon} size={15} class={iconClass} />
				{#if pillText}
					<label class="shell-num">{pillText}</label>
				{/if}
			</box>
		{:else}
			<box spacing={4} valign="center">
				<MatIcon name={pillIcon} size={15} class={iconClass} />
				{#if pillText}
					<label class="shell-num">{pillText}</label>
				{/if}
			</box>
		{/if}
	</button>
{/if}
