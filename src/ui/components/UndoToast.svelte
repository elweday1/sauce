<script lang="ts">
	/**
	 * Accessible Undo Toast Card (`src/ui/UndoToast.svelte`).
	 *
	 * - Live screen-reader announcement via `announce()` whenever shown or updated.
	 * - Optional `Undo` (or custom) action button with immediate spoken confirmation.
	 * - GPU-accelerated horizontal swipe-to-dismiss (`swipeToDismiss` via `Gsk.Transform`).
	 * - Escape key dismissal + explicit accessible dismiss button (`aria-label="Dismiss"`).
	 */
	import {
		animateMount,
		announce,
		getGI,
		safeRemoveController,
		setup,
		SignalScope,
		swipeToDismiss,
		type AnnouncementPriority
	} from '#gtk';
	import MatIcon from './Icon.svelte';
	import type { UndoToastLevel } from '../lib/types.ts';

	let {
		id = 0,
		title,
		body = '',
		level = 'info',
		icon = '',
		actionLabel = 'Undo',
		swipeEnabled = true,
		showDismiss = true,
		priority,
		onUndo,
		onAction,
		onDismiss
	}: {
		id?: string | number;
		title: string;
		body?: string;
		level?: UndoToastLevel;
		icon?: string;
		actionLabel?: string;
		swipeEnabled?: boolean;
		showDismiss?: boolean;
		priority?: AnnouncementPriority;
		onUndo?: () => void;
		onAction?: () => void;
		onDismiss?: () => void;
	} = $props();

	let toastWidget: any = null;
	let lastAnnouncedKey = '';

	const resolvedIcon = $derived(
		icon ||
			(level === 'error' || level === 'danger'
				? 'error'
				: level === 'warn'
					? 'warning'
					: level === 'success'
						? 'check_circle'
						: 'info')
	);
	const actionHandler = $derived(onUndo ?? onAction);
	const isUrgent = $derived(level === 'error' || level === 'danger');
	const resolvedPriority = $derived<AnnouncementPriority>(
		priority ?? (isUrgent ? 'high' : 'medium')
	);
	const announcementText = $derived(body ? `${title}. ${body}` : title);

	function handleUndo() {
		if (toastWidget) {
			announce(toastWidget, `${actionLabel} activated`, 'medium');
		}
		actionHandler?.();
	}

	function handleDismiss() {
		onDismiss?.();
	}

	const attachToast = setup((widget: any) => {
		toastWidget = widget;
		const scope = new SignalScope();
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');

		if (Gtk?.EventControllerKey && Gdk && typeof widget.add_controller === 'function') {
			const keyCtrl = new Gtk.EventControllerKey();
			scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number) => {
				if (keyval === Gdk.KEY_Escape && onDismiss) {
					handleDismiss();
					return true;
				}
				return false;
			});
			widget.add_controller(keyCtrl);
			scope.add(() => safeRemoveController(widget, keyCtrl));
		}

		// Announce immediately once widget is ready
		const key = `${id}|${announcementText}`;
		if (announcementText && key !== lastAnnouncedKey) {
			lastAnnouncedKey = key;
			announce(widget, announcementText, resolvedPriority);
		}

		return () => {
			scope.dispose();
			if (toastWidget === widget) toastWidget = null;
		};
	});

	$effect(() => {
		const key = `${id}|${announcementText}`;
		if (toastWidget && announcementText && key !== lastAnnouncedKey) {
			lastAnnouncedKey = key;
			announce(toastWidget, announcementText, resolvedPriority);
		}
	});
</script>

<box
	{@attach attachToast}
	{@attach animateMount({ fromClass: 'shell-toast-enter', once: true, stiffness: 360, damping: 28 })}
	{@attach swipeToDismiss({
		direction: 'both',
		threshold: 72,
		enabled: () => swipeEnabled && Boolean(onDismiss),
		onDismiss: () => handleDismiss()
	})}
	class="shell-toast shell-undo-toast blur-target blur-r-16 {level}"
	spacing={10}
	valign="center"
	accessible-role={isUrgent ? 'alert' : 'status'}
	aria-label={announcementText}
>
	<box
		class="toast-icon-badge {level}"
		width-request={28}
		height-request={28}
		hexpand={false}
		vexpand={false}
		halign="start"
		valign="center"
	>
		<box hexpand vexpand halign="center" valign="center">
			<MatIcon
				name={resolvedIcon}
				size={16}
				class={level === 'error' || level === 'danger'
					? 'shell-danger-icon'
					: level === 'warn'
						? 'shell-warn-icon'
						: level === 'success'
							? 'shell-good-icon'
							: 'shell-primary-icon'}
			/>
		</box>
	</box>

	<box orientation="vertical" spacing={1} hexpand valign="center">
		<label xalign={0} class="toast-title" ellipsize="end" max-width-chars={36}>{title}</label>
		{#if body}
			<label xalign={0} class="toast-body shell-muted" ellipsize="end" max-width-chars={44}>{body}</label>
		{/if}
	</box>

	{#if actionHandler}
		<button
			class="shell-chip sm on"
			valign="center"
			focusable
			aria-label={actionLabel}
			onclick={handleUndo}
		>
			<box spacing={4} valign="center">
				<MatIcon name="undo" size={14} />
				<label>{actionLabel}</label>
			</box>
		</button>
	{/if}

	{#if showDismiss && onDismiss}
		<button
			class="shell-icon-btn sm shell-toast-dismiss"
			valign="center"
			focusable
			aria-label="Dismiss"
			tooltip="Dismiss"
			onclick={handleDismiss}
		>
			<MatIcon name="close" size={14} />
		</button>
	{/if}
</box>

<style>
	.shell-undo-toast {
		min-width: 240px;
	}

	button.shell-toast-dismiss {
		min-width: 28px;
		min-height: 28px;
		background-color: transparent;
		border-color: transparent;
	}

	button.shell-toast-dismiss:hover {
		background-color: var(--shell-tint-2);
	}
</style>
