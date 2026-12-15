<script lang="ts">
	/** World Clocks & Timezones View (`src/modules/dash/WorldClockView.svelte`). */
	import { MatIcon } from '#ui';
	import { bindProp } from '#ui/surface';
	import { dashTools, isValidTimezone, WORLD_CLOCK_PRESETS, type WorldClockEntry } from './dash-tools.svelte.ts';

	const HOURS_24 = Array.from({ length: 24 }, (_, i) => i);

	let now = $state(new Date());
	let pickerOpen = $state(false);
	let searchQuery = $state('');

	$effect(() => {
		let tid: ReturnType<typeof setTimeout> | null = null;
		const scheduleNext = () => {
			const d = new Date();
			const ms = Math.max(500, (60 - d.getSeconds()) * 1000 - d.getMilliseconds() + 50);
			tid = setTimeout(() => { now = new Date(); scheduleNext(); }, ms);
		};
		scheduleNext();
		return () => { if (tid !== null) clearTimeout(tid); };
	});

	const localTimeText = $derived(
		now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: !dashTools.format24h })
	);
	const localTzName = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
	const displays = $derived(dashTools.getWorldClockDisplays(now));
	const pinnedTzSet = $derived(new Set(dashTools.worldClocks.map((c) => c.tz)));

	const filteredPresets = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return WORLD_CLOCK_PRESETS;
		return WORLD_CLOCK_PRESETS.filter((p) => p.label.toLowerCase().includes(q) || p.tz.toLowerCase().includes(q));
	});

	const customZoneCandidate = $derived.by<WorldClockEntry | null>(() => {
		const raw = searchQuery.trim();
		if (!raw || !raw.includes('/') || pinnedTzSet.has(raw)) return null;
		if (WORLD_CLOCK_PRESETS.some((p) => p.tz.toLowerCase() === raw.toLowerCase())) return null;
		if (!isValidTimezone(raw)) return null;
		const city = (raw.split('/').pop() || raw).replace(/_/g, ' ');
		return { id: raw.toLowerCase(), label: city, tz: raw };
	});

	function selectPreset(entry: WorldClockEntry): void {
		if (pinnedTzSet.has(entry.tz)) return;
		dashTools.addWorldClock(entry);
		pickerOpen = false;
		searchQuery = '';
	}
</script>

<box class="dash-world-root" orientation="vertical" spacing={10} hexpand vexpand>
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
			focusable
			valign="center"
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
					placeholder-text="Search city or IANA timezone..."
					aria-label="Search city or timezone"
					{@attach bindProp('text', () => searchQuery, (v) => (searchQuery = v))}
				/>
			</box>

			<scrolledwindow class="dash-world-preset-scroll" hexpand hscrollbar-policy="never" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-height={true} max-content-height={144}>
				<box orientation="vertical" spacing={3} hexpand>
					{#each filteredPresets as preset (preset.id)}
						{@const isPinned = pinnedTzSet.has(preset.tz)}
						<button class="dash-world-preset-btn" class:pinned={isPinned} focusable disabled={isPinned} aria-label={isPinned ? `${preset.label} already pinned` : `Add ${preset.label}`} onclick={() => selectPreset(preset)}>
							<centerbox hexpand>
								<box type="start" orientation="horizontal" spacing={6} valign="center">
									<label label={preset.label} class="dash-world-preset-city" />
									<label label={preset.tz} class="dash-world-preset-tz shell-muted" ellipsize="end" />
								</box>
								<MatIcon type="end" name={isPinned ? 'check' : 'add_circle_outline'} size={15} class={isPinned ? 'shell-good-icon' : 'shell-primary-icon'} />
							</centerbox>
						</button>
					{/each}
					{#if customZoneCandidate}
						<button class="dash-world-preset-btn" focusable aria-label={`Add custom timezone ${customZoneCandidate.tz}`} onclick={() => selectPreset(customZoneCandidate)}>
							<centerbox hexpand>
								<box type="start" orientation="horizontal" spacing={6} valign="center">
									<label label={customZoneCandidate.label} class="dash-world-preset-city" />
									<label label={customZoneCandidate.tz} class="dash-world-preset-tz shell-muted" />
								</box>
								<MatIcon type="end" name="add_circle_outline" size={15} class="shell-primary-icon" />
							</centerbox>
						</button>
					{:else if filteredPresets.length === 0}
						<label label="No matching presets (enter Region/City)" class="shell-muted" xalign={0} />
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
					<box class="dash-world-card shell-card compact" class:daytime={wc.isDaytime} class:nighttime={!wc.isDaytime} orientation="vertical" spacing={6} hexpand>
						<centerbox hexpand>
							<box type="start" orientation="horizontal" spacing={8} valign="center" hexpand>
								<MatIcon name={wc.isDaytime ? 'wb_sunny' : 'dark_mode'} size={18} class="dash-world-icon {wc.isDaytime ? 'day' : 'night'}" />
								<box orientation="vertical" spacing={1} valign="center">
									<box orientation="horizontal" spacing={6} valign="center">
										<label label={wc.label} class="dash-world-city" ellipsize="end" />
										<label label={wc.offsetText} class="dash-world-offset shell-num" />
										{#if wc.dayDeltaText}
											<label label={wc.dayDeltaText} class="dash-world-delta" />
										{/if}
									</box>
									<label label={wc.tz} class="dash-world-tz shell-muted" xalign={0} ellipsize="end" />
								</box>
							</box>

							<box type="end" orientation="horizontal" spacing={4} valign="center">
								<label label={wc.timeText} class="dash-world-time shell-num" />
								<box class="dash-world-actions" orientation="horizontal" spacing={2} valign="center">
									<button class="dash-world-act-btn" focusable disabled={idx === 0} aria-label={`Move ${wc.label} up`} tooltip="Move up" onclick={() => dashTools.moveWorldClock(wc.id, -1)}>
										<MatIcon name="keyboard_arrow_up" size={15} center />
									</button>
									<button class="dash-world-act-btn" focusable disabled={idx === displays.length - 1} aria-label={`Move ${wc.label} down`} tooltip="Move down" onclick={() => dashTools.moveWorldClock(wc.id, 1)}>
										<MatIcon name="keyboard_arrow_down" size={15} center />
									</button>
									<button class="dash-world-act-btn danger" focusable aria-label={`Remove ${wc.label}`} tooltip="Remove" onclick={() => dashTools.removeWorldClock(wc.id)}>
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
