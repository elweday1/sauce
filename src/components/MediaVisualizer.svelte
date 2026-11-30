<script lang="ts">
	/**
	 * Smooth 30fps Cairo 4-bar audio equalizer using `createWidgetAnimator({ maxFps: 30 })`.
	 * - Organic multi-harmonic oscillation with exponential attack/release damping
	 * - Harmonizes with live album art accent color
	 * - Settles cleanly to a minimal resting state and sleeps at 0.0% CPU when paused
	 */
	import { prefersReducedMotion } from 'svelte/motion';
	import { createWidgetAnimator, setup } from 'svelte-gjs';
	import { hexToRgb } from 'svelte-gjs/theme';
	import { themeService } from '../services/theme.svelte.ts';
	import type { CairoContextLike, GtkDrawingAreaLike } from '../lib/gtk-types.js';

	let {
		playing = false,
		accentRgb = [0.66, 0.78, 0.89] as [number, number, number]
	}: {
		playing?: boolean;
		accentRgb?: [number, number, number];
	} = $props();

	let area: GtkDrawingAreaLike | null = null;
	let phase = 0;
	const levels = [0.22, 0.22, 0.22, 0.22];
	// Sub-Nyquist gentle harmonic frequencies (<11% of 8fps Nyquist -> zero aliasing/jitter, silky breathing motion)
	const FREQS = [1.7, 2.3, 2.0, 2.7];
	const OFFSETS = [0.0, 1.55, 3.05, 4.45];

	const animator = createWidgetAnimator(
		(dt) => {
			if (prefersReducedMotion.current) {
				const target = playing ? [0.42, 0.78, 0.56, 0.86] : [0.22, 0.22, 0.22, 0.22];
				for (let i = 0; i < levels.length; i++) levels[i] = target[i];
				return false;
			}
			let settled = true;
			const alpha = 1 - Math.exp(-dt * 7);
			if (playing) {
				phase += dt;
				for (let i = 0; i < levels.length; i++) {
					const wave =
						0.52 +
						0.28 * Math.sin(phase * FREQS[i] + OFFSETS[i]) +
						0.12 * Math.sin(phase * (FREQS[i] * 0.55) + OFFSETS[i] * 1.3);
					const target = Math.max(0.24, Math.min(0.94, wave));
					levels[i] += (target - levels[i]) * alpha;
				}
				settled = false;
			} else {
				const rest = 0.22;
				for (let i = 0; i < levels.length; i++) {
					const diff = rest - levels[i];
					if (Math.abs(diff) > 0.008) {
						levels[i] += diff * alpha;
						settled = false;
					} else {
						levels[i] = rest;
					}
				}
			}
			return !settled;
		},
		{ maxFps: 6, maxDt: 0.18 }
	);

	function roundedBar(cr: CairoContextLike, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function draw(_w: GtkDrawingAreaLike, cr: CairoContextLike, width: number, height: number) {
		const count = levels.length;
		const gap = 1.8;
		const barW = Math.max(2, (width - gap * (count - 1)) / count);
		const maxH = Math.max(4, height - 2);
		const pal = themeService.config.palette;
		const rgb = hexToRgb(themeService.isLight ? pal.primary : pal.secondary);
		const ar = rgb.r / 255;
		const ag = rgb.g / 255;
		const ab = rgb.b / 255;

		for (let i = 0; i < count; i++) {
			const h = Math.max(2.6, maxH * levels[i]);
			const x = i * (barW + gap);
			const y = (height - h) / 2;

			const t = i / (count - 1);
			const r = Math.min(1, ar * (0.88 + t * 0.18));
			const g = Math.min(1, ag * (0.88 + t * 0.18));
			const b = Math.min(1, ab * (0.88 + t * 0.18));
			const a = playing ? 0.92 : 0.48;

			roundedBar(cr, x, y, barW, h, barW / 2);
			cr.setSourceRGBA(r, g, b, a);
			cr.fill();
		}
	}

	const attachDraw = setup((widget: GtkDrawingAreaLike) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const dispose = animator.attach(widget);
		animator.wake();
		return () => {
			dispose();
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void playing;
		void accentRgb;
		void themeService.activeStyle;
		void themeService.config;
		animator.wake();
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachDraw}
	width-request={16}
	height-request={14}
	valign="center"
/>
