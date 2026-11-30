<script lang="ts">
	/**
	 * Reusable Material-3-inspired recessed Segmented Control pill bar.
	 * Replaces ad-hoc tab/filter/profile switcher clusters across all popovers.
	 */
	import MatIcon from '../../components/MatIcon.svelte';

	export interface SegmentOption<T extends string = string> {
		id: T;
		label: string;
		icon?: string;
		active?: boolean;
	}

	let {
		options = [],
		value = '',
		onchange
	}: {
		options: Array<SegmentOption<any>>;
		value?: string;
		onchange?: (id: any) => void;
	} = $props();
</script>

<grid class="dms-segmented" column-homogeneous column-spacing={3}>
	{#each options as opt, idx (opt.id)}
		<button
			col={idx}
			row={0}
			class="dms-seg-btn"
			class:on={opt.active ?? (value !== '' && value === opt.id)}
			onclick={() => onchange?.(opt.id)}
		>
			<box halign="center" spacing={5} valign="center">
				{#if opt.icon}
					<MatIcon name={opt.icon} size={14} />
				{/if}
				<label>{opt.label}</label>
			</box>
		</button>
	{/each}
</grid>
