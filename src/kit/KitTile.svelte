<script lang="ts">
	/**
	 * Control Center Bento Grid Tile (`src/kit/KitTile.svelte`).
	 *
	 * Supports GTK `<grid>` coordinates (`col`, `row`, `colspan`, `rowspan`), active accent
	 * states, optional split chevron drill-down drawer (`<revealer>`), and right-click `KitContextMenu`.
	 */
	import type { Snippet } from 'svelte';
	import { isReducedMotion } from '#ui/motion';
	import { ref } from '#ui/surface';
	import KitContextMenu from './KitContextMenu.svelte';
	import KitIcon from './KitIcon.svelte';
	import type { KitMenuItem } from './types.ts';

	let {
		title,
		subtitle,
		icon,
		active = false,
		expandable = false,
		expanded = $bindable(false),
		col,
		row,
		colspan = 1,
		rowspan = 1,
		menuItems = [],
		class: className = '',
		onclick,
		onexpand,
		children
	}: {
		title: string;
		subtitle?: string;
		icon: string;
		active?: boolean;
		expandable?: boolean;
		expanded?: boolean;
		col?: number;
		row?: number;
		colspan?: number;
		rowspan?: number;
		menuItems?: KitMenuItem[];
		class?: string;
		onclick?: () => void;
		onexpand?: (next: boolean) => void;
		children?: Snippet;
	} = $props();

	let tileRef: any = $state(null);

	function toggleExpand(): void {
		const next = !expanded;
		expanded = next;
		onexpand?.(next);
	}
</script>

<box
	{col}
	{row}
	{colspan}
	{rowspan}
	orientation="vertical"
	spacing={0}
	hexpand={true}
	class="kit-tile-shell {className}"
	{@attach ref((w) => (tileRef = w))}
>
	<box
		orientation="horizontal"
		spacing={0}
		hexpand={true}
		class="kit-tile"
		class:active
	>
		<button
			class="kit-tile-main"
			hexpand={true}
			cursor="pointer"
			aria-label={title}
			onclicked={() => onclick?.()}
		>
			<box orientation="horizontal" spacing={9} valign="center" hexpand={true}>
				<KitIcon name={icon} size={18} filled={active} />
				<box orientation="vertical" spacing={1} hexpand={true} valign="center">
					<label label={title} class="kit-tile-title" xalign={0} hexpand={true} ellipsize="end" />
					{#if subtitle}
						<label label={subtitle} class="kit-tile-sub" xalign={0} hexpand={true} ellipsize="end" />
					{/if}
				</box>
			</box>
		</button>

		{#if expandable}
			<button
				class="kit-tile-chevron"
				cursor="pointer"
				tooltip-text={expanded ? 'Collapse details' : 'Configure'}
				aria-label="{title} options"
				onclicked={toggleExpand}
			>
				<KitIcon name={expanded ? 'expand_less' : 'chevron_right'} size={17} />
			</button>
		{/if}
	</box>

	{#if expandable && children}
		<revealer
			reveal-child={expanded}
			transition-type="slide-down"
			transition-duration={isReducedMotion() ? 0 : 155}
		>
			<box orientation="vertical" spacing={8} class="kit-tile-drawer" hexpand={true}>
				{@render children()}
			</box>
		</revealer>
	{/if}

	{#if menuItems.length > 0}
		<KitContextMenu items={menuItems} targetWidget={tileRef} />
	{/if}
</box>
