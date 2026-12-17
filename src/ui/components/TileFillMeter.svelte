<script lang="ts">
	/**
	 * Theme-native proportional fill meter rendered via GPU `Gtk.Snapshot` / `Gsk`
	 * (`src/ui/components/TileFillMeter.svelte`).
	 *
	 * Reads corner geometry (`shape.corner`, `shape.radius`), material finish (`material.finish`),
	 * stroke width (`stroke.width`), and semantic palette colors (`primary`, `success`, `warning`,
	 * `error`, `fg`) dynamically from GTK4 styles so non-slider metric tiles (Battery, Storage)
	 * visualize live percentage fill cleanly across all themes.
	 */
	import { desktopStyle, getGI, setup, SignalScope } from '#gtk';
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';
	import {
		clearGskSnapshotFunc,
		gskBuildRoundedRectPath,
		gskCreateStroke,
		gskFillLinearGradient,
		gskFillRoundedRect,
		gskRect,
		gskStrokeLinearGradient,
		gskStrokeSolid,
		setGskSnapshotFunc
	} from '../lib/gsk.ts';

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

	function pushRectClip(
		snapshot: any,
		x: number,
		y: number,
		w: number,
		h: number,
		radius: number,
		fallbackPath: any
	): boolean {
		const Gsk = getGI('Gsk', '4.0');
		const rect = gskRect(x, y, w, h);
		if (rect && radius <= 0 && snapshot?.push_clip && snapshot?.pop) {
			snapshot.push_clip(rect);
			return true;
		}
		if (rect && Gsk?.RoundedRect && snapshot?.push_rounded_clip && snapshot?.pop) {
			const rr = new Gsk.RoundedRect();
			rr.init_from_rect(rect, Math.max(0, Math.min(radius, Math.min(w, h) * 0.5)));
			snapshot.push_rounded_clip(rr);
			return true;
		}
		if (fallbackPath && Gsk?.FillRule && snapshot?.push_fill && snapshot?.pop) {
			snapshot.push_fill(fallbackPath, Gsk.FillRule.WINDING);
			return true;
		}
		return false;
	}

	function snapshotDraw(widget: any, snapshot: any, width: number, height: number): void {
		if (!snapshot || width <= 2 || height <= 2) return;

		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
		const materialFinish = desktopStyle.getToken<string>('material.finish', 'glass');
		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		const isSegmented = indicatorForm === 'segmented';
		const isHairline = indicatorForm === 'hairline';
		const strokeW = Math.max(0, Math.min(3, desktopStyle.getToken<number>('stroke.width', 1)));

		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const fgRgb: Rgb01 = [fgR, fgG, fgB];
		const Gtk = getGI('Gtk', '4.0');
		const rtl = Boolean(
			Gtk?.TextDirection?.RTL !== undefined && widget?.get_direction?.() === Gtk.TextDirection.RTL
		);

		const fillRgb: Rgb01 =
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

		const capPath = gskBuildRoundedRectPath(capX, capY, capW, capH, capR);
		const bounds = gskRect(-4, -4, width + 8, height + 8);
		if (!capPath) return;

		// 1. Trough base matching card surface geometry
		if (materialFinish === 'glass' && bounds) {
			const white: Rgb01 = [1, 1, 1];
			gskFillLinearGradient(
				snapshot,
				capPath,
				0,
				capY,
				0,
				capY + capH,
				pal.isLight
					? [
							{ offset: 0, rgb: white, alpha: 0.72 },
							{ offset: 0.55, rgb: white, alpha: 0.46 },
							{ offset: 1, rgb: white, alpha: 0.58 }
						]
					: [
							{ offset: 0, rgb: white, alpha: 0.13 },
							{ offset: 0.52, rgb: white, alpha: 0.05 },
							{ offset: 1, rgb: white, alpha: 0.08 }
						],
				bounds
			);
		} else {
			gskFillRoundedRect(snapshot, capX, capY, capW, capH, capR, fgRgb, pal.isLight ? 0.1 : 0.09);
		}

		// 2. Clipped proportional fill (glass full-bleed / segmented LED blocks / hairline tick / continuous bar)
		if (clampedRatio > 0.004 || (materialFinish !== 'glass' && (isSegmented || isHairline))) {
			const clipped = pushRectClip(snapshot, capX, capY, capW, capH, capR, capPath);
			try {
				const isVertical = orientation === 'vertical';

				if (materialFinish === 'glass' && !pal.highContrast) {
					const white: Rgb01 = [1, 1, 1];
					const w0 = pal.isLight ? 0.86 : 0.2;
					const w1 = pal.isLight ? 0.94 : 0.3;
					const edgeRgb: Rgb01 = pal.isLight ? [0, 0, 0] : white;
					const edgeAlpha = pal.isLight ? 0.08 : 0.4;

					if (isVertical) {
						const fillH = Math.max(2, clampedRatio * capH);
						const fy = capY + capH - fillH;
						if (tone === 'error') {
							gskFillRoundedRect(snapshot, capX, fy, capW, fillH, 0, fillRgb, 0.32);
						} else {
							const fillPath = gskBuildRoundedRectPath(capX, fy, capW, fillH, 0);
							const fillBounds = gskRect(capX, fy, capW, fillH);
							if (fillPath && fillBounds) {
								gskFillLinearGradient(
									snapshot,
									fillPath,
									0,
									capY + capH,
									0,
									capY + capH * (1 - clampedRatio),
									[
										{ offset: 0, rgb: white, alpha: w0 },
										{ offset: 1, rgb: white, alpha: w1 }
									],
									fillBounds
								);
							}
						}
						if (clampedRatio > 0.01 && clampedRatio < 0.995) {
							gskFillRoundedRect(snapshot, capX, fy, capW, 1.5, 0, edgeRgb, edgeAlpha);
						}
					} else {
						const fillW = Math.max(2, clampedRatio * capW);
						const fx = rtl ? capX + capW - fillW : capX;
						if (tone === 'error') {
							gskFillRoundedRect(snapshot, fx, capY, fillW, capH, 0, fillRgb, 0.32);
						} else {
							const fillPath = gskBuildRoundedRectPath(fx, capY, fillW, capH, 0);
							const fillBounds = gskRect(fx, capY, fillW, capH);
							if (fillPath && fillBounds) {
								gskFillLinearGradient(
									snapshot,
									fillPath,
									rtl ? capX + capW : capX,
									0,
									rtl ? capX + capW * (1 - clampedRatio) : capX + capW * clampedRatio,
									0,
									[
										{ offset: 0, rgb: white, alpha: w0 },
										{ offset: 1, rgb: white, alpha: w1 }
									],
									fillBounds
								);
							}
						}
						if (clampedRatio > 0.01 && clampedRatio < 0.995) {
							const edgeX = rtl ? fx : fx + fillW - 1.5;
							gskFillRoundedRect(snapshot, edgeX, capY, 1.5, capH, 0, edgeRgb, edgeAlpha);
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
							const isLit = i < lit;
							gskFillRoundedRect(
								snapshot,
								barX,
								sy,
								barW,
								segH,
								rad,
								isLit ? fillRgb : fgRgb,
								isLit ? 1.0 : unlitAlpha
							);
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
							const isLit = segIdx < lit;
							gskFillRoundedRect(
								snapshot,
								sx,
								barY,
								segW,
								barH,
								rad,
								isLit ? fillRgb : fgRgb,
								isLit ? 1.0 : unlitAlpha
							);
						}
					}
				} else if (isHairline) {
					const meterRgb: Rgb01 = tone === 'error' ? pal.error : pal.primary;
					const pad = 8;
					const ruleAlpha = pal.isLight ? 0.16 : 0.18;
					if (isVertical) {
						const barX = capX + Math.max(4, strokeW + 3);
						const availH = Math.max(8, capH - pad * 2);
						const topY = capY + pad;
						gskFillRoundedRect(snapshot, barX, topY, 2, availH, 0, fgRgb, ruleAlpha);

						const fillH = Math.max(2, clampedRatio * availH);
						const fy = topY + availH - fillH;
						gskFillRoundedRect(snapshot, barX, fy, 2, fillH, 0, meterRgb, 1.0);
						gskFillRoundedRect(snapshot, barX - 2, fy - 1, 6, 2, 0, meterRgb, 1.0);
					} else {
						const barY = capY + capH - 4 - Math.max(1, strokeW);
						const availW = Math.max(8, capW - pad * 2);
						const startX = capX + pad;
						gskFillRoundedRect(snapshot, startX, barY, availW, 2, 0, fgRgb, ruleAlpha);

						const fillW = Math.max(2, clampedRatio * availW);
						const fx = rtl ? startX + availW - fillW : startX;
						gskFillRoundedRect(snapshot, fx, barY, fillW, 2, 0, meterRgb, 1.0);

						const tickX = rtl ? fx - 1 : fx + fillW - 1;
						gskFillRoundedRect(snapshot, tickX, barY - 2, 2, 6, 0, meterRgb, 1.0);
					}
				} else {
					const barH = 4;
					const trackAlpha = pal.isLight ? 0.14 : 0.16;
					if (isVertical) {
						const barX = capX + strokeW;
						const barW = Math.min(barH, Math.max(3, capW - strokeW * 2));
						const barY = capY + strokeW;
						const availH = Math.max(4, capH - strokeW * 2);
						gskFillRoundedRect(snapshot, barX, barY, barW, availH, 0, fgRgb, trackAlpha);

						const fillH = Math.max(2, clampedRatio * availH);
						gskFillRoundedRect(snapshot, barX, barY + availH - fillH, barW, fillH, 0, fillRgb, 1.0);
					} else {
						const barY = capY + capH - barH - Math.max(0, strokeW - 0.5);
						gskFillRoundedRect(snapshot, capX, barY, capW, barH, 0, fgRgb, trackAlpha);

						const fillW = Math.max(2, clampedRatio * capW);
						const fx = rtl ? capX + capW - fillW : capX;
						gskFillRoundedRect(snapshot, fx, barY, fillW, barH, 0, fillRgb, 1.0);
					}
				}
			} finally {
				if (clipped) snapshot.pop();
			}
		}

		// 3. Continuous outer rim stroke matching active theme geometry
		if (strokeW > 0 || materialFinish === 'glass') {
			const rimStroke = gskCreateStroke(Math.max(1, strokeW || 1));
			if (rimStroke) {
				if (materialFinish === 'glass' && bounds) {
					const white: Rgb01 = [1, 1, 1];
					const black: Rgb01 = [0, 0, 0];
					gskStrokeLinearGradient(
						snapshot,
						capPath,
						rimStroke,
						0,
						capY,
						0,
						capY + capH,
						pal.isLight
							? [
									{ offset: 0, rgb: white, alpha: 0.48 },
									{ offset: 0.35, rgb: black, alpha: 0.1 },
									{ offset: 1, rgb: black, alpha: 0.1 }
								]
							: [
									{ offset: 0, rgb: white, alpha: 0.26 },
									{ offset: 0.35, rgb: white, alpha: 0.14 },
									{ offset: 1, rgb: white, alpha: 0.14 }
								],
						bounds
					);
				} else {
					gskStrokeSolid(snapshot, capPath, rimStroke, fgRgb, pal.isLight ? 0.18 : 0.16);
				}
			}
		}
	}

	let pendingDraw = false;

	const attachMeter = setup((widget: any) => {
		area = widget;
		setGskSnapshotFunc(widget, snapshotDraw);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => {
			if (pendingDraw) {
				pendingDraw = false;
				widget.queue_draw?.();
			}
		});
		return () => {
			scope.dispose();
			clearGskSnapshotFunc(widget);
			if (area === widget) area = null;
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

<gsk-canvas
	{@attach attachMeter}
	class="shell-slider"
	hexpand
	vexpand
	halign="fill"
	valign="fill"
	can-target={false}
/>
