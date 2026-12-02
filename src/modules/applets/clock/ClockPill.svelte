<script lang="ts">
	/**
	 * Uniform Clock & Upcoming Meeting Bar Pill (`src/modules/applets/clock/ClockPill.svelte`).
	 *
	 * - Uses shared singleton minute-aligned clock (pauses completely when `session?.dpmsOff || session?.locked`).
	 * - Shows optional compact upcoming meeting chip (`"Standup in 6m"`) with 1-click meeting URL launch
	 *   when `calendar?.nextMeeting` is within 15 minutes.
	 * - 100% semantic `<button>`s, lazy `ContextMenu` + touch `longPress`.
	 */
	import type { CalendarContract } from '#modules/calendar/types';
	import type { SessionContract } from '#modules/logind-idle/types';
	import { animatePopover, copyToClipboard, setup } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PopoverHeader,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getSharedClock } from './clock-store.svelte.ts';
	import {
		formatMeetingChip,
		getClockContext,
		launchMeetingUrl,
		resolveClockOptions,
		type ClockConfig
	} from './index.ts';

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<ClockConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<ClockConfig>;
		onOpenPanel?: () => boolean | void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getClockContext());
	const opts = $derived(resolveClockOptions(resolvedCtx?.config, config));
	const calendar = $derived<CalendarContract | undefined>(
		resolvedCtx?.useOptional<CalendarContract>('calendar') ?? host?.registry?.useOptional<CalendarContract>('calendar')
	);
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);

	const clock = getSharedClock();

	let format24Override = $state<boolean | null>(null);
	let popOpen = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;

	const use24h = $derived(format24Override ?? opts.format24h);
	const isPaused = $derived(Boolean(session?.dpmsOff || session?.locked));
	const wantsSeconds = $derived(opts.showSeconds || popOpen);

	// Subscribe to the shared singleton minute-aligned clock & sync pause state
	$effect(() => {
		clock.setPaused(isPaused);
	});

	$effect(() => {
		const unsub = clock.subscribe({ needsSeconds: wantsSeconds });
		return () => unsub();
	});

	const now = $derived(clock.now);

	const timeText = $derived(
		now.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			...(opts.showSeconds ? { second: '2-digit' } : {}),
			hour12: !use24h
		})
	);

	const timeWithSeconds = $derived(
		now.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hour12: !use24h
		})
	);

	const shortDate = $derived(
		`${now.toLocaleDateString(undefined, { weekday: 'short' })} ${now.getDate()}`
	);

	const fullDate = $derived(
		now.toLocaleDateString(undefined, {
			weekday: 'long',
			year: 'numeric',
			month: 'long',
			day: 'numeric'
		})
	);

	const nextMeeting = $derived(calendar?.nextMeeting ?? null);
	const meetingChip = $derived(
		formatMeetingChip(nextMeeting, clock.nowMs, opts.meetingLeadMinutes)
	);

	const upcomingEvents = $derived((calendar?.events ?? []).slice(0, 5));

	function formatEventTime(ms: number): string {
		return new Date(ms).toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			hour12: !use24h
		});
	}

	const ctxItems = $derived.by<ContextMenuItem[]>(() => [
		{ id: 'hdr', label: fullDate, section: true },
		{
			id: 'copy',
			label: 'Copy Time & Date',
			icon: 'content_copy',
			action: () => copyToClipboard(`${timeWithSeconds} — ${fullDate}`)
		},
		{
			id: 'fmt',
			label: use24h ? 'Switch to 12-Hour Clock' : 'Switch to 24-Hour Clock',
			icon: 'schedule',
			action: () => (format24Override = !use24h)
		},
		...(nextMeeting?.meetingUrl
			? [
					{ id: 'sep-m', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'join',
						label: `Join ${truncate(nextMeeting.title, 20)}`,
						icon: 'videocam',
						action: () => void launchMeetingUrl(nextMeeting.meetingUrl!)
					} satisfies ContextMenuItem
				]
			: []),
		...(calendar
			? [
					{
						id: 'cal-ref',
						label: 'Refresh Calendar',
						icon: 'refresh',
						action: () => void calendar.refresh()
					} satisfies ContextMenuItem
				]
			: [])
	]);

	function handleClockClick() {
		if (onOpenPanel) {
			const handled = onOpenPanel();
			if (handled !== false) return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else {
			popOpen = true;
			void calendar?.refresh();
		}
	}

	function handleMeetingChipClick() {
		if (nextMeeting?.meetingUrl) {
			void launchMeetingUrl(nextMeeting.meetingUrl);
		} else {
			handleClockClick();
		}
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

<box class="clock-applet-wrap" spacing={5} valign="center">
	<ContextMenu label="Clock actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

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
			<box orientation="vertical" spacing={10} width-request={336} accessible-role="region" aria-label="Clock and Calendar">
				<PopoverHeader title={timeWithSeconds} subtitle={fullDate} icon="schedule">
					{#snippet actions()}
						<button
							class="shell-chip sm"
							focusable
							aria-label={use24h ? 'Switch to 12-hour format' : 'Switch to 24-hour format'}
							onclick={() => (format24Override = !use24h)}
						>
							{use24h ? '24H' : '12H'}
						</button>
						{#if calendar}
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Refresh calendar events"
								onclick={() => void calendar.refresh()}
							>
								<MatIcon name="refresh" size={15} />
							</button>
						{/if}
					{/snippet}
				</PopoverHeader>

				<calendar />

				{#if calendar && upcomingEvents.length > 0}
					<box class="shell-card compact" orientation="vertical" spacing={6}>
						<label xalign={0} class="shell-section-label">UPCOMING AGENDA</label>
						{#each upcomingEvents as ev (ev.id)}
							<centerbox>
								<box type="start" spacing={7} valign="center">
									<MatIcon name={ev.meetingUrl ? 'videocam' : 'event'} size={14} class="shell-primary-icon" />
									<box orientation="vertical" spacing={0}>
										<label xalign={0} ellipsize="end" max-width-chars={20}>{ev.title}</label>
										<label xalign={0} class="shell-pop-sub shell-num">
											{ev.allDay ? 'All day' : `${formatEventTime(ev.startMs)} – ${formatEventTime(ev.endMs)}`}
											{ev.location ? ` · ${truncate(ev.location, 14)}` : ''}
										</label>
									</box>
								</box>
								{#if ev.meetingUrl}
									<button
										type="end"
										class="shell-chip sm on"
										focusable
										aria-label={`Join ${ev.title}`}
										onclick={() => void launchMeetingUrl(ev.meetingUrl!)}
									>
										Join
									</button>
								{/if}
							</centerbox>
						{/each}
					</box>
				{/if}
			</box>
		</popover>
	{/if}

	<button
		class="shell-pill clock-pill"
		class:active={popOpen}
		valign="center"
		focusable
		aria-label={`${timeText}, ${fullDate}`}
		aria-expanded={popOpen}
		aria-haspopup={true}
		tooltip={`${timeText} · ${fullDate}`}
		{@attach contextMenuTrigger(() => ctxMenu)}
		onclick={handleClockClick}
	>
		<box spacing={6} valign="center">
			<label class="shell-num clock-pill-time">{timeText}</label>
			{#if opts.showDate}
				<label class="clock-dot-sep" accessible-role="presentation">•</label>
				<label class="shell-num clock-pill-date">{shortDate}</label>
			{/if}
		</box>
	</button>

	<!-- COMPACT UPCOMING MEETING CHIP (within 15 min) with 1-click meeting URL launch -->
	{#if meetingChip && nextMeeting}
		<button
			class="shell-pill clock-meeting-chip"
			class:accent={meetingChip.isNow || meetingChip.minutesUntil <= 5}
			valign="center"
			focusable
			aria-label={nextMeeting.meetingUrl
				? `${meetingChip.label}, click to join meeting`
				: meetingChip.label}
			tooltip={nextMeeting.meetingUrl
				? `${nextMeeting.title} · Click to join (${nextMeeting.meetingUrl})`
				: `${nextMeeting.title}${nextMeeting.location ? ` · ${nextMeeting.location}` : ''}`}
			onclick={handleMeetingChipClick}
		>
			<box spacing={4} valign="center">
				<MatIcon
					name={nextMeeting.meetingUrl ? 'videocam' : 'event'}
					size={14}
					class="shell-primary-icon"
				/>
				<label class="shell-num clock-meeting-lbl">{meetingChip.label}</label>
			</box>
		</button>
	{/if}
</box>
