<script lang="ts">
	/**
	 * Built-in Native GTK4 Background Layer Wallpaper Surface (`WallpaperBackdrop.svelte`).
	 *
	 * Decodes per-monitor wallpapers asynchronously at the display's exact **physical** pixel
	 * resolution (`logical * monitor.get_scale()`, e.g. `2560x1600` on a `1.5x` HiDPI screen)
	 * with Lanczos/HYPER cover-crop resampling and renders directly on the GPU via `Gdk.Texture`
	 * + `Gtk.Picture` (zero 1x logical downscale, zero Cairo CPU upscaling).
	 */
	import { getGI, setup } from '#gtk';
	import { requestThumbnail } from '#ui';
	import { wallpaperStore } from './wallpaper-store.svelte.ts';

	let { monitor }: { monitor: any } = $props();

	const wpPath = $derived(wallpaperStore.resolveWallpaperForMonitor(monitor));

	const physSize = $derived.by(() => {
		try {
			const Gdk = getGI('Gdk', '4.0');
			const mon =
				monitor ?? Gdk?.Display?.get_default?.()?.get_monitors?.()?.get_item?.(0) ?? null;
			const g = mon?.get_geometry?.();
			const logW = g && g.width > 0 ? Number(g.width) : 1920;
			const logH = g && g.height > 0 ? Number(g.height) : 1080;
			// Prefer GTK 4.12+ fractional `get_scale()` over integer `get_scale_factor()`
			const fracScale =
				typeof mon?.get_scale === 'function'
					? Number(mon.get_scale())
					: Number(mon?.get_scale_factor?.() ?? 1);
			const scale = Number.isFinite(fracScale) && fracScale > 0 ? fracScale : 1;
			// Clamp extreme multi-8K outliers while keeping 4K / 2560x1600 1:1 native
			const w = Math.min(3840, Math.max(1, Math.round(logW * scale)));
			const h = Math.min(2160, Math.max(1, Math.round(logH * scale)));
			return { width: w, height: h };
		} catch {
			return { width: 1920, height: 1080 };
		}
	});

	let picWidget: any = null;
	let activeTexture: any = null;
	let loadSeq = 0;
	let activeCancellable: any = null;

	function cancelActiveLoad() {
		if (!activeCancellable) return;
		const c = activeCancellable;
		activeCancellable = null;
		try {
			c.cancel?.();
		} catch {
			// ignore
		}
	}

	const attachPicture = setup((w: any) => {
		picWidget = w;
		if (activeTexture) {
			try {
				w.set_paintable?.(activeTexture);
			} catch {
				// ignore
			}
		}
		return () => {
			loadSeq++;
			cancelActiveLoad();
			try {
				w.set_paintable?.(null);
			} catch {
				// ignore
			}
			if (picWidget === w) picWidget = null;
			activeTexture = null;
		};
	});

	$effect(() => {
		const engine = wallpaperStore.activeEngine;
		const src = wpPath;
		const targetW = physSize.width;
		const targetH = physSize.height;

		cancelActiveLoad();
		if (engine !== 'builtin' || !src) {
			loadSeq++;
			activeTexture = null;
			try {
				picWidget?.set_paintable?.(null);
			} catch {
				// ignore
			}
			return;
		}

		const seq = ++loadSeq;
		const Gio = getGI('Gio', '2.0');
		const Gdk = getGI('Gdk', '4.0');
		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
		activeCancellable = cancellable;

		void requestThumbnail(src, targetW, targetH, { crop: true, cancellable }).then((pb) => {
			if (activeCancellable === cancellable) activeCancellable = null;
			if (seq !== loadSeq || !pb || !Gdk?.Texture?.new_for_pixbuf) return;
			try {
				const tex = Gdk.Texture.new_for_pixbuf(pb);
				activeTexture = tex;
				picWidget?.set_paintable?.(tex);
			} catch {
				// ignore headless / invalid pixbuf
			}
		});
	});
</script>

{#if wallpaperStore.activeEngine === 'builtin' && wpPath}
	<window
		class="shell-wallpaper-window no-blur"
		namespace="shell-wallpaper"
		layer="background"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
	>
		<picture
			{@attach attachPicture}
			content-fit="cover"
			can-shrink={true}
			can-target={false}
			hexpand
			vexpand
			accessible-role="presentation"
		/>
	</window>
{/if}
