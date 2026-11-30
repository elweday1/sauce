<script lang="ts">
	/**
	 * Exact-sized System Tray / App Icon rendered via Cairo + `GdkPixbuf` (aspect-fit),
	 * `Gtk.Image` (icon-name), or `MatIcon` fallback.
	 *
	 * Never uses `Gtk.Picture` (so high-res 512×512 Electron/Chromium SNI icons never
	 * blow up bar height). Supports raw `GdkPixbuf.Pixbuf` decoded from SNI `IconPixmap`
	 * as well as SVG/PNG file paths and theme icon names.
	 */
	import { getGI, setup } from 'svelte-gjs';
	import MatIcon from '../../components/MatIcon.svelte';

	let {
		pixbuf = null,
		file = null,
		iconName = null,
		fallbackMatIcon = 'apps',
		size = 17,
		radius = 3
	}: {
		pixbuf?: any;
		file?: string | null;
		iconName?: string | null;
		fallbackMatIcon?: string;
		size?: number;
		radius?: number;
	} = $props();

	let area: any = null;
	let cachedKey = '';
	let cachedScaled: any = null;

	function resolvePixbuf(target: number): any {
		const key = pixbuf ? `pb:${size}` : file ? `file:${file}@${target}` : '';
		if (!key) return null;
		if (key === cachedKey && cachedScaled && !pixbuf) return cachedScaled;

		try {
			const GdkPixbuf = getGI('GdkPixbuf', '2.0');
			if (!GdkPixbuf?.Pixbuf) return null;

			let src: any = null;
			if (pixbuf) {
				src = pixbuf;
			} else if (file && typeof GdkPixbuf.Pixbuf.new_from_file_at_scale === 'function') {
				src = GdkPixbuf.Pixbuf.new_from_file_at_scale(file, target, target, true);
			} else if (file && typeof GdkPixbuf.Pixbuf.new_from_file === 'function') {
				src = GdkPixbuf.Pixbuf.new_from_file(file);
			}
			if (!src) return null;

			const sw = src.get_width();
			const sh = src.get_height();
			if (sw <= 0 || sh <= 0) return null;

			if (sw === target && sh === target) {
				cachedKey = key;
				cachedScaled = src;
				return src;
			}

			// Aspect-fit scaling so icons never clip or distort
			const scale = Math.min(target / sw, target / sh);
			const outW = Math.max(1, Math.round(sw * scale));
			const outH = Math.max(1, Math.round(sh * scale));
			const scaled = src.scale_simple(outW, outH, GdkPixbuf.InterpType?.BILINEAR ?? 2);
			cachedKey = key;
			cachedScaled = scaled ?? src;
			return cachedScaled;
		} catch {
			return null;
		}
	}

	function roundedRect(cr: any, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function draw(_w: any, cr: any, allocW: number, allocH: number) {
		const Gdk = getGI('Gdk', '4.0');
		const target = Math.max(1, Math.round(Math.min(allocW, allocH)));
		const pb = resolvePixbuf(target);
		if (!pb || typeof Gdk?.cairo_set_source_pixbuf !== 'function') return;

		const pw = pb.get_width();
		const ph = pb.get_height();
		const ox = Math.floor((allocW - pw) / 2);
		const oy = Math.floor((allocH - ph) / 2);

		cr.save();
		if (radius > 0) {
			roundedRect(cr, ox, oy, pw, ph, radius);
			cr.clip();
		}
		Gdk.cairo_set_source_pixbuf(cr, pb, ox, oy);
		cr.paint();
		cr.restore();
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		return () => {
			widget.set_draw_func?.(null);
			area = null;
			cachedScaled = null;
			cachedKey = '';
		};
	});

	$effect(() => {
		void pixbuf;
		void file;
		void size;
		cachedKey = '';
		cachedScaled = null;
		area?.queue_draw?.();
	});
</script>

{#if pixbuf || file}
	<drawingarea
		{@attach attachCanvas}
		width-request={size}
		height-request={size}
		halign="center"
		valign="center"
	/>
{:else if iconName}
	<image icon-name={iconName} pixel-size={size} halign="center" valign="center" />
{:else}
	<MatIcon name={fallbackMatIcon} {size} class="dms-primary-icon" />
{/if}
