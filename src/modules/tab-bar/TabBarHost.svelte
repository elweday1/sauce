<script lang="ts">
	import type { ModuleContext } from '#host';
	import { getSharedWmBusClient, type WmColumnInfo } from '#ui';
	import ColumnTabBar from './ColumnTabBar.svelte';
	import type { AudioContract, WindowThumbsContract } from './deps.types.ts';
	import { parseTabBarConfig } from './tab-helpers.ts';

	let {
		ctx,
		config = undefined
	}: {
		ctx?: ModuleContext;
		config?: Record<string, unknown>;
	} = $props();

	let capRevision = $state(0);

	$effect(() => {
		if (!ctx?.on) return;
		const bump = () => {
			capRevision += 1;
		};
		const offEn = ctx.on('host:module-enabled', bump);
		const offDis = ctx.on('host:module-disabled', bump);
		const offRel = ctx.on('host:module-reloaded', bump);
		const offStart = ctx.on('host:started', bump);
		return () => {
			offEn();
			offDis();
			offRel();
			offStart();
		};
	});

	const wm = $derived(getSharedWmBusClient(ctx));
	const audio = $derived.by(() => {
		void capRevision;
		return ctx?.useOptional<AudioContract>('audio') ?? null;
	});
	const thumbs = $derived.by(() => {
		void capRevision;
		return ctx?.useOptional<WindowThumbsContract>('window-thumbs') ?? null;
	});
	const cfg = $derived(
		parseTabBarConfig(config ?? (ctx?.config as Record<string, unknown> | undefined))
	);

	const visibleColumns = $derived.by<readonly WmColumnInfo[]>(() => {
		if (!cfg.enabled || !wm || !wm.supportsContainerChrome) return [];
		return wm.columns.filter((col) => {
			if (col.isFullscreenColumn || !col.isTabbed || col.tabs.length === 0) {
				return false;
			}
			if (cfg.hideWhenSingleTab && col.tabs.length <= 1) {
				return false;
			}
			return true;
		});
	});
</script>

{#if wm}
	{#each visibleColumns as col (col.columnId)}
		<ColumnTabBar
			{col}
			{wm}
			{cfg}
			{audio}
			{thumbs}
		/>
	{/each}
{/if}
