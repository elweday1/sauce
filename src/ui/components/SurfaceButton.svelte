<script lang="ts">
	/**
	 * Reusable Composable Surface Button (`src/ui/components/SurfaceButton.svelte`).
	 *
	 * Pairs an accessible GTK `<button>` with `<SurfaceFrame>` so icon buttons,
	 * pills, and primary actions automatically inherit `ui.surfaceUnderlay` and
	 * `ui.surfaceOverlay` layers with zero boilerplate or material coupling.
	 */
	import type { Snippet } from 'svelte';
	import SurfaceFrame from './SurfaceFrame.svelte';

	let {
		variant = 'icon',
		size = 'sm',
		tone,
		active = false,
		danger = false,
		disabled = false,
		width,
		height,
		hexpand = false,
		vexpand = false,
		halign = 'center',
		valign = 'center',
		class: className = '',
		ariaLabel,
		tooltip,
		onclick,
		onrightclick,
		children
	}: {
		variant?: 'icon' | 'pill' | 'primary' | 'standard';
		size?: 'xs' | 'sm' | 'md';
		tone?: 'info' | 'secondary' | 'success' | 'warning' | 'danger';
		active?: boolean;
		danger?: boolean;
		disabled?: boolean;
		width?: number;
		height?: number;
		hexpand?: boolean;
		vexpand?: boolean;
		halign?: 'start' | 'center' | 'end' | 'fill';
		valign?: 'start' | 'center' | 'end' | 'fill';
		class?: string;
		ariaLabel?: string;
		tooltip?: string;
		onclick?: () => void;
		onrightclick?: () => void;
		children: Snippet;
	} = $props();

	const baseClass = $derived(
		variant === 'icon'
			? `shell-icon-btn ${size}`
			: variant === 'pill'
				? 'shell-pill'
				: variant === 'primary'
					? 'shell-btn-primary'
					: 'shell-btn'
	);
	const toneClass = $derived(tone ? `tone-${tone}` : '');
</script>

<SurfaceFrame class="shell-surface-btn-frame" {active} {hexpand} {vexpand} {halign} {valign}>
	<button
		type="child"
		class={[baseClass, toneClass, className, { active, on: active, danger }]}
		width-request={width}
		height-request={height}
		{hexpand}
		{vexpand}
		{halign}
		{valign}
		focusable={!disabled}
		{disabled}
		aria-label={ariaLabel}
		{tooltip}
		{onclick}
		{onrightclick}
	>
		{@render children()}
	</button>
</SurfaceFrame>
