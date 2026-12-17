<script lang="ts">
	/** Hardware GPU Circular Progress Gauge (`src/modules/dash/ProgressRing.svelte`). */
	import { untrack, type Snippet } from 'svelte';
	import {
		gskBuildArcPath,
		gskBuildCirclePath,
		gskCreateStroke,
		gskFillSolid,
		gskRect,
		gskStrokeLinearGradient,
		gskStrokeSolid,
		setGskSnapshotFunc
	} from '#ui';
	import { isReducedMotion, onFrame } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette, type Rgb01 } from '#ui/theme';

	type RingTone = 'primary' | 'secondary' | 'warn' | 'good';
	let {
		value = 0,
		size = 168,
		strokeWidth = 10,
		active = false,
		tone = 'primary',
		label = 'Progress',
		children
	}: {
		value?: number;
		size?: number;
		strokeWidth?: number;
		active?: boolean;
		tone?: RingTone;
		label?: string;
		children?: Snippet;
	} = $props();

	const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
	const clampedValue = $derived(clamp01(value));
	let area: any = null;
	let stopFrame: (() => void) | null = null;
	let displayVal = untrack(() => clamp01(value));
	let targetVal = displayVal;

	const stopAnim = (): void => {
		stopFrame?.();
		stopFrame = null;
	};

	function kickAnim(nextTarget: number): void {
		targetVal = nextTarget;
		if (!area) {
			displayVal = nextTarget;
			return;
		}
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
				displayVal = targetVal;
				wRef.queue_draw?.();
				stopFrame = null;
				return false;
			}
			displayVal += (targetVal - displayVal) * (1 - Math.exp(-16 * Math.min(0.05, Math.max(0.001, dt))));
			const settled = Math.abs(targetVal - displayVal) < 0.0015;
			if (settled) {
				displayVal = targetVal;
				stopFrame = null;
			}
			wRef.queue_draw?.();
			return !settled;
		});
	}

	function drawRing(widget: any, snapshot: any, width: number, height: number): void {
		if (!snapshot || width <= 4 || height <= 4) return;
		const cx = width * 0.5;
		const cy = height * 0.5;
		const stroke = Math.max(3, Math.min(strokeWidth, Math.min(width, height) * 0.25));
		const rad = Math.max(4, Math.min(width, height) * 0.5 - stroke * 0.5 - 4);
		const v = clamp01(displayVal);
		const pal = sampleWidgetPalette(widget);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const toneMap: Record<RingTone, Rgb01> = {
			primary: pal.primary,
			secondary: pal.secondary,
			warn: pal.warning,
			good: pal.success
		};
		const accentRgb: Rgb01 = pal.highContrast && tone === 'secondary' ? pal.primary : toneMap[tone];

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

		if (v > 0.002) {
			const start = -Math.PI * 0.5;
			const end = start + Math.PI * 2 * v;
			const shapeCapToken = desktopStyle.getToken<string>('shape.cap', 'round');
			const cap = shapeCapToken === 'butt' ? 'butt' : shapeCapToken === 'square' ? 'square' : 'round';
			const glowAmt = desktopStyle.getToken<number>('material.glow', 0.25);

			const arcPath = gskBuildArcPath(cx, cy, rad, start, end);
			if (arcPath) {
				if (active || glowAmt > 0.05) {
					const glowStroke = gskCreateStroke(stroke + (active ? 6 : 4), { cap, join: 'round' });
					gskStrokeSolid(
						snapshot,
						arcPath,
						glowStroke,
						accentRgb,
						pal.highContrast ? 0.34 : active ? 0.24 : Math.min(0.18, glowAmt * 0.6)
					);
				}

				const arcStroke = gskCreateStroke(stroke, { cap, join: 'round' });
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

			if (cap === 'round' && active && v > 0.01 && v < 0.998) {
				const tx = cx + Math.cos(end) * rad;
				const ty = cy + Math.sin(end) * rad;
				gskFillSolid(
					snapshot,
					gskBuildCirclePath(tx, ty, stroke * 0.32),
					pal.isLight ? [1, 1, 1] : fgRgb,
					0.92
				);
			}
		}
	}

	const attachDraw = setup((widget: any) => {
		area = widget;
		setGskSnapshotFunc(widget, drawRing);
		const scope = new SignalScope();
		scope.connect(widget, 'map', () => kickAnim(clampedValue));
		scope.connect(widget, 'unmap', stopAnim);
		if (widget.get_mapped?.()) widget.queue_draw?.();
		return () => {
			stopAnim();
			scope.dispose();
			setGskSnapshotFunc(widget, null);
			if (area === widget) area = null;
		};
	});

	$effect(() => {
		const target = clampedValue;
		void active;
		void tone;
		void strokeWidth;
		void size;
		void desktopStyle.themeRevision;
		kickAnim(target);
		area?.queue_draw?.();
	});
</script>

<overlay
	class="dash-ring-root tone-{tone}"
	class:active
	width-request={size}
	height-request={size}
	halign="center"
	valign="center"
>
	<gsk-canvas
		class="dash-ring-canvas"
		{@attach attachDraw}
		accessible-role="meter"
		aria-label={label}
		aria-valuenow={Math.round(clampedValue * 100)}
		aria-valuemin={0}
		aria-valuemax={100}
		aria-valuetext={`${Math.round(clampedValue * 100)}%`}
		width-request={size}
		height-request={size}
		halign="center"
		valign="center"
	/>
	{#if children}
		<box
			type="overlay"
			class="dash-ring-center"
			orientation="vertical"
			spacing={3}
			halign="center"
			valign="center"
		>
			{@render children()}
		</box>
	{/if}
</overlay>
