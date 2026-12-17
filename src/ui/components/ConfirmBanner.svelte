<script lang="ts">
	/**
	 * Inline Confirmation Banner (`src/ui/components/ConfirmBanner.svelte`).
	 *
	 * Non-blocking, keyboard-accessible inline confirmation bar for actions that may discard
	 * unsaved changes or perform destructive operations.
	 */
	import Icon from './Icon.svelte';

	let {
		title,
		message = '',
		tone = 'warn',
		confirmLabel = 'Confirm',
		secondaryLabel = '',
		cancelLabel = 'Cancel',
		busy = false,
		onconfirm,
		onsecondary,
		oncancel
	}: {
		title: string;
		message?: string;
		tone?: 'info' | 'warn' | 'danger';
		confirmLabel?: string;
		secondaryLabel?: string;
		cancelLabel?: string;
		busy?: boolean;
		onconfirm: () => void;
		onsecondary?: () => void;
		oncancel: () => void;
	} = $props();

	const iconName = $derived(tone === 'danger' ? 'warning' : tone === 'warn' ? 'info' : 'help');
</script>

<box class="shell-confirm-banner tone-{tone}" orientation="vertical" spacing={8} hexpand>
	<box spacing={8} valign="center" hexpand>
		<Icon name={iconName} size={16} />
		<box orientation="vertical" spacing={2} hexpand>
			<label class="shell-confirm-title" label={title} xalign={0} wrap />
			{#if message}
				<label class="shell-confirm-msg" label={message} xalign={0} wrap />
			{/if}
		</box>
	</box>

	<box spacing={6} halign="end" valign="center">
		<button class="shell-confirm-btn" focusable disabled={busy} aria-label={cancelLabel} onclick={oncancel}>
			<label label={cancelLabel} />
		</button>
		{#if secondaryLabel && onsecondary}
			<button class="shell-confirm-btn" focusable disabled={busy} aria-label={secondaryLabel} onclick={onsecondary}>
				<label label={secondaryLabel} />
			</button>
		{/if}
		<button class="shell-confirm-btn primary" focusable disabled={busy} aria-label={confirmLabel} onclick={onconfirm}>
			<label label={confirmLabel} />
		</button>
	</box>
</box>
