<script lang="ts">
	import type { ModuleContext } from '#host';
	import { MatIcon, StatusPill, useCapability, type CapabilityHostLike } from '#ui';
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
		host?: CapabilityHostLike | null;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onTogglePanel?: () => boolean | void;
		onOpenPanel?: () => boolean | void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getScreenTimeContext());
	const providerCap = useCapability<ScreenTimeContract>(() => resolvedCtx, () => host, 'screen-time');
	const provider = $derived(providerCap.value);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);

	const isPaused = $derived(Boolean(provider?.paused));
	const totalLabel = $derived(formatDurationCompact(provider?.todayTotalSeconds ?? 0));
	const activeLabel = $derived(provider?.activeTarget?.label ?? null);
	const hasOverLimit = $derived(
		Boolean(provider?.dailyGoalExceeded || provider?.todayEntries.some((entry) => entry.overLimit))
	);

	const pillTooltip = $derived.by(() => {
		if (!provider) return 'Screen Time';
		if (isPaused) return `Screen Time: Paused · ${totalLabel} today`;
		if (hasOverLimit) {
			return `Screen Time: Limit reached · ${totalLabel} today${activeLabel ? ` (${activeLabel})` : ''}`;
		}
		return `Screen Time: ${totalLabel} today${activeLabel ? ` · Active: ${activeLabel}` : ''}`;
	});

	const ariaLabel = $derived(
		isPaused
			? `Screen Time paused, ${totalLabel} today`
			: hasOverLimit
				? `Screen Time limit reached, ${totalLabel} today`
				: `Screen Time, ${totalLabel} today`
	);
</script>

<StatusPill
	class={['st-pill', { paused: isPaused, 'over-limit': hasOverLimit && !isPaused }]}
	{active}
	{ariaLabel}
	tooltip={pillTooltip}
	onOpenPanel={delegateOpen ? () => void delegateOpen() : undefined}
>
	{#snippet popover(close)}
		<ScreenTimePanel ctx={resolvedCtx} {host} presentation="popover" onClose={close} onclose={close} />
	{/snippet}

	<box spacing={5} valign="center">
		<MatIcon name={isPaused ? 'pause_circle' : 'hourglass_top'} size={14} />
		{#if orientation !== 'vertical'}
			<label class="shell-num st-pill-time">{totalLabel}</label>
		{/if}
	</box>
</StatusPill>
