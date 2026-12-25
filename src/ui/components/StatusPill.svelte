<script lang="ts">
	/**
	 * Reusable Accessible Bar Status Pill (`src/ui/components/StatusPill.svelte`).
	 *
	 * Consolidates the standard `<button class="shell-pill">` + lazy `<PillPopover>` +
	 * lazy `<ContextMenu>` + scroll/middle-click/tooltip/AT-SPI2 announcement pattern.
	 */
	import type { Snippet } from 'svelte';
	import { announce } from '../lib/a11y.ts';
	import { setup } from '../lib/surface.ts';
	import ContextMenu from './ContextMenu.svelte';
	import PillPopover, { type PillPopoverPosition } from './PillPopover.svelte';
	import SurfaceFrame from './SurfaceFrame.svelte';
	import { contextMenuTrigger } from '../lib/context-menu-trigger.ts';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import type { ContextMenuApi, ContextMenuItem } from '../lib/types.ts';

	let {
		open = $bindable(false),
		active = false,
		warn = false,
		danger = false,
		muted = false,
		disabled = false,
		class: className = '',
		ariaLabel = '',
		ariaExpanded,
		ariaHaspopup,
		tooltip,
		announcement = '',
		announcementPriority = 'medium',
		popoverPosition = 'bottom',
		popoverClass = '',
		popoverAriaLabel,
		menuItems,
		menuLabel = 'Quick actions',
		onclick,
		onOpenPanel,
		onscroll,
		onmiddleclick,
		onrightclick,
		onpopoveropen,
		onpopoverclose,
		onbind,
		popover,
		children
	}: {
		open?: boolean;
		active?: boolean;
		warn?: boolean;
		danger?: boolean;
		muted?: boolean;
		disabled?: boolean;
		class?: any;
		ariaLabel?: string;
		ariaExpanded?: boolean;
		ariaHaspopup?: boolean;
		tooltip?: string;
		announcement?: string;
		announcementPriority?: 'low' | 'medium' | 'high';
		popoverPosition?: PillPopoverPosition;
		popoverClass?: string;
		popoverAriaLabel?: string;
		menuItems?: ContextMenuItem[] | (() => ContextMenuItem[]);
		menuLabel?: string;
		onclick?: () => void;
		onOpenPanel?: () => void;
		onscroll?: (ev: { dx: number; dy: number }) => void | boolean;
		onmiddleclick?: () => void;
		onrightclick?: () => void;
		onpopoveropen?: () => void;
		onpopoverclose?: () => void;
		onbind?: (widget: any | null) => void;
		/** Lazy popover content snippet receiving `close: () => void`. */
		popover?: Snippet<[() => void]>;
		children: Snippet;
	} = $props();

	let buttonWidget: any = null;
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;
	let lastAnnounced = '';

	const hasLocalPopover = $derived(Boolean(popover && !onOpenPanel && !onclick));
	const hasMenu = $derived(Boolean(menuItems));
	const isExpanded = $derived(ariaExpanded ?? (hasLocalPopover || onOpenPanel ? active || open : undefined));
	const hasPopup = $derived(ariaHaspopup ?? (hasLocalPopover || Boolean(onOpenPanel) ? true : undefined));

	function closePopover(): void {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else open = false;
	}

	function handleClick(): void {
		if (onclick) {
			onclick();
			return;
		}
		if (onOpenPanel) {
			onOpenPanel();
			return;
		}
		if (!popover) return;
		if (open && popoverWidget) popoverWidget.popdown?.();
		else open = true;
	}

	const noopAttach = () => {};
	const attachContextMenu = $derived(hasMenu ? contextMenuTrigger(() => ctxMenu) : noopAttach);
	const attachButton = setup((w: any) => {
		buttonWidget = w;
		onbind?.(w);
		return () => {
			if (buttonWidget === w) {
				buttonWidget = null;
				onbind?.(null);
			}
		};
	});

	$effect(() => {
		const msg = announcement.trim();
		if (msg && msg !== lastAnnounced && buttonWidget) {
			lastAnnounced = msg;
			announce(buttonWidget, msg, announcementPriority);
		} else if (!msg) {
			lastAnnounced = '';
		}
	});
	const pillSkin = $derived(resolveSlot('ui.pill'));
</script>

{#if pillSkin}
	{@render pillSkin({
		open,
		active,
		warn,
		danger,
		muted,
		disabled,
		class: className,
		ariaLabel,
		tooltip,
		onclick: handleClick,
		onscroll,
		onmiddleclick,
		onrightclick,
		children
	})}
{:else}
<SurfaceFrame class="shell-pill-frame" active={active || open} hexpand={false} vexpand={false} valign="center">
	<overlay type="child" valign="center">
		<button
			{@attach attachButton}
			{@attach attachContextMenu}
			class={['shell-pill', className, { active: active || open, warn, danger, muted }]}
			valign="center"
			focusable={!disabled}
			{disabled}
			aria-label={ariaLabel || undefined}
			aria-expanded={isExpanded}
			aria-haspopup={hasPopup}
			tooltip={tooltip === '' ? undefined : (tooltip ?? (ariaLabel || undefined))}
			onclick={handleClick}
			{onscroll}
			{onmiddleclick}
			onrightclick={hasMenu ? undefined : onrightclick}
		>
			{#if hasMenu && menuItems}
				<ContextMenu label={menuLabel} items={menuItems} onbind={(api) => (ctxMenu = api)} />
			{/if}
			{@render children()}
		</button>
		{#if hasLocalPopover && popover}
			<box type="overlay" can-target={false} halign="fill" valign="fill" width-request={0} height-request={0}>
				<PillPopover
					bind:open
					position={popoverPosition}
					class={popoverClass}
					ariaLabel={popoverAriaLabel}
					onmap={onpopoveropen}
					onclose={onpopoverclose}
					onbind={(w) => (popoverWidget = w)}
				>
					{@render popover(closePopover)}
				</PillPopover>
			</box>
		{/if}
	</overlay>
</SurfaceFrame>
{/if}
