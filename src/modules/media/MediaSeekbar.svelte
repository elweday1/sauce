<script lang="ts">
	/**
	 * Accessible Material 3 Expressive Wavy Seekbar rendered in Cairo (`src/modules/media/MediaSeekbar.svelte`).
	 *
	 * - Fixes missing `GestureDrag::cancel` handler so interrupted drags never leave `dragging = true` stuck.
	 * - Full AT-SPI2 / keyboard accessibility: `focusable`, `accessible-role="slider"`,
	 *   `aria-label="Seek media"`, `aria-valuenow`, `aria-valuemin={0}`, `aria-valuemax={duration}`,
	 *   `Left`/`Right` ±5s (RTL-aware), `PageUp`/`PageDown` ±15s, `Home`/`End`.
	 * - Respects `isReducedMotion()` and accepts `paused?: boolean` to freeze at 0 Hz when locked/DPMS-off.
	 * - Uses ESM `import Cairo from 'cairo'` and theme-adaptive widget colors.
	 */
	import Cairo from 'cairo';
	import {
		isTabletModeWidget,
		isWidgetFocusVisible,
		sampleWidgetPalette,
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

	function currentRatio(): number {
		if (dragRatio >= 0) return dragRatio;
		if (duration <= 0) return 0;
		const sec = playing && !paused && getTime ? getTime() : value;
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

	function draw(widget: any, cr: any, width: number, height: number) {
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
		const [fgR, fgG, fgB] = pal.fg;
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
			const ty = cy - th / 2;
			const sharpTrack = isHairline || isFader || corner === 'sharp';

			// Base track
			cr.save();
			if (sharpTrack) {
				cr.rectangle(PAD_X, ty, travel, th);
			} else {
				cr.setLineCap(1);
				cr.setLineWidth(th);
				cr.moveTo(PAD_X, cy);
				cr.lineTo(PAD_X + travel, cy);
			}
			cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.2 : 0.18);
			if (sharpTrack) cr.fill();
			else cr.stroke();
			cr.restore();

			// Played segment
			const pStart = rtl ? handleX : PAD_X;
			const pLen = rtl ? PAD_X + travel - handleX : handleX - PAD_X;
			if (pLen > 0.5) {
				cr.save();
				cr.setSourceRGBA(r, g, b, canSeek ? 1.0 : 0.48);
				if (sharpTrack) {
					cr.rectangle(pStart, ty, pLen, th);
					cr.fill();
				} else {
					cr.setLineCap(1);
					cr.setLineWidth(th);
					cr.moveTo(pStart, cy);
					cr.lineTo(pStart + pLen, cy);
					cr.stroke();
				}
				cr.restore();
			}

			// Playhead handle
			cr.save();
			if (isHairline) {
				const tw = handleMorph > 0.2 ? 3 : 2;
				const hh = 12 + handleMorph * 3;
				cr.rectangle(handleX - tw / 2, cy - hh / 2, tw, hh);
				cr.setSourceRGBA(r, g, b, canSeek ? 1.0 : 0.45);
				cr.fill();
			} else if (isFader) {
				const fw = 8;
				const fh = 15 + handleMorph * 2;
				cr.rectangle(handleX - fw / 2, cy - fh / 2, fw, fh);
				cr.setSourceRGBA(r, g, b, canSeek ? 1.0 : 0.5);
				cr.fillPreserve();
				cr.setSourceRGBA(0, 0, 0, 0.7);
				cr.setLineWidth(1.2);
				cr.stroke();
			} else {
				const rad = (isAdwaita ? 6.5 : 5.5) + handleMorph * 1.2;
				cr.newSubPath();
				cr.arc(handleX, cy, rad, 0, Math.PI * 2);
				cr.setSourceRGBA(1, 1, 1, canSeek ? 0.98 : 0.5);
				cr.fillPreserve();
				cr.setSourceRGBA(r, g, b, isAdwaita ? 0.35 : 0.9);
				cr.setLineWidth(isAdwaita ? 1.0 : 1.5);
				cr.stroke();
			}
			cr.restore();
			return;
		}

		// 1. Unplayed straight track
		const unplayedStart = rtl ? PAD_X : Math.min(width - PAD_X, handleX + handleGap);
		const unplayedEnd = rtl ? Math.max(PAD_X, handleX - handleGap) : width - PAD_X;
		if (unplayedEnd > unplayedStart + 0.5) {
			cr.save();
			cr.setLineCap(1);
			cr.setLineWidth(3.0);
			cr.setSourceRGBA(r, g, b, pal.highContrast ? 0.45 : pal.isLight ? 0.3 : 0.24);
			cr.moveTo(unplayedStart, cy);
			cr.lineTo(unplayedEnd, cy);
			cr.stroke();
			cr.restore();
		}

		// 2. Played expressive wavy track
		const playedStart = rtl ? Math.min(width - PAD_X, handleX + handleGap) : PAD_X;
		const playedEnd = rtl ? width - PAD_X : Math.max(PAD_X, handleX - handleGap);
		if (playedEnd > playedStart + 1) {
			cr.save();
			cr.setLineCap(1);
			cr.setLineJoin(1);
			cr.setLineWidth(3.0);

			try {
				const grad = new Cairo.LinearGradient(playedStart, 0, playedEnd, 0);
				grad.addColorStopRGBA(0, r, g, b, canSeek ? 0.88 : 0.42);
				grad.addColorStopRGBA(1, r, g, b, canSeek ? 1.0 : 0.48);
				cr.setSource(grad);
			} catch {
				cr.setSourceRGBA(r, g, b, canSeek ? 0.96 : 0.45);
			}

			if (waveAmp <= 0.03 || isReducedMotion()) {
				cr.moveTo(playedStart, cy);
				cr.lineTo(playedEnd, cy);
			} else {
				const stepPx = 1.5;
				const span = playedEnd - playedStart;
				let first = true;
				for (let x = playedStart; x <= playedEnd; x += stepPx) {
					const local = x - playedStart;
					const edgeFade = Math.min(1, local / 12, (span - local) / 12);
					const y =
						cy +
						Math.sin((local / WAVELENGTH) * Math.PI * 2 - wavePhase) * waveAmp * edgeFade;
					if (first) {
						cr.moveTo(x, y);
						first = false;
					} else {
						cr.lineTo(x, y);
					}
				}
				cr.lineTo(playedEnd, cy);
			}
			cr.stroke();
			cr.restore();
		}

		// 3. Material 3 Expressive vertical pill handle (themed to active wave, narrows 4px -> 2px on press)
		const hw = Math.max(2.0, 4.0 - handleMorph * 2.0);
		const hh = 14 + handleMorph * 4.0;
		const hx = handleX - hw / 2;
		const hy = cy - hh / 2;
		const hr = hw / 2;
		cr.save();
		cr.newSubPath();
		cr.arc(hx + hw - hr, hy + hr, hr, -Math.PI / 2, 0);
		cr.arc(hx + hw - hr, hy + hh - hr, hr, 0, Math.PI / 2);
		cr.arc(hx + hr, hy + hh - hr, hr, Math.PI / 2, Math.PI);
		cr.arc(hx + hr, hy + hr, hr, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
		cr.setSourceRGBA(r, g, b, canSeek ? 1.0 : 0.45);
		cr.fill();
		cr.restore();

		// 4. Keyboard-only focus ring (WCAG 2.4.7 — never shown on popover auto-focus or pointer drag)
		if (focusVisible && canSeek && duration > 0) {
			cr.save();
			const pad = 1.5;
			const rw = Math.max(4, width - pad * 2);
			const rh = Math.max(4, height - pad * 2);
			const rr = Math.min(6, rh / 2);
			cr.newSubPath();
			cr.arc(pad + rw - rr, pad + rr, rr, -Math.PI / 2, 0);
			cr.arc(pad + rw - rr, pad + rh - rr, rr, 0, Math.PI / 2);
			cr.arc(pad + rr, pad + rh - rr, rr, Math.PI / 2, Math.PI);
			cr.arc(pad + rr, pad + rr, rr, Math.PI, (3 * Math.PI) / 2);
			cr.closePath();
			cr.setSourceRGBA(r, g, b, 0.95);
			cr.setLineWidth(pal.highContrast ? 2.5 : 1.75);
			cr.stroke();
			cr.restore();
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
		const base = playing && !paused && getTime ? getTime() : value;
		const next = Math.max(0, Math.min(duration, base + deltaSec));
		onseek?.(next);
		area?.queue_draw?.();
	}

	const clearDragState = () => {
		if (!dragging) return;
		dragging = false;
		dragRatio = -1;
		onpreview?.(null);
		animator.wake();
		area?.queue_draw?.();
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
			animator.wake();
			area?.queue_draw?.();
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
			onpreview?.(null);
			if (canSeek && duration > 0) {
				onseek?.(finalRatio * duration);
			}
			animator.wake();
			area?.queue_draw?.();
		},
		onCancel: clearDragState
	});

	interface SeekWheelEvent {
		readonly deltaY: number;
		preventDefault(): void;
	}

	interface SeekKeyEvent {
		readonly key: string;
		preventDefault(): void;
	}

	function handleScroll(e: SeekWheelEvent) {
		if (!canSeek || duration <= 0 || e.deltaY === 0) return false;
		seekByDelta(e.deltaY < 0 ? 5 : -5);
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
				onseek?.(0);
				area?.queue_draw?.();
				e.preventDefault();
				return true;
			case 'End':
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
		widget.set_draw_func?.(draw);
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
			if (!paused) animator.wake();
			widget.queue_draw?.();
		});
		scope.connect(widget, 'unmap', () => {
			mapped = false;
			animator.stop();
		});
		scope.connect(widget, 'state-flags-changed', () => {
			if (mapped) widget.queue_draw?.();
		});

		if (!paused && mapped) animator.wake();

		return () => {
			clearDragState();
			disposeAnim();
			scope.dispose();
			mapped = false;
			widget.set_draw_func?.(null);
			area = null;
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
		if (paused) {
			animator.stop();
		} else {
			animator.wake();
		}
		area.queue_draw?.();
	});
</script>

<drawingarea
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
		animator.wake();
	}}
	onpointerleave={() => {
		hover = false;
		animator.wake();
	}}
	onscroll={handleScroll}
	onfocus={() => area?.queue_draw?.()}
	onblur={() => {
		keyboardFocused = false;
		area?.queue_draw?.();
	}}
	onkeydown={handleKeyDown}
/>
