<script lang="ts">
	/**
	 * Presentation Context Boundary (`src/ui/components/PresentationScope.svelte`).
	 *
	 * Supplies `PresentationMode` via Svelte context so nested primitives (`PanelScroll`,
	 * `PopoverHeader`, etc.) automatically adapt to `'settings'`, `'popover'`, `'subpage'`,
	 * `'tab'`, or `'standalone'` without prop drilling.
	 */
	import { untrack, type Snippet } from 'svelte';
	import type { PresentationMode } from '#host';
	import { providePresentation } from '../lib/presentation.ts';

	let {
		mode,
		children
	}: {
		mode: PresentationMode;
		children: Snippet;
	} = $props();

	providePresentation(untrack(() => mode));
</script>

{@render children()}
