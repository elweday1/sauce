<script lang="ts">
	/**
	 * Uniform Displays Brightness Slider ControlTile (`src/modules/displays/DisplaysTile.svelte`).
	 */
	import type { BrightnessContract, CompositorContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import {
		ControlTile,
		getSharedWmBusClient,
		useCapability,
		useConfigRev,
		type CapabilityHostLike
	} from '#ui';
	import { brightnessIcon, getDisplaysContext, type DisplaysConfig } from './index.ts';
	import DisplaysPanel from './DisplaysPanel.svelte';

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
		ctx?: ModuleContext<DisplaysConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<DisplaysConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDisplaysContext());
	const brightnessCap = useCapability<BrightnessContract>(() => resolvedCtx, () => host, 'brightness');
	const brightness = $derived(brightnessCap.value);
	const compositor = $derived<CompositorContract | undefined>(
		getSharedWmBusClient(resolvedCtx) as unknown as CompositorContract | undefined
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);
	const cfgRev = useConfigRev(() => resolvedCtx);
	const wheelStep = $derived.by(() => {
		void cfgRev.value;
		return Math.max(1, Math.min(20, Math.round(config?.stepPercent ?? resolvedCtx?.config?.stepPercent ?? 5)));
	});

	const pct = $derived(Math.round(brightness?.primaryPercent ?? 0));
	const primaryDisplay = $derived(
		brightness?.displays.find((d) => d.kind === 'internal') ?? brightness?.displays[0] ?? null
	);
	const displayCount = $derived(Math.max(brightness?.displays.length ?? 0, compositor?.outputs.length ?? 0));
	const subtitle = $derived(displayCount > 1 ? `${displayCount} Displays` : primaryDisplay?.name || 'Display');
	const hasAnyDisplayControl = $derived(Boolean(brightness || (compositor?.outputs.length ?? 0) > 0));

	function setPrimary(val: number) {
		if (!brightness) return;
		if (primaryDisplay) void brightness.setDisplay(primaryDisplay.id, val);
		else void brightness.adjustPrimary(val - brightness.primaryPercent);
	}
</script>

{#if hasAnyDisplayControl}
	<ControlTile
		{span}
		{rowSpan}
		icon={brightness ? brightnessIcon(pct) : 'monitor'}
		tone="warning"
		iconFilled={brightness ? pct > 25 : displayCount > 0}
		title="Display"
		shortTitle={brightness ? `${pct}%` : subtitle}
		{subtitle}
		active={true}
		{expanded}
		actionTooltip="Displays & Brightness"
		tooltip={brightness
			? `${subtitle} · ${pct}% Brightness · Click for Displays & DDC/CI`
			: `${subtitle} · Click for Display Settings`}
		slider={brightness
			? {
					value: pct,
					min: primaryDisplay?.kind === 'ddc' ? 0 : 5,
					max: 100,
					step: 1,
					wheelStep,
					valueLabel: `${pct}%`,
					oninput: setPrimary
				}
			: undefined}
		onAction={externalExpand}
		onExpand={externalExpand}
	>
		{#snippet panel(close)}
			<DisplaysPanel ctx={resolvedCtx} {host} {config} presentation="popover" active onClose={close} />
		{/snippet}
	</ControlTile>
{/if}
