<script lang="ts">
	import { MatIcon } from '#ui';

	let {
		name,
		type = 'prefix',
		size = 34,
		iconSize,
		class: className = 'm3-pref-icon-well'
	}: {
		name: string;
		type?: 'prefix' | 'suffix' | null;
		size?: number;
		iconSize?: number;
		class?: string;
	} = $props();
</script>

<box
	type={type ?? undefined}
	class={className}
	hexpand={false}
	vexpand={false}
	width-request={size}
	height-request={size}
	valign="center"
	halign="center"
>
	<MatIcon {name} size={iconSize ?? Math.round(size / 2)} center />
</box>
