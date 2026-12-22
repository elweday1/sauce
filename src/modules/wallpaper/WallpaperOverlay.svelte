<script lang="ts">
	/**
	 * Standalone Wallpaper Overlay + Per-Monitor Background & Niri Overview Backdrops
	 * (`src/modules/wallpaper/WallpaperOverlay.svelte`).
	 */
	import type { ModuleContext } from '#host';
	import {
		evictThumbnailCache,
		MatIcon,
		OverlayShell,
		useMonitorMetrics
	} from '#ui';
	import OverviewBackdrop from './OverviewBackdrop.svelte';
	import WallpaperBackdrop from './WallpaperBackdrop.svelte';
	import WallpaperPanel from './WallpaperPanel.svelte';
	import { wallpaperStore } from './wallpaper-store.svelte.ts';

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	const compositor = $derived(wallpaperStore.getCompositor(ctx));
	const hasOverview = $derived(Boolean(compositor?.overview));
	const overviewOpen = $derived(Boolean(compositor?.overview?.isOpen));

	const monMetrics = useMonitorMetrics({ getMonitor: () => monitor });
	const monitors = $derived.by(() => {
		const list = monMetrics.monitors;
		if (list.length > 0) {
			return list.map((s, i) => ({
				key: s.edidKey || s.connector || `mon-${i}`,
				monitor: s.monitor,
				width: s.width,
				height: s.height,
				scale: s.scale
			}));
		}
		return monitor
			? [{ key: 'primary', monitor, width: undefined, height: undefined, scale: undefined }]
			: [];
	});
	const dialogWidth = $derived(monMetrics.dialogWidth(564, 280, 32));
</script>

<!-- Per-Monitor Built-in Wallpaper & Optional Overview Backdrop Surfaces -->
{#each monitors as entry (entry.key)}
	<WallpaperBackdrop
		monitor={entry.monitor}
		width={entry.width}
		height={entry.height}
		scale={entry.scale}
	/>
	{#if hasOverview && overviewOpen}
		<OverviewBackdrop
			monitor={entry.monitor}
			width={entry.width}
			height={entry.height}
			scale={entry.scale}
			active={overviewOpen}
		/>
	{/if}
{/each}

<!-- Floating Modal Wallpaper Picker -->
<OverlayShell
	open={wallpaperStore.pickerOpen}
	onClose={() => wallpaperStore.closePicker()}
	namespace="shell-wallpapers"
	ariaLabel="Wallpapers picker"
	dismissLabel="Close wallpaper picker"
	{monitor}
	windowClass="shell-wallpapers-window"
	scrimClass="wp-backdrop-dismiss"
	dialogClass="wp-modal-dialog"
	{dialogWidth}
	onHidden={() => evictThumbnailCache()}
>
	{#snippet children()}
		<centerbox>
			<box type="start" spacing={9} valign="center">
				<MatIcon name="wallpaper" size={24} class="shell-primary-icon" />
				<box orientation="vertical" spacing={0} valign="center">
					<label xalign={0} class="wp-modal-title" accessible-role="heading" aria-level={2}>
						Wallpapers
					</label>
					<label xalign={0} class="wp-modal-sub">
						Per-monitor selection · Async thumbnails · Arrow-key navigation
					</label>
				</box>
			</box>
			<button
				type="end"
				class="wp-modal-close"
				width-request={28}
				height-request={28}
				hexpand={false}
				vexpand={false}
				halign="end"
				valign="center"
				focusable
				aria-label="Close wallpaper picker"
				tooltip="Close (Esc)"
				onclick={() => wallpaperStore.closePicker()}
			>
				<MatIcon name="close" size={15} />
			</button>
		</centerbox>

		<WallpaperPanel
			{ctx}
			presentation="standalone"
			columns={dialogWidth < 440 ? 2 : 3}
			gridHeight={310}
		/>
	{/snippet}
</OverlayShell>
