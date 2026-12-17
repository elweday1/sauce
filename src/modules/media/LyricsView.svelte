<script lang="ts">
	/**
	 * Accessible Synchronized Karaoke Lyrics View (`src/modules/media/LyricsView.svelte`).
	 *
	 * - Respects `isReducedMotion()` (instant scroll snaps, zero scale/pulse motion).
	 * - Accepts optional `paused?: boolean` prop (freezes animator at 0 Hz when locked/DPMS-off).
	 * - Exposes the active lyric line text via reactive `aria-label` for Orca / AT-SPI2 screen readers.
	 * - Samples widget foreground color cleanly via `sampleWidgetPalette(widget)`.
	 */
	import {
		buildLyricsItems,
		computePartFillRatio,
		findCentreItemIndex,
		isRtlText,
		type LyricDisplayItem,
		type LyricGroup,
		type LyricsSyncKind
	} from './lyrics.ts';
	import { MatIcon, sampleWidgetPalette, type Rgb01 } from '#ui';
	import { createWrappedTextLayout, type WrappedTextLayoutHandle } from '#ui/canvas-text';
	import { createWidgetAnimator, isReducedMotion } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { theme as desktopStyle } from '#ui/theme';

	let {
		status = 'idle',
		groups = [],
		plainLines = [],
		syncKind = 'line',
		attributionName = '',
		playing = false,
		paused = false,
		rate = 1,
		canSeek = true,
		getTime,
		accentRgb = [0.733, 0.82, 0.898] as Rgb01,
		accentRgb2 = [0.56, 0.74, 0.92] as Rgb01,
		onseek,
		onretry
	}: {
		status: 'idle' | 'loading' | 'ready' | 'instrumental' | 'none' | 'error';
		groups: LyricGroup[];
		plainLines: string[];
		syncKind: LyricsSyncKind;
		attributionName?: string;
		playing: boolean;
		paused?: boolean;
		rate?: number;
		canSeek?: boolean;
		getTime: () => number;
		accentRgb?: Rgb01;
		accentRgb2?: Rgb01;
		onseek?: (timeSec: number) => void;
		onretry?: () => void;
	} = $props();

	const synced = $derived(status === 'ready' && groups.length > 0);
	const items = $derived<LyricDisplayItem[]>(
		status === 'ready' ? buildLyricsItems(groups, plainLines) : []
	);

	let area: any = null;
	let mapped = $state(false);
	let following = $state(true);
	let currentLyricText = $state('');
	let scrollY = 0;
	let scrollVy = 0;
	let targetScrollY = 0;
	let scrollInitialized = false;
	let hitRows: Array<{ y0: number; y1: number; timeSec: number }> = [];
	let totalContentH = 0;
	let hoveredRowIdx = -1;
	let boundaryTimer: ReturnType<typeof setTimeout> | null = null;

	const rowFocus = new Map<number, number>();

	const containerAriaLabel = $derived.by(() => {
		if (status === 'loading') return 'Lyrics: loading synchronized lyrics';
		if (status === 'instrumental') return 'Lyrics: instrumental track';
		if (status === 'error') return 'Lyrics unavailable';
		if (status === 'none' || status === 'idle') return 'No lyrics found';
		if (currentLyricText) return `Current lyric: ${currentLyricText}`;
		if (plainLines.length > 0) return `Lyrics: ${plainLines.slice(0, 2).join(' / ')}`;
		return 'Synchronized lyrics';
	});

	function resumeFollow() {
		following = true;
		if (!paused && mapped) {
			if (isReducedMotion()) {
				area?.queue_draw?.();
			} else {
				animator.wake();
			}
		}
	}

	let lastDrawnCentre = -2;
	let lastDrawnFillStep = -1;
	let lastDrawnScroll = -9999;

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

	function computeNextBoundarySec(nowSec: number, cIdx: number): number | null {
		let nextSec: number | null = null;
		const nextItem = cIdx + 1 >= 0 && cIdx + 1 < items.length ? items[cIdx + 1] : null;
		if (nextItem && nextItem.kind !== 'plain') {
			// Match `findCentreItemIndex`'s 0.18s lookahead lead
			nextSec = Math.max(nowSec + 0.02, nextItem.t - 0.18);
		}
		const cur = cIdx >= 0 ? items[cIdx] : null;
		if (cur?.kind === 'break' && cur.e > nowSec) {
			nextSec = nextSec === null ? cur.e : Math.min(nextSec, cur.e);
		} else if (cur?.kind === 'line') {
			for (const p of cur.group.parts) {
				if (p.background && p.t > nowSec) {
					nextSec = nextSec === null ? p.t : Math.min(nextSec, p.t);
				}
			}
		}
		return nextSec;
	}

	function armBoundaryTimer(nowSec: number, cIdx: number): void {
		clearBoundaryTimer();
		if (!mapped || paused || status !== 'ready' || !synced || !playing) return;
		const nextSec = computeNextBoundarySec(nowSec, cIdx);
		if (nextSec === null) return;
		const safeRate = Number.isFinite(rate) && rate > 0 ? Math.max(0.25, rate) : 1;
		const deltaMs = ((nextSec - nowSec) / safeRate) * 1000;
		const delayMs = Math.max(25, Math.min(2_147_483_000, Math.ceil(deltaMs) + 20));
		boundaryTimer = setTimeout(() => {
			boundaryTimer = null;
			if (!area || !mapped || paused || status !== 'ready' || !synced || !playing) return;
			const fireSec = getTime();
			const nextIdx = findCentreItemIndex(items, fireSec);
			lastDrawnCentre = -2;
			syncActiveLyricLabel(nextIdx);
			area.queue_draw?.();
			if (!isReducedMotion()) {
				animator.wake();
			} else {
				armBoundaryTimer(fireSec, nextIdx);
			}
		}, delayMs);
	}

	function syncActiveLyricLabel(cIdx: number) {
		const cur = cIdx >= 0 ? items[cIdx] : null;
		let next = '';
		if (cur?.kind === 'line') {
			const lead = cur.group.parts.find((p) => !p.background) ?? cur.group.parts[0];
			next = lead ? lead.x.replace(/\s*\n\s*/g, ' ').trim() : '';
		} else if (cur?.kind === 'break') {
			next = 'Instrumental break';
		}
		if (currentLyricText !== next) {
			currentLyricText = next;
		}
	}

	const animator = createWidgetAnimator(
		(dt, _now, w) => {
			if (!area || !mapped || status !== 'ready' || paused) {
				clearBoundaryTimer();
				return false;
			}

			const reduced = isReducedMotion();
			let moving = false;
			let needsDraw = false;

			const nowSec = synced ? getTime() : -1;
			const cIdx = synced ? findCentreItemIndex(items, nowSec) : -1;

			if (synced && cIdx !== lastDrawnCentre) {
				syncActiveLyricLabel(cIdx);
			}

			if (synced && following) {
				if (reduced) {
					if (scrollY !== targetScrollY) {
						scrollY = targetScrollY;
						scrollVy = 0;
						needsDraw = true;
					}
				} else {
					const stiffness = 118;
					const damping = 22;
					const f = -stiffness * (scrollY - targetScrollY) - damping * scrollVy;
					scrollVy += f * dt;
					scrollY += scrollVy * dt;
					if (Math.abs(scrollY - targetScrollY) > 0.25 || Math.abs(scrollVy) > 0.8) {
						moving = true;
						if (Math.abs(scrollY - lastDrawnScroll) >= 0.35) needsDraw = true;
					} else {
						if (scrollY !== targetScrollY) needsDraw = true;
						scrollY = targetScrollY;
						scrollVy = 0;
					}
				}
			}

			if (reduced) {
				if (rowFocus.size > 0 || cIdx >= 0) {
					rowFocus.clear();
					if (cIdx >= 0) rowFocus.set(cIdx, 1);
				}
			} else {
				const focusAlpha = 1 - Math.exp(-dt * 11);
				if (cIdx >= 0 && !rowFocus.has(cIdx)) rowFocus.set(cIdx, 0);
				for (const [idx, cur] of rowFocus.entries()) {
					const target = idx === cIdx ? 1 : 0;
					const diff = target - cur;
					if (Math.abs(diff) > 0.008) {
						rowFocus.set(idx, cur + diff * focusAlpha);
						moving = true;
						needsDraw = true;
					} else if (target === 0) {
						rowFocus.delete(idx);
						needsDraw = true;
					} else if (cur !== 1) {
						rowFocus.set(idx, 1);
						needsDraw = true;
					}
				}
			}

			if (synced && playing) {
				if (cIdx !== lastDrawnCentre) {
					lastDrawnCentre = cIdx;
					lastDrawnFillStep = -1;
					needsDraw = true;
					// Allow one frame for draw() to recompute targetScrollY before settling
					if (!reduced && following) moving = true;
				} else if (!reduced) {
					const cur = cIdx >= 0 ? items[cIdx] : null;
					if (cur?.kind === 'break' && nowSec < cur.e) {
						moving = true;
						needsDraw = true;
					} else if (cur?.kind === 'line') {
						let activeWordFill = -1;
						for (const part of cur.group.parts) {
							if (!part.w || part.w.length === 0) continue;
							const partActive = part === cur.group.parts[0] || !part.background || nowSec >= part.t;
							if (!partActive) continue;
							const endSec = getPartEndSec(part);
							const ratio = computePartFillRatio(part, nowSec);
							if (nowSec < endSec && ratio < 0.999) {
								moving = true;
							}
							if (activeWordFill < 0) activeWordFill = ratio;
						}
						if (activeWordFill >= 0) {
							const step = Math.round(activeWordFill * 120);
							if (step !== lastDrawnFillStep) {
								lastDrawnFillStep = step;
								needsDraw = true;
							}
						}
					}
				}
			}

			if (needsDraw) {
				lastDrawnScroll = scrollY;
				w.queue_draw?.();
			}
			if (!moving && synced && playing) {
				armBoundaryTimer(nowSec, cIdx);
			} else if (moving) {
				clearBoundaryTimer();
			}
			return moving;
		},
		{ maxFps: 60, maxDt: 0.05, queueDraw: false }
	);

	function createLyricLayout(
		cr: any,
		text: string,
		fontSizePx: number,
		bold: boolean,
		maxWidth: number,
		align: 'left' | 'center' | 'right'
	): WrappedTextLayoutHandle | null {
		const fontFamily = desktopStyle.getToken<string>('typography.sans', 'Adwaita Sans');
		return createWrappedTextLayout(cr, text, {
			fontFamily,
			fontWeight: bold ? 'semibold' : 'medium',
			fontSizePx,
			maxWidth,
			align
		});
	}

	let cachedGeoKey: { items: LyricDisplayItem[]; w: number; h: number } | null = null;
	let cachedRowGeo: Array<{ y: number; h: number }> = [];

	function ensureRowGeometry(
		cr: any,
		width: number,
		height: number,
		contentW: number,
		leadSize: number,
		bgSize: number,
		rowGap: number
	) {
		if (
			cachedGeoKey &&
			cachedGeoKey.items === items &&
			cachedGeoKey.w === width &&
			cachedGeoKey.h === height
		) {
			return cachedRowGeo;
		}
		const geo: Array<{ y: number; h: number }> = [];
		let cursorY = synced ? Math.round(height * 0.44) : 12;
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			if (item.kind === 'break') {
				geo.push({ y: cursorY, h: 24 });
				cursorY += 24 + rowGap;
				continue;
			}
			if (item.kind === 'plain') {
				const layout = createLyricLayout(cr, item.text || ' ', leadSize * 0.85, false, contentW, 'center');
				const h = Math.max(20, (layout ? layout.height : 22) + 4);
				geo.push({ y: cursorY, h });
				cursorY += h + 6;
				continue;
			}
			let partY = 0;
			for (const part of item.group.parts) {
				const sz = part.background ? bgSize : leadSize;
				const layout = createLyricLayout(cr, part.x, sz, !part.background, contentW, 'left');
				partY += Math.max(18, layout ? layout.height : 22) + 3;
			}
			const h = Math.max(22, partY - 3);
			geo.push({ y: cursorY, h });
			cursorY += h + rowGap;
		}
		totalContentH = cursorY + Math.round(height * 0.45);
		cachedGeoKey = { items, w: width, h: height };
		cachedRowGeo = geo;
		return geo;
	}

	function draw(widget: any, cr: any, width: number, height: number) {
		if (status !== 'ready' || items.length === 0) return;

		const reduced = isReducedMotion();
		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;

		const padX = 16;
		const contentW = Math.max(80, width - padX * 2);
		const nowSec = synced ? getTime() : -1;
		const centreIdx = synced ? findCentreItemIndex(items, nowSec) : -1;

		const leadSize = Math.max(15, Math.min(18, Math.round(width / 15.5)));
		const bgSize = Math.max(12, Math.round(leadSize * 0.78));
		const rowGap = 15;

		const rowGeo = ensureRowGeometry(cr, width, height, contentW, leadSize, bgSize, rowGap);
		if (synced && centreIdx >= 0 && rowGeo[centreIdx]) {
			const activeRow = rowGeo[centreIdx];
			targetScrollY = Math.max(0, activeRow.y + activeRow.h / 2 - height * 0.44);
			if (!scrollInitialized || reduced) {
				scrollY = targetScrollY;
				scrollInitialized = true;
			} else if (
				following &&
				!paused &&
				mapped &&
				(Math.abs(scrollY - targetScrollY) > 0.25 || !rowFocus.has(centreIdx))
			) {
				animator.wake();
			}
		}

		interface VisibleRow {
			item: LyricDisplayItem;
			y: number;
			h: number;
			idx: number;
			partLayouts: Array<{
				layout: any;
				h: number;
				part: any;
				yOff: number;
			}>;
		}

		const measured: VisibleRow[] = [];
		for (let i = 0; i < items.length; i++) {
			const g = rowGeo[i];
			const drawY = g.y - scrollY;
			if (drawY + g.h < -18 || drawY > height + 18) continue;

			const item = items[i];

			if (item.kind === 'break') {
				measured.push({ item, y: g.y, h: g.h, idx: i, partLayouts: [] });
				continue;
			}

			if (item.kind === 'plain') {
				const layout = createLyricLayout(cr, item.text || ' ', leadSize * 0.85, false, contentW, 'center');
				measured.push({
					item,
					y: g.y,
					h: g.h,
					idx: i,
					partLayouts: layout ? [{ layout, h: layout.height, part: null, yOff: 2 }] : []
				});
				continue;
			}

			let partY = 0;
			const partLayouts: VisibleRow['partLayouts'] = [];
			for (const part of item.group.parts) {
				const sz = part.background ? bgSize : leadSize;
				const rtl = isRtlText(part.x);
				const align: 'left' | 'center' | 'right' =
					part.side === 0
						? 'center'
						: (part.side < 0) !== rtl
							? 'left'
							: 'right';
				const layout = createLyricLayout(cr, part.x, sz, !part.background, contentW, align);
				const ph = Math.max(18, layout ? layout.height : 22);
				if (layout) {
					partLayouts.push({ layout, h: ph, part, yOff: partY });
				}
				partY += ph + 3;
			}
			measured.push({ item, y: g.y, h: g.h, idx: i, partLayouts });
		}

		const isBrightAccent = (c: Rgb01) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] > 0.58;
		const [r1, g1, b1] =
			pal.highContrast || (pal.isLight && isBrightAccent(accentRgb)) ? pal.primary : accentRgb;
		const [r2, g2, b2] =
			pal.highContrast || (pal.isLight && isBrightAccent(accentRgb2)) ? pal.secondary : accentRgb2;
		const nextHits: Array<{ y0: number; y1: number; timeSec: number }> = [];

		for (let i = 0; i < measured.length; i++) {
			const row = measured[i];
			const drawY = row.y - scrollY;

			if (row.item.kind !== 'plain') {
				nextHits.push({ y0: drawY - 4, y1: drawY + row.h + 4, timeSec: row.item.t });
			}

			const midY = drawY + row.h / 2;
			const topFade = Math.max(0, Math.min(1, midY / 44));
			const botFade = Math.max(0, Math.min(1, (height - midY) / 48));
			const edgeAlpha = synced ? Math.min(topFade, botFade) : Math.min(1, botFade);
			if (edgeAlpha <= 0.01) continue;

			const focus = synced ? (rowFocus.get(row.idx) ?? (row.idx === centreIdx ? 1 : 0)) : 0;
			const isActive = synced && row.idx === centreIdx;
			const isPast = synced && row.idx < centreIdx;
			const isHovered = nextHits.length - 1 === hoveredRowIdx && canSeek && row.item.kind !== 'plain';

			if (isHovered) {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.08 * edgeAlpha);
				cr.rectangle(8, drawY - 4, width - 16, row.h + 8);
				cr.fill();
			}

			if (row.item.kind === 'break') {
				const span = Math.max(0.1, row.item.e - row.item.t);
				const prog = isActive ? Math.max(0, Math.min(1, (nowSec - row.item.t) / span)) : isPast ? 1 : 0;
				const cx = width / 2;
				const cy = drawY + row.h / 2;
				for (let d = 0; d < 3; d++) {
					const dotProg = Math.max(0, Math.min(1, prog * 3 - d));
					const pulse = isActive && !reduced ? 0.4 * Math.sin(nowSec * 3.5 + d * 0.9) : 0;
					const rad = 3.0 + (isActive ? dotProg * 1.3 + Math.max(0, pulse) : 0);
					const dx = cx + (d - 1) * 14;
					cr.newSubPath();
					cr.arc(dx, cy, rad, 0, Math.PI * 2);
					if (isActive) {
						cr.setSourceRGBA(r1, g1, b1, (0.35 + dotProg * 0.63) * edgeAlpha);
					} else {
						cr.setSourceRGBA(fgR, fgG, fgB, 0.28 * edgeAlpha);
					}
					cr.fill();
				}
				continue;
			}

			if (row.item.kind === 'plain') {
				const pl = row.partLayouts[0];
				if (pl) {
					pl.layout.draw(cr, padX, drawY + pl.yOff, [fgR, fgG, fgB, 0.88 * edgeAlpha]);
				}
				continue;
			}

			const rowScale = reduced ? 1 : 1 + focus * 0.035;
			cr.save();
			if (rowScale !== 1) {
				cr.translate(width / 2, drawY + row.h / 2);
				cr.scale(rowScale, rowScale);
				cr.translate(-width / 2, -(drawY + row.h / 2));
			}

			for (const pl of row.partLayouts) {
				const part = pl.part;
				const py = drawY + pl.yOff;
				const [ar, ag, ab] = part.side > 0 ? [r2, g2, b2] : [r1, g1, b1];
				const hasWordSync = Boolean(part.w && part.w.length > 0);
				const partActive = isActive || (part.background && nowSec >= part.t && nowSec < part.e);

				const baseRest = !following ? 0.72 : isPast ? 0.4 : 0.32;
				const restAlpha = !hasWordSync
					? isActive
						? reduced
							? 0.98
							: baseRest + focus * (0.98 - baseRest)
						: baseRest + focus * (0.46 - baseRest)
					: reduced && isActive
						? 0.98
						: baseRest + focus * (0.46 - baseRest);

				const lr = fgR + (ar - fgR) * focus;
				const lg = fgG + (ag - fgG) * focus;
				const lb = fgB + (ab - fgB) * focus;
				pl.layout.draw(cr, padX, py, [lr, lg, lb, restAlpha * edgeAlpha]);

				if (hasWordSync && partActive && !reduced) {
					const fillRatio = computePartFillRatio(part, nowSec);
					if (fillRatio > 0.002) {
						const lineCount = Math.max(1, pl.layout.lineCount);
						const lineH = pl.h / lineCount;
						const rtl = isRtlText(part.x);
						const totalProgress = fillRatio * lineCount;

						for (let li = 0; li < lineCount; li++) {
							const lineFill = Math.max(0, Math.min(1, totalProgress - li));
							if (lineFill <= 0) continue;

							const ly = py + li * lineH;
							const clipW = contentW * lineFill;
							const clipX = rtl ? padX + (contentW - clipW) : padX;

							cr.save();
							cr.rectangle(clipX, ly - 2, clipW + 2, lineH + 4);
							cr.clip();
							pl.layout.draw(cr, padX, py, [ar, ag, ab, 0.98 * edgeAlpha]);
							cr.restore();
						}
					}
				}
			}

			cr.restore();
		}

		if (attributionName) {
			const footY = totalContentH - Math.round(height * 0.45) + 8 - scrollY;
			if (footY > -20 && footY < height + 20) {
				const footLayout = createLyricLayout(cr, `Lyrics · ${attributionName}`, 11, false, contentW, 'center');
				if (footLayout) {
					footLayout.draw(cr, padX, footY, [fgR, fgG, fgB, 0.5]);
				}
			}
		}

		hitRows = nextHits;
	}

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
			cachedGeoKey = null;
			cachedRowGeo = [];
			hitRows = [];
			area = null;
		};
	});

	$effect(() => {
		void status;
		void groups;
		void plainLines;
		void playing;
		void paused;
		void rate;
		void syncKind;
		void accentRgb;
		void desktopStyle.themeRevision;
		clearBoundaryTimer();
		if (status !== 'ready') {
			scrollInitialized = false;
			scrollY = 0;
			hoveredRowIdx = -1;
			rowFocus.clear();
			following = true;
			currentLyricText = '';
			animator.stop();
			return;
		}
		if (paused || !mapped) {
			animator.stop();
			return;
		}
		if (!isReducedMotion()) {
			animator.wake();
		} else if (synced && playing) {
			const nowSec = getTime();
			armBoundaryTimer(nowSec, findCentreItemIndex(items, nowSec));
		} else {
			animator.stop();
		}
		area?.queue_draw?.();
	});
</script>

<overlay
	hexpand
	vexpand
	accessible-role="region"
	aria-label={containerAriaLabel}
>
	<box type="child" class="media-lyrics-stage" orientation="vertical" hexpand vexpand>
		{#if status === 'ready'}
			{#if !synced}
				<label class="shell-pop-sub" halign="center" margin-top={6}>Unsynced lyrics</label>
			{/if}
			<drawingarea
				{@attach attachCanvas}
				accessible-role="status"
				aria-label={containerAriaLabel}
				focusable={canSeek && synced}
				can-focus={canSeek && synced}
				hexpand
				vexpand
				onclick={(e: { offsetY: number }) => {
					if (!canSeek || !synced) return;
					const hit = hitRows.find((r) => e.offsetY >= r.y0 && e.offsetY <= r.y1);
					if (hit) {
						following = true;
						onseek?.(hit.timeSec);
						if (!paused && mapped) {
							if (isReducedMotion()) {
								area?.queue_draw?.();
							} else {
								animator.wake();
							}
						}
					}
				}}
				onkeydown={(e: { key: string; preventDefault(): void }) => {
					if (status !== 'ready') return false;
					const h = area?.get_height?.() || 240;
					const maxScroll = Math.max(0, totalContentH - h);
					if (e.key === 'ArrowDown' || e.key === 'PageDown') {
						const step = e.key === 'PageDown' ? Math.max(96, h * 0.6) : 44;
						if (synced) following = false;
						scrollY = Math.max(0, Math.min(maxScroll, scrollY + step));
						scrollVy = 0;
						area?.queue_draw?.();
						e.preventDefault();
						return true;
					}
					if (e.key === 'ArrowUp' || e.key === 'PageUp') {
						const step = e.key === 'PageUp' ? Math.max(96, h * 0.6) : 44;
						if (synced) following = false;
						scrollY = Math.max(0, Math.min(maxScroll, scrollY - step));
						scrollVy = 0;
						area?.queue_draw?.();
						e.preventDefault();
						return true;
					}
					if ((e.key === 'Enter' || e.key === ' ') && canSeek && synced) {
						const midY = h * 0.45;
						const targetHit =
							(hoveredRowIdx >= 0 ? hitRows[hoveredRowIdx] : undefined) ??
							hitRows.find((r) => r.y1 >= midY) ??
							hitRows[0];
						if (targetHit) {
							following = true;
							onseek?.(targetHit.timeSec);
							if (!paused && mapped) {
								if (isReducedMotion()) area?.queue_draw?.();
								else animator.wake();
							}
							e.preventDefault();
							return true;
						}
					}
					return false;
				}}
				onscroll={(e: { dy: number; preventDefault(): void }) => {
					if (status !== 'ready') return false;
					const h = area?.get_height?.() || 240;
					const maxScroll = Math.max(0, totalContentH - h);
					if (synced) following = false;
					scrollY = Math.max(0, Math.min(maxScroll, scrollY + e.dy * 38));
					scrollVy = 0;
					area?.queue_draw?.();
					e.preventDefault();
					return true;
				}}
				onpointermove={(e: { offsetY: number }) => {
					const idx = hitRows.findIndex((r) => e.offsetY >= r.y0 && e.offsetY <= r.y1);
					if (idx !== hoveredRowIdx) {
						hoveredRowIdx = idx;
						area?.queue_draw?.();
					}
				}}
				onpointerleave={() => {
					if (hoveredRowIdx !== -1) {
						hoveredRowIdx = -1;
						area?.queue_draw?.();
					}
				}}
			/>
		{:else if status === 'loading'}
			<box orientation="vertical" spacing={8} halign="center" valign="center" vexpand hexpand>
				<MatIcon name="lyrics" size={28} class="shell-primary-icon" />
				<label class="shell-pop-sub">Finding synchronized lyrics…</label>
			</box>
		{:else if status === 'instrumental'}
			<box orientation="vertical" spacing={8} halign="center" valign="center" vexpand hexpand>
				<MatIcon name="piano" size={30} class="shell-primary-icon" />
				<label class="shell-pop-title">Instrumental</label>
				<label class="shell-pop-sub">Enjoy the music</label>
			</box>
		{:else if status === 'error'}
			<box orientation="vertical" spacing={8} halign="center" valign="center" vexpand hexpand>
				<MatIcon name="cloud_off" size={28} class="shell-muted" />
				<label class="shell-pop-sub">Lyrics unavailable</label>
				{#if onretry}
					<button class="shell-chip sm" aria-label="Retry loading lyrics" onclick={() => onretry?.()}>
						Retry
					</button>
				{/if}
			</box>
		{:else}
			<box orientation="vertical" spacing={8} halign="center" valign="center" vexpand hexpand>
				<MatIcon name="lyrics" size={28} class="shell-muted" />
				<label class="shell-pop-sub">No lyrics found</label>
			</box>
		{/if}
	</box>

	{#if synced && !following}
		<button
			type="overlay"
			class="shell-chip sm on"
			halign="center"
			valign="end"
			margin-bottom={10}
			aria-label="Follow playback lyrics"
			tooltip="Resume automatic lyrics scrolling"
			onclick={resumeFollow}
		>
			<box spacing={5} valign="center">
				<MatIcon name="my_location" size={14} />
				<label>Follow playback</label>
			</box>
		</button>
	{/if}
</overlay>
