<script lang="ts">
	import LabBar from './LabBar.svelte';
	import LabWallpaper from './LabWallpaper.svelte';
	import LabWindow from './LabWindow.svelte';
	import { labState } from './lab-state.svelte.ts';

	let {
		windowOnly = false,
		smoke = false
	}: {
		windowOnly?: boolean;
		smoke?: boolean;
	} = $props();

	$effect(() => {
		labState.syncTheme();
	});
</script>

{#if !smoke && !windowOnly}
	<LabWallpaper />
{/if}

{#if !windowOnly}
	<LabBar />
{/if}

{#if !smoke || windowOnly}
	<LabWindow />
{/if}
