<script lang="ts">
	/**
	 * GPU-Rendered Top-Bar & Corner-Deck Live Synced Lyric Line (`src/modules/media/BarLyricLine.svelte`).
	 *
	 * - Renders via `<gsk-canvas>` + cached `GskTextLayoutHandle`s (zero Cairo CPU uploads, zero per-frame Pango shaping).
	 * - Native monitor VSync (`maxFps: 0`) during line crossfades, word-synced sweeps, and wide-line pans;
	 *   0 Hz idle between static line-synced lines via boundary timers.
	 * - Surrogate-safe glyph-accurate karaoke sweep (`index_to_pos`) and GPU alpha edge-fade masks.
	 * - Falls back cleanly to `fallbackText` during long instrumental breaks or post-outro gaps.
	 * - Respects `isReducedMotion()` and freezes completely at 0 Hz when `paused`.
	 */
	import {
		computePartFillRatio,
		findActiveGroupIndex,
		isRtlText,
		type LyricGroup
	} from './lyrics.ts';
	import {
		clearGskSnapshotFunc,
		gskCreateTextLayout,
		gskRect,
		gskWithHorizontalFadeMask,
		sampleWidgetPalette,
		setGskSnapshotFunc,
		type GskTextLayoutHandle,
		type Rgb01
	} from '#ui';
	import { createWidgetAnimator, isReducedMotion } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { theme as desktopStyle } from '#ui/theme';

	const GAP_FALLBACK_SEC = 2.2;

	let {
		groups = [],
		playing = false,
		paused = false,
		rate = 1,
		maxWidth = 210,
		fontSizePx = 13,
		height = 22,
		accentRgb,
		fallbackText = '',
		getTime
	}: {
		groups: LyricGroup[];
		playing: boolean;
		paused?: boolean;
		rate?: number;
		maxWidth?: number;
		fontSizePx?: number;
		height?: number;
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

	let cachedFontFamily = 'Adwaita Sans';
	let cachedPalette: ReturnType<typeof sampleWidgetPalette> | null = null;
	let curKey = '';
	let curLayout: GskTextLayoutHandle | null = null;
	let outKey = '';
	let outLayout: GskTextLayoutHandle | null = null;

	let lastDrawnIdx = -2;
	let lastDrawnGap = false;
	let lastDrawnFillStep = -1;
	let lastDrawnPanPx = -9999;
	let activeAriaLine = $state('');

	function easeOutCubic(t: number): number {
		const c = Math.max(0, Math.min(1, t));
		return 1 - Math.pow(1 - c, 3);
	}

	function refreshStyleCache(widget?: any): void {
		cachedFontFamily = desktopStyle.getToken<string>('typography.sans', 'Adwaita Sans');
		const target = widget ?? area;
		if (target) {
			cachedPalette = sampleWidgetPalette(target);
		}
	}

	function ensureLayout(
		widget: any,
		text: string,
		slot: 'cur' | 'out'
	): GskTextLayoutHandle | null {
		if (!text) return null;
		const key = `${cachedFontFamily}|${fontSizePx}|${text}`;
		if (slot === 'cur') {
			if (curKey === key && curLayout) return curLayout;
			curKey = key;
			curLayout = gskCreateTextLayout(widget, text, {
				family: cachedFontFamily,
				weight: 'medium',
				sizePx: fontSizePx
			});
			return curLayout;
		}
		if (outKey === key && outLayout) return outLayout;
		outKey = key;
		outLayout = gskCreateTextLayout(widget, text, {
			family: cachedFontFamily,
			weight: 'medium',
			sizePx: fontSizePx
		});
		return outLayout;
	}

	function extractLeadPart(idx: number) {
		const grp = idx >= 0 ? groups[idx] : null;
		if (!grp) return null;
		return grp.parts.find((p) => !p.background) ?? grp.parts[0] ?? null;
	}

	function getPartEndSec(part: {
		t: number;
		e: number;
		x?: string;
		w?: Array<{ t: number; e: number }>;
	}): number {
		const finiteE = Number.isFinite(part.e) && part.e > part.t ? part.e : 0;
		let lastWordEnd = 0;
		if (part.w && part.w.length > 0) {
			for (const w of part.w) {
				const we = Number.isFinite(w.e) && w.e > w.t ? w.e : w.t + 0.45;
				if (we > lastWordEnd) lastWordEnd = we;
			}
		}
		const best = Math.max(finiteE, lastWordEnd);
		if (best > part.t) return best;
		return part.t + Math.max(3.5, Math.min(10, (part.x?.length ?? 20) * 0.085 + 1.8));
	}

	function isInGapFallback(
		part: { t: number; e: number; x?: string; w?: Array<{ t: number; e: number }> } | null,
		mediaSec: number
	): boolean {
		if (!part) return true;
		return mediaSec > getPartEndSec(part) + GAP_FALLBACK_SEC;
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

		let nextSec: number | null = null;
		const part = extractLeadPart(idx);
		if (part) {
			const gapAt = getPartEndSec(part) + GAP_FALLBACK_SEC;
			if (gapAt > mediaSec + 0.02) {
				nextSec = gapAt;
			}
		}
		const nextIdx = idx + 1;
		if (nextIdx >= 0 && nextIdx < groups.length) {
			const nextT = groups[nextIdx]!.t;
			if (nextT > mediaSec + 0.02) {
				nextSec = nextSec === null ? nextT : Math.min(nextSec, nextT);
			}
		}
		if (nextSec === null) return;

		const safeRate = Number.isFinite(rate) && rate > 0 ? Math.max(0.25, rate) : 1;
		const deltaMs = ((nextSec - mediaSec) / safeRate) * 1000;
		const delayMs = Math.max(25, Math.min(2_147_483_000, Math.ceil(deltaMs) + 20));
		boundaryTimer = setTimeout(() => {
			boundaryTimer = null;
			if (!area || !mapped || paused || !playing || groups.length === 0) return;
			const nowSec = getTime();
			const nextActive = findActiveGroupIndex(groups, nowSec);
			const nextPart = extractLeadPart(nextActive);
			const inGap = isInGapFallback(nextPart, nowSec);
			const lineText =
				!inGap && nextPart ? nextPart.x.replace(/\s*\n\s*/g, ' ').trim() : '';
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
					outKey = '';
					outLayout = null;
					needsDraw = true;
				}
			} else if (slideT > 0.004) {
				slideT = Math.max(0, slideT - dt * 3.85);
				moving = true;
				needsDraw = true;
			} else if (outgoingText) {
				slideT = 0;
				outgoingText = '';
				outKey = '';
				outLayout = null;
				needsDraw = true;
			}

			// 2. Active lyric tracking ONLY during swaps, word sweeps, or wide-line pans
			let mediaSec = 0;
			let activeIdx = lastDrawnIdx;
			if (playing && groups.length > 0) {
				mediaSec = getTime();
				activeIdx = findActiveGroupIndex(groups, mediaSec);
				const part = extractLeadPart(activeIdx);
				const inGap = isInGapFallback(part, mediaSec);
				const lineText = !inGap && part ? part.x.replace(/\s*\n\s*/g, ' ').trim() : '';

				if (activeIdx !== lastDrawnIdx || inGap !== lastDrawnGap) {
					lastDrawnIdx = activeIdx;
					lastDrawnGap = inGap;
					lastDrawnFillStep = -1;
					lastDrawnPanPx = -9999;
					if (activeAriaLine !== lineText) activeAriaLine = lineText;
					needsDraw = true;
					if (!reduced && (lineText || fallbackText) !== currentText) {
						moving = true;
					}
				} else if (activeIdx >= 0 && !reduced && !inGap && part) {
					const hasWordSync = Boolean(part.w && part.w.length > 0);
					const curW = curLayout?.width ?? 0;
					const isOverflowing = curW > maxWidth - 4;
					const partEndSec = getPartEndSec(part);
					const fillRatio =
						hasWordSync || isOverflowing ? computePartFillRatio(part, mediaSec) : 1;

					if (hasWordSync && mediaSec < partEndSec && fillRatio < 0.999) {
						moving = true;
						const fillStep = Math.round(fillRatio * 120);
						if (fillStep !== lastDrawnFillStep) {
							lastDrawnFillStep = fillStep;
							needsDraw = true;
						}
					} else if (hasWordSync && lastDrawnFillStep !== 120) {
						lastDrawnFillStep = 120;
						needsDraw = true;
					}

					if (isOverflowing && curW > 0) {
						const rawSpan = Math.max(0.5, partEndSec - part.t);
						const panSpan = hasWordSync
							? rawSpan
							: Math.min(rawSpan, Math.max(3.5, currentText.length * 0.095));
						const panRatio = hasWordSync
							? fillRatio
							: Math.max(0, Math.min(1, (mediaSec - part.t) / panSpan));
						const maxPan = Math.max(0, curW - maxWidth + 16);
						const targetPan = Math.max(
							0,
							Math.min(maxPan, curW * panRatio - maxWidth * 0.45)
						);
						const alpha = 1 - Math.exp(-dt * 8.5);
						smoothPanX += (targetPan - smoothPanX) * alpha;
						if (Math.abs(targetPan - smoothPanX) < 0.25) smoothPanX = targetPan;
						if (Math.abs(smoothPanX - lastDrawnPanPx) >= 0.35) {
							lastDrawnPanPx = smoothPanX;
							needsDraw = true;
						}
						if (
							(hasWordSync ? mediaSec < partEndSec && fillRatio < 0.999 : panRatio < 0.999) ||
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
		{ maxFps: 0, maxDt: 0.05, queueDraw: false }
	);

	function snapshotDraw(widget: any, snapshot: any, width: number, allocH: number): void {
		if (!snapshot || width <= 2 || allocH <= 2) return;
		if (groups.length === 0 && !fallbackText) return;

		const reduced = isReducedMotion();
		const mediaSec = getTime();
		const idx = findActiveGroupIndex(groups, mediaSec);
		const part = extractLeadPart(idx);
		const inGap = isInGapFallback(part, mediaSec);
		const lyricLine = !inGap && part ? part.x.replace(/\s*\n\s*/g, ' ').trim() : '';
		const nextText = lyricLine || fallbackText;
		const isFallback = !lyricLine && Boolean(fallbackText);
		const hasWordSync = Boolean(!isFallback && part?.w && part.w.length > 0);

		if (nextText !== currentText) {
			if (currentText && !reduced && !paused && mapped) {
				outgoingText = currentText;
				outgoingPanX = smoothPanX;
				outgoingRtl = isRtlText(currentText);
				outKey = curKey;
				outLayout = curLayout;
				slideT = 1;
				animator.wake();
			} else {
				outgoingText = '';
				outKey = '';
				outLayout = null;
				slideT = 0;
			}
			currentText = nextText;
			curKey = '';
			curLayout = null;
			smoothPanX = 0;
			lastDrawnPanPx = 0;
		}

		const enterP = reduced ? 1 : easeOutCubic(1 - slideT);
		const exitAlpha = reduced ? 0 : Math.max(0, 1 - enterP * 1.9);

		const pal = cachedPalette ?? (cachedPalette = sampleWidgetPalette(widget));
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const hiRgb: Rgb01 = pal.highContrast
			? pal.primary
			: (accentRgb ?? (pal.isLight ? pal.primary : pal.secondary));

		const cur = currentText ? ensureLayout(widget, currentText, 'cur') : null;
		const out =
			!reduced && outgoingText && slideT > 0.004 && exitAlpha > 0.01
				? ensureLayout(widget, outgoingText, 'out')
				: null;

		const rtl = isRtlText(currentText);
		const textW = cur?.width ?? 0;
		const maxPan = Math.max(0, textW - width + 16);
		const fadeLeft = Boolean(cur && textW > width && (rtl ? smoothPanX < maxPan - 2 : smoothPanX > 2));
		const fadeRight = Boolean(cur && textW > width && (rtl ? smoothPanX > 2 : smoothPanX < maxPan - 2));

		gskWithHorizontalFadeMask(
			snapshot,
			width,
			allocH,
			fadeLeft,
			fadeRight,
			Math.min(20, width * 0.14),
			() => {
				// Outgoing line gently glides upward & fades out cleanly without ghost overlap
				if (out) {
					const slideDist = Math.max(12, Math.round(out.height * 0.92));
					const outX =
						out.width <= width
							? outgoingRtl
								? Math.max(0, (width - out.width) * 0.5)
								: 0
							: outgoingRtl
								? width - out.width + outgoingPanX
								: -outgoingPanX;
					const outY = Math.round((allocH - out.height) / 2 - enterP * slideDist);
					out.draw(snapshot, outX, outY, fgRgb, 0.52 * exitAlpha);
				}

				// Active lyric line (or instrumental-gap fallback track title)
				if (cur) {
					const slideDist = Math.max(12, Math.round(cur.height * 0.92));
					const drawX =
						textW <= width
							? rtl
								? Math.max(0, (width - textW) * 0.5)
								: 0
							: rtl
								? width - textW + smoothPanX
								: -smoothPanX;
					const drawY = Math.round((allocH - cur.height) / 2 + (1 - enterP) * slideDist);
					const alpha = reduced ? 1 : Math.min(1, Math.max(0, (enterP - 0.12) / 0.88));

					if (hasWordSync && !reduced && part) {
						const fillRatio = computePartFillRatio(part, mediaSec);
						const fillPx = cur.sweptWidthAtRatio(fillRatio, rtl);

						cur.draw(snapshot, drawX, drawY, fgRgb, 0.48 * alpha);

						if (fillPx > 0.5) {
							const clipX = rtl ? drawX + (textW - fillPx) : drawX;
							const clipRect = gskRect(clipX, 0, fillPx + 1, allocH);
							if (clipRect && snapshot.push_clip && snapshot.pop) {
								snapshot.push_clip(clipRect);
								try {
									cur.draw(snapshot, drawX, drawY, hiRgb, 0.98 * alpha);
								} finally {
									snapshot.pop();
								}
							} else {
								cur.draw(snapshot, drawX, drawY, hiRgb, 0.98 * alpha);
							}
						}
					} else {
						const tintMix = isFallback ? 0 : 0.22;
						const lr = fgRgb[0] + (hiRgb[0] - fgRgb[0]) * tintMix;
						const lg = fgRgb[1] + (hiRgb[1] - fgRgb[1]) * tintMix;
						const lb = fgRgb[2] + (hiRgb[2] - fgRgb[2]) * tintMix;
						cur.draw(snapshot, drawX, drawY, [lr, lg, lb], (isFallback ? 0.9 : 0.96) * alpha);
					}
				}
			}
		);

		if (playing && !paused && mapped && groups.length > 0) {
			if (!reduced && !inGap && part) {
				const needsSweep =
					(hasWordSync || (cur && cur.width > width - 4)) && mediaSec < getPartEndSec(part);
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

	const attachCanvas = setup((widget: any) => {
		area = widget;
		setGskSnapshotFunc(widget, snapshotDraw);
		const scope = new SignalScope();
		const disposeAnim = animator.attach(widget);
		refreshStyleCache(widget);
		mapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;

		scope.connect(widget, 'map', () => {
			mapped = true;
			refreshStyleCache(widget);
			widget.queue_draw?.();
		});
		scope.connect(widget, 'unmap', () => {
			mapped = false;
			clearBoundaryTimer();
			animator.stop();
		});
		scope.connect(widget, 'style-updated', () => {
			refreshStyleCache(widget);
			curKey = '';
			curLayout = null;
			outKey = '';
			outLayout = null;
			if (mapped) widget.queue_draw?.();
		});

		return () => {
			clearBoundaryTimer();
			scope.dispose();
			disposeAnim();
			mapped = false;
			clearGskSnapshotFunc(widget);
			curKey = '';
			curLayout = null;
			outKey = '';
			outLayout = null;
			currentText = '';
			outgoingText = '';
			slideT = 0;
			smoothPanX = 0;
			cachedPalette = null;
			if (area === widget) area = null;
		};
	});

	$effect(() => {
		void groups;
		void playing;
		void paused;
		void rate;
		void maxWidth;
		void fontSizePx;
		void fallbackText;
		void accentRgb;
		void desktopStyle.themeRevision;
		refreshStyleCache();
		const prevLayoutWidth = curLayout?.width ?? 0;
		curKey = '';
		curLayout = null;
		outKey = '';
		outLayout = null;
		lastDrawnIdx = -2;
		lastDrawnGap = false;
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
			const inGap = isInGapFallback(part, mediaSec);
			const hasWordSync = Boolean(!reduced && !inGap && part?.w && part.w.length > 0);
			const isOverflowing = Boolean(!reduced && !inGap && prevLayoutWidth > maxWidth - 4);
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

<gsk-canvas
	{@attach attachCanvas}
	accessible-role="status"
	aria-label={activeAriaLine || fallbackText || undefined}
	width-request={maxWidth}
	height-request={height}
	valign="center"
/>
