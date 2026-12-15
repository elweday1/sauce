<script lang="ts">
	/**
	 * Presentation-Aware Scroll Wrapper (`src/ui/components/PanelScroll.svelte`).
	 *
	 * In `'settings'` presentation, renders children inline with zero `<scrolledwindow>`
	 * so the Settings detail pane scrolls smoothly as one continuous document.
	 * In all other presentations (`'popover'`, `'subpage'`, `'tab'`, `'standalone'`),
	 * wraps children in a native GTK4 `<scrolledwindow>`.
	 */
	import type { Snippet } from 'svelte';
	import type { PresentationMode } from '#host';
	import { usePresentation } from '../lib/presentation.ts';

	let {
		presentation,
		vexpand,
		hexpand,
		minContentHeight,
		maxContentHeight,
		propagateNaturalHeight,
		vscrollbarPolicy = 'automatic',
		hscrollbarPolicy = 'never',
		class: className,
		children
	}: {
		presentation?: PresentationMode;
		vexpand?: boolean;
		hexpand?: boolean;
		minContentHeight?: number;
		maxContentHeight?: number;
		propagateNaturalHeight?: boolean;
		vscrollbarPolicy?: string;
		hscrollbarPolicy?: string;
		class?: string;
		children: Snippet;
	} = $props();

	const inheritedMode = usePresentation();
	const resolvedMode = $derived(presentation ?? inheritedMode);
</script>

{#if resolvedMode === 'settings'}
	{@render children()}
{:else}
	<scrolledwindow
		class={className}
		{hexpand}
		{vexpand}
		min-content-height={minContentHeight}
		max-content-height={maxContentHeight}
		propagate-natural-height={propagateNaturalHeight}
		vscrollbar-policy={vscrollbarPolicy}
		hscrollbar-policy={hscrollbarPolicy}
	>
		{@render children()}
	</scrolledwindow>
{/if}
