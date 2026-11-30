<script lang="ts">
	/**
	 * Reusable shell list row with:
	 * - Left-click primary action
	 * - Right-click anywhere -> frosted ContextMenu
	 * - Optional subtle inline `more_vert` button so context actions are discoverable via left-click too
	 */
	import type { Snippet } from 'svelte';
	import ContextMenu, { type ContextMenuApi, type ContextMenuItem } from './ContextMenu.svelte';
	import MatIcon from '../../components/MatIcon.svelte';

	let {
		selected = false,
		showMenuButton = true,
		rowClass = '',
		tooltip = '',
		menuItems = [],
		onclick,
		children
	}: {
		selected?: boolean;
		showMenuButton?: boolean;
		rowClass?: string;
		tooltip?: string;
		menuItems: ContextMenuItem[];
		onclick?: () => void;
		children: Snippet;
	} = $props();

	let ctxMenu: ContextMenuApi | null = null;
</script>

<box
	class="cc-entry-row {rowClass}"
	class:selected
	spacing={2}
	valign="center"
	{tooltip}
	onrightclick={() => {
		if (menuItems.length > 0) ctxMenu?.open();
	}}
>
	{#if !showMenuButton && menuItems.length > 0}
		<ContextMenu items={menuItems} onbind={(api) => (ctxMenu = api)} />
	{/if}
	<button class="dms-list-btn" hexpand onclick={() => onclick?.()}>
		{@render children()}
	</button>
	{#if showMenuButton && menuItems.length > 0}
		<button
			class="dms-micro-btn"
			valign="center"
			margin-end={4}
			tooltip="Actions (or right-click)"
			onclick={() => ctxMenu?.open()}
		>
			<ContextMenu items={menuItems} onbind={(api) => (ctxMenu = api)} />
			<MatIcon name="more_vert" size={15} class="dms-muted" />
		</button>
	{/if}
</box>
