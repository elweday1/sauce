<script lang="ts">
	import type { FocusModeId, NotificationsContract } from '#modules/notifications-daemon/types';
	import { animatePopover, announce, poll, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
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
		onOpenPanel,
		onTogglePanel,
		notifications: notificationsProp
	}: {
		ctx?: ModuleContext<FocusModeModuleConfig> | null;
		config?: FocusModeModuleConfig;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		notifications?: NotificationsContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getFocusModeContext());
	const notifications = $derived(
		notificationsProp ?? resolvedCtx?.useOptional<NotificationsContract>('notifications') ?? null
	);
	const showWhenOff = $derived(
		Boolean(config?.showPillWhenOff ?? resolvedCtx?.config?.showPillWhenOff)
	);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);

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

	const clockTick = poll(30_000, Date.now(), () => Date.now(), {
		paused: () => !notifications?.dndUntilMs
	});
	const remainingText = $derived(
		formatFocusRemaining(notifications?.dndUntilMs, clockTick.current)
	);

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: any = null;
	let popoverWidget: any = null;
	let popoverOpen = $state(false);

	async function quickSelect(mode: FocusModeId, preset: 'indefinite' | '1h' = 'indefinite') {
		if (!notifications) return;
		await applyFocusMode(notifications, mode, preset, resolvedCtx);
		const def = getFocusModeDef(mode);
		announce(
			pillWidget,
			mode === 'none' ? 'Focus mode turned off' : `Focus mode set to ${def.label}`,
			'medium'
		);
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Focus Mode', section: true },
		...FOCUS_MODES.map((m) => ({
			id: `fm-${m.id}`,
			label: m.label,
			icon: m.icon,
			checked: effectiveMode === m.id,
			action: () => void quickSelect(m.id)
		})),
		...(isActive
			? [
					{ id: 'sep', label: '', separator: true },
					{
						id: 'fm-1h',
						label: `Extend ${activeDef.shortLabel} for 1 hour`,
						icon: 'schedule',
						action: () => void quickSelect(effectiveMode, '1h')
					}
				]
			: [])
	]);

	function handleClick() {
		if (delegateOpen) {
			delegateOpen();
			return;
		}
		if (popoverOpen && popoverWidget) popoverWidget.popdown?.();
		else popoverOpen = true;
	}

	const attachPill = setup((w: any) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});

	const attachPopover = setup((w: any) => {
		popoverWidget = w;
		queueMicrotask(() => {
			if (popoverOpen && popoverWidget === w) w.popup?.();
		});
		return () => {
			if (popoverWidget === w) popoverWidget = null;
		};
	});
</script>

{#if isActive || showWhenOff}
	<button
		{@attach attachPill}
		class="shell-pill fm-pill"
		class:active={isActive || active || popoverOpen}
		valign="center"
		focusable
		aria-label={isActive
			? `Focus Mode active: ${activeDef.label}${remainingText ? `, ${remainingText}` : ''}`
			: 'Focus Mode off'}
		aria-expanded={active || popoverOpen}
		aria-haspopup={true}
		tooltip={isActive
			? `Focus: ${activeDef.label}${remainingText ? ` (${remainingText})` : ''} · Right-click or long-press: Quick switch`
			: 'Focus Mode (Off)'}
		onclick={handleClick}
		{@attach contextMenuTrigger(() => ctxMenu)}
	>
		<ContextMenu items={ctxItems} label="Switch focus mode" onbind={(api) => (ctxMenu = api)} />

		{#if popoverOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popoverOpen = false)}
			>
				<FocusModePanel
					presentation="popover"
					ctx={resolvedCtx ?? undefined}
					{notifications}
				/>
			</popover>
		{/if}

		<box spacing={5} valign="center">
			<MatIcon
				name={activeDef.icon}
				size={15}
				filled={isActive}
				class={isActive ? 'shell-primary-icon' : 'shell-muted'}
			/>
			{#if isActive}
				<label class="fm-badge-lbl">{activeDef.shortLabel}</label>
				{#if remainingText}
					<label class="shell-pop-sub shell-num fm-rem-lbl">{remainingText}</label>
				{/if}
			{/if}
		</box>
	</button>
{/if}
