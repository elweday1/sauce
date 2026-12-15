<script lang="ts">
	/**
	 * Smooth Top-Bar Live Synced Lyric Line (`src/modules/media/BarLyricLine.svelte`).
	 *
	 * Matches the visual craft and legibility of `LyricsView.svelte`:
	 * - Smooth 30 FPS vertical crossfade + slide-in transitions on line changes.
	 * - True word-synced karaoke sweep ONLY when word timestamps (`part.w`) exist;
	 *   line-synced lyrics render at full crisp legibility across the entire sentence
	 *   (no frozen half-dimmed clipping!).
	 * - Smooth damped horizontal pan with soft Cairo edge-fade masks when a line
	 *   exceeds `maxWidth`, plus zero idle redraws between static line-synced lines.
	 * - Respects `isReducedMotion()` and freezes completely at 0 Hz when `paused`.
	 */
	import Cairo from 'cairo';
	import {
		computePartFillRatio,
		findActiveGroupIndex,
		isRtlText,
		type LyricGroup
	} from './lyrics.ts';
	import { sampleWidgetPalette, type Rgb01 } from '#ui';
	import { drawCanvasText, measureCanvasText } from '#ui/canvas-text';
	import { createWidgetAnimator, isReducedMotion } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { theme as desktopStyle } from '#ui/theme';

	let {
		groups = [],
		playing = false,
		paused = false,
		rate = 1,
		maxWidth = 210,
		accentRgb,
		fallbackText = '',
		getTime
	}: {
		groups: LyricGroup[];
		playing: boolean;
		paused?: boolean;
		rate?: number;
		maxWidth?: number;
		accentRgb?: Rgb01;
		fallbackText?: string;
		getTime: () => number;
	} = $props();

	let area: any = null;
	let mapped = $state(false);
	let currentText = '';
	let outgoingText = '';
	let outgoingPanX = 0;
	let outgoingRtl = false;
	let slideT = 0;
	let smoothPanX = 0;
	let boundaryTimer: ReturnType<typeof setTimeout> | null = null;

	let cachedCurKey = '';
	let cachedCurWidth = 1;
	let cachedCurHeight = 14;
	let cachedOutKey = '';
	let cachedOutWidth = 1;
	let cachedOutHeight = 14;

	let lastDrawnIdx = -2;
	let lastDrawnFillStep = -1;
	let lastDrawnPanPx = -9999;
	let activeAriaLine = $state('');

	function easeOutCubic(t: number): number {
		const c = Math.max(0, Math.min(1, t));
		return 1 - Math.pow(1 - c, 3);
	}

	function getFontString(): string {
		const fontName = desktopStyle.getToken<string>('typography.sans', 'Adwaita Sans');
		return `${fontName} Medium 9.8`;
	}

	function toCssRgba(r: number, g: number, b: number, a: number): string {
		const clampByte = (v: number) => Math.max(0, Math.min(255, Math.round(v * 255)));
		return `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${Math.max(0, Math.min(1, a))})`;
	}

	function getCachedMetrics(cr: any, text: string, slot: 'cur' | 'out') {
		const font = getFontString();
		const key = `${font}\0${text}`;
		if (slot === 'cur' && cachedCurKey === key) {
			return { font, w: cachedCurWidth, h: cachedCurHeight };
		}
		if (slot === 'out' && cachedOutKey === key) {
			return { font, w: cachedOutWidth, h: cachedOutHeight };
		}
		const metrics = measureCanvasText(cr, text, { font });
		const w = Math.max(1, metrics.width);
		const h = Math.max(1, metrics.height);
		if (slot === 'cur') {
			cachedCurKey = key;
			cachedCurWidth = w;
			cachedCurHeight = h;
		} else {
			cachedOutKey = key;
			cachedOutWidth = w;
			cachedOutHeight = h;
		}
		return { font, w, h };
	}

	function extractLeadPart(idx: number) {
		const grp = idx >= 0 ? groups[idx] : null;
		if (!grp) return null;
		return grp.parts.find((p) => !p.background) ?? grp.parts[0] ?? null;
	}

	function getPartEndSec(part: { t: number; e: number; w?: Array<{ t: number; e: number }> }): number {
		if (Number.isFinite(part.e) && part.e > part.t) return part.e;
		if (part.w && part.w.length > 0) {
			const last = part.w[part.w.length - 1];
			return last.e > last.t ? last.e : last.t + 0.5;
		}
		return part.t;
	}

	function clearBoundaryTimer(): void {
		if (boundaryTimer !== null) {
			clearTimeout(boundaryTimer);
			boundaryTimer = null;
		}
	}

	function armBoundaryTimer(mediaSec: number, idx: number): void {
		clearBoundaryTimer();
		if (!mapped || paused || !playing || groups.length === 0) return;
		const nextIdx = idx + 1;
		if (nextIdx < 0 || nextIdx >= groups.length) return;
		const nextSec = groups[nextIdx].t;
		const safeRate = Number.isFinite(rate) && rate > 0 ? Math.max(0.25, rate) : 1;
		const deltaMs = ((nextSec - mediaSec) / safeRate) * 1000;
		const delayMs = Math.max(25, Math.min(2_147_483_000, Math.ceil(deltaMs) + 20));
		boundaryTimer = setTimeout(() => {
			boundaryTimer = null;
			if (!area || !mapped || paused || !playing || groups.length === 0) return;
			const nowSec = getTime();
			const nextActive = findActiveGroupIndex(groups, nowSec);
			const part = extractLeadPart(nextActive);
			const lineText = part ? part.x.replace(/\s*\n\s*/g, ' ').trim() : '';
			if (activeAriaLine !== lineText) activeAriaLine = lineText;
			lastDrawnIdx = -2;
			area.queue_draw?.();
			if (!isReducedMotion()) {
				animator.wake();
			} else {
				armBoundaryTimer(nowSec, nextActive);
			}
		}, delayMs);
	}

	const animator = createWidgetAnimator(
		(dt, _nowSecClock, w) => {
			if (!mapped || paused) {
				clearBoundaryTimer();
				return false;
			}
			const reduced = isReducedMotion();
			let moving = false;
			let needsDraw = false;

			// 1. Smooth 260ms vertical crossfade transition on line swaps
			if (reduced) {
				if (slideT !== 0 || outgoingText) {
					slideT = 0;
					outgoingText = '';
					needsDraw = true;
				}
			} else if (slideT > 0.004) {
				slideT = Math.max(0, slideT - dt * 3.85);
				moving = true;
				needsDraw = true;
			} else if (outgoingText) {
				slideT = 0;
				outgoingText = '';
				needsDraw = true;
			}

			// 2. Active lyric tracking ONLY during line swaps, word-level sweeps, or wide-line pan
			let mediaSec = 0;
			let activeIdx = lastDrawnIdx;
			if (playing && groups.length > 0) {
				mediaSec = getTime();
				activeIdx = findActiveGroupIndex(groups, mediaSec);
				const part = extractLeadPart(activeIdx);

				if (activeIdx !== lastDrawnIdx) {
					lastDrawnIdx = activeIdx;
					lastDrawnFillStep = -1;
					lastDrawnPanPx = -9999;
					const lineText = part ? part.x.replace(/\s*\n\s*/g, ' ').trim() : '';
					if (activeAriaLine !== lineText) activeAriaLine = lineText;
					needsDraw = true;
					// Allow one frame for draw() to measure new line width and trigger crossfade when !reduced
					if (!reduced && (lineText || fallbackText) !== currentText) {
						moving = true;
					}
				} else if (activeIdx >= 0 && !reduced && part) {
					const hasWordSync = Boolean(part.w && part.w.length > 0);
					const isOverflowing = cachedCurWidth > maxWidth - 4;
					const partEndSec = getPartEndSec(part);
					const fillRatio = hasWordSync || isOverflowing ? computePartFillRatio(part, mediaSec) : 1;

					if (hasWordSync && mediaSec < partEndSec && fillRatio < 0.999) {
						moving = true;
						const fillStep = Math.round(fillRatio * 80);
						if (fillStep !== lastDrawnFillStep) {
							lastDrawnFillStep = fillStep;
							needsDraw = true;
						}
					} else if (hasWordSync && lastDrawnFillStep !== 80) {
						lastDrawnFillStep = 80;
						needsDraw = true;
					}

					if (isOverflowing) {
						const maxPan = Math.max(0, cachedCurWidth - maxWidth + 14);
						const targetPan = Math.max(
							0,
							Math.min(maxPan, cachedCurWidth * fillRatio - maxWidth * 0.45)
						);
						const alpha = 1 - Math.exp(-dt * 8.5);
						smoothPanX += (targetPan - smoothPanX) * alpha;
						if (Math.abs(targetPan - smoothPanX) < 0.25) smoothPanX = targetPan;
						if (Math.abs(smoothPanX - lastDrawnPanPx) >= 0.45) {
							lastDrawnPanPx = smoothPanX;
							needsDraw = true;
						}
						if (
							(mediaSec < partEndSec && fillRatio < 0.999) ||
							Math.abs(targetPan - smoothPanX) >= 0.25
						) {
							moving = true;
						}
					}
				}
			}

			if (needsDraw) w.queue_draw?.();
			if (!moving && playing && groups.length > 0) {
				armBoundaryTimer(mediaSec, activeIdx);
			} else if (moving) {
				clearBoundaryTimer();
			}
			return moving;
		},
		{ maxFps: 30, maxDt: 0.08, queueDraw: false }
	);

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const scope = new SignalScope();
		const disposeAnim = animator.attach(widget);
		mapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => {
			mapped = true;
			widget.queue_draw?.();
		});
		scope.connect(widget, 'unmap', () => {
			mapped = false;
			clearBoundaryTimer();
			animator.stop();
		});
		return () => {
			clearBoundaryTimer();
			scope.dispose();
			disposeAnim();
			mapped = false;
			widget.set_draw_func?.(null);
			cachedCurKey = '';
			cachedOutKey = '';
			currentText = '';
			outgoingText = '';
			slideT = 0;
			smoothPanX = 0;
			area = null;
		};
	});

	function applyHorizontalFadeMask(cr: any, width: number, height: number, fadeLeft: boolean, fadeRight: boolean) {
		if (!fadeLeft && !fadeRight) return;
		const fadeW = Math.min(18, width * 0.14);
		try {
			const mask = new Cairo.LinearGradient(0, 0, width, 0);
			if (fadeLeft) {
				mask.addColorStopRGBA(0, 0, 0, 0, 0);
				mask.addColorStopRGBA(fadeW / width, 0, 0, 0, 1);
			} else {
				mask.addColorStopRGBA(0, 0, 0, 0, 1);
			}
			if (fadeRight) {
				mask.addColorStopRGBA(1 - fadeW / width, 0, 0, 0, 1);
				mask.addColorStopRGBA(1, 0, 0, 0, 0);
			} else {
				mask.addColorStopRGBA(1, 0, 0, 0, 1);
			}
			cr.setOperator(Cairo.Operator.DEST_IN);
			cr.setSource(mask);
			cr.rectangle(0, 0, width, height);
			cr.fill();
			cr.setOperator(Cairo.Operator.OVER);
		} catch {
			// Headless / mock Cairo fallback without LinearGradient
		}
	}

	function draw(widget: any, cr: any, width: number, height: number) {
		if (groups.length === 0 && !fallbackText) return;

		const reduced = isReducedMotion();
		const mediaSec = getTime();
		const idx = findActiveGroupIndex(groups, mediaSec);
		const part = extractLeadPart(idx);
		const lyricLine = part ? part.x.replace(/\s*\n\s*/g, ' ').trim() : '';
		const nextText = lyricLine || fallbackText;
		const isFallback = !lyricLine && Boolean(fallbackText);
		const hasWordSync = Boolean(!isFallback && part?.w && part.w.length > 0);

		if (nextText !== currentText) {
			if (currentText && !reduced && !paused && mapped) {
				outgoingText = currentText;
				outgoingPanX = smoothPanX;
				outgoingRtl = isRtlText(currentText);
				slideT = 1;
				animator.wake();
			} else {
				outgoingText = '';
				slideT = 0;
			}
			currentText = nextText;
			smoothPanX = 0;
			lastDrawnPanPx = 0;
		}

		const enterP = reduced ? 1 : easeOutCubic(1 - slideT);
		const exitAlpha = reduced ? 0 : Math.max(0, 1 - easeOutCubic(1 - slideT) * 1.25);

		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;
		const [hiR, hiG, hiB] = pal.highContrast
			? pal.primary
			: (accentRgb ?? (pal.isLight ? pal.primary : pal.secondary));

		const cur = currentText && (part || isFallback) ? getCachedMetrics(cr, currentText, 'cur') : null;
		const curOverflow = Boolean(cur && cur.w > width);
		const useGroupMask = curOverflow && typeof cr.pushGroup === 'function' && typeof cr.popGroupToSource === 'function';

		cr.save();
		cr.rectangle(0, 0, width, height);
		cr.clip();

		if (useGroupMask) cr.pushGroup();

		// Outgoing line gently glides upward & fades out
		if (!reduced && outgoingText && slideT > 0.004 && exitAlpha > 0.01) {
			const out = getCachedMetrics(cr, outgoingText, 'out');
			const outX =
				out.w <= width
					? outgoingRtl
						? Math.max(0, (width - out.w) * 0.5)
						: 0
					: outgoingRtl
						? width - out.w + outgoingPanX
						: -outgoingPanX;
			const outY = (height - out.h) / 2 - enterP * 7;
			drawCanvasText(cr, outgoingText, outX, outY, {
				font: out.font,
				color: toCssRgba(fgR, fgG, fgB, 0.55 * exitAlpha)
			});
		}

		// Active lyric line
		if (cur) {
			const textW = cur.w;
			const rtl = isRtlText(currentText);
			const drawX =
				textW <= width
					? rtl
						? Math.max(0, (width - textW) * 0.5)
						: 0
					: rtl
						? width - textW + smoothPanX
						: -smoothPanX;
			const drawY = (height - cur.h) / 2 + (1 - enterP) * 7;
			const alpha = 0.15 + 0.85 * enterP;

			if (hasWordSync && !reduced && part) {
				// True word-by-word karaoke sweep matching LyricsView.svelte
				const fillRatio = computePartFillRatio(part, mediaSec);
				const fillPx = textW * fillRatio;

				drawCanvasText(cr, currentText, drawX, drawY, {
					font: cur.font,
					color: toCssRgba(fgR, fgG, fgB, 0.48 * alpha)
				});

				if (fillPx > 0.5) {
					const clipX = rtl ? drawX + (textW - fillPx) : drawX;
					cr.save();
					cr.rectangle(clipX, 0, fillPx + 1.5, height);
					cr.clip();
					drawCanvasText(cr, currentText, drawX, drawY, {
						font: cur.font,
						color: toCssRgba(hiR, hiG, hiB, 0.98 * alpha)
					});
					cr.restore();
				}
			} else {
				// Crisp full-line rendering for line-synced lyrics & fallback track title
				const tintMix = isFallback ? 0 : 0.22;
				const lr = fgR + (hiR - fgR) * tintMix;
				const lg = fgG + (hiG - fgG) * tintMix;
				const lb = fgB + (hiB - fgB) * tintMix;
				drawCanvasText(cr, currentText, drawX, drawY, {
					font: cur.font,
					color: toCssRgba(lr, lg, lb, (isFallback ? 0.9 : 0.96) * alpha)
				});
			}

			if (useGroupMask) {
				const maxPan = Math.max(0, textW - width + 14);
				const fadeLeft = rtl ? smoothPanX < maxPan - 2 : smoothPanX > 2;
				const fadeRight = rtl ? smoothPanX > 2 : smoothPanX < maxPan - 2;
				applyHorizontalFadeMask(cr, width, height, fadeLeft, fadeRight);
				cr.popGroupToSource();
				cr.paint();
			}
		} else if (useGroupMask) {
			cr.popGroupToSource();
			cr.paint();
		}

		cr.restore();

		if (playing && !paused && mapped && groups.length > 0) {
			if (!reduced && part) {
				const needsSweep = (hasWordSync || (cur && cur.w > width - 4)) && mediaSec < getPartEndSec(part);
				if (needsSweep) {
					animator.wake();
				} else if (slideT <= 0.004 && !outgoingText && !animator.isRunning()) {
					armBoundaryTimer(mediaSec, idx);
				}
			} else if (!animator.isRunning()) {
				armBoundaryTimer(mediaSec, idx);
			}
		}
	}

	$effect(() => {
		void groups;
		void playing;
		void paused;
		void rate;
		void maxWidth;
		void fallbackText;
		void accentRgb;
		void desktopStyle.themeRevision;
		lastDrawnIdx = -2;
		lastDrawnFillStep = -1;
		lastDrawnPanPx = -9999;
		clearBoundaryTimer();
		if (paused || !mapped) {
			animator.stop();
			return;
		}
		const reduced = isReducedMotion();
		if (playing && groups.length > 0) {
			const mediaSec = getTime();
			const idx = findActiveGroupIndex(groups, mediaSec);
			const part = extractLeadPart(idx);
			const hasWordSync = Boolean(!reduced && part?.w && part.w.length > 0);
			const isOverflowing = Boolean(!reduced && cachedCurWidth > maxWidth - 4);
			if (!reduced && (slideT > 0.004 || hasWordSync || isOverflowing)) {
				animator.wake();
			} else {
				animator.stop();
				armBoundaryTimer(mediaSec, idx);
			}
		} else if (!reduced && slideT > 0.004) {
			animator.wake();
		} else {
			animator.stop();
		}
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachCanvas}
	accessible-role="status"
	aria-label={activeAriaLine || fallbackText || undefined}
	width-request={maxWidth}
	height-request={22}
	valign="center"
/>
