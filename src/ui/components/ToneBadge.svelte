<script lang="ts">
	/**
	 * Reusable Semantic Tone Icon Badge (`src/ui/components/ToneBadge.svelte`).
	 *
	 * Renders a circular icon badge whose color comes strictly from compiled
	 * semantic tokens (`--shell-info`, `--shell-secondary`, `--shell-success`,
	 * `--shell-warning`, `--shell-danger`) and `emphasis.semanticIcons`.
	 */
	import MatIcon from './Icon.svelte';

	let {
		icon,
		tone,
		active = false,
		filled = false,
		size = 34,
		iconSize = 17,
		class: className = ''
	}: {
		icon: string;
		tone?: 'info' | 'secondary' | 'success' | 'warning' | 'danger';
		active?: boolean;
		filled?: boolean;
		size?: number;
		iconSize?: number;
		class?: string;
	} = $props();

	const toneClass = $derived(tone ? `tone-${tone}` : '');
</script>

<box
	class={['tile-icon-circle', toneClass, className, { on: active }]}
	width-request={size}
	height-request={size}
	hexpand={false}
	vexpand={false}
	halign="center"
	valign="center"
>
	<MatIcon name={icon} size={iconSize} filled={filled || active} center />
</box>
