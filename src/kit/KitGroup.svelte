<script lang="ts">
	/**
	 * Libadwaita PreferencesGroup-inspired section container (`src/kit/KitGroup.svelte`).
	 */
	import type { Snippet } from 'svelte';

	let {
		title,
		description,
		spacing = 2,
		class: className = '',
		headerSuffix,
		children
	}: {
		title?: string;
		description?: string;
		spacing?: number;
		class?: string;
		headerSuffix?: Snippet;
		children?: Snippet;
	} = $props();
</script>

<box orientation="vertical" spacing={6} class="kit-group {className}" hexpand={true}>
	{#if title || description || headerSuffix}
		<box orientation="horizontal" spacing={8} class="kit-group-header" hexpand={true}>
			<box orientation="vertical" spacing={2} hexpand={true}>
				{#if title}
					<label
						label={title}
						class="kit-group-title"
						xalign={0}
						hexpand={true}
						ellipsize="end"
					/>
				{/if}
				{#if description}
					<label
						label={description}
						class="kit-group-desc"
						xalign={0}
						hexpand={true}
						wrap={true}
					/>
				{/if}
			</box>
			{#if headerSuffix}
				{@render headerSuffix()}
			{/if}
		</box>
	{/if}

	<box orientation="vertical" {spacing} class="kit-group-card" hexpand={true}>
		{@render children?.()}
	</box>
</box>
