<script lang="ts">
	/**
	 * Media Spectrum Equalizer wrapper (`src/modules/media/MediaVisualizer.svelte`).
	 *
	 * Delegates directly to the shared GPU `#ui` `<AudioVisualizer />` primitive so
	 * all theme tokens (`indicator.form`, `shape.corner`, `material.finish`,
	 * `emphasis.contentTint`, palette, reduced motion) stay in sync everywhere.
	 */
	import { AudioVisualizer, type Rgb01 } from '#ui';

	let {
		playing = false,
		paused = false,
		levels,
		barCount = 6,
		width = 24,
		height = 15,
		accentRgb
	}: {
		playing?: boolean;
		paused?: boolean;
		/** Real normalized spectrum levels (`0..1`) streamed from CAVA. */
		levels?: readonly number[];
		barCount?: number;
		width?: number;
		height?: number;
		accentRgb?: Rgb01;
	} = $props();
</script>

<AudioVisualizer {playing} {paused} {levels} {barCount} {width} {height} {accentRgb} />
