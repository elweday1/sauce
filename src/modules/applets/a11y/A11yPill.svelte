<script lang="ts">
	import type { InputModeContract } from '#modules/tablet-sensors/types';
	import type { PortalContract } from '#modules/xdg-portal/types';
	import { animatePopover, announce, desktopStyle, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getA11yContext, type A11yModuleConfig } from './index.ts';
	import A11yPanel from './A11yPanel.svelte';

	let {
		ctx,
		active = false,
		onOpenPanel,
		onTogglePanel,
		portal: portalProp,
		inputMode: inputModeProp
	}: {
		ctx?: ModuleContext<A11yModuleConfig> | null;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		portal?: PortalContract | null;
		inputMode?: InputModeContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getA11yContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const inputMode = $derived(inputModeProp ?? resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? null);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);

	const highContrast = $derived(Boolean(portal?.highContrast || desktopStyle.highContrast));
	const reducedMotion = $derived(Boolean(portal?.reducedMotion));
	const reducedTransparency = $derived(
		Boolean(portal?.reducedTransparency || desktopStyle.prefersReducedTransparency)
	);
	const scaledText = $derived(Boolean(portal && Math.abs(portal.textScale - 1.0) > 0.01));
	const hasActiveAssist = $derived(
		highContrast || reducedMotion || reducedTransparency || scaledText || desktopStyle.screenReaderEnabled
	);

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: any = null;
	let popoverWidget: any = null;
	let popoverOpen = $state(false);

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Accessibility Quick Toggles', section: true },
		{
			id: 'hc',
			label: 'High Contrast',
			icon: 'contrast',
			checked: highContrast,
			action: () => {
				const next = !highContrast;
				void portal?.setHighContrast?.(next);
				resolvedCtx?.emit('a11y:changed', { highContrast: next });
				announce(pillWidget, `High contrast ${next ? 'enabled' : 'disabled'}`, 'medium');
			}
		},
		{
			id: 'rm',
			label: 'Reduce Motion',
			icon: 'motion_photos_off',
			checked: reducedMotion,
			action: () => {
				const next = !reducedMotion;
				void portal?.setReducedMotion?.(next);
				resolvedCtx?.emit('a11y:changed', { reduceMotion: next });
				announce(pillWidget, `Reduce motion ${next ? 'enabled' : 'disabled'}`, 'medium');
			}
		},
		{
			id: 'rt',
			label: 'Reduce Transparency',
			icon: 'opacity',
			checked: reducedTransparency,
			action: () => {
				const next = !reducedTransparency;
				void portal?.setReducedTransparency?.(next);
				resolvedCtx?.emit('a11y:changed', { reduceTransparency: next });
				announce(pillWidget, `Reduce transparency ${next ? 'enabled' : 'disabled'}`, 'medium');
			}
		},
		...(inputMode?.oskAvailable
			? [
					{ id: 'sep', label: '', separator: true },
					{
						id: 'osk',
						label: inputMode.oskVisible ? 'Hide On-Screen Keyboard' : 'Show On-Screen Keyboard',
						icon: 'keyboard',
						checked: inputMode.oskVisible,
						action: () => void inputMode.toggleOsk?.()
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

<button
	{@attach attachPill}
	class="shell-pill icon-only a11y-pill"
	class:active={hasActiveAssist || active || popoverOpen}
	valign="center"
	focusable
	aria-label={`Accessibility quick settings${hasActiveAssist ? ', custom assistive options active' : ''}`}
	aria-expanded={active || popoverOpen}
	aria-haspopup={true}
	tooltip="Accessibility settings (Right-click or long-press: Quick Toggles)"
	onclick={handleClick}
	{@attach contextMenuTrigger(() => ctxMenu)}
>
	<ContextMenu items={ctxItems} label="Accessibility quick toggles" onbind={(api) => (ctxMenu = api)} />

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
			<A11yPanel
				presentation="popover"
				ctx={resolvedCtx ?? undefined}
				{portal}
				{inputMode}
			/>
		</popover>
	{/if}

	<box spacing={3} valign="center" halign="center">
		<MatIcon
			name="accessibility_new"
			size={16}
			class={hasActiveAssist ? 'shell-primary-icon' : ''}
		/>
	</box>
</button>
