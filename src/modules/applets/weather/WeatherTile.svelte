<script lang="ts">
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getWeatherContext, type WeatherConfig } from './index.ts';
	import { getWeatherStore } from './weather-store.svelte.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx
	}: {
		span?: number;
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

	const iconName = $derived.by(() => {
		if (snap?.icon) return snap.icon;
		if (weather.status === 'offline') return 'cloud_off';
		if (weather.status === 'unconfigured') return 'location_off';
		if (weather.status === 'error') return 'error_outline';
		return 'partly_cloudy_day';
	});

	const titleText = $derived(snap ? weather.formatTemp(snap.tempC) : 'Weather');
	const subtitleText = $derived.by(() => {
		if (snap) return snap.condition || snap.location || 'Current';
		if (weather.status === 'loading') return 'Loading…';
		if (weather.status === 'offline') return 'Offline';
		if (weather.status === 'unconfigured') return 'No location';
		if (weather.status === 'error') return 'Retry';
		return resolvedCtx ? 'Tap to view' : 'Unavailable';
	});
</script>

<ControlTile
	{span}
	icon={iconName}
	iconFilled={Boolean(snap)}
	title={titleText}
	shortTitle={titleText}
	subtitle={subtitleText}
	active={Boolean(snap)}
	{expanded}
	tooltip={snap ? `${snap.location}: ${weather.formatTemp(snap.tempC, true)}, ${snap.condition}` : 'Weather'}
	onExpand={triggerExpand}
/>
