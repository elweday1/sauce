<script lang="ts">
	import { swipeToDismiss } from 'svelte-gjs/gestures';
	import { MatIcon } from '../shell/index.js';
	import { toast } from '../services/toast.svelte.ts';

	let { monitor }: { monitor: unknown } = $props();

	const t = $derived(toast.current);
</script>

{#if t}
	<window
		class="shell-toast-window"
		namespace="shell-toast"
		layer="overlay"
		anchor="top"
		layer-margin-top={24}
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
	>
		<box class="toast-window-pad">
			<button
				class="toast-pill blur-target blur-r-16 {t.level}"
				{@attach swipeToDismiss({ direction: 'both', threshold: 72, onDismiss: () => toast.dismiss() })}
				onclick={() => toast.dismiss()}
			>
				<box spacing={10} valign="center">
					<box
						class="toast-icon-badge {t.level}"
						width-request={28}
						height-request={28}
						hexpand={false}
						vexpand={false}
						halign="start"
						valign="center"
					>
						<box hexpand vexpand halign="center" valign="center">
							<MatIcon name={t.icon} size={16} />
						</box>
					</box>
					<box orientation="vertical" spacing={1} valign="center">
						<label xalign={0} class="toast-title">{t.title}</label>
						{#if t.body}
							<label xalign={0} class="toast-body">{t.body}</label>
						{/if}
					</box>
				</box>
			</button>
		</box>
	</window>
{/if}