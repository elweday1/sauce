<script lang="ts">
	/**
	 * Uniform Displays Brightness Slider ControlTile (`src/modules/applets/displays/DisplaysTile.svelte`).
	 */
	import type { BrightnessContract } from '#modules/brightness/types';
	import type { CompositorContract } from '#modules/niri/types';
	import { animatePopover, setup } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import { ControlTile } from '#ui';
	import { getDisplaysContext, type DisplaysConfig } from './index.ts';
	import DisplaysPanel from './DisplaysPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<DisplaysConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<DisplaysConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDisplaysContext());
	const brightness = $derived<BrightnessContract | undefined>(
		resolvedCtx?.useOptional<BrightnessContract>('brightness') ?? host?.registry?.useOptional<BrightnessContract>('brightness')
	);
	const compositor = $derived<CompositorContract | undefined>(
		resolvedCtx?.useOptional<CompositorContract>('compositor') ?? host?.registry?.useOptional<CompositorContract>('compositor')
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

	const pct = $derived(Math.round(brightness?.primaryPercent ?? 0));
	const primaryDisplay = $derived(
		brightness?.displays.find((d) => d.kind === 'internal') ?? brightness?.displays[0] ?? null
	);
	const displayCount = $derived(
		Math.max(brightness?.displays.length ?? 0, compositor?.outputs.length ?? 0)
	);
	const icon = $derived(displayCount > 1 ? 'monitor' : 'brightness_6');
	const subtitle = $derived(
		!brightness ? 'Unavailable' : displayCount > 1 ? `${displayCount} Displays` : 'Display'
	);

	function setPrimary(val: number) {
		if (!brightness) return;
		if (primaryDisplay) {
			void brightness.setDisplay(primaryDisplay.id, val);
		} else {
			void brightness.adjustPrimary(val - brightness.primaryPercent);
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

{#if brightness}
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
				<DisplaysPanel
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
			title="Display"
			shortTitle={`${pct}%`}
			{subtitle}
			active={true}
			expanded={expanded || localPopOpen}
			actionTooltip="Displays & Brightness"
			tooltip={`${subtitle} · ${pct}% Brightness · Click for Displays & DDC/CI`}
			slider={{
				value: pct,
				min: 5,
				max: 100,
				step: 1,
				wheelStep: 5,
				valueLabel: `${pct}%`,
				oninput: setPrimary
			}}
			onAction={handleExpand}
			onExpand={handleExpand}
		/>
	</box>
{/if}
