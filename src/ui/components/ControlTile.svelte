<script lang="ts">
	/**
	 * Accessible Unified Control Center Tile (`src/ui/ControlTile.svelte`).
	 *
	 * Exact click-target & hover ergonomics (matching e985075) with 100% semantic `<button>`s:
	 * - **Entire card** triggers `onExpand` (or `onAction` if non-expandable) with uniform whole-card hover.
	 * - **Left circular icon** (`.tile-icon-circle`) is a dedicated sibling overlay `<button>` for
	 *   primary toggle/action (mute, Wi-Fi on/off, BT on/off) without triggering card expand.
	 * - **Right chevron** (`chevron_right`) is a pure floating visual indicator (not a tiny separate button).
	 * - **Sliders** operate directly via drag/scroll/keyboard in the overlay while the rest of the card
	 *   expands the subpage cleanly.
	 * - ZERO `<box onclick>` — 100% keyboard-accessible & AT-SPI2 compliant.
	 */
	import { onDestroy } from 'svelte';
	import { desktopStyle } from '#gtk';
	import MatIcon from './Icon.svelte';
	import Slider from './Slider.svelte';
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
		slider = null,
		meter = null,
		onAction,
		onExpand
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
		slider?: ControlTileSlider | null;
		meter?: ControlTileMeter | null;
		onAction?: () => void;
		onExpand?: () => void;
	} = $props();

	let dragging = $state(false);
	let longPressTimer: ReturnType<typeof setTimeout> | null = null;
	let longPressTriggered = false;

	function clearLongPress() {
		if (longPressTimer !== null) {
			clearTimeout(longPressTimer);
			longPressTimer = null;
		}
	}

	function handleIconPointerDown(e?: { button?: number }) {
		if (e?.button !== undefined && e.button !== 0) return;
		longPressTriggered = false;
		clearLongPress();
		if (!onExpand) return;
		longPressTimer = setTimeout(() => {
			longPressTimer = null;
			longPressTriggered = true;
			onExpand();
		}, 480);
	}

	function handleIconClick() {
		clearLongPress();
		if (longPressTriggered) {
			longPressTriggered = false;
			return;
		}
		(onAction ?? onExpand)?.();
	}

	onDestroy(() => clearLongPress());

	const isCapsule = $derived(desktopStyle.getToken<string>('indicator.form', 'capsule') === 'capsule');

	const interactive = $derived(Boolean(onExpand || onAction));
	const compactLabel = $derived(shortTitle || slider?.valueLabel || title);
	const bodyClick = $derived(onExpand ?? onAction);
	const hasSplitAction = $derived(Boolean(onAction && (onExpand || slider)));
	const fullAriaLabel = $derived(subtitle ? `${title}, ${subtitle}` : title);
	const maxSubtitleChars = $derived(span >= 6 ? 28 : span >= 4 ? 16 : 11);
	const maxTitleChars = $derived(span >= 6 ? 26 : span >= 4 ? 15 : 10);
	const meterRatio = $derived.by(() => {
		if (!meter) return 0;
		const maxV = meter.max && meter.max > 0 ? meter.max : 100;
		return Math.max(0, Math.min(1, meter.value / maxV));
	});
	const meterLabel = $derived(meter?.label || shortTitle || `${Math.round(meterRatio * 100)}%`);

	function handleScroll({ dy }: { dy: number }): boolean {
		if (!slider || slider.disabled) return false;
		const step = slider.wheelStep ?? 5;
		const min = slider.min ?? 0;
		const max = slider.max ?? 100;
		const next = Math.max(min, Math.min(max, Math.round(slider.value + (dy < 0 ? step : -step))));
		slider.oninput(next);
		slider.onchange?.(next);
		return true;
	}
</script>

{#if slider && rowSpan >= 2 && span <= 2}
	{#if isCapsule}
		<!-- Full-Bleed Vertical Capsule Slider Tile (e.g. 1×2, 2×2, 2×3) -->
		<overlay
			class="tile-overlay-host tile-capsule-slider-host tile-vertical-slider-host"
			vexpand
			valign="fill"
			hexpand
			tooltip={tooltip || title}
			onscroll={handleScroll}
			onrightclick={() => onExpand?.()}
		>
			<box type="child" hexpand vexpand valign="fill" halign="fill">
				<Slider
					size="capsule"
					orientation="vertical"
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
			</box>

			{#if slider.valueLabel}
				<label
					type="overlay"
					halign="center"
					valign="start"
					margin-top={8}
					margin-start={4}
					margin-end={4}
					class="tile-value tile-capsule-val tile-vertical-pct-pill shell-num"
					class:dragging
					ellipsize="end"
					max-width-chars={span <= 1 ? 5 : 8}
					can-target={false}
				>
					{slider.valueLabel}
				</label>
			{/if}

			{#if onAction || onExpand}
				<button
					type="overlay"
					class="tile-icon-circle tile-overlay-action tile-capsule-icon"
					class:on={active}
					class:active
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="end"
					margin-bottom={8}
					focusable
					cursor="pointer"
					aria-pressed={onAction ? active : undefined}
					aria-expanded={!onAction && onExpand ? expanded : undefined}
					aria-label={onExpand && onAction ? `${actionTooltip || title} (hold for details)` : actionTooltip || title}
					tooltip={onAction && onExpand ? `${actionTooltip || title} · Hold or right-click for details` : actionTooltip || `${title} details`}
					onpointerdown={handleIconPointerDown}
					onpointerup={clearLongPress}
					onpointerleave={clearLongPress}
					onclick={handleIconClick}
					onrightclick={() => onExpand?.()}
				>
					<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
				</button>
			{:else}
				<box
					type="overlay"
					class="tile-icon-circle tile-capsule-icon"
					class:on={active}
					class:active
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="end"
					margin-bottom={8}
					can-target={false}
				>
					<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
				</box>
			{/if}
		</overlay>
	{:else}
		<!-- Stacked Non-Capsule Vertical Slider Tile (percentage, fader track, long-press icon) -->
		<box
			class="tile tile-vertical-card"
			orientation="vertical"
			spacing={2}
			hexpand
			vexpand
			valign="fill"
			tooltip={tooltip || title}
			onscroll={handleScroll}
			onrightclick={() => onExpand?.()}
		>
			{#if slider.valueLabel}
				<label
					halign="center"
					valign="start"
					class="tile-value tile-vertical-pct-pill shell-num"
					class:dragging
					ellipsize="end"
					max-width-chars={span <= 1 ? 5 : 8}
					margin-start={2}
					margin-end={2}
				>
					{slider.valueLabel}
				</label>
			{/if}

			<box hexpand vexpand valign="fill" halign="fill">
				<Slider
					size="tile"
					orientation="vertical"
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
			</box>

			{#if onAction || onExpand}
				<button
					class="tile-icon-circle tile-overlay-action"
					class:on={active}
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="end"
					focusable
					cursor="pointer"
					aria-pressed={onAction ? active : undefined}
					aria-expanded={!onAction && onExpand ? expanded : undefined}
					aria-label={onExpand && onAction ? `${actionTooltip || title} (hold for details)` : actionTooltip || title}
					tooltip={onAction && onExpand ? `${actionTooltip || title} · Hold or right-click for details` : actionTooltip || `${title} details`}
					onpointerdown={handleIconPointerDown}
					onpointerup={clearLongPress}
					onpointerleave={clearLongPress}
					onclick={handleIconClick}
					onrightclick={() => onExpand?.()}
				>
					<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
				</button>
			{:else}
				<box
					class="tile-icon-circle"
					class:on={active}
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="end"
				>
					<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
				</box>
			{/if}
		</box>
	{/if}
{:else if !slider && meter && rowSpan >= 2 && span <= 2}
	<!-- Vertical Proportional Fill Meter Tile (e.g. Battery / Storage at 1×2 or 2×2) -->
	<overlay
		class="tile-overlay-host tile-capsule-slider-host tile-meter-host"
		vexpand
		valign="fill"
		hexpand
		tooltip={tooltip || title}
	>
		<box type="child" hexpand vexpand valign="fill" halign="fill">
			<TileFillMeter ratio={meterRatio} orientation="vertical" tone={meter.tone ?? 'primary'} />
		</box>

		{#if bodyClick}
			<button
				type="overlay"
				class="tile-meter-backdrop tile-full tile-card-btn"
				vexpand
				valign="fill"
				hexpand
				focusable
				cursor="pointer"
				aria-expanded={onExpand ? expanded : undefined}
				aria-label={fullAriaLabel}
				tooltip={tooltip || title}
				onclick={() => bodyClick()}
				onrightclick={() => onAction?.()}
			/>
		{/if}

		<label
			type="overlay"
			halign="center"
			valign="start"
			margin-top={8}
			margin-start={4}
			margin-end={4}
			class="tile-value tile-capsule-val tile-vertical-pct-pill shell-num"
			ellipsize="end"
			max-width-chars={span <= 1 ? 5 : 8}
			can-target={false}
		>
			{meterLabel}
		</label>

		{#if onAction}
			<button
				type="overlay"
				class="tile-icon-circle tile-overlay-action"
				class:on={active}
				class:tile-capsule-icon={isCapsule}
				class:active
				width-request={34}
				height-request={34}
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="end"
				margin-bottom={8}
				focusable
				cursor="pointer"
				aria-pressed={active}
				aria-label={actionTooltip || title}
				tooltip={actionTooltip || title}
				onclick={() => onAction()}
			>
				<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
			</button>
		{:else}
			<box
				type="overlay"
				class="tile-icon-circle"
				class:on={active}
				class:tile-capsule-icon={isCapsule}
				class:active
				width-request={34}
				height-request={34}
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="end"
				margin-bottom={8}
				can-target={false}
			>
				<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
			</box>
		{/if}
	</overlay>
{:else if span === 1}
	<!-- 1/8 Compact Icon Square -->
	<button
		class="tile tile-slot-1"
		class:active
		vexpand
		valign="fill"
		halign="fill"
		focusable
		aria-pressed={onAction ? active : undefined}
		aria-expanded={!onAction && onExpand ? expanded : undefined}
		aria-label={fullAriaLabel}
		cursor={interactive ? 'pointer' : undefined}
		tooltip={tooltip || title}
		onclick={() => (onAction ?? onExpand)?.()}
		onrightclick={() => onExpand?.()}
		onscroll={slider ? handleScroll : undefined}
	>
		<MatIcon name={icon} size={18} filled={iconFilled} center class={active ? '' : iconClass} />
	</button>
{:else if span === 2}
	<!-- 2/8 Compact Pill -->
	<button
		class="tile tile-slot-2"
		class:active
		vexpand
		valign="fill"
		halign="fill"
		focusable
		aria-pressed={onAction ? active : undefined}
		aria-expanded={onExpand ? expanded : undefined}
		aria-label={fullAriaLabel}
		cursor={interactive ? 'pointer' : undefined}
		tooltip={tooltip || title}
		onclick={() => (onExpand ?? onAction)?.()}
		onrightclick={() => onAction?.()}
		onscroll={slider ? handleScroll : undefined}
	>
		<box hexpand vexpand spacing={6} halign="center" valign="center">
			<MatIcon name={icon} size={17} filled={iconFilled} class={active ? '' : iconClass} />
			<label class="tile-compact-lbl shell-num" ellipsize="end" max-width-chars={7}>
				{compactLabel}
			</label>
		</box>
	</button>
{:else if isCapsule && slider && span >= 3}
	<!-- Theme Capsule Slider: full-bleed slider preserving active theme corner geometry -->
	<overlay
		class="tile-overlay-host tile-capsule-slider-host"
		vexpand
		valign="fill"
		hexpand
		onscroll={handleScroll}
	>
		<box type="child" hexpand vexpand valign="fill" halign="fill">
			<Slider
				size="capsule"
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
		</box>

		{#if onAction}
			<button
				type="overlay"
				class="tile-icon-circle tile-overlay-action tile-capsule-icon"
				class:active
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
				<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
			</button>
		{:else}
			<box
				type="overlay"
				class="tile-icon-circle tile-capsule-icon"
				class:active
				width-request={36}
				height-request={36}
				hexpand={false}
				vexpand={false}
				halign="start"
				valign="center"
				margin-start={10}
				can-target={false}
			>
				<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
			</box>
		{/if}

		<centerbox
			type="overlay"
			hexpand
			vexpand={false}
			halign="fill"
			valign="center"
			margin-start={56}
			margin-end={onExpand ? 40 : 16}
			can-target={false}
		>
			<label
				type="start"
				xalign={0}
				class="tile-capsule-title"
				ellipsize="end"
				width-chars={1}
				max-width-chars={maxTitleChars}
			>
				{subtitle || title}
			</label>
			{#if slider.valueLabel}
				<label type="end" xalign={1} class="tile-value tile-capsule-val shell-num" class:dragging>
					{slider.valueLabel}
				</label>
			{/if}
		</centerbox>

		{#if onExpand}
			<button
				type="overlay"
				class="tile-capsule-expand-btn"
				width-request={28}
				height-request={28}
				hexpand={false}
				vexpand={false}
				halign="end"
				valign="center"
				margin-end={8}
				focusable
				cursor="pointer"
				aria-expanded={expanded}
				aria-label={`${title} — open settings`}
				tooltip={`${title} details`}
				onclick={() => onExpand()}
			>
				<MatIcon name="chevron_right" size={16} class="tile-chevron" />
			</button>
		{/if}
	</overlay>
{:else if !slider && meter && span >= 3}
	<!-- Horizontal Proportional Fill Meter Tile (e.g. 3×1 .. 8×2 Battery / Storage) -->
	<overlay
		class="tile-overlay-host tile-capsule-slider-host tile-meter-host"
		vexpand
		valign="fill"
		hexpand
		tooltip={tooltip || title}
	>
		<box type="child" hexpand vexpand valign="fill" halign="fill">
			<TileFillMeter ratio={meterRatio} orientation="horizontal" tone={meter.tone ?? 'primary'} />
		</box>

		{#if bodyClick}
			<button
				type="overlay"
				class="tile-meter-backdrop tile-full tile-card-btn"
				vexpand
				valign="fill"
				hexpand
				focusable
				cursor="pointer"
				aria-pressed={onAction && !onExpand ? active : undefined}
				aria-expanded={onExpand ? expanded : undefined}
				aria-label={onExpand ? `${fullAriaLabel} — open settings` : fullAriaLabel}
				tooltip={tooltip || title}
				onclick={() => bodyClick()}
			>
				<box spacing={10} hexpand valign="center">
					{#if onAction && onExpand}
						<box width-request={36} height-request={36} hexpand={false} vexpand={false} />
					{:else}
						<box
							class="tile-icon-circle"
							class:on={active}
							width-request={36}
							height-request={36}
							hexpand={false}
							vexpand={false}
							halign="start"
							valign="center"
						>
							<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
						</box>
					{/if}
					<box orientation="vertical" spacing={1} hexpand valign="center">
						<label
							xalign={0}
							class="tile-title shell-num"
							ellipsize="end"
							width-chars={1}
							max-width-chars={maxTitleChars}
						>
							{title}
						</label>
						{#if subtitle}
							<label
								xalign={0}
								class="tile-subtitle shell-num"
								ellipsize="end"
								width-chars={1}
								max-width-chars={maxSubtitleChars}
							>
								{subtitle}
							</label>
						{/if}
					</box>
					{#if onExpand}
						<box hexpand={false} vexpand={false} halign="end" valign="center">
							<MatIcon name="chevron_right" size={16} class="tile-chevron" />
						</box>
					{/if}
				</box>
			</button>
		{:else}
			<box
				type="overlay"
				class="tile-full"
				vexpand
				valign="fill"
				hexpand
				spacing={10}
				can-target={false}
			>
				<box
					class="tile-icon-circle"
					class:on={active}
					width-request={36}
					height-request={36}
					hexpand={false}
					vexpand={false}
					halign="start"
					valign="center"
				>
					<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
				</box>
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="tile-title shell-num" ellipsize="end" width-chars={1} max-width-chars={maxTitleChars}>
						{title}
					</label>
					{#if subtitle}
						<label xalign={0} class="tile-subtitle shell-num" ellipsize="end" width-chars={1} max-width-chars={maxSubtitleChars}>
							{subtitle}
						</label>
					{/if}
				</box>
			</box>
		{/if}

		{#if onAction && onExpand}
			<button
				type="overlay"
				class="tile-icon-circle tile-overlay-action"
				class:on={active}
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
				<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
			</button>
		{/if}
	</overlay>
{:else if slider || hasSplitAction}
	<!--
		4/8 .. 8/8 Full Interactive Card with Overlay Controls:
		- Base layer: full-card semantic `<button>` triggers `onExpand` (whole card hovers & clicks cleanly!)
		- Overlay layer: left circular `<button>` runs `onAction` (toggle/mute), optional `<Slider>`
		  handles drag/scroll/keyboard, while non-interactive text & floating chevron pass pointer events
		  straight through to the full-card expand button!
	-->
	<overlay
		class="tile-overlay-host"
		vexpand
		valign="fill"
		hexpand
	>
		{#if bodyClick}
			<button
				type="child"
				class="tile tile-full tile-card-btn"
				class:active-tint={active}
				class:interactive
				vexpand
				valign="fill"
				hexpand
				focusable
				cursor="pointer"
				aria-expanded={onExpand ? expanded : undefined}
				aria-label={onExpand ? `${fullAriaLabel} — open settings` : fullAriaLabel}
				tooltip={tooltip || title}
				onclick={() => bodyClick()}
			>
				<!-- Visual content inside base button (for non-slider split tiles, renders text + floating chevron cleanly) -->
				<box spacing={10} hexpand valign="center">
					<!-- Reserve 36x36 slot for overlay icon button (or display badge when !onAction) -->
					{#if onAction}
						<box width-request={36} height-request={36} hexpand={false} vexpand={false} />
					{:else}
						<box
							class="tile-icon-circle"
							class:on={active}
							width-request={36}
							height-request={36}
							hexpand={false}
							vexpand={false}
							halign="start"
							valign="center"
						>
							<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
						</box>
					{/if}

					{#if slider}
						<!-- Slider track lives in overlay so dragging never triggers card button; subtitle/value sit cleanly below -->
						<box orientation="vertical" spacing={2} hexpand valign="center">
							<box height-request={22} hexpand />
							<centerbox>
								<label
									type="start"
									xalign={0}
									class="tile-subtitle"
									ellipsize="end"
									width-chars={1}
									max-width-chars={maxSubtitleChars}
								>
									{subtitle || title}
								</label>
								{#if slider.valueLabel}
									<label type="end" xalign={1} class="tile-value shell-num" class:dragging>
										{slider.valueLabel}
									</label>
								{/if}
							</centerbox>
						</box>
					{:else}
						<box orientation="vertical" spacing={1} hexpand valign="center">
							<label
								xalign={0}
								class="tile-title shell-num"
								ellipsize="end"
								width-chars={1}
								max-width-chars={maxTitleChars}
							>
								{title}
							</label>
							{#if subtitle}
								<label
									xalign={0}
									class="tile-subtitle shell-num"
									ellipsize="end"
									width-chars={1}
									max-width-chars={maxSubtitleChars}
								>
									{subtitle}
								</label>
							{/if}
						</box>
					{/if}

					{#if onExpand}
						<box hexpand={false} vexpand={false} halign="end" valign="center">
							<MatIcon name="chevron_right" size={16} class="tile-chevron" />
						</box>
					{/if}
				</box>
			</button>
		{:else}
			<!-- Non-expandable slider card -->
			<box
				type="child"
				class="tile tile-full"
				class:active-tint={active}
				vexpand
				valign="fill"
				hexpand
				spacing={10}
				tooltip={tooltip || title}
			>
				{#if onAction}
					<box width-request={36} height-request={36} hexpand={false} vexpand={false} />
				{:else}
					<box
						class="tile-icon-circle"
						class:on={active}
						width-request={36}
						height-request={36}
						hexpand={false}
						vexpand={false}
						halign="start"
						valign="center"
					>
						<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
					</box>
				{/if}
				<box orientation="vertical" spacing={2} hexpand valign="center">
					<box height-request={22} hexpand />
					<centerbox>
						<label
							type="start"
							xalign={0}
							class="tile-subtitle"
							ellipsize="end"
							width-chars={1}
							max-width-chars={maxSubtitleChars}
						>
							{subtitle || title}
						</label>
						{#if slider?.valueLabel}
							<label type="end" xalign={1} class="tile-value shell-num" class:dragging>
								{slider.valueLabel}
							</label>
						{/if}
					</centerbox>
				</box>
			</box>
		{/if}

		<!-- Overlay Layer 1: Left Circular Action Toggle Button -->
		{#if onAction}
			<button
				type="overlay"
				class="tile-icon-circle tile-overlay-action"
				class:on={active}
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
				<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
			</button>
		{/if}

		<!-- Overlay Layer 2: Interactive Slider Track (positioned cleanly over the upper half of the center column) -->
		{#if slider}
			<box
				type="overlay"
				valign="start"
				halign="fill"
				hexpand
				margin-top={7}
				margin-start={50}
				margin-end={onExpand ? 26 : 10}
			>
				<Slider
					size="tile"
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
			</box>
		{/if}
	</overlay>
{:else if bodyClick}
	<!-- 4/8 .. 8/8 Single-Action / Expand-Only Tile (supports 2D tall card when rowSpan >= 2): entire card is one semantic <button> -->
	<button
		class="tile tile-full tile-card-btn"
		class:tile-tall={rowSpan >= 2}
		class:active-tint={active}
		class:interactive
		vexpand
		valign="fill"
		hexpand
		focusable
		cursor="pointer"
		aria-pressed={onAction && !onExpand ? active : undefined}
		aria-expanded={onExpand ? expanded : undefined}
		aria-label={fullAriaLabel}
		tooltip={tooltip || title}
		onclick={() => bodyClick()}
	>
		{#if rowSpan >= 2}
			<box orientation="vertical" spacing={6} hexpand vexpand valign="fill">
				<box hexpand valign="start">
					<box
						class="tile-icon-circle"
						class:on={active}
						width-request={36}
						height-request={36}
						hexpand={false}
						vexpand={false}
						halign="start"
						valign="center"
					>
						<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
					</box>
					<box hexpand />
					{#if onExpand}
						<box hexpand={false} vexpand={false} halign="end" valign="center">
							<MatIcon name="chevron_right" size={16} class="tile-chevron" />
						</box>
					{/if}
				</box>
				<box orientation="vertical" spacing={2} hexpand vexpand valign="end">
					<label
						xalign={0}
						class="tile-title shell-num"
						ellipsize="end"
						width-chars={1}
						max-width-chars={maxTitleChars}
					>
						{title}
					</label>
					{#if subtitle}
						<label
							xalign={0}
							class="tile-subtitle shell-num"
							wrap={true}
							lines={2}
							ellipsize="end"
							width-chars={1}
							max-width-chars={maxSubtitleChars}
						>
							{subtitle}
						</label>
					{/if}
				</box>
			</box>
		{:else}
			<box spacing={10} hexpand valign="center">
				<box
					class="tile-icon-circle"
					class:on={active}
					width-request={36}
					height-request={36}
					hexpand={false}
					vexpand={false}
					halign="start"
					valign="center"
				>
					<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
				</box>
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label
						xalign={0}
						class="tile-title shell-num"
						ellipsize="end"
						width-chars={1}
						max-width-chars={maxTitleChars}
					>
						{title}
					</label>
					{#if subtitle}
						<label
							xalign={0}
							class="tile-subtitle shell-num"
							ellipsize="end"
							width-chars={1}
							max-width-chars={maxSubtitleChars}
						>
							{subtitle}
						</label>
					{/if}
				</box>
				{#if onExpand}
					<box hexpand={false} vexpand={false} halign="end" valign="center">
						<MatIcon name="chevron_right" size={16} class="tile-chevron" />
					</box>
				{/if}
			</box>
		{/if}
	</button>
{:else}
	<!-- Pure display tile (non-interactive) -->
	<box
		class="tile tile-full"
		class:active-tint={active}
		vexpand
		valign="fill"
		hexpand
		spacing={10}
		tooltip={tooltip || title}
	>
		<box
			class="tile-icon-circle"
			class:on={active}
			width-request={36}
			height-request={36}
			hexpand={false}
			vexpand={false}
			halign="start"
			valign="center"
		>
			<MatIcon name={icon} size={17} filled={iconFilled} center class={active ? '' : iconClass} />
		</box>
		<box orientation="vertical" spacing={1} hexpand valign="center">
			<label
				xalign={0}
				class="tile-title shell-num"
				ellipsize="end"
				width-chars={1}
				max-width-chars={maxTitleChars}
			>
				{title}
			</label>
			{#if subtitle}
				<label
					xalign={0}
					class="tile-subtitle shell-num"
					ellipsize="end"
					width-chars={1}
					max-width-chars={maxSubtitleChars}
				>
					{subtitle}
				</label>
			{/if}
		</box>
	</box>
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
