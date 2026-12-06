<script lang="ts">
	/**
	 * Native Libadwaita Expandable Preference Row (`src/ui/components/SettingExpanderRow.svelte`).
	 *
	 * Wraps `<adw-expanderrow>` with a leading `.m3-pref-icon-well` icon badge so advanced
	 * or fine-grained settings stay collapsed until needed.
	 */
	import type { Snippet } from 'svelte';
	import Icon from './Icon.svelte';

	let {
		title,
		description = '',
		icon = '',
		expanded = false,
		class: className = '',
		children
	}: {
		title: string;
		description?: string;
		icon?: string;
		expanded?: boolean;
		class?: string;
		children: Snippet;
	} = $props();
</script>

<adw-expanderrow class={className} {title} subtitle={description} {expanded}>
	{#if icon}
		<box
			type="prefix"
			class="m3-pref-icon-well"
			hexpand={false}
			vexpand={false}
			width-request={34}
			height-request={34}
			valign="center"
			halign="center"
		>
			<Icon name={icon} size={17} center />
		</box>
	{/if}
	{@render children()}
</adw-expanderrow>
