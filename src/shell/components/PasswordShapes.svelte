<script lang="ts">
	/**
	 * Material 3 Expressive Password Shapes (`PasswordShapes.svelte`).
	 *
	 * Replaces monotonous `•••` bullets with playful, spring-animated Material 3 geometric
	 * tokens (4-petal clover, soft diamond, plump circle, 4-point sparkle, rounded triangle,
	 * soft hexagon) rendered cleanly in Cairo while keeping a native GTK `<entry>` underneath
	 * for 100% native keyboard, paste, Caps Lock, and PAM compatibility.
	 */
	import { prefersReducedMotion } from 'svelte/motion';
	import { createWidgetAnimator, setup } from 'svelte-gjs';
	import { themeService } from '../../services/theme.svelte.ts';
	import type { CairoContextLike, GtkDrawingAreaLike } from '../../lib/gtk-types.js';

	let {
		count = 0,
		visible = true,
		radius = 5.1,
		step = 16
	}: {
		count: number;
		visible?: boolean;
		radius?: number;
		step?: number;
	} = $props();

	function hexToRgb01(hex: string): [number, number, number] {
		const clean = hex.replace('#', '');
		if (clean.length !== 6) return [0.73, 0.82, 0.9];
		return [
			parseInt(clean.slice(0, 2), 16) / 255,
			parseInt(clean.slice(2, 4), 16) / 255,
			parseInt(clean.slice(4, 6), 16) / 255
		];
	}

	let area: GtkDrawingAreaLike | null = null;
	// Per-glyph pop-in scale progress (0 -> 1 with spring overshoot)
	let scales: number[] = [];
	let vels: number[] = [];

	const animator = createWidgetAnimator(
		(dt) => {
			if (prefersReducedMotion.current) {
				for (let i = 0; i < scales.length; i++) {
					scales[i] = 1;
					vels[i] = 0;
				}
				return false;
			}
			let moving = false;
			for (let i = 0; i < scales.length; i++) {
				const f = -320 * (scales[i] - 1) - 22 * vels[i];
				vels[i] += f * dt;
				scales[i] += vels[i] * dt;
				if (Math.abs(scales[i] - 1) > 0.008 || Math.abs(vels[i]) > 0.02) {
					moving = true;
				} else {
					scales[i] = 1;
					vels[i] = 0;
				}
			}
			return moving;
		},
		{ maxFps: 60, maxDt: 0.04 }
	);

	function drawClover(cr: CairoContextLike, r: number) {
		// 4-petal Material 3 Expressive scalloped flower
		const d = r * 0.48;
		const pr = r * 0.58;
		for (let i = 0; i < 4; i++) {
			const a = (i * Math.PI) / 2 + Math.PI / 4;
			cr.newSubPath();
			cr.arc(Math.cos(a) * d, Math.sin(a) * d, pr, 0, Math.PI * 2);
		}
		cr.fill();
	}

	function drawSoftDiamond(cr: CairoContextLike, r: number) {
		// 4-corner plump rounded diamond
		cr.save();
		cr.scale(1, 1);
		const pts = [
			[0, -r * 1.04],
			[r * 1.04, 0],
			[0, r * 1.04],
			[-r * 1.04, 0]
		];
		cr.newSubPath();
		for (let i = 0; i < 4; i++) {
			const prev = pts[(i + 3) % 4];
			const cur = pts[i];
			const next = pts[(i + 1) % 4];
			const sx = cur[0] + (prev[0] - cur[0]) * 0.34;
			const sy = cur[1] + (prev[1] - cur[1]) * 0.34;
			const ex = cur[0] + (next[0] - cur[0]) * 0.34;
			const ey = cur[1] + (next[1] - cur[1]) * 0.34;
			if (i === 0) cr.moveTo(sx, sy);
			else cr.lineTo(sx, sy);
			cr.lineTo(cur[0] * 0.88, cur[1] * 0.88);
			cr.lineTo(ex, ey);
		}
		cr.closePath();
		cr.fill();
		cr.restore();
	}

	function drawSparkle(cr: CairoContextLike, r: number) {
		// Cute 4-point Material 3 star / cookie
		const outer = r * 1.12;
		const inner = r * 0.44;
		cr.newSubPath();
		for (let i = 0; i < 8; i++) {
			const a = (i * Math.PI) / 4;
			const rad = i % 2 === 0 ? outer : inner;
			const x = Math.cos(a) * rad;
			const y = Math.sin(a) * rad;
			if (i === 0) cr.moveTo(x, y);
			else cr.lineTo(x, y);
		}
		cr.closePath();
		cr.fill();
	}

	function drawRoundedTri(cr: CairoContextLike, r: number) {
		// Soft rounded 3-lobe clover triangle
		const d = r * 0.45;
		const pr = r * 0.62;
		for (let i = 0; i < 3; i++) {
			const a = -Math.PI / 2 + (i * Math.PI * 2) / 3;
			cr.newSubPath();
			cr.arc(Math.cos(a) * d, Math.sin(a) * d + r * 0.08, pr, 0, Math.PI * 2);
		}
		cr.fill();
	}

	function drawPill(cr: CairoContextLike, r: number) {
		cr.newSubPath();
		cr.arc(0, 0, r * 0.86, 0, Math.PI * 2);
		cr.fill();
	}

	function drawSoftHex(cr: CairoContextLike, r: number) {
		// Plump 6-lobe Material 3 sunny/hexagon token
		const d = r * 0.42;
		const pr = r * 0.5;
		for (let i = 0; i < 6; i++) {
			const a = (i * Math.PI) / 3;
			cr.newSubPath();
			cr.arc(Math.cos(a) * d, Math.sin(a) * d, pr, 0, Math.PI * 2);
		}
		cr.fill();
	}

	function draw(_w: GtkDrawingAreaLike, cr: CairoContextLike, width: number, height: number) {
		if (!visible || count <= 0) return;

		const palette = themeService.config.palette;
		const [r1, g1, b1] = hexToRgb01(palette.secondary);
		const [r2, g2, b2] = hexToRgb01(palette.primary);

		const padLeft = 10;
		const maxVisible = Math.max(1, Math.floor((width - padLeft - 10) / step));
		const startIdx = Math.max(0, count - maxVisible);
		const cy = height / 2;

		for (let i = startIdx; i < count; i++) {
			const visPos = i - startIdx;
			const cx = padLeft + visPos * step + radius;
			const sc = Math.max(0.15, scales[i] ?? 1);
			const kind = i % 6;

			// Alternate softly between crisp secondary & bright primary tints
			const mix = (i % 3) * 0.18;
			const crR = r1 * (1 - mix) + Math.min(1, r2 * 1.25) * mix;
			const crG = g1 * (1 - mix) + Math.min(1, g2 * 1.25) * mix;
			const crB = b1 * (1 - mix) + Math.min(1, b2 * 1.25) * mix;

			cr.save();
			cr.translate(cx, cy);
			cr.scale(sc, sc);
			cr.setSourceRGBA(crR, crG, crB, 0.96);

			if (kind === 0) drawClover(cr, radius);
			else if (kind === 1) drawSoftDiamond(cr, radius);
			else if (kind === 2) drawPill(cr, radius);
			else if (kind === 3) drawSparkle(cr, radius);
			else if (kind === 4) drawRoundedTri(cr, radius);
			else drawSoftHex(cr, radius);

			cr.restore();
		}
	}

	const attachDraw = setup((widget: GtkDrawingAreaLike) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const dispose = animator.attach(widget);
		return () => {
			dispose();
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		const n = count;
		if (n > scales.length) {
			while (scales.length < n) {
				scales.push(0.2);
				vels.push(4.5);
			}
			animator.wake();
		} else if (n < scales.length) {
			scales = scales.slice(0, n);
			vels = vels.slice(0, n);
		}
		void visible;
		void themeService.config;
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachDraw}
	hexpand
	vexpand
	can-target={false}
/>
