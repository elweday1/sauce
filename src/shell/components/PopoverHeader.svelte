<script lang="ts">
	/**
	 * Reusable aligned Popover / Detail Page Header with optional Back button, icon badge,
	 * title, subtitle, and right-aligned action snippet.
	 */
	import type { Snippet } from 'svelte';
	import MatIcon from '../../components/MatIcon.svelte';

	let {
		title,
		subtitle = '',
		icon = '',
		showBack = false,
		onback,
		actions
	}: {
		title: string;
		subtitle?: string;
		icon?: string;
		showBack?: boolean;
		onback?: () => void;
		actions?: Snippet;
	} = $props();
</script>

<centerbox>
	<box type="start" spacing={10} valign="center">
		{#if showBack}
			<button
				class="dms-icon-btn sm"
				width-request={34}
				height-request={34}
				hexpand={false}
				vexpand={false}
				valign="center"
				tooltip="Back"
				onclick={() => onback?.()}
			>
				<MatIcon name="arrow_back" size={16} />
			</button>
		{:else if icon}
			<box
				class="cc-icon-badge"
				width-request={34}
				height-request={34}
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="center"
			>
				<box hexpand vexpand halign="center" valign="center">
					<MatIcon name={icon} size={16} />
				</box>
			</box>
		{/if}
		<box orientation="vertical" spacing={1}>
			<label xalign={0} class="dms-pop-title">{title}</label>
			{#if subtitle}
				<label xalign={0} class="dms-pop-sub dms-num">{subtitle}</label>
			{/if}
		</box>
	</box>
	{#if actions}
		<box type="end" spacing={5} valign="center">
			{@render actions()}
		</box>
	{/if}
</centerbox>
