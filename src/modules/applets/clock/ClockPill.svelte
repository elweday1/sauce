<script lang="ts">
	/**
	 * Uniform Clock & Upcoming Meeting Bar Pill (`src/modules/applets/clock/ClockPill.svelte`).
	 */
	import { onDestroy } from 'svelte';
	import type { CalendarContract, SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		createRetainedList,
		MatIcon,
		PillPopover,
		PopoverHeader,
		truncate,
		useCapability,
		useConfigRev,
		type CapabilityHostLike,
		type ContextMenuApi,
		type ContextMenuItem,
		type RetainedListStore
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
		host?: CapabilityHostLike | null;
		config?: Partial<ClockConfig>;
		onOpenPanel?: () => boolean | void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getClockContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const opts = $derived.by(() => {
		void cfgRev.value;
		return resolveClockOptions(resolvedCtx?.config, config);
	});

	let format24Override = $state<boolean | null>(null);
	let popOpen = $state(false);
	let refreshingCalendar = $state(false);
	let destroyed = false;
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;
	let actStore = $state.raw<RetainedListStore<Record<string, unknown>> | null>(null);

	onDestroy(() => {
		destroyed = true;
	});

	$effect(() => {
		const c = resolvedCtx;
		if (!c) {
			actStore = null;
			return;
		}
		const offSet = c.on('host:setting-changed', (ev: { moduleId?: string; key?: string }) => {
			if ((ev?.moduleId === 'clock' || ev?.moduleId === 'applets/clock' || ev?.moduleId === c.id) &&
				(ev?.key === 'format24h' || ev?.key === 'format-24h')) {
				format24Override = null;
			}
		});
		const offApp = c.on('host:config-applied', () => {
			format24Override = null;
		});
		const offClose = c.on('surface:close-all', () => {
			closePopover();
			ctxMenu?.close();
		});
		const store = createRetainedList<Record<string, unknown>>(c, 'activity');
		actStore = store;
		return () => {
			offSet();
			offApp();
			offClose();
			store.dispose();
			if (actStore === store) actStore = null;
		};
	});

	const calCap = useCapability<CalendarContract>(() => resolvedCtx, () => host, 'calendar');
	const sessCap = useCapability<SessionContract>(() => resolvedCtx, () => host, 'session');
	const calendar = $derived(calCap.value);
	const session = $derived(sessCap.value);
	const clock = getSharedClock();

	const primaryActivity = $derived.by(() => {
		const items = actStore?.items ?? [];
		if (items.length === 0) return null;
		return [...items].sort((a, b) => Number(b.priority ?? 50) - Number(a.priority ?? 50))[0] ?? null;
	});

	const use24h = $derived(format24Override ?? opts.format24h);
	const isPaused = $derived(Boolean(session?.dpmsOff || session?.locked));
	const wantsSeconds = $derived(opts.showSeconds || popOpen);

	$effect(() => {
		clock.setPaused(isPaused);
		if (isPaused) {
			closePopover();
			ctxMenu?.close();
		}
	});
	$effect(() => clock.subscribe({ needsSeconds: wantsSeconds }));

	const now = $derived(clock.now);
	const fmtTime = (d: Date, withSeconds: boolean) =>
		d.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			...(withSeconds ? { second: '2-digit' } : {}),
			hour12: !use24h
		});

	const timeText = $derived(fmtTime(now, opts.showSeconds));
	const timeWithSeconds = $derived(fmtTime(now, true));
	const shortDate = $derived(`${now.toLocaleDateString(undefined, { weekday: 'short' })} ${now.getDate()}`);
	const fullDate = $derived(
		now.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
	);

	const nextMeeting = $derived(calendar?.nextMeeting ?? null);
	const meetingChip = $derived(formatMeetingChip(nextMeeting, clock.nowMs, opts.meetingLeadMinutes));
	const upcomingEvents = $derived((calendar?.events ?? []).filter((ev) => ev.endMs > clock.nowMs).slice(0, 5));
	const activityToneClass = $derived.by(() => {
		const tone = primaryActivity?.tone;
		return tone === 'danger' || tone === 'warn' || tone === 'good' ? tone : '';
	});

	async function refreshCalendar(): Promise<void> {
		if (!calendar || refreshingCalendar) return;
		refreshingCalendar = true;
		try {
			await calendar.refresh();
		} catch {
			// ignore refresh errors
		} finally {
			if (!destroyed) refreshingCalendar = false;
		}
	}

	function closePopover(): void {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: fullDate, section: true },
		{
			id: 'copy',
			label: 'Copy Time & Date',
			icon: 'content_copy',
			action: () => clipboard.writeText(`${timeWithSeconds} — ${fullDate}`)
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
						label: refreshingCalendar ? 'Refreshing Calendar…' : 'Refresh Calendar',
						icon: 'refresh',
						disabled: refreshingCalendar,
						action: () => void refreshCalendar()
					} satisfies ContextMenuItem
				]
			: []),
		...(resolvedCtx
			? [
					{ id: 'sep-s', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'settings',
						label: 'Date & Time Settings',
						icon: 'settings',
						action: () => resolvedCtx.emit('host:settings-open', { page: 'system/date-time' })
					} satisfies ContextMenuItem
				]
			: [])
	]);

	function handleClockClick() {
		if (onOpenPanel && onOpenPanel() !== false) return;
		if (popOpen) {
			closePopover();
		} else {
			popOpen = true;
			void refreshCalendar();
		}
	}

	function handleMeetingChipClick() {
		if (nextMeeting?.meetingUrl) {
			closePopover();
			void launchMeetingUrl(nextMeeting.meetingUrl);
		} else {
			handleClockClick();
		}
	}
</script>

<box class="clock-applet-wrap" spacing={5} valign="center">
	<ContextMenu label="Clock actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

	<PillPopover bind:open={popOpen} position="bottom" onbind={(widget) => (popoverWidget = widget)}>
		<box orientation="vertical" spacing={10} width-request={336} accessible-role="region" aria-label="Clock and Calendar">
			<PopoverHeader title={timeWithSeconds} subtitle={fullDate} icon="schedule">
				{#snippet actions()}
					<button
						class="shell-chip sm"
						focusable
						aria-label={use24h ? 'Switch to 12-hour format' : 'Switch to 24-hour format'}
						tooltip={use24h ? 'Switch to 12-hour clock' : 'Switch to 24-hour clock'}
						onclick={() => (format24Override = !use24h)}
					>
						{use24h ? '24H' : '12H'}
					</button>
					{#if calendar}
						<button
							class="shell-icon-btn sm"
							focusable
							sensitive={!refreshingCalendar}
							aria-label="Refresh calendar events"
							tooltip="Refresh calendar events"
							onclick={() => void refreshCalendar()}
						>
							<MatIcon name="refresh" size={15} class={refreshingCalendar ? 'shell-spin' : ''} />
						</button>
					{/if}
				{/snippet}
			</PopoverHeader>

			<calendar />

			{#if calendar}
				<box class="shell-card compact" orientation="vertical" spacing={6}>
					<label xalign={0} class="shell-section-label">UPCOMING AGENDA</label>
					{#if upcomingEvents.length > 0}
						{#each upcomingEvents as ev (`${ev.id}:${ev.startMs}`)}
							<centerbox>
								<box type="start" spacing={7} valign="center" hexpand>
									<MatIcon name={ev.meetingUrl ? 'videocam' : 'event'} size={14} class="shell-primary-icon" />
									<box orientation="vertical" spacing={0} hexpand>
										<label xalign={0} ellipsize="end" max-width-chars={26}>{ev.title}</label>
										<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end">
											{ev.allDay ? 'All day' : `${fmtTime(new Date(ev.startMs), false)} – ${fmtTime(new Date(ev.endMs), false)}`}{ev.location ? ` · ${truncate(ev.location, 14)}` : ''}
										</label>
									</box>
								</box>
								{#if ev.meetingUrl}
									<button
										type="end"
										class="shell-chip sm on"
										focusable
										aria-label={`Join ${ev.title}`}
										tooltip={`Join ${ev.title}`}
										onclick={() => {
											closePopover();
											void launchMeetingUrl(ev.meetingUrl!);
										}}
									>
										Join
									</button>
								{/if}
							</centerbox>
						{/each}
					{:else}
						<label xalign={0} class="clock-empty-note">No upcoming events</label>
					{/if}
				</box>
			{/if}
		</box>
	</PillPopover>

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
			{#if primaryActivity}
				{@const actText = String(primaryActivity.text ?? primaryActivity.label ?? '').trim()}
				{@const actSub = primaryActivity.subtext ? String(primaryActivity.subtext).trim() : ''}
				{#if actText || primaryActivity.icon}
					<box class={`clock-activity-chip${activityToneClass ? ` ${activityToneClass}` : ''}`} spacing={4} valign="center">
						{#if primaryActivity.icon}
							<MatIcon name={String(primaryActivity.icon)} size={12} />
						{/if}
						{#if actText}
							<label class="shell-num clock-activity-lbl" ellipsize="end" max-width-chars={14}>
								{actText}{actSub ? ` ${actSub}` : ''}
							</label>
						{/if}
					</box>
				{/if}
			{/if}
		</box>
	</button>

	{#if meetingChip && nextMeeting}
		<button
			class="shell-pill clock-meeting-chip"
			class:accent={meetingChip.isNow || meetingChip.minutesUntil <= 5}
			valign="center"
			focusable
			aria-label={nextMeeting.meetingUrl ? `${meetingChip.label}, click to join meeting` : meetingChip.label}
			tooltip={nextMeeting.meetingUrl
				? `${nextMeeting.title} · Click to join (${nextMeeting.meetingUrl})`
				: `${nextMeeting.title}${nextMeeting.location ? ` · ${nextMeeting.location}` : ''}`}
			onclick={handleMeetingChipClick}
		>
			<box spacing={4} valign="center">
				<MatIcon name={nextMeeting.meetingUrl ? 'videocam' : 'event'} size={14} class="shell-primary-icon" />
				<label class="shell-num clock-meeting-lbl">{meetingChip.label}</label>
			</box>
		</button>
	{/if}
</box>
