<script lang="ts">
	import { splitKeycaps } from './keybind-helpers.ts';

	let { combo, keyPrefix = 'cap' }: { combo: string; keyPrefix?: string } = $props();
	const caps = $derived(splitKeycaps(combo));
</script>

<box spacing={4} valign="center">
	{#each caps as cap, idx (`${keyPrefix}-${cap}-${idx}`)}
		{#if idx > 0}
			<label label="+" class="m3-keycap-plus" />
		{/if}
		<label label={cap} class="m3-keycap" />
	{/each}
</box>
