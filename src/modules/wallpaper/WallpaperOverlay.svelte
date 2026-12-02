<script lang="ts">
	/**
	 * Standalone Wallpaper Overlay + Per-Monitor Background & Niri Overview Backdrops
	 * (`src/modules/wallpaper/WallpaperOverlay.svelte`).
	 */
	import { blurTarget, focusTrap, getGI, MonitorQuery, shortcut } from '#gtk';
	import type { ModuleContext } from '#host';
	import { createModalTransition, MatIcon } from '#ui';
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

	const inputMode = $derived(wallpaperStore.getInputMode(ctx));
	const compositor = $derived(wallpaperStore.getCompositor(ctx));
	const hasOverview = $derived(Boolean(compositor?.overview));
	const isTablet = $derived(Boolean(inputMode?.tabletMode));

	const monitorQuery = new MonitorQuery();
	const monitors = $derived.by(() => {
		const list = monitorQuery.current;
		if (list.length > 0) return list.map((s) => ({ key: s.edidKey || s.connector, monitor: s.monitor }));
		return monitor ? [{ key: 'primary', monitor }] : [];
	});
	const dialogWidth = $derived.by(() => {
		let monWidth = 1920;
		try {
			const Gdk = getGI('Gdk', '4.0');
			const targetMon =
				monitor ??
				monitorQuery.current[0]?.monitor ??
				Gdk?.Display?.get_default?.()?.get_monitors?.()?.get_item?.(0);
			const geom = targetMon?.get_geometry?.();
			if (geom && Number(geom.width) > 0) {
				monWidth = Number(geom.width);
			}
		} catch {
			// Fallback to 1920
		}
		return Math.max(280, Math.min(564, monWidth - 32));
	});

	// Standardized 180 Hz Wayland enter + blur-synchronized exit transition
	let mounted = $state(false);
	let entered = $state(false);
	let exiting = $state(false);

	const modalTransition = createModalTransition({
		getOpen: () => wallpaperStore.pickerOpen,
		setWindowVisible: (v) => {
			mounted = v;
		},
		getWindowVisible: () => mounted,
		setEntered: (v) => {
			entered = v;
		},
		setClosing: (v) => {
			exiting = v;
		},
		getClosing: () => exiting
	});

	$effect(() => {
		modalTransition.syncOpen(wallpaperStore.pickerOpen);
	});

	$effect(() => {
		return () => modalTransition.dispose();
	});

	const attachEscape = shortcut('Escape', () => wallpaperStore.closePicker());
	const attachFocusTrap = focusTrap({
		autoFocus: false,
		active: () => wallpaperStore.pickerOpen,
		onEscape: () => wallpaperStore.closePicker()
	});
</script>

<!-- Per-Monitor Built-in Wallpaper & Optional Overview Backdrop Surfaces -->
{#each monitors as entry (entry.key)}
	<WallpaperBackdrop monitor={entry.monitor} />
	{#if hasOverview}
		<OverviewBackdrop monitor={entry.monitor} />
	{/if}
{/each}

<!-- Floating Modal Wallpaper Picker -->
{#if mounted}
	<window
		class={['shell-wallpapers-window', { 'tablet-mode': isTablet }]}
		namespace="shell-wallpapers"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode={exiting ? 'none' : 'exclusive'}
		{monitor}
		decorated={false}
		{@attach modalTransition.attachWindow}
		{@attach attachEscape}
	>
		<overlay hexpand vexpand>
			<button
				class="wp-backdrop-dismiss"
				class:entered
				class:exiting
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				aria-label="Close wallpaper picker"
				onclick={() => wallpaperStore.closePicker()}
			/>
			<box type="overlay" halign="center" valign="center">
				<box
					class="wp-modal-dialog"
					class:entered
					class:exiting
					{@attach modalTransition.attachDialog}
					{@attach blurTarget('modal')}
					{@attach attachFocusTrap}
					orientation="vertical"
					spacing={10}
					width-request={dialogWidth}
					accessible-role="dialog"
					aria-label="Wallpapers picker"
				>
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

					<WallpaperPanel {ctx} presentation="standalone" columns={3} gridHeight={310} />
				</box>
			</box>
		</overlay>
	</window>
{/if}
