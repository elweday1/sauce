<script lang="ts">
	/**
	 * Unified Control Center Tile (`ControlTile.svelte`).
	 *
	 * Single consistent API & pixel-perfect layout geometry across ALL Control Center tiles
	 * and ALL column spans (1, 2, 4, 6, 8):
	 *  - `icon`: Material symbol name (always dead-center inside a 36×36 circle for span >= 4)
	 *  - `onAction`: primary action / toggle (bound to the icon circle on split tiles, or full tile)
	 *  - `title` / `subtitle`: crisp left-aligned typography with uniform vertical rhythm
	 *  - `slider` (optional): replaces the `title` slot with a consistent `size="tile"` MaterialSlider
	 *    so Brightness, Audio Output, Audio Input, etc. share IDENTICAL track height, padding, and alignment
	 *  - `onExpand` (optional): opens a detail subpage when clicking the tile body and renders a
	 *    consistent right-aligned chevron (`>`)
	 */
	import MatIcon from '../../components/MatIcon.svelte';
	import MaterialSlider from '../../components/MaterialSlider.svelte';
	import type { ControlTileSlider } from '../types.js';

	let {
		span = 4,
		icon,
		iconFilled = false,
		iconClass = '',
		title,
		shortTitle = '',
		subtitle = '',
		active = false,
		tooltip = '',
		actionTooltip = '',
		slider = null,
		onAction,
		onExpand
	}: {
		span: number;
		icon: string;
		iconFilled?: boolean;
		iconClass?: string;
		title: string;
		shortTitle?: string;
		subtitle?: string;
		active?: boolean;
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
	const maxSubtitleChars = $derived(span >= 6 ? 28 : 16);
	const maxTitleChars = $derived(span >= 6 ? 26 : 15);

	function handleScroll({ dy }: { dy: number }) {
		if (!slider) return;
		const step = slider.wheelStep ?? 5;
		const min = slider.min ?? 0;
		const max = slider.max ?? 100;
		const next = Math.max(min, Math.min(max, Math.round(slider.value + (dy < 0 ? step : -step))));
		slider.oninput(next);
	}
</script>

{#if span === 1}
	<!-- 1/8 Compact Icon Square -->
	<button
		class="ct-tile ct-slot-1"
		class:active
		vexpand
		valign="fill"
		halign="fill"
		cursor={interactive ? 'pointer' : undefined}
		tooltip={tooltip || title}
		onclick={() => (onAction ?? onExpand)?.()}
		onrightclick={() => onExpand?.()}
		onscroll={slider ? handleScroll : undefined}
	>
		<box hexpand vexpand halign="center" valign="center">
			<MatIcon name={icon} size={18} filled={iconFilled} class={active ? '' : iconClass} />
		</box>
	</button>
{:else if span === 2}
	<!-- 2/8 Compact Pill -->
	<button
		class="ct-tile ct-slot-2"
		class:active
		vexpand
		valign="fill"
		halign="fill"
		cursor={interactive ? 'pointer' : undefined}
		tooltip={tooltip || title}
		onclick={() => (onExpand ?? onAction)?.()}
		onrightclick={() => onAction?.()}
		onscroll={slider ? handleScroll : undefined}
	>
		<box hexpand vexpand spacing={6} halign="center" valign="center">
			<MatIcon name={icon} size={17} filled={iconFilled} class={active ? '' : iconClass} />
			<label class="ct-compact-lbl dms-num" ellipsize="end" max-width-chars={7}>
				{compactLabel}
			</label>
		</box>
	</button>
{:else}
	<!-- 4/8 .. 8/8 Unified Standard Tile -->
	<box
		class="ct-tile ct-full"
		class:active-tint={active}
		class:interactive
		vexpand
		valign="fill"
		hexpand
		spacing={10}
		cursor={bodyClick ? 'pointer' : undefined}
		tooltip={tooltip || title}
		onclick={bodyClick ? () => bodyClick() : undefined}
		onscroll={slider ? handleScroll : undefined}
	>
		<!-- Left 36×36 Circular Icon (always dead-center whether clickable toggle or display badge!) -->
		{#if hasSplitAction && onAction}
			<button
				class="ct-icon-circle"
				class:on={active}
				width-request={36}
				height-request={36}
				hexpand={false}
				vexpand={false}
				halign="start"
				valign="center"
				tooltip={actionTooltip || title}
				onclick={() => onAction()}
			>
				<box hexpand vexpand halign="center" valign="center">
					<MatIcon name={icon} size={17} filled={iconFilled} class={active ? '' : iconClass} />
				</box>
			</button>
		{:else}
			<box
				class="ct-icon-circle"
				class:on={active}
				width-request={36}
				height-request={36}
				hexpand={false}
				vexpand={false}
				halign="start"
				valign="center"
			>
				<box hexpand vexpand halign="center" valign="center">
					<MatIcon name={icon} size={17} filled={iconFilled} class={active ? '' : iconClass} />
				</box>
			</box>
		{/if}

		<!-- Center Content Column: EITHER [Slider + Subtitle] OR [Title + Subtitle] -->
		<box orientation="vertical" spacing={slider ? 2 : 1} hexpand valign="center">
			{#if slider}
				<MaterialSlider
					size="tile"
					min={slider.min ?? 0}
					max={slider.max ?? 100}
					step={slider.step ?? 1}
					wheelStep={slider.wheelStep ?? 5}
					muted={Boolean(slider.muted)}
					value={slider.value}
					oninput={slider.oninput}
					ondragstate={(d: boolean) => (dragging = d)}
				/>
				<centerbox>
					<label
						type="start"
						xalign={0}
						class="ct-subtitle"
						ellipsize="end"
						width-chars={1}
						max-width-chars={maxSubtitleChars}
					>
						{subtitle || title}
					</label>
					{#if slider.valueLabel}
						<label
							type="end"
							xalign={1}
							class="ct-value dms-num"
							class:dragging
						>
							{slider.valueLabel}
						</label>
					{/if}
				</centerbox>
			{:else}
				<label
					xalign={0}
					class="ct-title dms-num"
					ellipsize="end"
					width-chars={1}
					max-width-chars={maxTitleChars}
				>
					{title}
				</label>
				{#if subtitle}
					<label
						xalign={0}
						class="ct-subtitle dms-num"
						ellipsize="end"
						width-chars={1}
						max-width-chars={maxSubtitleChars}
					>
						{subtitle}
					</label>
				{/if}
			{/if}
		</box>

		<!-- Right Expand Chevron (uniformly aligned across every expandable tile!) -->
		{#if onExpand}
			<box hexpand={false} vexpand={false} halign="end" valign="center">
				<MatIcon name="chevron_right" size={16} class="ct-chevron" />
			</box>
		{/if}
	</box>
{/if}