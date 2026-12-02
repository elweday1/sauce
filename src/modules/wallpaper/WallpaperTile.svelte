<script lang="ts">
	/**
	 * Uniform Wallpaper Quick-Tool ControlTile
	 * (`src/modules/wallpaper/WallpaperTile.svelte`).
	 */
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { wallpaperStore } from './wallpaper-store.svelte.ts';

	let {
		ctx = null,
		span = 1,
		expanded = false,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext | null;
		span?: number;
		expanded?: boolean;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? wallpaperStore.ctx);
	const isActive = $derived(wallpaperStore.pickerOpen);

	function handleOpen() {
		(onClose ?? onclose)?.();
		if (resolvedCtx) {
			resolvedCtx.emit('wallpaper:open');
		} else {
			wallpaperStore.openPicker();
		}
	}
</script>

<ControlTile
	{span}
	icon="wallpaper"
	iconFilled={isActive}
	title="Wallpapers"
	shortTitle="Walls"
	subtitle="Browse & theme"
	active={isActive}
	{expanded}
	tooltip="Wallpapers · Browse per-monitor wallpapers & theme sync"
	actionTooltip="Open Wallpaper Picker"
	onAction={handleOpen}
/>
