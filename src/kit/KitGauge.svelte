<script lang="ts">
	/**
	 * VSync Spring-Physics Circular Telemetry Gauge (`src/kit/KitGauge.svelte`).
	 *
	 * Animates via `add_tick_callback` when `value` changes and sleeps at 0% idle CPU once settled.
	 */
	import { untrack } from 'svelte';
	import Cairo from 'cairo';
	import { setup, SignalScope } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette, type Rgb01 } from '#ui/theme';
	import {
		isReducedMotion,
		onFrame,
		scaleSpringDt,
		stepSpring,
		type SpringPhysics,
		type SpringState
	} from '#ui/motion';

	let {
		value = 0,
		label = '',
		sublabel = '',
		size = 84,
		color,
		reduceMotion = false
	}: {
		value: number;
		label?: string;
		sublabel?: string;
		size?: number;
		color?: Rgb01;
		reduceMotion?: boolean;
	} = $props();

	let area: any = null;
	let stopFrame: (() => void) | null = null;
	const initial = untrack(() => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0)));
	const springState: SpringState = { value: initial, velocity: 0 };
	let targetVal = initial;

	const PHYSICS: SpringPhysics = {
		stiffness: 220,
		damping: 22,
		posEps: 0.12,
		velEps: 0.4
	};

	const clampedTarget = $derived(Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0)));
	const instant = $derived(reduceMotion || isReducedMotion());

	function stopTick(): void {
		if (stopFrame) {
			stopFrame();
			stopFrame = null;
		}
	}

	function kickSpring(nextTarget: number): void {
		targetVal = nextTarget;
		if (!area) {
			springState.value = nextTarget;
			springState.velocity = 0;
			return;
		}
		if (instant || typeof area.add_tick_callback !== 'function' || !area.get_mapped?.()) {
			stopTick();
			springState.value = nextTarget;
			springState.velocity = 0;
			area.queue_draw?.();
			return;
		}
		if (stopFrame !== null) return;
		const wRef = area;
		stopFrame = onFrame(wRef, (dt) => {
			const moving = stepSpring(springState, targetVal, scaleSpringDt(dt), PHYSICS);
			wRef.queue_draw?.();
			if (!moving) {
				stopFrame = null;
				return false;
			}
			return true;
		});
	}

	$effect(() => {
		kickSpring(clampedTarget);
	});

	function drawGauge(widget: any, cr: any, width: number, height: number): void {
		const cx = width * 0.5;
		const cy = height * 0.5;
		const stroke = Math.max(5.5, size * 0.085);
		const rad = Math.max(6, Math.min(width, height) * 0.5 - stroke - 2);
		const startAngle = -Math.PI * 0.5;
		const v = Math.max(0, Math.min(100, springState.value));
		const endAngle = startAngle + (Math.PI * 2 * v) / 100;

		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const [ar, ag, ab] = pal.highContrast ? pal.primary : (color ?? pal.primary);
		const shapeCap = desktopStyle.getToken<string>('shape.cap', 'round');
		const glowAmt = desktopStyle.getToken<number>('material.glow', 0.35);
		const monoFont = desktopStyle.getToken<string>('typography.mono', 'JetBrains Mono');
		const cairoCap = shapeCap === 'butt' ? 0 : shapeCap === 'square' ? 2 : 1;

		// Track ring
		cr.save();
		cr.arc(cx, cy, rad, 0, Math.PI * 2);
		cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.14 : 0.12);
		cr.setLineWidth(stroke);
		cr.stroke();

		if (v > 0.5) {
			cr.setLineCap(cairoCap);
			if (glowAmt > 0.05) {
				cr.arc(cx, cy, rad, startAngle, endAngle);
				cr.setSourceRGBA(ar, ag, ab, Math.min(0.28, glowAmt * 0.65));
				cr.setLineWidth(stroke + 5);
				cr.stroke();
			}

			cr.arc(cx, cy, rad, startAngle, endAngle);
			const grad = new Cairo.LinearGradient(cx - rad, cy - rad, cx + rad, cy + rad);
			grad.addColorStopRGBA(0, ar, ag, ab, 0.94);
			grad.addColorStopRGBA(1, Math.min(1, ar * 0.7 + pal.secondary[0] * 0.3), Math.min(1, ag * 0.7 + pal.secondary[1] * 0.3), Math.min(1, ab * 0.7 + pal.secondary[2] * 0.3), 1.0);
			cr.setSource(grad);
			cr.setLineWidth(stroke);
			cr.stroke();
		}

		// Value & label text
		cr.selectFontFace(monoFont, 0, 1);
		const valText = `${Math.round(v)}%`;
		cr.setFontSize(size * 0.21);
		const ext = cr.textExtents(valText);
		cr.setSourceRGBA(fgR, fgG, fgB, 0.96);
		cr.moveTo(cx - ext.width * 0.5 - ext.xBearing, cy + (label ? -1 : ext.height * 0.5));
		cr.showText(valText);

		if (label) {
			cr.setFontSize(Math.max(9.5, size * 0.125));
			const lExt = cr.textExtents(label);
			cr.setSourceRGBA(fgR, fgG, fgB, 0.68);
			cr.moveTo(cx - lExt.width * 0.5 - lExt.xBearing, cy + size * 0.18);
			cr.showText(label);
		}
		cr.restore();
	}

	function attachCanvas() {
		return setup((w: any) => {
			area = w;
			const scope = new SignalScope();
			w.set_draw_func?.((widget: any, cr: any, width: number, height: number) => {
				drawGauge(widget, cr, width, height);
			});
			scope.connect(w, 'map', () => {
				if (Math.abs(springState.value - targetVal) > 0.15) kickSpring(targetVal);
				else w.queue_draw?.();
			});
			scope.connect(w, 'unmap', () => stopTick());
			scope.add(() => {
				stopTick();
				if (area === w) area = null;
			});
			return () => scope.dispose();
		});
	}
</script>

<box orientation="vertical" spacing={4} halign="center" valign="center">
	<drawingarea
		width-request={size}
		height-request={size}
		accessible-role="meter"
		aria-label={label ? `${label} gauge` : 'Gauge'}
		aria-valuenow={Math.round(clampedTarget)}
		aria-valuemin={0}
		aria-valuemax={100}
		{@attach attachCanvas()}
	/>
	{#if sublabel}
		<label label={sublabel} class="kit-mono kit-row-subtitle" xalign={0.5} />
	{/if}
</box>
