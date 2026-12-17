<script lang="ts">
	/**
	 * Theme-Adaptive, Touch-Inspectable & Colorblind-Accessible Battery History Chart
	 * (`src/modules/battery/BatteryHistoryChart.svelte`).
	 *
	 * - Uses GPU `<GpuLineChart>` (`GskPath` + `Gtk.Snapshot`, zero CPU Cairo rasterization).
	 * - Distinct dash styles AND marker shapes per state for colorblind accessibility:
	 *     - Charging / Plugged: solid line + diamond markers (`◆`)
	 *     - Discharging: long-dash line (`[8, 3]`) + circle markers (`●`)
	 *     - Low (<= 20%): tight dot-dash line (`[3, 2]`) + upward triangle markers (`▲`)
	 */
	import {
		GpuLineChart,
		MatIcon,
		sampleWidgetPalette,
		type GpuLineChartHoverPoint,
		type GpuLineChartSegment,
		type GpuLineChartTick,
		type Rgb01,
		type SampledWidgetPalette
	} from '#ui';
	import { setup } from '#ui/surface';
	import { theme } from '#ui/theme';
	import {
		classifySampleKind,
		segmentBatterySamples,
		translateBatteryState,
		type BatterySample,
		type BatterySegmentKind
	} from './battery-history.ts';

	let {
		samples = [],
		rangeStart = 0,
		rangeEnd = 1,
		lowThreshold = 20
	}: {
		samples: BatterySample[];
		rangeStart: number;
		rangeEnd: number;
		lowThreshold?: number;
	} = $props();

	interface HoverPoint {
		timeSec: number;
		percent: number;
		state: number;
		kind: BatterySegmentKind;
	}

	const WINDOW_SEC = 14400; // 4-hour visible window

	let windowOffsetFromEnd = $state(0);
	let hoverPoint = $state<HoverPoint | null>(null);
	let hostWidget = $state<any>(null);

	const totalSpan = $derived(Math.max(WINDOW_SEC, rangeEnd - rangeStart));
	const maxBackOffset = $derived(Math.max(0, totalSpan - WINDOW_SEC));
	const effectiveOffset = $derived(Math.min(windowOffsetFromEnd, maxBackOffset));
	const viewEnd = $derived(Math.max(rangeStart + WINDOW_SEC, rangeEnd - effectiveOffset));
	const viewStart = $derived(viewEnd - WINDOW_SEC);

	const segmented = $derived(segmentBatterySamples(samples, lowThreshold));

	const attachPaletteHost = setup((widget: any) => {
		hostWidget = widget;
		return () => {
			if (hostWidget === widget) hostWidget = null;
		};
	});

	const palette = $derived.by(() => {
		void theme.themeRevision;
		return sampleWidgetPalette(hostWidget);
	});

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
			effectiveOffset === 0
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
			if (kind === 'plugged') return [0.118, 0.259, 0.659]; // deep cobalt
			if (kind === 'low') return [0.6, 0.106, 0.106]; // deep crimson
			return [0.078, 0.365, 0.2]; // deep forest
		}
		if (kind === 'plugged') return [0.56, 0.82, 0.96];
		if (kind === 'low') return [0.95, 0.38, 0.42];
		return [0.44, 0.86, 0.64];
	}

	function kindDash(kind: BatterySegmentKind): readonly number[] | undefined {
		if (kind === 'plugged') return undefined;
		if (kind === 'low') return [3, 2];
		return [8, 3];
	}

	function kindShape(kind: BatterySegmentKind): 'diamond' | 'circle' | 'triangle' {
		if (kind === 'plugged') return 'diamond';
		if (kind === 'low') return 'triangle';
		return 'circle';
	}

	const yTicks: readonly GpuLineChartTick[] = [
		{ value: 100, label: '100%' },
		{ value: 50, label: '50%' },
		{ value: 0, label: '0%' }
	];

	const xTicks = $derived.by<readonly GpuLineChartTick[]>(() => {
		const pts = [viewStart, viewStart + WINDOW_SEC / 2, viewEnd];
		return pts.map((t, i) => ({
			value: t,
			label:
				i === 2 && effectiveOffset === 0
					? 'now'
					: new Date(t * 1000).toLocaleTimeString(undefined, {
							hour: '2-digit',
							minute: '2-digit',
							hour12: false
						})
		}));
	});

	const gpuSegments = $derived.by<readonly GpuLineChartSegment[]>(() => {
		const out: GpuLineChartSegment[] = [];
		const pal = palette;

		for (const [a, b] of segmented.gaps) {
			if (b.timeSec < viewStart || a.timeSec > viewEnd) continue;
			out.push({
				points: [
					{ x: a.timeSec, y: a.percent },
					{ x: b.timeSec, y: b.percent }
				],
				color: kindRgb(classifySampleKind(a, lowThreshold), pal),
				dash: [2, 4],
				areaFill: false,
				lineWidth: 1.5,
				opacity: pal.highContrast ? 0.72 : 0.48
			});
		}

		for (const seg of segmented.segments) {
			if (seg.samples.length === 0) continue;
			const firstT = seg.samples[0]!.timeSec;
			const lastT = seg.samples[seg.samples.length - 1]!.timeSec;
			if (lastT < viewStart || firstT > viewEnd) continue;

			out.push({
				points: seg.samples
					.filter((s) => s.timeSec >= viewStart - 300 && s.timeSec <= viewEnd + 300)
					.map((s) => ({ x: s.timeSec, y: s.percent })),
				color: kindRgb(seg.kind, pal),
				dash: kindDash(seg.kind),
				markerShape: kindShape(seg.kind),
				lineWidth: pal.highContrast || pal.diffNoColor ? 2.4 : 2.0
			});
		}

		return out;
	});

	const gpuHoverPoint = $derived.by<GpuLineChartHoverPoint | null>(() => {
		if (!hoverPoint || hoverPoint.timeSec < viewStart || hoverPoint.timeSec > viewEnd) return null;
		return {
			x: hoverPoint.timeSec,
			y: hoverPoint.percent,
			color: kindRgb(hoverPoint.kind, palette),
			markerShape: kindShape(hoverPoint.kind)
		};
	});

	function interpolateAtNorm(normX: number): HoverPoint | null {
		const targetT = viewStart + Math.max(0, Math.min(1, normX)) * WINDOW_SEC;

		for (const seg of segmented.segments) {
			const list = seg.samples;
			if (list.length < 2) continue;
			if (targetT < list[0]!.timeSec || targetT > list[list.length - 1]!.timeSec) continue;

			let lo = 0;
			let hi = list.length - 1;
			while (lo + 1 < hi) {
				const mid = (lo + hi) >> 1;
				if (list[mid]!.timeSec <= targetT) lo = mid;
				else hi = mid;
			}
			const a = list[lo]!;
			const b = list[hi]!;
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
			kind: classifySampleKind(best, lowThreshold)
		};
	}
</script>

{#if samples.length > 1}
	<box {@attach attachPaletteHost} class="shell-card compact" orientation="vertical" spacing={6}>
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
					disabled={effectiveOffset >= maxBackOffset}
					aria-label="Earlier 4 hours"
					tooltip="Earlier 4 hours"
					onclick={() => (windowOffsetFromEnd = Math.min(maxBackOffset, effectiveOffset + WINDOW_SEC / 2))}
				>
					<MatIcon name="chevron_left" size={15} />
				</button>
				<button
					class="shell-micro-btn"
					disabled={effectiveOffset === 0}
					aria-label="Jump to now"
					tooltip="Jump to now"
					onclick={() => (windowOffsetFromEnd = 0)}
				>
					<MatIcon name="today" size={13} />
				</button>
				<button
					class="shell-micro-btn"
					disabled={effectiveOffset === 0}
					aria-label="Later 4 hours"
					tooltip="Later 4 hours"
					onclick={() => (windowOffsetFromEnd = Math.max(0, effectiveOffset - WINDOW_SEC / 2))}
				>
					<MatIcon name="chevron_right" size={15} />
				</button>
			</box>
		</box>

		<GpuLineChart
			segments={gpuSegments}
			xMin={viewStart}
			xMax={viewEnd}
			yMin={0}
			yMax={100}
			{yTicks}
			{xTicks}
			thresholdY={lowThreshold}
			thresholdColor={kindRgb('low', palette)}
			hoverPoint={gpuHoverPoint}
			height={92}
			ariaLabel={chartAriaLabel}
			oninspect={(nx) => (hoverPoint = interpolateAtNorm(nx))}
			onclear={() => (hoverPoint = null)}
		/>

		<box spacing={10} halign="start" valign="center" accessible-role="presentation">
			<label class="shell-pop-sub">◆ Charging</label>
			<label class="shell-pop-sub">● Discharging</label>
			<label class="shell-pop-sub">▲ Low</label>
		</box>
	</box>
{/if}
