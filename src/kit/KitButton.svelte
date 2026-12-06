<script lang="ts">
	/**
	 * Themed Button / Action Pill (`src/kit/KitButton.svelte`).
	 * Resets Adwaita stock shadows/gradients and binds strictly to `--shell-*` OKLCH tokens.
	 */
	import type { Snippet } from 'svelte';
	import { ref } from '#ui/surface';
	import KitIcon from './KitIcon.svelte';

	let {
		label,
		icon,
		iconEnd,
		variant = 'default',
		size = 'md',
		active = false,
		disabled = false,
		tooltip,
		type,
		class: className = '',
		onclick,
		onWidgetRef,
		children
	}: {
		label?: string;
		icon?: string;
		iconEnd?: string;
		variant?: 'default' | 'primary' | 'ghost' | 'danger';
		size?: 'sm' | 'md';
		active?: boolean;
		disabled?: boolean;
		tooltip?: string;
		type?: 'start' | 'center' | 'end' | 'child' | 'overlay' | 'label';
		class?: string;
		onclick?: () => void;
		onWidgetRef?: (w: any | null) => void;
		children?: Snippet;
	} = $props();
</script>

<button
	{type}
	class="kit-button {variant} {size} {className}"
	class:active
	sensitive={!disabled}
	tooltip-text={tooltip}
	cursor="pointer"
	valign="center"
	{@attach ref((w) => onWidgetRef?.(w))}
	onclicked={() => {
		if (!disabled) onclick?.();
	}}
>
	{#if children}
		{@render children()}
	{:else}
		<box orientation="horizontal" spacing={6} halign="center" valign="center">
			{#if icon}
				<KitIcon name={icon} size={size === 'sm' ? 14 : 16} />
			{/if}
			{#if label != null && label !== ''}
				<label {label} />
			{/if}
			{#if iconEnd}
				<KitIcon name={iconEnd} size={size === 'sm' ? 14 : 16} />
			{/if}
		</box>
	{/if}
</button>
