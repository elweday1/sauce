<script lang="ts">
	/**
	 * Edge-Strip Layout Wrapper (`src/ui/components/EdgeStripHost.svelte`).
	 *
	 * Thin horizontal band / centerbox layout hosted inside the unified `LayerSurface`.
	 * All Wayland layer-shell properties, user overrides, input-region sync, and geometry
	 * publishing are owned by `LayerSurface.svelte`.
	 */
	import { setup } from '../lib/surface.ts';
	import { blurTarget } from '../lib/theme.ts';
	import { type EdgeStripItem } from '../lib/edge-strip.ts';
	import type { LayerSpec } from '../lib/layers.svelte.ts';
	import LayerSurface from './LayerSurface.svelte';

	let {
		id = undefined,
		namespace,
		inputScope = namespace,
		title,
		windowClass = '',
		monitor = null,
		layer = 'top',
		anchor = ['bottom', 'left', 'right'],
		exclusivity = 'ignore',
		keymode = 'none',
		marginTop = 0,
		marginBottom = 0,
		marginLeft = 0,
		marginRight = 0,
		height = 64,
		spacing = 8,
		surfaceMode = 'islands',
		visible = true,
		items = [],
		onWindowBind
	}: {
		id?: string;
		namespace: string;
		inputScope?: string;
		title?: string;
		windowClass?: string;
		monitor?: any;
		layer?: 'background' | 'bottom' | 'top' | 'overlay';
		anchor?: Array<'top' | 'bottom' | 'left' | 'right'>;
		exclusivity?: 'normal' | 'ignore' | 'exclusive' | number;
		keymode?: 'none' | 'on-demand' | 'exclusive';
		marginTop?: number;
		marginBottom?: number;
		marginLeft?: number;
		marginRight?: number;
		height?: number;
		spacing?: number;
		surfaceMode?: 'islands' | 'continuous';
		visible?: boolean;
		items: readonly EdgeStripItem[];
		onWindowBind?: (win: any | null) => void;
	} = $props();

	const layerId = $derived(id ?? inputScope);
	const isContinuous = $derived(surfaceMode === 'continuous');
	const noopAttach = () => () => {};
	const nextWidgets = new Set<any>();
	let extraInputWidgets = $state.raw<any[]>([]);

	const centeredBands = $derived.by(() => {
		const spacerIndices: number[] = [];
		items.forEach((item, idx) => {
			if (item.spacer) spacerIndices.push(idx);
		});
		if (spacerIndices.length !== 2) return null;
		const [first, second] = spacerIndices;
		return {
			start: items.slice(0, first),
			center: items.slice(first + 1, second),
			end: items.slice(second + 1)
		};
	});

	function flushWidgets(): void {
		extraInputWidgets = [...nextWidgets];
	}

	const attachItem = setup((widget: any) => {
		nextWidgets.add(widget);
		queueMicrotask(flushWidgets);
		return () => {
			nextWidgets.delete(widget);
			queueMicrotask(flushWidgets);
		};
	});

	const layerDefaults = $derived<Partial<LayerSpec>>({
		layer,
		anchor,
		margin: { top: marginTop, right: marginRight, bottom: marginBottom, left: marginLeft },
		exclusivity: exclusivity === 'exclusive' ? height : exclusivity,
		keymode,
		inputMode: 'children',
		outerSize: height
	});
</script>

{#snippet renderItem(item: EdgeStripItem, rowValign: 'start' | 'center' | 'end')}
	{#if item.spacer}
		<box class="edge-strip-spacer" hexpand />
	{:else}
		<box
			class={['edge-strip-item', item.class]}
			{@attach isContinuous || item.passthrough ? noopAttach : attachItem}
			{@attach !isContinuous && item.glass ? blurTarget('pill') : noopAttach}
			orientation="horizontal"
			overflow="visible"
			spacing={item.members ? (item.innerSpacing ?? 0) : 0}
			width-request={item.width}
			height-request={item.height}
			valign={item.valign ?? rowValign}
		>
			{#if item.members}
				{#each item.members as member (member.id)}
					{@render member.snippet?.(member.id)}
				{/each}
			{:else}
				{@render item.snippet?.(item.id)}
			{/if}
		</box>
	{/if}
{/snippet}

<LayerSurface
	id={layerId}
	{namespace}
	{title}
	windowClass={['edge-strip-host', windowClass]}
	{monitor}
	{visible}
	{inputScope}
	geometryScope={inputScope}
	publishGeometry={true}
	defaults={layerDefaults}
	{extraInputWidgets}
	{onWindowBind}
>
	{#snippet children(spec)}
		{@const isTopAnchored = spec.anchor.includes('top') && !spec.anchor.includes('bottom')}
		{@const rowValign = isContinuous ? 'center' : isTopAnchored ? 'start' : 'end'}
		{@const resolvedHeight = spec.outerSize ?? height}
		{@const rowClassList = isContinuous ? ['edge-strip-row', 'edge-strip-continuous', 'blur-target'] : ['edge-strip-row']}
		{#if centeredBands}
			<centerbox
				class={rowClassList}
				{@attach isContinuous ? attachItem : noopAttach}
				{@attach isContinuous ? blurTarget('bar') : noopAttach}
				orientation="horizontal"
				overflow="visible"
				hexpand
				height-request={resolvedHeight}
				margin-bottom={isContinuous && isTopAnchored ? 28 : 0}
				valign={isTopAnchored ? 'start' : 'end'}
			>
				<box type="start" orientation="horizontal" {spacing} valign="center" halign="start">
					{#each centeredBands.start as item (item.id)}
						{@render renderItem(item, rowValign)}
					{/each}
				</box>
				<box type="center" orientation="horizontal" {spacing} valign="center" halign="center">
					{#each centeredBands.center as item (item.id)}
						{@render renderItem(item, rowValign)}
					{/each}
				</box>
				<box type="end" orientation="horizontal" {spacing} valign="center" halign="end">
					{#each centeredBands.end as item (item.id)}
						{@render renderItem(item, rowValign)}
					{/each}
				</box>
			</centerbox>
		{:else}
			<box
				class={rowClassList}
				{@attach isContinuous ? attachItem : noopAttach}
				{@attach isContinuous ? blurTarget('bar') : noopAttach}
				orientation="horizontal"
				{spacing}
				hexpand
				height-request={resolvedHeight}
				valign={isTopAnchored ? 'start' : 'end'}
			>
				{#each items as item (item.id)}
					{@render renderItem(item, rowValign)}
				{/each}
			</box>
		{/if}
	{/snippet}
</LayerSurface>
