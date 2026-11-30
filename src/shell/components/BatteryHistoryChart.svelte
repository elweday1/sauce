<script lang="ts">
	/**
	 * Interactive Cairo Battery History Timeline Chart (matching Dux Shell `BatteryHistoryChart.qml`).
	 * - Color-coded segments: blue (charging/plugged), green (discharging), red (low <= 20%)
	 * - Dashed suspend gap connectors (> 20m gaps)
	 * - Jitter-free smooth hover interpolation along visible segments + fixed-width header readout
	 * - 4-hour panning window with Prev / Latest / Next navigation buttons
	 */
	import { getGI, setup } from 'svelte-gjs';
	import {
		classifySampleKind,
		segmentBatterySamples,
		translateBatteryState,
		type BatterySample,
		type BatterySegmentKind
	} from '../lib/battery-history.js';
	import MatIcon from '../../components/MatIcon.svelte';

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
	const PAD_R = 30;
	const PAD_T = 8;
	const PAD_B = 16;

	let windowOffsetFromEnd = $state(0);
	let hoverPoint = $state<HoverPoint | null>(null);
	let area: any = null;

	const totalSpan = $derived(Math.max(WINDOW_SEC, rangeEnd - rangeStart));
	const maxBackOffset = $derived(Math.max(0, totalSpan - WINDOW_SEC));
	const viewEnd = $derived(Math.max(rangeStart + WINDOW_SEC, rangeEnd - windowOffsetFromEnd));
	const viewStart = $derived(viewEnd - WINDOW_SEC);

	const segmented = $derived(segmentBatterySamples(samples, 20));

	const headerText = $derived.by(() => {
		if (hoverPoint) {
			const d = new Date(hoverPoint.timeSec * 1000);
			const t = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
			return `${t} · ${Math.round(hoverPoint.percent)}% · ${translateBatteryState(hoverPoint.state)}`;
		}
		const s = new Date(viewStart * 1000).toLocaleTimeString('en-GB', {
			hour: '2-digit',
			minute: '2-digit',
			hour12: false
		});
		const e =
			windowOffsetFromEnd === 0
				? 'now'
				: new Date(viewEnd * 1000).toLocaleTimeString('en-GB', {
						hour: '2-digit',
						minute: '2-digit',
						hour12: false
					});
		return `History · ${s} – ${e}`;
	});

	function kindRgba(kind: BatterySegmentKind): [number, number, number] {
		if (kind === 'plugged') return [0.56, 0.82, 0.96];
		if (kind === 'low') return [0.92, 0.3, 0.34];
		return [0.44, 0.84, 0.62];
	}

	function draw(_w: any, cr: any, width: number, height: number) {
		const chartW = Math.max(20, width - PAD_L - PAD_R);
		const chartH = Math.max(20, height - PAD_T - PAD_B);

		const toX = (t: number) => PAD_L + ((t - viewStart) / WINDOW_SEC) * chartW;
		const toY = (pct: number) => PAD_T + (1 - Math.max(0, Math.min(100, pct)) / 100) * chartH;

		// Horizontal grid lines (100%, 50%, 0%) + right axis labels
		cr.setLineWidth(1);
		cr.selectFontFace('Adwaita Mono', 0, 0);
		cr.setFontSize(9.5);
		for (const pct of [100, 50, 0]) {
			const y = Math.round(toY(pct)) + 0.5;
			cr.setSourceRGBA(1, 1, 1, 0.08);
			cr.moveTo(PAD_L, y);
			cr.lineTo(PAD_L + chartW, y);
			cr.stroke();

			cr.setSourceRGBA(0.72, 0.75, 0.82, 0.58);
			cr.moveTo(PAD_L + chartW + 4, y + 3);
			cr.showText(`${pct}%`);
		}

		// Clip to plot area for line segments
		cr.save();
		cr.rectangle(PAD_L, PAD_T - 3, chartW, chartH + 6);
		cr.clip();

		// Draw dashed suspend gaps
		for (const [a, b] of segmented.gaps) {
			if (b.timeSec < viewStart || a.timeSec > viewEnd) continue;
			const [r, g, bl] = kindRgba(classifySampleKind(a));
			cr.setSourceRGBA(r, g, bl, 0.45);
			cr.setLineWidth(1.5);
			cr.setDash([3, 3], 0);
			cr.moveTo(toX(a.timeSec), toY(a.percent));
			cr.lineTo(toX(b.timeSec), toY(b.percent));
			cr.stroke();
			cr.setDash([], 0);
		}

		// Draw color-coded continuous segments + subtle soft fill
		for (const seg of segmented.segments) {
			if (seg.samples.length === 0) continue;
			const firstT = seg.samples[0].timeSec;
			const lastT = seg.samples[seg.samples.length - 1].timeSec;
			if (lastT < viewStart || firstT > viewEnd) continue;

			const [r, g, b] = kindRgba(seg.kind);
			if (seg.samples.length === 1) {
				cr.newSubPath();
				cr.arc(toX(seg.samples[0].timeSec), toY(seg.samples[0].percent), 2.5, 0, Math.PI * 2);
				cr.setSourceRGBA(r, g, b, 0.95);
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
			cr.setSourceRGBA(r, g, b, 0.14);
			cr.fill();

			// Crisp line stroke
			cr.setLineWidth(2.0);
			cr.setLineCap(1);
			cr.setLineJoin(1);
			cr.setSourceRGBA(r, g, b, 0.96);
			cr.moveTo(toX(seg.samples[0].timeSec), toY(seg.samples[0].percent));
			for (let i = 1; i < seg.samples.length; i++) {
				cr.lineTo(toX(seg.samples[i].timeSec), toY(seg.samples[i].percent));
			}
			cr.stroke();
		}

		// Smooth interpolated hover crosshair & glowing indicator dot
		if (hoverPoint && hoverPoint.timeSec >= viewStart && hoverPoint.timeSec <= viewEnd) {
			const hx = Math.round(toX(hoverPoint.timeSec)) + 0.5;
			const hy = toY(hoverPoint.percent);
			const [r, g, b] = kindRgba(hoverPoint.kind);

			cr.setLineWidth(1);
			cr.setSourceRGBA(1, 1, 1, 0.28);
			cr.moveTo(hx, PAD_T);
			cr.lineTo(hx, PAD_T + chartH);
			cr.stroke();

			cr.newSubPath();
			cr.arc(hx, hy, 6.5, 0, Math.PI * 2);
			cr.setSourceRGBA(r, g, b, 0.24);
			cr.fill();

			cr.newSubPath();
			cr.arc(hx, hy, 3.6, 0, Math.PI * 2);
			cr.setSourceRGBA(r, g, b, 1);
			cr.fill();
		}

		cr.restore();

		// Bottom time axis ticks (start, mid, end)
		cr.setFontSize(9.5);
		cr.setSourceRGBA(0.72, 0.75, 0.82, 0.58);
		const ticks = [viewStart, viewStart + WINDOW_SEC / 2, viewEnd];
		for (let i = 0; i < ticks.length; i++) {
			const label =
				i === 2 && windowOffsetFromEnd === 0
					? 'now'
					: new Date(ticks[i] * 1000).toLocaleTimeString('en-GB', {
							hour: '2-digit',
							minute: '2-digit',
							hour12: false
						});
			const x = i === 0 ? PAD_L : i === 1 ? PAD_L + chartW / 2 - 14 : PAD_L + chartW - 22;
			cr.moveTo(x, height - 3);
			cr.showText(label);
		}
	}

	/**
	 * Smoothly interpolates the battery percentage at `mouseX` along the active segment so
	 * the crosshair glides continuously without jumping or flickering over sample boundaries.
	 */
	function interpolateAtMouse(mouseX: number): HoverPoint | null {
		const w = area?.get_width?.() || 260;
		const chartW = Math.max(20, w - PAD_L - PAD_R);
		if (mouseX < PAD_L || mouseX > PAD_L + chartW) return null;
		const targetT = viewStart + ((mouseX - PAD_L) / chartW) * WINDOW_SEC;

		// 1. Exact linear interpolation inside a continuous segment
		for (const seg of segmented.segments) {
			const list = seg.samples;
			if (list.length < 2) continue;
			if (targetT < list[0].timeSec || targetT > list[list.length - 1].timeSec) continue;

			// Binary search for bracketing pair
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

		// 2. Fallback to nearest valid sample within 20 minutes (keeps hover steady near edges/gaps)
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
		const controllers: any[] = [];
		let lastMouseX = -1;

		if (Gtk) {
			const motion = new Gtk.EventControllerMotion();
			motion.connect('motion', (_m: any, x: number) => {
				if (Math.abs(x - lastMouseX) < 1.0) return;
				lastMouseX = x;
				const next = interpolateAtMouse(x);
				hoverPoint = next;
				widget.queue_draw?.();
			});
			motion.connect('leave', () => {
				lastMouseX = -1;
				if (hoverPoint !== null) {
					hoverPoint = null;
					widget.queue_draw?.();
				}
			});
			widget.add_controller(motion);
			controllers.push(motion);
		}
		return () => {
			for (const c of controllers) {
				try {
					widget.remove_controller?.(c);
				} catch {
					// ignore
				}
			}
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
	<box class="dms-card compact" orientation="vertical" spacing={6}>
		<!-- Fixed-width header row: NEVER expands/shrinks popover width on hover! -->
		<box spacing={6} valign="center" hexpand>
			<label
				hexpand
				xalign={0}
				ellipsize="end"
				width-chars={1}
				max-width-chars={26}
				class="dms-pop-sub dms-num"
			>
				{headerText}
			</label>
			<box spacing={2} valign="center">
				<button
					class="dms-micro-btn"
					disabled={windowOffsetFromEnd >= maxBackOffset}
					tooltip="Earlier 4 hours"
					onclick={() => (windowOffsetFromEnd = Math.min(maxBackOffset, windowOffsetFromEnd + WINDOW_SEC / 2))}
				>
					<MatIcon name="chevron_left" size={15} />
				</button>
				<button
					class="dms-micro-btn"
					disabled={windowOffsetFromEnd === 0}
					tooltip="Jump to now"
					onclick={() => (windowOffsetFromEnd = 0)}
				>
					<MatIcon name="today" size={13} />
				</button>
				<button
					class="dms-micro-btn"
					disabled={windowOffsetFromEnd === 0}
					tooltip="Later 4 hours"
					onclick={() => (windowOffsetFromEnd = Math.max(0, windowOffsetFromEnd - WINDOW_SEC / 2))}
				>
					<MatIcon name="chevron_right" size={15} />
				</button>
			</box>
		</box>
		<drawingarea {@attach attachCanvas} hexpand height-request={88} />
	</box>
{/if}
