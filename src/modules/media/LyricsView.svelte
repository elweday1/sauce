<script lang="ts">
	/**
	 * Native GTK4 Synchronized Karaoke Lyrics View (`src/modules/media/LyricsView.svelte`).
	 *
	 * - Uses a native GTK4 `<scrolledwindow>` so Wayland touchpad pixel scrolling, kinetic
	 *   deceleration, rubber-band overshoot, and GPU glyph atlas rendering run 100% in GTK4 C.
	 * - Uses Pango markup karaoke (`buildWordSyncMarkup`) with surrogate-safe char splits and
	 *   guaranteed 100% completion on the final word.
	 * - Respects `isReducedMotion()`, freezes at 0 Hz when `paused` or between line boundaries
	 *   for line-synced lyrics, and exposes the active lyric line via reactive `aria-label`.
	 */
	import {
		buildLyricsItems,
		buildWordSyncMarkup,
		computePartFillRatio,
		escapePangoMarkup,
		findCentreItemIndex,
		isRtlText,
		type LyricDisplayItem,
		type LyricGroup,
		type LyricPart,
		type LyricsSyncKind
	} from './lyrics.ts';
	import { MatIcon, sampleWidgetPalette, type Rgb01 } from '#ui';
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

	let scrollerWidget: any = null;
	let contentBoxWidget: any = null;
	let vadj: any = null;
	const rowWidgets = new Map<number, any>();

	let mapped = $state(false);
	let following = $state(true);
	let activeIdx = $state(-1);
	let activeNowSec = $state(0);
	let breakStep = $state(-1);
	let currentLyricText = $state('');
	let resolvedHex1 = $state('#bad1e5');
	let resolvedHex2 = $state('#8fbceb');

	let programmaticScroll = false;
	let autoScrollActive = false;
	let scrollInitialized = false;
	let lastKaraokeSig = '';
	let lastBreakStep = -1;
	let lastCentreIdx = -2;
	let boundaryTimer: ReturnType<typeof setTimeout> | null = null;

	function rgb01ToHex(rgb: Rgb01): string {
		const toByte = (v: number) =>
			Math.max(0, Math.min(255, Math.round((Number.isFinite(v) ? v : 0) * 255)))
				.toString(16)
				.padStart(2, '0');
		return `#${toByte(rgb[0])}${toByte(rgb[1])}${toByte(rgb[2])}`;
	}

	function refreshAccentPalette(): void {
		const target = scrollerWidget ?? contentBoxWidget;
		if (!target) {
			resolvedHex1 = rgb01ToHex(accentRgb);
			resolvedHex2 = rgb01ToHex(accentRgb2);
			return;
		}
		const pal = sampleWidgetPalette(target);
		const isBrightAccent = (c: Rgb01) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] > 0.58;
		const c1: Rgb01 =
			pal.highContrast || (pal.isLight && isBrightAccent(accentRgb)) ? pal.primary : accentRgb;
		const c2: Rgb01 =
			pal.highContrast || (pal.isLight && isBrightAccent(accentRgb2)) ? pal.secondary : accentRgb2;
		resolvedHex1 = rgb01ToHex(c1);
		resolvedHex2 = rgb01ToHex(c2);
	}

	const containerAriaLabel = $derived.by(() => {
		if (status === 'loading') return 'Lyrics: loading synchronized lyrics';
		if (status === 'instrumental') return 'Lyrics: instrumental track';
		if (status === 'error') return 'Lyrics unavailable';
		if (status === 'none' || status === 'idle') return 'No lyrics found';
		if (currentLyricText) return `Current lyric: ${currentLyricText}`;
		if (plainLines.length > 0) return `Lyrics: ${plainLines.slice(0, 2).join(' / ')}`;
		return 'Synchronized lyrics';
	});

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

	function setScrollValue(next: number): void {
		if (!vadj || typeof vadj.set_value !== 'function') return;
		programmaticScroll = true;
		try {
			vadj.set_value(next);
		} finally {
			programmaticScroll = false;
		}
	}

	function cancelKineticInertia(): void {
		if (!scrollerWidget || typeof scrollerWidget.set_kinetic_scrolling !== 'function') return;
		try {
			scrollerWidget.set_kinetic_scrolling(false);
			scrollerWidget.set_kinetic_scrolling(true);
		} catch {
			// ignore
		}
	}

	function computeTargetScrollY(idx: number): number | null {
		if (!vadj || !contentBoxWidget || !scrollerWidget || idx < 0) return null;
		const rowWidget = rowWidgets.get(idx);
		if (!rowWidget) return null;

		const upper = Number(vadj.get_upper?.() ?? 0);
		const pageSize = Number(vadj.get_page_size?.() ?? scrollerWidget.get_height?.() ?? 0);
		if (!Number.isFinite(upper) || !Number.isFinite(pageSize) || pageSize <= 0) return null;
		const maxScroll = Math.max(0, upper - pageSize);

		let rowY: number | null = null;
		let rowH: number | null = null;
		if (typeof rowWidget.compute_bounds === 'function') {
			try {
				const res = rowWidget.compute_bounds(contentBoxWidget);
				const ok = Array.isArray(res) ? res[0] : Boolean(res);
				const rect = Array.isArray(res) ? res[1] : null;
				if (ok && rect && typeof rect.get_y === 'function' && typeof rect.get_height === 'function') {
					const y = Number(rect.get_y());
					const h = Number(rect.get_height());
					if (Number.isFinite(y) && Number.isFinite(h) && h > 0) {
						rowY = y;
						rowH = h;
					}
				}
			} catch {
				// fallback below
			}
		}
		if (rowY === null || rowH === null) {
			try {
				const alloc = rowWidget.get_allocation?.();
				if (alloc && Number.isFinite(alloc.y) && Number.isFinite(alloc.height) && alloc.height > 0) {
					rowY = Number(alloc.y);
					rowH = Number(alloc.height);
				}
			} catch {
				return null;
			}
		}
		if (rowY === null || rowH === null) return null;
		return Math.max(0, Math.min(maxScroll, rowY + rowH / 2 - pageSize * 0.44));
	}

	function syncActiveLyricLabel(cIdx: number): void {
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

	function buildKaraokeSig(cIdx: number, nowSec: number): { sig: string; animating: boolean } {
		const cur = cIdx >= 0 ? items[cIdx] : null;
		if (!cur || cur.kind !== 'line') return { sig: `${cIdx}|`, animating: false };
		let sig = `${cIdx}|`;
		let animating = false;
		for (let pi = 0; pi < cur.group.parts.length; pi++) {
			const part = cur.group.parts[pi];
			if (!part.w || part.w.length === 0) continue;
			const partActive = pi === 0 || !part.background || (nowSec >= part.t && nowSec < part.e);
			if (!partActive) continue;
			const ratio = computePartFillRatio(part, nowSec);
			const endSec = getPartEndSec(part);
			if (nowSec < endSec + 0.08 && ratio < 0.999) {
				animating = true;
			}
			const cpLen = Math.max(1, Array.from(part.x).length);
			const split = ratio >= 0.999 ? cpLen : ratio <= 0.001 ? 0 : Math.round(ratio * cpLen);
			sig += `${pi}:${split};`;
		}
		return { sig, animating };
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
			nextSec = Math.max(nowSec + 0.02, nextItem.t - 0.18);
		}
		const cur = cIdx >= 0 ? items[cIdx] : null;
		if (cur?.kind === 'break' && cur.e > nowSec) {
			const span = Math.max(0.1, cur.e - cur.t);
			const stepDur = span / 3;
			const curStep = Math.floor(Math.max(0, nowSec - cur.t) / stepDur);
			const nextDotT = cur.t + (curStep + 1) * stepDur;
			nextSec = nextSec === null ? Math.min(cur.e, nextDotT) : Math.min(nextSec, cur.e, nextDotT);
		} else if (cur?.kind === 'line') {
			for (const p of cur.group.parts) {
				if (p.background && p.t > nowSec) {
					nextSec = nextSec === null ? p.t : Math.min(nextSec, p.t);
				} else if (p.background && p.e > nowSec) {
					nextSec = nextSec === null ? p.e : Math.min(nextSec, p.e);
				}
			}
		}
		return nextSec;
	}

	function syncNow(snap = false): void {
		if (!synced || status !== 'ready') return;
		const nowSec = getTime();
		const cIdx = findCentreItemIndex(items, nowSec);
		if (cIdx !== lastCentreIdx) {
			lastCentreIdx = cIdx;
			activeIdx = cIdx;
			syncActiveLyricLabel(cIdx);
			if (following) autoScrollActive = true;
		}
		const { sig } = buildKaraokeSig(cIdx, nowSec);
		if (sig !== lastKaraokeSig || snap) {
			lastKaraokeSig = sig;
			activeNowSec = nowSec;
		}
		const cur = cIdx >= 0 ? items[cIdx] : null;
		if (cur?.kind === 'break') {
			const span = Math.max(0.1, cur.e - cur.t);
			const prog = Math.max(0, Math.min(1, (nowSec - cur.t) / span));
			const step = Math.min(3, Math.floor(prog * 3) + 1);
			if (step !== lastBreakStep) {
				lastBreakStep = step;
				breakStep = step;
			}
		} else if (lastBreakStep !== -1) {
			lastBreakStep = -1;
			breakStep = -1;
		}
		if (snap && following && cIdx >= 0) {
			const target = computeTargetScrollY(cIdx);
			if (target !== null) {
				setScrollValue(target);
				scrollInitialized = true;
				autoScrollActive = false;
			}
		}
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
			if (!scrollerWidget || !mapped || paused || status !== 'ready' || !synced || !playing) return;
			syncNow(isReducedMotion());
			if (!isReducedMotion()) {
				animator.wake();
			} else {
				const fireSec = getTime();
				armBoundaryTimer(fireSec, findCentreItemIndex(items, fireSec));
			}
		}, delayMs);
	}

	function handleUserScrollStart(): boolean {
		if (synced && following) {
			following = false;
			autoScrollActive = false;
		}
		return false;
	}

	function resumeFollow(): void {
		cancelKineticInertia();
		following = true;
		autoScrollActive = true;
		if (!mapped || paused || status !== 'ready' || !synced) return;
		if (isReducedMotion()) {
			syncNow(true);
		} else {
			syncNow(false);
			animator.wake();
		}
	}

	function seekToRow(timeSec: number): void {
		if (!canSeek || !synced) return;
		cancelKineticInertia();
		following = true;
		autoScrollActive = true;
		onseek?.(timeSec);
		if (!mapped || paused) return;
		if (isReducedMotion()) {
			lastCentreIdx = -2;
			lastKaraokeSig = '';
			syncNow(true);
		} else {
			lastCentreIdx = -2;
			lastKaraokeSig = '';
			animator.wake();
		}
	}

	function renderPartMarkup(part: LyricPart, partActive: boolean): string {
		if (!partActive) {
			return escapePangoMarkup(part.x);
		}
		const activeHex = part.side > 0 ? resolvedHex2 : resolvedHex1;
		const hasWordSync = Boolean(part.w && part.w.length > 0);
		if (hasWordSync && !isReducedMotion()) {
			return buildWordSyncMarkup(part, activeNowSec, activeHex, '52%');
		}
		return `<span foreground="${activeHex}">${escapePangoMarkup(part.x)}</span>`;
	}

	const animator = createWidgetAnimator(
		(dt) => {
			if (!scrollerWidget || !mapped || status !== 'ready' || paused || !synced) {
				clearBoundaryTimer();
				return false;
			}

			const reduced = isReducedMotion();
			const nowSec = getTime();
			const cIdx = findCentreItemIndex(items, nowSec);
			let moving = false;

			if (cIdx !== lastCentreIdx) {
				lastCentreIdx = cIdx;
				activeIdx = cIdx;
				syncActiveLyricLabel(cIdx);
				if (following) autoScrollActive = true;
			}

			const cur = cIdx >= 0 ? items[cIdx] : null;
			if (cur?.kind === 'break') {
				const span = Math.max(0.1, cur.e - cur.t);
				const prog = Math.max(0, Math.min(1, (nowSec - cur.t) / span));
				const step = Math.min(3, Math.floor(prog * 3) + 1);
				if (step !== lastBreakStep) {
					lastBreakStep = step;
					breakStep = step;
				}
				if (playing && !reduced && nowSec < cur.e) {
					moving = true;
				}
			} else if (lastBreakStep !== -1) {
				lastBreakStep = -1;
				breakStep = -1;
			}

			if (!reduced) {
				const { sig, animating } = buildKaraokeSig(cIdx, nowSec);
				if (sig !== lastKaraokeSig) {
					lastKaraokeSig = sig;
					activeNowSec = nowSec;
				}
				if (playing && animating) {
					moving = true;
				}
			} else {
				const { sig } = buildKaraokeSig(cIdx, nowSec);
				if (sig !== lastKaraokeSig) {
					lastKaraokeSig = sig;
					activeNowSec = nowSec;
				}
			}

			if (following && autoScrollActive && cIdx >= 0) {
				const target = computeTargetScrollY(cIdx);
				if (target === null) {
					// Layout allocation may finish on next frame
					moving = true;
				} else if (reduced || !scrollInitialized) {
					setScrollValue(target);
					scrollInitialized = true;
					autoScrollActive = false;
				} else {
					const curScroll = Number(vadj?.get_value?.() ?? 0);
					const diff = target - curScroll;
					if (Math.abs(diff) < 0.6) {
						setScrollValue(target);
						autoScrollActive = false;
					} else {
						const alpha = 1 - Math.exp(-dt * 12);
						setScrollValue(curScroll + diff * alpha);
						moving = true;
					}
				}
			}

			if (!moving && playing) {
				armBoundaryTimer(nowSec, cIdx);
			} else if (moving) {
				clearBoundaryTimer();
			}
			return moving;
		},
		{ maxFps: 0, maxDt: 0.05, queueDraw: false }
	);

	const attachScroller = setup((widget: any) => {
		scrollerWidget = widget;
		const scope = new SignalScope();
		const disposeAnim = animator.attach(widget);

		const bindVadj = () => {
			vadj = widget.get_vadjustment?.() ?? null;
			if (!vadj) return;
			scope.connect(vadj, 'value-changed', () => {
				if (!programmaticScroll && following && synced) {
					following = false;
					autoScrollActive = false;
				}
			});
		};
		bindVadj();
		refreshAccentPalette();
		mapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;

		scope.connect(widget, 'map', () => {
			mapped = true;
			refreshAccentPalette();
			if (synced && status === 'ready') {
				syncNow(isReducedMotion() || !scrollInitialized);
				if (!paused) {
					if (!isReducedMotion()) animator.wake();
					else if (playing) armBoundaryTimer(getTime(), activeIdx);
				}
			}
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
			vadj = null;
			scrollerWidget = null;
		};
	});

	const attachContentBox = setup((widget: any) => {
		contentBoxWidget = widget;
		return () => {
			if (contentBoxWidget === widget) contentBoxWidget = null;
		};
	});

	function bindRow(idx: number) {
		return setup((widget: any) => {
			rowWidgets.set(idx, widget);
			return () => {
				if (rowWidgets.get(idx) === widget) {
					rowWidgets.delete(idx);
				}
			};
		});
	}

	$effect(() => {
		void status;
		void groups;
		void plainLines;
		void playing;
		void paused;
		void rate;
		void syncKind;
		void accentRgb;
		void accentRgb2;
		void desktopStyle.themeRevision;
		refreshAccentPalette();
		clearBoundaryTimer();
		if (status !== 'ready') {
			scrollInitialized = false;
			autoScrollActive = false;
			following = true;
			activeIdx = -1;
			activeNowSec = 0;
			breakStep = -1;
			lastCentreIdx = -2;
			lastKaraokeSig = '';
			lastBreakStep = -1;
			currentLyricText = '';
			animator.stop();
			return;
		}
		if (paused || !mapped) {
			animator.stop();
			return;
		}
		if (synced) {
			syncNow(isReducedMotion() || !scrollInitialized);
			if (!isReducedMotion()) {
				animator.wake();
			} else if (playing) {
				armBoundaryTimer(getTime(), activeIdx);
			} else {
				animator.stop();
			}
		} else {
			animator.stop();
		}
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
			<scrolledwindow
				{@attach attachScroller}
				class="lyrics-scroller"
				hexpand
				vexpand
				hscrollbar-policy="never"
				vscrollbar-policy="external"
				kinetic-scrolling={true}
				overlay-scrolling={true}
				propagate-natural-height={false}
				min-content-height={0}
				onscrollcapture={handleUserScrollStart}
			>
				<box
					{@attach attachContentBox}
					class="lyrics-list"
					orientation="vertical"
					spacing={8}
					hexpand
				>
					<box height-request={synced ? 58 : 6} can-target={false} />
					{#each items as item, idx (idx)}
						{#if item.kind === 'plain'}
							<label
								class="lyrics-row-text plain"
								wrap={true}
								wrap-mode="word-char"
								justify="center"
								xalign={0.5}
								hexpand
							>{item.text || ' '}</label>
						{:else if item.kind === 'break'}
							{@const isActive = idx === activeIdx}
							{@const isPast = synced && idx < activeIdx}
							<button
								{@attach bindRow(idx)}
								class="lyrics-row lyrics-break-row"
								class:active={isActive}
								class:past={isPast}
								focusable={canSeek && synced}
								cursor={canSeek && synced ? 'pointer' : undefined}
								onclick={() => seekToRow(item.t)}
							>
								<box halign="center" valign="center" spacing={10} height-request={20}>
									<box
										class="lyrics-break-dot"
										class:lit={isPast || (isActive && breakStep >= 1)}
										width-request={6}
										height-request={6}
										valign="center"
									/>
									<box
										class="lyrics-break-dot"
										class:lit={isPast || (isActive && breakStep >= 2)}
										width-request={6}
										height-request={6}
										valign="center"
									/>
									<box
										class="lyrics-break-dot"
										class:lit={isPast || (isActive && breakStep >= 3)}
										width-request={6}
										height-request={6}
										valign="center"
									/>
								</box>
							</button>
						{:else}
							{@const isActive = idx === activeIdx}
							{@const isPast = synced && idx < activeIdx}
							<button
								{@attach bindRow(idx)}
								class="lyrics-row"
								class:active={isActive}
								class:past={isPast}
								class:manual={!following}
								focusable={canSeek && synced}
								cursor={canSeek && synced ? 'pointer' : undefined}
								onclick={() => seekToRow(item.t)}
							>
								<box orientation="vertical" spacing={3} hexpand>
									{#each item.group.parts as part, pi (pi)}
										{@const rtl = isRtlText(part.x)}
										{@const align =
											part.side === 0 ? 'center' : (part.side < 0) !== rtl ? 'left' : 'right'}
										{@const xalign = align === 'center' ? 0.5 : align === 'right' ? 1 : 0}
										{@const partActive =
											isActive ||
											(part.background && activeNowSec >= part.t && activeNowSec < part.e)}
										<label
											use-markup={true}
											markup={renderPartMarkup(part, partActive)}
											class="lyrics-row-text"
											class:bg={part.background}
											class:active={partActive}
											wrap={true}
											wrap-mode="word-char"
											justify={align}
											{xalign}
											hexpand
										/>
									{/each}
								</box>
							</button>
						{/if}
					{/each}
					{#if attributionName}
						<label class="lyrics-attribution" halign="center" margin-top={6}>
							Lyrics · {attributionName}
						</label>
					{/if}
					<box height-request={synced ? 74 : 14} can-target={false} />
				</box>
			</scrolledwindow>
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
