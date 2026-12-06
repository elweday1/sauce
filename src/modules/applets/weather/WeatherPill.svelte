<script lang="ts">
	/**
	 * Uniform Weather Bar Pill (`src/modules/applets/weather/WeatherPill.svelte`).
	 *
	 * - Semantic `<button>` pill with weather icon + temperature (or explicit Offline / Retry indicator —
	 *   never permanently stuck on "Loading…").
	 * - Lazy `ContextMenu` + touch `longPress` & right-click via `contextMenuTrigger`.
	 */
	import { untrack } from 'svelte';
	import type { LocationContract } from './deps.types.ts';
	import type { NetworkContract } from './deps.types.ts';
	import type { SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext, ServiceKey } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getWeatherContext, type WeatherConfig } from './index.ts';
	import { getWeatherStore } from './weather-store.svelte.ts';
	import WeatherPanel from './WeatherPanel.svelte';

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<WeatherConfig> | null;
		host?: { registry?: { useOptional<T>(token: ServiceKey): T | undefined } } | null;
		config?: Partial<WeatherConfig>;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWeatherContext());
	const weather = getWeatherStore();

	// Ensure store is initialized even when mounted standalone outside `start()`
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

	let popOpen = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		return c.on('surface:close-all', () => {
			closePopover();
			ctxMenu?.close();
		});
	});

	const snap = $derived(weather.snapshot);
	const isWarnState = $derived(
		!snap &&
			(weather.status === 'offline' ||
				weather.status === 'error' ||
				weather.status === 'unconfigured')
	);

	const pillIcon = $derived.by(() => {
		if (snap) return snap.iconName;
		if (weather.status === 'offline') return 'cloud_off';
		if (weather.status === 'unconfigured') return 'location_off';
		if (weather.status === 'error') return 'error_outline';
		return 'partly_cloudy_day';
	});

	const pillText = $derived.by(() => {
		if (snap) return weather.formatTemp(snap.tempC);
		if (weather.status === 'loading') return '…';
		if (weather.status === 'offline') return 'Offline';
		if (weather.status === 'unconfigured') return 'No loc';
		if (weather.status === 'error') return 'Retry';
		return '--°';
	});

	const ariaLabel = $derived.by(() => {
		if (snap) {
			return `Weather in ${snap.location}: ${weather.formatTemp(snap.tempC, true)}, ${snap.condition}`;
		}
		if (weather.errorMessage) return `Weather unavailable: ${weather.errorMessage}`;
		return 'Weather forecast';
	});

	const pillTooltip = $derived.by(() => {
		if (snap) {
			const base = `${snap.location}: ${weather.formatTemp(snap.tempC, true)}, ${snap.condition} (Feels ${weather.formatTemp(snap.feelsLikeC, true)})`;
			const note = weather.pausedReason || weather.errorMessage;
			return note ? `${base} · ${note}` : base;
		}
		return ariaLabel;
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => [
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

	function handleClick() {
		if (onOpenPanel) {
			onOpenPanel();
			return;
		}
		if (popOpen) closePopover();
		else popOpen = true;
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

<button
	class="shell-pill weather-pill"
	class:warn={isWarnState}
	class:active={popOpen}
	valign="center"
	focusable
	aria-label={ariaLabel}
	aria-expanded={popOpen}
	aria-haspopup={true}
	tooltip={pillTooltip}
	{@attach contextMenuTrigger(() => ctxMenu)}
	onclick={handleClick}
>
	<ContextMenu label="Weather options" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

	{#if popOpen}
		<popover
			{@attach animatePopover()}
			{@attach attachPopover}
			autohide={true}
			class="shell-popover"
			position="bottom"
			has-arrow={false}
			onclosed={() => (popOpen = false)}
		>
			<WeatherPanel
				ctx={resolvedCtx}
				{host}
				{config}
				presentation="popover"
				active={popOpen}
				onClose={closePopover}
			/>
		</popover>
	{/if}

	<box spacing={5} valign="center">
		<MatIcon
			name={pillIcon}
			size={15}
			class={isWarnState ? 'shell-warn-icon' : 'shell-primary-icon'}
		/>
		<label class="shell-num weather-pill-temp">{pillText}</label>
	</box>
</button>
