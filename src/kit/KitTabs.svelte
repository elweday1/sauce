<script lang="ts" generics="V extends string = string">
	/**
	 * Horizontal Tab Strip & Vertical Sidebar Navigation List (`src/kit/KitTabs.svelte`).
	 */
	import { rovingTabIndex } from '#ui/a11y';
	import KitIcon from './KitIcon.svelte';
	import type { KitTabItem } from './types.ts';

	let {
		items,
		value = $bindable(),
		orientation = 'horizontal',
		class: className = '',
		onchange
	}: {
		items: Array<KitTabItem<V>>;
		value: V;
		orientation?: 'horizontal' | 'vertical';
		class?: string;
		onchange?: (next: V) => void;
	} = $props();

	function select(id: V): void {
		if (value === id) return;
		value = id;
		onchange?.(id);
	}
</script>

<box
	orientation={orientation}
	spacing={orientation === 'vertical' ? 4 : 3}
	class="{orientation === 'vertical' ? 'kit-nav-list' : 'kit-tabs'} {className}"
	accessible-role="tablist"
	{@attach rovingTabIndex({ orientation, wrap: true })}
>
	{#each items as item (item.id)}
		{@const active = item.id === value}
		<button
			class={orientation === 'vertical' ? 'kit-nav-item' : 'kit-tab-btn'}
			class:active
			cursor="pointer"
			hexpand={orientation === 'vertical'}
			accessible-role="tab"
			aria-selected={active}
			aria-label={item.label}
			onclick={() => select(item.id)}
		>
			<box orientation="horizontal" spacing={8} valign="center" hexpand={orientation === 'vertical'}>
				{#if item.icon}
					<KitIcon name={item.icon} size={orientation === 'vertical' ? 17 : 15} filled={active} />
				{/if}
				<box orientation="vertical" spacing={1} hexpand={orientation === 'vertical'}>
					<label
						label={item.label}
						xalign={orientation === 'vertical' ? 0 : 0.5}
						hexpand={orientation === 'vertical'}
						ellipsize="end"
					/>
					{#if item.description && orientation === 'vertical'}
						<label label={item.description} class="kit-row-subtitle" xalign={0} ellipsize="end" />
					{/if}
				</box>
				{#if item.badge != null && item.badge !== ''}
					<box class="kit-badge {active ? 'accent' : ''}" valign="center">
						<label label={String(item.badge)} class="kit-mono" />
					</box>
				{/if}
			</box>
		</button>
	{/each}
</box>
