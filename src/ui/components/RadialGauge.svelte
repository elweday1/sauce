<script lang="ts">
	/**
	 * Accessible Spring-Physics Hardware GPU Circular Progress Gauge (`src/ui/components/RadialGauge.svelte`).
	 *
	 * - Submits native GPU `GskPath` strokes, linear gradients, and Pango glyph-atlas text directly
	 *   via `<gsk-canvas>` (`vfunc_snapshot`), eliminating CPU Cairo rasterization.
	 * - Samples foreground/track/accent colors via `sampleWidgetPalette(widget)` for crisp
	 *   rendering across dark glass, `paper` light theme, and `high-contrast` AAA.
	 * - Sleeps at 0.0% CPU once settled.
	 */
	import { desktopStyle, getGI, isReducedMotion, setup, SignalScope } from '#gtk';
	import { sampleWidgetPalette, type Rgb01 } from '../lib/cairo-colors.ts';
	import {
		gskBuildArcPath,
		gskBuildCirclePath,
		gskCreateStroke,
		gskDrawText,
		gskFillSolid,
		gskRect,
		gskStrokeLinearGradient,
		gskStrokeSolid,
		setGskSnapshotFunc
	} from '../lib/gsk.ts';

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

	function snapshotDraw(widget: any, snapshot: any, width: number, height: number): void {
		if (!snapshot || width <= 4 || height <= 4) return;
		const cx = width * 0.5;
		const cy = height * 0.5;
		const stroke = Math.max(5.5, size * 0.085);
		const rad = Math.max(4, Math.min(width, height) * 0.5 - stroke - 2);
		const startAngle = -Math.PI * 0.5;
		const clamped = Math.max(0, Math.min(100, displayVal));
		const endAngle = startAngle + (Math.PI * 2 * clamped) / 100;

		const pal = sampleWidgetPalette(widget);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const accentRgb: Rgb01 = pal.highContrast ? pal.primary : (color ?? pal.secondary);

		// Track ring
		const trackPath = gskBuildCirclePath(cx, cy, rad);
		const trackStroke = gskCreateStroke(stroke);
		gskStrokeSolid(
			snapshot,
			trackPath,
			trackStroke,
			fgRgb,
			pal.highContrast ? 0.28 : pal.isLight ? 0.14 : 0.1
		);

		const shapeCapToken = desktopStyle.getToken<string>('shape.cap', 'round');
		const lineCap = shapeCapToken === 'butt' ? 'butt' : shapeCapToken === 'square' ? 'square' : 'round';
		const glowAmt = desktopStyle.getToken<number>('material.glow', 0.25);
		const monoFont = desktopStyle.getToken<string>('typography.mono', 'Adwaita Mono');

		// Active arc + subtle outer glow
		if (clamped > 0.5) {
			const arcPath = gskBuildArcPath(cx, cy, rad, startAngle, endAngle);
			if (arcPath) {
				if (glowAmt > 0.05) {
					const glowStroke = gskCreateStroke(stroke + 5, { cap: lineCap, join: 'round' });
					gskStrokeSolid(
						snapshot,
						arcPath,
						glowStroke,
						accentRgb,
						pal.highContrast ? 0.34 : Math.min(0.28, glowAmt * 0.75)
					);
				}

				const arcStroke = gskCreateStroke(stroke, { cap: lineCap, join: 'round' });
				const bounds = gskRect(0, 0, width, height);
				const lightAccent: Rgb01 = [
					Math.min(1, accentRgb[0] * 1.1),
					Math.min(1, accentRgb[1] * 1.1),
					Math.min(1, accentRgb[2] * 1.1)
				];
				if (bounds) {
					gskStrokeLinearGradient(
						snapshot,
						arcPath,
						arcStroke,
						cx - rad,
						cy - rad,
						cx + rad,
						cy + rad,
						[
							{ offset: 0, rgb: accentRgb, alpha: 0.92 },
							{ offset: 1, rgb: lightAccent, alpha: 1.0 }
						],
						bounds
					);
				} else {
					gskStrokeSolid(snapshot, arcPath, arcStroke, accentRgb, 0.96);
				}
			}

			// Crisp tip highlight (only when rounded cap and partial arc)
			if (lineCap === 'round' && clamped < 99.5) {
				const tx = cx + Math.cos(endAngle) * rad;
				const ty = cy + Math.sin(endAngle) * rad;
				const tipPath = gskBuildCirclePath(tx, ty, stroke * 0.34);
				const tipRgb: Rgb01 = pal.highContrast
					? [0, 0, 0]
					: pal.isLight
						? [1, 1, 1]
						: fgRgb;
				gskFillSolid(snapshot, tipPath, tipRgb, pal.highContrast ? 0.95 : 0.9);
			}
		}

		// Centered value, label, and optional sublabel text
		const mainText = `${Math.round(clamped)}%`;
		const mainPx = size * 0.24;
		gskDrawText(widget, snapshot, mainText, cx, cy - (label ? mainPx * 0.72 : mainPx * 0.52), {
			family: monoFont,
			weight: 'bold',
			sizePx: mainPx,
			rgb: fgRgb,
			alpha: 0.96,
			align: 'center'
		});

		if (label) {
			const labelPx = size * 0.14;
			gskDrawText(widget, snapshot, label, cx, cy + mainPx * 0.12, {
				family: monoFont,
				weight: 'normal',
				sizePx: labelPx,
				rgb: fgRgb,
				alpha: pal.highContrast ? 0.94 : 0.76,
				align: 'center'
			});
		}

		if (sublabel) {
			const subPx = size * 0.12;
			gskDrawText(widget, snapshot, sublabel, cx, cy + mainPx * 0.72, {
				family: monoFont,
				weight: 'normal',
				sizePx: subPx,
				rgb: accentRgb,
				alpha: 0.96,
				align: 'center'
			});
		}
	}

	function stopTick(): void {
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

	function wakeSpring(): void {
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
		setGskSnapshotFunc(widget, snapshotDraw);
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
			setGskSnapshotFunc(widget, null);
			if (area === widget) area = null;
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

<gsk-canvas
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
