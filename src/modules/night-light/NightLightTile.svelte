<script lang="ts">
	/**
	 * Unified Night Light Quick-Toggle ControlTile (`src/modules/night-light/NightLightTile.svelte`).
	 * Directly bound to the module-local Night Light provider with capability registry fallback.
	 */
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getNightLightContext, getNightLightProvider } from './index.svelte.ts';
	import type { NightLightContract, NightLightScheduleMode } from './types.ts';

	let {
		ctx,
		host,
		span = 1,
		expanded = false,
		onOpenSubpage
	}: {
		ctx?: ModuleContext | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Record<string, unknown>;
		span?: number;
		expanded?: boolean;
		onOpenSubpage?: (target?: string) => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getNightLightContext());
	const nl = $derived<NightLightContract | undefined>(
		getNightLightProvider() ??
			resolvedCtx?.useOptional<NightLightContract>('night-light') ??
			host?.registry?.useOptional<NightLightContract>('night-light')
	);

	function formatScheduleMode(mode: NightLightScheduleMode): string {
		if (mode === 'sunset') return 'Sunset';
		if (mode === 'custom') return 'Custom';
		return 'Manual';
	}

	function openDisplays() {
		if (onOpenSubpage) {
			onOpenSubpage('displays');
		} else {
			resolvedCtx?.emit('cc:subpage', 'displays');
		}
	}

	const scheduleLabel = $derived(nl ? formatScheduleMode(nl.scheduleMode) : 'Manual');
	const subtitle = $derived.by(() => {
		if (!nl || !nl.enabled) return 'Off';
		if (span >= 4) {
			return nl.hdrConflict ? 'HDR limited' : scheduleLabel;
		}
		return `${nl.kelvin}K`;
	});

	const tooltip = $derived.by(() => {
		if (!nl) return 'Night Light';
		if (!nl.enabled) {
			if (span === 1) return 'Night Light: Off · Click to enable · Right-click for Displays';
			if (span === 2) return 'Night Light: Off · Click for Displays · Right-click to enable';
			return 'Night Light: Off · Click icon to enable · Click card for Displays';
		}
		const hdrNote = nl.hdrConflict ? ' · HDR active (gamma limited)' : '';
		if (span === 1) {
			return `Night Light: ${nl.kelvin}K${hdrNote} · Click to turn off · Scroll to adjust · Right-click for Displays`;
		}
		if (span === 2) {
			return `Night Light: ${nl.kelvin}K${hdrNote} · Click for Displays · Right-click to turn off · Scroll to adjust`;
		}
		return `Night Light: ${nl.kelvin}K (${scheduleLabel})${hdrNote} · Click for Displays`;
	});
</script>

{#if nl}
	<ControlTile
		{span}
		icon="nightlight"
		iconFilled={nl.enabled}
		iconClass={nl.enabled && nl.hdrConflict ? 'shell-warn-icon' : ''}
		title="Night Light"
		shortTitle={nl.enabled ? `${nl.kelvin}K` : 'Night'}
		{subtitle}
		active={nl.enabled}
		{expanded}
		{tooltip}
		actionTooltip={nl.enabled ? 'Disable Night Light' : 'Enable Night Light'}
		slider={nl.enabled
			? {
					value: nl.kelvin,
					min: 1800,
					max: 6500,
					step: 100,
					wheelStep: 200,
					valueLabel: `${nl.kelvin}K`,
					oninput: (k: number) => void nl.setKelvin(Math.round(k))
				}
			: null}
		onAction={() => void nl.setEnabled(!nl.enabled)}
		onExpand={openDisplays}
	/>
{/if}
