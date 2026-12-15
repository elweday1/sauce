<script lang="ts">
	/**
	 * Reusable Settings Pane Status Banner (`src/modules/xdg/StatusBanner.svelte`).
	 *
	 * Uses shared `.shell-confirm-banner` primitives and theme tokens so error, warning,
	 * success, and info notices stay legible across Glass, Paper, Ink, and Slate (dark & light).
	 */
	import { MatIcon } from '#ui';

	export interface PaneStatus {
		readonly tone: 'info' | 'success' | 'warn' | 'danger';
		readonly text: string;
		readonly detail?: string;
	}

	let {
		status = null,
		actionLabel = '',
		onaction,
		ondismiss
	}: {
		status: PaneStatus | null;
		actionLabel?: string;
		onaction?: () => void;
		ondismiss?: () => void;
	} = $props();

	const toneClass = $derived(
		status?.tone === 'danger'
			? ' tone-danger'
			: status?.tone === 'warn'
				? ' tone-warn'
				: ''
	);

	const iconName = $derived(
		status?.tone === 'danger'
			? 'error'
			: status?.tone === 'warn'
				? 'warning'
				: status?.tone === 'success'
					? 'check_circle'
					: 'info'
	);

	const iconClass = $derived(
		status?.tone === 'danger'
			? 'shell-danger-icon'
			: status?.tone === 'warn'
				? 'shell-warn-icon'
				: status?.tone === 'success'
					? 'shell-good-icon'
					: 'shell-primary-icon'
	);
</script>

{#if status}
	<box class={`shell-confirm-banner${toneClass}`} spacing={10} valign="center" hexpand>
		<MatIcon name={iconName} size={16} class={iconClass} />
		<box orientation="vertical" spacing={2} hexpand valign="center">
			<label class="shell-confirm-title" label={status.text} xalign={0} wrap />
			{#if status.detail}
				<label class="shell-confirm-msg" label={status.detail} xalign={0} wrap />
			{/if}
		</box>
		{#if actionLabel && onaction}
			<button class="shell-confirm-btn" focusable valign="center" aria-label={actionLabel} onclick={onaction}>
				<label label={actionLabel} />
			</button>
		{/if}
		{#if ondismiss}
			<button
				class="shell-confirm-btn"
				focusable
				valign="center"
				aria-label="Dismiss status message"
				onclick={ondismiss}
			>
				<MatIcon name="close" size={13} />
			</button>
		{/if}
	</box>
{/if}
