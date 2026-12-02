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
	import { getGI } from '#gtk';
	import { BlurredBackdrop } from '#ui';
	import { wallpaperStore } from './wallpaper-store.svelte.ts';

	let { monitor }: { monitor: any } = $props();

	const wpPath = $derived(wallpaperStore.resolveWallpaperForMonitor(monitor));

	const geom = $derived.by(() => {
		try {
			const g = monitor?.get_geometry?.();
			if (g && g.width > 0 && g.height > 0) return { width: g.width, height: g.height };
			const Gdk = getGI('Gdk', '4.0');
			const fallbackMon = Gdk?.Display?.get_default?.()?.get_monitors?.()?.get_item?.(0);
			const fg = fallbackMon?.get_geometry?.();
			if (fg && fg.width > 0 && fg.height > 0) return { width: fg.width, height: fg.height };
		} catch {
			// fallback
		}
		return { width: 1920, height: 1080 };
	});
</script>

{#if wpPath}
	<window
		class="shell-wallpaper-window no-blur"
		namespace="shell:blurwallpaper"
		layer="background"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
	>
		<BlurredBackdrop
			file={wpPath}
			width={geom.width}
			height={geom.height}
			blurRadius={6}
			dim={0.34}
			vignette={true}
		/>
	</window>
{/if}
