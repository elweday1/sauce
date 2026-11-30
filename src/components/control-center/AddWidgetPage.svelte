<script lang="ts">
	import { ccLayout } from '../../services/cc-layout.svelte.ts';
	import { MatIcon, PopoverHeader } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
</script>

<PopoverHeader
	title="Add Widget"
	subtitle="{ccLayout.availableToAdd.length} available to place on grid"
	showBack
	{onback}
/>

<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
	<box class="dms-card" orientation="vertical" spacing={4} valign="start">
		{#each ccLayout.availableToAdd as meta (meta.id)}
			<button
				class="dms-list-btn"
				onclick={() => {
					ccLayout.addWidget(meta.id);
					onback();
				}}
			>
				<centerbox>
					<box type="start" spacing={10} valign="center">
						<box class="cc-icon-badge" halign="center" valign="center">
							<MatIcon name={meta.icon} size={16} />
						</box>
						<box orientation="vertical" spacing={1}>
							<label xalign={0}>{meta.label}</label>
							<label xalign={0} class="dms-pop-sub dms-num">Default {meta.defaultSpan}/8 width</label>
						</box>
					</box>
					<box type="end" valign="center">
						<MatIcon name="add_circle" size={18} class="dms-primary-icon" />
					</box>
				</centerbox>
			</button>
		{/each}
		{#if ccLayout.availableToAdd.length === 0}
			<box orientation="vertical" spacing={6} halign="center" margin={24}>
				<MatIcon name="check_circle" size={28} class="dms-primary-icon" />
				<label class="dms-muted">All widgets are already on your grid</label>
			</box>
		{/if}
	</box>
</scrolledwindow>
