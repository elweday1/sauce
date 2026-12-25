<script lang="ts">
	import type { FocusModeId, NotificationsContract } from './deps.types.ts';
	import { poll } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import { ControlTile, useCapability } from '#ui';
	import {
		applyFocusMode,
		formatFocusRemaining,
		getFocusModeContext,
		getFocusModeDef,
		type FocusModeModuleConfig
	} from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		config,
		notifications: notificationsProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<FocusModeModuleConfig>;
		config?: FocusModeModuleConfig;
		notifications?: NotificationsContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getFocusModeContext());
	const notifCap = useCapability<NotificationsContract>(() => resolvedCtx, null, 'notifications');
	const notifications = $derived(notificationsProp ?? notifCap.value ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const defaultMode = $derived<FocusModeId>(config?.defaultMode ?? resolvedCtx?.config?.defaultMode ?? 'dnd');

	const effectiveMode = $derived<FocusModeId>(
		!notifications
			? 'none'
			: notifications.focusMode !== 'none'
				? notifications.focusMode
				: notifications.dnd
					? 'dnd'
					: 'none'
	);
	const isActive = $derived(effectiveMode !== 'none');
	const activeDef = $derived(getFocusModeDef(effectiveMode));

	const clockTick = poll(30_000, Date.now(), () => Date.now(), {
		paused: () => !isActive || !notifications?.dndUntilMs || notifications.dndUntilMs <= Date.now()
	});
	const remaining = $derived(
		isActive && notifications?.dndUntilMs ? formatFocusRemaining(notifications.dndUntilMs, clockTick.current) : ''
	);
	const subtitle = $derived(
		!notifications
			? 'Unavailable'
			: isActive
				? remaining
					? `${activeDef.label} · ${remaining}`
					: activeDef.label
				: 'Off'
	);

	let busy = false;
	async function handleQuickToggle() {
		if (!notifications || busy) return;
		busy = true;
		try {
			await applyFocusMode(notifications, isActive ? 'none' : defaultMode, 'indefinite', resolvedCtx);
		} catch {
			// Ignore transient notification daemon errors on quick-toggle tile
		} finally {
			busy = false;
		}
	}
</script>

<ControlTile
	{span}
	icon={!notifications ? 'notifications_off' : isActive ? activeDef.icon : 'do_not_disturb_on'}
	tone="danger"
	iconFilled={isActive}
	title="Focus"
	shortTitle={isActive ? activeDef.shortLabel : 'Focus'}
	{subtitle}
	active={isActive}
	{expanded}
	tooltip={!notifications
		? 'Notifications service unavailable'
		: isActive
			? `Focus Mode: ${subtitle}`
			: 'Enable Do Not Disturb or choose a Focus Mode'}
	actionTooltip={isActive ? 'Turn off Focus Mode' : `Enable ${getFocusModeDef(defaultMode).label}`}
	onAction={notifications ? () => void handleQuickToggle() : undefined}
	onExpand={triggerExpand}
/>
