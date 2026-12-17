<script lang="ts">
	import type { ModuleContext } from '#host';
	import { MatIcon } from '#ui';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { formatDurationCompact } from './analytics.ts';
	import { getScreenTimeContext } from './index.ts';
	import ScreenTimePanel from './ScreenTimePanel.svelte';
	import type { ScreenTimeContract, ScreenTimeModuleConfig } from './types.ts';

	let {
		ctx,
		host,
		active = false,
		orientation = 'horizontal',
		onTogglePanel,
		onOpenPanel
	}: {
		ctx?: ModuleContext<ScreenTimeModuleConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onTogglePanel?: () => boolean | void;
		onOpenPanel?: () => boolean | void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getScreenTimeContext());
	const provider = $derived<ScreenTimeContract | undefined>(
		resolvedCtx?.useOptional<ScreenTimeContract>('screen-time') ??
			host?.registry?.useOptional<ScreenTimeContract>('screen-time')
	);

	let popOpen = $state(false);
	let popoverWidget: any = null;

	const isPaused = $derived(Boolean(provider?.paused));
	const totalSeconds = $derived(provider?.todayTotalSeconds ?? 0);
	const totalLabel = $derived(formatDurationCompact(totalSeconds));
	const activeLabel = $derived(provider?.activeTarget?.label ?? null);
	const hasOverLimit = $derived(
		Boolean(provider?.dailyGoalExceeded || provider?.todayEntries.some((entry) => entry.overLimit))
	);

	const pillTooltip = $derived.by(() => {
		if (!provider) return 'Screen Time';
		if (isPaused) return `Screen Time: Paused · ${totalLabel} today`;
		if (hasOverLimit) {
			return activeLabel
				? `Screen Time: Limit reached · ${totalLabel} today (${activeLabel})`
				: `Screen Time: Limit reached · ${totalLabel} today`;
		}
		if (activeLabel) return `Screen Time: ${totalLabel} today · Active: ${activeLabel}`;
		return `Screen Time: ${totalLabel} today`;
	});

	const ariaLabel = $derived.by(() => {
		if (isPaused) return `Screen Time paused, ${totalLabel} today`;
		if (hasOverLimit) return `Screen Time limit reached, ${totalLabel} today`;
		return `Screen Time, ${totalLabel} today`;
	});

	function handleClick(): void {
		const delegate = onTogglePanel ?? onOpenPanel;
		if (delegate) {
			const handled = delegate();
			if (handled !== false) return;
		}
		popOpen = !popOpen;
	}

	function closePopover(): void {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

<box class="st-pill-wrap" valign="center">
	{#if popOpen}
		<popover
			{@attach animatePopover()}
			{@attach attachPopover}
			autohide={true}
			class="shell-popover"
			position="bottom"
			has-arrow={false}
			onclosed={() => (popOpen = false)}
		>
			<ScreenTimePanel
				ctx={resolvedCtx}
				{host}
				presentation="popover"
				onClose={closePopover}
				onclose={closePopover}
			/>
		</popover>
	{/if}

	<button
		class="shell-pill st-pill"
		class:active={active || popOpen}
		class:paused={isPaused}
		class:over-limit={hasOverLimit && !isPaused}
		valign="center"
		focusable
		aria-label={ariaLabel}
		aria-expanded={Boolean(active || popOpen)}
		aria-haspopup={true}
		tooltip={pillTooltip}
		onclick={handleClick}
	>
		<box spacing={5} valign="center">
			<MatIcon name={isPaused ? 'pause_circle' : 'hourglass_top'} size={14} />
			{#if orientation !== 'vertical'}
				<label class="shell-num st-pill-time">{totalLabel}</label>
			{/if}
		</box>
	</button>
</box>
