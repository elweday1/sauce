<script lang="ts">
	import type { ModuleContext } from '#host';
	import { ControlTile, MatIcon } from '#ui';
	import { getWeatherContext, type WeatherConfig } from './index.ts';
	import { getWeatherStore } from './weather-store.svelte.ts';

	let {
		span = 4,
		rowSpan = 1,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx
	}: {
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<WeatherConfig> | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWeatherContext());
	const weather = getWeatherStore();
	const snap = $derived(weather.snapshot);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);

	const STATUS_ICONS: Record<string, string> = {
		offline: 'cloud_off',
		unconfigured: 'location_off',
		error: 'error_outline'
	};
	const STATUS_SUBS: Record<string, string> = {
		loading: 'Loading…',
		offline: 'Offline',
		unconfigured: 'No location',
		error: 'Retry'
	};

	const iconName = $derived(snap?.iconName || STATUS_ICONS[weather.status] || 'partly_cloudy_day');
	const today = $derived(snap?.daily?.[0] ?? null);
	const hiLo = $derived(today ? `H:${weather.formatTemp(today.highC)}  L:${weather.formatTemp(today.lowC)}` : '');
	const locationText = $derived.by(() => {
		const raw = snap?.location?.trim() || '';
		return !raw || /^(geoip|gps|gnss|wifi|wi-fi|ichnaea)\b/i.test(raw) || /\((?:ichnaea|mls|geoip)\)/i.test(raw)
			? ''
			: raw;
	});
	const feelsText = $derived(snap ? `Feels ${weather.formatTemp(snap.feelsLikeC)}` : '');
	const titleText = $derived(snap ? weather.formatTemp(snap.tempC) : 'Weather');
	const rowTitle = $derived(snap && span >= 4 && locationText ? `${titleText} · ${locationText}` : titleText);
	const subtitleText = $derived(
		snap
			? [snap.condition || 'Current', feelsText, span >= 5 ? hiLo : ''].filter(Boolean).join(' · ')
			: (STATUS_SUBS[weather.status] ?? (resolvedCtx ? 'Tap to view' : 'Unavailable'))
	);
	const tallMeta = $derived(
		snap ? [feelsText, hiLo, span >= 4 ? `${Math.round(snap.humidity)}%` : ''].filter(Boolean).join(' · ') : ''
	);
	const tooltipText = $derived(
		snap
			? `${snap.location}: ${weather.formatTemp(snap.tempC, true)}, ${snap.condition} · ${feelsText}${hiLo ? ` (${hiLo})` : ''}`
			: 'Weather'
	);
</script>

{#if rowSpan >= 2 && span >= 3 && snap}
	<button
		class="tile tile-card-btn interactive weather-tile-tall"
		class:active={true}
		vexpand
		hexpand
		valign="fill"
		halign="fill"
		focusable
		aria-expanded={expanded}
		aria-label={`${titleText} ${locationText || 'Weather'} ${snap.condition || ''}`.trim()}
		tooltip={tooltipText}
		onclick={() => triggerExpand?.()}
	>
		<box orientation="vertical" spacing={4} hexpand vexpand valign="center">
			<box spacing={6} valign="center" hexpand>
				<MatIcon name={iconName} size={20} filled class="weather-tile-icon" />
				<label xalign={0} class="weather-tile-loc" hexpand ellipsize="end" width-chars={1}>
					{locationText || 'Weather'}
				</label>
				<MatIcon name="chevron_right" size={16} class="tile-chevron" />
			</box>
			<box spacing={8} valign="end" hexpand>
				<label xalign={0} class="weather-tile-temp shell-num">{titleText}</label>
				<label xalign={0} class="weather-tile-cond" hexpand ellipsize="end" width-chars={1} valign="end">
					{snap.condition || 'Current'}
				</label>
			</box>
			{#if tallMeta}
				<label xalign={0} class="weather-tile-meta shell-num" ellipsize="end" width-chars={1}>{tallMeta}</label>
			{/if}
		</box>
	</button>
{:else}
	<ControlTile
		{span}
		{rowSpan}
		icon={iconName}
		iconFilled={Boolean(snap)}
		title={rowTitle}
		shortTitle={titleText}
		subtitle={subtitleText}
		active={Boolean(snap)}
		{expanded}
		tooltip={tooltipText}
		onExpand={triggerExpand}
	/>
{/if}
