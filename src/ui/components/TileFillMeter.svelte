<script lang="ts">
	/**
	 * Theme-native proportional fill meter rendered via Cairo (`src/ui/components/TileFillMeter.svelte`).
	 *
	 * Reads corner geometry (`shape.corner`, `shape.radius`), material finish (`material.finish`),
	 * stroke width (`stroke.width`), and semantic palette colors (`primary`, `success`, `warning`,
	 * `error`, `fg`) dynamically from GTK4 styles so non-slider metric tiles (Battery, Storage)
	 * visualize live percentage fill cleanly across all themes.
	 */
	import Cairo from 'cairo';
	import { desktopStyle, getGI, setup, SignalScope } from '#gtk';
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';

	let {
		ratio = 0,
		orientation = 'horizontal',
		tone = 'primary'
	}: {
		ratio: number;
		orientation?: 'horizontal' | 'vertical';
		tone?: 'primary' | 'success' | 'warning' | 'error';
	} = $props();

	let area: any = null;

	const clampedRatio = $derived(
		Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0
	);

	function asymRoundedRect(
		cr: any,
		x: number,
		y: number,
		w: number,
		h: number,
		rLeft: number,
		rRight: number
	) {
		if (w <= 0.5 || h <= 0.5) return;
		const rl = Math.min(rLeft, w / 2, h / 2);
		const rr = Math.min(rRight, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rr, y + rr, rr, -Math.PI / 2, 0);
		cr.arc(x + w - rr, y + h - rr, rr, 0, Math.PI / 2);
		cr.arc(x + rl, y + h - rl, rl, Math.PI / 2, Math.PI);
		cr.arc(x + rl, y + rl, rl, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function draw(widget: any, cr: any, width: number, height: number) {
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
		const materialFinish = desktopStyle.getToken<string>('material.finish', 'glass');
		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		const isSegmented = indicatorForm === 'segmented';
		const isHairline = indicatorForm === 'hairline';
		const strokeW = Math.max(0, Math.min(3, desktopStyle.getToken<number>('stroke.width', 1)));

		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const Gtk = getGI('Gtk', '4.0');
		const rtl = Boolean(
			Gtk?.TextDirection?.RTL !== undefined && widget?.get_direction?.() === Gtk.TextDirection.RTL
		);

		const [fr, fg, fb]: Rgb01 =
			tone === 'error'
				? pal.error
				: tone === 'warning'
					? pal.warning
					: tone === 'success'
						? pal.success
						: pal.primary;

		const rimInset = strokeW > 0 ? 0.5 : 0;
		const capX = rimInset;
		const capY = rimInset;
		const capW = Math.max(4, width - rimInset * 2);
		const capH = Math.max(4, height - rimInset * 2);
		const capR =
			corner === 'sharp'
				? 0
				: corner === 'crisp'
					? Math.min(shapeRadius, 4, capW / 2, capH / 2)
					: Math.min(shapeRadius, capW / 2, capH / 2);

		// 1. Trough base matching card surface geometry
		cr.save();
		asymRoundedRect(cr, capX, capY, capW, capH, capR, capR);
		if (materialFinish === 'glass') {
			const baseGrad = new Cairo.LinearGradient(0, capY, 0, capY + capH);
			if (pal.isLight) {
				baseGrad.addColorStopRGBA(0, 1, 1, 1, 0.72);
				baseGrad.addColorStopRGBA(0.55, 1, 1, 1, 0.46);
				baseGrad.addColorStopRGBA(1, 1, 1, 1, 0.58);
			} else {
				baseGrad.addColorStopRGBA(0, 1, 1, 1, 0.13);
				baseGrad.addColorStopRGBA(0.52, 1, 1, 1, 0.05);
				baseGrad.addColorStopRGBA(1, 1, 1, 1, 0.08);
			}
			cr.setSource(baseGrad);
		} else {
			cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.1 : 0.09);
		}
		cr.fill();
		cr.restore();

		// 2. Clipped proportional fill (glass full-bleed / segmented LED blocks / hairline tick / continuous bar)
		if (clampedRatio > 0.004 || (materialFinish !== 'glass' && (isSegmented || isHairline))) {
			cr.save();
			asymRoundedRect(cr, capX, capY, capW, capH, capR, capR);
			cr.clip();

			const isVertical = orientation === 'vertical';

			if (materialFinish === 'glass' && !pal.highContrast) {
				if (tone === 'error') {
					cr.setSourceRGBA(fr, fg, fb, 0.32);
				} else {
					const fillGrad = isVertical
						? new Cairo.LinearGradient(0, capY + capH, 0, capY + capH * (1 - clampedRatio))
						: new Cairo.LinearGradient(
								rtl ? capX + capW : capX,
								0,
								rtl ? capX + capW * (1 - clampedRatio) : capX + capW * clampedRatio,
								0
							);
					const w0 = pal.isLight ? 0.86 : 0.2;
					const w1 = pal.isLight ? 0.94 : 0.3;
					fillGrad.addColorStopRGBA(0, 1, 1, 1, w0);
					fillGrad.addColorStopRGBA(1, 1, 1, 1, w1);
					cr.setSource(fillGrad);
				}

				if (isVertical) {
					const fillH = Math.max(2, clampedRatio * capH);
					const fy = capY + capH - fillH;
					cr.rectangle(capX, fy, capW, fillH);
					cr.fill();
					if (clampedRatio > 0.01 && clampedRatio < 0.995) {
						cr.moveTo(capX, fy + 0.75);
						cr.lineTo(capX + capW, fy + 0.75);
						cr.setSourceRGBA(pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0.08 : 0.4);
						cr.setLineWidth(1.5);
						cr.stroke();
					}
				} else {
					const fillW = Math.max(2, clampedRatio * capW);
					const fx = rtl ? capX + capW - fillW : capX;
					cr.rectangle(fx, capY, fillW, capH);
					cr.fill();
					if (clampedRatio > 0.01 && clampedRatio < 0.995) {
						const edgeX = rtl ? fx + 0.75 : fx + fillW - 0.75;
						cr.moveTo(edgeX, capY);
						cr.lineTo(edgeX, capY + capH);
						cr.setSourceRGBA(pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0.08 : 0.4);
						cr.setLineWidth(1.5);
						cr.stroke();
					}
				}
			} else if (isSegmented) {
				const gap = 3;
				const pad = 8;
				const rad = corner === 'sharp' ? 0 : Math.min(1.5, shapeRadius);
				const unlitAlpha = pal.isLight ? 0.16 : 0.18;
				if (isVertical) {
					const barW = 5;
					const barX = capX + Math.max(3, strokeW + 2);
					const availH = Math.max(8, capH - pad * 2);
					const segCount = Math.max(6, Math.min(20, Math.floor((availH + gap) / (6 + gap))));
					const segH = Math.max(3, (availH - gap * (segCount - 1)) / segCount);
					const lit = Math.round(clampedRatio * segCount);
					for (let i = 0; i < segCount; i++) {
						const sy = capY + pad + (segCount - 1 - i) * (segH + gap);
						asymRoundedRect(cr, barX, sy, barW, segH, rad, rad);
						if (i < lit) cr.setSourceRGBA(fr, fg, fb, 1.0);
						else cr.setSourceRGBA(fgR, fgG, fgB, unlitAlpha);
						cr.fill();
					}
				} else {
					const barH = 5;
					const barY = capY + capH - barH - Math.max(2, strokeW + 2);
					const availW = Math.max(8, capW - pad * 2);
					const segCount = Math.max(8, Math.min(24, Math.floor((availW + gap) / (6 + gap))));
					const segW = Math.max(3, (availW - gap * (segCount - 1)) / segCount);
					const lit = Math.round(clampedRatio * segCount);
					for (let i = 0; i < segCount; i++) {
						const sx = capX + pad + i * (segW + gap);
						const segIdx = rtl ? segCount - 1 - i : i;
						asymRoundedRect(cr, sx, barY, segW, barH, rad, rad);
						if (segIdx < lit) cr.setSourceRGBA(fr, fg, fb, 1.0);
						else cr.setSourceRGBA(fgR, fgG, fgB, unlitAlpha);
						cr.fill();
					}
				}
			} else if (isHairline) {
				const [mr, mg, mb]: Rgb01 = tone === 'error' ? pal.error : pal.primary;
				const pad = 8;
				const ruleAlpha = pal.isLight ? 0.16 : 0.18;
				if (isVertical) {
					const barX = capX + Math.max(4, strokeW + 3);
					const availH = Math.max(8, capH - pad * 2);
					const topY = capY + pad;
					cr.rectangle(barX, topY, 2, availH);
					cr.setSourceRGBA(fgR, fgG, fgB, ruleAlpha);
					cr.fill();

					const fillH = Math.max(2, clampedRatio * availH);
					const fy = topY + availH - fillH;
					cr.rectangle(barX, fy, 2, fillH);
					cr.setSourceRGBA(mr, mg, mb, 1.0);
					cr.fill();

					cr.rectangle(barX - 2, fy - 1, 6, 2);
					cr.setSourceRGBA(mr, mg, mb, 1.0);
					cr.fill();
				} else {
					const barY = capY + capH - 4 - Math.max(1, strokeW);
					const availW = Math.max(8, capW - pad * 2);
					const startX = capX + pad;
					cr.rectangle(startX, barY, availW, 2);
					cr.setSourceRGBA(fgR, fgG, fgB, ruleAlpha);
					cr.fill();

					const fillW = Math.max(2, clampedRatio * availW);
					const fx = rtl ? startX + availW - fillW : startX;
					cr.rectangle(fx, barY, fillW, 2);
					cr.setSourceRGBA(mr, mg, mb, 1.0);
					cr.fill();

					const tickX = rtl ? fx - 1 : fx + fillW - 1;
					cr.rectangle(tickX, barY - 2, 2, 6);
					cr.setSourceRGBA(mr, mg, mb, 1.0);
					cr.fill();
				}
			} else {
				const barH = 4;
				const trackAlpha = pal.isLight ? 0.14 : 0.16;
				if (isVertical) {
					const barX = capX + strokeW;
					const barW = Math.min(barH, Math.max(3, capW - strokeW * 2));
					const barY = capY + strokeW;
					const availH = Math.max(4, capH - strokeW * 2);
					cr.rectangle(barX, barY, barW, availH);
					cr.setSourceRGBA(fgR, fgG, fgB, trackAlpha);
					cr.fill();

					const fillH = Math.max(2, clampedRatio * availH);
					cr.rectangle(barX, barY + availH - fillH, barW, fillH);
					cr.setSourceRGBA(fr, fg, fb, 1.0);
					cr.fill();
				} else {
					const barY = capY + capH - barH - Math.max(0, strokeW - 0.5);
					cr.rectangle(capX, barY, capW, barH);
					cr.setSourceRGBA(fgR, fgG, fgB, trackAlpha);
					cr.fill();

					const fillW = Math.max(2, clampedRatio * capW);
					const fx = rtl ? capX + capW - fillW : capX;
					cr.rectangle(fx, barY, fillW, barH);
					cr.setSourceRGBA(fr, fg, fb, 1.0);
					cr.fill();
				}
			}
			cr.restore();
		}

		// 3. Continuous outer rim stroke matching active theme geometry
		if (strokeW > 0 || materialFinish === 'glass') {
			cr.save();
			asymRoundedRect(cr, capX, capY, capW, capH, capR, capR);
			if (materialFinish === 'glass') {
				const rimGrad = new Cairo.LinearGradient(0, capY, 0, capY + capH);
				if (pal.isLight) {
					rimGrad.addColorStopRGBA(0, 1, 1, 1, 0.48);
					rimGrad.addColorStopRGBA(0.35, 0, 0, 0, 0.1);
					rimGrad.addColorStopRGBA(1, 0, 0, 0, 0.1);
				} else {
					rimGrad.addColorStopRGBA(0, 1, 1, 1, 0.26);
					rimGrad.addColorStopRGBA(0.35, 1, 1, 1, 0.14);
					rimGrad.addColorStopRGBA(1, 1, 1, 1, 0.14);
				}
				cr.setSource(rimGrad);
			} else {
				cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.18 : 0.16);
			}
			cr.setLineWidth(Math.max(1, strokeW || 1));
			cr.stroke();
			cr.restore();
		}
	}

	let pendingDraw = false;

	const attachMeter = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => {
			if (pendingDraw) {
				pendingDraw = false;
				widget.queue_draw?.();
			}
		});
		return () => {
			scope.dispose();
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void clampedRatio;
		void orientation;
		void tone;
		void desktopStyle.themeRevision;
		const w = area;
		if (!w) return;
		if (typeof w.get_mapped === 'function' && !w.get_mapped()) {
			pendingDraw = true;
			return;
		}
		pendingDraw = false;
		w.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachMeter}
	class="shell-slider"
	hexpand
	vexpand
	halign="fill"
	valign="fill"
	can-target={false}
/>
