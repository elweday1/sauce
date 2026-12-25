<script lang="ts">
	/**
	 * Niri Overview Blurred Wallpaper Backdrop (`namespace="shell:blurwallpaper"`).
	 *
	 * Pair with Niri's:
	 *   layer-rule {
	 *     match namespace="^shell:blurwallpaper$"
	 *     place-within-backdrop true
	 *   }
	 * Resolves each monitor's own wallpaper by stable `edidKey`.
	 */
	import { monitors } from '#sys/desktop';
	import { BlurredBackdrop, evictBlurCache, LayerSurface, registerLayer } from '#ui';
	import { wallpaperStore } from './wallpaper-store.svelte.ts';

	const MAX_OVERVIEW_WIDTH = 1280;

	let {
		monitor,
		width,
		height,
		scale,
		active = true
	}: {
		monitor: any;
		width?: number;
		height?: number;
		scale?: number;
		active?: boolean;
	} = $props();

	const wpPath = $derived(wallpaperStore.resolveWallpaperForMonitor(monitor));

	const effScale = $derived.by(() => {
		if (typeof scale === 'number' && Number.isFinite(scale) && scale > 0) return scale;
		try {
			const s =
				typeof monitor?.get_scale === 'function'
					? Number(monitor.get_scale())
					: Number(monitor?.get_scale_factor?.() ?? monitors.primary?.scaleFactor ?? 1);
			if (Number.isFinite(s) && s > 0) return s;
		} catch {
			// fallback
		}
		return 1;
	});

	const geom = $derived.by(() => {
		if (width && width > 0 && height && height > 0) {
			return { width, height };
		}
		try {
			const g = monitor?.get_geometry?.();
			if (g && g.width > 0 && g.height > 0) return { width: g.width, height: g.height };
			const fg = monitors.primary?.geometry;
			if (fg && fg.width > 0 && fg.height > 0) return { width: fg.width, height: fg.height };
		} catch {
			// fallback
		}
		return { width: 1920, height: 1080 };
	});
	const cappedScale = $derived.by(() => {
		const rawW = geom.width * effScale;
		return rawW > MAX_OVERVIEW_WIDTH ? MAX_OVERVIEW_WIDTH / Math.max(1, geom.width) : effScale;
	});

	let hadActiveBackdrop = false;
	$effect(() => {
		const isActive = active;
		const currentWp = wpPath ?? null;
		if (!isActive || !currentWp) return;
		hadActiveBackdrop = true;
		return () => {
			if (hadActiveBackdrop) {
				hadActiveBackdrop = false;
				evictBlurCache();
			}
		};
	});
	$effect(() =>
		registerLayer('wallpaper.overview', {
			label: 'Overview Backdrop',
			description: 'Blurred wallpaper layer for workspace overview',
			icon: 'blur_on',
			group: 'Background',
			ownerModuleId: 'wallpaper',
			relatedPage: 'look-and-feel/wallpaper',
			defaults: {
				layer: 'background',
				anchor: ['top', 'bottom', 'left', 'right'],
				margin: { top: 0, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'none',
				inputMode: 'full',
				transition: 'none',
				durationMs: 0
			}
		})
	);
</script>

{#if active && wpPath}
	<LayerSurface
		id="wallpaper.overview"
		namespace="shell:blurwallpaper"
		windowClass="shell-wallpaper-window no-blur"
		defaults={{
			layer: 'background',
			anchor: ['top', 'bottom', 'left', 'right'],
			margin: { top: 0, right: 0, bottom: 0, left: 0 },
			exclusivity: 'ignore',
			keymode: 'none',
			inputMode: 'full'
		}}
		{monitor}
	>
		<BlurredBackdrop
			file={wpPath}
			width={geom.width}
			height={geom.height}
			scale={cappedScale}
			blurRadius={wallpaperStore.overviewBlur}
			dim={wallpaperStore.overviewBlur > 0 ? 0.28 : 0.18}
			vignette={true}
		/>
	</LayerSurface>
{/if}
