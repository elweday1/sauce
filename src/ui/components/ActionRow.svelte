<script lang="ts">
	/**
	 * Accessible Reusable Shell List Action Row (`src/ui/ActionRow.svelte`).
	 *
	 * - Supports BOTH `selected` and `active` prop aliases (`selected || active`).
	 * - Uses semantic `<button>` with `aria-selected`, `aria-label`, and full keyboard focusability.
	 * - Pairs with lazy-mounted `ContextMenu` + touch `longPress` & right-click trigger helper.
	 */
	import type { Snippet } from 'svelte';
	import ContextMenu from './ContextMenu.svelte';
	import { contextMenuTrigger } from '../lib/context-menu-trigger.ts';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import MatIcon from './Icon.svelte';
	import type { ContextMenuApi, ContextMenuItem } from '../lib/types.ts';

	let {
		selected,
		active,
		showMenuButton = true,
		rowClass = '',
		label = '',
		tooltip = '',
		disabled = false,
		menuItems = [],
		onclick,
		children
	}: {
		selected?: boolean;
		active?: boolean;
		showMenuButton?: boolean;
		rowClass?: string;
		label?: string;
		tooltip?: string;
		disabled?: boolean;
		menuItems?: ContextMenuItem[];
		onclick?: () => void;
		children: Snippet;
	} = $props();

	let ctxMenu: ContextMenuApi | null = null;
	const hasSelectionState = $derived(selected !== undefined || active !== undefined);
	const isSelected = $derived(Boolean(selected || active));
	const hasMenu = $derived(menuItems.length > 0);
	const accessibleLabel = $derived(label || tooltip || undefined);
	const rowSkin = $derived(resolveSlot('ui.menuRow'));
</script>

{#if rowSkin}
	{@render rowSkin({ selected: isSelected, showMenuButton, rowClass, label, tooltip, disabled, menuItems, onclick, children })}
{:else}
<box
	class="cc-entry-row {rowClass}"
	class:selected={isSelected}
	spacing={2}
	valign="center"
	{tooltip}
	{@attach contextMenuTrigger(() => (hasMenu ? ctxMenu : null))}
>
	{#if !showMenuButton && hasMenu}
		<ContextMenu items={menuItems} onbind={(api) => (ctxMenu = api)} />
	{/if}
	<button
		class="shell-list-btn"
		hexpand
		focusable={!disabled}
		{disabled}
		role={hasSelectionState ? 'option' : 'button'}
		aria-selected={hasSelectionState ? isSelected : undefined}
		aria-label={accessibleLabel}
		aria-disabled={disabled || undefined}
		onclick={() => onclick?.()}
	>
		{@render children()}
	</button>
	{#if showMenuButton && hasMenu}
		<button
			class="shell-micro-btn"
			valign="center"
			margin-end={4}
			focusable={!disabled}
			{disabled}
			aria-label={label ? `More actions for ${label}` : 'More actions'}
			aria-haspopup={true}
			tooltip="Actions (or right-click)"
			onclick={() => ctxMenu?.open()}
		>
			<ContextMenu items={menuItems} onbind={(api) => (ctxMenu = api)} />
			<MatIcon name="more_vert" size={15} class="shell-muted" />
		</button>
	{/if}
</box>
{/if}
