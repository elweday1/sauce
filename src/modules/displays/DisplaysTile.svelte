<script lang="ts">
	/**
	 * Uniform Displays Brightness Slider ControlTile (`src/modules/applets/displays/DisplaysTile.svelte`).
	 */
	import { useConfigRev } from './config-rev.svelte.ts';
	import type { BrightnessContract } from './deps.types.ts';
	import type { CompositorContract } from './deps.types.ts';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, getSharedWmBusClient } from '#ui';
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
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<DisplaysConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDisplaysContext());
	const brightness = $derived<BrightnessContract | undefined>(
		resolvedCtx?.useOptional<BrightnessContract>('brightness') ?? host?.registry?.useOptional<BrightnessContract>('brightness')
	);
	const compositor = $derived<CompositorContract | undefined>(
		getSharedWmBusClient(resolvedCtx) as unknown as CompositorContract | undefined
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);
	const cfgRev = useConfigRev(() => resolvedCtx);
	const wheelStep = $derived.by(() => {
		void cfgRev.value;
		return Math.max(1, Math.min(20, Math.round(config?.stepPercent ?? resolvedCtx?.config?.stepPercent ?? 5)));
	});

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

	const pct = $derived(Math.round(brightness?.primaryPercent ?? 0));
	const primaryDisplay = $derived(
		brightness?.displays.find((d) => d.kind === 'internal') ?? brightness?.displays[0] ?? null
	);
	const displayCount = $derived(
		Math.max(brightness?.displays.length ?? 0, compositor?.outputs.length ?? 0)
	);
	const icon = $derived(brightness ? brightnessIcon(pct) : 'monitor');
	const subtitle = $derived(
		displayCount > 1 ? `${displayCount} Displays` : (primaryDisplay?.name || 'Display')
	);
	const hasAnyDisplayControl = $derived(Boolean(brightness || (compositor?.outputs.length ?? 0) > 0));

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

	function closePopover() {
		if (popoverWidget) popoverWidget.popdown?.();
		localPopOpen = false;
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

{#if hasAnyDisplayControl}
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
					active={localPopOpen}
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			{rowSpan}
			{icon}
			iconFilled={brightness ? pct > 25 : displayCount > 0}
			title="Display"
			shortTitle={brightness ? `${pct}%` : subtitle}
			{subtitle}
			active={true}
			expanded={expanded || localPopOpen}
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
			onAction={handleExpand}
			onExpand={handleExpand}
		/>
	</box>
{/if}
