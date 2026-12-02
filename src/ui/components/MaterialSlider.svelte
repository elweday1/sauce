<script lang="ts">
	/**
	 * Accessible Material 3 Expressive Slider rendered in Cairo (`src/ui/MaterialSlider.svelte`).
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
	import { getGI, isReducedMotion, setup, SignalScope } from '#gtk';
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
		size?: 'xs' | 'sm' | 'tile' | 'md';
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

	const baseHeight = $derived(size === 'xs' ? 20 : size === 'tile' ? 22 : size === 'sm' ? 28 : 36);
	const widgetHeight = $derived(tablet || detectedTablet ? Math.max(44, baseHeight) : baseHeight);
	const minWidth = $derived(size === 'xs' || size === 'tile' ? 56 : size === 'sm' ? 120 : 88);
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

	const hasDetent = $derived(
		typeof stickyDetent === 'number' &&
			Number.isFinite(stickyDetent) &&
			stickyDetent > min &&
			stickyDetent < max
	);
	const detentRatio = $derived(
		hasDetent && max > min ? (stickyDetent! - min) / (max - min) : -1
	);

	function xToValue(x: number, width: number, rtl: boolean, isDragUpdate = false): number {
		const pad = size === 'xs' || size === 'tile' ? 4 : 6;
		const usable = Math.max(1, width - pad * 2);
		const rawRatio = Math.max(0, Math.min(1, (x - pad) / usable));
		const ratio = rtl ? 1 - rawRatio : rawRatio;

		if (hasDetent && stickyDetent !== undefined) {
			const dRatio = (stickyDetent - min) / (max - min);
			const pullPx = Math.max(6, detentPullPx);
			const pullRatio = pullPx / usable;
			const snapZone = 4 / usable;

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
		const padX = isXs || isTile ? 4 : 6;

		// Authentic Google Material 3 Expressive slider proportions:
		// chunky full-pill outer track, crisp 2px inner corners, 6px handle gap, tall vertical bar handle
		const trackH = isXs ? 8 : isTile ? 11 : isSm ? 12 : 16;
		const outerR = trackH / 2;
		const innerR = isXs ? 1.8 : 2.0;
		const cy = height / 2;
		const trackY = cy - trackH / 2;

		const rtl = isWidgetRtl(widget);
		const usableW = Math.max(12, width - padX * 2);
		const ratio = Math.max(0, Math.min(1, ratioSpring.value));
		const visualRatio = rtl ? 1 - ratio : ratio;
		const handleX = padX + visualRatio * usableW;

		// Google M3 Expressive handle: 4px vertical rounded bar at rest, narrowing cleanly to 2px on press
		const restHandleW = isXs ? 3.5 : isTile ? 3.8 : 4.0;
		const handleW = Math.max(2.0, restHandleW - pressAnim * (restHandleW - 2.0));
		const baseHandleH = isXs ? 16 : isTile ? 19 : isSm ? 22 : 28;
		const handleH = Math.min(height - 2, baseHandleH + pressAnim * 2.0 + hoverAnim * 0.6);
		const gap = isXs ? 4.0 : isTile ? 4.5 : isSm ? 5.0 : 6.0;

		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const [pr, pg, pb] = pal.primary;
		const [sr, sg, sb] = pal.secondary;

		// Material 3 Expressive color roles:
		// - Dark mode: luminous Tone-80 primary (`pal.secondary`) for active track + handle, soft tonal container for inactive
		// - Light mode: rich Tone-40 primary (`pal.primary`) for active track + handle, soft tonal tint for inactive
		// - High Contrast: WCAG AAA primary (`#ffe600`) with crisp outlines
		const [ar, ag, ab]: Rgb01 = accentRgb
			? accentRgb
			: pal.highContrast
				? [pr, pg, pb]
				: pal.isLight
					? [pr, pg, pb]
					: [sr, sg, sb];

		const focusVisible = isWidgetFocusVisible(widget, keyboardFocused);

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
		const isOverDetent =
			hasDetent && stickyDetent !== undefined && (dragging ? dragValue : value) > stickyDetent;
		const detentX = hasDetent ? padX + (rtl ? 1 - detentRatio : detentRatio) * usableW : -1;
		const stopDotR = isXs ? 1.4 : isTile ? 1.6 : isSm ? 1.75 : 2.0;

		// 1. Active Track (solid Material 3 primary fill; warm amber boost ONLY past overdrive detent)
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
			} else if (isOverDetent && detentRatio > 0 && detentRatio < 1 && !pal.highContrast) {
				try {
					const grad = new Cairo.LinearGradient(padX, 0, padX + usableW, 0);
					if (rtl) {
						grad.addColorStopRGBA(0, 0.96, 0.48, 0.18, 1.0);
						grad.addColorStopRGBA(Math.max(0, 1 - detentRatio - 0.03), 0.96, 0.64, 0.16, 1.0);
						grad.addColorStopRGBA(1 - detentRatio, ar, ag, ab, 1.0);
						grad.addColorStopRGBA(1, ar, ag, ab, 1.0);
					} else {
						grad.addColorStopRGBA(0, ar, ag, ab, 1.0);
						grad.addColorStopRGBA(detentRatio, ar, ag, ab, 1.0);
						grad.addColorStopRGBA(Math.min(1, detentRatio + 0.03), 0.96, 0.64, 0.16, 1.0);
						grad.addColorStopRGBA(1, 0.96, 0.48, 0.18, 1.0);
					}
					cr.setSource(grad);
				} catch {
					cr.setSourceRGBA(ar, ag, ab, 1.0);
				}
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
			if (inactiveW > outerR * 1.9) {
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
		} else if (isOverDetent && !pal.highContrast) {
			cr.setSourceRGBA(0.96, 0.54, 0.18, 1.0);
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

	const attachSlider = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		widget.set_content_width?.(minWidth);
		widget.set_content_height?.(widgetHeight);

		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		const scope = new SignalScope();

		const syncTablet = () => {
			detectedTablet = isTabletModeWidget(widget);
		};
		syncTablet();
		scope.connect(widget, 'map', syncTablet);
		scope.connect(widget, 'unmap', stopTick);
		scope.connect(widget, 'state-flags-changed', () => {
			widget.queue_draw?.();
		});

		if (Gtk) {
			// Pointer & Touch drag scrubbing
			const drag = new Gtk.GestureDrag();
			drag.set_button?.(1);
			drag.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(drag, 'drag-begin', (g: any, startX: number) => {
				if (disabled) return;
				g.set_state?.(Gtk.EventSequenceState.CLAIMED);
				keyboardFocused = false;
				widget.grab_focus?.();
				widget.get_root?.()?.set_focus_visible?.(false);
				dragging = true;
				detentUnlocked = hasDetent && stickyDetent !== undefined && value > stickyDetent;
				ondragstate?.(true);
				dragStartX = startX;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const next = xToValue(startX, w, isWidgetRtl(widget), false);
				dragValue = next;
				ratioSpring.value = max > min ? (next - min) / (max - min) : 0;
				ratioSpring.velocity = 0;
				oninput?.(next);
				widget.queue_draw?.();
				wakeAnimation();
			});
			scope.connect(drag, 'drag-update', (_g: any, offsetX: number) => {
				if (disabled || !dragging) return;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const next = xToValue(dragStartX + offsetX, w, isWidgetRtl(widget), true);
				if (next !== dragValue) {
					dragValue = next;
					ratioSpring.value = max > min ? (next - min) / (max - min) : 0;
					ratioSpring.velocity = 0;
					oninput?.(next);
				}
				widget.queue_draw?.();
			});
			scope.connect(drag, 'drag-end', (_g: any, offsetX: number) => {
				if (!dragging) return;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const next = xToValue(dragStartX + offsetX, w, isWidgetRtl(widget), true);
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
			scope.add(() => widget.remove_controller?.(drag));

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
			scope.add(() => widget.remove_controller?.(motion));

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
			scope.add(() => widget.remove_controller?.(scroll));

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
				scope.add(() => widget.remove_controller?.(focusCtrl));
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
				scope.add(() => widget.remove_controller?.(keyCtrl));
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
		area?.set_content_height?.(widgetHeight);
		if (ratioSpring.value < 0) ratioSpring.value = targetRatio;
		if (!dragging) {
			wakeAnimation();
			area?.queue_draw?.();
		}
	});
</script>

<drawingarea
	{@attach attachSlider}
	class="shell-slider"
	hexpand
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
	valign="center"
	cursor={disabled ? undefined : 'pointer'}
/>
