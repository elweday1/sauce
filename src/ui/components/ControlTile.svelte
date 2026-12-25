<script lang="ts">
	/**
	 * Accessible Unified Control Center Tile (`src/ui/components/ControlTile.svelte`).
	 *
	 * - **Entire card** triggers `onExpand` (or `onAction` if non-expandable) with uniform whole-card hover.
	 * - **Left circular icon** (`.tile-icon-circle`) is a dedicated sibling overlay `<button>` for primary toggle/action.
	 * - **Optional `panel` snippet** mounts a lazy `<PillPopover>` fallback automatically when `onExpand` is omitted.
	 * - ZERO `<box onclick>` — 100% keyboard-accessible & AT-SPI2 compliant.
	 */
	import { onDestroy, type Snippet } from 'svelte';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import { desktopStyle } from '../lib/theme.ts';
	import { setup, SignalScope } from '../lib/surface.ts';
	import MatIcon from './Icon.svelte';
	import PillPopover, { type PillPopoverPosition } from './PillPopover.svelte';
	import Slider from './Slider.svelte';
	import SurfaceFrame from './SurfaceFrame.svelte';
	import TileFillMeter from './TileFillMeter.svelte';
	import type { ControlTileMeter, ControlTileSlider } from '../lib/types.ts';

	let {
		span = 4,
		rowSpan = 1,
		icon,
		iconFilled = false,
		iconClass = '',
		title,
		shortTitle = '',
		subtitle = '',
		active = false,
		expanded = false,
		tooltip = '',
		actionTooltip = '',
		tone,
		slider = null,
		meter = null,
		onAction,
		onExpand,
		panel,
		popoverPosition = 'bottom',
		popoverClass = ''
	}: {
		span?: number;
		rowSpan?: number;
		icon: string;
		iconFilled?: boolean;
		iconClass?: string;
		title: string;
		shortTitle?: string;
		subtitle?: string;
		active?: boolean;
		expanded?: boolean;
		tooltip?: string;
		actionTooltip?: string;
		/** Optional semantic color role (`tone-*` class) for multi-accent themes. */
		tone?: 'primary' | 'secondary' | 'info' | 'success' | 'warning' | 'danger';
		slider?: ControlTileSlider | null;
		meter?: ControlTileMeter | null;
		onAction?: () => void;
		onExpand?: () => void;
		/** Optional lazy popover panel snippet (`close => ...`) used automatically when `onExpand` is omitted. */
		panel?: Snippet<[() => void]>;
		popoverPosition?: PillPopoverPosition;
		popoverClass?: string;
	} = $props();

	let dragging = $state(false);
	let localPopOpen = $state(false);
	let popoverWidget: any = null;
	const timerScope = new SignalScope();
	let cancelLongPress: (() => void) | null = null;
	let longPressTriggered = false;

	const closeLocalPopover = () => (popoverWidget?.popdown ? popoverWidget.popdown() : (localPopOpen = false));
	const toggleLocalPopover = () => (localPopOpen && popoverWidget ? popoverWidget.popdown?.() : (localPopOpen = true));

	function clearLongPress(): void {
		cancelLongPress?.();
		cancelLongPress = null;
	}

	const effectiveExpand = $derived(onExpand ?? (panel ? toggleLocalPopover : undefined));
	const effectiveExpanded = $derived(expanded || localPopOpen);

	function handleIconPointerDown(e?: { button?: number }): void {
		if (e?.button !== undefined && e.button !== 0) return;
		longPressTriggered = false;
		clearLongPress();
		if (!effectiveExpand) return;
		cancelLongPress = timerScope.timeout(480, () => {
			cancelLongPress = null;
			longPressTriggered = true;
			effectiveExpand();
		});
	}

	function handleIconClick(): void {
		clearLongPress();
		if (longPressTriggered) {
			longPressTriggered = false;
			return;
		}
		(onAction ?? effectiveExpand)?.();
	}

	onDestroy(() => {
		clearLongPress();
		timerScope.dispose();
	});

	const isCapsule = $derived(desktopStyle.getToken<string>('indicator.form', 'capsule') === 'capsule');
	const toneClass = $derived(tone ? `tone-${tone}` : '');
	// Tall (2D) tiles keep a card-shaped rim instead of the theme's stadium corner, which would
	// render a square tile as a full circle. The value matches the theme's card radius token so
	// the rim and the CSS border-radius (hover fill, focus ring) stay concentric.
	const tallRimRadius = $derived(rowSpan >= 2 ? desktopStyle.getToken<number>('shape.radius', 12) : undefined);

	// Keyboard/click focus on the tile button. While focused the surface frame hides its rim so
	// the CSS focus ring is the single visible ring (no rim + ring double outline).
	let tileFocused = $state(false);
	const watchFocus = setup((widget: any) => {
		const scope = new SignalScope();
		const sync = () => {
			const f = widget?.has_focus;
			tileFocused = typeof f === 'function' ? Boolean(f.call(widget)) : Boolean(f);
		};
		scope.connect(widget, 'notify::has-focus', sync);
		sync();
		return () => {
			scope.dispose();
			tileFocused = false;
		};
	});
	const interactive = $derived(Boolean(effectiveExpand || onAction));
	const compactLabel = $derived(shortTitle || slider?.valueLabel || title);
	const bodyClick = $derived(effectiveExpand ?? onAction);
	const hasSplitAction = $derived(Boolean(onAction && (effectiveExpand || slider)));
	const fullAriaLabel = $derived(subtitle ? `${title}, ${subtitle}` : title);
	const maxSubtitleChars = $derived(span >= 6 ? 28 : span >= 4 ? 16 : 11);
	const maxTitleChars = $derived(span >= 6 ? 26 : span >= 4 ? 15 : 10);
	const meterRatio = $derived(
		meter ? Math.max(0, Math.min(1, meter.value / (meter.max && meter.max > 0 ? meter.max : 100))) : 0
	);
	const meterLabel = $derived(meter?.label || shortTitle || `${Math.round(meterRatio * 100)}%`);
	const tileSkin = $derived(resolveSlot('ui.controlTile'));

	function handleScroll({ dy }: { dy: number }): boolean {
		if (!slider || slider.disabled) return false;
		const step = slider.wheelStep ?? 5;
		const next = Math.max(slider.min ?? 0, Math.min(slider.max ?? 100, Math.round(slider.value + (dy < 0 ? step : -step))));
		slider.oninput(next);
		slider.onchange?.(next);
		return true;
	}
</script>

{#snippet tileIconGlyph(size = 17)}
	<MatIcon name={icon} {size} filled={iconFilled} center class={active ? '' : iconClass} />
{/snippet}

{#snippet tileSlider(sliderSize: 'capsule' | 'tile', orient: 'horizontal' | 'vertical' = 'horizontal')}
	{#if slider}
		<Slider
			size={sliderSize}
			orientation={orient}
			label={title}
			valueText={slider.valueLabel ?? ''}
			min={slider.min ?? 0}
			max={slider.max ?? 100}
			step={slider.step ?? 1}
			wheelStep={slider.wheelStep ?? 5}
			stickyDetent={slider.stickyDetent}
			detentPullPx={slider.detentPullPx}
			muted={Boolean(slider.muted)}
			disabled={Boolean(slider.disabled)}
			value={slider.value}
			oninput={slider.oninput}
			onchange={slider.onchange}
			ondragstate={(d: boolean) => (dragging = d)}
		/>
	{/if}
{/snippet}

{#snippet iconCircleBox(
	size = 36,
	overlay = false,
	capsule = false,
	onClass = true,
	activeClass = false,
	halign: 'start' | 'center' = 'start',
	valign: 'center' | 'end' = 'center',
	marginStart?: number,
	marginBottom?: number,
	noTarget = false
)}
	<box
		type={overlay ? 'overlay' : undefined}
		class={`tile-icon-circle ${toneClass}`}
		class:on={onClass && active}
		class:tile-capsule-icon={capsule}
		class:active={activeClass && active}
		width-request={size}
		height-request={size}
		hexpand={false}
		vexpand={false}
		{halign}
		{valign}
		margin-start={marginStart}
		margin-bottom={marginBottom}
		can-target={noTarget ? false : undefined}
	>
		{@render tileIconGlyph(17)}
	</box>
{/snippet}

{#snippet leftActionOverlay(capsule = false)}
	{#if onAction}
		<button
			type="overlay"
			class={`tile-icon-circle tile-overlay-action ${toneClass}`}
			class:tile-capsule-icon={capsule}
			class:on={!capsule && active}
			class:active={capsule && active}
			width-request={36}
			height-request={36}
			hexpand={false}
			vexpand={false}
			halign="start"
			valign="center"
			margin-start={10}
			focusable
			cursor="pointer"
			aria-pressed={active}
			aria-label={actionTooltip || title}
			tooltip={actionTooltip || title}
			onclick={() => onAction()}
		>
			{@render tileIconGlyph(17)}
		</button>
	{/if}
{/snippet}

{#snippet verticalIconControl(overlay: boolean, capsuleClass: boolean, activeClass: boolean, longPress: boolean, interactiveBtn: boolean)}
	{#if interactiveBtn}
		<button
			type={overlay ? 'overlay' : undefined}
			class={`tile-icon-circle tile-overlay-action ${toneClass}`}
			class:tile-capsule-icon={capsuleClass}
			class:on={active}
			class:active={activeClass && active}
			width-request={34}
			height-request={34}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="end"
			margin-bottom={overlay ? 8 : undefined}
			focusable
			cursor="pointer"
			aria-pressed={longPress ? (onAction ? active : undefined) : active}
			aria-expanded={longPress && !onAction && effectiveExpand ? effectiveExpanded : undefined}
			aria-label={longPress && effectiveExpand && onAction ? `${actionTooltip || title} (hold for details)` : actionTooltip || title}
			tooltip={longPress
				? onAction && effectiveExpand
					? `${actionTooltip || title} · Hold or right-click for details`
					: actionTooltip || `${title} details`
				: actionTooltip || title}
			onpointerdown={longPress ? handleIconPointerDown : undefined}
			onpointerup={longPress ? clearLongPress : undefined}
			onpointerleave={longPress ? clearLongPress : undefined}
			onclick={() => (longPress ? handleIconClick() : onAction?.())}
			onrightclick={longPress ? () => effectiveExpand?.() : undefined}
		>
			{@render tileIconGlyph(17)}
		</button>
	{:else}
		{@render iconCircleBox(34, overlay, capsuleClass, true, activeClass, 'center', 'end', undefined, overlay ? 8 : undefined, overlay)}
	{/if}
{/snippet}

{#snippet titleStack(multiline = false)}
	<box orientation="vertical" spacing={multiline ? 2 : 1} hexpand vexpand={multiline} valign={multiline ? 'end' : 'center'}>
		<label xalign={0} class="tile-title shell-num" ellipsize="end" width-chars={1} max-width-chars={maxTitleChars}>{title}</label>
		{#if subtitle}
			<label
				xalign={0}
				class="tile-subtitle shell-num"
				wrap={multiline ? true : undefined}
				lines={multiline ? 2 : undefined}
				ellipsize="end"
				width-chars={1}
				max-width-chars={maxSubtitleChars}
			>{subtitle}</label>
		{/if}
	</box>
{/snippet}

{#snippet sliderCaption()}
	<box orientation="vertical" spacing={2} hexpand valign="center">
		<box height-request={22} hexpand />
		<centerbox>
			<label type="start" xalign={0} class="tile-subtitle" ellipsize="end" width-chars={1} max-width-chars={maxSubtitleChars}>
				{subtitle || title}
			</label>
			{#if slider?.valueLabel}
				<label type="end" xalign={1} class="tile-value shell-num" class:dragging>{slider.valueLabel}</label>
			{/if}
		</centerbox>
	</box>
{/snippet}

{#snippet chevron()}
	<box hexpand={false} vexpand={false} halign="end" valign="center">
		<MatIcon name="chevron_right" size={16} class="tile-chevron" />
	</box>
{/snippet}

{#snippet cardRow(reserveOverlayIcon: boolean, showSliderCap: boolean, showChevron: boolean)}
	<box spacing={10} hexpand valign="center">
		{#if reserveOverlayIcon}
			<box width-request={36} height-request={36} hexpand={false} vexpand={false} />
		{:else}
			{@render iconCircleBox(36)}
		{/if}
		{#if showSliderCap}
			{@render sliderCaption()}
		{:else}
			{@render titleStack()}
		{/if}
		{#if showChevron}{@render chevron()}{/if}
	</box>
{/snippet}

{#snippet tileBody()}
	{#if slider && rowSpan >= 2 && span <= 2}
		{#if isCapsule}
			<overlay
				class="tile-overlay-host tile-capsule-slider-host tile-vertical-slider-host"
				vexpand valign="fill" hexpand tooltip={tooltip || title} onscroll={handleScroll} onrightclick={() => effectiveExpand?.()}
			>
				<box type="child" hexpand vexpand valign="fill" halign="fill">{@render tileSlider('capsule', 'vertical')}</box>
				{#if slider.valueLabel}
					<label
						type="overlay" halign="center" valign="start" margin-top={8} margin-start={4} margin-end={4}
						class="tile-value tile-capsule-val tile-vertical-pct-pill shell-num" class:dragging
						ellipsize="end" max-width-chars={span <= 1 ? 5 : 8} can-target={false}
					>{slider.valueLabel}</label>
				{/if}
				{@render verticalIconControl(true, true, true, true, Boolean(onAction || effectiveExpand))}
			</overlay>
		{:else}
			<box
				class="tile tile-vertical-card" orientation="vertical" spacing={2} hexpand vexpand valign="fill"
				tooltip={tooltip || title} onscroll={handleScroll} onrightclick={() => effectiveExpand?.()}
			>
				{#if slider.valueLabel}
					<label
						halign="center" valign="start" class="tile-value tile-vertical-pct-pill shell-num" class:dragging
						ellipsize="end" max-width-chars={span <= 1 ? 5 : 8} margin-start={2} margin-end={2}
					>{slider.valueLabel}</label>
				{/if}
				<box hexpand vexpand valign="fill" halign="fill">{@render tileSlider('tile', 'vertical')}</box>
				{@render verticalIconControl(false, false, false, true, Boolean(onAction || effectiveExpand))}
			</box>
		{/if}
	{:else if !slider && meter && rowSpan >= 2 && span <= 2}
		<overlay class="tile-overlay-host tile-capsule-slider-host tile-meter-host" vexpand valign="fill" hexpand tooltip={tooltip || title}>
			<box type="child" hexpand vexpand valign="fill" halign="fill">
				<TileFillMeter ratio={meterRatio} orientation="vertical" tone={meter.tone ?? 'primary'} />
			</box>
			{#if bodyClick}
				<button
					type="overlay" class="tile-meter-backdrop tile-full tile-card-btn" vexpand valign="fill" hexpand focusable cursor="pointer"
					aria-expanded={effectiveExpand ? effectiveExpanded : undefined} aria-label={fullAriaLabel} tooltip={tooltip || title}
					onclick={() => bodyClick()} onrightclick={() => onAction?.()}
				/>
			{/if}
			<label
				type="overlay" halign="center" valign="start" margin-top={8} margin-start={4} margin-end={4}
				class="tile-value tile-capsule-val tile-vertical-pct-pill shell-num" ellipsize="end" max-width-chars={span <= 1 ? 5 : 8} can-target={false}
			>{meterLabel}</label>
			{@render verticalIconControl(true, isCapsule, true, false, Boolean(onAction))}
		</overlay>
	{:else if span === 1}
		<SurfaceFrame class="tile-overlay-host" {active} radiusOverride={tallRimRadius} focused={tileFocused}>
			<button
				type="child"
				class={`tile tile-slot-1 ${toneClass}`} class:active vexpand valign="fill" halign="fill" focusable
				aria-pressed={onAction ? active : undefined} aria-expanded={!onAction && effectiveExpand ? effectiveExpanded : undefined}
				aria-label={fullAriaLabel} cursor={interactive ? 'pointer' : undefined} tooltip={tooltip || title}
				onclick={() => (onAction ?? effectiveExpand)?.()} onrightclick={() => effectiveExpand?.()} onscroll={slider ? handleScroll : undefined}

				{@attach watchFocus}
			>
				{@render tileIconGlyph(18)}
			</button>
		</SurfaceFrame>
	{:else if span === 2}
		<SurfaceFrame class="tile-overlay-host" {active} radiusOverride={tallRimRadius} focused={tileFocused}>
			<button
				type="child"
				class={`tile tile-slot-2 ${toneClass}`} class:active vexpand valign="fill" halign="fill" focusable
				aria-pressed={onAction ? active : undefined} aria-expanded={effectiveExpand ? effectiveExpanded : undefined}
				aria-label={fullAriaLabel} cursor={interactive ? 'pointer' : undefined} tooltip={tooltip || title}
				onclick={() => (effectiveExpand ?? onAction)?.()} onrightclick={() => onAction?.()} onscroll={slider ? handleScroll : undefined}

				{@attach watchFocus}
			>
				<box hexpand vexpand spacing={6} halign="center" valign="center">
					<MatIcon name={icon} size={17} filled={iconFilled} class={active ? '' : iconClass} />
					<label class="tile-compact-lbl shell-num" ellipsize="end" max-width-chars={7}>{compactLabel}</label>
				</box>
			</button>
		</SurfaceFrame>
	{:else if isCapsule && slider && span >= 3}
		<overlay class="tile-overlay-host tile-capsule-slider-host" vexpand valign="fill" hexpand onscroll={handleScroll}>
			<box type="child" hexpand vexpand valign="fill" halign="fill">{@render tileSlider('capsule', 'horizontal')}</box>
			{#if onAction}
				{@render leftActionOverlay(true)}
			{:else}
				{@render iconCircleBox(36, true, true, false, true, 'start', 'center', 10, undefined, true)}
			{/if}
			<centerbox type="overlay" hexpand vexpand={false} halign="fill" valign="center" margin-start={56} margin-end={effectiveExpand ? 40 : 16} can-target={false}>
				<label type="start" xalign={0} class="tile-capsule-title" ellipsize="end" width-chars={1} max-width-chars={maxTitleChars}>
					{subtitle || title}
				</label>
				{#if slider.valueLabel}
					<label type="end" xalign={1} class="tile-value tile-capsule-val shell-num" class:dragging>{slider.valueLabel}</label>
				{/if}
			</centerbox>
			{#if effectiveExpand}
				<button
					type="overlay" class="tile-capsule-expand-btn" width-request={28} height-request={28} hexpand={false} vexpand={false}
					halign="end" valign="center" margin-end={8} focusable cursor="pointer"
					aria-expanded={effectiveExpanded} aria-label={`${title} — open settings`} tooltip={`${title} details`}
					onclick={() => effectiveExpand()}
				>
					<MatIcon name="chevron_right" size={16} class="tile-chevron" />
				</button>
			{/if}
		</overlay>
	{:else if !slider && meter && span >= 3}
		<overlay class="tile-overlay-host tile-capsule-slider-host tile-meter-host" vexpand valign="fill" hexpand tooltip={tooltip || title}>
			<box type="child" hexpand vexpand valign="fill" halign="fill">
				<TileFillMeter ratio={meterRatio} orientation="horizontal" tone={meter.tone ?? 'primary'} />
			</box>
			{#if bodyClick}
				<button
					type="overlay" class="tile-meter-backdrop tile-full tile-card-btn" vexpand valign="fill" hexpand focusable cursor="pointer"
					aria-pressed={onAction && !effectiveExpand ? active : undefined} aria-expanded={effectiveExpand ? effectiveExpanded : undefined}
					aria-label={effectiveExpand ? `${fullAriaLabel} — open settings` : fullAriaLabel} tooltip={tooltip || title}
					onclick={() => bodyClick()}
				>
					{@render cardRow(Boolean(onAction && effectiveExpand), false, Boolean(effectiveExpand))}
				</button>
			{:else}
				<box type="overlay" class="tile-full" vexpand valign="fill" hexpand spacing={10} can-target={false}>
					{@render iconCircleBox(36)}
					{@render titleStack()}
				</box>
			{/if}
			{#if onAction && effectiveExpand}{@render leftActionOverlay(false)}{/if}
		</overlay>
	{:else if slider || hasSplitAction}
		<SurfaceFrame class="tile-overlay-host" {active} radiusOverride={tallRimRadius} focused={tileFocused}>
			{#if bodyClick}
				<button
					type="child" class="tile tile-full tile-card-btn" class:active-tint={active} class:interactive
					class:tile-tall={rowSpan >= 2}
					vexpand valign="fill" hexpand focusable cursor="pointer"
					aria-expanded={effectiveExpand ? effectiveExpanded : undefined}
					aria-label={effectiveExpand ? `${fullAriaLabel} — open settings` : fullAriaLabel} tooltip={tooltip || title}
					onclick={() => bodyClick()}

					{@attach watchFocus}
				>
					{@render cardRow(Boolean(onAction), Boolean(slider), Boolean(effectiveExpand))}
				</button>
			{:else}
				<box type="child" class="tile tile-full" class:tile-tall={rowSpan >= 2} class:active-tint={active} vexpand valign="fill" hexpand spacing={10} tooltip={tooltip || title}>
					{#if onAction}
						<box width-request={36} height-request={36} hexpand={false} vexpand={false} />
					{:else}
						{@render iconCircleBox(36)}
					{/if}
					{@render sliderCaption()}
				</box>
			{/if}
			{@render leftActionOverlay(false)}
			{#if slider}
				<box type="overlay" valign="start" halign="fill" hexpand margin-top={7} margin-start={50} margin-end={effectiveExpand ? 26 : 10}>
					{@render tileSlider('tile', 'horizontal')}
				</box>
			{/if}
		</SurfaceFrame>
	{:else if bodyClick}
		<SurfaceFrame class="tile-overlay-host" {active} radiusOverride={tallRimRadius} focused={tileFocused}>
			<button
				type="child"
				class="tile tile-full tile-card-btn" class:tile-tall={rowSpan >= 2} class:active-tint={active} class:interactive
				vexpand valign="fill" hexpand focusable cursor="pointer"
				aria-pressed={onAction && !effectiveExpand ? active : undefined} aria-expanded={effectiveExpand ? effectiveExpanded : undefined}
				aria-label={fullAriaLabel} tooltip={tooltip || title} onclick={() => bodyClick()}

				{@attach watchFocus}
			>
				{#if rowSpan >= 2}
					<box orientation="vertical" spacing={6} hexpand vexpand valign="fill">
						<box hexpand valign="start">
							{@render iconCircleBox(36)}
							<box hexpand />
							{#if effectiveExpand}{@render chevron()}{/if}
						</box>
						{@render titleStack(true)}
					</box>
				{:else}
					{@render cardRow(false, false, Boolean(effectiveExpand))}
				{/if}
			</button>
		</SurfaceFrame>
	{:else}
		<box class="tile tile-full" class:active-tint={active} vexpand valign="fill" hexpand spacing={10} tooltip={tooltip || title}>
			{@render iconCircleBox(36)}
			{@render titleStack()}
		</box>
	{/if}
{/snippet}

{#snippet tileContent()}
	{#if tileSkin}
		{@render tileSkin({
			span,
			rowSpan,
			icon,
			iconFilled,
			iconClass,
			title,
			shortTitle,
			subtitle,
			active,
			expanded: effectiveExpanded,
			tooltip,
			actionTooltip,
			slider,
			meter,
			meterRatio,
			meterLabel,
			isCapsule,
			interactive,
			onAction,
			onExpand: effectiveExpand,
			fallback: tileBody
		})}
	{:else}
		{@render tileBody()}
	{/if}
{/snippet}

{#if panel && !onExpand}
	<box hexpand vexpand>
		<PillPopover bind:open={localPopOpen} position={popoverPosition} class={popoverClass} onbind={(w) => (popoverWidget = w)}>
			{@render panel(closeLocalPopover)}
		</PillPopover>
		{@render tileContent()}
	</box>
{:else}
	{@render tileContent()}
{/if}

<style>
	button.tile-card-btn {
		padding: 0 11px 0 9px;
		min-height: 48px;
	}
	button.tile-card-btn.tile-tall {
		padding: 10px 12px;
	}
	.tile-vertical-card {
		padding: 5px 3px 6px 3px;
	}
	button.tile-meter-backdrop {
		border-radius: var(--shell-radius-card);
		background-color: transparent;
		background-image: none;
		border: none;
		box-shadow: none;
		transition: background-color var(--shell-dur-fast) ease;
	}
	button.tile-meter-backdrop:hover {
		background-color: rgba(255, 255, 255, 0.05);
	}
</style>
