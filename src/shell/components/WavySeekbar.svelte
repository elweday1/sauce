<script lang="ts">
	/**
	 * Smooth 60fps Cairo Material 3 Expressive Wavy Seekbar.
	 * - Only mounted while the Media Popover is open (0% CPU when closed)
	 * - Interpolates exact live playback time via `getTime` so the handle & wave glide seamlessly
	 * - Gently flattens when paused or dragging; sleeps at 0.0% CPU when settled
	 */
	import { prefersReducedMotion } from 'svelte/motion';
	import { createWidgetAnimator, getGI, setup } from 'svelte-gjs';
	import type { CairoContextLike, GtkDrawingAreaLike } from '../../lib/gtk-types.js';

	let {
		value = 0,
		max = 100,
		playing = false,
		canSeek = true,
		accentRgb = [0.733, 0.82, 0.898] as [number, number, number],
		getTime,
		onseek,
		onpreview
	}: {
		value: number;
		max: number;
		playing?: boolean;
		canSeek?: boolean;
		accentRgb?: [number, number, number];
		getTime?: () => number;
		onseek?: (seconds: number) => void;
		onpreview?: (seconds: number | null) => void;
	} = $props();

	let area: GtkDrawingAreaLike | null = null;
	let dragging = false;
	let hover = false;
	let dragRatio = -1;
	let wavePhase = 0;
	let waveAmp = 0;
	let handleMorph = 0;

	const PAD_X = 4;
	const WAVELENGTH = 24;

	function currentRatio(): number {
		if (dragRatio >= 0) return dragRatio;
		if (max <= 0) return 0;
		const sec = playing && getTime ? getTime() : value;
		return Math.max(0, Math.min(1, sec / max));
	}

	const animator = createWidgetAnimator(
		(dt) => {
			if (prefersReducedMotion.current) {
				waveAmp = 0;
				handleMorph = dragging ? 1 : hover ? 0.35 : 0;
				return false;
			}
			const targetAmp = playing && !dragging && max > 0 ? 1.75 : 0;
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

	function draw(_w: GtkDrawingAreaLike, cr: CairoContextLike, width: number, height: number) {
		const cy = height / 2;
		const ratio = currentRatio();
		const travel = Math.max(1, width - PAD_X * 2);
		const handleX = PAD_X + ratio * travel;
		const handleGap = 6;
		const [r, g, b] = accentRgb;

		// 1. Unplayed straight track (right of handle)
		const trackStart = Math.min(width - PAD_X, handleX + handleGap);
		if (trackStart < width - PAD_X) {
			cr.setLineCap(1);
			cr.setLineWidth(3.0);
			cr.setSourceRGBA(r, g, b, 0.24);
			cr.moveTo(trackStart, cy);
			cr.lineTo(width - PAD_X, cy);
			cr.stroke();
		}

		// 2. Played expressive wavy track (left of handle)
		const waveEnd = Math.max(PAD_X, handleX - handleGap);
		if (waveEnd > PAD_X + 1) {
			cr.setLineCap(1);
			cr.setLineJoin(1);
			cr.setLineWidth(3.0);
			cr.setSourceRGBA(r, g, b, canSeek ? 0.96 : 0.45);

			if (waveAmp <= 0.03) {
				cr.moveTo(PAD_X, cy);
				cr.lineTo(waveEnd, cy);
			} else {
				const step = 1.5;
				const span = waveEnd - PAD_X;
				let first = true;
				for (let x = PAD_X; x <= waveEnd; x += step) {
					const local = x - PAD_X;
					const edgeFade = Math.min(1, local / 12, (span - local) / 12);
					const y = cy + Math.sin((local / WAVELENGTH) * Math.PI * 2 - wavePhase) * waveAmp * edgeFade;
					if (first) {
						cr.moveTo(x, y);
						first = false;
					} else {
						cr.lineTo(x, y);
					}
				}
				cr.lineTo(waveEnd, cy);
			}
			cr.stroke();
		}

		// 3. Expressive vertical pill handle
		const hw = 4.0 - handleMorph * 0.7;
		const hh = 13 + handleMorph * 4.5;
		const hx = handleX - hw / 2;
		const hy = cy - hh / 2;
		const hr = hw / 2;
		cr.newSubPath();
		cr.arc(hx + hw - hr, hy + hr, hr, -Math.PI / 2, 0);
		cr.arc(hx + hw - hr, hy + hh - hr, hr, 0, Math.PI / 2);
		cr.arc(hx + hr, hy + hh - hr, hr, Math.PI / 2, Math.PI);
		cr.arc(hx + hr, hy + hr, hr, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
		cr.setSourceRGBA(1, 1, 1, canSeek ? 0.98 : 0.45);
		cr.fill();
	}

	function ratioFromX(x: number): number {
		const w = area?.get_width?.() || 200;
		const travel = Math.max(1, w - PAD_X * 2);
		return Math.max(0, Math.min(1, (x - PAD_X) / travel));
	}

	const attachCanvas = setup((widget: GtkDrawingAreaLike) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const disposeAnim = animator.attach(widget);

		const Gtk = getGI('Gtk', '4.0');
		const controllers: unknown[] = [];
		if (Gtk) {
			let startX = 0;
			const drag = new Gtk.GestureDrag();
			drag.set_button(1);
			drag.connect('drag-begin', (_g: unknown, x: number) => {
				if (!canSeek || max <= 0) return;
				startX = x;
				dragging = true;
				dragRatio = ratioFromX(x);
				onpreview?.(dragRatio * max);
				animator.wake();
				widget.queue_draw?.();
			});
			drag.connect('drag-update', (_g: unknown, dx: number) => {
				if (!dragging || max <= 0) return;
				dragRatio = ratioFromX(startX + dx);
				onpreview?.(dragRatio * max);
				widget.queue_draw?.();
			});
			drag.connect('drag-end', (_g: unknown, dx: number) => {
				if (!dragging) return;
				const finalRatio = ratioFromX(startX + dx);
				dragging = false;
				dragRatio = -1;
				onpreview?.(null);
				onseek?.(finalRatio * max);
				animator.wake();
				widget.queue_draw?.();
			});
			widget.add_controller?.(drag);
			controllers.push(drag);

			const motion = new Gtk.EventControllerMotion();
			motion.connect('enter', () => {
				hover = true;
				animator.wake();
			});
			motion.connect('leave', () => {
				hover = false;
				animator.wake();
			});
			widget.add_controller?.(motion);
			controllers.push(motion);

			const scroll = new Gtk.EventControllerScroll({ flags: Gtk.EventControllerScrollFlags.VERTICAL });
			scroll.connect('scroll', (_c: unknown, _dx: number, dy: number) => {
				if (!canSeek || max <= 0) return false;
				const next = Math.max(0, Math.min(max, value + (dy < 0 ? 5 : -5)));
				onseek?.(next);
				return true;
			});
			widget.add_controller?.(scroll);
			controllers.push(scroll);
		}

		animator.wake();

		return () => {
			disposeAnim();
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
		void value;
		void max;
		void playing;
		void accentRgb;
		animator.wake();
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachCanvas}
	hexpand
	height-request={18}
	valign="center"
	cursor="pointer"
/>
