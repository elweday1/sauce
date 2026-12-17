<script lang="ts">
	/**
	 * Accessible Material 3 Expressive Slider rendered in Cairo (`src/ui/Slider.svelte`).
	 *
	 * - Full AT-SPI2 / Orca accessibility: `focusable`, `accessible-role="slider"`, `aria-label`,
	 *   `aria-valuenow`, `aria-valuemin`, `aria-valuemax`, `aria-valuetext`, `aria-disabled`.
	 * - Full keyboard control via `Gtk.EventControllerKey` (RTL-aware `Left`/`Right`, `Up`/`Down` ±step,
	 *   `PageUp`/`PageDown` ±10%, `Home`/`End` min/max) + visible Cairo focus ring.
	 * - Respects `isReducedMotion()` and scales hit target to >= 44px in tablet/touch mode.
	 * - Theme-adaptive colors sampled directly from GTK4 widget styles (zero legacy service coupling).
	 * - Sleeps at 0.0% CPU whenever settled.
	 */
	import Cairo from 'cairo';
	import { desktopStyle, getGI, isReducedMotion, safeRemoveController, setup, SignalScope } from '#gtk';
	import {
		getRefreshRateDt,
		scaleSpringDt,
		stepSpring,
		type SpringPhysics,
		type SpringState
	} from '#gtk/motion';
	import {
		isTabletModeWidget,
		isWidgetFocusVisible,
		sampleWidgetPalette,
		type Rgb01
	} from '../lib/cairo-colors.ts';

	let {
		value = 0,
		min = 0,
		max = 100,
		step = 1,
		wheelStep = 5,
		stickyDetent,
		detentPullPx = 16,
		size = 'md',
		orientation = 'horizontal',
		muted = false,
		disabled = false,
		label = '',
		valueText = '',
		tablet = false,
		accentRgb,
		oninput,
		onchange,
		ondragstate,
		onkeydown
	}: {
		value: number;
		min?: number;
		max?: number;
		step?: number;
		wheelStep?: number;
		/** Optional sticky detent value (e.g. `100` on a `0..150` overdrive slider): draws a track marker and sticks until deliberately pulled past. */
		stickyDetent?: number;
		/** Extra pixels user must pull past `stickyDetent` before breaking into the extended zone (default `16`). */
		detentPullPx?: number;
		size?: 'xs' | 'sm' | 'tile' | 'md' | 'capsule';
		orientation?: 'horizontal' | 'vertical';
		muted?: boolean;
		disabled?: boolean;
		label?: string;
		valueText?: string;
		tablet?: boolean;
		accentRgb?: Rgb01;
		oninput?: (val: number) => void;
		onchange?: (val: number) => void;
		ondragstate?: (active: boolean) => void;
		onkeydown?: (info: { keyval: number; keycode: number; state: number; widget: any }) => boolean | void;
	} = $props();

	let area: any = null;
	let tickId: number | null = null;
	let lastUs = 0;

	let dragging = false;
	let dragStartX = 0;
	let dragStartY = 0;
	let dragValue = 0;
	let detentUnlocked = false;
	let hovered = false;
	let keyboardFocused = false;
	let detectedTablet = $state(false);

	// Animated spring state (4ms sub-stepped via `#gtk/motion` `stepSpring`)
	const RATIO_SPRING_PHYSICS: SpringPhysics = {
		stiffness: 420,
		damping: 32,
		posEps: 0.001,
		velEps: 0.01
	};
	const ratioSpring: SpringState = { value: -1, velocity: 0 };
	let pressAnim = 0;
	let hoverAnim = 0;

	const targetRatio = $derived(
		max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0
	);

	const baseHeight = $derived(
		orientation === 'vertical'
			? size === 'capsule'
				? 96
				: 32
			: size === 'capsule'
				? 52
				: size === 'xs'
					? 20
					: size === 'tile'
						? 22
						: size === 'sm'
							? 28
							: 36
	);
	const widgetHeight = $derived(
		orientation === 'vertical'
			? baseHeight
			: tablet || detectedTablet
				? Math.max(44, baseHeight)
				: baseHeight
	);
	const minWidth = $derived(
		orientation === 'vertical'
			? 44
			: size === 'capsule'
				? 120
				: size === 'xs' || size === 'tile'
					? 56
					: size === 'sm'
						? 96
						: 88
	);
	const resolvedValueText = $derived(
		valueText || (step < 1 ? value.toFixed(1) : `${Math.round(value)}`)
	);

	function clampAndStep(raw: number): number {
		const clamped = Math.max(min, Math.min(max, raw));
		if (step <= 0) return clamped;
		const snapped = min + Math.round((clamped - min) / step) * step;
		// Normalize floating-point rounding drift for fractional steps like 0.1
		const decimals = step < 1 ? Math.min(4, String(step).split('.')[1]?.length ?? 2) : 0;
		const fixed = decimals > 0 ? Number(snapped.toFixed(decimals)) : Math.round(snapped);
		return Math.max(min, Math.min(max, fixed));
	}

	function isWidgetRtl(widget: any): boolean {
		const Gtk = getGI('Gtk', '4.0');
		return Boolean(Gtk?.TextDirection?.RTL !== undefined && widget?.get_direction?.() === Gtk.TextDirection.RTL);
	}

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

	function asymRoundedRectV(
		cr: any,
		x: number,
		y: number,
		w: number,
		h: number,
		rTop: number,
		rBottom: number
	) {
		if (w <= 0.5 || h <= 0.5) return;
		const rt = Math.min(rTop, w / 2, h / 2);
		const rb = Math.min(rBottom, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rt, y + rt, rt, -Math.PI / 2, 0);
		cr.arc(x + w - rb, y + h - rb, rb, 0, Math.PI / 2);
		cr.arc(x + rb, y + h - rb, rb, Math.PI / 2, Math.PI);
		cr.arc(x + rt, y + rt, rt, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	const hasDetent = $derived(
		typeof stickyDetent === 'number' &&
			Number.isFinite(stickyDetent) &&
			stickyDetent > min &&
			stickyDetent < max
	);
	const detentRatio = $derived(
		hasDetent && max > min ? (stickyDetent! - min) / (max - min) : -1
	);

	function ratioToValue(ratio: number, usablePx: number, isDragUpdate = false): number {
		if (hasDetent && stickyDetent !== undefined) {
			const dRatio = (stickyDetent - min) / (max - min);
			const pullPx = Math.max(6, detentPullPx);
			const pullRatio = pullPx / Math.max(1, usablePx);
			const snapZone = 4 / Math.max(1, usablePx);

			if (!detentUnlocked) {
				if (ratio <= dRatio) {
					return clampAndStep(min + ratio * (max - min));
				}
				if (ratio < dRatio + pullRatio) {
					// Magnetically stick right at the 100% marker until deliberately pulled past threshold!
					return clampAndStep(stickyDetent);
				}
				// User pulled decisively past resistance threshold -> unlock overdrive zone!
				detentUnlocked = true;
				const remSpan = Math.max(0.01, 1 - (dRatio + pullRatio));
				const overT = Math.max(0, Math.min(1, (ratio - (dRatio + pullRatio)) / remSpan));
				return clampAndStep(stickyDetent + overT * (max - stickyDetent));
			}

			// Already in unlocked overdrive zone: scrub smoothly, re-locking when pulled back <= detent
			if (isDragUpdate && Math.abs(ratio - dRatio) <= snapZone) {
				detentUnlocked = false;
				return clampAndStep(stickyDetent);
			}
			if (ratio <= dRatio) {
				detentUnlocked = false;
				return clampAndStep(min + ratio * (max - min));
			}
		}

		return clampAndStep(min + ratio * (max - min));
	}

	function pointToValue(
		x: number,
		y: number,
		width: number,
		height: number,
		rtl: boolean,
		isDragUpdate = false
	): number {
		const pad =
			size === 'capsule'
				? 2
				: size === 'tile'
					? 4
					: size === 'xs'
						? 6
						: orientation === 'vertical'
							? 8
							: 10;
		if (orientation === 'vertical') {
			const usable = Math.max(1, height - pad * 2);
			const rawRatio = Math.max(0, Math.min(1, 1 - (y - pad) / usable));
			return ratioToValue(rawRatio, usable, isDragUpdate);
		}
		const usable = Math.max(1, width - pad * 2);
		const rawRatio = Math.max(0, Math.min(1, (x - pad) / usable));
		return ratioToValue(rtl ? 1 - rawRatio : rawRatio, usable, isDragUpdate);
	}

	function commitKeyboardValue(next: number) {
		const clamped = clampAndStep(next);
		if (clamped === value) return;
		oninput?.(clamped);
		onchange?.(clamped);
		wakeAnimation();
		area?.queue_draw?.();
	}

	function draw(widget: any, cr: any, width: number, height: number) {
		if (ratioSpring.value < 0) ratioSpring.value = targetRatio;

		const isXs = size === 'xs';
		const isTile = size === 'tile';
		const isSm = size === 'sm';
		const isCapsule = size === 'capsule';
		const isVertical = orientation === 'vertical';
		const padX = isCapsule ? 1 : isTile ? 4 : isXs ? 6 : 10;

		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		const indicatorHandle = desktopStyle.getToken<string>('indicator.handle', 'knob');
		const indicatorThickness = desktopStyle.getToken<number>('indicator.thickness', 6);
		const indicatorSegments = desktopStyle.getToken<number>('indicator.segments', 16);
		const indicatorStops = desktopStyle.getToken<boolean>('indicator.stops', false);
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
		const materialFinish = desktopStyle.getToken<string>('material.finish', 'glass');
		const materialGlow = desktopStyle.getToken<number>('material.glow', 0.25);

		const isSegmented = indicatorForm === 'segmented';
		const isExpressive =
			indicatorForm === 'expressive' || indicatorForm === 'wavy' || indicatorHandle === 'bar';
		const isFader = !isExpressive && (indicatorHandle === 'fader' || isSegmented);
		const isHairline = !isExpressive && !isFader && (indicatorForm === 'hairline' || indicatorHandle === 'tick');
		const isAdwaita = !isExpressive && !isFader && !isHairline && materialFinish === 'matte';
		const isPill = !isExpressive && !isFader && !isHairline && !isAdwaita;

		const rtl = isWidgetRtl(widget);
		const usableW = Math.max(12, width - padX * 2);
		const ratio = Math.max(0, Math.min(1, ratioSpring.value));
		const visualRatio = rtl ? 1 - ratio : ratio;
		const handleX = padX + visualRatio * usableW;
		const cy = height / 2;

		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const [pr, pg, pb] = pal.primary;
		const [sr, sg, sb] = pal.secondary;

		const [ar, ag, ab]: Rgb01 = accentRgb
			? accentRgb
			: isCapsule || pal.highContrast || pal.isLight || isFader || isAdwaita || isHairline
				? [pr, pg, pb]
				: [sr, sg, sb];

		const focusVisible = isWidgetFocusVisible(widget, keyboardFocused);
		const isOverDetent =
			hasDetent && stickyDetent !== undefined && (dragging ? dragValue : value) > stickyDetent;

		/* --- Full-Width / Full-Height Capsule Slider (Theme Grammar: `indicator.form === 'capsule'`) --- */
		if (isCapsule) {
			const strokeW = Math.max(0, Math.min(3, desktopStyle.getToken<number>('stroke.width', 1)));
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

			// 1. Translucent / card-tinted trough preserving theme corner geometry
			cr.save();
			asymRoundedRect(cr, capX, capY, capW, capH, capR, capR);
			if (materialFinish === 'glass') {
				const baseGrad = new Cairo.LinearGradient(0, capY, 0, capY + capH);
				if (pal.isLight) {
					baseGrad.addColorStopRGBA(0, 1, 1, 1, 0.72 + hoverAnim * 0.08);
					baseGrad.addColorStopRGBA(0.55, 1, 1, 1, 0.46 + hoverAnim * 0.08);
					baseGrad.addColorStopRGBA(1, 1, 1, 1, 0.58 + hoverAnim * 0.08);
				} else {
					baseGrad.addColorStopRGBA(0, 1, 1, 1, 0.13 + hoverAnim * 0.04);
					baseGrad.addColorStopRGBA(0.52, 1, 1, 1, 0.05 + hoverAnim * 0.03);
					baseGrad.addColorStopRGBA(1, 1, 1, 1, 0.08 + hoverAnim * 0.03);
				}
				cr.setSource(baseGrad);
			} else {
				cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.11 + hoverAnim * 0.04 : 0.09 + hoverAnim * 0.04);
			}
			cr.fill();
			cr.restore();

			// 2. Smooth clipped active fill + 100% detent indicator dot
			cr.save();
			asymRoundedRect(cr, capX, capY, capW, capH, capR, capR);
			cr.clip();

			if (ratio > 0.002) {
				const isGlassCapsule = materialFinish === 'glass' && !pal.highContrast;
				const fillAlpha =
					muted || disabled
						? 0.24
						: pal.isLight
							? 0.72 + pressAnim * 0.08
							: 0.76 + pressAnim * 0.08;

				if (muted || disabled) {
					cr.setSourceRGBA(fgR, fgG, fgB, fillAlpha);
				} else if (isGlassCapsule) {
					const fillGrad = isVertical
						? new Cairo.LinearGradient(0, capY + capH, 0, capY + capH * (1 - ratio))
						: new Cairo.LinearGradient(
								rtl ? capX + capW : capX,
								0,
								rtl ? capX + capW * (1 - ratio) : capX + capW * ratio,
								0
							);
					const a0 = pal.isLight ? 0.86 : 0.22 + pressAnim * 0.04;
					const a1 = pal.isLight ? 0.94 : 0.34 + pressAnim * 0.04;
					fillGrad.addColorStopRGBA(0, 1, 1, 1, a0);
					fillGrad.addColorStopRGBA(1, 1, 1, 1, a1);
					cr.setSource(fillGrad);
				} else {
					const fillGrad = isVertical
						? new Cairo.LinearGradient(0, capY + capH, 0, capY + capH * (1 - ratio))
						: new Cairo.LinearGradient(
								rtl ? capX + capW : capX,
								0,
								rtl ? capX + capW * (1 - ratio) : capX + capW * ratio,
								0
							);
					fillGrad.addColorStopRGBA(0, ar, ag, ab, fillAlpha * 0.92);
					fillGrad.addColorStopRGBA(1, ar, ag, ab, fillAlpha);
					cr.setSource(fillGrad);
				}

				if (isVertical) {
					const spanH = Math.max(2, ratio * capH);
					const fy = capY + capH - spanH;
					cr.rectangle(capX, fy, capW, spanH);
					cr.fill();
					if (materialFinish === 'glass' && ratio > 0.01 && ratio < 0.995) {
						cr.moveTo(capX, fy + 0.75);
						cr.lineTo(capX + capW, fy + 0.75);
						cr.setSourceRGBA(pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0.09 : 0.42);
						cr.setLineWidth(1.5);
						cr.stroke();
					}
				} else {
					const spanW = Math.max(2, ratio * capW);
					const fx = rtl ? capX + capW - spanW : capX;
					cr.rectangle(fx, capY, spanW, capH);
					cr.fill();
					if (materialFinish === 'glass' && ratio > 0.01 && ratio < 0.995) {
						const edgeX = rtl ? fx + 0.75 : fx + spanW - 0.75;
						cr.moveTo(edgeX, capY);
						cr.lineTo(edgeX, capY + capH);
						cr.setSourceRGBA(pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0 : 1, pal.isLight ? 0.09 : 0.42);
						cr.setLineWidth(1.5);
						cr.stroke();
					}
				}
			}

			if (detentRatio > 0 && detentRatio < 1) {
				cr.newSubPath();
				if (isVertical) {
					const dY = capY + (1 - detentRatio) * capH;
					cr.arc(capX + capW - 5.5, dY, 1.6, 0, Math.PI * 2);
				} else {
					const dX = capX + (rtl ? 1 - detentRatio : detentRatio) * capW;
					cr.arc(dX, capY + capH - 5.5, 1.6, 0, Math.PI * 2);
				}
				cr.setSourceRGBA(fgR, fgG, fgB, isOverDetent ? 0.68 : 0.38);
				cr.fill();
			}

			cr.restore();

			// 3. Single continuous outer rim stroke (smoothly wraps corners — zero detached top lines)
			if (strokeW > 0 || materialFinish === 'glass') {
				cr.save();
				asymRoundedRect(cr, capX, capY, capW, capH, capR, capR);
				const activeStroke = hoverAnim > 0.05 || pressAnim > 0.05;
				if (materialFinish === 'glass') {
					const rimGrad = new Cairo.LinearGradient(0, capY, 0, capY + capH);
					if (pal.isLight) {
						const baseA = 0.1 + hoverAnim * 0.06;
						rimGrad.addColorStopRGBA(0, 1, 1, 1, activeStroke ? 0.56 : 0.48);
						rimGrad.addColorStopRGBA(0.35, 0, 0, 0, baseA);
						rimGrad.addColorStopRGBA(1, 0, 0, 0, baseA);
					} else {
						const baseA = 0.14 + hoverAnim * 0.08;
						rimGrad.addColorStopRGBA(0, 1, 1, 1, activeStroke ? 0.34 : 0.26);
						rimGrad.addColorStopRGBA(0.35, 1, 1, 1, baseA);
						rimGrad.addColorStopRGBA(1, 1, 1, 1, baseA);
					}
					cr.setSource(rimGrad);
				} else {
					cr.setSourceRGBA(
						fgR,
						fgG,
						fgB,
						activeStroke ? (pal.isLight ? 0.28 : 0.26) : pal.isLight ? 0.18 : 0.16
					);
				}
				cr.setLineWidth(Math.max(1, strokeW || 1));
				cr.stroke();
				cr.restore();
			}

			// 4. Keyboard-only focus ring
			if (focusVisible && !disabled) {
				cr.save();
				const ringPad = 2;
				asymRoundedRect(
					cr,
					ringPad,
					ringPad,
					Math.max(4, width - ringPad * 2),
					Math.max(4, height - ringPad * 2),
					Math.max(0, capR - 1),
					Math.max(0, capR - 1)
				);
				cr.setSourceRGBA(ar, ag, ab, 0.95);
				cr.setLineWidth(pal.highContrast ? 2.5 : 1.75);
				cr.stroke();
				cr.restore();
			}
			return;
		}

		/* --- Vertical Slider --- */
		if (isVertical) {
			if (isExpressive) {
				const vPad = isTile ? 4 : isXs ? 6 : 10;
				const usableH = Math.max(12, height - vPad * 2);
				const cx = width / 2;
				const handleY = vPad + (1 - ratio) * usableH;

				const trackW = Math.max(
					8,
					Math.min(
						18,
						isXs
							? Math.min(10, indicatorThickness)
							: isTile
								? Math.min(13, indicatorThickness)
								: isSm
									? Math.min(13, indicatorThickness)
									: Math.max(12, indicatorThickness)
					)
				);
				const outerR =
					corner === 'sharp'
						? 0
						: corner === 'crisp'
							? Math.min(shapeRadius, trackW / 2)
							: trackW / 2;
				const innerR = corner === 'sharp' ? 0 : isXs ? 1.8 : 2.0;
				const trackX = cx - trackW / 2;

				const restHandleH = isXs ? 3.5 : isTile ? 3.8 : 4.0;
				const handleH = Math.max(2.0, restHandleH - pressAnim * (restHandleH - 2.0));
				const baseHandleW = isXs ? 15 : isTile ? 19 : isSm ? 21 : 24;
				const handleW = Math.min(width - 4, baseHandleW + pressAnim * 2.0 + hoverAnim * 0.6);
				const gap = isXs ? 4.0 : isTile ? 4.5 : isSm ? 5.0 : 6.0;

				const activeTop = handleY + handleH / 2 + gap;
				const activeBottom = height - vPad;
				const activeH = activeBottom - activeTop;

				const inactiveTop = vPad;
				const inactiveBottom = handleY - handleH / 2 - gap;
				const inactiveH = inactiveBottom - inactiveTop;

				const detentY = hasDetent ? vPad + (1 - detentRatio) * usableH : -1;
				const stopDotR = isXs ? 1.4 : isTile ? 1.6 : isSm ? 1.75 : 2.0;

				// 1. Active Track (bottom segment, cleanly split below handle)
				if (activeH > 1.5) {
					cr.save();
					asymRoundedRectV(cr, trackX, activeTop, trackW, activeH, innerR, outerR);
					if (muted || disabled) {
						cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.45 : 0.32);
					} else {
						cr.setSourceRGBA(ar, ag, ab, 1.0);
					}
					cr.fill();
					if (pal.highContrast) {
						cr.setSourceRGBA(fgR, fgG, fgB, 0.95);
						cr.setLineWidth(1.5);
						asymRoundedRectV(cr, trackX, activeTop, trackW, activeH, innerR, outerR);
						cr.stroke();
					}
					cr.restore();
				}

				// 2. Inactive Track (top segment, cleanly split above handle)
				if (inactiveH > 1.5) {
					cr.save();
					asymRoundedRectV(cr, trackX, inactiveTop, trackW, inactiveH, outerR, innerR);
					if (pal.highContrast) {
						cr.setSourceRGBA(fgR, fgG, fgB, 0.22);
						cr.fillPreserve();
						cr.setSourceRGBA(fgR, fgG, fgB, 0.9);
						cr.setLineWidth(1.5);
						cr.stroke();
					} else if (muted || disabled) {
						cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.14 : 0.15);
						cr.fill();
					} else if (pal.isLight) {
						cr.setSourceRGBA(ar, ag, ab, 0.2);
						cr.fill();
					} else {
						const tr = pr * 0.68 + ar * 0.32;
						const tg = pg * 0.68 + ag * 0.32;
						const tb = pb * 0.68 + ab * 0.32;
						cr.setSourceRGBA(tr, tg, tb, 0.42);
						cr.fill();
					}

					if (indicatorStops && inactiveH > outerR * 1.9) {
						cr.newSubPath();
						cr.arc(cx, vPad + outerR, stopDotR, 0, Math.PI * 2);
						if (muted || disabled) {
							cr.setSourceRGBA(fgR, fgG, fgB, 0.38);
						} else {
							cr.setSourceRGBA(ar, ag, ab, pal.isLight ? 0.85 : 0.92);
						}
						cr.fill();
					}
					cr.restore();
				}

				// 2b. Sticky Detent Marker
				if (
					hasDetent &&
					detentY >= vPad + outerR &&
					detentY <= height - vPad - outerR &&
					Math.abs(detentY - handleY) > handleH / 2 + gap + stopDotR
				) {
					cr.save();
					const detentInActive = detentY > activeTop;
					cr.newSubPath();
					cr.arc(cx, detentY, stopDotR, 0, Math.PI * 2);
					if (detentInActive) {
						if (pal.isLight) {
							cr.setSourceRGBA(1, 1, 1, 0.86);
						} else {
							cr.setSourceRGBA(0.06, 0.08, 0.12, 0.72);
						}
					} else {
						cr.setSourceRGBA(ar, ag, ab, 0.75);
					}
					cr.fill();
					cr.restore();
				}

				// 3. State-layer halo
				const stateAlpha = Math.max(hoverAnim * 0.14, pressAnim * 0.22, focusVisible ? 0.18 : 0);
				if (stateAlpha > 0.01 && !disabled) {
					cr.save();
					const haloH = Math.min(handleH + gap * 1.4, handleH + 8);
					const haloW = Math.min(width, handleW + 4);
					const haloR = Math.min(haloW, haloH) / 2;
					asymRoundedRect(
						cr,
						cx - haloW / 2,
						handleY - haloH / 2,
						haloW,
						haloH,
						haloR,
						haloR
					);
					cr.setSourceRGBA(ar, ag, ab, stateAlpha);
					cr.fill();
					cr.restore();
				}

				// 4. Horizontal Rounded Bar Handle
				cr.save();
				const thumbR = Math.min(handleW, handleH) / 2;
				asymRoundedRect(
					cr,
					cx - handleW / 2,
					handleY - handleH / 2,
					handleW,
					handleH,
					thumbR,
					thumbR
				);
				if (muted || disabled) {
					cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.65 : 0.5);
				} else {
					cr.setSourceRGBA(ar, ag, ab, 1.0);
				}
				cr.fill();
				cr.restore();

				// 5. Keyboard-only focus ring
				if (focusVisible && !disabled) {
					cr.save();
					const ringPad = 1.5;
					asymRoundedRect(
						cr,
						ringPad,
						ringPad,
						Math.max(4, width - ringPad * 2),
						Math.max(4, height - ringPad * 2),
						Math.min(8, (width - ringPad * 2) / 2),
						Math.min(8, (width - ringPad * 2) / 2)
					);
					cr.setSourceRGBA(ar, ag, ab, 0.95);
					cr.setLineWidth(pal.highContrast ? 2.5 : 1.75);
					cr.stroke();
					cr.restore();
				}
				return;
			}

			/* --- Non-Expressive Vertical Slider (Matte / Fader / Hairline / Segmented) --- */
			const vPad = 6;
			const usableH = Math.max(12, height - vPad * 2);
			const cx = width / 2;
			const handleY = vPad + (1 - ratio) * usableH;
			const trackW = isHairline
				? Math.max(2, Math.min(4, indicatorThickness))
				: isExpressive
					? Math.max(10, Math.min(18, indicatorThickness + 4))
					: Math.max(5, Math.min(11, indicatorThickness));
			const trackX = cx - trackW / 2;
			const trackR =
				corner === 'sharp' || isHairline
					? 0
					: corner === 'crisp' || isFader
						? Math.min(shapeRadius, 2, trackW / 2)
						: trackW / 2;

			const vSegW = Math.max(10, Math.min(14, width - 20));
			if (isSegmented) {
				const gap = 3;
				const segH = Math.max(5, Math.min(8, Math.round(vSegW * 0.6)));
				const segCount = Math.max(6, Math.min(20, Math.floor((usableH + gap) / (segH + gap))));
				const totalH = segCount * segH + (segCount - 1) * gap;
				const startY = vPad + (usableH - totalH) * 0.5;
				const sx = cx - vSegW / 2;
				const lit = Math.round(ratio * segCount);
				const rad = corner === 'sharp' ? 0 : Math.min(1.5, shapeRadius);
				cr.save();
				for (let i = 0; i < segCount; i++) {
					const sy = startY + (segCount - 1 - i) * (segH + gap);
					asymRoundedRect(cr, sx, sy, vSegW, segH, rad, rad);
					if (i < lit) {
						cr.setSourceRGBA(
							muted || disabled ? fgR : ar,
							muted || disabled ? fgG : ag,
							muted || disabled ? fgB : ab,
							muted || disabled ? 0.35 : 1.0
						);
					} else {
						cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.16 : 0.18);
					}
					cr.fill();
				}
				cr.restore();
			} else {
				// Inactive track
				cr.save();
				asymRoundedRect(cr, trackX, vPad, trackW, usableH, trackR, trackR);
				if (isFader) {
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.14 : 0.12);
					cr.fillPreserve();
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.35 : 0.28);
					cr.setLineWidth(1.25);
					cr.stroke();
				} else {
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.16 : 0.18);
					cr.fill();
				}
				cr.restore();

				// Active track (bottom -> handleY)
				const activeH = Math.max(0, vPad + usableH - handleY);
				if (activeH > 1) {
					cr.save();
					asymRoundedRect(cr, trackX, handleY, trackW, activeH, trackR, trackR);
					if (muted || disabled) {
						cr.setSourceRGBA(fgR, fgG, fgB, 0.35);
					} else {
						cr.setSourceRGBA(ar, ag, ab, 1.0);
					}
					cr.fill();
					cr.restore();
				}
			}

			// Detent marker
			if (hasDetent && detentRatio > 0 && detentRatio < 1) {
				const dY = vPad + (1 - detentRatio) * usableH;
				cr.save();
				cr.newSubPath();
				cr.arc(cx, dY, 1.8, 0, Math.PI * 2);
				cr.setSourceRGBA(ratio >= detentRatio ? 1 : fgR, ratio >= detentRatio ? 1 : fgG, ratio >= detentRatio ? 1 : fgB, 0.72);
				cr.fill();
				cr.restore();
			}

			// Horizontal handle bar / Hardware fader cap / Hairline tick
			cr.save();
			if (isFader) {
				const thumbW = isSegmented ? vSegW + 8 : Math.min(width - 10, 20);
				const thumbH = isSegmented ? 6 : 9;
				const tx = cx - thumbW / 2;
				const ty = handleY - thumbH / 2;
				const tr = corner === 'sharp' ? 0 : 2;
				asymRoundedRect(cr, tx, ty, thumbW, thumbH, tr, tr);
				const [hr, hg, hb] = muted || disabled ? [fgR, fgG, fgB] : [ar, ag, ab];
				cr.setSourceRGBA(hr, hg, hb, muted || disabled ? 0.55 : 1.0);
				cr.fillPreserve();
				cr.setSourceRGBA(pal.isLight ? 0.08 : 0.05, pal.isLight ? 0.08 : 0.05, pal.isLight ? 0.09 : 0.06, 0.75);
				cr.setLineWidth(1.25);
				cr.stroke();
				cr.moveTo(tx + 4, handleY);
				cr.lineTo(tx + thumbW - 4, handleY);
				cr.setSourceRGBA(1, 1, 1, 0.72);
				cr.setLineWidth(1.2);
				cr.stroke();
			} else if (isHairline) {
				const tw = Math.min(width - 10, 14);
				const th = pressAnim > 0.1 ? 3 : 2;
				cr.rectangle(cx - tw / 2, handleY - th / 2, tw, th);
				cr.setSourceRGBA(ar, ag, ab, muted || disabled ? 0.45 : 1.0);
				cr.fill();
			} else {
				const thumbW = Math.min(width - 10, trackW + 10);
				const thumbH = 4.5;
				asymRoundedRect(cr, cx - thumbW / 2, handleY - thumbH / 2, thumbW, thumbH, corner === 'sharp' ? 0 : thumbH / 2, corner === 'sharp' ? 0 : thumbH / 2);
				const [hr, hg, hb] = muted || disabled ? [fgR, fgG, fgB] : [ar, ag, ab];
				cr.setSourceRGBA(hr, hg, hb, muted || disabled ? 0.55 : 1.0);
				cr.fill();
			}
			cr.restore();

			if (focusVisible && !disabled) {
				cr.save();
				const ringPad = 2;
				asymRoundedRect(cr, ringPad, ringPad, Math.max(4, width - ringPad * 2), Math.max(4, height - ringPad * 2), corner === 'sharp' ? 0 : 8, corner === 'sharp' ? 0 : 8);
				cr.setSourceRGBA(ar, ag, ab, 0.95);
				cr.setLineWidth(pal.highContrast ? 2.5 : 1.75);
				cr.stroke();
				cr.restore();
			}
			return;
		}

		/* --- Non-Expressive Theme Variants (Pill / Adwaita / Segmented / Fader / Hairline) --- */
		if (!isExpressive) {
			const sizeScale = isXs ? 0.72 : isTile ? 0.86 : 1;
			const segGap = 3;
			const maxFitSegs = Math.max(4, Math.floor((usableW + segGap) / (3 + segGap)));
			const segCount = Math.max(4, Math.min(24, maxFitSegs, Math.round(indicatorSegments)));
			const segW = Math.max(3, (usableW - segGap * (segCount - 1)) / segCount);
			const segBarH = Math.max(8, Math.min(12, Math.round(segW + 2)));

			if (isSegmented) {
				const by = cy - segBarH / 2;
				const lit = Math.round(ratio * segCount);
				const rad = corner === 'sharp' ? 0 : Math.min(1.5, shapeRadius);
				cr.save();
				for (let i = 0; i < segCount; i++) {
					const sx = padX + i * (segW + segGap);
					const segIdx = rtl ? segCount - 1 - i : i;
					asymRoundedRect(cr, sx, by, segW, segBarH, rad, rad);
					if (segIdx < lit) {
						cr.setSourceRGBA(
							muted || disabled ? fgR : ar,
							muted || disabled ? fgG : ag,
							muted || disabled ? fgB : ab,
							muted || disabled ? 0.35 : 1.0
						);
					} else {
						cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.16 : 0.18);
					}
					cr.fill();
				}
				cr.restore();
			} else {
				const trackH = isHairline
					? Math.max(2, Math.min(3, indicatorThickness))
					: isAdwaita
						? Math.max(3, Math.min(5, Math.round(indicatorThickness * sizeScale)))
						: isFader
							? Math.max(6, Math.min(11, Math.round(indicatorThickness * sizeScale)))
							: Math.max(4, Math.min(9, Math.round(indicatorThickness * sizeScale)));
				const trackY = cy - trackH / 2;
				const trackR =
					corner === 'sharp' || isHairline
						? 0
						: corner === 'crisp' || isFader
							? Math.min(shapeRadius, 2, trackH / 2)
							: trackH / 2;

				// Full inactive track
				cr.save();
				asymRoundedRect(cr, padX, trackY, usableW, trackH, trackR, trackR);
				if (isFader) {
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.14 : 0.12);
					cr.fillPreserve();
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.35 : 0.28);
					cr.setLineWidth(1.25);
					cr.stroke();
				} else if (isHairline) {
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.22 : 0.2);
					cr.fill();
				} else {
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.16 : 0.18);
					cr.fill();
				}
				cr.restore();

				// Active fill track
				const activeStart = rtl ? handleX : padX;
				const activeSpan = rtl ? padX + usableW - handleX : handleX - padX;
				if (activeSpan > 0.5) {
					cr.save();
					asymRoundedRect(cr, activeStart, trackY, activeSpan, trackH, trackR, trackR);
					if (muted || disabled) {
						cr.setSourceRGBA(fgR, fgG, fgB, 0.35);
					} else {
						cr.setSourceRGBA(ar, ag, ab, 1.0);
					}
					cr.fill();
					cr.restore();
				}
			}

			// Thumb / Knob / Fader Cap / Hairline Tick
			cr.save();
			if (isFader) {
				// Hardware fader cap (Teenage Engineering / Braun industrial)
				const fw = isSegmented ? 7 : isXs ? 7 : isTile ? 9 : 10;
				const fh = isSegmented
					? Math.min(height - 2, segBarH + 8)
					: Math.min(height - 2, (isXs ? 14 : isTile ? 18 : 20) + pressAnim * 1.5);
				const fx = handleX - fw / 2;
				const fy = cy - fh / 2;
				asymRoundedRect(cr, fx, fy, fw, fh, 2, 2);
				cr.setSourceRGBA(
					muted || disabled ? fgR : ar,
					muted || disabled ? fgG : ag,
					muted || disabled ? fgB : ab,
					muted || disabled ? 0.55 : 1.0
				);
				cr.fillPreserve();
				cr.setSourceRGBA(pal.isLight ? 0.08 : 0.05, pal.isLight ? 0.08 : 0.05, pal.isLight ? 0.09 : 0.06, 0.75);
				cr.setLineWidth(1.25);
				cr.stroke();
				// Center grip notch line
				cr.moveTo(handleX, fy + 4);
				cr.lineTo(handleX, fy + fh - 4);
				cr.setSourceRGBA(1, 1, 1, 0.72);
				cr.setLineWidth(1.2);
				cr.stroke();
			} else if (isHairline) {
				// Sharp 0px vertical cursor tick
				const tw = pressAnim > 0.1 ? 4 : 3;
				const th = Math.min(height - 2, (isXs ? 10 : isTile ? 12 : 14) + hoverAnim * 2);
				cr.rectangle(handleX - tw / 2, cy - th / 2, tw, th);
				cr.setSourceRGBA(ar, ag, ab, muted || disabled ? 0.45 : 1.0);
				cr.fill();
			} else {
				// Circular knob (Glass pill vs Adwaita solid matte knob)
				const baseR = isAdwaita
					? (isXs ? 6.5 : isTile ? 7.5 : 8.5)
					: (isXs ? 6 : isTile ? 7 : 7.5);
				const knobR = Math.min((height - 2) / 2, baseR + hoverAnim * 0.8 + pressAnim * 0.6);
				if (isPill && materialGlow > 0.05 && (hoverAnim > 0.05 || pressAnim > 0.05)) {
					cr.newSubPath();
					cr.arc(handleX, cy, knobR + 3.5, 0, Math.PI * 2);
					cr.setSourceRGBA(ar, ag, ab, 0.18 * Math.max(hoverAnim, pressAnim));
					cr.fill();
				}
				cr.newSubPath();
				cr.arc(handleX, cy, knobR, 0, Math.PI * 2);
				if (isAdwaita) {
					cr.setSourceRGBA(1, 1, 1, disabled ? 0.55 : 0.98);
					cr.fillPreserve();
					cr.setSourceRGBA(0, 0, 0, pal.isLight ? 0.24 : 0.35);
					cr.setLineWidth(1.0);
					cr.stroke();
				} else {
					cr.setSourceRGBA(
						muted || disabled ? fgR : 1,
						muted || disabled ? fgG : 1,
						muted || disabled ? fgB : 1,
						disabled ? 0.5 : 0.95
					);
					cr.fillPreserve();
					cr.setSourceRGBA(ar, ag, ab, 0.85);
					cr.setLineWidth(1.6);
					cr.stroke();
				}
			}
			cr.restore();

			if (focusVisible && !disabled) {
				cr.save();
				const ringPad = 1.5;
				const rr = isHairline ? 0 : isFader ? 3 : Math.min(8, (height - ringPad * 2) / 2);
				asymRoundedRect(cr, ringPad, ringPad, Math.max(4, width - ringPad * 2), Math.max(4, height - ringPad * 2), rr, rr);
				cr.setSourceRGBA(ar, ag, ab, 0.95);
				cr.setLineWidth(pal.highContrast ? 2.5 : 1.75);
				cr.stroke();
				cr.restore();
			}
			return;
		}

		// Authentic Google Material 3 Expressive slider proportions:
		// chunky full-pill outer track, crisp 2px inner corners, 6px handle gap, tall vertical bar handle
		const trackH = Math.max(
			8,
			Math.min(
				18,
				isXs
					? Math.min(10, indicatorThickness)
					: isTile
						? Math.min(13, indicatorThickness)
						: isSm
							? Math.min(13, indicatorThickness)
							: Math.max(12, indicatorThickness)
			)
		);
		const outerR = corner === 'sharp' ? 0 : corner === 'crisp' ? Math.min(shapeRadius, trackH / 2) : trackH / 2;
		const innerR = corner === 'sharp' ? 0 : isXs ? 1.8 : 2.0;
		const trackY = cy - trackH / 2;

		// Google M3 Expressive handle: 4px vertical rounded bar at rest, narrowing cleanly to 2px on press
		const restHandleW = isXs ? 3.5 : isTile ? 3.8 : 4.0;
		const handleW = Math.max(2.0, restHandleW - pressAnim * (restHandleW - 2.0));
		const baseHandleH = isXs ? 15 : isTile ? 19 : isSm ? 21 : 24;
		const handleH = Math.min(height - 2, baseHandleH + pressAnim * 2.0 + hoverAnim * 0.6);
		const gap = isXs ? 4.0 : isTile ? 4.5 : isSm ? 5.0 : 6.0;

		// Left and right segment bounds swap cleanly in RTL
		const leftX = padX;
		const leftEnd = handleX - handleW / 2 - gap;
		const leftW = leftEnd - leftX;

		const rightX = handleX + handleW / 2 + gap;
		const rightEnd = width - padX;
		const rightW = rightEnd - rightX;

		const activeX = rtl ? rightX : leftX;
		const activeW = rtl ? rightW : leftW;
		const inactiveX = rtl ? leftX : rightX;
		const inactiveW = rtl ? leftW : rightW;
		const inactiveDotX = rtl ? leftX + outerR : rightEnd - outerR;
		const detentX = hasDetent ? padX + (rtl ? 1 - detentRatio : detentRatio) * usableW : -1;
		const stopDotR = isXs ? 1.4 : isTile ? 1.6 : isSm ? 1.75 : 2.0;

		// 1. Active Track (solid Material 3 primary fill)
		if (activeW > 1.5) {
			cr.save();
			asymRoundedRect(
				cr,
				activeX,
				trackY,
				activeW,
				trackH,
				rtl ? innerR : outerR,
				rtl ? outerR : innerR
			);
			if (muted || disabled) {
				cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.45 : 0.32);
			} else {
				cr.setSourceRGBA(ar, ag, ab, 1.0);
			}
			cr.fill();
			if (pal.highContrast) {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.95);
				cr.setLineWidth(1.5);
				asymRoundedRect(
					cr,
					activeX,
					trackY,
					activeW,
					trackH,
					rtl ? innerR : outerR,
					rtl ? outerR : innerR
				);
				cr.stroke();
			}
			cr.restore();
		}

		// 2. Inactive Track (borderless Material 3 Expressive tonal `secondaryContainer` pill)
		if (inactiveW > 1.5) {
			cr.save();
			asymRoundedRect(
				cr,
				inactiveX,
				trackY,
				inactiveW,
				trackH,
				rtl ? outerR : innerR,
				rtl ? innerR : outerR
			);
			if (pal.highContrast) {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.22);
				cr.fillPreserve();
				cr.setSourceRGBA(fgR, fgG, fgB, 0.9);
				cr.setLineWidth(1.5);
				cr.stroke();
			} else if (muted || disabled) {
				cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.14 : 0.15);
				cr.fill();
			} else if (pal.isLight) {
				// Daylight M3 tonal inactive track
				cr.setSourceRGBA(ar, ag, ab, 0.2);
				cr.fill();
			} else {
				// Dark M3 tonal `secondaryContainer` track harmonized with active wallpaper/theme hue
				const tr = pr * 0.68 + ar * 0.32;
				const tg = pg * 0.68 + ag * 0.32;
				const tb = pb * 0.68 + ab * 0.32;
				cr.setSourceRGBA(tr, tg, tb, 0.42);
				cr.fill();
			}

			// Material 3 Expressive end-stop indicator dot (4px diameter centered in trailing pill cap)
			if (indicatorStops && inactiveW > outerR * 1.9) {
				cr.newSubPath();
				cr.arc(inactiveDotX, cy, stopDotR, 0, Math.PI * 2);
				if (muted || disabled) {
					cr.setSourceRGBA(fgR, fgG, fgB, 0.38);
				} else {
					cr.setSourceRGBA(ar, ag, ab, pal.isLight ? 0.85 : 0.92);
				}
				cr.fill();
			}
			cr.restore();
		}

		// 2b. Sticky Detent Marker (Material 3 tick dot inside the track at e.g. 100% nominal mark)
		if (
			hasDetent &&
			detentX >= padX + outerR &&
			detentX <= width - padX - outerR &&
			Math.abs(detentX - handleX) > handleW / 2 + gap + stopDotR
		) {
			cr.save();
			const detentInActive = rtl ? detentX > rightX : detentX < leftEnd;
			cr.newSubPath();
			cr.arc(detentX, cy, stopDotR, 0, Math.PI * 2);
			if (detentInActive) {
				// Contrasting `onPrimary` dot inside the filled active track
				if (pal.isLight) {
					cr.setSourceRGBA(1, 1, 1, 0.86);
				} else {
					cr.setSourceRGBA(0.06, 0.08, 0.12, 0.72);
				}
			} else {
				// Primary dot inside the inactive track
				cr.setSourceRGBA(ar, ag, ab, 0.75);
			}
			cr.fill();
			cr.restore();
		}

		// 3. Subtle M3 Expressive state-layer pill halo on hover/press/keyboard focus (kept neatly inside gap)
		const stateAlpha = Math.max(hoverAnim * 0.14, pressAnim * 0.22, focusVisible ? 0.18 : 0);
		if (stateAlpha > 0.01 && !disabled) {
			cr.save();
			const haloW = Math.min(handleW + gap * 1.4, handleW + 8);
			const haloH = Math.min(height, handleH + 4);
			const haloR = Math.min(haloW, haloH) / 2;
			asymRoundedRect(cr, handleX - haloW / 2, cy - haloH / 2, haloW, haloH, haloR, haloR);
			cr.setSourceRGBA(ar, ag, ab, stateAlpha);
			cr.fill();
			cr.restore();
		}

		// 4. Authentic Google Material 3 Expressive Vertical Bar Handle
		// Solid primary-themed rounded vertical pill (`4px` -> `2px` on press, cleanly split from tracks)
		cr.save();
		const thumbR = Math.min(handleW, handleH) / 2;
		const tx = handleX - handleW / 2;
		const ty = cy - handleH / 2;
		asymRoundedRect(cr, tx, ty, handleW, handleH, thumbR, thumbR);
		if (muted || disabled) {
			cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.65 : 0.5);
		} else {
			cr.setSourceRGBA(ar, ag, ab, 1.0);
		}
		cr.fill();
		cr.restore();

		// 5. Crisp Keyboard-Only Focus Ring (WCAG 2.4.7 — never shown on mouse click/drag)
		if (focusVisible && !disabled) {
			cr.save();
			const ringPad = 1.5;
			asymRoundedRect(
				cr,
				ringPad,
				ringPad,
				Math.max(4, width - ringPad * 2),
				Math.max(4, height - ringPad * 2),
				Math.min(8, (height - ringPad * 2) / 2),
				Math.min(8, (height - ringPad * 2) / 2)
			);
			cr.setSourceRGBA(ar, ag, ab, 0.95);
			cr.setLineWidth(pal.highContrast ? 2.5 : 1.75);
			cr.stroke();
			cr.restore();
		}
	}

	function stopTick() {
		if (tickId !== null && area) {
			try {
				area.remove_tick_callback?.(tickId);
			} catch {
				// ignore
			}
		}
		tickId = null;
		lastUs = 0;
	}

	function wakeAnimation() {
		if (!area) return;
		const unmapped = typeof area.get_mapped === 'function' && !area.get_mapped();
		if (isReducedMotion() || unmapped) {
			stopTick();
			ratioSpring.value = dragging
				? max > min
					? Math.max(0, Math.min(1, (dragValue - min) / (max - min)))
					: 0
				: targetRatio;
			ratioSpring.velocity = 0;
			pressAnim = dragging ? 1 : 0;
			hoverAnim = hovered ? 1 : 0;
			if (!unmapped) area.queue_draw?.();
			return;
		}
		if (tickId !== null || typeof area.add_tick_callback !== 'function') return;
		const GLib = getGI('GLib', '2.0');
		lastUs = 0;

		tickId = area.add_tick_callback((w: any, clock: any) => {
			if (isReducedMotion()) {
				ratioSpring.value = targetRatio;
				ratioSpring.velocity = 0;
				pressAnim = dragging ? 1 : 0;
				hoverAnim = hovered ? 1 : 0;
				w.queue_draw?.();
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs = clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? Date.now() * 1000);
			const rawDt =
				lastUs === 0
					? Math.min(0.05, getRefreshRateDt(clock, nowUs, 0.016))
					: Math.min(0.05, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;
			const dt = scaleSpringDt(rawDt);

			let moving = false;

			const desired = dragging
				? max > min
					? Math.max(0, Math.min(1, (dragValue - min) / (max - min)))
					: 0
				: targetRatio;

			if (dragging) {
				ratioSpring.value = desired;
				ratioSpring.velocity = 0;
			} else if (stepSpring(ratioSpring, desired, dt, RATIO_SPRING_PHYSICS)) {
				moving = true;
			}

			const targetPress = dragging ? 1 : 0;
			const targetHover = hovered ? 1 : 0;

			if (Math.abs(pressAnim - targetPress) > 0.01) {
				pressAnim += (targetPress - pressAnim) * Math.min(1, dt * 22);
				moving = true;
			} else {
				pressAnim = targetPress;
			}

			if (Math.abs(hoverAnim - targetHover) > 0.01) {
				hoverAnim += (targetHover - hoverAnim) * Math.min(1, dt * 16);
				moving = true;
			} else {
				hoverAnim = targetHover;
			}

			w.queue_draw?.();
			if (!moving) {
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	let lastContentW = -1;
	let lastContentH = -1;
	let pendingDraw = false;

	const attachSlider = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		lastContentW = minWidth;
		lastContentH = widgetHeight;
		widget.set_content_width?.(minWidth);
		widget.set_content_height?.(widgetHeight);

		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		const scope = new SignalScope();

		const syncTablet = () => {
			detectedTablet = isTabletModeWidget(widget);
			if (pendingDraw) {
				pendingDraw = false;
				if (!dragging) wakeAnimation();
				widget.queue_draw?.();
			}
		};
		syncTablet();
		scope.connect(widget, 'map', syncTablet);
		scope.connect(widget, 'unmap', stopTick);
		scope.connect(widget, 'state-flags-changed', () => {
			if (typeof widget.get_mapped !== 'function' || widget.get_mapped()) {
				widget.queue_draw?.();
			}
		});

		if (Gtk) {
			// Pointer & Touch drag scrubbing
			const drag = new Gtk.GestureDrag();
			drag.set_button?.(1);
			drag.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(drag, 'drag-begin', (g: any, startX: number, startY: number) => {
				if (disabled) return;
				g.set_state?.(Gtk.EventSequenceState.CLAIMED);
				keyboardFocused = false;
				widget.grab_focus?.();
				widget.get_root?.()?.set_focus_visible?.(false);
				dragging = true;
				detentUnlocked = hasDetent && stickyDetent !== undefined && value > stickyDetent;
				ondragstate?.(true);
				dragStartX = startX;
				dragStartY = startY;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const h = Math.max(widgetHeight, widget.get_height?.() || widgetHeight);
				const next = pointToValue(startX, startY, w, h, isWidgetRtl(widget), false);
				dragValue = next;
				ratioSpring.value = max > min ? (next - min) / (max - min) : 0;
				ratioSpring.velocity = 0;
				oninput?.(next);
				widget.queue_draw?.();
				wakeAnimation();
			});
			scope.connect(drag, 'drag-update', (_g: any, offsetX: number, offsetY: number) => {
				if (disabled || !dragging) return;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const h = Math.max(widgetHeight, widget.get_height?.() || widgetHeight);
				const next = pointToValue(dragStartX + offsetX, dragStartY + offsetY, w, h, isWidgetRtl(widget), true);
				if (next !== dragValue) {
					dragValue = next;
					ratioSpring.value = max > min ? (next - min) / (max - min) : 0;
					ratioSpring.velocity = 0;
					oninput?.(next);
				}
				widget.queue_draw?.();
			});
			scope.connect(drag, 'drag-end', (_g: any, offsetX: number, offsetY: number) => {
				if (!dragging) return;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const h = Math.max(widgetHeight, widget.get_height?.() || widgetHeight);
				const next = pointToValue(dragStartX + offsetX, dragStartY + offsetY, w, h, isWidgetRtl(widget), true);
				dragValue = next;
				dragging = false;
				ondragstate?.(false);
				oninput?.(next);
				onchange?.(next);
				wakeAnimation();
			});
			scope.connect(drag, 'cancel', () => {
				if (dragging) {
					dragging = false;
					ondragstate?.(false);
				}
				wakeAnimation();
			});
			widget.add_controller?.(drag);
			scope.add(() => safeRemoveController(widget, drag));

			// Hover animation
			const motion = new Gtk.EventControllerMotion();
			scope.connect(motion, 'enter', () => {
				hovered = true;
				wakeAnimation();
			});
			scope.connect(motion, 'leave', () => {
				hovered = false;
				wakeAnimation();
			});
			widget.add_controller?.(motion);
			scope.add(() => safeRemoveController(widget, motion));

			// Discrete scroll-wheel stepping (lets smooth trackpad scroll pass through to parent ScrolledWindow)
			const scroll = new Gtk.EventControllerScroll({
				flags:
					(Gtk.EventControllerScrollFlags?.VERTICAL ?? 2) |
					(Gtk.EventControllerScrollFlags?.DISCRETE ?? 4)
			});
			scope.connect(scroll, 'scroll', (_s: any, _dx: number, dy: number) => {
				if (disabled) return false;
				const delta = dy < 0 ? wheelStep : -wheelStep;
				let next = clampAndStep(value + delta);
				// Sticky scroll stop at detent: crossing up stops at stickyDetent first; next scroll steps past
				if (hasDetent && stickyDetent !== undefined) {
					if (delta > 0 && value < stickyDetent && next > stickyDetent) {
						next = stickyDetent;
					} else if (delta < 0 && value > stickyDetent && next < stickyDetent) {
						next = stickyDetent;
					}
				}
				oninput?.(next);
				onchange?.(next);
				wakeAnimation();
				return true;
			});
			widget.add_controller?.(scroll);
			scope.add(() => safeRemoveController(widget, scroll));

			// Keyboard focus tracking (redraw on focus/focus-visible changes; never show ring on mouse click)
			if (Gtk.EventControllerFocus) {
				const focusCtrl = new Gtk.EventControllerFocus();
				scope.connect(focusCtrl, 'enter', () => {
					widget.queue_draw?.();
				});
				scope.connect(focusCtrl, 'leave', () => {
					keyboardFocused = false;
					widget.queue_draw?.();
				});
				widget.add_controller?.(focusCtrl);
				scope.add(() => safeRemoveController(widget, focusCtrl));
			}

			// Full keyboard control via EventControllerKey
			if (Gtk.EventControllerKey && Gdk) {
				const keyCtrl = new Gtk.EventControllerKey();
				scope.connect(
					keyCtrl,
					'key-pressed',
					(_c: any, keyval: number, keycode: number, state: number) => {
						keyboardFocused = true;
						if (onkeydown?.({ keyval, keycode, state, widget }) === true) {
							return true;
						}
						if (disabled || max <= min) return false;

						const rtl = isWidgetRtl(widget);
						const deltaStep = step > 0 ? step : (max - min) / 100;
						const pageStep = Math.max(deltaStep, (max - min) * 0.1);

						if (keyval === Gdk.KEY_Left || keyval === Gdk.KEY_KP_Left) {
							commitKeyboardValue(value + (rtl ? deltaStep : -deltaStep));
							return true;
						}
						if (keyval === Gdk.KEY_Right || keyval === Gdk.KEY_KP_Right) {
							commitKeyboardValue(value + (rtl ? -deltaStep : deltaStep));
							return true;
						}
						if (keyval === Gdk.KEY_Down || keyval === Gdk.KEY_KP_Down) {
							commitKeyboardValue(value - deltaStep);
							return true;
						}
						if (keyval === Gdk.KEY_Up || keyval === Gdk.KEY_KP_Up) {
							commitKeyboardValue(value + deltaStep);
							return true;
						}
						if (keyval === Gdk.KEY_Page_Up || keyval === Gdk.KEY_KP_Page_Up) {
							commitKeyboardValue(value + pageStep);
							return true;
						}
						if (keyval === Gdk.KEY_Page_Down || keyval === Gdk.KEY_KP_Page_Down) {
							commitKeyboardValue(value - pageStep);
							return true;
						}
						if (keyval === Gdk.KEY_Home || keyval === Gdk.KEY_KP_Home) {
							commitKeyboardValue(min);
							return true;
						}
						if (keyval === Gdk.KEY_End || keyval === Gdk.KEY_KP_End) {
							commitKeyboardValue(max);
							return true;
						}
						return false;
					}
				);
				widget.add_controller?.(keyCtrl);
				scope.add(() => safeRemoveController(widget, keyCtrl));
			}
		}

		wakeAnimation();

		return () => {
			stopTick();
			scope.dispose();
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void targetRatio;
		void muted;
		void disabled;
		void accentRgb;
		void widgetHeight;
		void minWidth;
		void orientation;
		void desktopStyle.themeRevision;
		const w = area;
		if (w) {
			if (minWidth !== lastContentW) {
				lastContentW = minWidth;
				w.set_content_width?.(minWidth);
			}
			if (widgetHeight !== lastContentH) {
				lastContentH = widgetHeight;
				w.set_content_height?.(widgetHeight);
			}
		}
		if (ratioSpring.value < 0) ratioSpring.value = targetRatio;
		if (!dragging && w) {
			if (typeof w.get_mapped === 'function' && !w.get_mapped()) {
				pendingDraw = true;
				wakeAnimation();
				return;
			}
			pendingDraw = false;
			wakeAnimation();
			if (tickId === null) w.queue_draw?.();
		}
	});
</script>

<drawingarea
	{@attach attachSlider}
	class="shell-slider"
	hexpand
	vexpand={size === 'capsule' || orientation === 'vertical'}
	focusable={!disabled}
	can-focus={!disabled}
	accessible-role="slider"
	aria-label={label || undefined}
	aria-valuenow={value}
	aria-valuemin={min}
	aria-valuemax={max}
	aria-valuetext={resolvedValueText}
	aria-disabled={disabled ? true : undefined}
	width-request={minWidth}
	height-request={widgetHeight}
	halign="fill"
	valign={size === 'capsule' || orientation === 'vertical' ? 'fill' : 'center'}
	cursor={disabled ? undefined : 'pointer'}
/>
