<script lang="ts">
	/**
	 * View Header Renderer (`src/ui/components/PopoverHeader.svelte`).
	 *
	 * The single place a view header is drawn — popovers, CC inline drawers, subpages and the
	 * settings pane bar all render through here. Header content can be data (`actionItems`,
	 * `toggle`, published by the view as a `ViewHeader`) plus an optional host `actions`
	 * snippet for host-owned buttons (expand, close).
	 *
	 * - Back button exposes explicit `aria-label="Back"`.
	 * - Title renders with `accessible-role="heading"` and `aria-level={2}`.
	 */
	import type { Snippet } from 'svelte';
	import MatIcon from './Icon.svelte';
	import SurfaceButton from './SurfaceButton.svelte';
	import { usePresentation } from '../lib/presentation.ts';
	import type { Action, Toggle } from '../lib/glance.svelte.ts';

	let {
		title,
		subtitle = '',
		icon = '',
		showBack = false,
		onback,
		actionItems = [],
		toggle,
		compact = false,
		actions
	}: {
		title: string;
		subtitle?: string;
		icon?: string;
		showBack?: boolean;
		onback?: () => void;
		/** View actions as data (rendered as icon buttons). */
		actionItems?: readonly Action[];
		/** View master switch. */
		toggle?: Toggle;
		/** Dense variant for headers embedded inside another surface (e.g. CC drawer). */
		compact?: boolean;
		/** Host-owned trailing buttons (expand, close…). */
		actions?: Snippet;
	} = $props();

	const presentation = usePresentation();
	const btnSize = $derived(compact ? 28 : 34);
	const hasTrailing = $derived(actionItems.length > 0 || Boolean(toggle) || Boolean(actions));
</script>

{#snippet trailing()}
	{#each actionItems as action (action.id)}
		<SurfaceButton
			width={btnSize}
			height={btnSize}
			active={Boolean(action.active)}
			tone={action.tone}
			disabled={action.disabled}
			ariaLabel={action.label ?? action.id}
			tooltip={action.tooltip ?? action.label}
			onclick={action.run}
		>
			<MatIcon name={action.icon ?? 'more_horiz'} size={compact ? 14 : 15} class={action.busy ? 'shell-spin' : ''} />
		</SurfaceButton>
	{/each}
	{#if toggle}
		<switch
			active={toggle.on}
			sensitive={!toggle.disabled}
			valign="center"
			aria-label={toggle.label ?? (toggle.on ? `Turn ${title} off` : `Turn ${title} on`)}
			tooltip={toggle.label ?? (toggle.on ? `Turn ${title} off` : `Turn ${title} on`)}
			onstate-set={(_w: unknown, next: boolean) => {
				if (next !== toggle.on) toggle.set(next);
				return false;
			}}
		/>
	{/if}
	{@render actions?.()}
{/snippet}

{#if presentation === 'settings'}
	{#if hasTrailing}
		<box class="shell-card compact shell-settings-pane-bar" spacing={10} valign="center" hexpand>
			{#if subtitle}
				<label xalign={0} class="shell-pop-sub shell-num" hexpand wrap>{subtitle}</label>
			{:else}
				<box hexpand />
			{/if}
			<box spacing={6} valign="center">
				{@render trailing()}
			</box>
		</box>
	{/if}
{:else}
	<centerbox class={['shell-view-header', { compact }]} hexpand>
		<box type="start" spacing={compact ? 8 : 10} valign="center" halign="start">
			{#if showBack}
				<SurfaceButton width={btnSize} height={btnSize} ariaLabel="Back" tooltip="Back" onclick={() => onback?.()}>
					<MatIcon name="arrow_back" size={16} />
				</SurfaceButton>
			{:else if icon && compact}
				<MatIcon name={icon} size={16} class="cc-badge-icon" />
			{:else if icon}
				<box class="cc-icon-badge" width-request={34} height-request={34} hexpand={false} vexpand={false} halign="center" valign="center">
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name={icon} size={16} />
					</box>
				</box>
			{/if}
			<box orientation="vertical" spacing={1} valign="center">
				<label xalign={0} class={compact ? 'cc-inline-title' : 'shell-pop-title'} accessible-role="heading" aria-level={2} ellipsize="end">
					{title}
				</label>
				{#if subtitle}
					<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" max-width-chars={compact ? 28 : 36}>{subtitle}</label>
				{/if}
			</box>
		</box>
		{#if hasTrailing}
			<box type="end" spacing={compact ? 6 : 5} valign="center" halign="end">
				{@render trailing()}
			</box>
		{/if}
	</centerbox>
{/if}
