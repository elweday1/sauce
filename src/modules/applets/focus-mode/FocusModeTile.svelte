<script lang="ts">
	import type { FocusModeId, NotificationsContract } from '#modules/notifications-daemon/types';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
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
	const notifications = $derived(
		notificationsProp ?? resolvedCtx?.useOptional<NotificationsContract>('notifications') ?? null
	);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const defaultMode = $derived<FocusModeId>(
		config?.defaultMode ?? resolvedCtx?.config?.defaultMode ?? 'dnd'
	);

	const effectiveMode = $derived<FocusModeId>(
		notifications
			? notifications.focusMode !== 'none'
				? notifications.focusMode
				: notifications.dnd
					? 'dnd'
					: 'none'
			: 'none'
	);
	const isActive = $derived(effectiveMode !== 'none');
	const activeDef = $derived(getFocusModeDef(effectiveMode));
	const remaining = $derived(formatFocusRemaining(notifications?.dndUntilMs));

	const subtitle = $derived(
		isActive ? (remaining ? `${activeDef.label} · ${remaining}` : activeDef.label) : 'Off'
	);

	function handleQuickToggle() {
		if (!notifications) return;
		const next: FocusModeId = isActive ? 'none' : defaultMode;
		void applyFocusMode(notifications, next, 'indefinite', resolvedCtx);
	}
</script>

<ControlTile
	{span}
	icon={isActive ? activeDef.icon : 'do_not_disturb_on'}
	iconFilled={isActive}
	title="Focus"
	shortTitle={isActive ? activeDef.shortLabel : 'Focus'}
	{subtitle}
	active={isActive}
	{expanded}
	tooltip={isActive ? `Focus Mode: ${subtitle}` : 'Enable Do Not Disturb or choose a Focus Mode'}
	actionTooltip={isActive ? 'Turn off Focus Mode' : `Enable ${getFocusModeDef(defaultMode).label}`}
	onAction={notifications ? handleQuickToggle : undefined}
	onExpand={triggerExpand}
/>
