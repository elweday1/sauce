<script module lang="ts">
	export type { SegmentedOption } from './types.ts';
</script>

<script lang="ts" generics="T extends string | number">
	/**
	 * Themed Segmented Control (`src/kit/KitSegmented.svelte`).
	 */
	import { rovingTabIndex } from '#ui/a11y';
	import KitIcon from './KitIcon.svelte';
	import type { SegmentedOption } from './types.ts';

	let {
		options,
		value = $bindable(),
		disabled = false,
		class: className = '',
		onchange
	}: {
		options: Array<SegmentedOption<T>>;
		value: T;
		disabled?: boolean;
		class?: string;
		onchange?: (val: T) => void;
	} = $props();

	function select(next: T): void {
		if (disabled || next === value) return;
		value = next;
		onchange?.(next);
	}
</script>

<box
	orientation="horizontal"
	spacing={2}
	class="kit-segmented {className}"
	valign="center"
	accessible-role="radiogroup"
	{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
>
	{#each options as opt (String(opt.value))}
		{@const active = opt.value === value}
		<button
			class="kit-seg-btn"
			class:active
			sensitive={!disabled}
			cursor="pointer"
			hexpand={true}
			accessible-role="radio"
			aria-checked={active}
			onclick={() => select(opt.value)}
		>
			<box orientation="horizontal" spacing={5} halign="center" valign="center">
				{#if opt.icon}
					<KitIcon name={opt.icon} size={14} />
				{/if}
				<label label={opt.label} />
			</box>
		</button>
	{/each}
</box>
