<script lang="ts">
	/**
	 * Accessible Popover / Detail Page Header (`src/ui/PopoverHeader.svelte`).
	 *
	 * - Back button exposes explicit `aria-label="Back"`.
	 * - Title renders with `accessible-role="heading"` and `aria-level={2}` for screen readers.
	 */
	import type { Snippet } from 'svelte';
	import MatIcon from './Icon.svelte';
	import { usePresentation } from '../lib/presentation.ts';

	let {
		title,
		subtitle = '',
		icon = '',
		showBack = false,
		onback,
		actions
	}: {
		title: string;
		subtitle?: string;
		icon?: string;
		showBack?: boolean;
		onback?: () => void;
		actions?: Snippet;
	} = $props();

	const presentation = usePresentation();
</script>

{#if presentation === 'settings'}
	{#if actions}
		<box class="shell-card compact shell-settings-pane-bar" spacing={10} valign="center" hexpand>
			{#if subtitle}
				<label xalign={0} class="shell-pop-sub shell-num" hexpand wrap>{subtitle}</label>
			{:else}
				<box hexpand />
			{/if}
			<box spacing={6} valign="center">
				{@render actions()}
			</box>
		</box>
	{/if}
{:else}
	<centerbox>
		<box type="start" spacing={10} valign="center">
			{#if showBack}
				<button
					class="shell-icon-btn sm"
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					valign="center"
					focusable
					aria-label="Back"
					tooltip="Back"
					onclick={() => onback?.()}
				>
					<MatIcon name="arrow_back" size={16} />
				</button>
			{:else if icon}
				<box
					class="cc-icon-badge"
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name={icon} size={16} />
					</box>
				</box>
			{/if}
			<box orientation="vertical" spacing={1}>
				<label
					xalign={0}
					class="shell-pop-title"
					accessible-role="heading"
					aria-level={2}
				>{title}</label>
				{#if subtitle}
					<label xalign={0} class="shell-pop-sub shell-num">{subtitle}</label>
				{/if}
			</box>
		</box>
		{#if actions}
			<box type="end" spacing={5} valign="center">
				{@render actions()}
			</box>
		{/if}
	</centerbox>
{/if}
