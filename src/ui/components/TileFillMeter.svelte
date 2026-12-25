<script lang="ts">
	/**
	 * Theme-native proportional fill meter rendered via GPU `Gtk.Snapshot` / `Gsk`
	 * (`src/ui/components/TileFillMeter.svelte`).
	 */
	import { desktopStyle } from '../lib/theme.ts';
	import type { Rgb01 } from '../lib/cairo-colors.ts';
	import {
		createGskCanvasController,
		gskBuildRoundedRectPath,
		gskDrawCapsuleRim,
		gskDrawCapsuleTrough,
		gskFillLinearGradient,
		gskFillRoundedRect,
		gskRect,
		gskStrokeOpposingGradient,
		pushRectClip,
		resolveGskToneRgb,
		sampleGskPalette
	} from '../lib/gsk.ts';
	import { resolveSurfaceMaterial } from '../lib/surface-material.ts';
	import { isWidgetRtl } from '../lib/surface.ts';

	let {
		ratio = 0,
		orientation = 'horizontal',
		tone = 'primary'
	}: {
		ratio: number;
		orientation?: 'horizontal' | 'vertical';
		tone?: 'primary' | 'success' | 'warning' | 'error';
	} = $props();

	const clampedRatio = $derived(Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0);

	function snapshotDraw(widget: any, snapshot: any, width: number, height: number): void {
		if (!snapshot || width <= 2 || height <= 2) return;

		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
		const materialFinish = desktopStyle.getToken<string>('material.finish', 'glass');
		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		const isSegmented = indicatorForm === 'segmented';
		const isHairline = indicatorForm === 'hairline';
		const strokeW = Math.max(0, Math.min(3, desktopStyle.getToken<number>('stroke.width', 1)));

		const { pal, fgRgb } = sampleGskPalette(widget);
		const rtl = isWidgetRtl(widget);
		const fillRgb = resolveGskToneRgb(tone, pal);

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

		gskDrawCapsuleTrough(snapshot, capPath, capX, capY, capW, capH, capR, bounds, pal, fgRgb, materialFinish, 0, 0.1);

		if (clampedRatio > 0.004 || (materialFinish !== 'glass' && (isSegmented || isHairline))) {
			const clipped = pushRectClip(snapshot, capX, capY, capW, capH, capR, capPath);
			try {
				const isVertical = orientation === 'vertical';
				const reverse = isVertical || rtl;
				const fillAxis = (m: number, c: number, mLen: number, cLen: number, r: number, rgb: Rgb01, a: number) =>
					isVertical
						? gskFillRoundedRect(snapshot, c, m, cLen, mLen, r, rgb, a)
						: gskFillRoundedRect(snapshot, m, c, mLen, cLen, r, rgb, a);

				if (materialFinish === 'glass' && !pal.highContrast) {
					const white: Rgb01 = [1, 1, 1];
					const mainOrigin = isVertical ? capY : capX;
					const mainSpan = isVertical ? capH : capW;
					const fillLen = Math.max(2, clampedRatio * mainSpan);
					const fm = reverse ? mainOrigin + mainSpan - fillLen : mainOrigin;
					const fx = isVertical ? capX : fm;
					const fy = isVertical ? fm : capY;
					const fw = isVertical ? capW : fillLen;
					const fh = isVertical ? fillLen : capH;

					if (tone === 'error') {
						gskFillRoundedRect(snapshot, fx, fy, fw, fh, 0, fillRgb, 0.32);
					} else {
						const fillPath = gskBuildRoundedRectPath(fx, fy, fw, fh, 0);
						const fillBounds = gskRect(fx, fy, fw, fh);
						const g0 = reverse ? mainOrigin + mainSpan : mainOrigin;
						const g1 = reverse
							? mainOrigin + mainSpan * (1 - clampedRatio)
							: mainOrigin + mainSpan * clampedRatio;
						if (fillPath && fillBounds) {
							gskFillLinearGradient(
								snapshot,
								fillPath,
								isVertical ? 0 : g0,
								isVertical ? g0 : 0,
								isVertical ? 0 : g1,
								isVertical ? g1 : 0,
								[
									{ offset: 0, rgb: white, alpha: pal.isLight ? 0.86 : 0.2 },
									{ offset: 1, rgb: white, alpha: pal.isLight ? 0.94 : 0.3 }
								],
								fillBounds
							);
						}
					}
					if (clampedRatio > 0.01 && clampedRatio < 0.995) {
						const edgeM = reverse ? fm : fm + fillLen - 1.5;
						fillAxis(edgeM, isVertical ? capX : capY, 1.5, isVertical ? capW : capH, 0, pal.isLight ? [0, 0, 0] : white, pal.isLight ? 0.08 : 0.4);
					}
				} else if (isSegmented) {
					const gap = 3;
					const pad = 8;
					const rad = corner === 'sharp' ? 0 : Math.min(1.5, shapeRadius);
					const unlitAlpha = pal.isLight ? 0.16 : 0.18;
					const barCross = isVertical
						? capX + Math.max(3, strokeW + 2)
						: capY + capH - 5 - Math.max(2, strokeW + 2);
					const startM = (isVertical ? capY : capX) + pad;
					const avail = Math.max(8, (isVertical ? capH : capW) - pad * 2);
					const segCount = Math.max(
						isVertical ? 6 : 8,
						Math.min(isVertical ? 20 : 24, Math.floor((avail + gap) / (6 + gap)))
					);
					const segLen = Math.max(3, (avail - gap * (segCount - 1)) / segCount);
					const lit = Math.round(clampedRatio * segCount);
					for (let i = 0; i < segCount; i++) {
						const isLit = (reverse ? segCount - 1 - i : i) < lit;
						fillAxis(startM + i * (segLen + gap), barCross, segLen, 5, rad, isLit ? fillRgb : fgRgb, isLit ? 1.0 : unlitAlpha);
					}
				} else if (isHairline) {
					const meterRgb: Rgb01 = tone === 'error' ? pal.error : pal.primary;
					const pad = 8;
					const barCross = isVertical
						? capX + Math.max(4, strokeW + 3)
						: capY + capH - 4 - Math.max(1, strokeW);
					const startM = (isVertical ? capY : capX) + pad;
					const avail = Math.max(8, (isVertical ? capH : capW) - pad * 2);
					const fillLen = Math.max(2, clampedRatio * avail);
					const fm = reverse ? startM + avail - fillLen : startM;
					const tickM = reverse ? fm - 1 : fm + fillLen - 1;
					fillAxis(startM, barCross, avail, 2, 0, fgRgb, pal.isLight ? 0.16 : 0.18);
					fillAxis(fm, barCross, fillLen, 2, 0, meterRgb, 1.0);
					fillAxis(tickM, barCross - 2, 2, 6, 0, meterRgb, 1.0);
				} else {
					const barH = 4;
					const barCross = isVertical ? capX + strokeW : capY + capH - barH - Math.max(0, strokeW - 0.5);
					const thick = isVertical ? Math.min(barH, Math.max(3, capW - strokeW * 2)) : barH;
					const startM = isVertical ? capY + strokeW : capX;
					const avail = isVertical ? Math.max(4, capH - strokeW * 2) : capW;
					const fillLen = Math.max(2, clampedRatio * avail);
					const fm = reverse ? startM + avail - fillLen : startM;
					fillAxis(startM, barCross, avail, thick, 0, fgRgb, pal.isLight ? 0.14 : 0.16);
					fillAxis(fm, barCross, fillLen, thick, 0, fillRgb, 1.0);
				}
			} finally {
				if (clipped) snapshot.pop();
			}
		}

		const surfaceMat = resolveSurfaceMaterial(
			(path, fallback) => desktopStyle.getToken(path, fallback),
			{ width: capW, height: capH, active: false }
		);
		if (materialFinish === 'glass' && !pal.isLight && surfaceMat.rim && bounds) {
			gskStrokeOpposingGradient(
				snapshot,
				capPath,
				surfaceMat.rim.strokeWidth,
				capY,
				capH,
				surfaceMat.rim.topAlpha,
				surfaceMat.rim.midAlpha,
				surfaceMat.rim.bottomAlpha,
				bounds,
				undefined,
				surfaceMat.rim.lightAngleDeg,
				capX,
				capW
			);
		} else {
			gskDrawCapsuleRim(snapshot, capPath, capY, capH, bounds, pal, fgRgb, materialFinish, strokeW);
		}
	}

	const canvas = createGskCanvasController(snapshotDraw);

	$effect(() => {
		void clampedRatio;
		void orientation;
		void tone;
		void desktopStyle.themeRevision;
		canvas.queueDraw();
	});
</script>

<gsk-canvas
	{@attach canvas.attach}
	class="shell-slider"
	hexpand
	vexpand
	halign="fill"
	valign="fill"
	can-target={false}
/>
