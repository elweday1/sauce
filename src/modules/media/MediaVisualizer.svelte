<script lang="ts">
	/**
	 * Real-Spectrum & Power-Aware GPU Audio Equalizer (`src/modules/media/MediaVisualizer.svelte`).
	 *
	 * - Draws real multi-band spectrum amplitudes streamed from `cava` directly onto `<gsk-canvas>`
	 *   via `Gtk.Snapshot` / `Gsk.RoundedRect`.
	 * - Caches palette & theme tokens on map/style/theme changes (zero per-frame style queries).
	 * - Smooth fast-attack / fluid-release interpolation at native monitor VSync that automatically
	 *   settles to 0 Hz idle once bars converge or playback pauses / stops / enters reduced motion.
	 */
	import {
		clearGskSnapshotFunc,
		gskFillRoundedRect,
		sampleWidgetPalette,
		setGskSnapshotFunc,
		type Rgb01,
		type WidgetPalette
	} from '#ui';
	import { createWidgetAnimator, isReducedMotion } from '#ui/motion';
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
	let cachedPalette: WidgetPalette | null = null;
	let cachedIndicatorForm = 'continuous';
	let cachedCorner = 'rounded';
	let cachedFinish = 'glass';
	let cachedAllowContentTint = true;

	let targetLevels: number[] = [...REST_BARS];
	let displayLevels: number[] = [...REST_BARS];

	function refreshThemeCache(widget?: any): void {
		cachedIndicatorForm = desktopStyle.getToken<string>('indicator.form', 'continuous');
		cachedCorner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		cachedFinish = desktopStyle.getToken<string>('material.finish', 'glass');
		cachedAllowContentTint = desktopStyle.getToken<boolean>('emphasis.contentTint', true);
		const target = widget ?? area;
		if (target) {
			cachedPalette = sampleWidgetPalette(target);
		}
	}

	function resolveTargetLevels(): readonly number[] {
		if (!playing || paused) return REST_BARS;
		if (isReducedMotion()) return STATIC_PLAYING_BARS;
		if (levels && levels.length > 0) return levels;
		return STATIC_PLAYING_BARS;
	}

	function syncTargets(snap: boolean): boolean {
		const next = resolveTargetLevels();
		const count = Math.max(3, next.length || barCount || 6);
		if (targetLevels.length !== count) {
			targetLevels = new Array(count).fill(0.18);
		}
		if (displayLevels.length !== count) {
			displayLevels = new Array(count).fill(0.18);
		}
		let diff = false;
		for (let i = 0; i < count; i++) {
			const val = Math.max(0.16, Math.min(0.98, next[i] ?? 0.18));
			targetLevels[i] = val;
			if (snap) {
				displayLevels[i] = val;
			} else if (Math.abs(val - displayLevels[i]!) > 0.006) {
				diff = true;
			}
		}
		return diff;
	}

	const animator = createWidgetAnimator(
		(dt) => {
			if (!mapped || paused || isReducedMotion()) {
				syncTargets(true);
				return false;
			}
			const attack = 1 - Math.exp(-dt * 28);
			const release = 1 - Math.exp(-dt * 12);
			let moving = false;
			for (let i = 0; i < targetLevels.length; i++) {
				const tgt = targetLevels[i]!;
				const cur = displayLevels[i] ?? tgt;
				const delta = tgt - cur;
				if (Math.abs(delta) <= 0.006) {
					displayLevels[i] = tgt;
				} else {
					const k = delta > 0 ? attack : release;
					displayLevels[i] = cur + delta * k;
					moving = true;
				}
			}
			return moving;
		},
		{ maxFps: 0, maxDt: 0.05 }
	);

	function snapshotDraw(widget: any, snapshot: any, allocW: number, allocH: number): void {
		if (!snapshot || allocW <= 0 || allocH <= 0) return;

		const isSegmented = cachedIndicatorForm === 'segmented';
		const isHairline = !isSegmented && (cachedIndicatorForm === 'hairline' || cachedCorner === 'sharp');
		const isBars = !isSegmented && !isHairline && (cachedFinish === 'matte' || cachedCorner === 'crisp');

		const count = Math.max(3, displayLevels.length || barCount || 6);
		const isResting = !playing || paused;
		const gap = isHairline ? 2.4 : count >= 6 ? 1.8 : 2.0;
		const barW = isHairline ? 1.5 : Math.max(2.0, (allocW - gap * (count - 1)) / count);
		const totalW = barW * count + gap * (count - 1);
		const offsetX = Math.max(0, (allocW - totalW) / 2);
		const maxH = Math.max(4, allocH - 2);
		const pal = cachedPalette ?? (cachedPalette = sampleWidgetPalette(widget));
		const usePrimary = pal.highContrast || pal.isLight || isSegmented || isHairline || isBars;
		const [ar, ag, ab] = pal.highContrast
			? pal.primary
			: ((cachedAllowContentTint ? accentRgb : undefined) ??
				(usePrimary ? pal.primary : pal.secondary));
		const baseRgb: Rgb01 = [ar, ag, ab];
		const a = playing && !paused ? 0.96 : 0.45;

		for (let i = 0; i < count; i++) {
			const fallbackLvl = isResting
				? 0.18
				: STATIC_PLAYING_BARS[i % STATIC_PLAYING_BARS.length]!;
			const lvl = Math.max(0.16, Math.min(0.98, displayLevels[i] ?? fallbackLvl));
			const h = Math.max(2.4, maxH * lvl);
			const x = offsetX + i * (barW + gap);
			const t = count > 1 ? i / (count - 1) : 0.5;
			const r = Math.min(1, ar * (0.88 + t * 0.18));
			const g = Math.min(1, ag * (0.88 + t * 0.18));
			const b = Math.min(1, ab * (0.88 + t * 0.18));

			if (isSegmented) {
				const segH = 2.2;
				const segGap = 1.3;
				const maxSegs = Math.max(2, Math.floor((allocH - 1) / (segH + segGap)));
				const litSegs = Math.max(1, Math.round(lvl * maxSegs));
				for (let s = 0; s < litSegs; s++) {
					const sy = allocH - 1 - (s + 1) * segH - s * segGap;
					gskFillRoundedRect(snapshot, x, sy, barW, segH, 0, baseRgb, a);
				}
			} else if (isHairline) {
				const y = allocH - 1 - h;
				gskFillRoundedRect(snapshot, x, y, barW, h, 0, baseRgb, a);
			} else if (isBars) {
				const y = allocH - 1 - h;
				gskFillRoundedRect(snapshot, x, y, barW, h, 1.0, baseRgb, a);
			} else {
				const y = (allocH - h) / 2;
				gskFillRoundedRect(snapshot, x, y, barW, h, barW / 2, [r, g, b], a);
			}
		}
	}

	const attachDraw = setup((widget: any) => {
		area = widget;
		setGskSnapshotFunc(widget, snapshotDraw);
		const disposeAnim = animator.attach(widget);
		const scope = new SignalScope();
		refreshThemeCache(widget);
		mapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		syncTargets(isReducedMotion() || paused || !playing);

		scope.connect(widget, 'map', () => {
			mapped = true;
			refreshThemeCache(widget);
			const needsAnim = syncTargets(isReducedMotion() || paused);
			if (needsAnim) animator.wake();
			widget.queue_draw?.();
		});
		scope.connect(widget, 'unmap', () => {
			mapped = false;
			animator.stop();
		});
		scope.connect(widget, 'style-updated', () => {
			refreshThemeCache(widget);
			if (mapped) widget.queue_draw?.();
		});

		return () => {
			scope.dispose();
			disposeAnim();
			mapped = false;
			cachedPalette = null;
			clearGskSnapshotFunc(widget);
			if (area === widget) area = null;
		};
	});

	$effect(() => {
		void playing;
		void paused;
		void levels;
		void barCount;
		void accentRgb;
		void desktopStyle.themeRevision;
		refreshThemeCache();
		if (!mapped || !area) return;
		if (typeof area.get_mapped === 'function' && !area.get_mapped()) return;
		const reduced = isReducedMotion() || paused;
		const needsAnim = syncTargets(reduced);
		if (needsAnim && !reduced) {
			animator.wake();
		} else {
			animator.stop();
			area.queue_draw?.();
		}
	});
</script>

<gsk-canvas
	{@attach attachDraw}
	accessible-role="presentation"
	width-request={width}
	height-request={height}
	valign="center"
/>
