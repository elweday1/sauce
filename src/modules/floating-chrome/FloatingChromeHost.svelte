<script lang="ts">
	import type { ModuleContext } from '#host';
	import { getSharedWmBusClient } from '#ui';
	import FloatingWindowChrome from './FloatingWindowChrome.svelte';
	import {
		isEligibleFloatingWindow,
		parseFloatingChromeConfig,
		type FloatingWindowLike
	} from './helpers.ts';

	let {
		ctx,
		config = undefined
	}: {
		ctx?: ModuleContext;
		config?: Record<string, unknown>;
	} = $props();

	const wm = $derived(getSharedWmBusClient(ctx));
	const cfg = $derived(
		parseFloatingChromeConfig(config ?? (ctx?.config as Record<string, unknown> | undefined))
	);

	const floatingWindows = $derived.by<readonly FloatingWindowLike[]>(() => {
		if (!cfg.enabled || !wm || !wm.supportsContainerChrome) return [];
		if (!cfg.showControls && !cfg.showResizeGrip) return [];
		return (wm.windows as readonly FloatingWindowLike[]).filter(isEligibleFloatingWindow);
	});
</script>

{#if wm}
	{#each floatingWindows as win (win.id)}
		<FloatingWindowChrome {win} {wm} {cfg} />
	{/each}
{/if}
