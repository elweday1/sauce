<script lang="ts">
	/**
	 * Accessible Synchronized Karaoke Lyrics View (`src/ui/LyricsView.svelte`).
	 *
	 * - Respects `isReducedMotion()` (instant scroll snaps, zero scale/pulse motion).
	 * - Accepts optional `paused?: boolean` prop (freezes animator at 0 Hz when locked/DPMS-off).
	 * - Exposes the active lyric line text via reactive `aria-label` for Orca / AT-SPI2 screen readers.
	 * - Samples widget foreground color cleanly via `sampleWidgetPalette(widget)`.
	 */
	import { createWidgetAnimator, getGI, isReducedMotion, setup, SignalScope } from '#gtk';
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

	let {
		status = 'idle',
		groups = [],
		plainLines = [],
		syncKind = 'line',
		attributionName = '',
		playing = false,
		paused = false,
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
	let following = $state(true);
	let currentLyricText = $state('');
	let scrollY = 0;
	let scrollVy = 0;
	let targetScrollY = 0;
	let scrollInitialized = false;
	let hitRows: Array<{ y0: number; y1: number; timeSec: number }> = [];
	let totalContentH = 0;
	let hoveredRowIdx = -1;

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
		if (!paused) animator.wake();
	}

	let lastDrawnCentre = -2;
	let lastDrawnFillStep = -1;
	let lastDrawnScroll = -9999;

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
			if (!area || status !== 'ready' || paused) return false;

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
				rowFocus.clear();
				if (cIdx >= 0) rowFocus.set(cIdx, 1);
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
				moving = true;
				if (cIdx !== lastDrawnCentre) {
					lastDrawnCentre = cIdx;
					lastDrawnFillStep = -1;
					needsDraw = true;
				}
				const cur = cIdx >= 0 ? items[cIdx] : null;
				if (!reduced) {
					if (cur?.kind === 'break') {
						needsDraw = true;
					} else if (cur?.kind === 'line') {
						const lead = cur.group.parts[0];
						const step = lead ? Math.round(computePartFillRatio(lead, nowSec) * 120) : -1;
						if (step !== lastDrawnFillStep) {
							lastDrawnFillStep = step;
							needsDraw = true;
						}
					}
				}
			}

			if (needsDraw) {
				lastDrawnScroll = scrollY;
				w.queue_draw?.();
			}
			return moving;
		},
		{ maxFps: 60, maxDt: 0.05, queueDraw: false }
	);

	const fontDescCache = new Map<string, unknown>();
	function getFontDesc(fontSizePx: number, bold: boolean) {
		const key = `${Math.round(fontSizePx * 0.76)}:${bold ? 1 : 0}`;
		const cached = fontDescCache.get(key);
		if (cached) return cached;
		const Pango = getGI('Pango', '1.0');
		if (!Pango?.FontDescription) return null;
		const fd = Pango.FontDescription.from_string(
			`Adwaita Sans ${bold ? 'SemiBold' : 'Medium'} ${Math.round(fontSizePx * 0.76)}`
		);
		fontDescCache.set(key, fd);
		return fd;
	}

	function createPangoLayout(
		cr: any,
		text: string,
		fontSizePx: number,
		bold: boolean,
		maxWidth: number,
		align: number
	) {
		const PangoCairo = getGI('PangoCairo', '1.0');
		const Pango = getGI('Pango', '1.0');
		const fd = getFontDesc(fontSizePx, bold);
		if (!PangoCairo?.create_layout || !Pango || !fd) return null;
		const layout = PangoCairo.create_layout(cr);
		layout.set_font_description(fd);
		layout.set_width(Math.max(60, Math.floor(maxWidth)) * (Pango.SCALE ?? 1024));
		layout.set_wrap(Pango.WrapMode?.WORD_CHAR ?? 2);
		layout.set_alignment(align);
		layout.set_text(text, -1);
		return layout;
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
		rowGap: number,
		Pango: any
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
				const layout = createPangoLayout(cr, item.text || ' ', leadSize * 0.85, false, contentW, Pango.Alignment.CENTER);
				const [, logical] = layout ? layout.get_pixel_extents() : [null, { height: 22 }];
				const h = Math.max(20, logical.height + 4);
				geo.push({ y: cursorY, h });
				cursorY += h + 6;
				continue;
			}
			let partY = 0;
			for (const part of item.group.parts) {
				const sz = part.background ? bgSize : leadSize;
				const layout = createPangoLayout(cr, part.x, sz, !part.background, contentW, Pango.Alignment.LEFT);
				const [, logical] = layout ? layout.get_pixel_extents() : [null, { height: 22 }];
				partY += Math.max(18, logical.height) + 3;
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

		const PangoCairo = getGI('PangoCairo', '1.0');
		const Pango = getGI('Pango', '1.0');
		if (!PangoCairo?.show_layout || !Pango) return;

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

		const rowGeo = ensureRowGeometry(cr, width, height, contentW, leadSize, bgSize, rowGap, Pango);
		if (synced && centreIdx >= 0 && rowGeo[centreIdx]) {
			const activeRow = rowGeo[centreIdx];
			targetScrollY = Math.max(0, activeRow.y + activeRow.h / 2 - height * 0.44);
			if (!scrollInitialized || reduced) {
				scrollY = targetScrollY;
				scrollInitialized = true;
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
				const layout = createPangoLayout(cr, item.text || ' ', leadSize * 0.85, false, contentW, Pango.Alignment.CENTER);
				const [, logical] = layout ? layout.get_pixel_extents() : [null, { height: 22 }];
				measured.push({
					item,
					y: g.y,
					h: g.h,
					idx: i,
					partLayouts: layout ? [{ layout, h: logical.height, part: null, yOff: 2 }] : []
				});
				continue;
			}

			let partY = 0;
			const partLayouts: VisibleRow['partLayouts'] = [];
			for (const part of item.group.parts) {
				const sz = part.background ? bgSize : leadSize;
				const rtl = isRtlText(part.x);
				const align =
					part.side === 0
						? Pango.Alignment.CENTER
						: (part.side < 0) !== rtl
							? Pango.Alignment.LEFT
							: Pango.Alignment.RIGHT;
				const layout = createPangoLayout(cr, part.x, sz, !part.background, contentW, align);
				const [, logical] = layout ? layout.get_pixel_extents() : [null, { height: 22 }];
				const ph = Math.max(18, logical.height);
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
					cr.save();
					cr.moveTo(padX, drawY + pl.yOff);
					cr.setSourceRGBA(fgR, fgG, fgB, 0.88 * edgeAlpha);
					PangoCairo.show_layout(cr, pl.layout);
					cr.restore();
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

				const baseRest = !following ? 0.72 : isPast ? 0.4 : 0.32;
				const restAlpha = reduced && isActive ? 0.98 : baseRest + focus * (0.46 - baseRest);

				cr.save();
				cr.moveTo(padX, py);
				const lr = fgR + (ar - fgR) * focus;
				const lg = fgG + (ag - fgG) * focus;
				const lb = fgB + (ab - fgB) * focus;
				cr.setSourceRGBA(lr, lg, lb, restAlpha * edgeAlpha);
				PangoCairo.show_layout(cr, pl.layout);
				cr.restore();

				const partActive = isActive || (part.background && nowSec >= part.t && nowSec < part.e);
				if (partActive && !reduced) {
					const fillRatio = computePartFillRatio(part, nowSec);
					if (fillRatio > 0.002) {
						const lineCount = Math.max(1, pl.layout.get_line_count?.() ?? 1);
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
							cr.moveTo(padX, py);
							cr.setSourceRGBA(ar, ag, ab, 0.98 * edgeAlpha);
							PangoCairo.show_layout(cr, pl.layout);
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
				const footLayout = createPangoLayout(cr, `Lyrics · ${attributionName}`, 11, false, contentW, Pango.Alignment.CENTER);
				if (footLayout) {
					cr.save();
					cr.moveTo(padX, footY);
					cr.setSourceRGBA(fgR, fgG, fgB, 0.5);
					PangoCairo.show_layout(cr, footLayout);
					cr.restore();
				}
			}
		}

		hitRows = nextHits;
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const disposeAnim = animator.attach(widget);
		const scope = new SignalScope();

		const Gtk = getGI('Gtk', '4.0');
		if (Gtk) {
			const click = new Gtk.GestureClick();
			click.set_button?.(1);
			scope.connect(click, 'released', (_g: any, _n: number, _x: number, y: number) => {
				if (!canSeek || !synced) return;
				const hit = hitRows.find((r) => y >= r.y0 && y <= r.y1);
				if (hit) {
					following = true;
					onseek?.(hit.timeSec);
					if (!paused) animator.wake();
				}
			});
			widget.add_controller?.(click);
			scope.add(() => widget.remove_controller?.(click));

			const scroll = new Gtk.EventControllerScroll({
				flags: Gtk.EventControllerScrollFlags?.VERTICAL ?? 1
			});
			scope.connect(scroll, 'scroll', (_c: any, _dx: number, dy: number) => {
				if (status !== 'ready') return false;
				const h = widget.get_height?.() || 240;
				const maxScroll = Math.max(0, totalContentH - h);
				if (synced) following = false;
				scrollY = Math.max(0, Math.min(maxScroll, scrollY + dy * 38));
				scrollVy = 0;
				widget.queue_draw?.();
				return true;
			});
			widget.add_controller?.(scroll);
			scope.add(() => widget.remove_controller?.(scroll));

			const motion = new Gtk.EventControllerMotion();
			scope.connect(motion, 'motion', (_m: any, _x: number, y: number) => {
				const idx = hitRows.findIndex((r) => y >= r.y0 && y <= r.y1);
				if (idx !== hoveredRowIdx) {
					hoveredRowIdx = idx;
					widget.queue_draw?.();
				}
			});
			scope.connect(motion, 'leave', () => {
				if (hoveredRowIdx !== -1) {
					hoveredRowIdx = -1;
					widget.queue_draw?.();
				}
			});
			widget.add_controller?.(motion);
			scope.add(() => widget.remove_controller?.(motion));
		}

		if (!paused) animator.wake();

		return () => {
			disposeAnim();
			scope.dispose();
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void status;
		void groups;
		void plainLines;
		void playing;
		void paused;
		void syncKind;
		void accentRgb;
		if (status !== 'ready') {
			scrollInitialized = false;
			scrollY = 0;
			rowFocus.clear();
			following = true;
			currentLyricText = '';
		}
		if (!paused) animator.wake();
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
				hexpand
				vexpand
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
