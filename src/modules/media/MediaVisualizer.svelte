<script lang="ts">
	/**
	 * Real-Spectrum & Power-Aware Cairo Audio Equalizer (`src/ui/MediaVisualizer.svelte`).
	 *
	 * - Draws real multi-band spectrum amplitudes streamed from `cava` directly with ZERO
	 *   internal timer loops or fake sine waves.
	 * - Supports arbitrary bar counts (default 6 mono frequency bands from bass to treble).
	 * - Respects `desktopStyle.reducedMotion` (clean static bars at 0 Hz).
	 * - Theme-adaptive accent colors sampled from widget style context.
	 */
	import { sampleWidgetPalette, type Rgb01 } from '#ui';
	import { setup, SignalScope } from '#ui/surface';
	import { theme as desktopStyle } from '#ui/theme';

	const REST_BARS: readonly number[] = Object.freeze([0.18, 0.18, 0.18, 0.18, 0.18, 0.18]);
	const STATIC_PLAYING_BARS: readonly number[] = Object.freeze([
		0.42, 0.76, 0.92, 0.64, 0.82, 0.48
	]);

	let {
		playing = false,
		paused = false,
		levels,
		barCount = 6,
		width = 24,
		height = 15,
		accentRgb
	}: {
		playing?: boolean;
		paused?: boolean;
		/** Real normalized spectrum levels (`0..1`) streamed from CAVA. */
		levels?: readonly number[];
		barCount?: number;
		width?: number;
		height?: number;
		accentRgb?: Rgb01;
	} = $props();

	let area: any = null;
	let mapped = $state(false);

	function activeLevels(): readonly number[] {
		if (!playing || paused) return REST_BARS;
		if (desktopStyle.reducedMotion) return STATIC_PLAYING_BARS;
		if (levels && levels.length > 0) return levels;
		return STATIC_PLAYING_BARS;
	}

	function roundedBar(cr: any, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function draw(widget: any, cr: any, allocW: number, allocH: number) {
		const indicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const finish = desktopStyle.getToken<string>('material.finish', 'glass');
		const allowContentTint = desktopStyle.getToken<boolean>('emphasis.contentTint', true);

		const isSegmented = indicatorForm === 'segmented';
		const isHairline = !isSegmented && (indicatorForm === 'hairline' || corner === 'sharp');
		const isBars = !isSegmented && !isHairline && (finish === 'matte' || corner === 'crisp');

		const count = Math.max(3, levels?.length || barCount || 6);
		const vals = activeLevels();
		const isResting = !playing || paused;
		const gap = isHairline ? 2.4 : count >= 6 ? 1.8 : 2.0;
		const barW =
			isHairline
				? 1.5
				: Math.max(2.0, (allocW - gap * (count - 1)) / count);
		const totalW = barW * count + gap * (count - 1);
		const offsetX = Math.max(0, (allocW - totalW) / 2);
		const maxH = Math.max(4, allocH - 2);
		const pal = sampleWidgetPalette(widget);
		const usePrimary = pal.highContrast || pal.isLight || isSegmented || isHairline || isBars;
		const [ar, ag, ab] = pal.highContrast
			? pal.primary
			: ((allowContentTint ? accentRgb : undefined) ?? (usePrimary ? pal.primary : pal.secondary));
		const a = playing && !paused ? 0.96 : 0.45;

		for (let i = 0; i < count; i++) {
			const fallbackLvl = isResting
				? 0.18
				: STATIC_PLAYING_BARS[i % STATIC_PLAYING_BARS.length];
			const lvl = Math.max(0.16, Math.min(0.98, vals[i] ?? fallbackLvl));
			const h = Math.max(2.4, maxH * lvl);
			const x = offsetX + i * (barW + gap);
			const t = count > 1 ? i / (count - 1) : 0.5;
			const r = Math.min(1, ar * (0.88 + t * 0.18));
			const g = Math.min(1, ag * (0.88 + t * 0.18));
			const b = Math.min(1, ab * (0.88 + t * 0.18));

			if (isSegmented) {
				// Stacked discrete LED VU blocks (bottom-aligned, crisp corners)
				const segH = 2.2;
				const segGap = 1.3;
				const maxSegs = Math.max(2, Math.floor((allocH - 1) / (segH + segGap)));
				const litSegs = Math.max(1, Math.round(lvl * maxSegs));
				cr.setSourceRGBA(ar, ag, ab, a);
				for (let s = 0; s < litSegs; s++) {
					const sy = allocH - 1 - (s + 1) * segH - s * segGap;
					cr.rectangle(x, sy, barW, segH);
				}
				cr.fill();
			} else if (isHairline) {
				// Razor-thin 0px bottom-aligned spikes
				const y = allocH - 1 - h;
				cr.rectangle(x, y, barW, h);
				cr.setSourceRGBA(ar, ag, ab, a);
				cr.fill();
			} else if (isBars) {
				// Clean bottom-aligned slightly rounded bars
				const y = allocH - 1 - h;
				roundedBar(cr, x, y, barW, h, 1.0);
				cr.setSourceRGBA(ar, ag, ab, a);
				cr.fill();
			} else {
				// Centered capsules
				const y = (allocH - h) / 2;
				roundedBar(cr, x, y, barW, h, barW / 2);
				cr.setSourceRGBA(r, g, b, a);
				cr.fill();
			}
		}
	}

	const attachDraw = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const scope = new SignalScope();
		mapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => {
			mapped = true;
			widget.queue_draw?.();
		});
		scope.connect(widget, 'unmap', () => {
			mapped = false;
		});
		return () => {
			scope.dispose();
			mapped = false;
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void playing;
		void paused;
		void levels;
		void barCount;
		void accentRgb;
		void desktopStyle.themeRevision;
		if (!mapped || !area) return;
		if (typeof area.get_mapped === 'function' && !area.get_mapped()) return;
		area.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachDraw}
	accessible-role="presentation"
	width-request={width}
	height-request={height}
	valign="center"
/>
