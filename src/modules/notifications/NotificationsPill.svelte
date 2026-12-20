<script lang="ts">
	/**
	 * Top-Bar Notification Bell Pill (`src/modules/notifications/NotificationsPill.svelte`).
	 *
	 * - Crisp compact `icon-only` bell when no unread alerts (matching flagship themes);
	 *   shows compact numeric unread badge when `unreadCount > 0` and distinct DND/Focus icon
	 *   when silenced (WCAG non-color-only state cues).
	 * - Right-click AND touch `longPress` open accessible `ContextMenu` via `contextMenuTrigger`.
	 * - Middle-click (`Gtk.GestureClick` button 2) toggles Do Not Disturb immediately.
	 */
	import { announce } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PillPopover,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import NotificationsPanel from './NotificationsPanel.svelte';
	import {
		formatRemainingMs,
		getFocusModeMeta,
		msUntilTomorrowMorning,
		notifStore
	} from './state.svelte.ts';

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
	let pillCtx: ContextMenuApi | null = null;
	let popWidget: any = null;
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
		const parts: string[] = ['Notifications'];
		if (focusMode !== 'none') parts.push(`${focusMeta.label} focus mode active`);
		else if (dnd) parts.push(dndRemaining ? `Do Not Disturb, ${dndRemaining}` : 'Do Not Disturb active');
		if (unreadCount > 0) parts.push(`${unreadCount} unread`);
		else if (totalCount > 0) parts.push(`${totalCount} total`);
		else parts.push('none');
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
		if (!next && focusMode === 'dnd') {
			void notifs.setFocusMode?.('none');
		}
		announce(pillWidget, `Do Not Disturb ${next ? 'enabled' : 'disabled'}`, 'medium');
	}

	interface MiddlePointerEvent {
		button?: number;
		preventDefault?(): void;
		stopPropagation?(): void;
	}

	function handleMiddlePointerDownCapture(e: MiddlePointerEvent): void {
		if (e.button !== 1) return;
		e.preventDefault?.();
		e.stopPropagation?.();
		toggleDndQuick();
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
		{
			id: 'dnd-15m',
			label: 'For 15 minutes',
			icon: 'timer',
			action: () => void notifs?.setDnd(true, 15 * 60_000)
		},
		{
			id: 'dnd-1h',
			label: 'For 1 hour',
			icon: 'schedule',
			action: () => void notifs?.setDnd(true, 60 * 60_000)
		},
		{
			id: 'dnd-tomorrow',
			label: 'Until tomorrow, 8:00 AM',
			icon: 'bedtime',
			action: () => void notifs?.setDnd(true, msUntilTomorrowMorning(8))
		},
		{
			id: 'dnd-indef',
			label: 'Until turned off',
			icon: 'do_not_disturb_on',
			action: () => void notifs?.setDnd(true)
		},
		{ id: 'sep1', label: '', separator: true },
		...(notifs?.setPrivacyMask
			? [
					{
						id: 'privacy',
						label: privacyMask ? 'Show Notification Content' : 'Hide Notification Content',
						icon: privacyMask ? 'visibility' : 'visibility_off',
						checked: privacyMask,
						action: () => void notifs?.setPrivacyMask?.(!privacyMask)
					}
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

	const attachPill = setup((w: any) => {
		pillWidget = w;
		const unreg = hasSharedPopover
			? notifStore.registerPillController({
					open: () => onOpenPanel?.(),
					close: () => onClosePanel?.(),
					toggle: () => (onTogglePanel ? onTogglePanel() : onOpenPanel?.()),
					isOpen: () => Boolean(active)
				})
			: null;
		return () => {
			unreg?.();
			if (pillWidget === w) pillWidget = null;
		};
	});

	let popUnregister: (() => void) | null = null;

	function handlePopoverBind(w: any | null): void {
		popUnregister?.();
		popUnregister = null;
		popWidget = w;
		if (!w) return;
		popUnregister = notifStore.registerPillController({
			open: () => w.popup?.(),
			close: () => w.popdown?.(),
			toggle: () => {
				if (w.get_visible?.()) w.popdown?.();
				else w.popup?.();
			},
			isOpen: () => Boolean(w.get_visible?.())
		});
	}
</script>

{#if hasSharedPopover}
	<button
		{@attach attachPill}
		{@attach contextMenuTrigger(() => pillCtx)}
		onpointerdowncapture={handleMiddlePointerDownCapture}
		class={['shell-pill', 'notif-bar-pill', { active, accent: isSilenced, 'icon-only': isIconOnly }]}
		valign="center"
		focusable
		aria-expanded={active}
		aria-haspopup={true}
		aria-label={pillAriaLabel}
		tooltip={pillTooltip}
		onclick={() => {
			notifs?.markRead?.();
			if (onTogglePanel) onTogglePanel();
			else onOpenPanel?.();
		}}
	>
		<ContextMenu items={ctxItems} minWidth={232} label="Notification options" onbind={(api) => (pillCtx = api)} />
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
	</button>
{:else}
	<menubutton
		{@attach attachPill}
		{@attach contextMenuTrigger(() => pillCtx)}
		onpointerdowncapture={handleMiddlePointerDownCapture}
		class={['shell-pill', 'notif-bar-pill', { accent: isSilenced, 'icon-only': isIconOnly }]}
		valign="center"
		aria-label={pillAriaLabel}
		tooltip={pillTooltip}
	>
		<ContextMenu items={ctxItems} minWidth={232} label="Notification options" onbind={(api) => (pillCtx = api)} />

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

		<PillPopover
			eager
			bind:open={popOpen}
			position="bottom"
			hasArrow={false}
			trapFocus={false}
			onbind={handlePopoverBind}
			onmap={() => {
				popOpen = true;
				notifs?.markRead?.();
			}}
			onclose={() => {
				popOpen = false;
			}}
		>
			<NotificationsPanel
				{ctx}
				presentation="popover"
				active={popOpen}
				onclose={() => popWidget?.popdown?.()}
			/>
		</PillPopover>
	</menubutton>
{/if}
