<script lang="ts">
	/**
	 * Uniform Clock & Upcoming Meeting Bar Pill (`src/modules/applets/clock/ClockPill.svelte`).
	 *
	 * - Uses shared singleton minute-aligned clock (pauses completely when `session?.dpmsOff || session?.locked`).
	 * - Shows optional compact upcoming meeting chip (`"Standup in 6m"`) with 1-click meeting URL launch
	 *   when `calendar?.nextMeeting` is within 15 minutes.
	 * - 100% semantic `<button>`s, lazy `ContextMenu` + touch `longPress`.
	 */
	import { onDestroy } from 'svelte';
	import type { CalendarContract, SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { EventHandle, ModuleContext, ServiceKey } from '#host/types';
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
		host?: { registry?: { useOptional<T>(token: ServiceKey): T | undefined } } | null;
		config?: Partial<ClockConfig>;
		onOpenPanel?: () => boolean | void;
	} = $props();

	let cfgRev = $state(0);
	const resolvedCtx = $derived(ctx ?? getClockContext());
	const opts = $derived.by(() => {
		void cfgRev;
		return resolveClockOptions(resolvedCtx?.config, config);
	});

	let format24Override = $state<boolean | null>(null);
	let popOpen = $state(false);
	let refreshingCalendar = $state(false);
	let destroyed = false;
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;
	let liveActivities = $state.raw<
		Array<{ id: string; handle: EventHandle<Record<string, unknown>>; data: Record<string, unknown> }>
	>([]);
	const primaryActivity = $derived(liveActivities[0] ?? null);

	onDestroy(() => {
		destroyed = true;
	});

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		return c.on('host:setting-changed', (ev: { moduleId?: string; key?: string }) => {
			if (ev?.moduleId === 'clock' || ev?.moduleId === 'applets/clock' || ev?.moduleId === c.id) {
				if (ev?.key === 'format24h' || ev?.key === 'format-24h') {
					format24Override = null;
				}
				cfgRev++;
			}
		});
	});

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		return c.on('host:config-applied', () => {
			format24Override = null;
			cfgRev++;
		});
	});

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		return c.on('surface:close-all', () => {
			closePopover();
			ctxMenu?.close();
		});
	});

	const calendar = $derived<CalendarContract | undefined>(
		resolvedCtx?.useOptional<CalendarContract>('calendar') ?? host?.registry?.useOptional<CalendarContract>('calendar')
	);
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);

	const clock = getSharedClock();

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		const map = new Map<
			string,
			{ id: string; handle: EventHandle<Record<string, unknown>>; data: Record<string, unknown> }
		>();
		const sync = () => {
			liveActivities = [...map.values()].sort(
				(a, b) => Number(b.data.priority ?? 50) - Number(a.data.priority ?? 50)
			);
		};
		const off = c.on<Record<string, unknown>>('activity', (_data, ev) => {
			const id = (typeof ev.data.id === 'string' && ev.data.id.trim()) || ev.id;
			map.set(id, { id, handle: ev, data: { ...ev.data } });
			sync();
			ev.onUpdate((data) => {
				if (map.get(id)?.handle === ev) {
					map.set(id, { id, handle: ev, data: { ...data } });
					sync();
				}
			});
			ev.onDispose(() => {
				if (map.get(id)?.handle === ev) {
					map.delete(id);
					sync();
				}
			});
		});
		return () => {
			off();
			map.clear();
			liveActivities = [];
		};
	});

	const use24h = $derived(format24Override ?? opts.format24h);
	const isPaused = $derived(Boolean(session?.dpmsOff || session?.locked));
	const wantsSeconds = $derived(opts.showSeconds || popOpen);

	// Subscribe to the shared singleton minute-aligned clock & sync pause state
	$effect(() => {
		clock.setPaused(isPaused);
		if (isPaused) {
			closePopover();
			ctxMenu?.close();
		}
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

	const upcomingEvents = $derived.by(() => {
		const list = calendar?.events ?? [];
		const cutoff = clock.nowMs;
		return list.filter((ev) => ev.endMs > cutoff).slice(0, 5);
	});

	const activityToneClass = $derived.by(() => {
		const tone = primaryActivity?.data?.tone;
		return tone === 'danger' || tone === 'warn' || tone === 'good' ? tone : '';
	});

	function formatEventTime(ms: number): string {
		return new Date(ms).toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			hour12: !use24h
		});
	}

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

	const ctxItems = $derived.by<ContextMenuItem[]>(() => [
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
		if (onOpenPanel) {
			const handled = onOpenPanel();
			if (handled !== false) return;
		}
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
												{ev.allDay ? 'All day' : `${formatEventTime(ev.startMs)} – ${formatEventTime(ev.endMs)}`}{ev.location ? ` · ${truncate(ev.location, 14)}` : ''}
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
			{#if primaryActivity}
				{@const actText = String(primaryActivity.data.text ?? primaryActivity.data.label ?? '').trim()}
				{@const actSub = primaryActivity.data.subtext ? String(primaryActivity.data.subtext).trim() : ''}
				{#if actText || primaryActivity.data.icon}
					<box
						class={`clock-activity-chip${activityToneClass ? ` ${activityToneClass}` : ''}`}
						spacing={4}
						valign="center"
					>
						{#if primaryActivity.data.icon}
							<MatIcon name={String(primaryActivity.data.icon)} size={12} />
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
