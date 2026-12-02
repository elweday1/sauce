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
	import MatIcon from './MatIcon.svelte';
	import MaterialSlider from './MaterialSlider.svelte';
	import type { ControlTileSlider } from '../lib/types.ts';

	let {
		span = 4,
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
		onAction,
		onExpand
	}: {
		span?: number;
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
		onAction?: () => void;
		onExpand?: () => void;
	} = $props();

	let dragging = $state(false);

	const interactive = $derived(Boolean(onExpand || onAction));
	const compactLabel = $derived(shortTitle || slider?.valueLabel || title);
	const bodyClick = $derived(onExpand ?? onAction);
	const hasSplitAction = $derived(Boolean(onAction && (onExpand || slider)));
	const fullAriaLabel = $derived(subtitle ? `${title}, ${subtitle}` : title);
	const maxSubtitleChars = $derived(span >= 6 ? 28 : 16);
	const maxTitleChars = $derived(span >= 6 ? 26 : 15);

	function handleScroll({ dy }: { dy: number }) {
		if (!slider || slider.disabled) return;
		const step = slider.wheelStep ?? 5;
		const min = slider.min ?? 0;
		const max = slider.max ?? 100;
		const next = Math.max(min, Math.min(max, Math.round(slider.value + (dy < 0 ? step : -step))));
		slider.oninput(next);
		slider.onchange?.(next);
	}
</script>

{#if span === 1}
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
{:else if slider || hasSplitAction}
	<!--
		4/8 .. 8/8 Full Interactive Card with Overlay Controls:
		- Base layer: full-card semantic `<button>` triggers `onExpand` (whole card hovers & clicks cleanly!)
		- Overlay layer: left circular `<button>` runs `onAction` (toggle/mute), optional `<MaterialSlider>`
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
				margin-start={56}
				margin-end={onExpand ? 34 : 14}
			>
				<MaterialSlider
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
	<!-- 4/8 .. 8/8 Single-Action / Expand-Only Tile: entire card is one semantic <button> -->
	<button
		class="tile tile-full tile-card-btn"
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
		min-height: 54px;
	}
</style>
