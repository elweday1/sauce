<script lang="ts">
	/**
	 * Generic Composable Surface Frame (`src/ui/components/SurfaceFrame.svelte`).
	 *
	 * Wraps any surface widget in a GTK `<overlay>` and renders:
	 * - `ui.surfaceUnderlay` stack (behind content: e.g. paper grain, tint wash, drafting grid)
	 * - the widget `children`
	 * - `ui.surfaceOverlay` stack (above content: e.g. Fresnel rim, inner glow, foil sheen, noise)
	 *
	 * Multiple `role: "style"` layers stack cleanly via `resolveLayerStack()`.
	 * Callers stay 100% decoupled from materials, rims, shaders, and slots.
	 */
	import type { Snippet } from 'svelte';
	import { resolveLayerStack } from '../lib/slots.svelte.ts';

	let {
		class: className = 'surface-frame',
		active = false,
		focused = false,
		radiusOverride,
		overlay = true,
		hexpand = true,
		vexpand = true,
		halign,
		valign = 'fill',
		children
	}: {
		class?: string;
		active?: boolean;
		/**
		 * The framed widget currently has focus. The overlay stack (rim) is hidden while
		 * focused so the CSS focus ring is the single visible ring — no rim + ring double
		 * outline, and both follow the same radius.
		 */
		focused?: boolean;
		radiusOverride?: number;
		/**
		 * Render the `ui.surfaceOverlay` stack (Fresnel rim, inner glow). Set `false` for
		 * interactive tiles and icon buttons: a rim around every cell reads as a stray
		 * border over the shared glass surface instead of a material edge.
		 */
		overlay?: boolean;
		hexpand?: boolean;
		vexpand?: boolean;
		halign?: 'start' | 'center' | 'end' | 'fill';
		valign?: 'start' | 'center' | 'end' | 'fill';
		children: Snippet;
	} = $props();

	const underlays = $derived(resolveLayerStack('ui.surfaceUnderlay'));
	const overlays = $derived(overlay ? resolveLayerStack('ui.surfaceOverlay') : []);
</script>

<overlay class={className} {hexpand} {vexpand} {halign} {valign}>
	{#each underlays as layer (layer.id)}
		{@render layer.snippet({ active, radiusOverride, slot: 'underlay' })}
	{/each}
	{@render children()}
	{#each overlays as layer (layer.id)}
		{@render layer.snippet({ active: active || focused, radiusOverride, slot: 'overlay' })}
	{/each}
</overlay>
