<script lang="ts">
	import type { ModuleContext } from '#host';
	import { MatIcon } from '#ui';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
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
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onTogglePanel?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBrowserContext());
	const browser = $derived<BrowserContract | undefined>(
		resolvedCtx?.useOptional<BrowserContract>('browser') ??
			host?.registry?.useOptional<BrowserContract>('browser')
	);
	const externalToggle = $derived(onTogglePanel ?? onOpenPanel);

	let popOpen = $state(false);
	let popoverWidget: any = null;
	const isExpanded = $derived(active || popOpen);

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
		if (totalKnown > 0) {
			return Math.max(0, Math.min(1, recvKnown / totalKnown));
		}
		const withFrac = activeDownloads.filter((d) => d.progress !== null);
		if (withFrac.length === 0) return null;
		const sum = withFrac.reduce((acc, d) => acc + (d.progress ?? 0), 0);
		return Math.max(0, Math.min(1, sum / withFrac.length));
	});

	const allPaused = $derived(
		activeDownloads.length > 0 && activeDownloads.every((d) => d.paused)
	);

	const totalSpeedBps = $derived(
		activeDownloads.reduce((acc, d) => acc + (d.paused ? 0 : d.speedBps), 0)
	);

	const pillLabel = $derived.by(() => {
		if (aggregateProgress !== null) {
			const pct = Math.round(aggregateProgress * 100);
			return activeDownloads.length > 1 ? `${activeDownloads.length} · ${pct}%` : `${pct}%`;
		}
		return `${activeDownloads.length}`;
	});

	const ariaLabel = $derived.by(() => {
		const count = activeDownloads.length;
		if (count === 0) return 'Browser downloads';
		const pctPart =
			aggregateProgress !== null ? `, ${Math.round(aggregateProgress * 100)}%` : '';
		const speedPart = totalSpeedBps > 0 ? `, ${formatBytesCompact(totalSpeedBps)}/s` : '';
		const statePart = allPaused ? ', paused' : '';
		return `${count} active browser download${count === 1 ? '' : 's'}${pctPart}${speedPart}${statePart}`;
	});

	const tooltipText = $derived.by(() => {
		if (activeDownloads.length === 0) return 'Browser Downloads';
		const names = activeDownloads
			.slice(0, 3)
			.map((d) => d.basename)
			.join(', ');
		const extra = activeDownloads.length > 3 ? ` +${activeDownloads.length - 3}` : '';
		const speed = totalSpeedBps > 0 ? ` (${formatBytesCompact(totalSpeedBps)}/s)` : '';
		return `${names}${extra}${speed}`;
	});

	function closePopover(): void {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	function handleClick(): void {
		if (externalToggle) {
			externalToggle();
			return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else popOpen = true;
	}

	$effect(() => {
		if (activeDownloads.length === 0 && popOpen) {
			closePopover();
		}
	});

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

{#if activeDownloads.length > 0}
	<button
		class="shell-pill bdown-pill"
		class:active={isExpanded}
		class:paused={allPaused}
		valign="center"
		focusable
		aria-label={ariaLabel}
		aria-expanded={isExpanded}
		aria-haspopup={true}
		tooltip={tooltipText}
		onclick={handleClick}
	>
		{#if popOpen && !externalToggle}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<BrowserDownloadsPanel
					ctx={resolvedCtx}
					{host}
					presentation="popover"
					onClose={closePopover}
				/>
			</popover>
		{/if}

		{#if orientation === 'vertical'}
			<box orientation="vertical" spacing={2} halign="center" valign="center">
				<MatIcon
					name={allPaused ? 'pause_circle' : 'downloading'}
					size={15}
					class={allPaused ? 'shell-warn-icon' : 'shell-primary-icon bdown-pill-pulse'}
				/>
				<label class="shell-num bdown-pill-pct">{pillLabel}</label>
			</box>
		{:else}
			<box orientation="vertical" spacing={2} valign="center">
				<box spacing={5} valign="center">
					<MatIcon
						name={allPaused ? 'pause_circle' : 'downloading'}
						size={15}
						class={allPaused ? 'shell-warn-icon' : 'shell-primary-icon bdown-pill-pulse'}
					/>
					<label class="shell-num bdown-pill-pct">{pillLabel}</label>
				</box>
				{#if aggregateProgress !== null}
					<progressbar
						class="shell-progress bdown-pill-bar"
						class:paused={allPaused}
						fraction={aggregateProgress}
					/>
				{/if}
			</box>
		{/if}
	</button>
{/if}
