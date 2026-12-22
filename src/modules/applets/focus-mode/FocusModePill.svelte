<script lang="ts">
	import type { FocusModeId, NotificationsContract } from './deps.types.ts';
	import { announce } from '#ui/a11y';
	import { poll } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import { MatIcon, StatusPill, useCapability, type ContextMenuItem } from '#ui';
	import {
		applyFocusMode,
		FOCUS_MODES,
		formatFocusRemaining,
		getFocusModeContext,
		getFocusModeDef,
		type FocusModeModuleConfig
	} from './index.ts';
	import FocusModePanel from './FocusModePanel.svelte';

	let {
		ctx,
		config,
		active = false,
		orientation = 'horizontal',
		onOpenPanel,
		onTogglePanel,
		notifications: notificationsProp
	}: {
		ctx?: ModuleContext<FocusModeModuleConfig> | null;
		config?: FocusModeModuleConfig;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		notifications?: NotificationsContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getFocusModeContext());
	const notifCap = useCapability<NotificationsContract>(() => resolvedCtx, null, 'notifications');
	const notifications = $derived(notificationsProp ?? notifCap.value ?? null);
	const showWhenOff = $derived(Boolean(config?.showPillWhenOff ?? resolvedCtx?.config?.showPillWhenOff));
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);

	let pillWidget: any = null;
	let popoverOpen = $state(false);
	let busy = $state(false);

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
	const showLabels = $derived(isActive && orientation !== 'vertical');
	const isVisible = $derived(isActive || active || popoverOpen || showWhenOff);

	const clockTick = poll(30_000, Date.now(), () => Date.now(), {
		paused: () => !isActive || !notifications?.dndUntilMs || notifications.dndUntilMs <= Date.now()
	});
	const remainingText = $derived(
		isActive && notifications?.dndUntilMs ? formatFocusRemaining(notifications.dndUntilMs, clockTick.current) : ''
	);

	$effect(() => {
		if (!isActive && !active && !showWhenOff && popoverOpen) popoverOpen = false;
	});

	async function quickSelect(mode: FocusModeId, preset: 'indefinite' | '1h' = 'indefinite') {
		if (!notifications || busy) return;
		busy = true;
		try {
			await applyFocusMode(notifications, mode, preset, resolvedCtx);
			const def = getFocusModeDef(mode);
			announce(
				pillWidget,
				mode === 'none' ? 'Focus mode turned off' : `Focus mode set to ${def.label}`,
				'medium'
			);
		} catch {
			announce(pillWidget, 'Could not update focus mode', 'high');
		} finally {
			busy = false;
		}
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Focus Mode', section: true },
		...FOCUS_MODES.map((m) => ({
			id: `fm-${m.id}`,
			label: m.label,
			icon: m.icon,
			checked: effectiveMode === m.id,
			disabled: !notifications || busy,
			action: () => void quickSelect(m.id)
		})),
		...(isActive && notifications
			? [
					{ id: 'sep', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'fm-1h',
						label: `Set ${activeDef.shortLabel} for 1 hour`,
						icon: 'schedule',
						disabled: busy,
						action: () => void quickSelect(effectiveMode, '1h')
					} satisfies ContextMenuItem
				]
			: [])
	]);
</script>

{#if isVisible}
	<StatusPill
		bind:open={popoverOpen}
		class={['fm-pill', { 'icon-only': !showLabels }]}
		active={isActive || active}
		ariaExpanded={active || popoverOpen}
		ariaLabel={isActive
			? `Focus Mode active: ${activeDef.label}${remainingText ? `, ${remainingText}` : ''}`
			: 'Focus Mode off'}
		tooltip={active || popoverOpen
			? ''
			: isActive
				? `Focus: ${activeDef.label}${remainingText ? ` (${remainingText})` : ''} · Right-click or long-press: Quick switch`
				: notifications
					? 'Focus Mode (Off) · Right-click or long-press: Quick switch'
					: 'Focus Mode (Notifications unavailable)'}
		onOpenPanel={delegateOpen}
		menuItems={ctxItems}
		menuLabel="Switch focus mode"
		onbind={(w) => (pillWidget = w)}
	>
		{#snippet popover()}
			<FocusModePanel presentation="popover" ctx={resolvedCtx ?? undefined} {notifications} />
		{/snippet}

		<box spacing={5} valign="center" halign="center">
			<MatIcon
				name={activeDef.icon}
				size={15}
				filled={isActive}
				class={isActive ? 'shell-primary-icon' : 'shell-muted'}
			/>
			{#if showLabels}
				<label class="fm-badge-lbl">{activeDef.shortLabel}</label>
				{#if remainingText}
					<label class="shell-pop-sub shell-num fm-rem-lbl">{remainingText}</label>
				{/if}
			{/if}
		</box>
	</StatusPill>
{/if}
