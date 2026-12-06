<script lang="ts">
	/**
	 * Native Libadwaita Switch Preference Row (`src/ui/components/SettingSwitchRow.svelte`).
	 *
	 * Wraps `<adw-switchrow>` with a leading `.m3-pref-icon-well` icon badge.
	 */
	import Icon from './Icon.svelte';

	let {
		title,
		description = '',
		icon = '',
		active = false,
		disabled = false,
		class: className = '',
		onchange
	}: {
		title: string;
		description?: string;
		icon?: string;
		active?: boolean;
		disabled?: boolean;
		class?: string;
		onchange?: (next: boolean) => void;
	} = $props();
</script>

<adw-switchrow
	class={className}
	{title}
	subtitle={description}
	{active}
	sensitive={!disabled}
	onchange={(next: boolean) => {
		if (next !== active) onchange?.(Boolean(next));
	}}
>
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
</adw-switchrow>
