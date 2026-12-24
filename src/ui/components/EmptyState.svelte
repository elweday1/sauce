<script lang="ts">
	/**
	 * Reusable Centered Empty / Loading / Unavailable State (`src/ui/components/EmptyState.svelte`).
	 */
	import type { Snippet } from 'svelte';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import MatIcon from './Icon.svelte';

	let {
		icon = '',
		iconSize = 24,
		iconClass = 'shell-muted',
		title,
		subtitle = '',
		maxWidthChars = 34,
		margin = 16,
		spacing = 6,
		class: className = '',
		action,
		children
	}: {
		icon?: string;
		iconSize?: number;
		iconClass?: string;
		title: string;
		subtitle?: string;
		maxWidthChars?: number;
		margin?: number;
		spacing?: number;
		class?: string;
		action?: Snippet;
		children?: Snippet;
	} = $props();
	const emptySkin = $derived(resolveSlot('ui.emptyState'));
</script>

{#if emptySkin}
	{@render emptySkin({ icon, iconSize, iconClass, title, subtitle, maxWidthChars, margin, spacing, class: className, action, children })}
{:else}
<box
	class={['shell-empty-state', className]}
	orientation="vertical"
	{spacing}
	halign="center"
	valign="center"
	{margin}
>
	{#if icon}
		<MatIcon name={icon} size={iconSize} class={iconClass} />
	{/if}
	<label class="shell-empty-title" halign="center" wrap max-width-chars={maxWidthChars}>{title}</label>
	{#if subtitle}
		<label class="shell-pop-sub" halign="center" wrap max-width-chars={maxWidthChars}>{subtitle}</label>
	{/if}
	{#if children}
		{@render children()}
	{/if}
	{#if action}
		<box margin-top={4} halign="center">
			{@render action()}
		</box>
	{/if}
</box>
{/if}

<style>
	.shell-empty-title {
		font-weight: 600;
		font-size: var(--shell-text-md);
		color: var(--shell-fg);
	}
</style>
