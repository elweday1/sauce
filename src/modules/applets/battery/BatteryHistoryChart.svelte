<script lang="ts">
	/**
	 * Theme-Adaptive, Touch-Inspectable & Colorblind-Accessible Battery History Chart
	 * (`src/ui/BatteryHistoryChart.svelte`).
	 *
	 * - Samples live widget foreground & contrast mode via `widget.get_color()` so gridlines,
	 *   labels, and crosshairs render with full legibility on `paper` light theme & `high-contrast`.
	 * - Supports BOTH pointer hover (`EventControllerMotion`) AND touch tap/drag inspection
	 *   (`GestureClick` + `GestureDrag` with `cancel` cleanup) for 2-in-1 tablets.
	 * - Distinct dash styles AND marker shapes per state for colorblind accessibility:
	 *     - Charging / Plugged: solid line + diamond markers (`◆`)
	 *     - Discharging: long-dash line (`[8, 3]`) + circle markers (`●`)
	 *     - Low (<= 20%): tight dot-dash line (`[3, 2]`) + upward triangle markers (`▲`)
	 */
	import { getGI, setup, SignalScope } from '#gtk';
	import {
		classifySampleKind,
		segmentBatterySamples,
		translateBatteryState,
		type BatterySample,
		type BatterySegmentKind
	} from './battery-history.ts';
	import { MatIcon, sampleWidgetPalette, type Rgb01, type SampledWidgetPalette } from '#ui';

	let {
		samples = [],
		rangeStart = 0,
		rangeEnd = 1
	}: {
		samples: BatterySample[];
		rangeStart: number;
		rangeEnd: number;
	} = $props();

	interface HoverPoint {
		timeSec: number;
		percent: number;
		state: number;
		kind: BatterySegmentKind;
	}

	const WINDOW_SEC = 14400; // 4-hour visible window
	const PAD_L = 4;
	const PAD_R = 32;
	const PAD_T = 10;
	const PAD_B = 18;

	let windowOffsetFromEnd = $state(0);
	let hoverPoint = $state<HoverPoint | null>(null);
	let pinnedTouchPoint = $state(false);
	let area: any = null;

	const totalSpan = $derived(Math.max(WINDOW_SEC, rangeEnd - rangeStart));
	const maxBackOffset = $derived(Math.max(0, totalSpan - WINDOW_SEC));
	const viewEnd = $derived(Math.max(rangeStart + WINDOW_SEC, rangeEnd - windowOffsetFromEnd));
	const viewStart = $derived(viewEnd - WINDOW_SEC);

	const segmented = $derived(segmentBatterySamples(samples, 20));

	const headerText = $derived.by(() => {
		if (hoverPoint) {
			const d = new Date(hoverPoint.timeSec * 1000);
			const t = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
			return `${t} · ${Math.round(hoverPoint.percent)}% · ${translateBatteryState(hoverPoint.state)}`;
		}
		const s = new Date(viewStart * 1000).toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			hour12: false
		});
		const e =
			windowOffsetFromEnd === 0
				? 'now'
				: new Date(viewEnd * 1000).toLocaleTimeString(undefined, {
						hour: '2-digit',
						minute: '2-digit',
						hour12: false
					});
		return `History · ${s} – ${e}`;
	});

	const chartAriaLabel = $derived.by(() => {
		if (hoverPoint) {
			return `Battery history chart: ${headerText}`;
		}
		const latest = samples[samples.length - 1];
		if (!latest) return 'Battery history chart';
		return `Battery history chart, ${headerText}, latest ${Math.round(latest.percent)}% ${translateBatteryState(latest.state)}`;
	});

	function kindRgb(kind: BatterySegmentKind, pal: SampledWidgetPalette): Rgb01 {
		if (pal.highContrast) {
			if (kind === 'plugged') return [0.439, 0.882, 1.0]; // #70e1ff AAA
			if (kind === 'low') return [1.0, 0.478, 0.541]; // #ff7a8a AAA
			return [0.4, 1.0, 0.667]; // #66ffaa AAA
		}
		if (pal.isLight) {
			// High-contrast ink colors for `paper` light theme
			if (kind === 'plugged') return [0.118, 0.259, 0.659]; // deep cobalt
			if (kind === 'low') return [0.6, 0.106, 0.106]; // deep crimson
			return [0.078, 0.365, 0.2]; // deep forest
		}
		if (kind === 'plugged') return [0.56, 0.82, 0.96];
		if (kind === 'low') return [0.95, 0.38, 0.42];
		return [0.44, 0.86, 0.64];
	}

	function kindDash(kind: BatterySegmentKind): number[] {
		if (kind === 'plugged') return [];
		if (kind === 'low') return [3, 2];
		return [8, 3];
	}

	/** Draws a state-distinct marker shape: diamond (plugged), circle (normal), triangle (low). */
	function drawStateMarker(cr: any, kind: BatterySegmentKind, cx: number, cy: number, radius: number) {
		cr.newSubPath();
		if (kind === 'plugged') {
			// Diamond ◆
			cr.moveTo(cx, cy - radius * 1.15);
			cr.lineTo(cx + radius * 1.05, cy);
			cr.lineTo(cx, cy + radius * 1.15);
			cr.lineTo(cx - radius * 1.05, cy);
			cr.closePath();
		} else if (kind === 'low') {
			// Upward warning triangle ▲
			cr.moveTo(cx, cy - radius * 1.2);
			cr.lineTo(cx + radius * 1.15, cy + radius * 0.9);
			cr.lineTo(cx - radius * 1.15, cy + radius * 0.9);
			cr.closePath();
		} else {
			// Circle ●
			cr.arc(cx, cy, radius, 0, Math.PI * 2);
		}
	}

	function draw(widget: any, cr: any, width: number, height: number) {
		const chartW = Math.max(20, width - PAD_L - PAD_R);
		const chartH = Math.max(20, height - PAD_T - PAD_B);
		const pal = sampleWidgetPalette(widget);
		const [fgR, fgG, fgB] = pal.fg;

		const toX = (t: number) => PAD_L + ((t - viewStart) / WINDOW_SEC) * chartW;
		const toY = (pct: number) => PAD_T + (1 - Math.max(0, Math.min(100, pct)) / 100) * chartH;

		const gridAlpha = pal.highContrast ? 0.32 : pal.isLight ? 0.14 : 0.1;
		const labelAlpha = pal.highContrast ? 0.95 : pal.isLight ? 0.78 : 0.68;

		// Horizontal grid lines (100%, 50%, 0%) + right axis labels using widget foreground color
		cr.setLineWidth(pal.highContrast ? 1.2 : 1);
		cr.selectFontFace('Adwaita Mono', 0, 0);
		cr.setFontSize(9.5);
		for (const pct of [100, 50, 0]) {
			const y = Math.round(toY(pct)) + 0.5;
			cr.setSourceRGBA(fgR, fgG, fgB, gridAlpha);
			cr.moveTo(PAD_L, y);
			cr.lineTo(PAD_L + chartW, y);
			cr.stroke();

			cr.setSourceRGBA(fgR, fgG, fgB, labelAlpha);
			cr.moveTo(PAD_L + chartW + 4, y + 3);
			cr.showText(`${pct}%`);
		}

		// Clip to plot area
		cr.save();
		cr.rectangle(PAD_L, PAD_T - 5, chartW, chartH + 10);
		cr.clip();

		// Dashed suspend gap connectors (> 20m gaps)
		for (const [a, b] of segmented.gaps) {
			if (b.timeSec < viewStart || a.timeSec > viewEnd) continue;
			const [r, g, bl] = kindRgb(classifySampleKind(a), pal);
			cr.setSourceRGBA(r, g, bl, pal.highContrast ? 0.72 : 0.48);
			cr.setLineWidth(1.5);
			cr.setDash([2, 4], 0);
			cr.moveTo(toX(a.timeSec), toY(a.percent));
			cr.lineTo(toX(b.timeSec), toY(b.percent));
			cr.stroke();
			cr.setDash([], 0);
		}

		// Color + dash-pattern + marker-shape segments
		for (const seg of segmented.segments) {
			if (seg.samples.length === 0) continue;
			const firstT = seg.samples[0].timeSec;
			const lastT = seg.samples[seg.samples.length - 1].timeSec;
			if (lastT < viewStart || firstT > viewEnd) continue;

			const [r, g, b] = kindRgb(seg.kind, pal);
			if (seg.samples.length === 1) {
				drawStateMarker(cr, seg.kind, toX(seg.samples[0].timeSec), toY(seg.samples[0].percent), 3.0);
				cr.setSourceRGBA(r, g, b, 0.96);
				cr.fill();
				continue;
			}

			// Area fill under segment
			cr.newSubPath();
			cr.moveTo(toX(seg.samples[0].timeSec), PAD_T + chartH);
			for (const s of seg.samples) {
				cr.lineTo(toX(s.timeSec), toY(s.percent));
			}
			cr.lineTo(toX(lastT), PAD_T + chartH);
			cr.closePath();
			cr.setSourceRGBA(r, g, b, pal.highContrast ? 0.18 : pal.isLight ? 0.14 : 0.15);
			cr.fill();

			// State-distinct stroke dash pattern
			cr.setLineWidth(pal.highContrast || pal.diffNoColor ? 2.4 : 2.0);
			cr.setLineCap(1);
			cr.setLineJoin(1);
			cr.setDash(kindDash(seg.kind), 0);
			cr.setSourceRGBA(r, g, b, 0.98);
			cr.moveTo(toX(seg.samples[0].timeSec), toY(seg.samples[0].percent));
			for (let i = 1; i < seg.samples.length; i++) {
				cr.lineTo(toX(seg.samples[i].timeSec), toY(seg.samples[i].percent));
			}
			cr.stroke();
			cr.setDash([], 0);

			// Periodic state-distinct shape markers along the visible segment (spaced >= 34px)
			let lastMarkerX = -999;
			for (let i = 0; i < seg.samples.length; i++) {
				const sx = toX(seg.samples[i].timeSec);
				if (sx < PAD_L + 4 || sx > PAD_L + chartW - 4) continue;
				if (sx - lastMarkerX >= 34 || i === seg.samples.length - 1) {
					const sy = toY(seg.samples[i].percent);
					drawStateMarker(cr, seg.kind, sx, sy, pal.diffNoColor || pal.highContrast ? 3.2 : 2.4);
					cr.setSourceRGBA(r, g, b, 0.98);
					cr.fill();
					lastMarkerX = sx;
				}
			}
		}

		// Inspected hover / touch crosshair & state-shaped marker
		if (hoverPoint && hoverPoint.timeSec >= viewStart && hoverPoint.timeSec <= viewEnd) {
			const hx = Math.round(toX(hoverPoint.timeSec)) + 0.5;
			const hy = toY(hoverPoint.percent);
			const [r, g, b] = kindRgb(hoverPoint.kind, pal);

			cr.setLineWidth(pal.highContrast ? 1.5 : 1);
			cr.setSourceRGBA(fgR, fgG, fgB, pal.highContrast ? 0.65 : 0.34);
			cr.moveTo(hx, PAD_T);
			cr.lineTo(hx, PAD_T + chartH);
			cr.stroke();

			drawStateMarker(cr, hoverPoint.kind, hx, hy, 6.5);
			cr.setSourceRGBA(r, g, b, 0.26);
			cr.fill();

			drawStateMarker(cr, hoverPoint.kind, hx, hy, 3.8);
			cr.setSourceRGBA(r, g, b, 1.0);
			cr.fill();
		}

		cr.restore();

		// Bottom time axis ticks using widget foreground color
		cr.setFontSize(9.5);
		cr.setSourceRGBA(fgR, fgG, fgB, labelAlpha);
		const ticks = [viewStart, viewStart + WINDOW_SEC / 2, viewEnd];
		for (let i = 0; i < ticks.length; i++) {
			const tickLabel =
				i === 2 && windowOffsetFromEnd === 0
					? 'now'
					: new Date(ticks[i] * 1000).toLocaleTimeString(undefined, {
							hour: '2-digit',
							minute: '2-digit',
							hour12: false
						});
			const x = i === 0 ? PAD_L : i === 1 ? PAD_L + chartW / 2 - 14 : PAD_L + chartW - 22;
			cr.moveTo(x, height - 3);
			cr.showText(tickLabel);
		}
	}

	function interpolateAtX(posX: number): HoverPoint | null {
		const w = area?.get_width?.() || 260;
		const chartW = Math.max(20, w - PAD_L - PAD_R);
		if (posX < PAD_L || posX > PAD_L + chartW) return null;
		const targetT = viewStart + ((posX - PAD_L) / chartW) * WINDOW_SEC;

		for (const seg of segmented.segments) {
			const list = seg.samples;
			if (list.length < 2) continue;
			if (targetT < list[0].timeSec || targetT > list[list.length - 1].timeSec) continue;

			let lo = 0;
			let hi = list.length - 1;
			while (lo + 1 < hi) {
				const mid = (lo + hi) >> 1;
				if (list[mid].timeSec <= targetT) lo = mid;
				else hi = mid;
			}
			const a = list[lo];
			const b = list[hi];
			const span = Math.max(1, b.timeSec - a.timeSec);
			const frac = Math.max(0, Math.min(1, (targetT - a.timeSec) / span));
			const pct = a.percent + (b.percent - a.percent) * frac;
			return {
				timeSec: targetT,
				percent: pct,
				state: frac < 0.5 ? a.state : b.state,
				kind: seg.kind
			};
		}

		let best: BatterySample | null = null;
		let bestDist = Infinity;
		for (const s of samples) {
			if (s.state === 0 || s.timeSec < viewStart || s.timeSec > viewEnd) continue;
			const d = Math.abs(s.timeSec - targetT);
			if (d < bestDist && d <= 1200) {
				bestDist = d;
				best = s;
			}
		}
		if (!best) return null;
		return {
			timeSec: best.timeSec,
			percent: best.percent,
			state: best.state,
			kind: classifySampleKind(best)
		};
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const Gtk = getGI('Gtk', '4.0');
		const scope = new SignalScope();
		let lastMouseX = -1;
		let dragStartX = 0;
		let isTouchDragging = false;

		const inspectAt = (x: number) => {
			hoverPoint = interpolateAtX(x);
			widget.queue_draw?.();
		};

		if (Gtk) {
			// Pointer hover inspection
			const motion = new Gtk.EventControllerMotion();
			scope.connect(motion, 'motion', (_m: any, x: number) => {
				if (isTouchDragging) return;
				if (Math.abs(x - lastMouseX) < 1.0) return;
				lastMouseX = x;
				pinnedTouchPoint = false;
				inspectAt(x);
			});
			scope.connect(motion, 'leave', () => {
				lastMouseX = -1;
				if (!pinnedTouchPoint && hoverPoint !== null) {
					hoverPoint = null;
					widget.queue_draw?.();
				}
			});
			widget.add_controller?.(motion);
			scope.add(() => widget.remove_controller?.(motion));

			// Touch / click tap inspection (tap once to inspect, tap outside data to clear)
			const click = new Gtk.GestureClick();
			click.set_button?.(1);
			scope.connect(click, 'pressed', (_g: any, _n: number, x: number) => {
				const pt = interpolateAtX(x);
				if (pt) {
					pinnedTouchPoint = true;
					hoverPoint = pt;
				} else {
					pinnedTouchPoint = false;
					hoverPoint = null;
				}
				widget.queue_draw?.();
			});
			widget.add_controller?.(click);
			scope.add(() => widget.remove_controller?.(click));

			// Touch & pointer drag scrubbing across timeline
			const drag = new Gtk.GestureDrag();
			drag.set_button?.(1);
			scope.connect(drag, 'drag-begin', (_g: any, x: number) => {
				isTouchDragging = true;
				pinnedTouchPoint = true;
				dragStartX = x;
				inspectAt(x);
			});
			scope.connect(drag, 'drag-update', (_g: any, dx: number) => {
				if (!isTouchDragging) return;
				inspectAt(dragStartX + dx);
			});
			scope.connect(drag, 'drag-end', (_g: any, dx: number) => {
				if (!isTouchDragging) return;
				isTouchDragging = false;
				inspectAt(dragStartX + dx);
			});
			scope.connect(drag, 'cancel', () => {
				isTouchDragging = false;
				pinnedTouchPoint = false;
				hoverPoint = null;
				widget.queue_draw?.();
			});
			widget.add_controller?.(drag);
			scope.add(() => widget.remove_controller?.(drag));
		}

		return () => {
			scope.dispose();
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		void samples;
		void windowOffsetFromEnd;
		void rangeStart;
		void rangeEnd;
		area?.queue_draw?.();
	});
</script>

{#if samples.length > 1}
	<box class="shell-card compact" orientation="vertical" spacing={6}>
		<box spacing={6} valign="center" hexpand>
			<label
				hexpand
				xalign={0}
				ellipsize="end"
				width-chars={1}
				max-width-chars={26}
				class="shell-pop-sub shell-num"
			>
				{headerText}
			</label>
			<box spacing={2} valign="center">
				<button
					class="shell-micro-btn"
					disabled={windowOffsetFromEnd >= maxBackOffset}
					aria-label="Earlier 4 hours"
					tooltip="Earlier 4 hours"
					onclick={() => (windowOffsetFromEnd = Math.min(maxBackOffset, windowOffsetFromEnd + WINDOW_SEC / 2))}
				>
					<MatIcon name="chevron_left" size={15} />
				</button>
				<button
					class="shell-micro-btn"
					disabled={windowOffsetFromEnd === 0}
					aria-label="Jump to now"
					tooltip="Jump to now"
					onclick={() => (windowOffsetFromEnd = 0)}
				>
					<MatIcon name="today" size={13} />
				</button>
				<button
					class="shell-micro-btn"
					disabled={windowOffsetFromEnd === 0}
					aria-label="Later 4 hours"
					tooltip="Later 4 hours"
					onclick={() => (windowOffsetFromEnd = Math.max(0, windowOffsetFromEnd - WINDOW_SEC / 2))}
				>
					<MatIcon name="chevron_right" size={15} />
				</button>
			</box>
		</box>

		<drawingarea
			{@attach attachCanvas}
			accessible-role="img"
			aria-label={chartAriaLabel}
			hexpand
			height-request={92}
			cursor="pointer"
		/>

		<box spacing={10} halign="start" valign="center" accessible-role="presentation">
			<label class="shell-pop-sub">◆ Charging</label>
			<label class="shell-pop-sub">● Discharging</label>
			<label class="shell-pop-sub">▲ Low</label>
		</box>
	</box>
{/if}
