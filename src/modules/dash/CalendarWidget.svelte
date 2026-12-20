<script lang="ts">
	/**
	 * Decoupled Calendar Widget (`src/modules/dash/CalendarWidget.svelte`).
	 * Compact mode (`compact={true}`) for Today bento; split mode (`compact={false}`) for Calendar tab.
	 */
	import { untrack } from 'svelte';
	import { announce, focusOnMount } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import {
		clearGskSnapshotFunc,
		gskBuildCirclePath,
		gskFillRoundedRect,
		gskFillSolid,
		hexToRgb01,
		MatIcon,
		setGskSnapshotFunc,
		type Rgb01
	} from '#ui';
	import type { CalendarContract, CalendarDayDecoration, CalendarEvent, CalendarSourceSummary } from './deps.types.ts';
	import { dashTools, isSafeMeetingUrl, openMeetingUrl } from './dash-tools.svelte.ts';

	const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'] as const;
	const dayAt = (d: Date, delta = 0) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta, 0, 0, 0, 0);
	const toDateKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
	const safeColor = (raw?: string): string | null => {
		const v = raw?.trim() ?? '';
		return /^#[0-9a-fA-F]{3,8}$/.test(v) || /^(?:rgb)a?\([^;{}]+\)$/i.test(v) ? v : null;
	};
	function parseSwatchRgb(raw: string | null | undefined): Rgb01 | null {
		if (!raw) return null;
		const v = raw.trim();
		if (/^#[0-9a-fA-F]{3,8}$/.test(v)) {
			const clean = v.slice(1);
			const full =
				clean.length === 3 || clean.length === 4
					? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
					: clean.slice(0, 6);
			return hexToRgb01(`#${full}`);
		}
		const m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
		if (m) {
			return [
				Math.max(0, Math.min(1, Number(m[1]) / 255)),
				Math.max(0, Math.min(1, Number(m[2]) / 255)),
				Math.max(0, Math.min(1, Number(m[3]) / 255))
			];
		}
		return null;
	}
	function attachSwatch(color: string, shape: 'dot' | 'bar') {
		return setup((widget: any) => {
			const rgb = parseSwatchRgb(color);
			setGskSnapshotFunc(widget, (_w: any, snapshot: any, w: number, h: number) => {
				if (!rgb || !snapshot || w <= 0 || h <= 0) return;
				if (shape === 'dot') {
					const path = gskBuildCirclePath(w * 0.5, h * 0.5, Math.min(w, h) * 0.5);
					if (path) gskFillSolid(snapshot, path, rgb, 1);
				} else {
					gskFillRoundedRect(snapshot, 0, 0, w, h, Math.min(w, h) * 0.5, rgb, 1);
				}
			});
			return () => clearGskSnapshotFunc(widget);
		});
	}
	const overlaps = (ev: CalendarEvent, s: number, e: number) =>
		ev.endMs <= ev.startMs ? ev.startMs >= s && ev.startMs < e : ev.startMs < e && ev.endMs > s;

	function parseDateKey(raw: string): [number, number, number] | null {
		const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
		if (!m) return null;
		const [y, mo, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
		const c = new Date(y, mo - 1, day);
		return c.getFullYear() === y && c.getMonth() === mo - 1 && c.getDate() === day ? [y, mo, day] : null;
	}
	function parseHhMm(raw: string): [number, number] | null {
		const m = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
		if (!m) return null;
		const [hh, mm] = [Number(m[1]), Number(m[2])];
		return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 ? [hh, mm] : null;
	}
	function formatClock(ms: number): string {
		const d = new Date(ms);
		return dashTools.format24h
			? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
			: d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', hour12: true });
	}
	function formatRange(ev: CalendarEvent): string {
		if (ev.allDay) return 'All day';
		const start = formatClock(ev.startMs);
		return ev.endMs > ev.startMs && ev.style !== 'marker' ? `${start}–${formatClock(ev.endMs)}` : start;
	}

	let {
		calendar = null,
		compact = false,
		dense = false,
		selectedDateKey,
		onSelectDate
	}: {
		calendar?: CalendarContract | null;
		compact?: boolean;
		dense?: boolean;
		selectedDateKey?: string;
		onSelectDate?: (dateKey: string, date: Date) => void;
	} = $props();

	const initDate = dayAt(new Date());
	let rootWidget: any = null;
	let mounted = true;
	let todayDate = $state<Date>(initDate);
	let selectedDate = $state<Date>(initDate);
	let viewMonth = $state<Date>(new Date(initDate.getFullYear(), initDate.getMonth(), 1));
	let sourcesOpen = $state(true);
	let refreshing = $state(false);
	let deletingId = $state<string | null>(null);
	let composer = $state({ open: false, title: '', start: '09:00', end: '10:00', location: '', error: null as string | null, saving: false });

	$effect(() => {
		if (!selectedDateKey) return;
		const parts = parseDateKey(selectedDateKey);
		if (!parts) return;
		const next = new Date(parts[0], parts[1] - 1, parts[2]);
		if (toDateKey(next) !== untrack(() => toDateKey(selectedDate))) {
			selectedDate = next;
			viewMonth = new Date(parts[0], parts[1] - 1, 1);
		}
	});

	const todayKey = $derived(toDateKey(todayDate));
	const selectedKey = $derived(toDateKey(selectedDate));
	const isSelectedToday = $derived(selectedKey === todayKey);
	const showTodayBtn = $derived(
		viewMonth.getFullYear() !== todayDate.getFullYear() || viewMonth.getMonth() !== todayDate.getMonth() || !isSelectedToday
	);
	const monthLabel = $derived(viewMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }));
	const selectedDateLabel = $derived(selectedDate.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }));

	const sources = $derived.by<CalendarSourceSummary[]>(() => {
		void calendar?.revision;
		return calendar?.sources ?? [];
	});
	const sourcesById = $derived(new Map(sources.map((s) => [s.id, s])));
	const enabledSourceCount = $derived(sources.filter((s) => s.display.enabled).length);
	const resolveColor = (ev: CalendarEvent): string | null =>
		safeColor(ev.color) ?? (ev.sourceId ? safeColor(sourcesById.get(ev.sourceId)?.color) : null);
	const isVisible = (ev: CalendarEvent, mode: 'month' | 'agenda'): boolean => {
		const src = ev.sourceId ? sourcesById.get(ev.sourceId) : undefined;
		return !src || (src.display.enabled && (mode === 'month' ? src.display.showInMonth : src.display.showInTimeline || src.display.showInMonth));
	};

	const monthCells = $derived.by(() => {
		void calendar?.revision;
		const [year, month] = [viewMonth.getFullYear(), viewMonth.getMonth()];
		const gridStart = new Date(year, month, 1 - new Date(year, month, 1).getDay());
		const rangeEvents = (calendar?.getEventsInRange(gridStart.getTime(), dayAt(gridStart, 42).getTime() - 1) ?? []).filter((ev) => isVisible(ev, 'month'));
		return Array.from({ length: 42 }, (_, i) => {
			const date = dayAt(gridStart, i);
			const key = toDateKey(date);
			const [ds, de] = [date.getTime(), dayAt(date, 1).getTime()];
			const decs = calendar?.getDayDecorations(key, date) ?? [];
			const badgeDec = decs.find((d) => d.slot === 'corner') ?? null;
			const subDec = decs.find((d) => d.slot === 'sublabel') ?? decs.find((d) => d.slot === 'banner') ?? null;
			const dayEvents = rangeEvents.filter((ev) => overlaps(ev, ds, de));
			const tips = [date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })];
			for (const dec of decs) { const t = dec.tooltip || dec.headerText || dec.subLabel; if (t) tips.push(t); }
			if (dayEvents.length > 0) tips.push(`${dayEvents.length} ${dayEvents.length === 1 ? 'event' : 'events'}`);
			return {
				date, key, dayNum: date.getDate(), col: i % 7, row: Math.floor(i / 7),
				inMonth: date.getMonth() === month, isToday: key === todayKey, isSelected: key === selectedKey,
				isWeekend: date.getDay() === 0 || date.getDay() === 6,
				badgeIcon: badgeDec?.icon ?? null,
				badgeText: !compact && badgeDec?.subLabel && subDec?.subLabel ? badgeDec.subLabel : '',
				subText: subDec?.subLabel || badgeDec?.subLabel || '',
				dotColors: dayEvents.slice(0, 3).map(resolveColor),
				tooltip: tips.join(' · ')
			};
		});
	});

	const selectedDecorations = $derived.by<CalendarDayDecoration[]>(() => {
		void calendar?.revision;
		return calendar?.getDayDecorations(selectedKey, selectedDate) ?? [];
	});
	const selectedEvents = $derived.by<CalendarEvent[]>(() => {
		void calendar?.revision;
		const [ds, de] = [dayAt(selectedDate).getTime(), dayAt(selectedDate, 1).getTime()];
		return (calendar?.getEventsInRange(ds, de - 1) ?? [])
			.filter((ev) => overlaps(ev, ds, de) && isVisible(ev, 'agenda'))
			.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startMs - b.startMs || a.endMs - b.endMs);
	});
	const compactAgenda = $derived.by(() => {
		const blocks = selectedEvents.filter((ev) => ev.style !== 'marker');
		const list = blocks.length > 0 ? blocks : selectedEvents;
		return { visible: list.slice(0, 4), overflow: Math.max(0, list.length - 4) };
	});

	const shiftMonth = (delta: number) => (viewMonth = new Date(viewMonth.getFullYear(), viewMonth.getMonth() + delta, 1));
	function jumpToToday(): void {
		const t = dayAt(new Date());
		todayDate = t; selectedDate = t; viewMonth = new Date(t.getFullYear(), t.getMonth(), 1);
		onSelectDate?.(toDateKey(t), t);
	}
	function selectDay(date: Date, key: string, inMonth: boolean): void {
		selectedDate = dayAt(date);
		if (!inMonth) viewMonth = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), 1);
		onSelectDate?.(key, selectedDate);
	}
	async function handleJoin(ev: CalendarEvent): Promise<void> {
		if (isSafeMeetingUrl(ev.meetingUrl) && (await openMeetingUrl(ev.meetingUrl)) && mounted) announce(rootWidget, `Joining ${ev.title}`, 'medium');
	}
	async function handleRefresh(): Promise<void> {
		if (!calendar || refreshing) return;
		refreshing = true;
		try { await calendar.refresh(); } finally { if (mounted) refreshing = false; }
	}
	function toggleComposer(): void {
		if (composer.open) return void Object.assign(composer, { open: false, error: null });
		const h = isSelectedToday ? Math.min(22, Math.max(9, new Date().getHours() + 1)) : 9;
		Object.assign(composer, { open: true, title: '', start: `${String(h).padStart(2, '0')}:00`, end: `${String(Math.min(23, h + 1)).padStart(2, '0')}:00`, location: '', error: null });
	}
	async function handleCreateEvent(): Promise<void> {
		if (!calendar?.writable || !calendar?.createEvent || composer.saving) return;
		const title = composer.title.trim();
		if (!title) return void (composer.error = 'Please enter an event title.');
		const [sHm, eHm] = [parseHhMm(composer.start), parseHhMm(composer.end)];
		if (!sHm || !eHm) return void (composer.error = 'Use HH:MM 24-hour format for start and end times.');
		const [y, m, d] = [selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate()];
		const [startMs, endMs] = [new Date(y, m, d, sHm[0], sHm[1]).getTime(), new Date(y, m, d, eHm[0], eHm[1]).getTime()];
		if (endMs <= startMs) return void (composer.error = 'End time must be after start time.');
		composer.saving = true; composer.error = null;
		try {
			await calendar.createEvent({ title, startMs, endMs, allDay: false, location: composer.location.trim() || undefined });
			if (!mounted) return;
			Object.assign(composer, { open: false, title: '', location: '' });
			announce(rootWidget, `Created event ${title}`, 'medium');
		} catch (err) {
			if (mounted) composer.error = err instanceof Error ? err.message : 'Failed to create event.';
		} finally {
			if (mounted) composer.saving = false;
		}
	}
	async function handleDeleteEvent(ev: CalendarEvent): Promise<void> {
		if (ev.readOnly || !calendar?.deleteEvent || deletingId === ev.id) return;
		deletingId = ev.id;
		try {
			await calendar.deleteEvent(ev.id);
			if (mounted) announce(rootWidget, `Deleted ${ev.title}`, 'medium');
		} finally {
			if (mounted && deletingId === ev.id) deletingId = null;
		}
	}
	const attachRoot = setup((widget: any) => {
		mounted = true; rootWidget = widget;
		return () => { mounted = false; if (rootWidget === widget) rootWidget = null; };
	});
</script>

{#snippet monthBlock()}
	<centerbox class="dash-cal-header">
		<button type="start" class="dash-cal-nav-btn" width-request={28} height-request={28} hexpand={false} halign="start" valign="center" focusable aria-label="Previous month" tooltip="Previous month" onclick={() => shiftMonth(-1)}><MatIcon name="chevron_left" size={16} center /></button>
		<box type="center" spacing={6} valign="center">
			<label class="dash-cal-month-title shell-num">{monthLabel}</label>
			{#if showTodayBtn}<button class="dash-cal-today-btn" hexpand={false} valign="center" focusable aria-label="Jump to today" onclick={jumpToToday}>Today</button>{/if}
		</box>
		<button type="end" class="dash-cal-nav-btn" width-request={28} height-request={28} hexpand={false} halign="end" valign="center" focusable aria-label="Next month" tooltip="Next month" onclick={() => shiftMonth(1)}><MatIcon name="chevron_right" size={16} center /></button>
	</centerbox>
	<grid class="dash-cal-weekdays" column-homogeneous column-spacing={2} hexpand>
		{#each WEEKDAYS as wd, idx (wd)}<label col={idx} row={0} halign="center" class="dash-cal-weekday" class:weekend={idx === 0 || idx === 6}>{wd}</label>{/each}
	</grid>
	<grid class="dash-cal-grid" column-homogeneous row-homogeneous column-spacing={dense ? 2 : 3} row-spacing={dense ? 2 : 3} hexpand>
		{#each monthCells as cell (cell.key)}
			<button col={cell.col} row={cell.row} class="dash-cal-day" class:today={cell.isToday} class:selected={cell.isSelected} class:other-month={!cell.inMonth} class:weekend={cell.isWeekend} focusable aria-pressed={cell.isSelected} aria-label={cell.tooltip} tooltip={cell.tooltip} onclick={() => selectDay(cell.date, cell.key, cell.inMonth)}>
				<box orientation="vertical" spacing={1} halign="fill" valign="center">
					<box spacing={2} halign="center" valign="center">
						<label class="dash-cal-day-num shell-num" class:today={cell.isToday}>{cell.dayNum}</label>
						{#if !dense && (cell.badgeIcon || cell.badgeText)}
							<box class="dash-cal-day-badge" spacing={1} valign="center">
								{#if cell.badgeIcon}<MatIcon name={cell.badgeIcon} size={11} class="dash-cal-day-icon" />{/if}
								{#if cell.badgeText}<label class="dash-cal-day-sub shell-num" ellipsize="end" max-width-chars={5}>{cell.badgeText}</label>{/if}
							</box>
						{/if}
					</box>
					{#if cell.subText}<label class="dash-cal-day-sub shell-num" halign="center" ellipsize="end" max-width-chars={compact ? 6 : 9}>{cell.subText}</label>{/if}
					<box class="dash-cal-dots" spacing={2} halign="center" valign="end">
						{#each cell.dotColors as dotColor, i (`${cell.key}-d${i}`)}
							{#if dotColor}<gsk-canvas width-request={5} height-request={5} valign="center" can-target={false} {@attach attachSwatch(dotColor, 'dot')} />{:else}<box class="dash-cal-dot" />{/if}
						{/each}
					</box>
				</box>
			</button>
		{/each}
	</grid>
{/snippet}

{#snippet eventRow(ev: CalendarEvent, isCompact: boolean)}
	{@const evColor = resolveColor(ev)}
	<box class="dash-cal-event-row" spacing={8} valign="center" hexpand>
		{#if evColor}<gsk-canvas width-request={3} valign="fill" can-target={false} {@attach attachSwatch(evColor, 'bar')} />{:else}<box class="dash-cal-accent-bar" valign="fill" />{/if}
		<box orientation="vertical" spacing={1} hexpand valign="center">
			<box spacing={6} valign="center">
				<label class="dash-cal-event-time shell-num" xalign={0}>{formatRange(ev)}</label>
				{#if !isCompact && (ev.badge || ev.calendarName)}<label class="shell-badge" class:accent={ev.badge === 'Next'}>{ev.badge || ev.calendarName}</label>{/if}
			</box>
			<label class="dash-cal-event-name" xalign={0} hexpand ellipsize="end" width-chars={1}>{ev.title}</label>
			{#if ev.location}<label class="dash-cal-event-loc" xalign={0} hexpand ellipsize="end" width-chars={1}>{ev.location}</label>{/if}
			{#if !isCompact && ev.description}<label class="dash-cal-event-desc" xalign={0} hexpand ellipsize="end" width-chars={1}>{ev.description}</label>{/if}
		</box>
		<box spacing={4} valign="center">
			{#if isSafeMeetingUrl(ev.meetingUrl)}<button class="dash-cal-join-btn" focusable aria-label={`Join ${ev.title}`} onclick={() => void handleJoin(ev)}>Join</button>{/if}
			{#if !isCompact && !ev.readOnly && calendar?.deleteEvent}
				<button class="dash-cal-del-btn" focusable disabled={deletingId === ev.id} aria-label={`Delete ${ev.title}`} tooltip="Delete event" onclick={() => void handleDeleteEvent(ev)}><MatIcon name="delete" size={14} center /></button>
			{/if}
		</box>
	</box>
{/snippet}

<box {@attach attachRoot} class="dash-cal-root" class:compact class:dense class:split={!compact} orientation="vertical" spacing={8} hexpand vexpand={!compact} accessible-role="region" aria-label="Calendar" onmap={() => (todayDate = dayAt(new Date()))}>
	{#if compact}
		{@render monthBlock()}
		<box orientation="vertical" spacing={5} hexpand class="dash-cal-agenda-list">
			<centerbox class="dash-cal-agenda-head">
				<label type="start" class="dash-cal-agenda-title" xalign={0}>{isSelectedToday ? 'Today' : selectedDateLabel}</label>
				{#if selectedDecorations[0]}<label type="end" class="dash-cal-dec-chip shell-num" ellipsize="end" max-width-chars={18}>{selectedDecorations[0].headerText || selectedDecorations[0].subLabel || ''}</label>{/if}
			</centerbox>
			{#if compactAgenda.visible.length === 0}<label class="dash-cal-empty shell-pop-sub" xalign={0}>No events scheduled</label>
			{:else}
				{#each compactAgenda.visible as ev (ev.id)}{@render eventRow(ev, true)}{/each}
				{#if compactAgenda.overflow > 0}<label class="dash-cal-more-lbl shell-pop-sub" xalign={0}>+{compactAgenda.overflow} more</label>{/if}
			{/if}
		</box>
	{:else}
		<box class="dash-cal-split" orientation="horizontal" spacing={14} hexpand vexpand>
			<box class="dash-cal-left" orientation="vertical" spacing={10} valign="start">
				{@render monthBlock()}
				<box class="shell-card dash-cal-sources-card" orientation="vertical" spacing={6}>
					<centerbox class="dash-cal-sources-hdr">
						<button type="start" class="dash-cal-sources-toggle" focusable aria-expanded={sourcesOpen} aria-label="Toggle calendar sources" onclick={() => (sourcesOpen = !sourcesOpen)}>
							<box spacing={6} valign="center">
								<MatIcon name="layers" size={14} class="shell-primary-icon" />
								<label class="shell-section-label">SOURCES ({enabledSourceCount}/{sources.length})</label>
								<MatIcon name={sourcesOpen ? 'expand_less' : 'expand_more'} size={14} />
							</box>
						</button>
						{#if calendar}<button type="end" class="dash-cal-refresh-btn" focusable disabled={refreshing} aria-label="Refresh calendar sources" tooltip="Refresh sources" onclick={() => void handleRefresh()}><MatIcon name="refresh" size={14} center class={refreshing ? 'shell-spin' : ''} /></button>{/if}
					</centerbox>
					{#if sourcesOpen}
						<box class="dash-cal-sources-list" orientation="vertical" spacing={4}>
							{#if sources.length === 0}<label class="dash-cal-empty shell-pop-sub" xalign={0}>No calendar sources</label>
							{:else}
								{#each sources as s (s.id)}
									{@const enabled = s.display.enabled}{@const sColor = safeColor(s.color)}
									<button class="dash-cal-source-btn" class:enabled class:disabled={!enabled} focusable aria-pressed={enabled} aria-label={`${enabled ? 'Disable' : 'Enable'} ${s.label}`} onclick={() => calendar?.setSourceEnabled(s.id, !enabled)}>
										<centerbox hexpand>
											<box type="start" spacing={7} valign="center" hexpand>
												{#if sColor}<gsk-canvas width-request={8} height-request={8} valign="center" can-target={false} {@attach attachSwatch(sColor, 'dot')} />{:else}<box class="dash-cal-source-dot" valign="center" />{/if}
												<label class="dash-cal-source-label" xalign={0} hexpand ellipsize="end" width-chars={1}>{s.label}</label>
											</box>
											<label type="end" class="dash-cal-source-state shell-num">{enabled ? 'On' : 'Off'}</label>
										</centerbox>
									</button>
								{/each}
							{/if}
						</box>
					{/if}
				</box>
			</box>
			<box class="dash-cal-right" orientation="vertical" spacing={10} hexpand vexpand>
				<centerbox class="dash-cal-agenda-head">
					<box type="start" spacing={8} valign="center">
						<label class="dash-cal-agenda-title" xalign={0}>{selectedDateLabel}</label>
						{#if selectedEvents.length > 0}<label class="shell-badge shell-num">{selectedEvents.length}</label>{/if}
					</box>
					{#if calendar?.writable && calendar?.createEvent}<button type="end" class="dash-cal-new-btn" focusable aria-pressed={composer.open} aria-label={composer.open ? 'Close new event form' : 'New event'} onclick={toggleComposer}>{composer.open ? 'Close' : '+ New Event'}</button>{/if}
				</centerbox>
				{#if selectedDecorations.length > 0}
					<box class="dash-cal-dec-row" spacing={6} valign="center">
						{#each selectedDecorations as dec (`${dec.sourceId}:${dec.slot}`)}
							<box class="dash-cal-dec-chip" spacing={5} valign="center" tooltip={dec.tooltip || dec.headerText}>
								{#if dec.icon}<MatIcon name={dec.icon} size={13} class="shell-primary-icon" />{/if}
								<label class="shell-num" ellipsize="end" max-width-chars={24}>{dec.headerText || dec.subLabel || ''}</label>
							</box>
						{/each}
					</box>
				{/if}
				{#if composer.open && calendar?.writable && calendar?.createEvent}
					<box class="shell-card dash-cal-composer" orientation="vertical" spacing={8}>
						{#if composer.error}<label class="dash-cal-composer-error" xalign={0} wrap accessible-role="alert">{composer.error}</label>{/if}
						<entry {@attach focusOnMount(40)} class="shell-entry dash-cal-entry" hexpand aria-label="Event title" placeholder-text="Event title…" value={composer.title} oninput={(v: string) => (composer.title = v)} onactivate={() => void handleCreateEvent()} />
						<box spacing={8} homogeneous>
							<box orientation="vertical" spacing={2}>
								<label class="dash-cal-field-label" xalign={0}>Start (HH:MM)</label>
								<entry class="shell-entry dash-cal-entry shell-num" hexpand aria-label="Start time" placeholder-text="09:00" value={composer.start} oninput={(v: string) => (composer.start = v)} />
							</box>
							<box orientation="vertical" spacing={2}>
								<label class="dash-cal-field-label" xalign={0}>End (HH:MM)</label>
								<entry class="shell-entry dash-cal-entry shell-num" hexpand aria-label="End time" placeholder-text="10:00" value={composer.end} oninput={(v: string) => (composer.end = v)} />
							</box>
						</box>
						<entry class="shell-entry dash-cal-entry" hexpand aria-label="Event location" placeholder-text="Location (optional)" value={composer.location} oninput={(v: string) => (composer.location = v)} onactivate={() => void handleCreateEvent()} />
						<box spacing={6} halign="end">
							<button class="shell-btn ghost dash-cal-cancel-btn" focusable disabled={composer.saving} aria-label="Cancel new event" onclick={toggleComposer}>Cancel</button>
							<button class="shell-btn primary dash-cal-create-btn" focusable disabled={composer.saving} aria-label="Create event" onclick={() => void handleCreateEvent()}>{composer.saving ? 'Creating…' : 'Create'}</button>
						</box>
					</box>
				{/if}
				<scrolledwindow class="dash-cal-agenda-scroll" hexpand vexpand hscrollbar-policy="never" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-height={false} min-content-height={0}>
					<box class="dash-cal-agenda-list" orientation="vertical" spacing={6}>
						{#if selectedEvents.length === 0}
							<box class="dash-cal-empty" orientation="vertical" spacing={6} halign="center" valign="center">
								<MatIcon name="event_available" size={24} class="shell-muted" />
								<label class="shell-pop-sub">No events scheduled for this day</label>
							</box>
						{:else}
							{#each selectedEvents as ev (ev.id)}{@render eventRow(ev, false)}{/each}
						{/if}
					</box>
				</scrolledwindow>
			</box>
		</box>
	{/if}
</box>
