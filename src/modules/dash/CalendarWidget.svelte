<script lang="ts">
	/**
	 * Full-Featured Month / Week / Day Calendar Widget (`src/modules/dash/CalendarWidget.svelte`).
	 *
	 * - 100% decoupled via the `'calendar'` provider: renders events, day decorations (`corner`,
	 *   `sublabel`, `banner`), and rich featured cards from ANY registered `CalendarSource`.
	 * - Subscribes reactively to `calendar?.revision` for instant updates across source refreshes,
	 *   display preference changes, and local `.ics` CRUD mutations.
	 * - Includes an inline Sources & Display customization drawer (master toggle, 6 accent swatches,
	 *   and per-capability visibility chips) and an inline Create/Edit/Delete `.ics` Event sheet
	 *   that never resize the parent popover.
	 */
	import { clipboard } from '#sys/desktop';
	import { announce, focusOnMount, rovingTabIndex } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import type {
		CalendarContract,
		CalendarDayDecoration,
		CalendarEvent,
		CalendarEventInput,
		CalendarFeaturedCard,
		CalendarFeaturedRow,
		CalendarSourceSummary
	} from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import { MatIcon } from '#ui';
	import { isSafeMeetingUrl, openMeetingUrl } from './dash-tools.svelte.ts';

	export type CalendarViewMode = 'month' | 'week' | 'day';
	export type FirstDayOfWeek = 0 | 1 | 6;
	type CalendarOverlayMode = 'none' | 'sources' | 'editor';

	function detectLocaleWeekInfo(): { firstDay: FirstDayOfWeek; weekendDays: readonly number[] } {
		let firstDay: FirstDayOfWeek = 1;
		let weekendDays: number[] = [0, 6];
		try {
			const localeStr = Intl.DateTimeFormat().resolvedOptions().locale;
			if (localeStr && typeof Intl.Locale === 'function') {
				const loc = new Intl.Locale(localeStr) as unknown as {
					getWeekInfo?: () => { firstDay?: number; weekend?: number[] };
					weekInfo?: { firstDay?: number; weekend?: number[] };
				};
				const info = typeof loc.getWeekInfo === 'function' ? loc.getWeekInfo() : loc.weekInfo;
				if (info) {
					// ISO-8601 weekday: 1=Mon .. 6=Sat, 7=Sun -> JS Date.getDay(): 0=Sun .. 6=Sat
					if (info.firstDay === 7) firstDay = 0;
					else if (info.firstDay === 6) firstDay = 6;
					else if (info.firstDay === 1) firstDay = 1;
					if (Array.isArray(info.weekend) && info.weekend.length > 0) {
						const mapped = info.weekend
							.map((d) => (d === 7 ? 0 : d))
							.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
						if (mapped.length > 0) weekendDays = mapped;
					}
				}
			}
		} catch {
			// Fallback to Monday start and Saturday/Sunday weekend
		}
		return { firstDay, weekendDays };
	}

	const LOCALE_WEEK_INFO = detectLocaleWeekInfo();

	function buildWeekdayHeaders(
		firstDay: FirstDayOfWeek,
		weekendSet: ReadonlySet<number>
	): readonly { dayOfWeek: number; label: string; narrow: string; isWeekend: boolean }[] {
		const out: Array<{ dayOfWeek: number; label: string; narrow: string; isWeekend: boolean }> = [];
		// 2024-01-07 is a Sunday (dayOfWeek = 0)
		for (let i = 0; i < 7; i++) {
			const dow = (firstDay + i) % 7;
			const ref = new Date(2024, 0, 7 + dow, 12, 0, 0, 0);
			const label = ref.toLocaleDateString(undefined, { weekday: 'short' });
			const narrow = ref.toLocaleDateString(undefined, { weekday: 'narrow' }) || label[0] || '';
			out.push({ dayOfWeek: dow, label, narrow, isWeekend: weekendSet.has(dow) });
		}
		return out;
	}

	const ACCENT_PALETTE: readonly { hex: string; name: string }[] = [
		{ hex: '#64b5f6', name: 'Sky Blue' },
		{ hex: '#8be0a4', name: 'Mint Green' },
		{ hex: '#f5b963', name: 'Warm Amber' },
		{ hex: '#c4b5fd', name: 'Soft Lavender' },
		{ hex: '#ff8e96', name: 'Coral Rose' },
		{ hex: '#67e8f9', name: 'Crisp Cyan' }
	];

	let {
		calendar = null,
		now = new Date(),
		span = 8,
		rowSpan = 5,
		format24h = true,
		firstDayOfWeek = null,
		inputMode = null,
		onClose,
		onRegisterEscape
	}: {
		calendar?: CalendarContract | null;
		now?: Date;
		span?: number;
		rowSpan?: number;
		format24h?: boolean;
		firstDayOfWeek?: FirstDayOfWeek | null;
		inputMode?: InputModeContract | null;
		onClose?: () => void;
		onRegisterEscape?: (handler: (() => boolean) | null) => void;
	} = $props();

	let rootWidget: any = null;
	let mounted = true;
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;
	let viewMode = $state<CalendarViewMode>('month');
	let overlayMode = $state<CalendarOverlayMode>('none');
	let selectedDate = $state<Date>(startOfDay(new Date()));
	let copiedRowId = $state<string | null>(null);
	let collapsedCards = $state<Record<string, boolean>>({});
	let firstDayOverride = $state<FirstDayOfWeek | null>(null);

	const effectiveFirstDay = $derived<FirstDayOfWeek>(
		firstDayOverride ?? firstDayOfWeek ?? LOCALE_WEEK_INFO.firstDay
	);
	const weekendDaySet = $derived.by<ReadonlySet<number>>(() => {
		if (effectiveFirstDay === 6 && !LOCALE_WEEK_INFO.weekendDays.includes(5)) {
			return new Set<number>([5, 6]);
		}
		return new Set<number>(LOCALE_WEEK_INFO.weekendDays);
	});
	const weekdayHeaders = $derived(buildWeekdayHeaders(effectiveFirstDay, weekendDaySet));

	function handleEditorEntryFocus(): void {
		if (inputMode?.tabletMode) {
			void inputMode.showOsk?.()?.catch(() => {});
		}
	}

	// Inline Event Editor form state
	let editingEventId = $state<string | null>(null);
	let draftTitle = $state('');
	let draftDate = $state('');
	let draftAllDay = $state(false);
	let draftStartTime = $state('09:00');
	let draftEndTime = $state('10:00');
	let draftLocation = $state('');
	let draftMeetingUrl = $state('');
	let draftDescription = $state('');
	let editorError = $state<string | null>(null);
	let editorSaving = $state(false);

	// ==================== PURE DATE HELPERS ====================

	function startOfDay(d: Date): Date {
		return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
	}

	function endOfDay(d: Date): Date {
		return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
	}

	function toDateKey(d: Date): string {
		const y = d.getFullYear();
		const m = String(d.getMonth() + 1).padStart(2, '0');
		const day = String(d.getDate()).padStart(2, '0');
		return `${y}-${m}-${day}`;
	}

	function startOfWeek(d: Date, firstDay: FirstDayOfWeek): Date {
		const dow = (d.getDay() - firstDay + 7) % 7;
		return new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow, 0, 0, 0, 0);
	}

	function addDays(d: Date, days: number): Date {
		return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, 0, 0, 0, 0);
	}

	function addMonthsClamped(d: Date, deltaMonths: number): Date {
		const targetYear = d.getFullYear();
		const targetMonth = d.getMonth() + deltaMonths;
		const maxDay = new Date(targetYear, targetMonth + 1, 0).getDate();
		return new Date(targetYear, targetMonth, Math.min(d.getDate(), maxDay), 0, 0, 0, 0);
	}

	function parseIsoDateKey(raw: string): [number, number, number] | null {
		const m = raw.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
		if (!m) return null;
		const year = Number(m[1]);
		const month = Number(m[2]);
		const day = Number(m[3]);
		if (month < 1 || month > 12 || day < 1 || day > 31) return null;
		const check = new Date(year, month - 1, day, 0, 0, 0, 0);
		if (
			check.getFullYear() !== year ||
			check.getMonth() !== month - 1 ||
			check.getDate() !== day
		) {
			return null;
		}
		return [year, month, day];
	}

	function parseHhMm(raw: string): [number, number] | null {
		const m = raw.trim().match(/^(\d{1,2}):(\d{2})$/);
		if (!m) return null;
		const hh = Number(m[1]);
		const mm = Number(m[2]);
		if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
		return [hh, mm];
	}

	function formatTimeShort(ms: number): string {
		const d = new Date(ms);
		return d.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			hour12: !format24h
		});
	}

	function formatHhMm24(ms: number): string {
		const d = new Date(ms);
		return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
	}

	function eventOverlapsWindow(ev: CalendarEvent, startMs: number, endMs: number): boolean {
		if (ev.endMs <= ev.startMs) {
			return ev.startMs >= startMs && ev.startMs < endMs;
		}
		return ev.startMs < endMs && ev.endMs > startMs;
	}

	// ==================== REACTIVE CALENDAR DATA ====================

	const compactWidth = $derived(span <= 6);
	const todayStart = $derived(startOfDay(now));
	const todayKey = $derived(toDateKey(todayStart));
	const selectedKey = $derived(toDateKey(selectedDate));
	const isSelectedToday = $derived(selectedKey === todayKey);

	const sources = $derived.by<CalendarSourceSummary[]>(() => {
		void calendar?.revision;
		return calendar?.sources ?? [];
	});

	const sourcesById = $derived.by<Map<string, CalendarSourceSummary>>(() => {
		const map = new Map<string, CalendarSourceSummary>();
		for (const src of sources) {
			map.set(src.id, src);
		}
		return map;
	});

	function resolveEventColor(ev: CalendarEvent): string {
		if (ev.color) return ev.color;
		if (ev.sourceId) {
			const src = sourcesById.get(ev.sourceId);
			if (src?.color) return src.color;
		}
		return '#64b5f6';
	}

	function isSourceShownInMonth(ev: CalendarEvent): boolean {
		if (!ev.sourceId) return true;
		const src = sourcesById.get(ev.sourceId);
		if (!src) return true;
		return src.display.enabled && src.display.showInMonth;
	}

	function isSourceShownInTimeline(ev: CalendarEvent): boolean {
		if (!ev.sourceId) return true;
		const src = sourcesById.get(ev.sourceId);
		if (!src) return true;
		return src.display.enabled && src.display.showInTimeline;
	}

	// Header period title & whether current view contains Today
	const headerTitle = $derived.by(() => {
		if (viewMode === 'month') {
			return selectedDate.toLocaleDateString(undefined, {
				month: compactWidth ? 'short' : 'long',
				year: 'numeric'
			});
		}
		if (viewMode === 'week') {
			const ws = startOfWeek(selectedDate, effectiveFirstDay);
			const we = addDays(ws, 6);
			const sameMonth = ws.getMonth() === we.getMonth();
			const startStr = ws.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
			const endStr = sameMonth
				? String(we.getDate())
				: we.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
			return compactWidth ? `${startStr}–${endStr}` : `${startStr} – ${endStr}, ${we.getFullYear()}`;
		}
		return selectedDate.toLocaleDateString(undefined, {
			weekday: 'short',
			month: 'short',
			day: 'numeric'
		});
	});

	const showTodayChip = $derived.by(() => {
		if (viewMode === 'month') {
			return (
				selectedDate.getFullYear() !== todayStart.getFullYear() ||
				selectedDate.getMonth() !== todayStart.getMonth() ||
				!isSelectedToday
			);
		}
		return !isSelectedToday;
	});

	// Month 42-day grid data
	interface MonthCellData {
		date: Date;
		key: string;
		dayNum: number;
		col: number;
		row: number;
		inMonth: boolean;
		isToday: boolean;
		isSelected: boolean;
		isWeekend: boolean;
		cornerDec: CalendarDayDecoration | null;
		sublabelDec: CalendarDayDecoration | null;
		dotColors: string[];
		eventCount: number;
		tooltip: string;
	}

	const monthGridCells = $derived.by<MonthCellData[]>(() => {
		void calendar?.revision;
		const viewYear = selectedDate.getFullYear();
		const viewMonth = selectedDate.getMonth();
		const firstOfMonth = new Date(viewYear, viewMonth, 1, 0, 0, 0, 0);
		const startOffset = (firstOfMonth.getDay() - effectiveFirstDay + 7) % 7;
		const gridStart = new Date(viewYear, viewMonth, 1 - startOffset, 0, 0, 0, 0);
		const gridEnd = addDays(gridStart, 42);

		const rangeEvents =
			calendar?.getEventsInRange(gridStart.getTime(), gridEnd.getTime() - 1) ?? [];
		const monthDotEvents = rangeEvents.filter(isSourceShownInMonth);

		const cells: MonthCellData[] = [];
		for (let i = 0; i < 42; i++) {
			const cellDate = addDays(gridStart, i);
			const key = toDateKey(cellDate);
			const dayStartMs = cellDate.getTime();
			const dayEndMs = endOfDay(cellDate).getTime();

			const decs = calendar?.getDayDecorations(key, cellDate) ?? [];
			const cornerDec = decs.find((d) => d.slot === 'corner') ?? null;
			const sublabelDec = decs.find((d) => d.slot === 'sublabel') ?? null;

			const dayEvents = monthDotEvents.filter((ev) =>
				eventOverlapsWindow(ev, dayStartMs, dayEndMs)
			);
			const dotColors: string[] = [];
			for (const ev of dayEvents) {
				if (dotColors.length >= 4) break;
				dotColors.push(resolveEventColor(ev));
			}

			const tooltipParts: string[] = [
				cellDate.toLocaleDateString(undefined, {
					weekday: 'long',
					month: 'long',
					day: 'numeric',
					year: 'numeric'
				})
			];
			for (const dec of decs) {
				if (dec.tooltip) tooltipParts.push(dec.tooltip);
				else if (dec.headerText) tooltipParts.push(dec.headerText);
			}
			if (dayEvents.length > 0) {
				tooltipParts.push(
					`${dayEvents.length} ${dayEvents.length === 1 ? 'event' : 'events'}`
				);
			}

			const col = i % 7;
			const row = Math.floor(i / 7);
			cells.push({
				date: cellDate,
				key,
				dayNum: cellDate.getDate(),
				col,
				row,
				inMonth: cellDate.getMonth() === viewMonth,
				isToday: key === todayKey,
				isSelected: key === selectedKey,
				isWeekend: weekendDaySet.has(cellDate.getDay()),
				cornerDec,
				sublabelDec,
				dotColors,
				eventCount: dayEvents.length,
				tooltip: tooltipParts.join(' · ')
			});
		}
		return cells;
	});

	// Selected day data (used in Month Agenda Strip + Day View)
	const selectedDayDecorations = $derived.by<CalendarDayDecoration[]>(() => {
		void calendar?.revision;
		return calendar?.getDayDecorations(selectedKey, selectedDate) ?? [];
	});

	const selectedDayFeaturedCards = $derived.by<CalendarFeaturedCard[]>(() => {
		void calendar?.revision;
		return calendar?.getFeaturedCards(selectedKey, selectedDate) ?? [];
	});

	const selectedDayAllEvents = $derived.by<CalendarEvent[]>(() => {
		void calendar?.revision;
		const ds = startOfDay(selectedDate).getTime();
		const de = endOfDay(selectedDate).getTime();
		const raw = calendar?.getEventsInRange(ds, de - 1) ?? [];
		return raw.filter((ev) => eventOverlapsWindow(ev, ds, de));
	});

	const selectedDayAgendaEvents = $derived.by<CalendarEvent[]>(() => {
		const visible = selectedDayAllEvents.filter(
			(ev) => isSourceShownInMonth(ev) || isSourceShownInTimeline(ev)
		);
		const blocks = visible.filter((ev) => ev.style !== 'marker');
		if (blocks.length > 0) return blocks;
		return visible;
	});

	const selectedDayAllDayEvents = $derived.by<CalendarEvent[]>(() =>
		selectedDayAllEvents.filter((ev) => ev.allDay && isSourceShownInTimeline(ev))
	);

	const selectedDayTimedEvents = $derived.by<CalendarEvent[]>(() =>
		selectedDayAllEvents
			.filter((ev) => !ev.allDay && isSourceShownInTimeline(ev))
			.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
	);

	const nowInsertIndex = $derived.by<number>(() => {
		if (!isSelectedToday) return -1;
		const nowMs = now.getTime();
		const list = selectedDayTimedEvents;
		for (let i = 0; i < list.length; i++) {
			if (list[i].startMs > nowMs) return i;
		}
		return list.length;
	});

	// Week View 7-day columns
	interface WeekColumnData {
		date: Date;
		key: string;
		dayName: string;
		dayNarrow: string;
		dayNum: number;
		isToday: boolean;
		isSelected: boolean;
		cornerDec: CalendarDayDecoration | null;
		sublabelDec: CalendarDayDecoration | null;
		allDayEvents: CalendarEvent[];
		timedEvents: CalendarEvent[];
	}

	const weekColumns = $derived.by<WeekColumnData[]>(() => {
		void calendar?.revision;
		const ws = startOfWeek(selectedDate, effectiveFirstDay);
		const we = addDays(ws, 7);
		const raw = calendar?.getEventsInRange(ws.getTime(), we.getTime() - 1) ?? [];
		const visible = raw.filter(isSourceShownInTimeline);

		const cols: WeekColumnData[] = [];
		for (let i = 0; i < 7; i++) {
			const d = addDays(ws, i);
			const key = toDateKey(d);
			const ds = d.getTime();
			const de = endOfDay(d).getTime();
			const decs = calendar?.getDayDecorations(key, d) ?? [];
			const dayEvs = visible.filter((ev) => eventOverlapsWindow(ev, ds, de));

			cols.push({
				date: d,
				key,
				dayName: weekdayHeaders[i]?.label ?? '',
				dayNarrow: weekdayHeaders[i]?.narrow ?? '',
				dayNum: d.getDate(),
				isToday: key === todayKey,
				isSelected: key === selectedKey,
				cornerDec: decs.find((dec) => dec.slot === 'corner') ?? null,
				sublabelDec: decs.find((dec) => dec.slot === 'sublabel') ?? null,
				allDayEvents: dayEvs.filter((ev) => ev.allDay),
				timedEvents: dayEvs
					.filter((ev) => !ev.allDay)
					.sort((a, b) => a.startMs - b.startMs)
			});
		}
		return cols;
	});

	// ==================== NAVIGATION & ACTIONS ====================

	function navigatePeriod(delta: number): void {
		if (viewMode === 'month') {
			selectedDate = addMonthsClamped(selectedDate, delta);
		} else if (viewMode === 'week') {
			selectedDate = addDays(selectedDate, delta * 7);
		} else {
			selectedDate = addDays(selectedDate, delta);
		}
	}

	function jumpToToday(): void {
		selectedDate = startOfDay(now);
	}

	function handleDayCellClick(cell: MonthCellData): void {
		if (cell.isSelected) {
			viewMode = 'day';
		} else {
			selectedDate = startOfDay(cell.date);
		}
	}

	function handleWeekHeaderClick(col: WeekColumnData): void {
		if (col.isSelected) {
			viewMode = 'day';
		} else {
			selectedDate = startOfDay(col.date);
		}
	}

	function handleCopyFeaturedRow(row: CalendarFeaturedRow): void {
		const text = row.copyText || `${row.label}: ${row.value}`;
		clipboard.writeText(text);
		copiedRowId = row.id;
		announce(rootWidget, `Copied ${text}`, 'medium');
		if (copiedTimer !== null) clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => {
			copiedTimer = null;
			if (copiedRowId === row.id) copiedRowId = null;
		}, 1400);
	}

	function toggleCardRows(sourceId: string): void {
		collapsedCards = {
			...collapsedCards,
			[sourceId]: !collapsedCards[sourceId]
		};
	}

	async function handleJoinMeeting(ev: CalendarEvent): Promise<void> {
		if (!isSafeMeetingUrl(ev.meetingUrl)) return;
		const ok = await openMeetingUrl(ev.meetingUrl);
		if (ok) {
			announce(rootWidget, `Joining ${ev.title}`, 'medium');
			onClose?.();
		}
	}

	// ==================== INLINE EVENT EDITOR ====================

	function openCreateEvent(forDate?: Date): void {
		if (!calendar?.writable) return;
		const target = startOfDay(forDate ?? selectedDate);
		const nextHour = Math.min(22, Math.max(9, now.getHours() + 1));
		editingEventId = null;
		draftTitle = '';
		draftDate = toDateKey(target);
		draftAllDay = false;
		draftStartTime = `${String(nextHour).padStart(2, '0')}:00`;
		draftEndTime = `${String(Math.min(23, nextHour + 1)).padStart(2, '0')}:00`;
		draftLocation = '';
		draftMeetingUrl = '';
		draftDescription = '';
		editorError = null;
		editorSaving = false;
		overlayMode = 'editor';
	}

	function openEditEvent(ev: CalendarEvent): void {
		if (ev.readOnly || !calendar?.writable) return;
		const start = new Date(ev.startMs);
		editingEventId = ev.id;
		draftTitle = ev.title;
		draftDate = toDateKey(start);
		draftAllDay = ev.allDay;
		draftStartTime = ev.allDay ? '09:00' : formatHhMm24(ev.startMs);
		draftEndTime = ev.allDay ? '10:00' : formatHhMm24(ev.endMs);
		draftLocation = ev.location ?? '';
		draftMeetingUrl = ev.meetingUrl ?? '';
		draftDescription = ev.description ?? '';
		editorError = null;
		editorSaving = false;
		overlayMode = 'editor';
	}

	function closeOverlay(): void {
		overlayMode = 'none';
		editorError = null;
		editorSaving = false;
	}

	async function handleSaveEvent(): Promise<void> {
		if (!calendar || !calendar.writable || editorSaving) return;
		const cleanTitle = draftTitle.trim();
		if (!cleanTitle) {
			editorError = 'Please enter an event title.';
			return;
		}

		const dateParts = parseIsoDateKey(draftDate);
		if (!dateParts) {
			editorError = 'Use YYYY-MM-DD format for date (e.g. 2026-11-30).';
			return;
		}
		const [year, month, day] = dateParts;

		let startMs: number;
		let endMs: number;
		if (draftAllDay) {
			startMs = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
			endMs = new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime();
		} else {
			const startHm = parseHhMm(draftStartTime);
			const endHm = parseHhMm(draftEndTime);
			if (!startHm || !endHm) {
				editorError = 'Use HH:MM 24-hour format for start and end times.';
				return;
			}
			startMs = new Date(year, month - 1, day, startHm[0], startHm[1], 0, 0).getTime();
			endMs = new Date(year, month - 1, day, endHm[0], endHm[1], 0, 0).getTime();
			if (endMs <= startMs) {
				editorError = 'End time must be after start time.';
				return;
			}
		}

		const cleanMeeting = draftMeetingUrl.trim();
		if (cleanMeeting && !isSafeMeetingUrl(cleanMeeting)) {
			editorError = 'Meeting URL must start with http:// or https://.';
			return;
		}

		const payload: CalendarEventInput = {
			title: cleanTitle,
			startMs,
			endMs,
			allDay: draftAllDay,
			location: draftLocation.trim() || undefined,
			meetingUrl: cleanMeeting || undefined,
			description: draftDescription.trim() || undefined
		};

		editorSaving = true;
		editorError = null;
		try {
			if (editingEventId && calendar.updateEvent) {
				await calendar.updateEvent(editingEventId, payload);
				if (!mounted) return;
				announce(rootWidget, `Updated event ${cleanTitle}`, 'medium');
			} else if (calendar.createEvent) {
				await calendar.createEvent(payload);
				if (!mounted) return;
				announce(rootWidget, `Created event ${cleanTitle}`, 'medium');
			}
			selectedDate = new Date(year, month - 1, day, 0, 0, 0, 0);
			overlayMode = 'none';
		} catch (err) {
			if (!mounted) return;
			editorError = err instanceof Error ? err.message : 'Failed to save event.';
		} finally {
			if (mounted) editorSaving = false;
		}
	}

	async function handleDeleteEvent(id?: string): Promise<void> {
		const targetId = id ?? editingEventId;
		if (!calendar?.deleteEvent || !targetId || editorSaving) return;
		editorSaving = true;
		editorError = null;
		try {
			await calendar.deleteEvent(targetId);
			if (!mounted) return;
			announce(rootWidget, 'Event deleted', 'medium');
			if (overlayMode === 'editor') {
				overlayMode = 'none';
			}
		} catch (err) {
			if (!mounted) return;
			editorError = err instanceof Error ? err.message : 'Failed to delete event.';
		} finally {
			if (mounted) editorSaving = false;
		}
	}

	const attachRoot = setup((widget: any) => {
		mounted = true;
		rootWidget = widget;
		onRegisterEscape?.(() => {
			if (overlayMode !== 'none') {
				closeOverlay();
				return true;
			}
			return false;
		});
		return () => {
			mounted = false;
			onRegisterEscape?.(null);
			if (copiedTimer !== null) {
				clearTimeout(copiedTimer);
				copiedTimer = null;
			}
			if (rootWidget === widget) rootWidget = null;
		};
	});
</script>

<box
	{@attach attachRoot}
	class="shell-card cal-widget-root"
	class:compact-w={compactWidth}
	class:tier-compact={rowSpan <= 3}
	class:tier-mid={rowSpan === 4}
	orientation="vertical"
	spacing={6}
	hexpand
	vexpand
	overflow="hidden"
	accessible-role="region"
	aria-label="Calendar"
>
	{#if overlayMode === 'sources'}
		<!-- ==================== SOURCES & CUSTOMIZE DRAWER ==================== -->
		<centerbox class="cal-drawer-hdr">
			<box type="start" spacing={7} valign="center">
				<MatIcon name="tune" size={16} class="shell-primary-icon" />
				<label class="shell-pop-title" ellipsize="end" width-chars={1}>
					Sources & Display
				</label>
			</box>
			<box type="end" spacing={4} valign="center">
				{#if calendar}
					<button
						class="cal-hdr-icon-btn"
						focusable
						aria-label="Refresh all calendar sources"
						tooltip="Refresh Sources"
						onclick={() => void calendar.refresh()}
					>
						<MatIcon name="refresh" size={14} center />
					</button>
				{/if}
				<button
					class="shell-chip sm on cal-compact-chip"
					focusable
					aria-label="Close Sources and Display"
					onclick={closeOverlay}
				>
					Done
				</button>
			</box>
		</centerbox>

		<scrolledwindow
			hexpand
			vexpand
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			overlay-scrolling={true}
			propagate-natural-height={false}
			min-content-height={0}
		>
			<box orientation="vertical" spacing={7} class="cal-scroll-body">
				<!-- Week Start Selector (Locale Default / Mon / Sun / Sat) -->
				<box class="cal-source-card" orientation="vertical" spacing={5}>
					<centerbox>
						<label type="start" xalign={0} class="cal-source-name">First Day of Week</label>
						<box type="end" spacing={4} valign="center">
							{#each [
								{ id: null, label: 'Auto' },
								{ id: 1 as FirstDayOfWeek, label: 'Mon' },
								{ id: 0 as FirstDayOfWeek, label: 'Sun' },
								{ id: 6 as FirstDayOfWeek, label: 'Sat' }
							] as opt (opt.label)}
								{@const picked = firstDayOverride === opt.id}
								<button
									class="cal-cap-chip"
									class:on={picked}
									focusable
									aria-pressed={picked}
									onclick={() => (firstDayOverride = opt.id)}
								>
									{opt.label}
								</button>
							{/each}
						</box>
					</centerbox>
				</box>

				{#if sources.length === 0}
					<box class="cal-empty-card" orientation="vertical" spacing={4} halign="center" valign="center">
						<MatIcon name="calendar_month" size={22} class="shell-muted" />
						<label class="shell-pop-sub">No calendar sources active.</label>
					</box>
				{:else}
					{#each sources as src (src.id)}
						{@const enabled = src.display.enabled}
						{@const activeColor = (src.display.accentColor || src.color || '#64b5f6').toLowerCase()}
						<box class="cal-source-card" class:disabled={!enabled} orientation="vertical" spacing={6}>
							<centerbox>
								<box type="start" spacing={7} valign="center" hexpand>
									<box
										class="cal-color-dot lg"
										valign="center"
										style={`background-color: ${src.color};`}
									/>
									<MatIcon name={src.icon || 'event'} size={15} class={enabled ? 'shell-primary-icon' : 'shell-muted'} />
									<box orientation="vertical" spacing={0} hexpand>
										<label xalign={0} class="cal-source-name" ellipsize="end" width-chars={1}>
											{src.label}
										</label>
										<label xalign={0} class="cal-source-meta">
											{src.readOnly ? 'Read-only source' : 'Editable local .ics'}
										</label>
									</box>
								</box>
								<button
									type="end"
									class="cal-toggle-pill"
									class:on={enabled}
									focusable
									valign="center"
									aria-pressed={enabled}
									aria-label={`${enabled ? 'Disable' : 'Enable'} ${src.label}`}
									onclick={() => calendar?.setSourceEnabled(src.id, !enabled)}
								>
									{enabled ? 'On' : 'Off'}
								</button>
							</centerbox>

							{#if enabled}
								<!-- Accent Color Swatches -->
								<box spacing={6} valign="center" class="cal-swatch-row">
									<label class="cal-micro-lbl">Color</label>
									<box spacing={5} valign="center">
										{#each ACCENT_PALETTE as swatch (swatch.hex)}
											{@const isPicked = activeColor === swatch.hex.toLowerCase()}
											<button
												class="cal-swatch-btn"
												class:selected={isPicked}
												focusable
												aria-pressed={isPicked}
												aria-label={`Set ${src.label} accent color to ${swatch.name}`}
												tooltip={swatch.name}
												style={`background-color: ${swatch.hex};`}
												onclick={() =>
													calendar?.updateSourceDisplay(src.id, { accentColor: swatch.hex })}
											>
												{#if isPicked}
													<MatIcon name="check" size={12} center class="cal-swatch-check" />
												{/if}
											</button>
										{/each}
									</box>
								</box>

								<!-- Per-Capability Display Toggle Chips -->
								<box spacing={4} class="cal-cap-row">
									{#if src.capabilities.events}
										<button
											class="cal-cap-chip"
											class:on={src.display.showInMonth}
											focusable
											aria-pressed={src.display.showInMonth}
											tooltip="Show event dots inside Month view cells"
											onclick={() =>
												calendar?.updateSourceDisplay(src.id, {
													showInMonth: !src.display.showInMonth
												})}
										>
											{compactWidth ? 'Dots' : 'Month Dots'}
										</button>
									{/if}
									{#if src.capabilities.dayDecoration}
										<button
											class="cal-cap-chip"
											class:on={src.display.showDayDecoration}
											focusable
											aria-pressed={src.display.showDayDecoration}
											tooltip="Show day-cell badges and header annotations"
											onclick={() =>
												calendar?.updateSourceDisplay(src.id, {
													showDayDecoration: !src.display.showDayDecoration
												})}
										>
											{compactWidth ? 'Badges' : 'Day Badges'}
										</button>
									{/if}
									{#if src.capabilities.events}
										<button
											class="cal-cap-chip"
											class:on={src.display.showInTimeline}
											focusable
											aria-pressed={src.display.showInTimeline}
											tooltip="Show events and markers on Week and Day timelines"
											onclick={() =>
												calendar?.updateSourceDisplay(src.id, {
													showInTimeline: !src.display.showInTimeline
												})}
										>
											Timeline
										</button>
									{/if}
									{#if src.capabilities.featuredCard}
										<button
											class="cal-cap-chip"
											class:on={src.display.showFeaturedCard}
											focusable
											aria-pressed={src.display.showFeaturedCard}
											tooltip="Show rich featured summary card"
											onclick={() =>
												calendar?.updateSourceDisplay(src.id, {
													showFeaturedCard: !src.display.showFeaturedCard
												})}
										>
											{compactWidth ? 'Card' : 'Featured Card'}
										</button>
									{/if}
								</box>
							{/if}
						</box>
					{/each}
				{/if}
			</box>
		</scrolledwindow>

	{:else if overlayMode === 'editor'}
		<!-- ==================== INLINE EVENT EDITOR SHEET ==================== -->
		<centerbox class="cal-drawer-hdr">
			<box type="start" spacing={7} valign="center">
				<MatIcon name={editingEventId ? 'edit_calendar' : 'event_available'} size={16} class="shell-primary-icon" />
				<label class="shell-pop-title" ellipsize="end" width-chars={1}>
					{editingEventId ? 'Edit Event' : 'New Event'}
				</label>
			</box>
			<button
				type="end"
				class="cal-hdr-icon-btn"
				focusable
				aria-label="Close event editor"
				tooltip="Cancel"
				onclick={closeOverlay}
			>
				<MatIcon name="close" size={14} center />
			</button>
		</centerbox>

		{#if editorError}
			<box class="cal-editor-error" spacing={6} valign="center" accessible-role="alert">
				<MatIcon name="error" size={14} class="shell-danger-icon" />
				<label xalign={0} wrap hexpand class="cal-error-text">{editorError}</label>
			</box>
		{/if}

		<scrolledwindow
			hexpand
			vexpand
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			overlay-scrolling={true}
			propagate-natural-height={false}
			min-content-height={0}
		>
			<box orientation="vertical" spacing={7} class="cal-scroll-body">
				<box orientation="vertical" spacing={3}>
					<label xalign={0} class="cal-field-lbl">Title</label>
					<entry
						{@attach focusOnMount(40)}
						class="shell-entry cal-entry-sm"
						hexpand
						aria-label="Event title"
						placeholder-text="Event title…"
						value={draftTitle}
						onfocus={handleEditorEntryFocus}
						oninput={(v: string) => (draftTitle = v)}
						onactivate={() => void handleSaveEvent()}
					/>
				</box>

				<box spacing={6} valign="end">
					<box orientation="vertical" spacing={3} hexpand>
						<label xalign={0} class="cal-field-lbl">Date (YYYY-MM-DD)</label>
						<entry
							class="shell-entry cal-entry-sm shell-num"
							hexpand
							aria-label="Event date in YYYY-MM-DD format"
							placeholder-text="2026-11-30"
							value={draftDate}
							onfocus={handleEditorEntryFocus}
							oninput={(v: string) => (draftDate = v)}
						/>
					</box>
					<button
						class="cal-cap-chip cal-allday-toggle"
						class:on={draftAllDay}
						valign="end"
						focusable
						aria-pressed={draftAllDay}
						aria-label="Toggle all-day event"
						onclick={() => (draftAllDay = !draftAllDay)}
					>
						All day
					</button>
				</box>

				{#if !draftAllDay}
					<box spacing={6} homogeneous>
						<box orientation="vertical" spacing={3}>
							<label xalign={0} class="cal-field-lbl">Start (HH:MM)</label>
							<entry
								class="shell-entry cal-entry-sm shell-num"
								hexpand
								aria-label="Start time in HH:MM format"
								placeholder-text="09:00"
								value={draftStartTime}
								onfocus={handleEditorEntryFocus}
								oninput={(v: string) => (draftStartTime = v)}
							/>
						</box>
						<box orientation="vertical" spacing={3}>
							<label xalign={0} class="cal-field-lbl">End (HH:MM)</label>
							<entry
								class="shell-entry cal-entry-sm shell-num"
								hexpand
								aria-label="End time in HH:MM format"
								placeholder-text="10:00"
								value={draftEndTime}
								onfocus={handleEditorEntryFocus}
								oninput={(v: string) => (draftEndTime = v)}
							/>
						</box>
					</box>
				{/if}

				<box orientation="vertical" spacing={3}>
					<label xalign={0} class="cal-field-lbl">Location</label>
					<entry
						class="shell-entry cal-entry-sm"
						hexpand
						aria-label="Event location"
						placeholder-text="Room, address, or place (optional)"
						value={draftLocation}
						onfocus={handleEditorEntryFocus}
						oninput={(v: string) => (draftLocation = v)}
					/>
				</box>

				<box orientation="vertical" spacing={3}>
					<label xalign={0} class="cal-field-lbl">Meeting URL</label>
					<entry
						class="shell-entry cal-entry-sm"
						hexpand
						aria-label="Meeting join URL"
						placeholder-text="https://meet.google.com/… (optional)"
						value={draftMeetingUrl}
						onfocus={handleEditorEntryFocus}
						oninput={(v: string) => (draftMeetingUrl = v)}
					/>
				</box>

				<box orientation="vertical" spacing={3}>
					<label xalign={0} class="cal-field-lbl">Notes</label>
					<entry
						class="shell-entry cal-entry-sm"
						hexpand
						aria-label="Event notes"
						placeholder-text="Optional notes or details"
						value={draftDescription}
						onfocus={handleEditorEntryFocus}
						oninput={(v: string) => (draftDescription = v)}
						onactivate={() => void handleSaveEvent()}
					/>
				</box>
			</box>
		</scrolledwindow>

		<centerbox class="cal-editor-footer">
			<box type="start" spacing={5} valign="center">
				{#if editingEventId && calendar?.deleteEvent}
					<button
						class="shell-btn danger cal-btn-sm"
						focusable
						disabled={editorSaving}
						aria-label="Delete event"
						onclick={() => void handleDeleteEvent()}
					>
						Delete
					</button>
				{/if}
			</box>
			<box type="end" spacing={5} valign="center">
				<button
					class="shell-btn ghost cal-btn-sm"
					focusable
					disabled={editorSaving}
					onclick={closeOverlay}
				>
					Cancel
				</button>
				<button
					class="shell-btn primary cal-btn-sm"
					focusable
					disabled={editorSaving}
					onclick={() => void handleSaveEvent()}
				>
					{editorSaving ? 'Saving…' : 'Save'}
				</button>
			</box>
		</centerbox>

	{:else}
		<!-- ==================== MAIN CALENDAR HEADER BAR ==================== -->
		<centerbox class="cal-header-bar">
			<box type="start" spacing={3} valign="center">
				<button
					class="cal-hdr-icon-btn"
					focusable
					aria-label={`Previous ${viewMode}`}
					tooltip={`Previous ${viewMode}`}
					onclick={() => navigatePeriod(-1)}
				>
					<MatIcon name="chevron_left" size={16} center />
				</button>
				<button
					class="cal-title-btn"
					focusable
					aria-label={`${headerTitle}${showTodayChip ? ', click to jump to today' : ''}`}
					tooltip={showTodayChip ? 'Jump to Today' : headerTitle}
					onclick={jumpToToday}
				>
					<label class="cal-header-title shell-num" ellipsize="end" width-chars={1}>
						{headerTitle}
					</label>
				</button>
				<button
					class="cal-hdr-icon-btn"
					focusable
					aria-label={`Next ${viewMode}`}
					tooltip={`Next ${viewMode}`}
					onclick={() => navigatePeriod(1)}
				>
					<MatIcon name="chevron_right" size={16} center />
				</button>
				{#if showTodayChip && !compactWidth}
					<button
						class="cal-today-chip"
						focusable
						aria-label="Jump to today"
						onclick={jumpToToday}
					>
						Today
					</button>
				{/if}
			</box>

			<box type="end" spacing={4} valign="center">
				<!-- Segmented Month | Week | Day Switcher -->
				<grid
					class="cal-view-switch"
					column-homogeneous
					column-spacing={2}
					accessible-role="tab-list"
					aria-label="Calendar view mode"
					{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
				>
					{#each (['month', 'week', 'day'] as const) as mode, idx (mode)}
						{@const active = viewMode === mode}
						<button
							col={idx}
							row={0}
							class="cal-seg-btn"
							class:on={active}
							focusable
							accessible-role="tab"
							aria-selected={active}
							aria-label={`${mode[0].toUpperCase() + mode.slice(1)} view`}
							onclick={() => (viewMode = mode)}
						>
							{compactWidth
								? mode[0].toUpperCase()
								: mode[0].toUpperCase() + mode.slice(1)}
						</button>
					{/each}
				</grid>

				{#if calendar?.writable}
					<button
						class="cal-hdr-icon-btn"
						focusable
						aria-label="Add calendar event"
						tooltip="New Event"
						onclick={() => openCreateEvent()}
					>
						<MatIcon name="add" size={15} center />
					</button>
				{/if}
				<button
					class="cal-hdr-icon-btn"
					focusable
					aria-label="Calendar sources and display preferences"
					tooltip="Sources & Customize"
					onclick={() => (overlayMode = 'sources')}
				>
					<MatIcon name="tune" size={14} center />
				</button>
			</box>
		</centerbox>

		{#if viewMode === 'month'}
			<!-- ==================== MONTH VIEW ==================== -->
			<box orientation="vertical" spacing={4} hexpand vexpand>
				<grid
					class="cal-weekday-row"
					column-homogeneous
					column-spacing={3}
					hexpand
				>
					{#each weekdayHeaders as wd, idx (wd.dayOfWeek)}
						<label
							col={idx}
							row={0}
							halign="center"
							class="cal-weekday-lbl"
							class:weekend={wd.isWeekend}
						>
							{compactWidth ? wd.narrow : wd.label}
						</label>
					{/each}
				</grid>

				<grid
					class="cal-month-grid"
					column-homogeneous
					row-homogeneous
					column-spacing={3}
					row-spacing={3}
					hexpand
					vexpand={rowSpan <= 3}
				>
					{#each monthGridCells as cell (cell.key)}
						<button
							col={cell.col}
							row={cell.row}
							class="cal-day-cell"
							class:today={cell.isToday}
							class:selected={cell.isSelected}
							class:other-month={!cell.inMonth}
							class:weekend={cell.isWeekend}
							focusable
							aria-pressed={cell.isSelected}
							aria-label={cell.tooltip}
							tooltip={cell.tooltip}
							onclick={() => handleDayCellClick(cell)}
						>
							<box orientation="vertical" spacing={1} hexpand valign="fill">
								<!-- Row 1: Day Number + Corner Decoration -->
								<box spacing={2} hexpand valign="center">
									<label
										class="cal-day-num shell-num"
										class:today={cell.isToday}
										xalign={0}
										hexpand={!cell.cornerDec}
									>
										{cell.dayNum}
									</label>
									{#if cell.cornerDec}
										<box spacing={1} halign="end" hexpand valign="center" class="cal-corner-badge">
											{#if cell.cornerDec.icon}
												<MatIcon name={cell.cornerDec.icon} size={11} class="cal-corner-icon" />
											{/if}
											{#if cell.cornerDec.subLabel && !compactWidth && rowSpan >= 5}
												<label class="cal-corner-lbl shell-num" ellipsize="end" width-chars={1}>
													{cell.cornerDec.subLabel}
												</label>
											{/if}
										</box>
									{/if}
								</box>

								<!-- Row 2: Bottom Sub-label (full 5+ row tier only to prevent cell overflow) -->
								{#if cell.sublabelDec?.subLabel && rowSpan >= 5}
									<label
										xalign={0}
										class="cal-sublabel-lbl"
										ellipsize="end"
										width-chars={1}
									>
										{cell.sublabelDec.subLabel}
									</label>
								{/if}

								{#if cell.dotColors.length > 0 || rowSpan >= 5}
									<box spacing={2} halign="start" valign="end" vexpand class="cal-dots-row">
										{#each cell.dotColors as color, dIdx (`${cell.key}-dot-${dIdx}`)}
											<box class="cal-event-dot" style={`background-color: ${color};`} />
										{/each}
									</box>
								{/if}
							</box>
						</button>
					{/each}
				</grid>

				<!-- Selected Day Agenda Strip (shown when rowSpan >= 4) -->
				{#if rowSpan >= 4}
					<box class="cal-agenda-strip" orientation="vertical" spacing={4} hexpand vexpand>
						<centerbox class="cal-agenda-hdr">
							<box type="start" spacing={5} valign="center" hexpand>
								<label class="cal-agenda-date" ellipsize="end" width-chars={1}>
									{selectedDate.toLocaleDateString(undefined, {
										weekday: 'short',
										month: 'short',
										day: 'numeric'
									})}
								</label>
								{#each selectedDayDecorations.slice(0, compactWidth ? 1 : 2) as dec (`${dec.sourceId}:${dec.slot}`)}
									<box class="cal-dec-mini-pill" spacing={3} valign="center" tooltip={dec.tooltip || dec.headerText}>
										{#if dec.icon}
											<MatIcon name={dec.icon} size={12} class="shell-primary-icon" />
										{/if}
										<label class="cal-dec-mini-txt shell-num" ellipsize="end" width-chars={1} max-width-chars={14}>
											{dec.headerText || dec.subLabel || ''}
										</label>
									</box>
								{/each}
							</box>
							<box type="end" spacing={4} valign="center">
								<button
									class="cal-link-btn"
									focusable
									aria-label="Open Day view for selected date"
									onclick={() => (viewMode = 'day')}
								>
									<box spacing={2} valign="center">
										<label>Day</label>
										<MatIcon name="chevron_right" size={13} />
									</box>
								</button>
							</box>
						</centerbox>

						<scrolledwindow
							hexpand
							vexpand
							hscrollbar-policy="never"
							vscrollbar-policy="automatic"
							overlay-scrolling={true}
							propagate-natural-height={false}
							min-content-height={0}
						>
							<box orientation="vertical" spacing={3}>
								{#if selectedDayAgendaEvents.length === 0}
									<centerbox class="cal-agenda-empty">
										<label type="start" class="shell-pop-sub">No events scheduled</label>
										{#if calendar?.writable}
											<button
												type="end"
												class="cal-link-btn"
												focusable
												onclick={() => openCreateEvent(selectedDate)}
											>
												+ Add Event
											</button>
										{/if}
									</centerbox>
								{:else}
									{#each selectedDayAgendaEvents as ev (ev.id)}
										{@const evColor = resolveEventColor(ev)}
										<centerbox class="cal-agenda-item">
											<box type="start" spacing={6} valign="center" hexpand>
												<box
													class="cal-color-dot"
													valign="center"
													style={`background-color: ${evColor};`}
												/>
												<label class="cal-agenda-time shell-num">
													{ev.allDay ? 'All day' : formatTimeShort(ev.startMs)}
												</label>
												<label xalign={0} hexpand ellipsize="end" width-chars={1} class="cal-agenda-title">
													{ev.title}
												</label>
											</box>
											<box type="end" spacing={4} valign="center">
												{#if isSafeMeetingUrl(ev.meetingUrl)}
													<button
														class="cal-join-pill"
														focusable
														aria-label={`Join ${ev.title}`}
														onclick={() => void handleJoinMeeting(ev)}
													>
														Join
													</button>
												{/if}
												{#if !ev.readOnly && calendar?.writable}
													<button
														class="shell-micro-btn"
														focusable
														aria-label={`Edit ${ev.title}`}
														tooltip="Edit Event"
														onclick={() => openEditEvent(ev)}
													>
														<MatIcon name="edit" size={12} center />
													</button>
												{/if}
											</box>
										</centerbox>
									{/each}
								{/if}
							</box>
						</scrolledwindow>
					</box>
				{/if}
			</box>

		{:else if viewMode === 'week'}
			<!-- ==================== WEEK VIEW ==================== -->
			<box orientation="vertical" spacing={6} hexpand vexpand>
				<!-- 7-Column Header Strip -->
				<grid column-homogeneous column-spacing={3} hexpand>
					{#each weekColumns as col, idx (col.key)}
						<button
							col={idx}
							row={0}
							class="cal-week-col-hdr"
							class:today={col.isToday}
							class:selected={col.isSelected}
							focusable
							aria-pressed={col.isSelected}
							aria-label={`${col.dayName} ${col.dayNum}${col.cornerDec?.tooltip ? `, ${col.cornerDec.tooltip}` : ''}`}
							tooltip={col.isSelected ? 'Click again to open Day view' : `Select ${col.dayName} ${col.dayNum}`}
							onclick={() => handleWeekHeaderClick(col)}
						>
							<box orientation="vertical" spacing={1} halign="center">
								<label class="cal-week-dow">{compactWidth ? col.dayNarrow : col.dayName}</label>
								<label class="cal-week-num shell-num" class:today={col.isToday}>
									{col.dayNum}
								</label>
								{#if col.cornerDec}
									<box spacing={1} halign="center" valign="center">
										{#if col.cornerDec.icon}
											<MatIcon name={col.cornerDec.icon} size={12} class="cal-corner-icon" />
										{/if}
										{#if col.cornerDec.subLabel && !compactWidth}
											<label class="cal-corner-lbl shell-num">{col.cornerDec.subLabel}</label>
										{/if}
									</box>
								{/if}
								{#if col.sublabelDec?.subLabel && !compactWidth}
									<label class="cal-sublabel-lbl" ellipsize="end" width-chars={1}>
										{col.sublabelDec.subLabel}
									</label>
								{/if}
							</box>
						</button>
					{/each}
				</grid>

				<!-- Scrollable 7-Column Schedule Body -->
				<scrolledwindow
					hexpand
					vexpand
					hscrollbar-policy="never"
					vscrollbar-policy="automatic"
					overlay-scrolling={true}
					propagate-natural-height={false}
					min-content-height={0}
				>
					<grid column-homogeneous column-spacing={3} hexpand class="cal-week-body">
						{#each weekColumns as col, idx (col.key)}
							<box
								col={idx}
								row={0}
								orientation="vertical"
								spacing={3}
								class="cal-week-col"
								class:today={col.isToday}
								class:selected={col.isSelected}
								valign="fill"
							>
								{#each col.allDayEvents as ev (ev.id)}
									{@const evColor = resolveEventColor(ev)}
									<button
										class="cal-week-chip allday"
										focusable
										style={`border-left: 2.5px solid ${evColor};`}
										aria-label={`All-day event ${ev.title}`}
										tooltip={ev.title}
										onclick={() => {
											selectedDate = startOfDay(col.date);
											if (!ev.readOnly && calendar?.writable) openEditEvent(ev);
											else viewMode = 'day';
										}}
									>
										<label xalign={0} ellipsize="end" width-chars={1} class="cal-week-chip-title">
											{ev.title}
										</label>
									</button>
								{/each}

								{#each col.timedEvents as ev (ev.id)}
									{@const evColor = resolveEventColor(ev)}
									{@const isMarker = ev.style === 'marker'}
									<button
										class="cal-week-chip"
										class:marker={isMarker}
										focusable
										style={`border-left: 2.5px solid ${evColor};`}
										aria-label={`${formatTimeShort(ev.startMs)} ${ev.title}`}
										tooltip={`${formatTimeShort(ev.startMs)} · ${ev.title}`}
										onclick={() => {
											selectedDate = startOfDay(col.date);
											if (!ev.readOnly && calendar?.writable) openEditEvent(ev);
											else viewMode = 'day';
										}}
									>
										<box orientation="vertical" spacing={0} hexpand>
											<label xalign={0} class="cal-week-chip-time shell-num" ellipsize="end" width-chars={1}>
												{formatTimeShort(ev.startMs)}
											</label>
											<label xalign={0} class="cal-week-chip-title" ellipsize="end" width-chars={1}>
												{ev.title}
											</label>
										</box>
									</button>
								{/each}

								{#if col.allDayEvents.length === 0 && col.timedEvents.length === 0 && calendar?.writable}
									<button
										class="cal-week-quick-add"
										focusable
										aria-label={`Add event on ${col.dayName} ${col.dayNum}`}
										tooltip={`Add event on ${col.dayName} ${col.dayNum}`}
										onclick={() => {
											selectedDate = startOfDay(col.date);
											openCreateEvent(col.date);
										}}
									>
										<MatIcon name="add" size={12} center class="shell-muted" />
									</button>
								{/if}
							</box>
						{/each}
					</grid>
				</scrolledwindow>
			</box>

		{:else}
			<!-- ==================== DAY VIEW ==================== -->
			<box orientation="vertical" spacing={6} hexpand vexpand>
				<!-- Rich Day Header + Active Source Day Decoration Chips -->
				<box orientation="vertical" spacing={4} class="cal-day-hdr">
					<label xalign={0} class="cal-day-full-date" ellipsize="end" width-chars={1}>
						{selectedDate.toLocaleDateString(undefined, {
							weekday: 'long',
							month: 'long',
							day: 'numeric',
							year: 'numeric'
						})}
					</label>

					{#if selectedDayDecorations.length > 0}
						<box spacing={5} class="cal-day-dec-row">
							{#each selectedDayDecorations as dec (`${dec.sourceId}:${dec.slot}`)}
								<box
									class="cal-dec-chip"
									spacing={5}
									valign="center"
									tooltip={dec.tooltip || dec.headerText}
								>
									{#if dec.icon}
										<MatIcon name={dec.icon} size={14} class="shell-primary-icon" />
									{/if}
									<box orientation="vertical" spacing={0}>
										<label xalign={0} class="cal-dec-chip-title shell-num" ellipsize="end" width-chars={1} max-width-chars={26}>
											{dec.headerText || dec.subLabel || ''}
										</label>
										{#if dec.headerDetail}
											<label xalign={0} class="cal-dec-chip-detail shell-num" ellipsize="end" width-chars={1} max-width-chars={30}>
												{dec.headerDetail}
											</label>
										{/if}
									</box>
								</box>
							{/each}
						</box>
					{/if}
				</box>

				<!-- Scrollable Day Body: Featured Cards + All-Day + Chronological Timeline -->
				<scrolledwindow
					hexpand
					vexpand
					hscrollbar-policy="never"
					vscrollbar-policy="automatic"
					overlay-scrolling={true}
					propagate-natural-height={false}
					min-content-height={0}
				>
					<box orientation="vertical" spacing={8} class="cal-scroll-body">
						<!-- 1. Featured Source Cards (declarative, zero source-specific code) -->
						{#each selectedDayFeaturedCards as card (card.sourceId)}
							{@const isCollapsed = Boolean(collapsedCards[card.sourceId])}
							<box
								class="cal-featured-card"
								class:accent={card.accent}
								orientation="vertical"
								spacing={6}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center" hexpand>
										<box
											class="cc-icon-badge"
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										>
											<MatIcon name={card.icon || 'auto_awesome'} size={15} center />
										</box>
										<box orientation="vertical" spacing={0} hexpand>
											<label xalign={0} class="cal-featured-title shell-num" ellipsize="end" width-chars={1}>
												{card.title}
											</label>
											{#if card.subtitle}
												<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
													{card.subtitle}
												</label>
											{/if}
										</box>
									</box>

									<box type="end" spacing={4} valign="center">
										{#if card.badge}
											<label class="shell-badge accent shell-num">{card.badge}</label>
										{/if}
										{#if card.actions}
											{#each card.actions as act (act.id)}
												<button
													class="cal-card-action-btn"
													focusable
													aria-label={act.label}
													tooltip={act.label}
													onclick={() => act.onTrigger()}
												>
													{#if act.icon}
														<MatIcon name={act.icon} size={13} center />
													{:else}
														<label class="shell-num">{act.label}</label>
													{/if}
												</button>
											{/each}
										{/if}
										{#if card.rows && card.rows.length > 0}
											<button
												class="cal-card-action-btn"
												focusable
												aria-expanded={!isCollapsed}
												aria-label={isCollapsed ? 'Expand schedule rows' : 'Collapse schedule rows'}
												onclick={() => toggleCardRows(card.sourceId)}
											>
												<MatIcon
													name={isCollapsed ? 'expand_more' : 'expand_less'}
													size={14}
													center
												/>
											</button>
										{/if}
									</box>
								</centerbox>

								{#if typeof card.progressFraction === 'number' && Number.isFinite(card.progressFraction)}
									<progressbar
										class="shell-progress"
										fraction={Math.max(0, Math.min(1, card.progressFraction))}
									/>
								{/if}

								{#if card.rows && card.rows.length > 0 && !isCollapsed}
									<box orientation="vertical" spacing={2} class="cal-featured-rows">
										{#each card.rows as row (row.id)}
											<button
												class="cal-featured-row"
												class:highlighted={row.highlighted}
												class:muted={row.muted}
												focusable
												aria-label={`${row.label} ${row.value}${row.badge ? `, ${row.badge}` : ''}. Click to copy`}
												tooltip="Click to copy"
												onclick={() => handleCopyFeaturedRow(row)}
											>
												<centerbox hexpand>
													<box type="start" spacing={7} valign="center">
														{#if row.icon}
															<MatIcon
																name={row.icon}
																size={14}
																filled={row.highlighted}
																class={row.highlighted ? 'shell-primary-icon' : row.muted ? 'shell-muted' : ''}
															/>
														{/if}
														<label class:shell-muted={row.muted}>{row.label}</label>
													</box>
													<box type="end" spacing={5} valign="center">
														{#if copiedRowId === row.id}
															<label class="shell-badge success">Copied</label>
														{:else if row.badge}
															<label class="shell-badge" class:accent={row.highlighted}>
																{row.badge}
															</label>
														{/if}
														<label class="shell-num" class:shell-muted={row.muted}>
															{row.value}
														</label>
													</box>
												</centerbox>
											</button>
										{/each}
									</box>
								{/if}
							</box>
						{/each}

						<!-- 2. All-Day Events -->
						{#if selectedDayAllDayEvents.length > 0}
							<box orientation="vertical" spacing={4}>
								<label xalign={0} class="shell-section-label">ALL DAY</label>
								{#each selectedDayAllDayEvents as ev (ev.id)}
									{@const evColor = resolveEventColor(ev)}
									<centerbox class="cal-allday-card" style={`border-left: 3px solid ${evColor};`}>
										<box type="start" spacing={6} valign="center" hexpand>
											<label xalign={0} hexpand ellipsize="end" width-chars={1} class="cal-event-title">
												{ev.title}
											</label>
											{#if ev.location}
												<label class="shell-pop-sub" ellipsize="end" max-width-chars={16}>
													· {ev.location}
												</label>
											{/if}
										</box>
										<box type="end" spacing={4} valign="center">
											{#if !ev.readOnly && calendar?.writable}
												<button
													class="shell-micro-btn"
													focusable
													aria-label={`Edit ${ev.title}`}
													tooltip="Edit Event"
													onclick={() => openEditEvent(ev)}
												>
													<MatIcon name="edit" size={13} center />
												</button>
												<button
													class="shell-micro-btn danger"
													focusable
													aria-label={`Delete ${ev.title}`}
													tooltip="Delete Event"
													onclick={() => void handleDeleteEvent(ev.id)}
												>
													<MatIcon name="delete" size={13} center />
												</button>
											{/if}
										</box>
									</centerbox>
								{/each}
							</box>
						{/if}

						<!-- 3. Chronological Timeline (blocks + inline markers + live Now bar) -->
						{#if selectedDayTimedEvents.length > 0 || isSelectedToday}
							<box orientation="vertical" spacing={4}>
								<label xalign={0} class="shell-section-label">TIMELINE</label>
								{#each selectedDayTimedEvents as ev, idx (ev.id)}
									{#if idx === nowInsertIndex}
										<box class="cal-now-bar" spacing={6} valign="center">
											<box class="cal-now-dot" valign="center" />
											<label class="cal-now-lbl shell-num">Now · {formatTimeShort(now.getTime())}</label>
											<box class="cal-now-line" hexpand valign="center" />
										</box>
									{/if}

									{@const evColor = resolveEventColor(ev)}
									{#if ev.style === 'marker'}
										<centerbox class="cal-timeline-marker">
											<box type="start" spacing={6} valign="center">
												<box
													class="cal-color-dot"
													valign="center"
													style={`background-color: ${evColor};`}
												/>
												{#if ev.icon}
													<MatIcon name={ev.icon} size={14} class="shell-muted" />
												{/if}
												<label class="cal-marker-time shell-num">
													{formatTimeShort(ev.startMs)}
												</label>
												<label class="cal-marker-title" ellipsize="end" width-chars={1}>
													{ev.title}
												</label>
											</box>
											<box type="end" spacing={4} valign="center">
												{#if ev.badge}
													<label class="shell-badge" class:accent={ev.badge === 'Next'}>
														{ev.badge}
													</label>
												{/if}
											</box>
										</centerbox>
									{:else}
										<box
											class="cal-timeline-block"
											orientation="vertical"
											spacing={3}
											style={`border-left: 3px solid ${evColor};`}
										>
											<centerbox>
												<box type="start" spacing={6} valign="center" hexpand>
													<label class="cal-block-time shell-num">
														{formatTimeShort(ev.startMs)} – {formatTimeShort(ev.endMs)}
													</label>
													{#if ev.calendarName}
														<label class="shell-badge">{ev.calendarName}</label>
													{/if}
												</box>
												<box type="end" spacing={4} valign="center">
													{#if isSafeMeetingUrl(ev.meetingUrl)}
														<button
															class="cal-join-pill"
															focusable
															aria-label={`Join ${ev.title}`}
															onclick={() => void handleJoinMeeting(ev)}
														>
															<box spacing={3} valign="center">
																<MatIcon name="videocam" size={12} />
																<label>Join</label>
															</box>
														</button>
													{/if}
													{#if !ev.readOnly && calendar?.writable}
														<button
															class="shell-micro-btn"
															focusable
															aria-label={`Edit ${ev.title}`}
															tooltip="Edit Event"
															onclick={() => openEditEvent(ev)}
														>
															<MatIcon name="edit" size={13} center />
														</button>
														<button
															class="shell-micro-btn danger"
															focusable
															aria-label={`Delete ${ev.title}`}
															tooltip="Delete Event"
															onclick={() => void handleDeleteEvent(ev.id)}
														>
															<MatIcon name="delete" size={13} center />
														</button>
													{/if}
												</box>
											</centerbox>

											<label xalign={0} class="cal-event-title" ellipsize="end" width-chars={1}>
												{ev.title}
											</label>

											{#if ev.location}
												<box spacing={4} valign="center">
													<MatIcon name="location_on" size={12} class="shell-muted" />
													<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
														{ev.location}
													</label>
												</box>
											{/if}

											{#if ev.description}
												<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1} max-width-chars={48}>
													{ev.description}
												</label>
											{/if}
										</box>
									{/if}
								{/each}

								{#if nowInsertIndex === selectedDayTimedEvents.length && isSelectedToday}
									<box class="cal-now-bar" spacing={6} valign="center">
										<box class="cal-now-dot" valign="center" />
										<label class="cal-now-lbl shell-num">Now · {formatTimeShort(now.getTime())}</label>
										<box class="cal-now-line" hexpand valign="center" />
									</box>
								{/if}
							</box>
						{/if}

						{#if selectedDayFeaturedCards.length === 0 && selectedDayAllDayEvents.length === 0 && selectedDayTimedEvents.length === 0}
							<box class="cal-empty-card" orientation="vertical" spacing={6} halign="center" valign="center">
								<MatIcon name="event_available" size={24} class="shell-muted" />
								<label class="shell-pop-sub">No events scheduled for this day</label>
								{#if calendar?.writable}
									<button
										class="shell-chip sm on"
										focusable
										onclick={() => openCreateEvent(selectedDate)}
									>
										<box spacing={4} valign="center">
											<MatIcon name="add" size={14} />
											<label>Add Event</label>
										</box>
									</button>
								{/if}
							</box>
						{/if}
					</box>
				</scrolledwindow>
			</box>
		{/if}
	{/if}
</box>
