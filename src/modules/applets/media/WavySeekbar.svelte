<script lang="ts">
	/**
	 * Accessible Material 3 Expressive Wavy Seekbar rendered in Cairo (`src/ui/WavySeekbar.svelte`).
	 *
	 * - Fixes missing `GestureDrag::cancel` handler so interrupted drags never leave `dragging = true` stuck.
	 * - Full AT-SPI2 / keyboard accessibility: `focusable`, `accessible-role="slider"`,
	 *   `aria-label="Seek media"`, `aria-valuenow`, `aria-valuemin={0}`, `aria-valuemax={duration}`,
	 *   `Left`/`Right` ±5s (RTL-aware), `PageUp`/`PageDown` ±15s, `Home`/`End`.
	 * - Respects `isReducedMotion()` and accepts `paused?: boolean` to freeze at 0 Hz when locked/DPMS-off.
	 * - Uses ESM `import Cairo from 'cairo'` and theme-adaptive widget colors.
	 */
	import Cairo from 'cairo';
	import { createWidgetAnimator, getGI, isReducedMotion, setup, SignalScope } from '#gtk';
	import {
		isTabletModeWidget,
		isWidgetFocusVisible,
		sampleWidgetPalette,
		type Rgb01
	} from '#ui';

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

	function isWidgetRtl(widget: any): boolean {
		const Gtk = getGI('Gtk', '4.0');
		return Boolean(Gtk?.TextDirection?.RTL !== undefined && widget?.get_direction?.() === Gtk.TextDirection.RTL);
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
		const cy = height / 2;
		const rtl = isWidgetRtl(widget);
		const ratio = currentRatio();
		const visualRatio = rtl ? 1 - ratio : ratio;
		const travel = Math.max(1, width - PAD_X * 2);
		const handleX = PAD_X + visualRatio * travel;
		const handleGap = 6;

		const pal = sampleWidgetPalette(widget);
		const [r, g, b] = accentRgb ?? (pal.isLight || pal.highContrast ? pal.primary : pal.secondary);
		const focusVisible = isWidgetFocusVisible(widget, keyboardFocused);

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
		const w = area?.get_width?.() || 200;
		const travel = Math.max(1, w - PAD_X * 2);
		const raw = Math.max(0, Math.min(1, (x - PAD_X) / travel));
		return isWidgetRtl(widget) ? 1 - raw : raw;
	}

	function seekByDelta(deltaSec: number) {
		if (!canSeek || duration <= 0) return;
		const base = playing && !paused && getTime ? getTime() : value;
		const next = Math.max(0, Math.min(duration, base + deltaSec));
		onseek?.(next);
		area?.queue_draw?.();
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
		scope.connect(widget, 'map', syncTablet);
		scope.connect(widget, 'state-flags-changed', () => {
			widget.queue_draw?.();
		});

		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');

		if (Gtk) {
			let startX = 0;
			const drag = new Gtk.GestureDrag();
			drag.set_button?.(1);
			drag.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(drag, 'drag-begin', (g: any, x: number) => {
				if (!canSeek || duration <= 0) return;
				g.set_state?.(Gtk.EventSequenceState.CLAIMED);
				keyboardFocused = false;
				widget.grab_focus?.();
				widget.get_root?.()?.set_focus_visible?.(false);
				startX = x;
				dragging = true;
				dragRatio = ratioFromX(x, widget);
				onpreview?.(dragRatio * duration);
				animator.wake();
				widget.queue_draw?.();
			});
			scope.connect(drag, 'drag-update', (_g: any, dx: number) => {
				if (!dragging || duration <= 0) return;
				dragRatio = ratioFromX(startX + dx, widget);
				onpreview?.(dragRatio * duration);
				widget.queue_draw?.();
			});
			scope.connect(drag, 'drag-end', (_g: any, dx: number) => {
				if (!dragging) return;
				const finalRatio = ratioFromX(startX + dx, widget);
				dragging = false;
				dragRatio = -1;
				onpreview?.(null);
				onseek?.(finalRatio * duration);
				animator.wake();
				widget.queue_draw?.();
			});
			// CRITICAL FIX: always clear dragging state when pointer/touch gesture is cancelled
			scope.connect(drag, 'cancel', () => {
				if (!dragging) return;
				dragging = false;
				dragRatio = -1;
				onpreview?.(null);
				animator.wake();
				widget.queue_draw?.();
			});
			widget.add_controller?.(drag);
			scope.add(() => widget.remove_controller?.(drag));

			const motion = new Gtk.EventControllerMotion();
			scope.connect(motion, 'enter', () => {
				hover = true;
				animator.wake();
			});
			scope.connect(motion, 'leave', () => {
				hover = false;
				animator.wake();
			});
			widget.add_controller?.(motion);
			scope.add(() => widget.remove_controller?.(motion));

			const scroll = new Gtk.EventControllerScroll({
				flags: Gtk.EventControllerScrollFlags?.VERTICAL ?? 1
			});
			scope.connect(scroll, 'scroll', (_c: any, _dx: number, dy: number) => {
				if (!canSeek || duration <= 0) return false;
				seekByDelta(dy < 0 ? 5 : -5);
				return true;
			});
			widget.add_controller?.(scroll);
			scope.add(() => widget.remove_controller?.(scroll));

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
				scope.add(() => widget.remove_controller?.(focusCtrl));
			}

			if (Gtk.EventControllerKey && Gdk) {
				const keyCtrl = new Gtk.EventControllerKey();
				scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number) => {
					keyboardFocused = true;
					if (!canSeek || duration <= 0) return false;
					const rtl = isWidgetRtl(widget);
					if (keyval === Gdk.KEY_Left || keyval === Gdk.KEY_KP_Left) {
						seekByDelta(rtl ? 5 : -5);
						return true;
					}
					if (keyval === Gdk.KEY_Right || keyval === Gdk.KEY_KP_Right) {
						seekByDelta(rtl ? -5 : 5);
						return true;
					}
					if (keyval === Gdk.KEY_Down || keyval === Gdk.KEY_KP_Down) {
						seekByDelta(-5);
						return true;
					}
					if (keyval === Gdk.KEY_Up || keyval === Gdk.KEY_KP_Up) {
						seekByDelta(5);
						return true;
					}
					if (keyval === Gdk.KEY_Page_Down || keyval === Gdk.KEY_KP_Page_Down) {
						seekByDelta(-15);
						return true;
					}
					if (keyval === Gdk.KEY_Page_Up || keyval === Gdk.KEY_KP_Page_Up) {
						seekByDelta(15);
						return true;
					}
					if (keyval === Gdk.KEY_Home || keyval === Gdk.KEY_KP_Home) {
						onseek?.(0);
						widget.queue_draw?.();
						return true;
					}
					if (keyval === Gdk.KEY_End || keyval === Gdk.KEY_KP_End) {
						onseek?.(duration);
						widget.queue_draw?.();
						return true;
					}
					return false;
				});
				widget.add_controller?.(keyCtrl);
				scope.add(() => widget.remove_controller?.(keyCtrl));
			}
		}

		if (!paused) animator.wake();

		return () => {
			disposeAnim();
			scope.dispose();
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
		if (!paused) animator.wake();
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachCanvas}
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
/>
