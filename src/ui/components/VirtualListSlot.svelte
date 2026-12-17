<script module lang="ts">
	import type { Snippet } from 'svelte';

	/**
	 * Reactive cell backing a single recycled `Gtk.ListItem` slot.
	 * Mutated in place by `VirtualList` on `bindRow` without destroying/recreating row widgets.
	 */
	export class VirtualListSlotState<T> {
		item = $state.raw<T | undefined>(undefined);
		index = $state.raw<number>(-1);
		bound = $state.raw<boolean>(false);
		row = $state.raw<Snippet<[T, number]>>();

		constructor(row: Snippet<[T, number]>) {
			this.row = row;
		}
	}
</script>

<script lang="ts" generics="T">
	let {
		slot
	}: {
		slot: VirtualListSlotState<T>;
	} = $props();
</script>

{#if slot.bound && slot.index >= 0 && slot.row}
	{@render slot.row(slot.item as T, slot.index)}
{/if}
