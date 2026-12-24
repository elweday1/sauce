<script lang="ts">
	/**
	 * Accessible Inline Status / Alert Banner (`src/ui/components/StatusBanner.svelte`).
	 */
	import type { Snippet } from 'svelte';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import MatIcon from './Icon.svelte';

	export type StatusBannerTone = 'info' | 'success' | 'warn' | 'error';

	let {
		message,
		title = '',
		tone = 'info',
		icon,
		dismissible,
		dismissLabel = 'Dismiss',
		ondismiss,
		maxWidthChars = 36,
		class: className = '',
		actions
	}: {
		message: string;
		title?: string;
		tone?: StatusBannerTone;
		icon?: string;
		dismissible?: boolean;
		dismissLabel?: string;
		ondismiss?: () => void;
		maxWidthChars?: number;
		class?: string;
		actions?: Snippet;
	} = $props();

	const DEFAULT_ICONS: Record<StatusBannerTone, string> = {
		info: 'info',
		success: 'check_circle',
		warn: 'warning',
		error: 'error_outline'
	};
	const ICON_CLASSES: Record<StatusBannerTone, string> = {
		info: 'shell-primary-icon',
		success: 'shell-good-icon',
		warn: 'shell-warn-icon',
		error: 'shell-danger-icon'
	};

	const resolvedIcon = $derived(icon ?? DEFAULT_ICONS[tone]);
	const resolvedIconClass = $derived(ICON_CLASSES[tone]);
	const canDismiss = $derived(dismissible ?? Boolean(ondismiss));
	const accessibleRole = $derived(tone === 'error' || tone === 'warn' ? 'alert' : 'status');
	const bannerSkin = $derived(resolveSlot('ui.banner'));
</script>

{#if bannerSkin}
	{@render bannerSkin({ message, title, tone, icon: resolvedIcon, dismissible: canDismiss, dismissLabel, ondismiss, maxWidthChars, class: className, actions })}
{:else}
<box
	class={['shell-card', 'compact', 'shell-status-banner', `tone-${tone}`, className]}
	spacing={8}
	valign="center"
	hexpand
	accessible-role={accessibleRole}
>
	<MatIcon name={resolvedIcon} size={16} class={resolvedIconClass} />
	<box orientation="vertical" spacing={1} hexpand valign="center">
		{#if title}
			<label xalign={0} class="shell-status-banner-title" wrap max-width-chars={maxWidthChars}>{title}</label>
		{/if}
		<label xalign={0} hexpand class="shell-pop-sub" wrap max-width-chars={maxWidthChars}>{message}</label>
	</box>
	{#if actions}
		<box spacing={4} valign="center">
			{@render actions()}
		</box>
	{/if}
	{#if canDismiss && ondismiss}
		<button
			class="shell-icon-btn sm"
			focusable
			aria-label={dismissLabel}
			tooltip={dismissLabel}
			onclick={ondismiss}
		>
			<MatIcon name="close" size={14} />
		</button>
	{/if}
</box>
{/if}

<style>
	.shell-status-banner-title {
		font-weight: 600;
		font-size: var(--shell-text-sm);
		color: var(--shell-fg);
	}
</style>
