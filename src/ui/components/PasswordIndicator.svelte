<script lang="ts">
	/**
	 * Accessible Material 3 Expressive Password Shapes (`src/ui/PasswordIndicator.svelte`).
	 *
	 * - Uses ESM `import Cairo from 'cairo'` and `isReducedMotion()` from `#gtk`.
	 * - Theme-adaptive accent colors sampled from GTK4 widget styles (zero service coupling!).
	 * - Exposes `aria-label` and `aria-valuenow` reflecting entered character count.
	 */
	import Cairo from 'cairo';
	import { createWidgetAnimator, isReducedMotion, scaleSpringDt } from '../lib/motion.ts';
	import { setup } from '../lib/surface.ts';
	import { desktopStyle } from '../lib/theme.ts';
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';

	let {
		count = 0,
		visible = true,
		radius = 5.6,
		step = 17,
		label = 'Password length indicator',
		accentRgb
	}: {
		count: number;
		visible?: boolean;
		radius?: number;
		step?: number;
		label?: string;
		accentRgb?: Rgb01;
	} = $props();

	let area: any = null;
	let scales: number[] = [];
	let vels: number[] = [];

	const safeCount = $derived(Math.max(0, Math.floor(Number.isFinite(count) ? count : 0)));
	const valueText = $derived(
		safeCount === 0
			? 'Empty'
			: safeCount === 1
				? '1 character entered'
				: `${safeCount} characters entered`
	);

	const animator = createWidgetAnimator(
		(dt) => {
			if (isReducedMotion()) {
				for (let i = 0; i < scales.length; i++) {
					scales[i] = 1;
					vels[i] = 0;
				}
				return false;
			}
			const sdt = scaleSpringDt(dt);
			let moving = false;
			for (let i = 0; i < scales.length; i++) {
				const f = -320 * (scales[i] - 1) - 22 * vels[i];
				vels[i] += f * sdt;
				scales[i] += vels[i] * sdt;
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

	function drawClover(cr: any, r: number) {
		const d = r * 0.48;
		const pr = r * 0.58;
		for (let i = 0; i < 4; i++) {
			const a = (i * Math.PI) / 2 + Math.PI / 4;
			cr.newSubPath();
			cr.arc(Math.cos(a) * d, Math.sin(a) * d, pr, 0, Math.PI * 2);
		}
		cr.fill();
	}

	function drawSoftDiamond(cr: any, r: number) {
		cr.save();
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

	function drawSparkle(cr: any, r: number) {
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

	function drawRoundedTri(cr: any, r: number) {
		const d = r * 0.45;
		const pr = r * 0.62;
		for (let i = 0; i < 3; i++) {
			const a = -Math.PI / 2 + (i * Math.PI * 2) / 3;
			cr.newSubPath();
			cr.arc(Math.cos(a) * d, Math.sin(a) * d + r * 0.08, pr, 0, Math.PI * 2);
		}
		cr.fill();
	}

	function drawPill(cr: any, r: number) {
		cr.newSubPath();
		cr.arc(0, 0, r * 0.86, 0, Math.PI * 2);
		cr.fill();
	}

	function drawSoftHex(cr: any, r: number) {
		const d = r * 0.42;
		const pr = r * 0.5;
		for (let i = 0; i < 6; i++) {
			const a = (i * Math.PI) / 3;
			cr.newSubPath();
			cr.arc(Math.cos(a) * d, Math.sin(a) * d, pr, 0, Math.PI * 2);
		}
		cr.fill();
	}

	function draw(widget: any, cr: any, width: number, height: number) {
		if (!visible || safeCount <= 0) return;

		const pal = sampleWidgetPalette(widget);
		const [r1, g1, b1] = accentRgb ?? pal.secondary;
		const [r2, g2, b2] = accentRgb ?? pal.primary;

		const padLeft = 10;
		const maxVisible = Math.max(1, Math.floor((width - padLeft - 10) / step));
		const startIdx = Math.max(0, safeCount - maxVisible);
		const cy = height / 2;

		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'expressive');
		const motionFeel = desktopStyle.getToken<string>('motion.feel', 'smooth');
		const useSharpSquares = corner === 'sharp' || corner === 'crisp';
		const useExpressiveShapes = !useSharpSquares && indicatorForm !== 'plain';
		const instantScale = isReducedMotion() || motionFeel === 'instant';

		for (let i = startIdx; i < safeCount; i++) {
			const visPos = i - startIdx;
			const cx = padLeft + visPos * step + radius;
			const sc = instantScale ? 1 : Math.max(0.15, scales[i] ?? 1);
			const kind = i % 6;

			const mix = useSharpSquares ? 0 : (i % 3) * 0.18;
			const crR = r1 * (1 - mix) + Math.min(1, r2 * 1.18) * mix;
			const crG = g1 * (1 - mix) + Math.min(1, g2 * 1.18) * mix;
			const crB = b1 * (1 - mix) + Math.min(1, b2 * 1.18) * mix;

			cr.save();
			cr.translate(cx, cy);
			cr.scale(sc, sc);
			try {
				const grad = new Cairo.LinearGradient(-radius, -radius, radius, radius);
				grad.addColorStopRGBA(0, crR, crG, crB, 0.98);
				grad.addColorStopRGBA(1, Math.min(1, crR * 1.1), Math.min(1, crG * 1.1), Math.min(1, crB * 1.1), 0.92);
				cr.setSource(grad);
			} catch {
				cr.setSourceRGBA(crR, crG, crB, 0.96);
			}

			if (useSharpSquares) {
				const sz = radius * 1.5;
				cr.rectangle(-sz / 2, -sz / 2, sz, sz);
				cr.fill();
			} else if (useExpressiveShapes) {
				if (kind === 0) drawClover(cr, radius);
				else if (kind === 1) drawSoftDiamond(cr, radius);
				else if (kind === 2) drawPill(cr, radius);
				else if (kind === 3) drawSparkle(cr, radius);
				else if (kind === 4) drawRoundedTri(cr, radius);
				else drawSoftHex(cr, radius);
			} else {
				drawPill(cr, radius);
			}

			cr.restore();
		}
	}

	const attachDraw = setup((widget: any) => {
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
		const n = safeCount;
		if (n > scales.length) {
			const reduced = isReducedMotion();
			while (scales.length < n) {
				scales.push(reduced ? 1 : 0.2);
				vels.push(reduced ? 0 : 4.5);
			}
			if (!reduced) animator.wake();
		} else if (n < scales.length) {
			scales = scales.slice(0, n);
			vels = vels.slice(0, n);
		}
		void visible;
		void accentRgb;
		void desktopStyle.themeRevision;
		const w = area;
		if (w && (typeof w.get_mapped !== 'function' || w.get_mapped())) {
			w.queue_draw?.();
		}
	});
</script>

<drawingarea
	{@attach attachDraw}
	accessible-role="status"
	aria-label={label}
	aria-valuenow={safeCount}
	aria-valuemin={0}
	aria-valuetext={valueText}
	hexpand
	vexpand
	can-target={false}
/>
