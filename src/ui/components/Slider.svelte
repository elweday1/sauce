<script lang="ts">
	/**
	 * Accessible Material 3 Expressive Slider rendered via GPU `Gtk.Snapshot` / `Gsk`
	 * (`src/ui/components/Slider.svelte`).
	 *
	 * - Full AT-SPI2 / Orca accessibility: `focusable`, `accessible-role="slider"`, `aria-*`.
	 * - Full keyboard control via `Gtk.EventControllerKey` (RTL-aware arrows, PageUp/Down, Home/End).
	 * - Axis-transposed GPU renderer covering capsule, expressive, segmented, fader, hairline, and knob modes.
	 */
	import { listenDrag } from '../lib/gestures.ts';
	import {
		getRefreshRateDt,
		isReducedMotion,
		scaleSpringDt,
		startTickLoop,
		stepSpring,
		type SpringPhysics,
		type SpringState
	} from '../lib/motion.ts';
	import {
		isWidgetRtl,
		listenFocus,
		listenHover,
		listenKeyPress,
		listenScroll,
		setup,
		SignalScope
	} from '../lib/surface.ts';
	import { desktopStyle } from '../lib/theme.ts';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import {
		isTabletModeWidget,
		isWidgetFocusVisible,
		type Rgb01,
		type SampledWidgetPalette
	} from '../lib/cairo-colors.ts';
	import {
		clearGskSnapshotFunc,
		gskBuildCirclePath,
		gskBuildPolylinePath,
		gskBuildRoundedCornersPath,
		gskBuildRoundedRectPath,
		gskCreateStroke,
		gskDrawCapsuleRim,
		gskDrawCapsuleTrough,
		gskFillLinearGradient,
		gskFillRoundedRect,
		gskFillSolid,
		gskRect,
		gskStrokeOpposingGradient,
		gskStrokeSolid,
		pushRectClip,
		sampleGskPalette,
		setGskSnapshotFunc
	} from '../lib/gsk.ts';
	import { resolveSurfaceMaterial } from '../lib/surface-material.ts';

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
		stickyDetent?: number;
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
	let stopTickHandle: (() => void) | null = null;
	let lastUs = 0;
	let dragging = false;
	let dragStartX = 0;
	let dragStartY = 0;
	let dragValue = 0;
	let detentUnlocked = false;
	let hovered = false;
	let keyboardFocused = false;
	let detectedTablet = $state(false);
	let pendingDraw = false;

	const RATIO_SPRING_PHYSICS: SpringPhysics = { stiffness: 420, damping: 32, posEps: 0.001, velEps: 0.01 };
	const ratioSpring: SpringState = { value: -1, velocity: 0 };
	let pressAnim = 0;
	let hoverAnim = 0;

	const targetRatio = $derived(max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0);
	const baseHeight = $derived(
		orientation === 'vertical'
			? size === 'capsule' ? 96 : 32
			: size === 'capsule' ? 52 : size === 'xs' ? 20 : size === 'tile' ? 22 : size === 'sm' ? 28 : 36
	);
	const widgetHeight = $derived(
		orientation === 'vertical' ? baseHeight : tablet || detectedTablet ? Math.max(44, baseHeight) : baseHeight
	);
	const minWidth = $derived(
		orientation === 'vertical' ? 44 : size === 'capsule' ? 120 : size === 'xs' || size === 'tile' ? 56 : size === 'sm' ? 76 : 96
	);
	const resolvedValueText = $derived(valueText || (step < 1 ? value.toFixed(1) : `${Math.round(value)}`));
	const hasDetent = $derived(
		typeof stickyDetent === 'number' && Number.isFinite(stickyDetent) && stickyDetent > min && stickyDetent < max
	);
	const detentRatio = $derived(hasDetent && max > min ? (stickyDetent! - min) / (max - min) : -1);

	function clampAndStep(raw: number): number {
		const clamped = Math.max(min, Math.min(max, raw));
		if (step <= 0) return clamped;
		const snapped = min + Math.round((clamped - min) / step) * step;
		const decimals = step < 1 ? Math.min(4, String(step).split('.')[1]?.length ?? 2) : 0;
		const fixed = decimals > 0 ? Number(snapped.toFixed(decimals)) : Math.round(snapped);
		return Math.max(min, Math.min(max, fixed));
	}

	function drawFocusRing(snapshot: any, w: number, h: number, pad: number, r: number, rgb: Rgb01, hc: boolean): void {
		const path = gskBuildRoundedRectPath(pad, pad, Math.max(4, w - pad * 2), Math.max(4, h - pad * 2), r);
		if (path) gskStrokeSolid(snapshot, path, gskCreateStroke(hc ? 2.5 : 1.75), rgb, 0.95);
	}

	function ratioToValue(ratio: number, usablePx: number, isDragUpdate = false): number {
		if (hasDetent && stickyDetent !== undefined) {
			const dRatio = (stickyDetent - min) / (max - min);
			const pullRatio = Math.max(6, detentPullPx) / Math.max(1, usablePx);
			const snapZone = 4 / Math.max(1, usablePx);
			if (!detentUnlocked) {
				if (ratio <= dRatio) return clampAndStep(min + ratio * (max - min));
				if (ratio < dRatio + pullRatio) return clampAndStep(stickyDetent);
				detentUnlocked = true;
				const overT = Math.max(0, Math.min(1, (ratio - (dRatio + pullRatio)) / Math.max(0.01, 1 - (dRatio + pullRatio))));
				return clampAndStep(stickyDetent + overT * (max - stickyDetent));
			}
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

	function pointToValue(x: number, y: number, w: number, h: number, rtl: boolean, isDragUpdate = false): number {
		const pad = size === 'capsule' ? 2 : size === 'tile' ? 4 : size === 'xs' ? 6 : orientation === 'vertical' ? 8 : 10;
		if (orientation === 'vertical') {
			const usable = Math.max(1, h - pad * 2);
			return ratioToValue(Math.max(0, Math.min(1, 1 - (y - pad) / usable)), usable, isDragUpdate);
		}
		const usable = Math.max(1, w - pad * 2);
		const rawRatio = Math.max(0, Math.min(1, (x - pad) / usable));
		return ratioToValue(rtl ? 1 - rawRatio : rawRatio, usable, isDragUpdate);
	}

	function commitKeyboardValue(next: number): void {
		const clamped = clampAndStep(next);
		if (clamped === value) return;
		oninput?.(clamped);
		onchange?.(clamped);
		wakeAnimation();
		area?.queue_draw?.();
	}

	interface SliderDrawCtx {
		snapshot: any;
		width: number;
		height: number;
		bounds: any;
		ratio: number;
		isVertical: boolean;
		reverse: boolean;
		mainSize: number;
		crossSize: number;
		crossCenter: number;
		isXs: boolean;
		isTile: boolean;
		isSm: boolean;
		pal: SampledWidgetPalette;
		fgRgb: Rgb01;
		primaryRgb: Rgb01;
		accentCol: Rgb01;
		focusVisible: boolean;
		isOverDetent: boolean;
		indicatorThickness: number;
		indicatorSegments: number;
		indicatorStops: boolean;
		corner: string;
		shapeRadius: number;
		materialFinish: string;
		materialGlow: number;
		isSegmented: boolean;
		isFader: boolean;
		isHairline: boolean;
		isAdwaita: boolean;
		isPill: boolean;
		fillRect(m: number, c: number, mLen: number, cLen: number, r: number, rgb: Rgb01, a: number): void;
		rectPath(m: number, c: number, mLen: number, cLen: number, r: number): any;
		asymPath(m: number, c: number, mLen: number, cLen: number, rStart: number, rEnd: number): any;
		circle(m: number, c: number, r: number): any;
		line(m0: number, c0: number, m1: number, c1: number): any;
	}

	function drawCapsuleSlider(c: SliderDrawCtx): void {
		const strokeW = Math.max(0, Math.min(3, desktopStyle.getToken<number>('stroke.width', 1)));
		const rimInset = strokeW > 0 ? 0.5 : 0;
		const capX = rimInset;
		const capY = rimInset;
		const capW = Math.max(4, c.width - rimInset * 2);
		const capH = Math.max(4, c.height - rimInset * 2);
		const isStadium = c.corner === 'stadium';
		const capR =
			c.corner === 'sharp' ? 0
				: c.corner === 'crisp' ? Math.min(c.shapeRadius, 4, capW / 2, capH / 2)
					: isStadium ? Math.min(capW / 2, capH / 2)
						: Math.min(c.shapeRadius, capW / 2, capH / 2);

		const capPath = gskBuildRoundedRectPath(capX, capY, capW, capH, capR);
		if (!capPath) return;

		gskDrawCapsuleTrough(c.snapshot, capPath, capX, capY, capW, capH, capR, c.bounds, c.pal, c.fgRgb, c.materialFinish, hoverAnim, 0.11);

		const clipped = pushRectClip(c.snapshot, capX, capY, capW, capH, capR, capPath);
		try {
			if (c.ratio > 0.002) {
				const isGlassCapsule = c.materialFinish === 'glass' && !c.pal.highContrast;
				const fillAlpha = muted || disabled ? 0.24 : (c.pal.isLight ? 0.72 : 0.76) + pressAnim * 0.08;
				const mainOrigin = c.isVertical ? capY : capX;
				const mainSpan = c.isVertical ? capH : capW;
				const fillLen = Math.max(2, c.ratio * mainSpan);
				const fm = c.reverse ? mainOrigin + mainSpan - fillLen : mainOrigin;
				const fx = c.isVertical ? capX : fm;
				const fy = c.isVertical ? fm : capY;
				const fw = c.isVertical ? capW : fillLen;
				const fh = c.isVertical ? fillLen : capH;

				if (muted || disabled) {
					gskFillRoundedRect(c.snapshot, fx, fy, fw, fh, 0, c.fgRgb, fillAlpha);
				} else {
					const fillPath = gskBuildRoundedRectPath(fx, fy, fw, fh, 0);
					const fillBounds = gskRect(fx, fy, fw, fh);
					const g0 = c.reverse ? mainOrigin + mainSpan : mainOrigin;
					const g1 = c.reverse ? mainOrigin + mainSpan * (1 - c.ratio) : mainOrigin + mainSpan * c.ratio;
					if (fillPath && fillBounds) {
						const gradRgb: Rgb01 = isGlassCapsule ? [1, 1, 1] : c.accentCol;
						const brightWhitePrimary =
							isGlassCapsule &&
							!c.pal.isLight &&
							c.accentCol[0] > 0.94 &&
							c.accentCol[1] > 0.94 &&
							c.accentCol[2] > 0.94;
						const stops = isGlassCapsule
							? brightWhitePrimary
								? [
										{ offset: 0, rgb: gradRgb, alpha: 0.92 + pressAnim * 0.04 },
										{ offset: 1, rgb: gradRgb, alpha: 1.0 }
									]
								: [
										{ offset: 0, rgb: gradRgb, alpha: c.pal.isLight ? 0.86 : 0.22 + pressAnim * 0.04 },
										{ offset: 1, rgb: gradRgb, alpha: c.pal.isLight ? 0.94 : 0.34 + pressAnim * 0.04 }
									]
							: [
									{ offset: 0, rgb: gradRgb, alpha: fillAlpha * 0.92 },
									{ offset: 1, rgb: gradRgb, alpha: fillAlpha }
								];
						gskFillLinearGradient(
							c.snapshot, fillPath,
							c.isVertical ? 0 : g0, c.isVertical ? g0 : 0,
							c.isVertical ? 0 : g1, c.isVertical ? g1 : 0,
							stops, fillBounds
						);
					}
				}

				if (c.materialFinish === 'glass' && c.ratio > 0.01 && c.ratio < 0.995) {
					const edgeM = c.reverse ? fm : fm + fillLen - 1.5;
					c.fillRect(
						edgeM, c.isVertical ? capX : capY, 1.5, c.isVertical ? capW : capH, 0,
						c.pal.isLight ? [0, 0, 0] : [1, 1, 1], c.pal.isLight ? 0.09 : 0.42
					);
				}
			}

			if (detentRatio > 0 && detentRatio < 1) {
				const dotM = (c.isVertical ? capY : capX) + (c.reverse ? 1 - detentRatio : detentRatio) * (c.isVertical ? capH : capW);
				const dotC = (c.isVertical ? capX + capW : capY + capH) - 5.5;
				gskFillSolid(c.snapshot, c.circle(dotM, dotC, 1.6), c.fgRgb, c.isOverDetent ? 0.68 : 0.38);
			}
		} finally {
			if (clipped) c.snapshot.pop();
		}

		const surfaceMat = resolveSurfaceMaterial(
			(path, fallback) => desktopStyle.getToken(path, fallback),
			{ width: capW, height: capH, active: hoverAnim > 0.05 || pressAnim > 0.05 }
		);
		if (c.materialFinish === 'glass' && !c.pal.isLight && surfaceMat.rim && c.bounds) {
			const boost = hoverAnim * 0.08;
			gskStrokeOpposingGradient(
				c.snapshot,
				capPath,
				surfaceMat.rim.strokeWidth,
				capY,
				capH,
				Math.min(0.65, surfaceMat.rim.topAlpha + boost),
				Math.min(0.22, surfaceMat.rim.midAlpha + boost * 0.4),
				Math.min(0.55, surfaceMat.rim.bottomAlpha + boost * 0.7),
				c.bounds,
				undefined,
				surfaceMat.rim.lightAngleDeg,
				capX,
				capW
			);
		} else {
			gskDrawCapsuleRim(
				c.snapshot, capPath, capY, capH, c.bounds, c.pal, c.fgRgb, c.materialFinish, strokeW, hoverAnim,
				hoverAnim > 0.05 || pressAnim > 0.05
			);
		}
		if (c.focusVisible && !disabled) {
			drawFocusRing(c.snapshot, c.width, c.height, 2, Math.max(0, capR - 1), c.accentCol, c.pal.highContrast);
		}
	}

	function drawExpressiveSlider(c: SliderDrawCtx): void {
		const pad = c.isTile ? 4 : c.isXs ? 6 : 10;
		const usable = Math.max(12, c.mainSize - pad * 2);
		const handleM = pad + (c.reverse ? 1 - c.ratio : c.ratio) * usable;
		const trackThick = Math.max(
			8,
			Math.min(18, c.isXs ? Math.min(10, c.indicatorThickness) : c.isTile || c.isSm ? Math.min(13, c.indicatorThickness) : Math.max(12, c.indicatorThickness))
		);
		const outerR = c.corner === 'sharp' ? 0 : c.corner === 'crisp' ? Math.min(c.shapeRadius, trackThick / 2) : trackThick / 2;
		const innerR = c.corner === 'sharp' ? 0 : c.isXs ? 1.8 : 2.0;
		const trackCross = c.crossCenter - trackThick / 2;

		const restHandleM = c.isXs ? 3.5 : c.isTile ? 3.8 : 4.0;
		const handleMThick = Math.max(2.0, restHandleM - pressAnim * (restHandleM - 2.0));
		const baseHandleC = c.isXs ? 15 : c.isTile ? 19 : c.isSm ? 21 : 24;
		const handleCThick = Math.min(c.crossSize - (c.isVertical ? 4 : 2), baseHandleC + pressAnim * 2.0 + hoverAnim * 0.6);
		const gap = c.isXs ? 4.0 : c.isTile ? 4.5 : c.isSm ? 5.0 : 6.0;

		const lowStart = pad;
		const lowEnd = handleM - handleMThick / 2 - gap;
		const lowLen = lowEnd - lowStart;
		const highStart = handleM + handleMThick / 2 + gap;
		const highEnd = c.mainSize - pad;
		const highLen = highEnd - highStart;

		const activeStart = c.reverse ? highStart : lowStart;
		const activeLen = c.reverse ? highLen : lowLen;
		const inactiveStart = c.reverse ? lowStart : highStart;
		const inactiveLen = c.reverse ? lowLen : highLen;
		const inactiveDotM = c.reverse ? lowStart + outerR : highEnd - outerR;
		const detentM = hasDetent ? pad + (c.reverse ? 1 - detentRatio : detentRatio) * usable : -1;
		const stopDotR = c.isXs ? 1.4 : c.isTile ? 1.6 : c.isSm ? 1.75 : 2.0;

		if (activeLen > 1.5) {
			const activePath = c.asymPath(activeStart, trackCross, activeLen, trackThick, c.reverse ? innerR : outerR, c.reverse ? outerR : innerR);
			if (activePath) {
				gskFillSolid(c.snapshot, activePath, muted || disabled ? c.fgRgb : c.accentCol, muted || disabled ? (c.pal.highContrast ? 0.45 : 0.32) : 1.0);
				if (c.pal.highContrast) gskStrokeSolid(c.snapshot, activePath, gskCreateStroke(1.5), c.fgRgb, 0.95);
			}
		}

		if (inactiveLen > 1.5) {
			const inactivePath = c.asymPath(inactiveStart, trackCross, inactiveLen, trackThick, c.reverse ? outerR : innerR, c.reverse ? innerR : outerR);
			if (inactivePath) {
				if (c.pal.highContrast) {
					gskFillSolid(c.snapshot, inactivePath, c.fgRgb, 0.22);
					gskStrokeSolid(c.snapshot, inactivePath, gskCreateStroke(1.5), c.fgRgb, 0.9);
				} else if (muted || disabled) {
					gskFillSolid(c.snapshot, inactivePath, c.fgRgb, c.pal.isLight ? 0.14 : 0.15);
				} else if (c.pal.isLight) {
					gskFillSolid(c.snapshot, inactivePath, c.accentCol, 0.2);
				} else {
					const tonalRgb: Rgb01 = [
						c.primaryRgb[0] * 0.68 + c.accentCol[0] * 0.32,
						c.primaryRgb[1] * 0.68 + c.accentCol[1] * 0.32,
						c.primaryRgb[2] * 0.68 + c.accentCol[2] * 0.32
					];
					gskFillSolid(c.snapshot, inactivePath, tonalRgb, 0.42);
				}
			}
			if (c.indicatorStops && inactiveLen > outerR * 1.9) {
				gskFillSolid(c.snapshot, c.circle(inactiveDotM, c.crossCenter, stopDotR), muted || disabled ? c.fgRgb : c.accentCol, muted || disabled ? 0.38 : c.pal.isLight ? 0.85 : 0.92);
			}
		}

		if (hasDetent && detentM >= pad + outerR && detentM <= c.mainSize - pad - outerR && Math.abs(detentM - handleM) > handleMThick / 2 + gap + stopDotR) {
			const inActive = c.reverse ? detentM > highStart : detentM < lowEnd;
			gskFillSolid(c.snapshot, c.circle(detentM, c.crossCenter, stopDotR), inActive ? (c.pal.isLight ? [1, 1, 1] : [0.06, 0.08, 0.12]) : c.accentCol, inActive ? (c.pal.isLight ? 0.86 : 0.72) : 0.75);
		}

		const stateAlpha = Math.max(hoverAnim * 0.14, pressAnim * 0.22, c.focusVisible ? 0.18 : 0);
		if (stateAlpha > 0.01 && !disabled) {
			const haloM = Math.min(handleMThick + gap * 1.4, handleMThick + 8);
			const haloC = Math.min(c.crossSize, handleCThick + 4);
			c.fillRect(handleM - haloM / 2, c.crossCenter - haloC / 2, haloM, haloC, Math.min(haloM, haloC) / 2, c.accentCol, stateAlpha);
		}

		c.fillRect(
			handleM - handleMThick / 2, c.crossCenter - handleCThick / 2, handleMThick, handleCThick,
			Math.min(handleMThick, handleCThick) / 2,
			muted || disabled ? c.fgRgb : c.accentCol,
			muted || disabled ? (c.pal.highContrast ? 0.65 : 0.5) : 1.0
		);

		if (c.focusVisible && !disabled) {
			drawFocusRing(c.snapshot, c.width, c.height, 1.5, Math.min(8, (c.crossSize - 3) / 2), c.accentCol, c.pal.highContrast);
		}
	}

	function drawStandardSlider(c: SliderDrawCtx): void {
		const pad = c.isVertical ? 6 : c.isTile ? 4 : c.isXs ? 6 : 10;
		const usable = Math.max(12, c.mainSize - pad * 2);
		const handleM = pad + (c.reverse ? 1 - c.ratio : c.ratio) * usable;
		const sizeScale = c.isXs ? 0.72 : c.isTile ? 0.86 : 1;
		const segGap = 3;
		let segBarC = 10;
		let trackThick = 6;

		if (c.isSegmented) {
			let segCount: number;
			let segM: number;
			let startM: number;
			if (c.isVertical) {
				segBarC = Math.max(10, Math.min(14, c.crossSize - 20));
				segM = Math.max(5, Math.min(8, Math.round(segBarC * 0.6)));
				segCount = Math.max(6, Math.min(20, Math.floor((usable + segGap) / (segM + segGap))));
				startM = pad + (usable - (segCount * segM + (segCount - 1) * segGap)) * 0.5;
			} else {
				const maxFit = Math.max(4, Math.floor((usable + segGap) / (3 + segGap)));
				segCount = Math.max(4, Math.min(24, maxFit, Math.round(c.indicatorSegments)));
				segM = Math.max(3, (usable - segGap * (segCount - 1)) / segCount);
				segBarC = Math.max(8, Math.min(12, Math.round(segM + 2)));
				startM = pad;
			}
			const lit = Math.round(c.ratio * segCount);
			const rad = c.corner === 'sharp' ? 0 : Math.min(1.5, c.shapeRadius);
			const unlitAlpha = c.pal.isLight ? 0.16 : 0.18;
			for (let i = 0; i < segCount; i++) {
				const isLit = (c.reverse ? segCount - 1 - i : i) < lit;
				c.fillRect(
					startM + i * (segM + segGap), c.crossCenter - segBarC / 2, segM, segBarC, rad,
					isLit ? (muted || disabled ? c.fgRgb : c.accentCol) : c.fgRgb,
					isLit ? (muted || disabled ? 0.35 : 1.0) : unlitAlpha
				);
			}
		} else {
			trackThick = c.isVertical
				? c.isHairline ? Math.max(2, Math.min(4, c.indicatorThickness)) : Math.max(5, Math.min(11, c.indicatorThickness))
				: c.isHairline ? Math.max(2, Math.min(3, c.indicatorThickness))
					: c.isAdwaita ? Math.max(3, Math.min(5, Math.round(c.indicatorThickness * sizeScale)))
						: c.isFader ? Math.max(6, Math.min(11, Math.round(c.indicatorThickness * sizeScale)))
							: Math.max(4, Math.min(9, Math.round(c.indicatorThickness * sizeScale)));
			const trackCross = c.crossCenter - trackThick / 2;
			const trackR = c.corner === 'sharp' || c.isHairline ? 0 : c.corner === 'crisp' || c.isFader ? Math.min(c.shapeRadius, 2, trackThick / 2) : trackThick / 2;
			const trackPath = c.rectPath(pad, trackCross, usable, trackThick, trackR);
			if (trackPath) {
				if (c.isFader) {
					gskFillSolid(c.snapshot, trackPath, c.fgRgb, c.pal.isLight ? 0.14 : 0.12);
					gskStrokeSolid(c.snapshot, trackPath, gskCreateStroke(1.25), c.fgRgb, c.pal.isLight ? 0.35 : 0.28);
				} else if (c.isHairline && !c.isVertical) {
					gskFillSolid(c.snapshot, trackPath, c.fgRgb, c.pal.isLight ? 0.22 : 0.2);
				} else {
					gskFillSolid(c.snapshot, trackPath, c.fgRgb, c.pal.isLight ? 0.16 : 0.18);
				}
			}

			const activeStart = c.reverse ? handleM : pad;
			const activeSpan = c.reverse ? pad + usable - handleM : handleM - pad;
			if (activeSpan > (c.isVertical ? 1 : 0.5)) {
				c.fillRect(activeStart, trackCross, activeSpan, trackThick, trackR, muted || disabled ? c.fgRgb : c.accentCol, muted || disabled ? 0.35 : 1.0);
			}
		}

		if (c.isVertical && hasDetent && detentRatio > 0 && detentRatio < 1) {
			gskFillSolid(c.snapshot, c.circle(pad + (1 - detentRatio) * usable, c.crossCenter, 1.8), c.ratio >= detentRatio ? [1, 1, 1] : c.fgRgb, 0.72);
		}

		if (c.isFader) {
			const capM = c.isVertical ? (c.isSegmented ? 6 : 9) : c.isSegmented ? 7 : c.isXs ? 7 : c.isTile ? 9 : 10;
			const capC = c.isVertical
				? c.isSegmented ? segBarC + 8 : Math.min(c.crossSize - 10, 20)
				: c.isSegmented ? Math.min(c.crossSize - 2, segBarC + 8) : Math.min(c.crossSize - 2, (c.isXs ? 14 : c.isTile ? 18 : 20) + pressAnim * 1.5);
			const capPath = c.rectPath(handleM - capM / 2, c.crossCenter - capC / 2, capM, capC, c.isVertical && c.corner === 'sharp' ? 0 : 2);
			if (capPath) {
				gskFillSolid(c.snapshot, capPath, muted || disabled ? c.fgRgb : c.accentCol, muted || disabled ? 0.55 : 1.0);
				gskStrokeSolid(c.snapshot, capPath, gskCreateStroke(1.25), c.pal.isLight ? [0.08, 0.08, 0.09] : [0.05, 0.05, 0.06], 0.75);
			}
			gskStrokeSolid(c.snapshot, c.line(handleM, c.crossCenter - capC / 2 + 4, handleM, c.crossCenter + capC / 2 - 4), gskCreateStroke(1.2, { cap: 'butt' }), [1, 1, 1], 0.72);
		} else if (c.isHairline) {
			const tickM = c.isVertical ? (pressAnim > 0.1 ? 3 : 2) : pressAnim > 0.1 ? 4 : 3;
			const tickC = c.isVertical ? Math.min(c.crossSize - 10, 14) : Math.min(c.crossSize - 2, (c.isXs ? 10 : c.isTile ? 12 : 14) + hoverAnim * 2);
			c.fillRect(handleM - tickM / 2, c.crossCenter - tickC / 2, tickM, tickC, 0, c.accentCol, muted || disabled ? 0.45 : 1.0);
		} else if (c.isVertical) {
			const thumbC = Math.min(c.crossSize - 10, trackThick + 10);
			const thumbM = 4.5;
			c.fillRect(handleM - thumbM / 2, c.crossCenter - thumbC / 2, thumbM, thumbC, c.corner === 'sharp' ? 0 : thumbM / 2, muted || disabled ? c.fgRgb : c.accentCol, muted || disabled ? 0.55 : 1.0);
		} else {
			const baseR = c.isAdwaita ? (c.isXs ? 6.5 : c.isTile ? 7.5 : 8.5) : c.isXs ? 6 : c.isTile ? 7 : 7.5;
			const knobR = Math.min((c.crossSize - 2) / 2, baseR + hoverAnim * 0.8 + pressAnim * 0.6);
			if (c.isPill && c.materialGlow > 0.05 && (hoverAnim > 0.05 || pressAnim > 0.05)) {
				gskFillSolid(c.snapshot, gskBuildCirclePath(handleM, c.crossCenter, knobR + 3.5), c.accentCol, 0.18 * Math.max(hoverAnim, pressAnim));
			}
			const knobPath = gskBuildCirclePath(handleM, c.crossCenter, knobR);
			if (knobPath) {
				if (c.isAdwaita) {
					gskFillSolid(c.snapshot, knobPath, [1, 1, 1], disabled ? 0.55 : 0.98);
					gskStrokeSolid(c.snapshot, knobPath, gskCreateStroke(1.0), [0, 0, 0], c.pal.isLight ? 0.24 : 0.35);
				} else {
					gskFillSolid(c.snapshot, knobPath, muted || disabled ? c.fgRgb : [1, 1, 1], disabled ? 0.5 : 0.95);
					gskStrokeSolid(c.snapshot, knobPath, gskCreateStroke(1.6), c.accentCol, 0.85);
				}
			}
		}

		if (c.focusVisible && !disabled) {
			const ringR = c.isVertical ? (c.corner === 'sharp' ? 0 : 8) : c.isHairline ? 0 : c.isFader ? 3 : Math.min(8, (c.height - 3) / 2);
			drawFocusRing(c.snapshot, c.width, c.height, c.isVertical ? 2 : 1.5, ringR, c.accentCol, c.pal.highContrast);
		}
	}

	function snapshotDraw(widget: any, snapshot: any, width: number, height: number): void {
		if (!snapshot || width <= 2 || height <= 2) return;
		if (ratioSpring.value < 0) ratioSpring.value = targetRatio;

		const isCapsule = size === 'capsule';
		const isVertical = orientation === 'vertical';
		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		const indicatorHandle = desktopStyle.getToken<string>('indicator.handle', 'knob');
		const materialFinish = desktopStyle.getToken<string>('material.finish', 'glass');

		const isSegmented = indicatorForm === 'segmented';
		const isExpressive = indicatorForm === 'expressive' || indicatorForm === 'wavy' || indicatorHandle === 'bar';
		const isFader = !isExpressive && (indicatorHandle === 'fader' || isSegmented);
		const isHairline = !isExpressive && !isFader && (indicatorForm === 'hairline' || indicatorHandle === 'tick');
		const isAdwaita = !isExpressive && !isFader && !isHairline && materialFinish === 'matte';

		const { pal, fgRgb, primaryRgb, secondaryRgb } = sampleGskPalette(widget);
		const accentCol: Rgb01 =
			accentRgb ?? (isCapsule || pal.highContrast || pal.isLight || isFader || isAdwaita || isHairline ? primaryRgb : secondaryRgb);

		const ctx: SliderDrawCtx = {
			snapshot,
			width,
			height,
			bounds: gskRect(-4, -4, width + 8, height + 8),
			ratio: Math.max(0, Math.min(1, ratioSpring.value)),
			isVertical,
			reverse: isVertical || isWidgetRtl(widget),
			mainSize: isVertical ? height : width,
			crossSize: isVertical ? width : height,
			crossCenter: (isVertical ? width : height) / 2,
			isXs: size === 'xs',
			isTile: size === 'tile',
			isSm: size === 'sm',
			pal,
			fgRgb,
			primaryRgb,
			accentCol,
			focusVisible: isWidgetFocusVisible(widget, keyboardFocused),
			isOverDetent: hasDetent && stickyDetent !== undefined && (dragging ? dragValue : value) > stickyDetent,
			indicatorThickness: desktopStyle.getToken<number>('indicator.thickness', 6),
			indicatorSegments: desktopStyle.getToken<number>('indicator.segments', 16),
			indicatorStops: desktopStyle.getToken<boolean>('indicator.stops', false),
			corner: desktopStyle.getToken<string>('shape.corner', 'rounded'),
			shapeRadius: desktopStyle.getToken<number>('shape.radius', 12),
			materialFinish,
			materialGlow: desktopStyle.getToken<number>('material.glow', 0.25),
			isSegmented,
			isFader,
			isHairline,
			isAdwaita,
			isPill: !isExpressive && !isFader && !isHairline && !isAdwaita,
			fillRect: (m, c, mLen, cLen, r, rgb, a) =>
				isVertical ? gskFillRoundedRect(snapshot, c, m, cLen, mLen, r, rgb, a) : gskFillRoundedRect(snapshot, m, c, mLen, cLen, r, rgb, a),
			rectPath: (m, c, mLen, cLen, r) =>
				isVertical ? gskBuildRoundedRectPath(c, m, cLen, mLen, r) : gskBuildRoundedRectPath(m, c, mLen, cLen, r),
			asymPath: (m, c, mLen, cLen, rStart, rEnd) =>
				isVertical
					? gskBuildRoundedCornersPath(c, m, cLen, mLen, rStart, rStart, rEnd, rEnd)
					: gskBuildRoundedCornersPath(m, c, mLen, cLen, rStart, rEnd, rEnd, rStart),
			circle: (m, c, r) => (isVertical ? gskBuildCirclePath(c, m, r) : gskBuildCirclePath(m, c, r)),
			line: (m0, c0, m1, c1) =>
				gskBuildPolylinePath(isVertical ? [{ x: c0, y: m0 }, { x: c1, y: m1 }] : [{ x: m0, y: c0 }, { x: m1, y: c1 }], false)
		};

		if (isCapsule) drawCapsuleSlider(ctx);
		else if (isExpressive) drawExpressiveSlider(ctx);
		else drawStandardSlider(ctx);
	}

	function stopTick(): void {
		if (stopTickHandle !== null) {
			const stop = stopTickHandle;
			stopTickHandle = null;
			stop();
		}
		lastUs = 0;
	}

	const desiredRatio = () =>
		dragging ? (max > min ? Math.max(0, Math.min(1, (dragValue - min) / (max - min))) : 0) : targetRatio;

	function wakeAnimation(): void {
		if (!area) return;
		const unmapped = typeof area.get_mapped === 'function' && !area.get_mapped();
		if (isReducedMotion() || unmapped) {
			stopTick();
			ratioSpring.value = desiredRatio();
			ratioSpring.velocity = 0;
			pressAnim = dragging ? 1 : 0;
			hoverAnim = hovered ? 1 : 0;
			if (!unmapped) area.queue_draw?.();
			return;
		}
		if (stopTickHandle !== null) return;
		lastUs = 0;

		stopTickHandle = startTickLoop(area, (w: any, nowUs: number, clock: any) => {
			if (isReducedMotion()) {
				ratioSpring.value = targetRatio;
				ratioSpring.velocity = 0;
				pressAnim = dragging ? 1 : 0;
				hoverAnim = hovered ? 1 : 0;
				w.queue_draw?.();
				stopTickHandle = null;
				return false;
			}
			const rawDt =
				lastUs === 0
					? Math.min(0.05, getRefreshRateDt(clock, nowUs, 0.016))
					: Math.min(0.05, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;
			const dt = scaleSpringDt(rawDt);

			let moving = false;
			const desired = desiredRatio();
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
			} else pressAnim = targetPress;
			if (Math.abs(hoverAnim - targetHover) > 0.01) {
				hoverAnim += (targetHover - hoverAnim) * Math.min(1, dt * 16);
				moving = true;
			} else hoverAnim = targetHover;

			w.queue_draw?.();
			if (!moving) {
				stopTickHandle = null;
				return false;
			}
			return true;
		});
	}

	const attachSlider = setup((widget: any) => {
		area = widget;
		setGskSnapshotFunc(widget, snapshotDraw);

		const scope = new SignalScope();
		const evalPoint = (x: number, y: number, isUpdate: boolean) =>
			pointToValue(x, y, Math.max(minWidth, widget.get_width?.() || minWidth), Math.max(widgetHeight, widget.get_height?.() || widgetHeight), isWidgetRtl(widget), isUpdate);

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
			if (typeof widget.get_mapped !== 'function' || widget.get_mapped()) widget.queue_draw?.();
		});

		scope.add(
			listenDrag(
				widget,
				{
					onBegin: (sx, sy, claim) => {
						if (disabled) return;
						claim();
						keyboardFocused = false;
						widget.grab_focus?.();
						widget.get_root?.()?.set_focus_visible?.(false);
						dragging = true;
						detentUnlocked = hasDetent && stickyDetent !== undefined && value > stickyDetent;
						ondragstate?.(true);
						dragStartX = sx;
						dragStartY = sy;
						const next = evalPoint(sx, sy, false);
						dragValue = next;
						ratioSpring.value = max > min ? (next - min) / (max - min) : 0;
						ratioSpring.velocity = 0;
						oninput?.(next);
						widget.queue_draw?.();
						wakeAnimation();
					},
					onUpdate: (ox, oy) => {
						if (disabled || !dragging) return;
						const next = evalPoint(dragStartX + ox, dragStartY + oy, true);
						if (next !== dragValue) {
							dragValue = next;
							ratioSpring.value = max > min ? (next - min) / (max - min) : 0;
							ratioSpring.velocity = 0;
							oninput?.(next);
						}
						widget.queue_draw?.();
					},
					onEnd: (ox, oy) => {
						if (!dragging) return;
						const next = evalPoint(dragStartX + ox, dragStartY + oy, true);
						dragValue = next;
						dragging = false;
						ondragstate?.(false);
						oninput?.(next);
						onchange?.(next);
						wakeAnimation();
					},
					onCancel: () => {
						if (dragging) {
							dragging = false;
							ondragstate?.(false);
						}
						wakeAnimation();
					}
				},
				{ button: 1, capture: true }
			)
		);

		scope.add(
			listenHover(widget, {
				onEnter: () => {
					hovered = true;
					wakeAnimation();
				},
				onLeave: () => {
					hovered = false;
					wakeAnimation();
				}
			})
		);

		scope.add(
			listenScroll(
				widget,
				(_dx, dy) => {
					if (disabled) return false;
					const delta = dy < 0 ? wheelStep : -wheelStep;
					let next = clampAndStep(value + delta);
					if (
						hasDetent &&
						stickyDetent !== undefined &&
						((delta > 0 && value < stickyDetent && next > stickyDetent) ||
							(delta < 0 && value > stickyDetent && next < stickyDetent))
					) {
						next = stickyDetent;
					}
					oninput?.(next);
					onchange?.(next);
					wakeAnimation();
					return true;
				},
				{ vertical: true, discrete: true }
			)
		);

		scope.add(
			listenFocus(widget, {
				onEnter: () => widget.queue_draw?.(),
				onLeave: () => {
					keyboardFocused = false;
					widget.queue_draw?.();
				}
			})
		);

		scope.add(
			listenKeyPress(widget, (ev) => {
				keyboardFocused = true;
				if (onkeydown?.({ keyval: ev.keyval, keycode: ev.keycode, state: ev.state, widget }) === true) {
					return true;
				}
				if (disabled || max <= min) return false;
				const rtl = isWidgetRtl(widget);
				const dStep = step > 0 ? step : (max - min) / 100;
				const pStep = Math.max(dStep, (max - min) * 0.1);
				let nextVal: number | undefined;
				if (ev.isLeft) nextVal = value + (rtl ? dStep : -dStep);
				else if (ev.isRight) nextVal = value + (rtl ? -dStep : dStep);
				else if (ev.isDown) nextVal = value - dStep;
				else if (ev.isUp) nextVal = value + dStep;
				else if (ev.isPageUp) nextVal = value + pStep;
				else if (ev.isPageDown) nextVal = value - pStep;
				else if (ev.isHome) nextVal = min;
				else if (ev.isEnd) nextVal = max;
				if (nextVal !== undefined) {
					commitKeyboardValue(nextVal);
					return true;
				}
				return false;
			})
		);

		wakeAnimation();
		return () => {
			stopTick();
			scope.dispose();
			clearGskSnapshotFunc(widget);
			if (area === widget) area = null;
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
		if (ratioSpring.value < 0) ratioSpring.value = targetRatio;
		if (!dragging && w) {
			if (typeof w.get_mapped === 'function' && !w.get_mapped()) {
				pendingDraw = true;
				wakeAnimation();
				return;
			}
			pendingDraw = false;
			wakeAnimation();
			if (stopTickHandle === null) w.queue_draw?.();
		}
	});
	const sliderSkin = $derived(resolveSlot('ui.slider'));
</script>

{#if sliderSkin}
	{@render sliderSkin({
		value,
		min,
		max,
		step,
		wheelStep,
		size,
		orientation,
		muted,
		disabled,
		label,
		valueText: resolvedValueText,
		tablet,
		accentRgb,
		oninput,
		onchange,
		ondragstate,
		onkeydown
	})}
{:else}
<gsk-canvas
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
{/if}
