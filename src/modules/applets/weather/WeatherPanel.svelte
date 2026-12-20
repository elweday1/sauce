<script lang="ts">
	import { POPOVER_WIDTH_COMPACT, popoverMaxBodyHeight } from '#ui/lib/popover-metrics.ts';
	/**
	 * Uniform Weather Panel (`src/modules/applets/weather/WeatherPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + `onBack?`.
	 * - Explicit Offline / Unconfigured / Error banner with 1-click Retry (NEVER stuck on "Loading…").
	 * - Persisted °C/°F unit toggle, 3×2 telemetry grid, 6-hour strip, and 4-day temperature bars.
	 */
	import { untrack } from 'svelte';
	import type { LocationContract } from './deps.types.ts';
	import type { NetworkContract } from './deps.types.ts';
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext, PresentationMode, ServiceKey } from '#host/types';
	import { MatIcon, PopoverHeader } from '#ui';
	import { getWeatherContext, type WeatherConfig } from './index.ts';
	import { getWeatherStore } from './weather-store.svelte.ts';

	let {
		ctx,
		host,
		config,
		presentation = 'popover',
		monitorHeight = 1080,
		active: _active = true,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<WeatherConfig> | null;
		host?: { registry?: { useOptional<T>(token: ServiceKey): T | undefined } } | null;
		config?: Partial<WeatherConfig>;
		presentation?: PresentationMode;
		monitorHeight?: number;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWeatherContext());
	const handleBack = $derived(onBack ?? onback);
	const weather = getWeatherStore();

	$effect(() => {
		const mergedCfg = { ...(resolvedCtx?.config ?? {}), ...(config ?? {}) };
		untrack(() => {
			weather.start({
				config: mergedCfg,
				getLocation: () =>
					resolvedCtx?.useOptional<LocationContract>('location') ?? host?.registry?.useOptional<LocationContract>('location'),
				getSession: () =>
					resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session'),
				getNetwork: () =>
					resolvedCtx?.useOptional<NetworkContract>('network') ?? host?.registry?.useOptional<NetworkContract>('network')
			});
		});
	});

	const snap = $derived(weather.snapshot);
	const panelDaily = $derived(snap?.daily.slice(0, 4) ?? []);

	const weekRange = $derived.by(() => {
		const list = panelDaily;
		if (list.length === 0) return { min: 0, max: 1 };
		let lo = Infinity;
		let hi = -Infinity;
		for (const d of list) {
			if (d.lowC < lo) lo = d.lowC;
			if (d.highC > hi) hi = d.highC;
		}
		return { min: lo, max: Math.max(lo + 1, hi) };
	});

	function formatUpdatedTime(ms: number): string {
		try {
			return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
		} catch {
			return '';
		}
	}

	function barGeometry(low: number, high: number): { left: number; width: number } {
		const span = weekRange.max - weekRange.min;
		const left = Math.max(0, Math.min(44, Math.round(((low - weekRange.min) / span) * 44)));
		const right = Math.max(left, Math.min(44, Math.round(((high - weekRange.min) / span) * 44)));
		const width = Math.max(10, Math.min(56 - left, right - left + 12));
		return { left, width };
	}

	const statusBanner = $derived.by<{
		icon: string;
		title: string;
		body: string;
		tone: 'warn' | 'error' | 'info';
		actionLabel: string;
	} | null>(() => {
		if (weather.status === 'offline') {
			return {
				icon: 'cloud_off',
				title: 'Weather Offline',
				body: weather.errorMessage || 'Connect to the internet or click Retry to fetch the forecast.',
				tone: 'warn',
				actionLabel: 'Retry'
			};
		}
		if (weather.status === 'unconfigured') {
			return {
				icon: 'location_off',
				title: 'Location Not Configured',
				body: weather.errorMessage || 'Enable the location provider or configure coordinates in config.kdl.',
				tone: 'warn',
				actionLabel: 'Retry'
			};
		}
		if (weather.status === 'error' || weather.errorMessage) {
			return {
				icon: 'error_outline',
				title: snap ? 'Using Cached Forecast' : 'Weather Unavailable',
				body: weather.errorMessage || 'Could not reach Open-Meteo.',
				tone: snap ? 'warn' : 'error',
				actionLabel: 'Retry'
			};
		}
		if (weather.pausedReason) {
			return {
				icon: 'data_saver_on',
				title: 'Auto-Refresh Paused',
				body: weather.pausedReason,
				tone: 'info',
				actionLabel: 'Fetch'
			};
		}
		return null;
	});

	const headerSubtitle = $derived.by(() => {
		if (snap) {
			if (weather.refreshing) return `${snap.location} · Updating…`;
			const updated = formatUpdatedTime(snap.fetchedAtMs);
			return updated ? `${snap.location} · ${updated}` : snap.location;
		}
		return weather.refreshing ? 'Updating forecast…' : 'Forecast unavailable';
	});

	const refreshTooltip = $derived.by(() => {
		if (!snap) return 'Refresh Weather';
		const updated = formatUpdatedTime(snap.fetchedAtMs);
		return updated ? `Refresh Weather (Updated ${updated})` : 'Refresh Weather';
	});
</script>

<box
	class="weather-panel weather-panel-{presentation}"
	orientation="vertical"
	spacing={10}
	width-request={presentation === 'popover' ? POPOVER_WIDTH_COMPACT : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Weather Forecast"
>
	<PopoverHeader
		title={snap ? `${weather.formatTemp(snap.tempC)} · ${snap.condition}` : 'Weather'}
		subtitle={headerSubtitle}
		icon={snap?.iconName || 'partly_cloudy_day'}
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			<button
				class="shell-chip sm"
				focusable
				aria-label={weather.unit === 'f' ? 'Switch temperature unit to Celsius' : 'Switch temperature unit to Fahrenheit'}
				tooltip="Switch °C / °F (persisted)"
				onclick={() => weather.toggleUnit()}
			>
				°{weather.unit.toUpperCase()}
			</button>
			<button
				class="shell-icon-btn sm"
				focusable
				disabled={weather.refreshing}
				aria-label="Refresh weather forecast"
				tooltip={refreshTooltip}
				onclick={() => void weather.refresh(true)}
			>
				<MatIcon name="refresh" size={15} class={weather.refreshing ? 'shell-spin' : ''} />
			</button>
		{/snippet}
	</PopoverHeader>

	<scrolledwindow
		class="weather-scroll"
		hscrollbar-policy="never"
		vscrollbar-policy="automatic"
		propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
		max-content-height={presentation === 'popover' || presentation === 'subpage' ? popoverMaxBodyHeight(monitorHeight, 460) : undefined}
		vexpand
	>
	<box orientation="vertical" spacing={10}>
	<!-- EXPLICIT OFFLINE / UNCONFIGURED / ERROR BANNER WITH 1-CLICK RETRY -->
	{#if statusBanner}
		<box
			class="shell-card compact weather-status-banner"
			class:error={statusBanner.tone === 'error'}
			class:info={statusBanner.tone === 'info'}
			spacing={8}
			valign="center"
			accessible-role={statusBanner.tone === 'info' ? 'status' : 'alert'}
		>
			<MatIcon
				name={statusBanner.icon}
				size={18}
				class={statusBanner.tone === 'error'
					? 'shell-danger-icon'
					: statusBanner.tone === 'info'
						? 'shell-primary-icon'
						: 'shell-warn-icon'}
			/>
			<box orientation="vertical" spacing={1} hexpand>
				<label xalign={0} class="shell-pop-title">{statusBanner.title}</label>
				<label xalign={0} wrap class="shell-pop-sub">{statusBanner.body}</label>
			</box>
			<button
				class="shell-btn primary"
				focusable
				disabled={weather.refreshing}
				aria-label={`${statusBanner.actionLabel} fetching weather`}
				onclick={() => void weather.refresh(true)}
			>
				{weather.refreshing ? '…' : statusBanner.actionLabel}
			</button>
		</box>
	{/if}

	{#if snap}
		<!-- HERO TEMPERATURE & 3x2 TELEMETRY GRID -->
		<box class="shell-card" orientation="vertical" spacing={8}>
			<grid column-homogeneous column-spacing={10} row-spacing={10}>
				<box col={0} row={0} orientation="vertical" spacing={2}>
					<box spacing={4} valign="center">
						<MatIcon name="thermostat" size={13} class="shell-primary-icon" />
						<label class="shell-pop-sub">Feels</label>
					</box>
					<label xalign={0} class="shell-num">{weather.formatTemp(snap.feelsLikeC, true)}</label>
				</box>
				<box col={1} row={0} orientation="vertical" spacing={2}>
					<box spacing={4} valign="center">
						<MatIcon name="water_drop" size={13} class="shell-primary-icon" />
						<label class="shell-pop-sub">Humidity</label>
					</box>
					<label xalign={0} class="shell-num">{snap.humidity}%</label>
				</box>
				<box col={2} row={0} orientation="vertical" spacing={2}>
					<box spacing={4} valign="center">
						<MatIcon name="air" size={13} class="shell-primary-icon" />
						<label class="shell-pop-sub">Wind</label>
					</box>
					<label xalign={0} class="shell-num">{snap.windKmh} km/h</label>
				</box>
				<box col={0} row={1} orientation="vertical" spacing={2}>
					<box spacing={4} valign="center">
						<MatIcon name="wb_sunny" size={13} class="shell-warn-icon" />
						<label class="shell-pop-sub">UV Index</label>
					</box>
					<label xalign={0} class="shell-num">{snap.uvIndex !== null ? snap.uvIndex : '--'}</label>
				</box>
				<box col={1} row={1} orientation="vertical" spacing={2}>
					<box spacing={4} valign="center">
						<MatIcon name="rainy" size={13} class="shell-primary-icon" />
						<label class="shell-pop-sub">Rain</label>
					</box>
					<label xalign={0} class="shell-num">{snap.precipProb !== null ? `${snap.precipProb}%` : '--'}</label>
				</box>
				<box
					col={2}
					row={1}
					orientation="vertical"
					spacing={2}
					tooltip={snap.sunrise && snap.sunset ? `Sunrise ${snap.sunrise} · Sunset ${snap.sunset}` : 'Daylight hours'}
				>
					<box spacing={4} valign="center">
						<MatIcon name="wb_twilight" size={13} class="shell-warn-icon" />
						<label class="shell-pop-sub">Daylight</label>
					</box>
					<label xalign={0} ellipsize="end" class="shell-pop-sub shell-num">
						{snap.sunrise && snap.sunset ? `${snap.sunrise}–${snap.sunset}` : '--'}
					</label>
				</box>
			</grid>
		</box>

		<!-- 6-HOUR FORECAST STRIP -->
		{#if snap.hourly.length > 0}
			<box class="shell-card compact" spacing={2} homogeneous>
				{#each snap.hourly as pt, idx (`${idx}:${pt.hourLabel}`)}
					<box
						class="weather-hour-col"
						class:now={idx === 0}
						orientation="vertical"
						spacing={4}
						halign="fill"
						tooltip={`${pt.hourLabel}: ${weather.formatTemp(pt.tempC, true)}`}
					>
						<label class="shell-pop-sub shell-num" class:shell-accent-text={idx === 0} halign="center">
							{pt.hourLabel}
						</label>
						<MatIcon name={pt.iconName} size={17} class="shell-primary-icon" />
						<label class="shell-num" halign="center">{weather.formatTemp(pt.tempC)}</label>
					</box>
				{/each}
			</box>
		{/if}

		<!-- 4-DAY FORECAST WITH TEMPERATURE RANGE BARS -->
		{#if panelDaily.length > 0}
			<box class="shell-card" orientation="vertical" spacing={7}>
				{#each panelDaily as d, idx (d.dateKey || `${idx}:${d.dayLabel}`)}
					{@const range = barGeometry(d.lowC, d.highC)}
					{@const dayTip = `${d.dayLabel}${d.condition ? ` · ${d.condition}` : ''} · High ${weather.formatTemp(d.highC, true)}, Low ${weather.formatTemp(d.lowC, true)}${d.precipProb != null ? ` · Rain ${d.precipProb}%` : ''}`}
					<centerbox tooltip={dayTip}>
						<box type="start" spacing={8} valign="center" width-request={88}>
							<MatIcon name={d.iconName} size={16} class="shell-primary-icon" />
							<label xalign={0} ellipsize="end">{d.dayLabel}</label>
						</box>
						<box type="end" spacing={8} valign="center">
							<label width-request={32} xalign={1} class="shell-pop-sub shell-num">
								{weather.formatTemp(d.lowC)}
							</label>
							<box class="weather-temp-track" valign="center" width-request={56}>
								<box
									class="weather-temp-fill"
									margin-start={range.left}
									width-request={range.width}
								/>
							</box>
							<label width-request={32} xalign={1} class="shell-num">
								{weather.formatTemp(d.highC)}
							</label>
						</box>
					</centerbox>
				{/each}
			</box>
		{/if}
	{:else if weather.refreshing}
		<box class="shell-card weather-loading-card" orientation="vertical" spacing={8} halign="fill">
			<MatIcon name="partly_cloudy_day" size={26} class="shell-primary-icon" />
			<label class="shell-pop-sub" halign="center">Fetching live weather forecast…</label>
		</box>
	{:else if !statusBanner}
		<box class="shell-card weather-empty-card" orientation="vertical" spacing={10} halign="fill">
			<MatIcon name="partly_cloudy_day" size={26} class="shell-muted" />
			<label class="shell-pop-sub" halign="center">No forecast data loaded yet.</label>
			<button
				class="shell-btn primary"
				halign="center"
				focusable
				aria-label="Fetch weather forecast"
				onclick={() => void weather.refresh(true)}
			>
				Fetch Forecast
			</button>
		</box>
	{/if}
	</box>
	</scrolledwindow>
</box>
