<script lang="ts">
	/**
	 * Uniform Night Light Quick-Toggle ControlTile
	 * (`src/modules/applets/night-light/NightLightTile.svelte`).
	 */
	import type { NightLightContract } from '#modules/gamma/types';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getNightLightContext, type NightLightTileConfig } from './index.ts';

	let {
		ctx,
		host,
		span = 1,
		expanded = false
	}: {
		ctx?: ModuleContext<NightLightTileConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<NightLightTileConfig>;
		span?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getNightLightContext());
	const nl = $derived<NightLightContract | undefined>(
		resolvedCtx?.useOptional<NightLightContract>('night-light') ?? host?.registry?.useOptional<NightLightContract>('night-light')
	);
</script>

{#if nl}
	<ControlTile
		{span}
		icon="nightlight"
		iconFilled={nl.enabled}
		title="Night Light"
		shortTitle="Night"
		subtitle={nl.enabled ? `${nl.kelvin}K` : 'Off'}
		active={nl.enabled}
		{expanded}
		tooltip={nl.enabled
			? `Night Light: ${nl.kelvin}K · Right-click for Displays`
			: 'Night Light: Off · Click to enable · Right-click for Displays'}
		actionTooltip={nl.enabled ? 'Disable Night Light' : 'Enable Night Light'}
		onAction={() => void nl.setEnabled(!nl.enabled)}
		onExpand={() => resolvedCtx?.emit('cc:subpage', 'displays')}
	/>
{/if}
