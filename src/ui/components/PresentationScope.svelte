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
	import { provideEmbeddedChrome, providePresentation, type ViewHeaderSink } from '../lib/presentation.ts';

	let {
		mode,
		chromeless = false,
		headerSink,
		children
	}: {
		mode: PresentationMode;
		/** When `true`, embedded `PanelShell` children suppress duplicate headers & outer chrome. */
		chromeless?: boolean;
		/** Receives the embedded view's header data so the host can render it. */
		headerSink?: ViewHeaderSink;
		children: Snippet;
	} = $props();

	providePresentation(untrack(() => mode));
	provideEmbeddedChrome(untrack(() => chromeless), untrack(() => headerSink));
</script>

{@render children()}
