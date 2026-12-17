<script lang="ts">
	/**
	 * Accessible Spring-Physics Circular Progress Gauge (`src/ui/RadialGauge.svelte`).
	 *
	 * - Uses ESM `import Cairo from 'cairo'` and `isReducedMotion()` from `#gtk`.
	 * - Samples foreground/track/accent colors via `sampleWidgetPalette(widget)` for crisp
	 *   rendering across dark glass, `paper` light theme, and `high-contrast` AAA.
	 * - Exposes `accessible-role="meter"`, `aria-label`, `aria-valuenow`, `aria-valuemin`,
	 *   `aria-valuemax`, and `aria-valuetext` for Orca / AT-SPI2.
	 * - Sleeps at 0.0% CPU once settled.
	 */
	import Cairo from 'cairo';
	import { desktopStyle, getGI, isReducedMotion, setup, SignalScope } from '#gtk';
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';

	let {
		value = 0,
		label = '',
		sublabel = '',
		size = 76,
		color,
		triggerKey = 0
	}: {
		value: number;
		label?: string;
		sublabel?: string;
		size?: number;
		color?: Rgb01;
		triggerKey?: number;
	} = $props();

	let area: any = null;
	let displayVal = 0;
	let vel = 0;
	let tickId: number | null = null;
	let lastUs = 0;
	let lastTrigger = -1;

	const clampedValue = $derived(Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0)));
	const ariaLabelText = $derived(label ? `${label} gauge` : 'Progress gauge');
	const ariaValueText = $derived(
		sublabel ? `${Math.round(clampedValue)}%, ${sublabel}` : `${Math.round(clampedValue)}%`
	);

	function draw(widget: any, cr: any, width: number, height: number) {
		const cx = width / 2;
		const cy = height / 2;
		const stroke = Math.max(5.5, size * 0.085);
		const rad = Math.max(4, Math.min(width, height) / 2 - stroke - 2);
		const startAngle = -Math.PI / 2;
		const clamped = Math.max(0, Math.min(100, displayVal));
		const endAngle = startAngle + (Math.PI * 2 * clamped) / 100;

		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const [ar, ag, ab] = pal.highContrast ? pal.primary : (color ?? pal.secondary);

		// Track ring
		cr.save();
		cr.arc(cx, cy, rad, 0, Math.PI * 2);
		cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.28 : pal.isLight ? 0.14 : 0.1);
		cr.setLineWidth(stroke);
		cr.stroke();
		cr.restore();

		const shapeCap = desktopStyle.getToken<string>('shape.cap', 'round');
		const glowAmt = desktopStyle.getToken<number>('material.glow', 0.25);
		const monoFont = desktopStyle.getToken<string>('typography.mono', 'Adwaita Mono');
		const cairoCap = shapeCap === 'butt' ? 0 : shapeCap === 'square' ? 2 : 1;

		// Active arc + subtle outer glow
		if (clamped > 0.5) {
			cr.save();
			cr.setLineCap(cairoCap);
			if (glowAmt > 0.05) {
				cr.arc(cx, cy, rad, startAngle, endAngle);
				cr.setSourceRGBA(ar, ag, ab, pal.highContrast ? 0.34 : Math.min(0.28, glowAmt * 0.75));
				cr.setLineWidth(stroke + 5);
				cr.stroke();
			}

			cr.arc(cx, cy, rad, startAngle, endAngle);
			try {
				const grad = new Cairo.LinearGradient(cx - rad, cy - rad, cx + rad, cy + rad);
				grad.addColorStopRGBA(0, ar, ag, ab, 0.92);
				grad.addColorStopRGBA(1, Math.min(1, ar * 1.1), Math.min(1, ag * 1.1), Math.min(1, ab * 1.1), 1.0);
				cr.setSource(grad);
			} catch {
				cr.setSourceRGBA(ar, ag, ab, 0.96);
			}
			cr.setLineWidth(stroke);
			cr.stroke();

			// Crisp tip highlight (only when rounded cap)
			if (cairoCap === 1) {
				const tx = cx + Math.cos(endAngle) * rad;
				const ty = cy + Math.sin(endAngle) * rad;
				cr.newSubPath();
				cr.arc(tx, ty, stroke * 0.34, 0, Math.PI * 2);
				if (pal.highContrast) {
					cr.setSourceRGBA(0, 0, 0, 0.95);
				} else {
					cr.setSourceRGBA(pal.isLight ? 1 : fgR, pal.isLight ? 1 : fgG, pal.isLight ? 1 : fgB, 0.9);
				}
				cr.fill();
			}
			cr.restore();
		}

		// Centered value text
		cr.save();
		cr.selectFontFace(monoFont, 0, 1);
		const mainText = `${Math.round(clamped)}%`;
		const fontSize = size * 0.22;
		cr.setFontSize(fontSize);
		const ext = cr.textExtents(mainText);
		cr.setSourceRGBA(fgR, fgG, fgB, 0.96);
		cr.moveTo(cx - ext.width / 2 - ext.xBearing, cy + (label ? -1 : ext.height / 2));
		cr.showText(mainText);

		if (label) {
			cr.selectFontFace(monoFont, 0, 0);
			cr.setFontSize(size * 0.135);
			const lext = cr.textExtents(label);
			cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.94 : 0.76);
			cr.moveTo(cx - lext.width / 2 - lext.xBearing, cy + fontSize * 0.72);
			cr.showText(label);
		}
		if (sublabel) {
			cr.setFontSize(size * 0.11);
			const sext = cr.textExtents(sublabel);
			cr.setSourceRGBA(ar, ag, ab, 0.96);
			cr.moveTo(cx - sext.width / 2 - sext.xBearing, cy + fontSize * 1.28);
			cr.showText(sublabel);
		}
		cr.restore();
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

	function wakeSpring() {
		if (!area) return;
		const unmapped = typeof area.get_mapped === 'function' && !area.get_mapped();
		if (isReducedMotion() || unmapped) {
			stopTick();
			displayVal = clampedValue;
			vel = 0;
			if (!unmapped) area.queue_draw?.();
			return;
		}
		if (tickId !== null || typeof area.add_tick_callback !== 'function') return;
		const GLib = getGI('GLib', '2.0');
		lastUs = 0;

		tickId = area.add_tick_callback((w: any, clock: any) => {
			if (isReducedMotion()) {
				displayVal = clampedValue;
				vel = 0;
				w.queue_draw?.();
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs = clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? Date.now() * 1000);
			const dt = lastUs === 0 ? 0.016 : Math.min(0.05, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;

			const target = clampedValue;
			const f = -210 * (displayVal - target) - 18.5 * vel;
			vel += f * dt;
			displayVal += vel * dt;

			const settled = Math.abs(displayVal - target) < 0.12 && Math.abs(vel) < 0.8;
			if (settled) {
				displayVal = target;
				vel = 0;
			}
			w.queue_draw?.();
			if (settled) {
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	let pendingDraw = false;

	const attachDraw = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => {
			if (Math.abs(displayVal - clampedValue) > 0.12) {
				wakeSpring();
			} else if (pendingDraw) {
				pendingDraw = false;
				widget.queue_draw?.();
			}
		});
		scope.connect(widget, 'unmap', stopTick);
		wakeSpring();
		return () => {
			stopTick();
			scope.dispose();
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		const tk = triggerKey;
		void clampedValue;
		void color;
		void desktopStyle.themeRevision;
		if (tk !== lastTrigger) {
			lastTrigger = tk;
			if (!isReducedMotion()) {
				displayVal = 0;
				vel = 0;
			} else {
				displayVal = clampedValue;
			}
		}
		const w = area;
		if (!w) return;
		if (typeof w.get_mapped === 'function' && !w.get_mapped()) {
			pendingDraw = true;
			wakeSpring();
			return;
		}
		pendingDraw = false;
		wakeSpring();
		if (tickId === null) w.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachDraw}
	accessible-role="meter"
	aria-label={ariaLabelText}
	aria-valuenow={Math.round(clampedValue)}
	aria-valuemin={0}
	aria-valuemax={100}
	aria-valuetext={ariaValueText}
	width-request={size}
	height-request={size}
	valign="center"
	halign="center"
/>
