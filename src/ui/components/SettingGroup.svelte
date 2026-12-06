<script lang="ts">
	/**
	 * Native Libadwaita Preference Group (`src/ui/components/SettingGroup.svelte`).
	 *
	 * Wraps `<adw-preferencesgroup>` with optional header suffix snippet so every Settings
	 * section shares native icon wells, spacing, row dividers, and active theme tokens.
	 */
	import type { Snippet } from 'svelte';

	let {
		title = '',
		description = '',
		class: className = '',
		headerAction,
		children
	}: {
		title?: string;
		description?: string;
		class?: string;
		headerAction?: Snippet;
		children: Snippet;
	} = $props();
</script>

<adw-preferencesgroup class={className} {title} {description}>
	{#if headerAction}
		<box type="header-suffix" valign="center" spacing={6}>
			{@render headerAction()}
		</box>
	{/if}
	{@render children()}
</adw-preferencesgroup>
