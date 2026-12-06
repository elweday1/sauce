<script lang="ts">
	/**
	 * Native Libadwaita Action Preference Row (`src/ui/components/SettingRow.svelte`).
	 *
	 * Wraps `<adw-actionrow>` with a leading `.m3-pref-icon-well` icon badge and trailing
	 * suffix control slot.
	 */
	import type { Snippet } from 'svelte';
	import Icon from './Icon.svelte';

	let {
		title,
		description = '',
		icon = '',
		disabled = false,
		class: className = '',
		children
	}: {
		title: string;
		description?: string;
		icon?: string;
		disabled?: boolean;
		class?: string;
		children: Snippet;
	} = $props();
</script>

<adw-actionrow class={className} {title} subtitle={description} sensitive={!disabled}>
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

	<box type="suffix" spacing={8} valign="center">
		{@render children()}
	</box>
</adw-actionrow>
