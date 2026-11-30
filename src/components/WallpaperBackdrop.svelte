<script lang="ts">
	import { CoverImage } from '../shell/index.js';
	import { wallpaper } from '../services/wallpaper.svelte.ts';

	let { monitor }: { monitor: any } = $props();

	const geom = $derived.by(() => {
		try {
			const g = monitor?.get_geometry?.();
			if (g && g.width > 0 && g.height > 0) {
				return { width: g.width, height: g.height };
			}
		} catch {
			// fallback
		}
		return { width: 1707, height: 1067 };
	});
</script>

{#if wallpaper.activeEngine === 'builtin' && wallpaper.currentPath}
	<window
		class="dms-wallpaper-window no-blur"
		namespace="shell-wallpaper"
		layer="background"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
	>
		<CoverImage
			file={wallpaper.currentPath}
			width={geom.width}
			height={geom.height}
			radius={0}
			scrim="none"
			hexpand={true}
			vexpand={true}
		/>
	</window>
{/if}
