<script lang="ts">
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		CoverImage,
		MatIcon,
		PanelScroll,
		PopoverHeader,
		SegmentedControl,
		SelectBox,
		sampleWidgetPalette,
		type Rgb01,
		type SegmentOption,
		type SelectBoxOption
	} from '#ui';
	import { drawCanvasText, measureCanvasText } from '#ui/canvas-text';
	import { dragGesture } from '#ui/gestures';
	import { setup } from '#ui/surface';
	import { theme } from '#ui/theme';
	import { CATEGORY_LABELS, formatDurationCompact } from './analytics.ts';
	import { getScreenTimeContext } from './index.ts';
	import type {
		ScreenTimeContract,
		ScreenTimeModuleConfig,
		ScreenTimeUsageEntry
	} from './types.ts';

	interface ChartBar {
		readonly index: number;
		readonly label: string;
		readonly tooltip: string;
		readonly seconds: number;
		readonly overGoal: boolean;
		readonly isCurrent: boolean;
	}

	let {
		ctx,
		host,
		presentation = 'popover',
		onBack,
		onback
	}: {
		ctx?: ModuleContext<ScreenTimeModuleConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getScreenTimeContext());
	const provider = $derived<ScreenTimeContract | undefined>(
		resolvedCtx?.useOptional<ScreenTimeContract>('screen-time') ??
			host?.registry?.useOptional<ScreenTimeContract>('screen-time')
	);

	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));
	const isSettings = $derived(presentation === 'settings');
	const isStandalone = $derived(presentation === 'standalone');

	const scrollMaxHeight = $derived(
		presentation === 'popover'
			? 250
			: presentation === 'subpage'
				? 320
				: presentation === 'settings'
					? undefined
					: 360
	);

	let viewMode = $state<'today' | 'week'>('today');
	let hoverIndex = $state<number | null>(null);
	let pinnedTouch = $state(false);
	let confirmReset = $state(false);
	let resetTimer: ReturnType<typeof setTimeout> | null = null;
	let area: any = null;
	let isTouchDragging = false;
	let dragStartX = 0;

	const viewOptions: SegmentOption[] = [
		{ id: 'today', label: 'Today', icon: 'today' },
		{ id: 'week', label: '7 Days', icon: 'date_range' }
	];

	const LIMIT_PRESETS: readonly SelectBoxOption[] = [
		{ value: '0', label: 'No limit' },
		{ value: '15', label: '15m / day' },
		{ value: '30', label: '30m / day' },
		{ value: '45', label: '45m / day' },
		{ value: '60', label: '1h / day' },
		{ value: '120', label: '2h / day' },
		{ value: '180', label: '3h / day' }
	];

	const isPaused = $derived(Boolean(provider?.paused));
	const trackingActive = $derived(Boolean(provider?.trackingActive));
	const activeTarget = $derived(provider?.activeTarget ?? null);
	const todayTotalSeconds = $derived(provider?.todayTotalSeconds ?? 0);
	const todayHourlySeconds = $derived(provider?.todayHourlySeconds ?? []);
	const todayEntries = $derived(provider?.todayEntries ?? []);
	const todayCategories = $derived(provider?.todayCategories ?? []);
	const todaySwitches = $derived(provider?.todaySwitches ?? 0);
	const longestFocusSeconds = $derived(provider?.todayLongestFocusSeconds ?? 0);
	const weekDays = $derived(provider?.weekDays ?? []);
	const weekAvgSeconds = $derived(provider?.weekAverageSeconds ?? 0);
	const dailyGoalEnabled = $derived(Boolean(provider?.dailyGoalEnabled));
	const dailyGoalMinutes = $derived(provider?.dailyGoalMinutes ?? 480);
	const dailyGoalProgress = $derived(provider?.dailyGoalProgress ?? 0);
	const dailyGoalExceeded = $derived(Boolean(provider?.dailyGoalExceeded));
	const breakRemindersEnabled = $derived(Boolean(provider?.breakRemindersEnabled));
	const breakIntervalMinutes = $derived(provider?.breakIntervalMinutes ?? 20);
	const breakElapsedSeconds = $derived(provider?.breakElapsedSeconds ?? 0);

	const limitedEntries = $derived(todayEntries.filter((entry) => entry.limitMinutes !== null));
	const visibleEntries = $derived(isSettings ? todayEntries : todayEntries.slice(0, 14));

	const headerSubtitle = $derived.by(() => {
		if (!provider) return 'Unavailable';
		if (isPaused) return 'Paused · Tracking suspended';
		if (activeTarget) return `Tracking · ${activeTarget.label}`;
		return trackingActive ? 'Live activity tracking' : 'Standby · Waiting for focus';
	});

	const breakRemainingLabel = $derived.by(() => {
		if (!breakRemindersEnabled) return '';
		const intervalSec = Math.max(60, breakIntervalMinutes * 60);
		const rem = Math.max(0, intervalSec - breakElapsedSeconds);
		return formatDurationCompact(rem);
	});

	const chartBars = $derived.by<readonly ChartBar[]>(() => {
		if (viewMode === 'week') {
			const goalSec = dailyGoalEnabled ? dailyGoalMinutes * 60 : 0;
			return weekDays.map((day, idx) => {
				const topNote = day.topLabel ? ` · Top: ${day.topLabel}` : '';
				return {
					index: idx,
					label: day.label,
					tooltip: `${day.label} · ${formatDurationCompact(day.totalSeconds)}${topNote}`,
					seconds: day.totalSeconds,
					overGoal: goalSec > 0 && day.totalSeconds >= goalSec,
					isCurrent: idx === weekDays.length - 1
				};
			});
		}

		const currentHour = new Date().getHours();
		const out: ChartBar[] = [];
		for (let h = 0; h < 24; h++) {
			const sec = Math.max(0, Math.round(todayHourlySeconds[h] ?? 0));
			const hh = String(h).padStart(2, '0');
			out.push({
				index: h,
				label: h === 0 || h === 6 || h === 12 || h === 18 || h === 23 ? hh : '',
				tooltip:
					sec > 0
						? `${hh}:00 – ${hh}:59 · ${formatDurationCompact(sec)}`
						: `${hh}:00 – ${hh}:59 · No activity`,
				seconds: sec,
				overGoal: false,
				isCurrent: h === currentHour
			});
		}
		return out;
	});

	const chartHeaderLabel = $derived.by(() => {
		if (hoverIndex !== null && chartBars[hoverIndex]) {
			return chartBars[hoverIndex].tooltip;
		}
		if (viewMode === 'week') {
			return weekAvgSeconds > 0
				? `Last 7 Days · Avg ${formatDurationCompact(weekAvgSeconds)}/day`
				: 'Last 7 Days';
		}
		let peakHour = -1;
		let peakSec = 0;
		for (const bar of chartBars) {
			if (bar.seconds > peakSec) {
				peakSec = bar.seconds;
				peakHour = bar.index;
			}
		}
		if (peakHour >= 0 && peakSec > 0) {
			return `Hourly Activity · Peak ${String(peakHour).padStart(2, '0')}:00 (${formatDurationCompact(peakSec)})`;
		}
		return 'Hourly Activity · Today';
	});

	const chartAriaLabel = $derived.by(
		() => `Screen time chart, ${viewMode === 'week' ? 'last 7 days' : 'hourly today'}: ${chartHeaderLabel}`
	);

	function limitOptionsFor(entry: ScreenTimeUsageEntry): readonly SelectBoxOption[] {
		if (entry.limitMinutes === null) return LIMIT_PRESETS;
		const key = String(entry.limitMinutes);
		if (LIMIT_PRESETS.some((opt) => opt.value === key)) return LIMIT_PRESETS;
		return [...LIMIT_PRESETS, { value: key, label: `${entry.limitMinutes}m / day` }];
	}

	function resolveEntryIconFile(entry: ScreenTimeUsageEntry): string | null {
		if (entry.iconPath && entry.iconPath.trim()) return entry.iconPath.trim();
		if (entry.iconName && entry.iconName.trim().startsWith('/')) return entry.iconName.trim();
		return null;
	}

	function resolveEntryIconName(entry: ScreenTimeUsageEntry): string | null {
		const raw = entry.iconName?.trim();
		if (!raw || raw.startsWith('/')) return null;
		return raw;
	}

	function formatRemaining(entry: ScreenTimeUsageEntry): string {
		if (entry.limitMinutes === null) return '';
		const rem = entry.remainingSeconds ?? 0;
		if (entry.overLimit || rem <= 0) {
			const overSec = Math.max(0, entry.seconds - entry.limitMinutes * 60);
			return overSec >= 60 ? `Over by ${formatDurationCompact(overSec)}` : 'Limit reached';
		}
		return `${formatDurationCompact(rem)} left`;
	}

	function handleResetClick(): void {
		if (!provider) return;
		if (!confirmReset) {
			confirmReset = true;
			if (resetTimer !== null) clearTimeout(resetTimer);
			resetTimer = setTimeout(() => {
				confirmReset = false;
				resetTimer = null;
			}, 4000);
			return;
		}
		if (resetTimer !== null) {
			clearTimeout(resetTimer);
			resetTimer = null;
		}
		confirmReset = false;
		provider.resetToday();
	}

	function rgbaCss(rgb: Rgb01, alpha = 1): string {
		const r = Math.round(rgb[0] * 255);
		const g = Math.round(rgb[1] * 255);
		const b = Math.round(rgb[2] * 255);
		return `rgba(${r}, ${g}, ${b}, ${alpha})`;
	}

	function traceTopRoundedRect(
		cr: any,
		x: number,
		y: number,
		w: number,
		h: number,
		radius: number
	): void {
		const r = Math.max(0, Math.min(radius, w * 0.5, h));
		cr.newPath();
		if (r <= 0.5) {
			cr.rectangle(x, y, w, h);
			return;
		}
		cr.moveTo(x, y + h);
		cr.lineTo(x, y + r);
		cr.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
		cr.lineTo(x + w - r, y);
		cr.arc(x + w - r, y + r, r, Math.PI * 1.5, Math.PI * 2);
		cr.lineTo(x + w, y + h);
		cr.closePath();
	}

	const PAD_L = 6;
	const PAD_R = 38;
	const PAD_T = 10;
	const PAD_B = 20;

	function barIndexAtX(x: number, width: number): number | null {
		const bars = chartBars;
		if (bars.length === 0 || width <= PAD_L + PAD_R) return null;
		const plotW = width - PAD_L - PAD_R;
		if (x < PAD_L || x > PAD_L + plotW) return null;
		const idx = Math.floor(((x - PAD_L) / plotW) * bars.length);
		return idx >= 0 && idx < bars.length ? idx : null;
	}

	function inspectAtX(x: number): void {
		const width = Number(area?.get_width?.() ?? 0);
		if (width <= 0) return;
		const nextIdx = barIndexAtX(x, width);
		if (nextIdx !== hoverIndex) {
			hoverIndex = nextIdx;
			area?.queue_draw?.();
		}
	}

	function drawChart(widget: any, cr: any, w: number, h: number): void {
		if (w <= PAD_L + PAD_R + 12 || h <= PAD_T + PAD_B + 12) return;
		const bars = chartBars;
		if (bars.length === 0) return;

		const pal = sampleWidgetPalette(widget);
		const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
		const plotW = w - PAD_L - PAD_R;
		const plotH = h - PAD_T - PAD_B;
		const plotBottom = PAD_T + plotH;

		const goalSec = viewMode === 'week' && dailyGoalEnabled ? dailyGoalMinutes * 60 : 0;
		let maxDataSec = 0;
		for (const bar of bars) {
			if (bar.seconds > maxDataSec) maxDataSec = bar.seconds;
		}
		const minBaseline = viewMode === 'week' ? 3600 : 900;
		const rawScaleMax = Math.max(minBaseline, maxDataSec * 1.15, goalSec > 0 ? goalSec * 1.12 : 0);
		const roundUnit = viewMode === 'week' ? 1800 : 300;
		const scaleMax = Math.ceil(rawScaleMax / roundUnit) * roundUnit;

		cr.save();

		// Horizontal reference lines (0%, 50%, 100%)
		const gridLevels = [0, 0.5, 1];
		for (const lvl of gridLevels) {
			const gy = Math.round(plotBottom - lvl * plotH) + 0.5;
			cr.setSourceRGBA(
				fgRgb[0],
				fgRgb[1],
				fgRgb[2],
				pal.highContrast ? 0.34 : pal.isLight ? 0.14 : 0.1
			);
			cr.setLineWidth(1);
			cr.moveTo(PAD_L, gy);
			cr.lineTo(PAD_L + plotW, gy);
			cr.stroke();

			if (lvl > 0) {
				const lbl = formatDurationCompact(Math.round(scaleMax * lvl));
				const m = measureCanvasText(cr, lbl, { font: '9px sans-serif' });
				drawCanvasText(cr, lbl, PAD_L + plotW + 6, Math.max(0, gy - m.height * 0.5), {
					font: '9px sans-serif',
					color: rgbaCss(fgRgb, pal.highContrast ? 0.9 : 0.58)
				});
			}
		}

		// Bars
		const slotW = plotW / bars.length;
		const barPad = bars.length > 12 ? Math.max(1.5, slotW * 0.22) : Math.max(4, slotW * 0.26);
		const barW = Math.max(3, slotW - barPad);

		for (let i = 0; i < bars.length; i++) {
			const bar = bars[i];
			const bx = PAD_L + i * slotW + barPad * 0.5;
			const isHovered = hoverIndex === i;

			if (bar.seconds <= 0) {
				cr.setSourceRGBA(fgRgb[0], fgRgb[1], fgRgb[2], isHovered ? 0.28 : 0.1);
				cr.rectangle(bx, plotBottom - 2, barW, 2);
				cr.fill();
			} else {
				const frac = Math.min(1, bar.seconds / scaleMax);
				const bh = Math.max(4, frac * plotH);
				const by = plotBottom - bh;
				const barRgb = bar.overGoal
					? pal.error
					: isHovered || bar.isCurrent
						? pal.secondary
						: pal.primary;
				const alpha = isHovered ? 0.98 : bar.isCurrent ? 0.9 : 0.72;

				traceTopRoundedRect(cr, bx, by, barW, bh, Math.min(4, barW * 0.35, bh));
				cr.setSourceRGBA(barRgb[0], barRgb[1], barRgb[2], alpha);
				cr.fill();

				if (isHovered || (pal.highContrast && bar.overGoal)) {
					traceTopRoundedRect(cr, bx, by, barW, bh, Math.min(4, barW * 0.35, bh));
					cr.setSourceRGBA(fgRgb[0], fgRgb[1], fgRgb[2], isHovered ? 0.65 : 0.5);
					cr.setLineWidth(1);
					cr.stroke();
				}
			}

			if (bar.label) {
				const cx = PAD_L + i * slotW + slotW * 0.5;
				drawCanvasText(cr, bar.label, cx, plotBottom + 5, {
					font: bar.isCurrent ? '600 9px sans-serif' : '9px sans-serif',
					align: 'center',
					color: rgbaCss(
						bar.isCurrent ? pal.primary : fgRgb,
						bar.isCurrent ? 0.95 : pal.highContrast ? 0.88 : 0.6
					)
				});
			}
		}

		// Dashed daily goal threshold in 7-day mode
		if (goalSec > 0 && viewMode === 'week') {
			const goalY = Math.round(plotBottom - Math.min(1, goalSec / scaleMax) * plotH) + 0.5;
			cr.save();
			cr.setDash([5, 4], 0);
			cr.setSourceRGBA(pal.warning[0], pal.warning[1], pal.warning[2], 0.85);
			cr.setLineWidth(1.25);
			cr.moveTo(PAD_L, goalY);
			cr.lineTo(PAD_L + plotW, goalY);
			cr.stroke();
			cr.restore();

			drawCanvasText(cr, 'Goal', PAD_L + 3, Math.max(0, goalY - 12), {
				font: '600 9px sans-serif',
				color: rgbaCss(pal.warning, 0.95)
			});
		}

		cr.restore();
	}

	const attachCanvas = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(drawChart);
		return () => {
			widget.set_draw_func?.(null);
			if (area === widget) area = null;
			if (resetTimer !== null) {
				clearTimeout(resetTimer);
				resetTimer = null;
			}
		};
	});

	const attachDrag = dragGesture({
		button: 1,
		onStart: (x) => {
			isTouchDragging = true;
			pinnedTouch = true;
			dragStartX = x;
			inspectAtX(x);
		},
		onMove: (dx) => {
			if (!isTouchDragging) return;
			inspectAtX(dragStartX + dx);
		},
		onEnd: (dx) => {
			if (!isTouchDragging) return;
			isTouchDragging = false;
			inspectAtX(dragStartX + dx);
		}
	});

	$effect(() => {
		void chartBars;
		void viewMode;
		void hoverIndex;
		void dailyGoalEnabled;
		void dailyGoalMinutes;
		void theme.themeRevision;
		area?.queue_draw?.();
	});
</script>

<box
	orientation="vertical"
	spacing={10}
	width-request={isSettings ? undefined : 388}
	hexpand={isSettings}
	class={isStandalone ? 'st-panel-standalone' : 'st-panel-wrap'}
	accessible-role="region"
	aria-label="Screen Time and Digital Wellbeing"
>
	{#if !isSettings}
		<PopoverHeader
			title="Screen Time"
			subtitle={headerSubtitle}
			icon="hourglass_top"
			{showBack}
			onback={handleBack}
		>
			{#snippet actions()}
				{#if provider}
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label={isPaused ? 'Resume tracking' : 'Pause tracking'}
						tooltip={isPaused ? 'Resume tracking' : 'Pause tracking'}
						onclick={() => provider.setPaused(!isPaused)}
					>
						<MatIcon name={isPaused ? 'play_arrow' : 'pause'} size={15} />
					</button>
					<button
						class="shell-chip sm"
						class:danger={confirmReset}
						focusable
						aria-label={confirmReset ? 'Confirm reset today screen time' : 'Reset today screen time'}
						tooltip={confirmReset ? 'Click again to clear today’s data' : 'Reset today'}
						onclick={handleResetClick}
					>
						{confirmReset ? 'Confirm?' : 'Reset'}
					</button>
				{/if}
			{/snippet}
		</PopoverHeader>
	{:else if provider}
		<box spacing={8} valign="center" hexpand>
			<label xalign={0} class="shell-pop-sub" hexpand>{headerSubtitle}</label>
			<button
				class="shell-chip sm"
				focusable
				aria-label={isPaused ? 'Resume tracking' : 'Pause tracking'}
				onclick={() => provider.setPaused(!isPaused)}
			>
				{isPaused ? 'Resume' : 'Pause'}
			</button>
			<button
				class="shell-chip sm"
				class:danger={confirmReset}
				focusable
				aria-label={confirmReset ? 'Confirm reset today screen time' : 'Reset today screen time'}
				onclick={handleResetClick}
			>
				{confirmReset ? 'Confirm Reset?' : 'Reset Today'}
			</button>
		</box>
	{/if}

	<SegmentedControl
		label="Screen time view"
		options={viewOptions}
		value={viewMode}
		onchange={(id) => {
			viewMode = id === 'week' ? 'week' : 'today';
			hoverIndex = null;
			pinnedTouch = false;
		}}
	/>

	<!-- Hero Summary Card -->
	<box
		class="st-hero-card"
		class:paused={isPaused}
		class:over-limit={dailyGoalExceeded && !isPaused}
		orientation="vertical"
		spacing={8}
		hexpand
	>
		<centerbox hexpand>
			<box type="start" orientation="vertical" spacing={2}>
				<label xalign={0} class="st-hero-time">
					{formatDurationCompact(viewMode === 'week' ? weekAvgSeconds : todayTotalSeconds)}
				</label>
				<label xalign={0} class="st-hero-caption">
					{viewMode === 'week' ? '7-day daily average' : 'Active screen time today'}
				</label>
			</box>
			<box type="end" valign="start">
				<label
					class={`st-status-chip ${isPaused ? 'paused' : dailyGoalExceeded ? 'over-limit' : trackingActive ? 'good' : ''}`}
				>
					{#if isPaused}
						Paused
					{:else if dailyGoalExceeded}
						Goal reached
					{:else if dailyGoalEnabled}
						{Math.round(dailyGoalProgress * 100)}% of {formatDurationCompact(dailyGoalMinutes * 60)}
					{:else if trackingActive}
						Live
					{:else}
						Standby
					{/if}
				</label>
			</box>
		</centerbox>

		{#if dailyGoalEnabled}
			<levelbar
				class={`st-goal-bar ${dailyGoalExceeded ? 'over-limit' : dailyGoalProgress >= 0.85 ? 'warn' : ''}`}
				min-value={0}
				max-value={1}
				value={Math.min(1, dailyGoalProgress)}
				hexpand
			/>
		{/if}

		<box class="st-meta-strip" spacing={10} valign="center" hexpand>
			<label class="st-meta-item" xalign={0}>
				Focus: {formatDurationCompact(longestFocusSeconds)}
			</label>
			<label class="st-meta-item" xalign={0}>
				{todaySwitches} switch{todaySwitches === 1 ? '' : 'es'}
			</label>
			{#if breakRemindersEnabled && breakRemainingLabel}
				<label class="st-meta-item" xalign={0}>
					Break in {breakRemainingLabel}
				</label>
			{/if}
		</box>
	</box>

	<!-- Interactive Activity Chart -->
	<box class="st-chart-card" orientation="vertical" spacing={6} hexpand>
		<label
			xalign={0}
			ellipsize="end"
			max-width-chars={44}
			class="st-chart-header shell-num"
			hexpand
		>
			{chartHeaderLabel}
		</label>

		<drawingarea
			{@attach attachCanvas}
			{@attach attachDrag}
			onpointermove={(e) => {
				if (isTouchDragging) return;
				pinnedTouch = false;
				inspectAtX(e.offsetX);
			}}
			onpointerleave={() => {
				if (!pinnedTouch && hoverIndex !== null) {
					hoverIndex = null;
					area?.queue_draw?.();
				}
			}}
			onpointerdown={(e) => {
				if (e.button !== 0) return;
				pinnedTouch = true;
				inspectAtX(e.offsetX);
			}}
			onpointercancel={() => {
				isTouchDragging = false;
				pinnedTouch = false;
				hoverIndex = null;
				area?.queue_draw?.();
			}}
			accessible-role="img"
			aria-label={chartAriaLabel}
			hexpand
			height-request={118}
			cursor="pointer"
		/>
	</box>

	<!-- Category Breakdown -->
	{#if todayCategories.length > 0}
		<box spacing={6} valign="center" hexpand>
			{#each todayCategories.slice(0, 4) as cat (cat.category)}
				<box class="st-cat-chip" spacing={4} valign="center">
					<label>{cat.label}</label>
					<label class="st-cat-share">{Math.round(cat.share * 100)}%</label>
				</box>
			{/each}
		</box>
	{/if}

	<!-- Active Target Limits Strip -->
	{#if limitedEntries.length > 0}
		<box orientation="vertical" spacing={4} hexpand>
			<label xalign={0} class="shell-section-label">DAILY LIMITS</label>
			{#each limitedEntries.slice(0, 4) as lim (lim.key)}
				<centerbox
					class={`st-limit-row ${lim.overLimit ? 'over-limit' : (lim.remainingSeconds ?? 9999) <= 300 ? 'warn' : ''}`}
					hexpand
				>
					<box type="start" orientation="vertical" spacing={1} hexpand>
						<label xalign={0} ellipsize="end" max-width-chars={24}>{lim.label}</label>
						<label xalign={0} class="shell-pop-sub shell-num">
							{formatDurationCompact(lim.seconds)} / {formatDurationCompact((lim.limitMinutes ?? 0) * 60)} · {formatRemaining(lim)}
						</label>
					</box>
					<box type="end" spacing={4} valign="center">
						{#if lim.overLimit || (lim.remainingSeconds !== null && lim.remainingSeconds <= 300)}
							<button
								class="shell-chip sm"
								focusable
								aria-label={`Snooze ${lim.label} limit by 15 minutes`}
								onclick={() => provider?.snoozeTargetLimit(lim.key, 15)}
							>
								+15m
							</button>
						{/if}
						<button
							class="shell-icon-btn sm"
							focusable
							aria-label={`Remove daily limit for ${lim.label}`}
							tooltip="Remove limit"
							onclick={() => provider?.setTargetLimit(lim.key, null)}
						>
							<MatIcon name="close" size={14} />
						</button>
					</box>
				</centerbox>
			{/each}
		</box>
	{/if}

	<!-- Top Apps & Websites List -->
	<box orientation="vertical" spacing={6} hexpand>
		<label xalign={0} class="shell-section-label">TOP APPS & WEBSITES</label>
		<PanelScroll {presentation} maxContentHeight={scrollMaxHeight} hexpand>
			<box orientation="vertical" spacing={6} hexpand>
				{#if visibleEntries.length === 0}
					<box class="st-empty-card" orientation="vertical" spacing={4} hexpand>
						<label xalign={0}>No screen time recorded today yet</label>
						<label xalign={0} class="shell-pop-sub">
							Switch between windows or websites to start measuring active usage.
						</label>
					</box>
				{:else}
					{#each visibleEntries as entry (entry.key)}
						{@const iconFile = resolveEntryIconFile(entry)}
						{@const iconName = resolveEntryIconName(entry)}
						{@const isActive = activeTarget?.key === entry.key}
						{@const isWarn =
							!entry.overLimit && entry.remainingSeconds !== null && entry.remainingSeconds <= 300}
						<box
							class="st-target-row"
							class:active-now={isActive}
							orientation="vertical"
							spacing={4}
							hexpand
						>
							<centerbox hexpand>
								<box type="start" spacing={8} valign="center" hexpand>
									<box class="st-target-icon-box" valign="center" halign="center">
										{#if iconFile}
											<CoverImage file={iconFile} width={20} height={20} radius={5} />
										{:else if iconName}
											<image icon-name={iconName} pixel-size={18} />
										{:else}
											<MatIcon name={entry.kind === 'site' ? 'public' : 'apps'} size={16} />
										{/if}
									</box>
									<box orientation="vertical" spacing={1} hexpand>
										<box spacing={5} valign="center">
											<label xalign={0} ellipsize="end" max-width-chars={18}>{entry.label}</label>
											{#if entry.kind === 'site'}
												<label class="st-target-kind-badge">Site</label>
											{/if}
										</box>
										<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={26}>
											{CATEGORY_LABELS[entry.category]}{entry.limitMinutes !== null ? ` · ${formatRemaining(entry)}` : ''}
										</label>
									</box>
								</box>

								<box type="end" spacing={6} valign="center">
									<label class="shell-num" xalign={1}>
										{formatDurationCompact(entry.seconds)}
									</label>
									{#if entry.overLimit}
										<button
											class="shell-chip sm"
											focusable
											aria-label={`Snooze ${entry.label} limit by 15 minutes`}
											onclick={() => provider?.snoozeTargetLimit(entry.key, 15)}
										>
											+15m
										</button>
									{/if}
									<SelectBox
										options={limitOptionsFor(entry)}
										value={entry.limitMinutes ? String(entry.limitMinutes) : '0'}
										ariaLabel={`Daily limit for ${entry.label}`}
										searchable={false}
										onchange={(val) => {
											const mins = Number(val);
											provider?.setTargetLimit(entry.key, mins > 0 ? mins : null);
										}}
									/>
								</box>
							</centerbox>

							<levelbar
								class={`st-mini-bar ${entry.overLimit ? 'over-limit' : isWarn ? 'warn' : ''}`}
								min-value={0}
								max-value={1}
								value={Math.max(0.02, Math.min(1, entry.share))}
								hexpand
							/>
						</box>
					{/each}
				{/if}
			</box>
		</PanelScroll>
	</box>
</box>
