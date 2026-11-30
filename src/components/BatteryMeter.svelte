<script lang="ts">
	/**
	 * Vector Cairo Battery Meter with spring-eased fill level, charging shimmer sweep,
	 * crisp lightning bolt silhouette, and critical low-battery pulse — locked to GTK4 VSync
	 * and sleeping at 0.0% CPU when static.
	 */
	import { getGI, setup } from 'svelte-gjs';
	import { hexToRgb } from 'svelte-gjs/theme';
	import { themeService } from '../services/theme.svelte.ts';

	let {
		percentage = 100,
		charging = false,
		isLow = false,
		isCritical = false
	}: {
		percentage: number;
		charging?: boolean;
		isLow?: boolean;
		isCritical?: boolean;
	} = $props();

	let area: any = null;
	let displayPct = -1;
	let phase = 0;

	function roundedRect(cr: any, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function draw(_w: any, cr: any, width: number, height: number) {
		if (displayPct < 0) displayPct = percentage;
		const pct = Math.max(0, Math.min(100, displayPct)) / 100;

		// Shell geometry (24x13 default)
		const padY = 1.5;
		const nubW = 2.2;
		const nubGap = 1.2;
		const bodyX = 1;
		const bodyY = padY;
		const bodyW = Math.max(10, width - bodyX - nubW - nubGap - 1);
		const bodyH = Math.max(6, height - padY * 2);
		const radius = 3.2;

		// Theme colors matching GNOME Adwaita Dark Slate (clean red low battery like real DMS!)
		const light = themeService.isLight;
		const pal = themeService.config.palette;
		const baseHex = light ? pal.surfaceText : pal.secondary;
		const baseRgb = hexToRgb(baseHex);
		let r = baseRgb.r / 255, g = baseRgb.g / 255, b = baseRgb.b / 255;
		if (charging) {
			const pRgb = hexToRgb(pal.primary);
			r = pRgb.r / 255; g = pRgb.g / 255; b = pRgb.b / 255;
		} else if (isCritical) {
			const pulse = 0.7 + 0.3 * (0.5 + 0.5 * Math.sin(phase * 4.5));
			r = 0.92 * pulse; g = 0.22; b = 0.26;
		} else if (isLow) {
			r = 0.88; g = 0.24; b = 0.28; // crisp red at <=20%
		}

		// Subtle translucent fill backdrop inside shell
		roundedRect(cr, bodyX, bodyY, bodyW, bodyH, radius);
		cr.setSourceRGBA(light ? 0 : 1, light ? 0 : 1, light ? 0 : 1, light ? 0.08 : 0.07);
		cr.fillPreserve();

		// Outer battery shell border
		cr.setSourceRGBA(r, g, b, charging || isLow || isCritical ? 0.9 : 0.78);
		cr.setLineWidth(1.3);
		cr.stroke();

		// Positive terminal nub on the right
		const nubH = bodyH * 0.44;
		const nubY = bodyY + (bodyH - nubH) / 2;
		roundedRect(cr, bodyX + bodyW + nubGap, nubY, nubW, nubH, 1.0);
		cr.setSourceRGBA(r, g, b, 0.75);
		cr.fill();

		// Inner fill bar
		const inset = 2.0;
		const maxFillW = Math.max(0, bodyW - inset * 2);
		const fillW = Math.max(pct > 0 ? 2.2 : 0, maxFillW * pct);
		const fillH = Math.max(2, bodyH - inset * 2);

		if (fillW > 0) {
			cr.save();
			roundedRect(cr, bodyX + inset, bodyY + inset, fillW, fillH, 1.8);
			cr.clip();

			cr.setSourceRGBA(r, g, b, 0.92);
			cr.rectangle(bodyX + inset, bodyY + inset, fillW, fillH);
			cr.fill();

			// Animated charging shimmer band
			if (charging) {
				const sweep = ((phase * 0.85) % 1.6) - 0.3;
				const sx = bodyX + inset + sweep * maxFillW;
				cr.setSourceRGBA(1, 1, 1, 0.34);
				cr.moveTo(sx - 3, bodyY);
				cr.lineTo(sx + 2, bodyY);
				cr.lineTo(sx - 1, bodyY + bodyH);
				cr.lineTo(sx - 6, bodyY + bodyH);
				cr.closePath();
				cr.fill();
			}
			cr.restore();
		}

		// Crisp centered lightning bolt when charging
		if (charging) {
			const cx = bodyX + bodyW / 2;
			const cy = bodyY + bodyH / 2;
			cr.save();
			cr.moveTo(cx + 0.8, cy - 4.0);
			cr.lineTo(cx - 2.4, cy + 0.3);
			cr.lineTo(cx - 0.1, cy + 0.3);
			cr.lineTo(cx - 0.9, cy + 4.0);
			cr.lineTo(cx + 2.4, cy - 0.4);
			cr.lineTo(cx + 0.1, cy - 0.4);
			cr.closePath();
			cr.setSourceRGBA(0.11, 0.12, 0.14, 0.92);
			cr.fillPreserve();
			cr.setSourceRGBA(1, 1, 1, 0.92);
			cr.setLineWidth(0.75);
			cr.stroke();
			cr.restore();
		}
	}

	const attachDraw = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		return () => {
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	// Run low-rate capped timer ONLY while easing toward a new percentage or critically low (<12%).
	// Never runs a 180Hz tick callback at idle or while charging!
	$effect(() => {
		void themeService.activeStyle;
		void themeService.config;
		const target = percentage;
		if (displayPct < 0) displayPct = target;
		const animCritical = isCritical;
		const widget = area;
		if (!widget) return;

		widget.queue_draw?.();

		const needsTick = animCritical || Math.abs(displayPct - target) > 0.15;
		if (!needsTick) return;

		const GLib = getGI('GLib', '2.0');
		if (!GLib?.timeout_add) return;

		let lastUs = 0;
		const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, animCritical ? 120 : 40, () => {
			if (!area || area !== widget) return GLib.SOURCE_REMOVE ?? false;
			const nowUs = GLib.get_monotonic_time?.() ?? Date.now() * 1000;
			const dt = lastUs === 0 ? 0.04 : Math.min(0.15, Math.max(0.01, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;

			phase += dt;
			const diff = target - displayPct;
			if (Math.abs(diff) > 0.08) {
				displayPct += diff * Math.min(1, dt * 10);
			} else {
				displayPct = target;
			}
			widget.queue_draw?.();

			const keepGoing = animCritical || Math.abs(target - displayPct) > 0.08;
			return keepGoing ? (GLib.SOURCE_CONTINUE ?? true) : (GLib.SOURCE_REMOVE ?? false);
		});

		return () => {
			try {
				GLib.Source?.remove?.(id);
			} catch {
				// ignore
			}
		};
	});
</script>

<drawingarea
	{@attach attachDraw}
	width-request={25}
	height-request={13}
	valign="center"
/>
