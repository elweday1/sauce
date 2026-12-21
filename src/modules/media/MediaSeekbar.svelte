<script lang="ts">
	/**
	 * Accessible Material 3 Expressive Wavy Seekbar rendered on GPU `<gsk-canvas>`
	 * (`src/modules/media/MediaSeekbar.svelte`).
	 *
	 * - Submits native GPU `GskPath` strokes, linear gradients, and rounded handles via `Gtk.Snapshot`.
	 * - Fixes missing `GestureDrag::cancel` handler so interrupted drags never leave `dragging = true` stuck.
	 * - Full AT-SPI2 / keyboard accessibility: `focusable`, `accessible-role="slider"`,
	 *   `aria-label="Seek media"`, `aria-valuenow`, `aria-valuemin={0}`, `aria-valuemax={duration}`,
	 *   `Left`/`Right` ±5s (RTL-aware), `PageUp`/`PageDown` ±15s, `Home`/`End`.
	 * - Respects `isReducedMotion()` and accepts `paused?: boolean` to freeze at 0 Hz when locked/DPMS-off.
	 */
	import {
		clearGskSnapshotFunc,
		gskBuildCirclePath,
		gskBuildPolylinePath,
		gskBuildRoundedRectPath,
		gskCreateStroke,
		gskFillRoundedRect,
		gskFillSolid,
		gskRect,
		gskStrokeLinearGradient,
		gskStrokeSolid,
		isTabletModeWidget,
		isWidgetFocusVisible,
		sampleWidgetPalette,
		setGskSnapshotFunc,
		type Rgb01
	} from '#ui';
	import { pan } from '#ui/gestures';
	import { createWidgetAnimator, isReducedMotion } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { theme as desktopStyle } from '#ui/theme';

	let {
		value = 0,
		max = 100,
		playing = false,
		paused = false,
		canSeek = true,
		label = 'Seek media',
		tablet = false,
		accentRgb,
		getTime,
		onseek,
		onpreview
	}: {
		value: number;
		max: number;
		playing?: boolean;
		paused?: boolean;
		canSeek?: boolean;
		label?: string;
		tablet?: boolean;
		accentRgb?: Rgb01;
		getTime?: () => number;
		onseek?: (seconds: number) => void;
		onpreview?: (seconds: number | null) => void;
	} = $props();

	let area: any = null;
	let mapped = $state(false);
	let dragging = false;
	let hover = false;
	let keyboardFocused = false;
	let dragRatio = -1;
	let pendingSeekRatio = -1;
	let pendingSeekUntil = 0;
	let pendingSeekTimer: ReturnType<typeof setTimeout> | null = null;
	let wavePhase = 0;
	let waveAmp = 0;
	let handleMorph = 0;
	let detectedTablet = $state(false);

	const PAD_X = 6;
	const WAVELENGTH = 24;

	const duration = $derived(Math.max(0, Number.isFinite(max) ? max : 0));
	const widgetHeight = $derived(tablet || detectedTablet ? 44 : 22);

	function formatTime(sec: number): string {
		const s = Math.max(0, Math.floor(sec));
		const m = Math.floor(s / 60);
		const rem = s % 60;
		return `${m}:${rem < 10 ? '0' : ''}${rem}`;
	}

	const currentSeconds = $derived(
		dragRatio >= 0 ? dragRatio * duration : Math.max(0, Math.min(duration, value))
	);
	const valueText = $derived(
		duration > 0 ? `${formatTime(currentSeconds)} of ${formatTime(duration)}` : formatTime(currentSeconds)
	);

	function isWidgetRtl(): boolean {
		return desktopStyle.isRtl;
	}

	function clearPendingSeekLock(): void {
		if (pendingSeekTimer !== null) {
			clearTimeout(pendingSeekTimer);
			pendingSeekTimer = null;
		}
		pendingSeekRatio = -1;
		pendingSeekUntil = 0;
	}

	function lockPendingSeek(ratio: number): void {
		if (pendingSeekTimer !== null) {
			clearTimeout(pendingSeekTimer);
		}
		pendingSeekRatio = Math.max(0, Math.min(1, ratio));
		pendingSeekUntil = Date.now() + 450;
		pendingSeekTimer = setTimeout(() => {
			pendingSeekTimer = null;
			pendingSeekRatio = -1;
			pendingSeekUntil = 0;
			area?.queue_draw?.();
		}, 460);
	}

	function currentRatio(): number {
		if (dragRatio >= 0) return dragRatio;
		if (duration <= 0) return 0;
		const sec = playing && !paused && getTime ? getTime() : value;
		if (pendingSeekRatio >= 0) {
			if (Date.now() < pendingSeekUntil && Math.abs(sec - pendingSeekRatio * duration) > 1.5) {
				return pendingSeekRatio;
			}
			clearPendingSeekLock();
		}
		return Math.max(0, Math.min(1, sec / duration));
	}

	const animator = createWidgetAnimator(
		(dt) => {
			if (paused) return false;
			if (isReducedMotion()) {
				waveAmp = 0;
				handleMorph = dragging ? 1 : hover ? 0.35 : 0;
				return false;
			}
			const targetAmp = playing && !dragging && duration > 0 ? 1.75 : 0;
			const targetMorph = dragging ? 1 : hover ? 0.35 : 0;

			let moving = false;
			const ampAlpha = 1 - Math.exp(-dt * 10);
			const dAmp = targetAmp - waveAmp;
			if (Math.abs(dAmp) > 0.01) {
				waveAmp += dAmp * ampAlpha;
				moving = true;
			} else {
				waveAmp = targetAmp;
			}

			const morphAlpha = 1 - Math.exp(-dt * 16);
			const dMorph = targetMorph - handleMorph;
			if (Math.abs(dMorph) > 0.01) {
				handleMorph += dMorph * morphAlpha;
				moving = true;
			} else {
				handleMorph = targetMorph;
			}

			if (waveAmp > 0.02 && playing && !dragging) {
				wavePhase = (wavePhase + dt * 3.6) % (Math.PI * 2);
				moving = true;
			}
			return moving;
		},
		{ maxFps: 60, maxDt: 0.05 }
	);

	function syncStaticState(): void {
		waveAmp = 0;
		handleMorph = dragging ? 1 : hover ? 0.35 : 0;
	}

	function wakeOrRedraw(): void {
		if (isReducedMotion()) {
			animator.stop();
			syncStaticState();
			if (mapped) area?.queue_draw?.();
			return;
		}
		if (paused || !mapped) {
			animator.stop();
			if (mapped) area?.queue_draw?.();
			return;
		}
		const needsAnim =
			(playing && duration > 0) ||
			dragging ||
			hover ||
			waveAmp > 0.01 ||
			handleMorph > 0.01;
		if (needsAnim) animator.wake();
		area?.queue_draw?.();
	}

	function drawFocusRing(
		snapshot: any,
		width: number,
		height: number,
		accent: Rgb01,
		highContrast: boolean
	): void {
		const pad = 1.5;
		const rw = Math.max(4, width - pad * 2);
		const rh = Math.max(4, height - pad * 2);
		const rr = Math.min(6, rh / 2);
		const ringPath = gskBuildRoundedRectPath(pad, pad, rw, rh, rr);
		const ringStroke = gskCreateStroke(highContrast ? 2.5 : 1.75);
		gskStrokeSolid(snapshot, ringPath, ringStroke, accent, 0.95);
	}

	function drawTrackSegment(
		snapshot: any,
		x: number,
		cy: number,
		len: number,
		thickness: number,
		sharpTrack: boolean,
		rgb: Rgb01,
		alpha: number
	): void {
		if (sharpTrack) {
			gskFillRoundedRect(snapshot, x, cy - thickness / 2, len, thickness, 0, rgb, alpha);
			return;
		}
		const path = gskBuildPolylinePath(
			[
				{ x, y: cy },
				{ x: x + len, y: cy }
			],
			false
		);
		const stroke = gskCreateStroke(thickness, { cap: 'round' });
		gskStrokeSolid(snapshot, path, stroke, rgb, alpha);
	}

	function snapshotDraw(widget: any, snapshot: any, width: number, height: number): void {
		if (!snapshot || width <= 2 || height <= 2) return;

		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		const indicatorHandle = desktopStyle.getToken<string>('indicator.handle', 'knob');
		const indicatorThickness = desktopStyle.getToken<number>('indicator.thickness', 5);
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const finish = desktopStyle.getToken<string>('material.finish', 'glass');
		const allowContentTint = desktopStyle.getToken<boolean>('emphasis.contentTint', true);

		const isWavy = indicatorForm === 'wavy' || indicatorForm === 'expressive';
		const isHairline = !isWavy && (indicatorForm === 'hairline' || indicatorHandle === 'tick');
		const isFader = !isWavy && !isHairline && (indicatorHandle === 'fader' || indicatorForm === 'segmented');
		const isAdwaita = !isWavy && !isHairline && !isFader && finish === 'matte';

		const cy = height / 2;
		const rtl = isWidgetRtl();
		const ratio = currentRatio();
		const visualRatio = rtl ? 1 - ratio : ratio;
		const travel = Math.max(1, width - PAD_X * 2);
		const handleX = PAD_X + visualRatio * travel;
		const handleGap = isWavy ? 6 : 0;

		const pal = sampleWidgetPalette(widget);
		const usePrimary = pal.isLight || pal.highContrast || !isWavy;
		const [r, g, b] =
			(allowContentTint ? accentRgb : undefined) ?? (usePrimary ? pal.primary : pal.secondary);
		const accent: Rgb01 = [r, g, b];
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const focusVisible = isWidgetFocusVisible(widget, keyboardFocused);

		/* Non-wavy theme track variants (pill / adwaita / fader / hairline) */
		if (!isWavy) {
			const th = isHairline
				? Math.max(2, Math.min(3, indicatorThickness))
				: isAdwaita
					? Math.max(3, Math.min(5, indicatorThickness))
					: isFader
						? Math.max(5, Math.min(8, indicatorThickness))
						: Math.max(4, Math.min(7, indicatorThickness));
			const sharpTrack = isHairline || isFader || corner === 'sharp';

			// Base track
			drawTrackSegment(
				snapshot,
				PAD_X,
				cy,
				travel,
				th,
				sharpTrack,
				fgRgb,
				pal.isLight ? 0.2 : 0.18
			);

			// Played segment
			const pStart = rtl ? handleX : PAD_X;
			const pLen = rtl ? PAD_X + travel - handleX : handleX - PAD_X;
			if (pLen > 0.5) {
				drawTrackSegment(
					snapshot,
					pStart,
					cy,
					pLen,
					th,
					sharpTrack,
					accent,
					canSeek ? 1.0 : 0.48
				);
			}

			// Playhead handle
			if (isHairline) {
				const tw = handleMorph > 0.2 ? 3 : 2;
				const hh = 12 + handleMorph * 3;
				gskFillRoundedRect(
					snapshot,
					handleX - tw / 2,
					cy - hh / 2,
					tw,
					hh,
					0,
					accent,
					canSeek ? 1.0 : 0.45
				);
			} else if (isFader) {
				const fw = 8;
				const fh = 15 + handleMorph * 2;
				const faderPath = gskBuildRoundedRectPath(handleX - fw / 2, cy - fh / 2, fw, fh, 0);
				gskFillSolid(snapshot, faderPath, accent, canSeek ? 1.0 : 0.5);
				gskStrokeSolid(snapshot, faderPath, gskCreateStroke(1.2), [0, 0, 0], 0.7);
			} else {
				const rad = (isAdwaita ? 6.5 : 5.5) + handleMorph * 1.2;
				const knobPath = gskBuildCirclePath(handleX, cy, rad);
				gskFillSolid(snapshot, knobPath, [1, 1, 1], canSeek ? 0.98 : 0.5);
				gskStrokeSolid(
					snapshot,
					knobPath,
					gskCreateStroke(isAdwaita ? 1.0 : 1.5),
					accent,
					isAdwaita ? 0.35 : 0.9
				);
			}

			if (focusVisible && canSeek && duration > 0) {
				drawFocusRing(snapshot, width, height, accent, pal.highContrast);
			}
			return;
		}

		// 1. Unplayed straight track
		const unplayedStart = rtl ? PAD_X : Math.min(width - PAD_X, handleX + handleGap);
		const unplayedEnd = rtl ? Math.max(PAD_X, handleX - handleGap) : width - PAD_X;
		if (unplayedEnd > unplayedStart + 0.5) {
			const unplayedPath = gskBuildPolylinePath(
				[
					{ x: unplayedStart, y: cy },
					{ x: unplayedEnd, y: cy }
				],
				false
			);
			const unplayedStroke = gskCreateStroke(3.0, { cap: 'round' });
			gskStrokeSolid(
				snapshot,
				unplayedPath,
				unplayedStroke,
				accent,
				pal.highContrast ? 0.45 : pal.isLight ? 0.3 : 0.24
			);
		}

		// 2. Played expressive wavy track
		const playedStart = rtl ? Math.min(width - PAD_X, handleX + handleGap) : PAD_X;
		const playedEnd = rtl ? width - PAD_X : Math.max(PAD_X, handleX - handleGap);
		if (playedEnd > playedStart + 1) {
			const pts: Array<{ x: number; y: number }> = [];
			if (waveAmp <= 0.03 || isReducedMotion()) {
				pts.push({ x: playedStart, y: cy }, { x: playedEnd, y: cy });
			} else {
				const stepPx = 1.5;
				const span = playedEnd - playedStart;
				for (let x = playedStart; x <= playedEnd; x += stepPx) {
					const local = x - playedStart;
					const edgeFade = Math.min(1, local / 12, (span - local) / 12);
					const y =
						cy +
						Math.sin((local / WAVELENGTH) * Math.PI * 2 - wavePhase) * waveAmp * edgeFade;
					pts.push({ x, y });
				}
				pts.push({ x: playedEnd, y: cy });
			}

			const wavePath = gskBuildPolylinePath(pts, false);
			const waveStroke = gskCreateStroke(3.0, { cap: 'round', join: 'round' });
			const bounds = gskRect(0, 0, width, height);
			if (wavePath && bounds && typeof snapshot.push_stroke === 'function') {
				gskStrokeLinearGradient(
					snapshot,
					wavePath,
					waveStroke,
					playedStart,
					0,
					playedEnd,
					0,
					[
						{ offset: 0, rgb: accent, alpha: canSeek ? 0.88 : 0.42 },
						{ offset: 1, rgb: accent, alpha: canSeek ? 1.0 : 0.48 }
					],
					bounds
				);
			} else {
				gskStrokeSolid(snapshot, wavePath, waveStroke, accent, canSeek ? 0.96 : 0.45);
			}
		}

		// 3. Material 3 Expressive vertical pill handle (themed to active wave, narrows 4px -> 2px on press)
		const hw = Math.max(2.0, 4.0 - handleMorph * 2.0);
		const hh = 14 + handleMorph * 4.0;
		const hx = handleX - hw / 2;
		const hy = cy - hh / 2;
		gskFillRoundedRect(snapshot, hx, hy, hw, hh, hw / 2, accent, canSeek ? 1.0 : 0.45);

		// 4. Keyboard-only focus ring (WCAG 2.4.7 — never shown on popover auto-focus or pointer drag)
		if (focusVisible && canSeek && duration > 0) {
			drawFocusRing(snapshot, width, height, accent, pal.highContrast);
		}
	}

	function ratioFromX(x: number, widget: any): number {
		const w = widget?.get_width?.() || area?.get_width?.() || 200;
		const travel = Math.max(1, w - PAD_X * 2);
		const raw = Math.max(0, Math.min(1, (x - PAD_X) / travel));
		return isWidgetRtl() ? 1 - raw : raw;
	}

	function seekByDelta(deltaSec: number) {
		if (!canSeek || duration <= 0) return;
		const base =
			pendingSeekRatio >= 0 && Date.now() < pendingSeekUntil
				? pendingSeekRatio * duration
				: playing && !paused && getTime
					? getTime()
					: value;
		const next = Math.max(0, Math.min(duration, base + deltaSec));
		lockPendingSeek(next / duration);
		onseek?.(next);
		area?.queue_draw?.();
	}

	const clearDragState = () => {
		if (!dragging) return;
		dragging = false;
		dragRatio = -1;
		onpreview?.(null);
		wakeOrRedraw();
	};

	const seekPan = pan({
		button: 1,
		capture: true,
		claimOnStart: true,
		axis: 'x',
		onStart(x) {
			if (!canSeek || duration <= 0) return;
			keyboardFocused = false;
			area?.grab_focus?.();
			area?.get_root?.()?.set_focus_visible?.(false);
			dragging = true;
			dragRatio = ratioFromX(x, area);
			onpreview?.(dragRatio * duration);
			wakeOrRedraw();
		},
		onMove({ x }) {
			if (!dragging || duration <= 0) return;
			dragRatio = ratioFromX(x, area);
			onpreview?.(dragRatio * duration);
			area?.queue_draw?.();
		},
		onEnd({ x }) {
			if (!dragging) return;
			const finalRatio = ratioFromX(x, area);
			dragging = false;
			dragRatio = -1;
			if (canSeek && duration > 0) {
				lockPendingSeek(finalRatio);
				onseek?.(finalRatio * duration);
			}
			onpreview?.(null);
			wakeOrRedraw();
		},
		onCancel: clearDragState
	});

	interface SeekWheelEvent {
		readonly deltaY: number;
		readonly unit?: unknown;
		preventDefault(): void;
	}

	interface SeekKeyEvent {
		readonly key: string;
		preventDefault(): void;
	}

	let scrollAccumPx = 0;
	let scrollAccumWheel = 0;
	let lastScrollAt = 0;

	function handleScroll(e: SeekWheelEvent) {
		if (!canSeek || duration <= 0 || e.deltaY === 0) return false;
		const now = Date.now();
		if (now - lastScrollAt > 260) {
			scrollAccumPx = 0;
			scrollAccumWheel = 0;
		}
		lastScrollAt = now;
		const isPixel = e.unit === 1 || (e.unit !== 0 && Math.abs(e.deltaY) > 3);
		if (isPixel) {
			scrollAccumPx += e.deltaY;
			const STEP_PX = 42;
			if (Math.abs(scrollAccumPx) >= STEP_PX) {
				const steps = Math.trunc(scrollAccumPx / STEP_PX);
				scrollAccumPx -= steps * STEP_PX;
				seekByDelta(steps > 0 ? -5 : 5);
			}
		} else {
			scrollAccumWheel += e.deltaY;
			const STEP_WHEEL = 0.95;
			if (Math.abs(scrollAccumWheel) >= STEP_WHEEL) {
				const steps = Math.trunc(scrollAccumWheel / STEP_WHEEL);
				scrollAccumWheel -= steps * STEP_WHEEL;
				seekByDelta(steps > 0 ? -5 : 5);
			}
		}
		e.preventDefault();
		return true;
	}

	function handleKeyDown(e: SeekKeyEvent) {
		keyboardFocused = true;
		if (!canSeek || duration <= 0) return false;
		const rtl = isWidgetRtl();
		switch (e.key) {
			case 'ArrowLeft':
				seekByDelta(rtl ? 5 : -5);
				e.preventDefault();
				return true;
			case 'ArrowRight':
				seekByDelta(rtl ? -5 : 5);
				e.preventDefault();
				return true;
			case 'ArrowDown':
				seekByDelta(-5);
				e.preventDefault();
				return true;
			case 'ArrowUp':
				seekByDelta(5);
				e.preventDefault();
				return true;
			case 'PageDown':
				seekByDelta(-15);
				e.preventDefault();
				return true;
			case 'PageUp':
				seekByDelta(15);
				e.preventDefault();
				return true;
			case 'Home':
				lockPendingSeek(0);
				onseek?.(0);
				area?.queue_draw?.();
				e.preventDefault();
				return true;
			case 'End':
				lockPendingSeek(1);
				onseek?.(duration);
				area?.queue_draw?.();
				e.preventDefault();
				return true;
			default:
				return false;
		}
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		setGskSnapshotFunc(widget, snapshotDraw);
		const disposeAnim = animator.attach(widget);
		const scope = new SignalScope();

		const syncTablet = () => {
			detectedTablet = isTabletModeWidget(widget);
		};
		syncTablet();
		mapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => {
			mapped = true;
			syncTablet();
			wakeOrRedraw();
		});
		scope.connect(widget, 'unmap', () => {
			mapped = false;
			animator.stop();
		});
		scope.connect(widget, 'state-flags-changed', () => {
			if (mapped) widget.queue_draw?.();
		});

		wakeOrRedraw();

		return () => {
			clearPendingSeekLock();
			clearDragState();
			disposeAnim();
			scope.dispose();
			mapped = false;
			clearGskSnapshotFunc(widget);
			if (area === widget) area = null;
		};
	});

	$effect(() => {
		void value;
		void duration;
		void playing;
		void paused;
		void accentRgb;
		void widgetHeight;
		void desktopStyle.themeRevision;
		if (!mapped || !area) return;
		wakeOrRedraw();
	});
</script>

<gsk-canvas
	{@attach attachCanvas}
	{@attach canSeek && duration > 0 ? seekPan : clearDragState}
	class="shell-slider media-wavy-seekbar"
	hexpand
	focusable={canSeek && duration > 0}
	can-focus={canSeek && duration > 0}
	accessible-role="slider"
	aria-label={label}
	aria-valuenow={Math.round(currentSeconds)}
	aria-valuemin={0}
	aria-valuemax={Math.round(duration)}
	aria-valuetext={valueText}
	aria-disabled={!canSeek || duration <= 0 ? true : undefined}
	height-request={widgetHeight}
	valign="center"
	cursor={canSeek && duration > 0 ? 'pointer' : undefined}
	onpointerenter={() => {
		hover = true;
		wakeOrRedraw();
	}}
	onpointerleave={() => {
		hover = false;
		wakeOrRedraw();
	}}
	onscroll={handleScroll}
	onfocus={() => area?.queue_draw?.()}
	onblur={() => {
		keyboardFocused = false;
		area?.queue_draw?.();
	}}
	onkeydown={handleKeyDown}
/>
