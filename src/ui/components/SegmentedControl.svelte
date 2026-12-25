<script lang="ts">
	/**
	 * Accessible Material 3 Recessed Segmented Control (`src/ui/SegmentedControl.svelte`).
	 *
	 * - Uses `rovingTabIndex({ orientation: 'horizontal', wrap: true })` for RTL-aware arrow-key
	 *   navigation across tabs with a single Tab stop.
	 * - Renders a GPU-accelerated `Gsk` dual-spring elastic squash-and-stretch pill behind the
	 *   active tab (`elasticTabIndicator`), with 0.0% idle CPU once settled.
	 * - Sets WAI-ARIA `accessible-role="tab-list"` on the container and `accessible-role="tab"` +
	 *   `aria-selected` on each button.
	 */
	import { rovingTabIndex } from '../lib/a11y.ts';
	import { elasticTabIndicator } from '../lib/motion.ts';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import MatIcon from './Icon.svelte';
	import SurfaceFrame from './SurfaceFrame.svelte';
	import type { SegmentOption } from '../lib/types.ts';

	export type { SegmentOption };

	let {
		options = [],
		value = '',
		label = '',
		onchange
	}: {
		options: Array<SegmentOption<any>>;
		value?: string;
		label?: string;
		onchange?: (id: any) => void;
	} = $props();

	const activeIndex = $derived.by(() =>
		options.findIndex((opt) => Boolean(opt.active ?? (value !== '' && value === opt.id)))
	);
	const segmentedSkin = $derived(resolveSlot('ui.segmented'));
</script>

{#if segmentedSkin}
	{@render segmentedSkin({ options, value, activeIndex, label, onchange })}
{:else}
<SurfaceFrame class="shell-segmented-frame" hexpand={false} vexpand={false} valign="center">
<overlay
	type="child"
	class="shell-segmented shell-segmented-elastic"
	{@attach elasticTabIndicator({
		getIndex: () => activeIndex,
		getCount: () => options.length,
		gap: 3
	})}
>
	<grid
		type="overlay"
		class="shell-segmented-grid"
		column-homogeneous
		column-spacing={3}
		accessible-role="tab-list"
		aria-label={label || undefined}
		{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
	>
		{#each options as opt, idx (opt.id)}
			{@const selected = idx === activeIndex}
			<button
				col={idx}
				row={0}
				class="shell-seg-btn"
				class:on={selected}
				disabled={opt.disabled}
				role="tab"
				aria-selected={selected}
				aria-label={opt.label}
				aria-disabled={opt.disabled || undefined}
				onclick={() => onchange?.(opt.id)}
			>
				<box halign="center" spacing={5} valign="center">
					{#if opt.icon}
						<MatIcon name={opt.icon} size={14} />
					{/if}
					<label>{opt.label}</label>
				</box>
			</button>
		{/each}
	</grid>
</overlay>
</SurfaceFrame>
{/if}
