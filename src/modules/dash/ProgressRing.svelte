<script lang="ts">
	/** Circular Cairo Progress Gauge (`src/modules/dash/ProgressRing.svelte`). */
	import { untrack, type Snippet } from 'svelte';
	import Cairo from 'cairo';
	import { isReducedMotion, onFrame } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette, type Rgb01 } from '#ui/theme';

	type RingTone = 'primary' | 'secondary' | 'warn' | 'good';
	let {
		value = 0, size = 168, strokeWidth = 10, active = false,
		tone = 'primary', label = 'Progress', children
	}: { value?: number; size?: number; strokeWidth?: number; active?: boolean; tone?: RingTone; label?: string; children?: Snippet } = $props();

	const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
	const clampedValue = $derived(clamp01(value));
	let area: any = null;
	let stopFrame: (() => void) | null = null;
	let displayVal = untrack(() => clamp01(value));
	let targetVal = displayVal;

	const stopAnim = (): void => { stopFrame?.(); stopFrame = null; };

	function kickAnim(nextTarget: number): void {
		targetVal = nextTarget;
		if (!area) { displayVal = nextTarget; return; }
		const unmapped = typeof area.get_mapped === 'function' && !area.get_mapped();
		if (isReducedMotion() || unmapped || Math.abs(targetVal - displayVal) < 0.0015) {
			stopAnim();
			displayVal = nextTarget;
			if (!unmapped) area.queue_draw?.();
			return;
		}
		if (stopFrame !== null) return;
		const wRef = area;
		stopFrame = onFrame(wRef, (dt) => {
			if (isReducedMotion() || (typeof wRef.get_mapped === 'function' && !wRef.get_mapped())) {
				displayVal = targetVal; wRef.queue_draw?.(); stopFrame = null; return false;
			}
			displayVal += (targetVal - displayVal) * (1 - Math.exp(-16 * Math.min(0.05, Math.max(0.001, dt))));
			const settled = Math.abs(targetVal - displayVal) < 0.0015;
			if (settled) { displayVal = targetVal; stopFrame = null; }
			wRef.queue_draw?.();
			return !settled;
		});
	}

	function drawRing(widget: any, cr: any, width: number, height: number): void {
		const cx = width * 0.5, cy = height * 0.5;
		const stroke = Math.max(3, Math.min(strokeWidth, Math.min(width, height) * 0.25));
		const rad = Math.max(4, Math.min(width, height) * 0.5 - stroke * 0.5 - 4);
		const v = clamp01(displayVal);
		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const toneMap: Record<RingTone, Rgb01> = { primary: pal.primary, secondary: pal.secondary, warn: pal.warning, good: pal.success };
		const [ar, ag, ab] = pal.highContrast && tone === 'secondary' ? pal.primary : toneMap[tone];

		cr.save();
		cr.arc(cx, cy, rad, 0, Math.PI * 2);
		cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.28 : pal.isLight ? 0.14 : 0.1);
		cr.setLineWidth(stroke);
		cr.stroke();
		if (v > 0.002) {
			const start = -Math.PI * 0.5, end = start + Math.PI * 2 * v;
			const shapeCap = desktopStyle.getToken<string>('shape.cap', 'round');
			const cap = shapeCap === 'butt' ? 0 : shapeCap === 'square' ? 2 : 1;
			const glowAmt = desktopStyle.getToken<number>('material.glow', 0.25);
			cr.setLineCap(cap);
			if (active || glowAmt > 0.05) {
				cr.arc(cx, cy, rad, start, end);
				cr.setSourceRGBA(ar, ag, ab, pal.highContrast ? 0.34 : active ? 0.24 : Math.min(0.18, glowAmt * 0.6));
				cr.setLineWidth(stroke + (active ? 6 : 4));
				cr.stroke();
			}
			cr.arc(cx, cy, rad, start, end);
			try {
				const grad = new Cairo.LinearGradient(cx - rad, cy - rad, cx + rad, cy + rad);
				grad.addColorStopRGBA(0, ar, ag, ab, 0.92);
				grad.addColorStopRGBA(1, Math.min(1, ar * 1.1), Math.min(1, ag * 1.1), Math.min(1, ab * 1.1), 1.0);
				cr.setSource(grad);
			} catch { cr.setSourceRGBA(ar, ag, ab, 0.96); }
			cr.setLineWidth(stroke);
			cr.stroke();
			if (cap === 1 && active && v > 0.01 && v < 0.998) {
				cr.newSubPath();
				cr.arc(cx + Math.cos(end) * rad, cy + Math.sin(end) * rad, stroke * 0.32, 0, Math.PI * 2);
				cr.setSourceRGBA(pal.isLight ? 1 : fgR, pal.isLight ? 1 : fgG, pal.isLight ? 1 : fgB, 0.92);
				cr.fill();
			}
		}
		cr.restore();
	}

	const attachDraw = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(drawRing);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => kickAnim(clampedValue));
		scope.connect(widget, 'unmap', stopAnim);
		if (widget.get_mapped?.()) widget.queue_draw?.();
		return () => { stopAnim(); scope.dispose(); widget.set_draw_func?.(null); if (area === widget) area = null; };
	});

	$effect(() => {
		const target = clampedValue;
		void active; void tone; void strokeWidth; void size; void desktopStyle.themeRevision;
		kickAnim(target); area?.queue_draw?.();
	});
</script>

<overlay class="dash-ring-root tone-{tone}" class:active width-request={size} height-request={size} halign="center" valign="center">
	<drawingarea class="dash-ring-canvas" {@attach attachDraw} accessible-role="meter" aria-label={label} aria-valuenow={Math.round(clampedValue * 100)} aria-valuemin={0} aria-valuemax={100} aria-valuetext={`${Math.round(clampedValue * 100)}%`} width-request={size} height-request={size} halign="center" valign="center" />
	{#if children}
		<box type="overlay" class="dash-ring-center" orientation="vertical" spacing={3} halign="center" valign="center">{@render children()}</box>
	{/if}
</overlay>
