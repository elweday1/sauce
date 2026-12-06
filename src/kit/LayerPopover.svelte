<script lang="ts">
	/**
	 * Backwards-compatible alias forwarding to `KitPopover` (`src/kit/LayerPopover.svelte`).
	 * Native GTK4 `Gtk.Popover` (`xdg_popup`) handles compositor grab, positioning, cascade close,
	 * and per-popover Wayland blur via `libwayland_blur.so`.
	 */
	import type { Snippet } from 'svelte';
	import type { AnchorPlacement } from './anchoring.ts';
	import KitPopover from './KitPopover.svelte';

	let {
		open = $bindable(false),
		anchorWidget,
		placement = 'bottom',
		offsetPx = 12,
		blur = true,
		blurRadius = 'popover',
		reduceMotion = false,
		scrollable = true,
		width,
		minWidth,
		maxWidth = 520,
		maxHeight = 580,
		highContrast = false,
		class: className = '',
		onOpenChange,
		children
	}: {
		open?: boolean;
		anchorWidget?: any;
		placement?: AnchorPlacement;
		offsetPx?: number;
		crossOffsetPx?: number;
		padding?: number;
		namespace?: string;
		blur?: boolean;
		blurRadius?: 0 | 8 | 10 | 12 | 13 | 14 | 16 | 18 | 20 | 22 | 24 | 28 | 'popover' | 'card' | 'modal';
		reduceMotion?: boolean;
		scrollable?: boolean;
		nested?: boolean;
		width?: number;
		minWidth?: number;
		maxWidth?: number;
		maxHeight?: number;
		highContrast?: boolean;
		class?: string;
		onOpenChange?: (next: boolean) => void;
		children?: Snippet;
	} = $props();
</script>

<KitPopover
	bind:open
	{anchorWidget}
	{placement}
	{offsetPx}
	{blur}
	{blurRadius}
	{reduceMotion}
	{scrollable}
	{width}
	{minWidth}
	{maxWidth}
	{maxHeight}
	{highContrast}
	class={className}
	{onOpenChange}
>
	{@render children?.()}
</KitPopover>
