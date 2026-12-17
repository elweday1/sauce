<script lang="ts">
	/* global AbortController */
	/** World Clocks, Global City Search & Live Sky View (`src/modules/dash/WorldClockView.svelte`). */
	import { MatIcon } from '#ui';
	import { bindProp, setup, SignalScope } from '#ui/surface';
	import { dashTools } from './dash-tools.svelte.ts';
	import {
		matchOfflineCities,
		searchWorldCities,
		worldCitySky,
		type CitySearchResult
	} from './world-cities.svelte.ts';

	const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);

	let { active = true }: { active?: boolean } = $props();

	let now = $state(new Date());
	let mapped = $state(false);
	let pickerOpen = $state(false);
	let searchQuery = $state('');
	let remoteResults = $state<CitySearchResult[] | null>(null);
	let searching = $state(false);

	const attachRoot = setup((widget: any) => {
		const scope = new SignalScope();
		mapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => (mapped = true));
		scope.connect(widget, 'unmap', () => (mapped = false));
		return () => {
			scope.dispose();
			mapped = false;
		};
	});

	$effect(() => {
		if (!active || !mapped) return;
		now = new Date();
		let tid: ReturnType<typeof setTimeout> | null = null;
		let cancelled = false;
		const scheduleNext = () => {
			if (cancelled) return;
			const d = new Date();
			const ms = Math.max(500, (60 - d.getSeconds()) * 1000 - d.getMilliseconds() + 50);
			tid = setTimeout(() => {
				tid = null;
				if (cancelled) return;
				now = new Date();
				scheduleNext();
			}, ms);
		};
		scheduleNext();
		return () => {
			cancelled = true;
			if (tid !== null) clearTimeout(tid);
		};
	});

	$effect(() => {
		worldCitySky.ensureLoaded(dashTools.worldClocks);
	});

	$effect(() => {
		if (!pickerOpen) {
			remoteResults = null;
			searching = false;
			return;
		}
		const clean = searchQuery.trim();
		if (clean.length < 2) {
			remoteResults = null;
			searching = false;
			return;
		}
		const ac = new AbortController();
		searching = true;
		const tid = setTimeout(() => {
			void searchWorldCities(clean, ac.signal).then((rows) => {
				if (ac.signal.aborted) return;
				remoteResults = rows;
				searching = false;
			});
		}, 220);
		return () => {
			clearTimeout(tid);
			ac.abort();
		};
	});

	const localTimeText = $derived(
		now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: !dashTools.format24h })
	);
	const localTzName = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
	const displays = $derived(dashTools.getWorldClockDisplays(now));
	const offlineResults = $derived(matchOfflineCities(searchQuery, 14));
	const cityResults = $derived(
		searchQuery.trim().length >= 2 && remoteResults ? remoteResults : offlineResults
	);

	function isEntryPinned(entry: CitySearchResult): boolean {
		return dashTools.worldClocks.some(
			(w) => w.id === entry.id || (w.tz === entry.tz && w.label.toLowerCase() === entry.label.toLowerCase())
		);
	}

	function selectCity(entry: CitySearchResult): void {
		if (isEntryPinned(entry)) return;
		dashTools.addWorldClock({
			id: entry.id,
			label: entry.label,
			tz: entry.tz,
			lat: entry.lat,
			lon: entry.lon,
			country: entry.country
		});
		worldCitySky.ensureLoaded(dashTools.worldClocks);
		pickerOpen = false;
		searchQuery = '';
	}
</script>

<box {@attach attachRoot} class="dash-world-root" orientation="vertical" spacing={10} hexpand vexpand>
	<centerbox class="dash-world-header shell-card compact" hexpand>
		<box type="start" orientation="vertical" spacing={1} valign="center">
			<box orientation="horizontal" spacing={6} valign="center">
				<MatIcon name="public" size={16} class="shell-primary-icon" />
				<label label={localTimeText} class="dash-world-local-time shell-num" />
			</box>
			<label label={localTzName} class="dash-world-local-tz shell-muted" xalign={0} ellipsize="end" />
		</box>

		<button
			type="end"
			class="dash-world-add-btn shell-btn"
			class:on={pickerOpen}
			hexpand={false}
			focusable
			valign="center"
			halign="end"
			aria-label={pickerOpen ? 'Close city picker' : 'Add city clock'}
			onclick={() => { pickerOpen = !pickerOpen; if (!pickerOpen) searchQuery = ''; }}
		>
			<box orientation="horizontal" spacing={5} valign="center">
				<MatIcon name={pickerOpen ? 'close' : 'add'} size={15} />
				<label label={pickerOpen ? 'Close' : 'Add City'} />
			</box>
		</button>
	</centerbox>

	{#if pickerOpen}
		<box class="dash-world-picker shell-card compact" orientation="vertical" spacing={8} hexpand>
			<box orientation="horizontal" spacing={6} valign="center" hexpand>
				<MatIcon name="search" size={15} class="shell-muted" />
				<entry
					class="dash-world-search"
					hexpand
					placeholder-text="Search any city worldwide or Region/City..."
					aria-label="Search any city or timezone"
					{@attach bindProp('text', () => searchQuery, (v) => (searchQuery = v))}
				/>
				{#if searching}
					<spinner spinning={true} />
				{/if}
			</box>

			<scrolledwindow class="dash-world-preset-scroll" hexpand hscrollbar-policy="never" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-height={true} max-content-height={164}>
				<box orientation="vertical" spacing={3} hexpand>
					{#each cityResults as city (`${city.id}:${city.tz}`)}
						{@const isPinned = isEntryPinned(city)}
						{@const subMeta = [city.region, city.country, city.tz].filter(Boolean).join(' · ')}
						<button class="dash-world-preset-btn" class:pinned={isPinned} focusable disabled={isPinned} aria-label={isPinned ? `${city.label} already pinned` : `Add ${city.label}`} onclick={() => selectCity(city)}>
							<centerbox hexpand>
								<box type="start" orientation="vertical" spacing={0} valign="center" hexpand>
									<label label={city.label} class="dash-world-preset-city" xalign={0} ellipsize="end" width-chars={1} />
									<label label={subMeta} class="dash-world-preset-tz shell-muted" xalign={0} ellipsize="end" width-chars={1} />
								</box>
								<MatIcon type="end" name={isPinned ? 'check' : 'add_circle_outline'} size={15} class={isPinned ? 'shell-good-icon' : 'shell-primary-icon'} />
							</centerbox>
						</button>
					{/each}
					{#if cityResults.length === 0 && !searching}
						<label label="No matching cities found (try another spelling or Region/City)" class="shell-muted" xalign={0} />
					{/if}
				</box>
			</scrolledwindow>
		</box>
	{/if}

	{#if displays.length > 0}
		<scrolledwindow class="dash-world-list-scroll" hexpand vexpand hscrollbar-policy="never" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-height={true} max-content-height={390}>
			<box class="dash-world-list" orientation="vertical" spacing={8} hexpand>
				{#each displays as wc, idx (wc.id)}
					{@const currentHour = ((Math.floor(wc.hourNum) % 24) + 24) % 24}
					{@const sky = worldCitySky.getForCity(wc)}
					<box class="dash-world-card shell-card compact" class:daytime={wc.isDaytime} class:nighttime={!wc.isDaytime} orientation="vertical" spacing={6} hexpand>
						<centerbox hexpand>
							<box type="start" orientation="horizontal" spacing={8} valign="center" hexpand>
								<MatIcon
									name={sky ? sky.iconName : wc.isDaytime ? 'wb_sunny' : 'dark_mode'}
									size={18}
									class={sky ? `dash-sky-icon sky-${sky.skyTone}` : `dash-world-icon ${wc.isDaytime ? 'day' : 'night'}`}
								/>
								<box orientation="vertical" spacing={1} valign="center">
									<box orientation="horizontal" spacing={6} valign="center">
										<label label={wc.label} class="dash-world-city" ellipsize="end" />
										<label label={wc.offsetText} class="dash-world-offset shell-num" />
										{#if wc.dayDeltaText}
											<label label={wc.dayDeltaText} class="dash-world-delta" />
										{/if}
									</box>
									<label label={wc.country ? `${wc.country} · ${wc.tz}` : wc.tz} class="dash-world-tz shell-muted" xalign={0} ellipsize="end" />
								</box>
							</box>

							<box type="end" orientation="horizontal" spacing={6} valign="center">
								{#if sky}
									<box class="dash-world-sky-chip" spacing={4} valign="center" tooltip={sky.label}>
										<MatIcon name={sky.iconName} size={13} class="dash-sky-icon sky-{sky.skyTone}" />
										<label label={sky.tempText} class="dash-world-temp shell-num" />
									</box>
								{/if}
								<label label={wc.timeText} class="dash-world-time shell-num" />
								<box class="dash-world-actions" orientation="horizontal" spacing={2} valign="center" hexpand={false}>
									<button class="dash-world-act-btn" width-request={26} height-request={26} hexpand={false} valign="center" halign="center" focusable disabled={idx === 0} aria-label={`Move ${wc.label} up`} tooltip="Move up" onclick={() => dashTools.moveWorldClock(wc.id, -1)}>
										<MatIcon name="keyboard_arrow_up" size={15} center />
									</button>
									<button class="dash-world-act-btn" width-request={26} height-request={26} hexpand={false} valign="center" halign="center" focusable disabled={idx === displays.length - 1} aria-label={`Move ${wc.label} down`} tooltip="Move down" onclick={() => dashTools.moveWorldClock(wc.id, 1)}>
										<MatIcon name="keyboard_arrow_down" size={15} center />
									</button>
									<button class="dash-world-act-btn danger" width-request={26} height-request={26} hexpand={false} valign="center" halign="center" focusable aria-label={`Remove ${wc.label}`} tooltip="Remove" onclick={() => dashTools.removeWorldClock(wc.id)}>
										<MatIcon name="close" size={14} center />
									</button>
								</box>
							</box>
						</centerbox>

						<box class="dash-world-daybar" orientation="horizontal" spacing={1} homogeneous={true} hexpand aria-label={`${wc.label} 24-hour daylight bar`}>
							{#each HOURS_24 as h (h)}
								<box class="dash-world-hour" class:day={h >= 6 && h < 18} class:now={h === currentHour} hexpand />
							{/each}
						</box>
					</box>
				{/each}
			</box>
		</scrolledwindow>
	{:else}
		<box class="dash-world-empty shell-card compact" orientation="vertical" spacing={4} halign="fill" valign="center">
			<label label="No world clocks pinned" class="dash-world-city" halign="center" />
			<label label="Use Add City above to pin timezones" class="shell-muted" halign="center" />
		</box>
	{/if}
</box>
