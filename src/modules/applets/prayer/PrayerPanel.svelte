<script lang="ts">
	/**
	 * Uniform Prayer Times Panel (`src/modules/applets/prayer/PrayerPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + `onBack?`.
	 * - Acquires live 1s countdown ONLY while mounted (returns to minute-aligned timer on unmount!).
	 * - Displays Hijri date + Gregorian date, next-prayer countdown hero card, 7-day Aladhan schedule
	 *   browser, and explicit unconfigured/error banner with 1-click Retry.
	 */
	import { untrack } from 'svelte';
	import type { LocationContract } from '#modules/geoclue/types';
	import type { SessionContract } from '#modules/logind-idle/types';
	import { copyToClipboard } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		MatIcon,
		PopoverHeader,
		type ContextMenuItem
	} from '#ui';
	import { getPrayerContext, type PrayerConfig } from './index.ts';
	import { getPrayerStore, type PrayerEntry } from './prayer-store.svelte.ts';

	let {
		ctx,
		host,
		config,
		presentation = 'popover',
		active = true,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<PrayerConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<PrayerConfig>;
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getPrayerContext());
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);
	const handleBack = $derived(onBack ?? onback);
	const prayer = getPrayerStore();

	let selectedDayIdx = $state(0);

	$effect(() => {
		const mergedCfg = { ...(resolvedCtx?.config ?? {}), ...(config ?? {}) };
		untrack(() => {
			prayer.start({
				config: mergedCfg,
				getLocation: () =>
					resolvedCtx?.useOptional<LocationContract>('location') ?? host?.registry?.useOptional<LocationContract>('location'),
				getSession: () =>
					resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
			});
		});
	});

	$effect(() => {
		const paused = Boolean(session?.locked || session?.dpmsOff);
		untrack(() => prayer.setPaused(paused));
	});

	// Acquire live 1-second countdown ONLY while panel is active
	$effect(() => {
		if (!active) return;
		const release = untrack(() => prayer.acquirePanel());
		return () => untrack(() => release());
	});

	const p = $derived(prayer.current);
	const activeDay = $derived(p.days[selectedDayIdx] ?? p.days[0] ?? null);
	const displayEntries = $derived(activeDay ? activeDay.entries : p.entries);
	const elapsedPct = $derived(Math.round(Math.max(0, Math.min(1, p.progressFraction)) * 100));

	// Keep selectedDayIdx in bounds if schedule refreshes
	$effect(() => {
		const len = p.days.length;
		if (len > 0 && untrack(() => selectedDayIdx) >= len) {
			selectedDayIdx = 0;
		}
	});

	function copyDaySchedule() {
		const hdr = activeDay?.dateHijri || activeDay?.dateGreg || p.dateHijri || p.dateGreg;
		const lines = displayEntries.map((e) => `${e.label}: ${e.timeFormatted}`);
		copyToClipboard(`${hdr}\n${lines.join('\n')}`);
	}

	function entryMenuItems(entry: PrayerEntry): ContextMenuItem[] {
		return [
			{
				id: 'copy',
				label: `Copy ${entry.label} (${entry.timeFormatted})`,
				icon: 'content_copy',
				action: () => copyToClipboard(`${entry.label}: ${entry.timeFormatted}`)
			},
			{
				id: 'copy-all',
				label: 'Copy Full Day Schedule',
				icon: 'list_alt',
				action: copyDaySchedule
			}
		];
	}
</script>

<box
	class="prayer-panel prayer-panel-{presentation}"
	orientation="vertical"
	spacing={10}
	width-request={presentation === 'popover' ? 336 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Prayer Times"
>
	<PopoverHeader
		title={activeDay?.dateHijri || p.dateHijri || 'Prayer Times'}
		subtitle={[activeDay?.dateGreg || p.dateGreg, p.locationLabel].filter(Boolean).join(' · ')}
		icon="mosque"
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			<button
				class="shell-chip sm"
				focusable
				aria-label={p.use12H ? 'Switch prayer times to 24-hour format' : 'Switch prayer times to 12-hour format'}
				tooltip="Toggle 12H / 24H"
				onclick={() => prayer.toggle12H()}
			>
				{p.use12H ? '12H' : '24H'}
			</button>
			<button
				class="shell-icon-btn sm"
				focusable
				disabled={prayer.refreshing}
				aria-label="Refresh 7-day prayer schedule"
				tooltip="Refresh 7-Day Aladhan Schedule"
				onclick={() => void prayer.refresh(true)}
			>
				<MatIcon name="refresh" size={15} class={prayer.refreshing ? 'shell-spin' : ''} />
			</button>
		{/snippet}
	</PopoverHeader>

	<!-- EXPLICIT UNCONFIGURED / ERROR BANNER WITH 1-CLICK RETRY -->
	{#if prayer.errorMessage || prayer.status === 'unconfigured' || prayer.status === 'error'}
		<box class="shell-card compact prayer-error-banner" spacing={8} valign="center" accessible-role="alert">
			<MatIcon
				name={prayer.status === 'unconfigured' ? 'location_off' : 'cloud_off'}
				size={18}
				class="shell-warn-icon"
			/>
			<box orientation="vertical" spacing={1} hexpand>
				<label xalign={0} class="shell-pop-title">
					{prayer.status === 'unconfigured'
						? 'Location Required'
						: p.available
							? 'Using Cached Schedule'
							: 'Schedule Unavailable'}
				</label>
				<label xalign={0} wrap class="shell-pop-sub">
					{prayer.errorMessage || 'Unable to load prayer times.'}
				</label>
			</box>
			<button
				class="shell-btn primary"
				focusable
				disabled={prayer.refreshing}
				aria-label="Retry loading prayer times"
				onclick={() => void prayer.refresh(true)}
			>
				{prayer.refreshing ? '…' : 'Retry'}
			</button>
		</box>
	{/if}

	{#if p.available}
		<!-- NEXT PRAYER HERO COUNTDOWN CARD -->
		<box class="shell-card accent" orientation="vertical" spacing={6} halign="fill">
			<centerbox>
				<label type="start" class="shell-pop-sub">{p.nextName} in</label>
				<label type="end" class="shell-badge accent shell-num">at {p.nextTimeFormatted}</label>
			</centerbox>
			<centerbox>
				<label type="start" xalign={0} class="prayer-countdown shell-num">{p.countdownText}</label>
				<label type="end" valign="end" class="shell-pop-sub shell-num">{elapsedPct}%</label>
			</centerbox>
			<progressbar class="shell-progress" fraction={p.progressFraction} />
		</box>

		<!-- 7-DAY ALADHAN SCHEDULE SELECTOR -->
		{#if p.days.length > 1}
			<scrolledwindow hscrollbar-policy="automatic" vscrollbar-policy="never">
				<box spacing={4} valign="center" accessible-role="tab-list" aria-label="7-day prayer schedule">
					{#each p.days as day, idx (day.key)}
						{@const isSelected = idx === selectedDayIdx}
						<button
							class="shell-chip sm prayer-day-chip"
							class:on={isSelected}
							focusable
							role="tab"
							aria-selected={isSelected}
							aria-label={`${day.shortLabel}, ${day.dateHijri || day.dateGreg}`}
							onclick={() => (selectedDayIdx = idx)}
						>
							{day.shortLabel}
						</button>
					{/each}
				</box>
			</scrolledwindow>
		{/if}

		<!-- DAILY PRAYER SCHEDULE LIST -->
		<box class="shell-card compact" orientation="vertical" spacing={2}>
			{#each displayEntries as entry (entry.label)}
				<ActionRow
					showMenuButton={false}
					selected={entry.isNext}
					label={`${entry.label} at ${entry.timeFormatted}${entry.isNext ? ', next prayer' : entry.isCurrent ? ', current prayer' : ''}`}
					tooltip="Click to copy · Right-click for options"
					menuItems={entryMenuItems(entry)}
					onclick={() => copyToClipboard(`${entry.label}: ${entry.timeFormatted}`)}
				>
					<centerbox>
						<box type="start" spacing={9} valign="center">
							<MatIcon
								name={entry.iconName}
								size={16}
								filled={entry.isNext}
								class={entry.isNext ? 'shell-primary-icon' : entry.isCurrent ? '' : 'shell-muted'}
							/>
							<label>{entry.label}</label>
						</box>
						<box type="end" spacing={6} valign="center">
							{#if entry.isNext}
								<label class="shell-badge accent">Next</label>
							{:else if entry.isCurrent}
								<label class="shell-badge">Now</label>
							{/if}
							<label class="shell-num" class:shell-muted={!entry.isNext && !entry.isCurrent}>
								{entry.timeFormatted}
							</label>
						</box>
					</centerbox>
				</ActionRow>
			{/each}
		</box>
	{:else if prayer.refreshing}
		<box class="shell-card prayer-empty-state" orientation="vertical" spacing={8} halign="fill">
			<MatIcon name="mosque" size={26} class="shell-primary-icon" />
			<label class="shell-pop-sub" halign="center">Fetching 7-day Aladhan prayer schedule…</label>
		</box>
	{/if}
</box>
