<script lang="ts">
	/**
	 * Niri Overview Blurred Wallpaper Backdrop (`namespace="shell:blurwallpaper"`).
	 *
	 * Pair with Niri's:
	 *   layer-rule {
	 *     match namespace="^shell:blurwallpaper$"
	 *     place-within-backdrop true
	 *   }
	 */
	import { BlurredBackdrop } from '../shell/index.js';
	import { wallpaper } from '../services/wallpaper.svelte.ts';

	let { monitor }: { monitor: any } = $props();

	const geom = $derived.by(() => {
		try {
			const g = monitor?.get_geometry?.();
			if (g && g.width > 0 && g.height > 0) return { width: g.width, height: g.height };
		} catch {
			// fallback
		}
		return { width: 1707, height: 1067 };
	});
</script>

{#if wallpaper.currentPath}
	<window
		class="dms-wallpaper-window no-blur"
		namespace="shell:blurwallpaper"
		layer="background"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
	>
		<BlurredBackdrop
			file={wallpaper.currentPath}
			width={geom.width}
			height={geom.height}
			blurRadius={6}
			dim={0.34}
			vignette={true}
		/>
	</window>
{/if}
