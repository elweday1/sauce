<script lang="ts">
	/**
	 * Standalone Wallpaper Overlay + Per-Monitor Background & Niri Overview Backdrops
	 * (`src/modules/wallpaper/WallpaperOverlay.svelte`).
	 */
	import { untrack } from 'svelte';
	import type { ModuleContext } from '#host';
	import { monitors as desktopMonitors } from '#sys/desktop';
	import { createModalTransition, evictThumbnailCache, getA11yStore, MatIcon } from '#ui';
	import { focusTrap, shortcut } from '#ui/a11y';
	import { MonitorQuery } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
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

	const a11yStore = getA11yStore();
	const compositor = $derived(wallpaperStore.getCompositor(ctx));
	const hasOverview = $derived(Boolean(compositor?.overview));
	const overviewOpen = $derived(Boolean(compositor?.overview?.isOpen));
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));

	let wasPickerMounted = false;
	$effect(() => {
		if (mounted) {
			wasPickerMounted = true;
			return;
		}
		if (wasPickerMounted) {
			wasPickerMounted = false;
			evictThumbnailCache();
		}
	});

	const monitorQuery = new MonitorQuery();
	const monitors = $derived.by(() => {
		const list = monitorQuery.current;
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
	const dialogWidth = $derived.by(() => {
		let monWidth = 1920;
		try {
			const targetMon = monitor ?? monitorQuery.current[0]?.monitor;
			const geom = targetMon?.get_geometry?.();
			if (geom && Number(geom.width) > 0) {
				monWidth = Number(geom.width);
			} else if (monitorQuery.current[0]?.width && monitorQuery.current[0].width > 0) {
				monWidth = monitorQuery.current[0].width;
			} else if (
				desktopMonitors.primary?.geometry.width &&
				desktopMonitors.primary.geometry.width > 0
			) {
				monWidth = desktopMonitors.primary.geometry.width;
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

	const modalTransition = createModalTransition(
		{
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
		},
		{
			enterDurationMs: 185,
			exitDurationMs: 175,
			spring: true
		}
	);

	$effect(() => {
		const open = wallpaperStore.pickerOpen;
		untrack(() => {
			modalTransition.syncOpen(open);
		});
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
				focusable={false}
				aria-label="Close wallpaper picker"
				onclick={() => wallpaperStore.closePicker()}
			/>
			<fixed type="overlay" overflow="visible" halign="center" valign="center" {@attach modalTransition.attachStage}>
				<box
					class="shell-surface-popover wp-modal-dialog"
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

					<WallpaperPanel
						{ctx}
						presentation="standalone"
						columns={dialogWidth < 440 ? 2 : 3}
						gridHeight={310}
					/>
				</box>
			</fixed>
		</overlay>
	</window>
{/if}
