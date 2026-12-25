<script lang="ts">
	/**
	 * Reusable Composable Surface Card (`src/ui/components/SurfaceCard.svelte`).
	 *
	 * Wraps a `.shell-card` box in `<SurfaceFrame>` so any card automatically
	 * participates in `ui.surfaceUnderlay` and `ui.surfaceOverlay` style stacks.
	 */
	import type { Snippet } from 'svelte';
	import SurfaceFrame from './SurfaceFrame.svelte';

	let {
		orientation = 'vertical',
		spacing = 8,
		compact = false,
		active = false,
		tone,
		hexpand = true,
		vexpand = false,
		class: className = '',
		children
	}: {
		orientation?: 'horizontal' | 'vertical';
		spacing?: number;
		compact?: boolean;
		active?: boolean;
		tone?: 'info' | 'secondary' | 'success' | 'warning' | 'danger';
		hexpand?: boolean;
		vexpand?: boolean;
		class?: string;
		children: Snippet;
	} = $props();

	const toneClass = $derived(tone ? `tone-${tone}` : '');
</script>

<SurfaceFrame class="shell-card-frame" {active} {hexpand} {vexpand}>
	<box
		type="child"
		class={['shell-card', toneClass, className, { compact, active }]}
		{orientation}
		{spacing}
		{hexpand}
		{vexpand}
	>
		{@render children()}
	</box>
</SurfaceFrame>
