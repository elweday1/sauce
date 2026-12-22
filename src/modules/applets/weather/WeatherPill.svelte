<script lang="ts">
	/**
	 * Uniform Weather Bar Pill (`src/modules/applets/weather/WeatherPill.svelte`).
	 */
	import { untrack } from 'svelte';
	import type { LocationContract, NetworkContract, SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import type { ModuleContext } from '#host/types';
	import { MatIcon, StatusPill, type CapabilityHostLike, type ContextMenuItem } from '#ui';
	import { getWeatherContext, type WeatherConfig } from './index.ts';
	import { getWeatherStore } from './weather-store.svelte.ts';
	import WeatherPanel from './WeatherPanel.svelte';

	const STATUS_ICONS: Record<string, string> = {
		offline: 'cloud_off',
		unconfigured: 'location_off',
		error: 'error_outline'
	};
	const STATUS_LABELS: Record<string, string> = {
		loading: '…',
		offline: 'Offline',
		unconfigured: 'No loc',
		error: 'Retry'
	};

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<WeatherConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<WeatherConfig>;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWeatherContext());
	const weather = getWeatherStore();
	let popOpen = $state(false);

	$effect(() => {
		const merged = { ...(resolvedCtx?.config ?? {}), ...(config ?? {}) };
		const c = resolvedCtx;
		const h = host;
		untrack(() => {
			weather.start({
				config: merged,
				getLocation: () => c?.useOptional<LocationContract>('location') ?? h?.registry?.useOptional<LocationContract>('location'),
				getSession: () => c?.useOptional<SessionContract>('session') ?? h?.registry?.useOptional<SessionContract>('session'),
				getNetwork: () => c?.useOptional<NetworkContract>('network') ?? h?.registry?.useOptional<NetworkContract>('network')
			});
		});
	});

	$effect(() => resolvedCtx?.on('surface:close-all', () => (popOpen = false)));

	const snap = $derived(weather.snapshot);
	const isWarnState = $derived(
		!snap && (weather.status === 'offline' || weather.status === 'error' || weather.status === 'unconfigured')
	);
	const pillIcon = $derived(snap ? snap.iconName : (STATUS_ICONS[weather.status] ?? 'partly_cloudy_day'));
	const pillText = $derived(snap ? weather.formatTemp(snap.tempC) : (STATUS_LABELS[weather.status] ?? '--°'));

	const ariaLabel = $derived(
		snap
			? `Weather in ${snap.location}: ${weather.formatTemp(snap.tempC, true)}, ${snap.condition}`
			: weather.errorMessage
				? `Weather unavailable: ${weather.errorMessage}`
				: 'Weather forecast'
	);

	const pillTooltip = $derived.by(() => {
		if (!snap) return ariaLabel;
		const base = `${snap.location}: ${weather.formatTemp(snap.tempC, true)}, ${snap.condition} (Feels ${weather.formatTemp(snap.feelsLikeC, true)})`;
		const note = weather.pausedReason || weather.errorMessage;
		return note ? `${base} · ${note}` : base;
	});

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: snap?.location || 'Weather', section: true },
		{
			id: 'unit',
			label: weather.unit === 'f' ? 'Switch to Celsius (°C)' : 'Switch to Fahrenheit (°F)',
			icon: 'thermostat',
			action: () => weather.toggleUnit()
		},
		{
			id: 'refresh',
			label: weather.refreshing ? 'Refreshing…' : 'Refresh Weather',
			icon: 'refresh',
			disabled: weather.refreshing,
			action: () => void weather.refresh(true)
		},
		...(snap
			? [
					{ id: 'sep1', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'copy',
						label: 'Copy Weather Summary',
						icon: 'content_copy',
						action: () =>
							clipboard.writeText(
								`${snap.location}: ${weather.formatTemp(snap.tempC, true)}, ${snap.condition} (Feels ${weather.formatTemp(snap.feelsLikeC, true)}, Humidity ${snap.humidity}%, Wind ${snap.windKmh} km/h)`
							)
					} satisfies ContextMenuItem
				]
			: [])
	]);
</script>

<StatusPill
	bind:open={popOpen}
	class="weather-pill"
	warn={isWarnState}
	ariaExpanded={popOpen}
	{ariaLabel}
	tooltip={pillTooltip}
	{onOpenPanel}
	menuItems={ctxItems}
	menuLabel="Weather options"
>
	{#snippet popover(close)}
		<WeatherPanel ctx={resolvedCtx} {host} {config} presentation="popover" active onClose={close} />
	{/snippet}

	<box spacing={5} valign="center">
		<MatIcon name={pillIcon} size={15} class={isWarnState ? 'shell-warn-icon' : 'shell-primary-icon'} />
		<label class="shell-num weather-pill-temp">{pillText}</label>
	</box>
</StatusPill>
