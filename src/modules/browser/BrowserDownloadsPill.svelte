<script lang="ts">
	import type { ModuleContext } from '#host';
	import { MatIcon, StatusPill, useCapability, type CapabilityHostLike } from '#ui';
	import BrowserDownloadsPanel from './BrowserDownloadsPanel.svelte';
	import { getBrowserContext } from './index.ts';
	import { formatBytesCompact } from './provider.svelte.ts';
	import type { BrowserContract } from './types.ts';

	let {
		ctx,
		host,
		active = false,
		orientation = 'horizontal',
		onTogglePanel,
		onOpenPanel
	}: {
		ctx?: ModuleContext<any> | null;
		host?: CapabilityHostLike | null;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onTogglePanel?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBrowserContext());
	const browserCap = useCapability<BrowserContract>(() => resolvedCtx, () => host, 'browser');
	const browser = $derived(browserCap.value);
	const externalToggle = $derived(onTogglePanel ?? onOpenPanel);

	let popOpen = $state(false);
	const activeDownloads = $derived(browser?.activeDownloads ?? []);

	const aggregateProgress = $derived.by<number | null>(() => {
		if (activeDownloads.length === 0) return null;
		let totalKnown = 0;
		let recvKnown = 0;
		for (const d of activeDownloads) {
			if (d.totalBytes > 0) {
				totalKnown += d.totalBytes;
				recvKnown += Math.min(d.bytesReceived, d.totalBytes);
			}
		}
		if (totalKnown > 0) return Math.max(0, Math.min(1, recvKnown / totalKnown));
		const withFrac = activeDownloads.filter((d) => d.progress !== null);
		if (withFrac.length === 0) return null;
		return Math.max(0, Math.min(1, withFrac.reduce((acc, d) => acc + (d.progress ?? 0), 0) / withFrac.length));
	});

	const allPaused = $derived(activeDownloads.length > 0 && activeDownloads.every((d) => d.paused));
	const totalSpeedBps = $derived(activeDownloads.reduce((acc, d) => acc + (d.paused ? 0 : d.speedBps), 0));

	const pillLabel = $derived(
		aggregateProgress !== null
			? `${activeDownloads.length > 1 ? `${activeDownloads.length} · ` : ''}${Math.round(aggregateProgress * 100)}%`
			: `${activeDownloads.length}`
	);

	const ariaLabel = $derived.by(() => {
		const count = activeDownloads.length;
		if (count === 0) return 'Browser downloads';
		const pctPart = aggregateProgress !== null ? `, ${Math.round(aggregateProgress * 100)}%` : '';
		const speedPart = totalSpeedBps > 0 ? `, ${formatBytesCompact(totalSpeedBps)}/s` : '';
		return `${count} active browser download${count === 1 ? '' : 's'}${pctPart}${speedPart}${allPaused ? ', paused' : ''}`;
	});

	const tooltipText = $derived.by(() => {
		if (activeDownloads.length === 0) return 'Browser Downloads';
		const names = activeDownloads.slice(0, 3).map((d) => d.basename).join(', ');
		const extra = activeDownloads.length > 3 ? ` +${activeDownloads.length - 3}` : '';
		const speed = totalSpeedBps > 0 ? ` (${formatBytesCompact(totalSpeedBps)}/s)` : '';
		return `${names}${extra}${speed}`;
	});

	$effect(() => {
		if (activeDownloads.length === 0 && popOpen) popOpen = false;
	});
</script>

{#if browser?.pip}
	<StatusPill
		class="bpip-pill"
		active
		ariaLabel={`Picture-in-picture${browser.pip.title ? `: ${browser.pip.title}` : ''}. Activate to exit.`}
		tooltip="Exit picture-in-picture"
		onclick={() => void browser?.pipToggle?.()}
	>
		<MatIcon name="picture_in_picture_alt" size={15} class="shell-primary-icon" />
	</StatusPill>
{:else if activeDownloads.length > 0}
	{@const dlIcon = allPaused ? 'pause_circle' : 'downloading'}
	{@const dlIconClass = allPaused ? 'shell-warn-icon' : 'shell-primary-icon bdown-pill-pulse'}
	<StatusPill
		bind:open={popOpen}
		class={['bdown-pill', { paused: allPaused }]}
		{active}
		{ariaLabel}
		tooltip={tooltipText}
		onOpenPanel={externalToggle}
	>
		{#snippet popover(close)}
			<BrowserDownloadsPanel ctx={resolvedCtx} {host} presentation="popover" onClose={close} />
		{/snippet}

		{#if orientation === 'vertical'}
			<box orientation="vertical" spacing={2} halign="center" valign="center">
				<MatIcon name={dlIcon} size={15} class={dlIconClass} />
				<label class="shell-num bdown-pill-pct">{pillLabel}</label>
			</box>
		{:else}
			<box orientation="vertical" spacing={2} valign="center">
				<box spacing={5} valign="center">
					<MatIcon name={dlIcon} size={15} class={dlIconClass} />
					<label class="shell-num bdown-pill-pct">{pillLabel}</label>
				</box>
				{#if aggregateProgress !== null}
					<progressbar class="shell-progress bdown-pill-bar" class:paused={allPaused} fraction={aggregateProgress} />
				{/if}
			</box>
		{/if}
	</StatusPill>
{/if}
