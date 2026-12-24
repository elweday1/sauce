<script lang="ts">
	/**
	 * Presentation-Aware Panel Shell (`src/ui/components/PanelShell.svelte`).
	 *
	 * Standardizes outer `<box>` geometry, `<PopoverHeader>` (`onBack`/`onClose`),
	 * optional `<StatusBanner>`, `<PanelScroll>`, and pinned `top`/`footer` slots across
	 * popovers, Control Center subpages, tabs, standalone dialogs, and Settings panes.
	 */
	import type { Snippet } from 'svelte';
	import type { PresentationMode } from '#host';
	import { shortcut } from '../lib/a11y.ts';
	import { dismissTopmostSurface } from '../lib/dismiss-policy.ts';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import { setup } from '../lib/surface.ts';
	import MatIcon from './Icon.svelte';
	import PanelScroll from './PanelScroll.svelte';
	import PopoverHeader from './PopoverHeader.svelte';
	import StatusBanner, { type StatusBannerTone } from './StatusBanner.svelte';
	import {
		POPOVER_WIDTH_COMPACT,
		POPOVER_WIDTH_WIDE,
		popoverMaxBodyHeight
	} from '../lib/popover-metrics.ts';
	import { usePresentation } from '../lib/presentation.ts';

	export interface PanelShellBanner {
		readonly message: string;
		readonly title?: string;
		readonly tone?: StatusBannerTone;
		readonly icon?: string;
		readonly ondismiss?: () => void;
	}

	let {
		title,
		subtitle = '',
		icon = '',
		presentation,
		showHeader = true,
		showBack,
		showCloseButton = false,
		width,
		minBodyHeight,
		maxBodyHeight,
		monitorHeight,
		scrollable = true,
		scrollVexpand,
		propagateNaturalHeight,
		spacing = 10,
		class: className = '',
		scrollClass,
		ariaLabel,
		error = null,
		onDismissError,
		banner = null,
		onBack,
		onback,
		onClose,
		onclose,
		onbind,
		headerActions,
		top,
		children,
		footer
	}: {
		title: string;
		subtitle?: string;
		icon?: string;
		presentation?: PresentationMode;
		showHeader?: boolean;
		showBack?: boolean;
		showCloseButton?: boolean;
		/** Popover width preset (`'compact'` = 352, `'wide'` = 396) or explicit px width (applied in `'popover'` mode). */
		width?: 'compact' | 'wide' | number;
		minBodyHeight?: number;
		/** Base vertical scroll cap in px (clamped automatically via `popoverMaxBodyHeight` in popover/subpage). */
		maxBodyHeight?: number;
		monitorHeight?: number;
		scrollable?: boolean;
		scrollVexpand?: boolean;
		propagateNaturalHeight?: boolean;
		spacing?: number;
		class?: any;
		scrollClass?: string;
		ariaLabel?: string;
		error?: string | null;
		onDismissError?: () => void;
		banner?: PanelShellBanner | null;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
		onbind?: (widget: any | null) => void;
		headerActions?: Snippet;
		top?: Snippet;
		children: Snippet;
		footer?: Snippet;
	} = $props();

	const inheritedPresentation = usePresentation();
	const resolvedMode = $derived<PresentationMode>(presentation ?? inheritedPresentation);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);
	const resolvedShowBack = $derived(showBack ?? Boolean(handleBack && resolvedMode === 'subpage'));

	const resolvedWidth = $derived.by(() => {
		if (resolvedMode !== 'popover' || width === undefined) return undefined;
		if (width === 'compact') return POPOVER_WIDTH_COMPACT;
		if (width === 'wide') return POPOVER_WIDTH_WIDE;
		return width;
	});

	const resolvedMaxHeight = $derived.by(() => {
		if (maxBodyHeight === undefined) return undefined;
		if (resolvedMode === 'popover' || resolvedMode === 'subpage') {
			return popoverMaxBodyHeight(monitorHeight, maxBodyHeight);
		}
		return undefined;
	});

	const resolvedPropagateHeight = $derived(
		propagateNaturalHeight ?? (resolvedMode === 'popover' || resolvedMode === 'subpage')
	);

	const activeBanner = $derived<PanelShellBanner | null>(
		banner ?? (error ? { message: error, tone: 'error', ondismiss: onDismissError } : null)
	);

	const attachPanel = setup((w: any) => {
		onbind?.(w);
		return () => onbind?.(null);
	});

	const attachEscape = shortcut('Escape', () => {
		if (resolvedMode !== 'subpage' && handleClose) {
			if (!dismissTopmostSurface()) handleClose();
			return true;
		}
		return false;
	});
	const surfaceSkin = $derived(resolveSlot('ui.surface'));
</script>

{#snippet combinedHeaderActions()}
	{#if headerActions}
		{@render headerActions()}
	{/if}
	{#if showCloseButton && handleClose}
		<button
			class="shell-icon-btn sm"
			focusable
			aria-label={`Close ${title}`}
			tooltip="Close (Esc)"
			onclick={handleClose}
		>
			<MatIcon name="close" size={15} />
		</button>
	{/if}
{/snippet}

{#if surfaceSkin}
	{@render surfaceSkin({ title, mode: resolvedMode, headerActions: combinedHeaderActions, footer, children, onclose: handleClose })}
{:else}
<box
	{@attach attachPanel}
	{@attach attachEscape}
	class={['shell-panel-shell', className, { standalone: resolvedMode === 'standalone' }]}
	orientation="vertical"
	{spacing}
	width-request={resolvedWidth}
	vexpand={resolvedMode === 'tab' || resolvedMode === 'subpage' || resolvedMode === 'standalone'}
	accessible-role="region"
	aria-label={ariaLabel || title}
>
	{#if showHeader}
		<PopoverHeader
			{title}
			{subtitle}
			{icon}
			showBack={resolvedShowBack}
			onback={handleBack}
			actions={headerActions || (showCloseButton && handleClose) ? combinedHeaderActions : undefined}
		/>
	{/if}

	{#if activeBanner}
		<StatusBanner
			message={activeBanner.message}
			title={activeBanner.title}
			tone={activeBanner.tone ?? 'info'}
			icon={activeBanner.icon}
			ondismiss={activeBanner.ondismiss}
		/>
	{/if}

	{#if top}
		{@render top()}
	{/if}

	{#if scrollable}
		<PanelScroll
			presentation={resolvedMode}
			class={scrollClass}
			hexpand
			vexpand={scrollVexpand ?? (resolvedMode === 'tab')}
			minContentHeight={minBodyHeight}
			maxContentHeight={resolvedMaxHeight}
			propagateNaturalHeight={resolvedPropagateHeight}
		>
			{@render children()}
		</PanelScroll>
	{:else}
		{@render children()}
	{/if}

	{#if footer}
		{@render footer()}
	{/if}
</box>
{/if}
