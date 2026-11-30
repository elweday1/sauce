<script lang="ts">
	/**
	 * Material 3 Expressive Slider rendered in Cairo at locked 180Hz VSync:
	 * - Thick pill active track with asymmetric inner corners facing a crisp cutout gap
	 * - Vertical pill handle that glows on hover & pinches smoothly when pressed
	 * - Iconic Material 3 end-stop dot + subtle inner rim on the inactive track
	 * - CAPTURE-phase `Gtk.GestureDrag` with `EventSequenceState.CLAIMED` so dragging &
	 *   clicking work reliably 100% of the time inside popovers & grids
	 * - Sleeps at 0.0% CPU whenever settled
	 */
	import Cairo from 'cairo';
	import { prefersReducedMotion } from 'svelte/motion';
	import { getGI, setup } from 'svelte-gjs';
	import { themeService } from '../services/theme.svelte.ts';

	function hexToRgb01(hex: string): [number, number, number] {
		const clean = hex.replace('#', '');
		if (clean.length !== 6) return [0.435, 0.514, 0.588];
		return [
			parseInt(clean.slice(0, 2), 16) / 255,
			parseInt(clean.slice(2, 4), 16) / 255,
			parseInt(clean.slice(4, 6), 16) / 255
		];
	}

	let {
		value = 0,
		min = 0,
		max = 100,
		step = 1,
		wheelStep = 5,
		size = 'md',
		muted = false,
		disabled = false,
		oninput,
		onchange,
		ondragstate
	}: {
		value: number;
		min?: number;
		max?: number;
		step?: number;
		wheelStep?: number;
		size?: 'xs' | 'sm' | 'tile' | 'md';
		muted?: boolean;
		disabled?: boolean;
		oninput?: (val: number) => void;
		onchange?: (val: number) => void;
		ondragstate?: (active: boolean) => void;
	} = $props();

	let area: any = null;
	let tickId: number | null = null;
	let lastUs = 0;

	let dragging = false;
	let dragStartX = 0;
	let dragValue = 0;
	let hovered = false;

	// Animated spring state
	let displayRatio = -1;
	let velRatio = 0;
	let pressAnim = 0;
	let hoverAnim = 0;

	const targetRatio = $derived(
		max > min ? Math.max(0, Math.min(1, (value - min) / (max - min))) : 0
	);

	const widgetHeight = $derived(size === 'xs' ? 18 : size === 'tile' ? 20 : size === 'sm' ? 22 : 30);
	const minWidth = $derived(size === 'xs' || size === 'tile' ? 56 : size === 'sm' ? 120 : 88);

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

	function xToValue(x: number, width: number): number {
		const pad = 6;
		const usable = Math.max(1, width - pad * 2);
		const ratio = Math.max(0, Math.min(1, (x - pad) / usable));
		const raw = min + ratio * (max - min);
		const stepped = step > 0 ? Math.round(raw / step) * step : raw;
		return Math.max(min, Math.min(max, stepped));
	}

	function draw(_w: any, cr: any, width: number, height: number) {
		if (displayRatio < 0) displayRatio = targetRatio;

		const isXs = size === 'xs';
		const isTile = size === 'tile';
		const isSm = size === 'sm' || isXs || isTile;
		const padX = isXs || isTile ? 3 : 5;
		const trackH = isXs ? 7 : isTile ? 9.5 : size === 'sm' ? 8 : 14;
		const outerR = trackH / 2;
		const innerR = isXs ? 1.8 : isTile ? 2.4 : isSm ? 2.2 : 3.2;
		const cy = height / 2;
		const trackY = cy - trackH / 2;

		const usableW = Math.max(12, width - padX * 2);
		const ratio = Math.max(0, Math.min(1, displayRatio));
		const handleX = padX + ratio * usableW;

		const baseHandleW = isXs ? 3.0 : isTile ? 3.4 : isSm ? 3.4 : 4.2;
		const handleW = Math.max(
			2.2,
			baseHandleW + hoverAnim * 0.6 - pressAnim * (isSm ? 0.8 : 1.3)
		);
		const handleH = isXs
			? 13 + pressAnim * 2.0 + hoverAnim * 0.8
			: isTile
				? 15.5 + pressAnim * 2.2 + hoverAnim * 1.0
				: isSm
					? 15 + pressAnim * 2.5 + hoverAnim * 1.0
					: 22 + pressAnim * 3.5 + hoverAnim * 1.5;
		const gap = (isXs ? 3.2 : isTile ? 3.6 : isSm ? 3.8 : 4.8) + pressAnim * 0.8;

		const pal = themeService.config.palette;
		const [pr, pg, pb] = hexToRgb01(pal.primary);
		const [sr, sg, sb] = hexToRgb01(pal.secondary);

		// 1. Active Track (left of handle cutout)
		const activeX = padX;
		const activeEnd = handleX - handleW / 2 - gap;
		const activeW = activeEnd - activeX;

		if (activeW > 1.5) {
			cr.save();
			asymRoundedRect(cr, activeX, trackY, activeW, trackH, outerR, innerR);
			if (muted || disabled) {
				cr.setSourceRGBA(0.45, 0.48, 0.52, 0.5);
			} else {
				try {
					const grad = new Cairo.LinearGradient(activeX, 0, activeX + usableW, 0);
					grad.addColorStopRGBA(0, pr, pg, pb, 0.96);
					grad.addColorStopRGBA(1, sr, sg, sb, 1.0);
					cr.setSource(grad);
				} catch {
					cr.setSourceRGBA(pr, pg, pb, 0.96);
				}
			}
			cr.fill();
			cr.restore();
		}

		// 2. Inactive Track (right of handle cutout)
		const inactiveX = handleX + handleW / 2 + gap;
		const inactiveEnd = width - padX;
		const inactiveW = inactiveEnd - inactiveX;

		if (inactiveW > 1.5) {
			const light = themeService.isLight;
			cr.save();
			asymRoundedRect(cr, inactiveX, trackY, inactiveW, trackH, innerR, outerR);
			if (light) {
				cr.setSourceRGBA(0.08, 0.08, 0.09, 0.14);
			} else {
				cr.setSourceRGBA(1, 1, 1, 0.12);
			}
			cr.fillPreserve();
			cr.setSourceRGBA(light ? 0 : 1, light ? 0 : 1, light ? 0 : 1, light ? 0.08 : 0.05);
			cr.setLineWidth(0.75);
			cr.stroke();

			// Material 3 Expressive end-stop dot
			if (inactiveW > outerR * 1.6) {
				const dotR = isSm ? 1.5 : 2.0;
				cr.arc(inactiveEnd - outerR, cy, dotR, 0, Math.PI * 2);
				cr.setSourceRGBA(pr, pg, pb, light ? 0.55 : 0.48);
				cr.fill();
			}
			cr.restore();
		}

		// 3. Soft hover/press aura behind handle
		const glow = Math.max(hoverAnim * 0.55, pressAnim);
		if (glow > 0.02 && !disabled) {
			cr.save();
			const auraW = handleW + 9 * glow;
			const auraH = handleH + 4 * glow;
			asymRoundedRect(
				cr,
				handleX - auraW / 2,
				cy - auraH / 2,
				auraW,
				auraH,
				auraW / 2,
				auraW / 2
			);
			cr.setSourceRGBA(sr, sg, sb, 0.24 * glow);
			cr.fill();
			cr.restore();
		}

		// 4. Crisp Vertical Pill Handle
		cr.save();
		asymRoundedRect(
			cr,
			handleX - handleW / 2,
			cy - handleH / 2,
			handleW,
			handleH,
			handleW / 2,
			handleW / 2
		);
		if (muted || disabled) {
			cr.setSourceRGBA(0.56, 0.58, 0.62, 0.78);
		} else if (themeService.isLight) {
			cr.setSourceRGBA(0.11, 0.1, 0.1, 0.94);
		} else {
			cr.setSourceRGBA(0.96, 0.98, 1.0, 0.99);
		}
		cr.fill();
		cr.restore();
	}

	function wakeAnimation() {
		if (!area) return;
		if (prefersReducedMotion.current) {
			displayRatio = dragging
				? max > min
					? Math.max(0, Math.min(1, (dragValue - min) / (max - min)))
					: 0
				: targetRatio;
			velRatio = 0;
			pressAnim = dragging ? 1 : 0;
			hoverAnim = hovered ? 1 : 0;
			area.queue_draw?.();
			return;
		}
		if (tickId !== null || typeof area.add_tick_callback !== 'function') return;
		const GLib = getGI('GLib', '2.0');
		lastUs = 0;

		tickId = area.add_tick_callback((w: any, clock: any) => {
			const nowUs = clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? Date.now() * 1000);
			const dt = lastUs === 0 ? 0.016 : Math.min(0.05, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;

			let moving = false;

			const desired = dragging
				? max > min
					? Math.max(0, Math.min(1, (dragValue - min) / (max - min)))
					: 0
				: targetRatio;

			if (dragging) {
				displayRatio = desired;
				velRatio = 0;
			} else {
				const f = -420 * (displayRatio - desired) - 32 * velRatio;
				velRatio += f * dt;
				displayRatio += velRatio * dt;
				if (Math.abs(displayRatio - desired) > 0.001 || Math.abs(velRatio) > 0.01) {
					moving = true;
				} else {
					displayRatio = desired;
					velRatio = 0;
				}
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
		const controllers: any[] = [];

		if (Gtk) {
			const drag = new Gtk.GestureDrag();
			drag.set_button(1);
			drag.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
			drag.connect('drag-begin', (g: any, startX: number) => {
				if (disabled) return;
				g.set_state(Gtk.EventSequenceState.CLAIMED);
				dragging = true;
				ondragstate?.(true);
				dragStartX = startX;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const next = xToValue(startX, w);
				dragValue = next;
				displayRatio = max > min ? (next - min) / (max - min) : 0;
				oninput?.(next);
				widget.queue_draw?.();
				wakeAnimation();
			});
			drag.connect('drag-update', (_g: any, offsetX: number) => {
				if (disabled || !dragging) return;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const next = xToValue(dragStartX + offsetX, w);
				if (next !== dragValue) {
					dragValue = next;
					displayRatio = max > min ? (next - min) / (max - min) : 0;
					oninput?.(next);
				}
				widget.queue_draw?.();
			});
			drag.connect('drag-end', (_g: any, offsetX: number) => {
				if (!dragging) return;
				const w = Math.max(minWidth, widget.get_width?.() || minWidth);
				const next = xToValue(dragStartX + offsetX, w);
				dragValue = next;
				dragging = false;
				ondragstate?.(false);
				oninput?.(next);
				onchange?.(next);
				wakeAnimation();
			});
			drag.connect('cancel', () => {
				if (dragging) {
					dragging = false;
					ondragstate?.(false);
				}
				wakeAnimation();
			});
			widget.add_controller(drag);
			controllers.push(drag);

			const motion = new Gtk.EventControllerMotion();
			motion.connect('enter', () => {
				hovered = true;
				wakeAnimation();
			});
			motion.connect('leave', () => {
				hovered = false;
				wakeAnimation();
			});
			widget.add_controller(motion);
			controllers.push(motion);

			const scroll = new Gtk.EventControllerScroll({
				flags: Gtk.EventControllerScrollFlags.VERTICAL
			});
			scroll.connect('scroll', (_s: any, _dx: number, dy: number) => {
				if (disabled) return false;
				const delta = dy < 0 ? wheelStep : -wheelStep;
				const next = Math.max(min, Math.min(max, Math.round(value + delta)));
				oninput?.(next);
				onchange?.(next);
				wakeAnimation();
				return true;
			});
			widget.add_controller(scroll);
			controllers.push(scroll);
		}

		wakeAnimation();

		return () => {
			if (tickId !== null) {
				try {
					widget.remove_tick_callback?.(tickId);
				} catch {
					// ignore
				}
				tickId = null;
			}
			for (const c of controllers) {
				try {
					widget.remove_controller?.(c);
				} catch {
					// ignore
				}
			}
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void targetRatio;
		void muted;
		void disabled;
		void themeService.activeStyle;
		void themeService.config;
		if (displayRatio < 0) displayRatio = targetRatio;
		if (!dragging) {
			wakeAnimation();
			area?.queue_draw?.();
		}
	});
</script>

<drawingarea
	{@attach attachSlider}
	hexpand
	width-request={minWidth}
	height-request={widgetHeight}
	valign="center"
	cursor="pointer"
/>
