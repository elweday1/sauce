<script lang="ts">
	import { animatePopover, copyToClipboard, setup } from 'svelte-gjs';
	import {
		ContextMenu,
		MatIcon,
		shouldAutoOpen,
		type ContextMenuApi,
		type ContextMenuItem
	} from '../shell/index.js';
	import { weather } from '../services/weather.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';

	let ctxMenu: ContextMenuApi | null = null;
	const w = $derived(weather.current);

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: w.location || 'Weather', section: true },
		{
			id: 'unit',
			label: weather.useFahrenheit ? 'Switch to Celsius (°C)' : 'Switch to Fahrenheit (°F)',
			icon: 'thermostat',
			action: () => weather.toggleUnit()
		},
		{
			id: 'refresh',
			label: 'Refresh Weather',
			icon: 'refresh',
			disabled: weather.refreshing,
			action: () => weather.refresh()
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'copy',
			label: 'Copy Weather Summary',
			icon: 'content_copy',
			disabled: !w.available,
			action: () =>
				copyToClipboard(
					`${w.location}: ${weather.formatTemp(w.tempC, true)}, ${w.condition} (Feels ${weather.formatTemp(w.feelsLikeC, true)}, Humidity ${w.humidity}%, Wind ${w.windKmh} km/h)`
				)
		}
	]);

	const autoOpen = shouldAutoOpen('weather');
	const attachAuto = setup((wgt: any) => {
		const unregister = popouts.register('weather', {
			open: () => { if (!wgt.get_visible?.()) wgt.popup?.(); },
			close: () => wgt.popdown?.(),
			isOpen: () => Boolean(wgt.get_visible?.())
		});
		const t = autoOpen ? setTimeout(() => wgt.popup?.(), 550) : null;
		return () => {
			unregister();
			if (t) clearTimeout(t);
		};
	});

	// Compute week-wide min/max for visual daily temperature range bars
	const weekRange = $derived.by(() => {
		if (w.daily.length === 0) return { min: 0, max: 1 };
		let lo = Infinity;
		let hi = -Infinity;
		for (const d of w.daily) {
			if (d.lowC < lo) lo = d.lowC;
			if (d.highC > hi) hi = d.highC;
		}
		return { min: lo, max: Math.max(lo + 1, hi) };
	});

	function barMargin(low: number, high: number): { left: number; width: number } {
		const span = weekRange.max - weekRange.min;
		const left = Math.round(((low - weekRange.min) / span) * 44);
		const right = Math.round(((high - weekRange.min) / span) * 44);
		return { left, width: Math.max(10, right - left + 12) };
	}
</script>

<menubutton
	class="dms-pill"
	tooltip="Weather: {w.condition} (Right-click: Options)"
	onrightclick={() => ctxMenu?.open()}
>
	<ContextMenu items={ctxItems} onbind={(api) => (ctxMenu = api)} />
	<box spacing={5} valign="center">
		<MatIcon name={w.iconName} size={16} />
		<label class="dms-num">{weather.formatTemp(w.tempC)}</label>
	</box>

	<popover {@attach animatePopover()} {@attach attachAuto} autohide={!autoOpen} class="dms-popover" position="bottom" has-arrow={false}>
		<box orientation="vertical" spacing={10} width-request={326}>
			<!-- Hero Weather Header with aligned 32px controls -->
			<centerbox>
				<box type="start" spacing={12} valign="center">
					<MatIcon name={w.iconName} size={36} class="dms-primary-icon" />
					<box orientation="vertical" spacing={1}>
						<box spacing={7} valign="baseline">
							<label class="dms-hero-temp dms-num">
								{w.available ? weather.formatTemp(w.tempC) : '--°'}
							</label>
							<label class="dms-pop-title">{w.available ? w.condition : 'Unavailable'}</label>
						</box>
						<label xalign={0} class="dms-pop-sub">{w.location}</label>
					</box>
				</box>
				<box type="end" spacing={5} valign="center">
					<button
						class="dms-chip sm"
						tooltip="Switch °C / °F"
						onclick={() => weather.toggleUnit()}
					>
						{weather.useFahrenheit ? '°F' : '°C'}
					</button>
					<button
						class="dms-icon-btn sm"
						disabled={weather.refreshing}
						tooltip="Refresh Weather"
						onclick={() => weather.refresh()}
					>
						<MatIcon name="refresh" size={16} class={weather.refreshing ? 'dms-spin' : ''} />
					</button>
				</box>
			</centerbox>

			{#if w.available}
				<!-- Unified 3x2 Telemetry Card (zero 6-box border soup!) -->
				<box class="dms-card" orientation="vertical" spacing={8}>
					<grid column-homogeneous column-spacing={10} row-spacing={10}>
						<box col={0} row={0} orientation="vertical" spacing={2}>
							<box spacing={4} valign="center">
								<MatIcon name="thermostat" size={13} class="dms-primary-icon" />
								<label class="dms-pop-sub">Feels</label>
							</box>
							<label xalign={0} class="dms-num">{weather.formatTemp(w.feelsLikeC, true)}</label>
						</box>
						<box col={1} row={0} orientation="vertical" spacing={2}>
							<box spacing={4} valign="center">
								<MatIcon name="water_drop" size={13} class="dms-primary-icon" />
								<label class="dms-pop-sub">Humidity</label>
							</box>
							<label xalign={0} class="dms-num">{w.humidity}%</label>
						</box>
						<box col={2} row={0} orientation="vertical" spacing={2}>
							<box spacing={4} valign="center">
								<MatIcon name="air" size={13} class="dms-primary-icon" />
								<label class="dms-pop-sub">Wind</label>
							</box>
							<label xalign={0} class="dms-num">{w.windKmh} km/h</label>
						</box>
						<box col={0} row={1} orientation="vertical" spacing={2}>
							<box spacing={4} valign="center">
								<MatIcon name="wb_sunny" size={13} class="dms-warn-icon" />
								<label class="dms-pop-sub">UV Index</label>
							</box>
							<label xalign={0} class="dms-num">{w.uvIndex !== null ? w.uvIndex : '--'}</label>
						</box>
						<box col={1} row={1} orientation="vertical" spacing={2}>
							<box spacing={4} valign="center">
								<MatIcon name="rainy" size={13} class="dms-primary-icon" />
								<label class="dms-pop-sub">Rain</label>
							</box>
							<label xalign={0} class="dms-num">{w.precipProb !== null ? `${w.precipProb}%` : '--'}</label>
						</box>
						<box col={2} row={1} orientation="vertical" spacing={2}>
							<box spacing={4} valign="center">
								<MatIcon name="wb_twilight" size={13} class="dms-warn-icon" />
								<label class="dms-pop-sub">Daylight</label>
							</box>
							<label xalign={0} class="dms-pop-sub dms-num">
								{w.sunrise && w.sunset ? `${w.sunrise}–${w.sunset}` : '--'}
							</label>
						</box>
					</grid>
				</box>

				<!-- Unified Hourly Forecast Strip -->
				{#if w.hourly.length > 0}
					<box class="dms-card compact" spacing={2} homogeneous>
						{#each w.hourly as pt, idx (pt.hourLabel)}
							<box class="dms-forecast-col" class:now={idx === 0} orientation="vertical" spacing={4} halign="fill">
								<label class="dms-pop-sub dms-num" class:dms-accent-text={idx === 0} halign="center">{pt.hourLabel}</label>
								<MatIcon name={pt.iconName} size={17} class="dms-primary-icon" />
								<label class="dms-num" halign="center">{weather.formatTemp(pt.tempC)}</label>
							</box>
						{/each}
					</box>
				{/if}

				<!-- 4-Day Forecast with visual temperature range bars -->
				{#if w.daily.length > 0}
					<box class="dms-card" orientation="vertical" spacing={7}>
						{#each w.daily as d (d.dayLabel)}
							{@const range = barMargin(d.lowC, d.highC)}
							<centerbox>
								<box type="start" spacing={8} valign="center" width-request={88}>
									<MatIcon name={d.iconName} size={16} class="dms-primary-icon" />
									<label xalign={0}>{d.dayLabel}</label>
								</box>
								<box type="end" spacing={8} valign="center">
									<label width-request={26} xalign={1} class="dms-pop-sub dms-num">{weather.formatTemp(d.lowC)}</label>
									<box class="dms-temp-track" valign="center" width-request={58}>
										<box
											class="dms-temp-fill"
											margin-start={range.left}
											width-request={range.width}
										/>
									</box>
									<label width-request={26} xalign={1} class="dms-num">{weather.formatTemp(d.highC)}</label>
								</box>
							</centerbox>
						{/each}
					</box>
				{/if}
			{/if}
		</box>
	</popover>
</menubutton>
