<script lang="ts">
	/**
	 * Top-Bar Notification Bell Pill (`src/modules/notifications/NotificationsPill.svelte`).
	 */
	import { announce } from '#ui/a11y';
	import type { ModuleContext } from '#host';
	import { MatIcon, StatusPill, type ContextMenuItem } from '#ui';
	import NotificationsPanel from './NotificationsPanel.svelte';
	import { formatRemainingMs, getFocusModeMeta, msUntilTomorrowMorning, notifStore } from './state.svelte.ts';

	let {
		ctx,
		active = false,
		orientation = 'horizontal',
		onOpenPanel,
		onTogglePanel,
		onClosePanel
	}: {
		ctx?: ModuleContext;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onOpenPanel?: (subpage?: string) => void;
		onTogglePanel?: (subpage?: string) => void;
		onClosePanel?: () => void;
	} = $props();

	const hasSharedPopover = $derived(Boolean(onTogglePanel || onOpenPanel));
	const notifs = $derived(notifStore.getNotifications(ctx));

	let pillWidget: any = null;
	let popOpen = $state(false);

	const unreadCount = $derived(notifs?.unreadCount ?? 0);
	const totalCount = $derived(notifs?.items.length ?? 0);
	const dnd = $derived(Boolean(notifs?.dnd));
	const focusMode = $derived(notifs?.focusMode ?? 'none');
	const focusMeta = $derived(getFocusModeMeta(focusMode));
	const privacyMask = $derived(Boolean(notifs?.privacyMask));
	const dndRemaining = $derived(formatRemainingMs(notifs?.dndUntilMs ?? null));
	const isSilenced = $derived(dnd || focusMode !== 'none');
	const badgeText = $derived(unreadCount > 99 ? '99+' : String(unreadCount));
	const isIconOnly = $derived(unreadCount === 0);

	const pillIcon = $derived(
		focusMode === 'presentation'
			? 'notifications_paused'
			: focusMode !== 'none' && focusMode !== 'dnd'
				? focusMeta.icon
				: dnd || focusMode === 'dnd'
					? 'notifications_off'
					: unreadCount > 0
						? 'notifications_active'
						: 'notifications'
	);

	const pillAriaLabel = $derived.by(() => {
		const parts = ['Notifications'];
		if (focusMode !== 'none') parts.push(`${focusMeta.label} focus mode active`);
		else if (dnd) parts.push(dndRemaining ? `Do Not Disturb, ${dndRemaining}` : 'Do Not Disturb active');
		parts.push(unreadCount > 0 ? `${unreadCount} unread` : totalCount > 0 ? `${totalCount} total` : 'none');
		return parts.join(', ');
	});

	const pillTooltip = $derived(
		isSilenced
			? `${focusMode !== 'none' ? focusMeta.label : 'Do Not Disturb'}${dndRemaining ? ` (${dndRemaining})` : ''} · Middle-click: Toggle DND · Right-click: Menu`
			: `Notifications (${unreadCount > 0 ? `${unreadCount} unread` : totalCount}) · Middle-click: DND · Right-click: Menu`
	);

	function toggleDndQuick(): void {
		if (!notifs) return;
		const next = !dnd;
		void notifs.setDnd(next);
		if (!next && focusMode === 'dnd') void notifs.setFocusMode?.('none');
		announce(pillWidget, `Do Not Disturb ${next ? 'enabled' : 'disabled'}`, 'medium');
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Do Not Disturb', section: true },
		{
			id: 'dnd-off',
			label: 'Off',
			icon: 'notifications_active',
			checked: !isSilenced,
			action: () => {
				void notifs?.setFocusMode?.('none');
				void notifs?.setDnd(false);
			}
		},
		{ id: 'dnd-15m', label: 'For 15 minutes', icon: 'timer', action: () => void notifs?.setDnd(true, 15 * 60_000) },
		{ id: 'dnd-1h', label: 'For 1 hour', icon: 'schedule', action: () => void notifs?.setDnd(true, 60 * 60_000) },
		{
			id: 'dnd-tomorrow',
			label: 'Until tomorrow, 8:00 AM',
			icon: 'bedtime',
			action: () => void notifs?.setDnd(true, msUntilTomorrowMorning(8))
		},
		{ id: 'dnd-indef', label: 'Until turned off', icon: 'do_not_disturb_on', action: () => void notifs?.setDnd(true) },
		{ id: 'sep1', label: '', separator: true },
		...(notifs?.setPrivacyMask
			? [
					{
						id: 'privacy',
						label: privacyMask ? 'Show Notification Content' : 'Hide Notification Content',
						icon: privacyMask ? 'visibility' : 'visibility_off',
						checked: privacyMask,
						action: () => void notifs?.setPrivacyMask?.(!privacyMask)
					} satisfies ContextMenuItem
				]
			: []),
		{
			id: 'clear',
			label: 'Clear All Notifications',
			icon: 'delete_sweep',
			danger: true,
			disabled: totalCount === 0,
			action: () => void notifStore.clearAllWithUndo(ctx)
		}
	]);

	$effect(() => {
		return notifStore.registerPillController(
			hasSharedPopover
				? {
						open: () => onOpenPanel?.(),
						close: () => onClosePanel?.(),
						toggle: () => (onTogglePanel ? onTogglePanel() : onOpenPanel?.()),
						isOpen: () => Boolean(active)
					}
				: {
						open: () => (popOpen = true),
						close: () => (popOpen = false),
						toggle: () => (popOpen = !popOpen),
						isOpen: () => popOpen
					}
		);
	});
</script>

<StatusPill
	bind:open={popOpen}
	class={['notif-bar-pill', { accent: isSilenced, 'icon-only': isIconOnly }]}
	{active}
	ariaLabel={pillAriaLabel}
	tooltip={pillTooltip}
	menuItems={ctxItems}
	menuLabel="Notification options"
	onmiddleclick={toggleDndQuick}
	onbind={(w) => (pillWidget = w)}
	onOpenPanel={hasSharedPopover
		? () => {
				notifs?.markRead?.();
				(onTogglePanel ?? onOpenPanel)?.();
			}
		: undefined}
	onpopoveropen={() => notifs?.markRead?.()}
>
	{#snippet popover(close)}
		<NotificationsPanel {ctx} presentation="popover" active onclose={close} />
	{/snippet}

	<box
		orientation={orientation === 'vertical' ? 'vertical' : 'horizontal'}
		spacing={4}
		valign="center"
		halign="center"
	>
		<MatIcon
			name={pillIcon}
			size={15}
			center={isIconOnly}
			filled={isSilenced || unreadCount > 0}
			class={isSilenced ? 'shell-primary-icon' : ''}
		/>
		{#if unreadCount > 0}
			<label
				class="notif-pill-count shell-num"
				class:muted={isSilenced}
				hexpand={false}
				vexpand={false}
				valign="center"
				halign="center"
			>
				{badgeText}
			</label>
		{/if}
	</box>
</StatusPill>
