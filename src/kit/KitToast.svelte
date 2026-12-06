<script lang="ts">
	/**
	 * Floating Overlay Undo / Status Toast (`src/kit/KitToast.svelte`).
	 * Mount inside an `<overlay>` (`type="overlay"`) with bottom-center gravity.
	 */
	import { isReducedMotion } from '#ui/motion';
	import KitButton from './KitButton.svelte';
	import KitIcon from './KitIcon.svelte';

	let {
		visible = false,
		message = '',
		icon = 'info',
		actionLabel,
		onAction,
		onDismiss
	}: {
		visible?: boolean;
		message?: string;
		icon?: string;
		actionLabel?: string;
		onAction?: () => void;
		onDismiss?: () => void;
	} = $props();
</script>

<box
	type="overlay"
	halign="center"
	valign="end"
	margin-bottom={18}
	can-target={visible}
>
	<revealer
		reveal-child={visible}
		transition-type="slide-up"
		transition-duration={isReducedMotion() ? 0 : 170}
	>
		<box class="kit-toast blur-r-pill" orientation="horizontal" spacing={10} valign="center">
			<KitIcon name={icon} size={17} />
			<label label={message} class="kit-row-title" xalign={0} ellipsize="end" max-width-chars={54} />
			{#if actionLabel && onAction}
				<KitButton
					size="sm"
					variant="primary"
					label={actionLabel}
					onclick={() => onAction()}
				/>
			{/if}
			{#if onDismiss}
				<KitButton
					size="sm"
					variant="ghost"
					icon="close"
					tooltip="Dismiss"
					onclick={() => onDismiss()}
				/>
			{/if}
		</box>
	</revealer>
</box>
