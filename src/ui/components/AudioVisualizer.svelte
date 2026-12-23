<script lang="ts">
	/**
	 * Reusable GPU Audio Spectrum Visualizer (`src/ui/components/AudioVisualizer.svelte`).
	 *
	 * - Draws multi-band spectrum amplitudes directly onto `<gsk-canvas>` via `Gtk.Snapshot` /
	 *   `Gsk.RoundedRect` (zero Cairo per-frame uploads).
	 * - Inherits theme primitives dynamically: `indicator.form` (`segmented` / `hairline` /
	 *   `continuous`), `shape.corner` (`sharp` / `crisp` / `rounded`), `material.finish`
	 *   (`matte` / `glass`), `emphasis.contentTint`, `themeRevision`, `sampleWidgetPalette`,
	 *   and `isReducedMotion()`.
	 * - Power-aware fast-attack / fluid-release animator that settles to 0 Hz idle once bars
	 *   converge or the visualizer rests / pauses / enters reduced motion.
	 */
	import { createWidgetAnimator, isReducedMotion } from '../lib/motion.ts';
	import { setup, SignalScope } from '../lib/surface.ts';
	import { desktopStyle } from '../lib/theme.ts';
	import {
		sampleWidgetPalette,
		type Rgb01,
		type SampledWidgetPalette
	} from '../lib/cairo-colors.ts';
	import { clearGskSnapshotFunc, gskFillRoundedRect, setGskSnapshotFunc } from '../lib/gsk.ts';

	const REST_BARS: readonly number[] = Object.freeze([0.18, 0.18, 0.18, 0.18, 0.18, 0.18]);
	const STATIC_ACTIVE_BARS: readonly number[] = Object.freeze([
		0.42, 0.76, 0.92, 0.64, 0.82, 0.48
	]);

	let {
		active,
		playing = false,
		paused = false,
		levels,
		barCount = 6,
		width = 24,
		height = 15,
		accentRgb,
		tone = 'accent',
		class: className = ''
	}: {
		/** Primary active flag; falls back to `playing` when omitted. */
		active?: boolean;
		/** Back-compat alias for `active`. */
		playing?: boolean;
		paused?: boolean;
		/** Normalized spectrum levels (`0..1`). */
		levels?: readonly number[];
		barCount?: number;
		width?: number;
		height?: number;
		accentRgb?: Rgb01;
		tone?: 'accent' | 'error' | 'success';
		class?: string;
	} = $props();

	const isLive = $derived(active ?? playing);

	let area: any = null;
	let mapped = $state(false);
	let cachedPalette: SampledWidgetPalette | null = null;
	let cachedIndicatorForm = 'continuous';
	let cachedCorner = 'rounded';
	let cachedFinish = 'glass';
	let cachedAllowContentTint = true;

	let targetLevels: number[] = [...REST_BARS];
	let displayLevels: number[] = [...REST_BARS];
	let breathPhase = 0;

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
		if (!isLive || paused) return REST_BARS;
		if (isReducedMotion()) return STATIC_ACTIVE_BARS;
		if (levels && levels.length > 0) return levels;
		return STATIC_ACTIVE_BARS;
	}

	function syncTargets(snap: boolean): boolean {
		const next = resolveTargetLevels();
		const count = Math.max(3, levels?.length || barCount || next.length || 6);
		if (targetLevels.length !== count) {
			targetLevels = new Array(count).fill(0.18);
		}
		if (displayLevels.length !== count) {
			displayLevels = new Array(count).fill(0.18);
		}
		let diff = false;
		for (let i = 0; i < count; i++) {
			const fallback = next[i % next.length] ?? 0.18;
			const val = Math.max(0.16, Math.min(0.98, next.length === count ? (next[i] ?? 0.18) : fallback));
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
			const attack = 1 - Math.exp(-dt * 34);
			const release = 1 - Math.exp(-dt * 10);
			const quiet = isLive && targetLevels.every((v) => v <= 0.19);
			if (quiet) {
				breathPhase = (breathPhase + dt * 4.2) % (Math.PI * 2);
				for (let i = 0; i < targetLevels.length; i++) {
					const tgt = 0.2 + 0.15 * (0.5 + 0.5 * Math.sin(breathPhase - i * 0.7));
					const cur = displayLevels[i] ?? tgt;
					displayLevels[i] = cur + (tgt - cur) * release;
				}
				return true;
			}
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
		const isHairline =
			!isSegmented && (cachedIndicatorForm === 'hairline' || cachedCorner === 'sharp');
		const isBars =
			!isSegmented && !isHairline && (cachedFinish === 'matte' || cachedCorner === 'crisp');

		const count = Math.max(3, displayLevels.length || barCount || 6);
		const isResting = !isLive || paused;
		const idealBarW = count <= 5 ? 3.0 : 2.6;
		const gap = isHairline
			? 2.4
			: Math.max(1.8, Math.min(3.4, (allocW - idealBarW * count) / Math.max(1, count - 1)));
		const barW = isHairline
			? 1.5
			: Math.min(3.2, Math.max(2.0, (allocW - gap * (count - 1)) / count));
		const totalW = barW * count + gap * (count - 1);
		const offsetX = Math.max(0, (allocW - totalW) / 2);
		const maxH = Math.max(4, allocH - 2);
		const pal = cachedPalette ?? (cachedPalette = sampleWidgetPalette(widget));
		const usePrimary = pal.highContrast || pal.isLight || isSegmented || isHairline || isBars;

		let baseRgb: Rgb01;
		let a: number;
		if (tone === 'error') {
			baseRgb = pal.error;
			a = 0.92;
		} else if (tone === 'success' && isResting) {
			baseRgb = pal.primary;
			a = 0.48;
		} else {
			const [ar, ag, ab] = pal.highContrast
				? pal.primary
				: ((cachedAllowContentTint ? accentRgb : undefined) ??
					(usePrimary ? pal.primary : pal.secondary));
			baseRgb = [ar, ag, ab];
			a = !isResting ? 0.96 : 0.45;
		}
		const [ar, ag, ab] = baseRgb;

		for (let i = 0; i < count; i++) {
			const fallbackLvl = isResting
				? 0.18
				: STATIC_ACTIVE_BARS[i % STATIC_ACTIVE_BARS.length]!;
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
				const minH = Math.max(2.6, barW);
				const pillH = Math.max(minH, maxH * lvl);
				const y = (allocH - pillH) / 2;
				const centerDist = count > 1 ? Math.abs(i / (count - 1) - 0.5) * 2 : 0;
				const barAlpha = a * (isResting ? 1.0 : 1.0 - centerDist * 0.22);
				gskFillRoundedRect(snapshot, x, y, barW, pillH, barW / 2, [r, g, b], barAlpha);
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
		syncTargets(isReducedMotion() || paused || !isLive);

		scope.connect(widget, 'map', () => {
			mapped = true;
			refreshThemeCache(widget);
			const reduced = isReducedMotion() || paused;
			const needsAnim = syncTargets(reduced);
			if (!reduced && (needsAnim || isLive)) animator.wake();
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
		void isLive;
		void paused;
		void levels;
		void barCount;
		void accentRgb;
		void tone;
		void desktopStyle.themeRevision;
		refreshThemeCache();
		if (!mapped || !area) return;
		if (typeof area.get_mapped === 'function' && !area.get_mapped()) return;
		const reduced = isReducedMotion() || paused;
		const needsAnim = syncTargets(reduced);
		const shouldBreathe = isLive && !reduced;
		if (!reduced && (needsAnim || shouldBreathe)) {
			animator.wake();
		} else {
			animator.stop();
			area.queue_draw?.();
		}
	});
</script>

<gsk-canvas
	class={className}
	{@attach attachDraw}
	accessible-role="presentation"
	width-request={width}
	height-request={height}
	valign="center"
	can-target={false}
/>
