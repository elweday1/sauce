<script lang="ts">
	/* global AbortController */
	/**
	 * Built-in Native GTK4 Background Layer Wallpaper Surface (`WallpaperBackdrop.svelte`).
	 *
	 * Decodes per-monitor wallpapers asynchronously at the display's exact **physical** pixel
	 * resolution (`logical * monitor.get_scale()`, e.g. `2560x1600` on a `1.5x` HiDPI screen)
	 * with Lanczos/HYPER cover-crop resampling and renders directly on the GPU via `Gdk.Texture`
	 * + `Gtk.Picture` (zero 1x logical downscale, zero Cairo CPU upscaling).
	 */
	import { monitors } from '#sys/desktop';
	import { requestThumbnailImage } from '#ui';
	import {
		imageToPaintable,
		releaseImage,
		releasePaintable,
		unwrapPaintableHandle,
		type PaintableHandle
	} from '#ui/image';
	import { setup } from '#ui/surface';
	import { wallpaperStore } from './wallpaper-store.svelte.ts';

	let {
		monitor,
		width,
		height,
		scale
	}: {
		monitor: any;
		width?: number;
		height?: number;
		scale?: number;
	} = $props();

	const wpPath = $derived(wallpaperStore.resolveWallpaperForMonitor(monitor));

	const physSize = $derived.by(() => {
		try {
			const primary = monitors.primary;
			const g = monitor?.get_geometry?.();
			const logW =
				width && width > 0
					? width
					: g && g.width > 0
						? Number(g.width)
						: primary?.geometry.width && primary.geometry.width > 0
							? primary.geometry.width
							: 1920;
			const logH =
				height && height > 0
					? height
					: g && g.height > 0
						? Number(g.height)
						: primary?.geometry.height && primary.geometry.height > 0
							? primary.geometry.height
							: 1080;
			// Prefer GTK 4.12+ fractional `get_scale()` over integer `get_scale_factor()`
			const rawScale =
				scale && scale > 0
					? scale
					: typeof monitor?.get_scale === 'function'
						? Number(monitor.get_scale())
						: Number(monitor?.get_scale_factor?.() ?? primary?.scaleFactor ?? 1);
			const effScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
			// Clamp extreme multi-8K outliers while keeping 4K / 2560x1600 1:1 native
			const w = Math.min(3840, Math.max(1, Math.round(logW * effScale)));
			const h = Math.min(2160, Math.max(1, Math.round(logH * effScale)));
			return { width: w, height: h };
		} catch {
			return { width: 1920, height: 1080 };
		}
	});

	let picWidget: any = null;
	let activeTexture: PaintableHandle | null = null;
	let loadSeq = 0;
	let activeAbort: AbortController | null = null;

	function cancelActiveLoad() {
		if (!activeAbort) return;
		const ctrl = activeAbort;
		activeAbort = null;
		try {
			ctrl.abort();
		} catch {
			// ignore
		}
	}

	const attachPicture = setup((w: any) => {
		picWidget = w;
		if (activeTexture) {
			try {
				w.set_paintable?.(unwrapPaintableHandle(activeTexture));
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
			if (activeTexture) {
				releasePaintable(activeTexture);
				activeTexture = null;
			}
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
			if (activeTexture) {
				releasePaintable(activeTexture);
				activeTexture = null;
			}
			try {
				picWidget?.set_paintable?.(null);
			} catch {
				// ignore
			}
			return;
		}

		const seq = ++loadSeq;
		const ctrl = new AbortController();
		activeAbort = ctrl;

		void requestThumbnailImage(src, targetW, targetH, { crop: true, signal: ctrl.signal })
			.then((img) => {
				if (activeAbort === ctrl) activeAbort = null;
				if (!img) return;
				if (seq !== loadSeq) {
					releaseImage(img);
					return;
				}
				try {
					const tex = imageToPaintable(img);
					releaseImage(img);
					if (!tex) return;
					if (activeTexture) releasePaintable(activeTexture);
					activeTexture = tex;
					picWidget?.set_paintable?.(unwrapPaintableHandle(tex));
				} catch {
					// ignore headless / invalid image
				}
			})
			.catch(() => {
				if (activeAbort === ctrl) activeAbort = null;
			});

		return () => {
			loadSeq++;
			cancelActiveLoad();
		};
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
