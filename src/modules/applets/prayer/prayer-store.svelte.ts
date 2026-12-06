/**
 * Prayer Times Applet Reactive Store (`src/modules/applets/prayer/prayer-store.svelte.ts`).
 *
 * - ZERO import-time side effects.
 * - Persists preferences & full-month Aladhan schedule in
 *   `$XDG_STATE_HOME/shell/prayer_state.json` via `#host/state-store` (`createShellStore`).
 * - Minute-aligned coalesced `setTimeout` timer (1s only while panel is mounted),
 *   paused completely when `session?.locked || session?.dpmsOff`.
 * - Uses `LocationContract` (or explicit KDL `lat`/`lon` config) — NEVER hardcoded coordinates.
 * - Fetches full Gregorian month Aladhan schedule (`/v1/calendar/{year}/{month}`) via `fetch()`
 *   with timeout & `AbortController`, exposing both 7-day rolling `days` and full-month `daysByDateKey`.
 */

import type { LocationContract, SessionContract } from './deps.types.ts';
import { env } from '#sys/desktop';
import { createShellStore } from '#host/state-store';
import { formatCountdown, formatTime12H } from '#ui';

export type PrayerStatus = 'idle' | 'loading' | 'ready' | 'unconfigured' | 'error';

export interface PrayerEntry {
	label: string;
	time24: string;
	timeFormatted: string;
	iconName: string;
	isCurrent: boolean;
	isNext: boolean;
}

export interface PrayerDaySchedule {
	key: string;
	isoDateKey: string;
	shortLabel: string;
	dateHijri: string;
	shortHijri: string;
	hijriMonthEn?: string;
	hijriMonthAr?: string;
	dateGreg: string;
	isToday: boolean;
	entries: PrayerEntry[];
}

export interface PrayerSnapshot {
	available: boolean;
	use12H: boolean;
	iconOnly: boolean;
	dateHijri: string;
	hijriMonthEn?: string;
	hijriMonthAr?: string;
	dateGreg: string;
	locationLabel: string;
	currName: string;
	nextName: string;
	nextTimeFormatted: string;
	countdownText: string;
	barName: string;
	barDeltaText: string;
	isElapsed: boolean;
	progressFraction: number;
	isUrgent: boolean;
	currIconName: string;
	entries: PrayerEntry[];
	days: PrayerDaySchedule[];
	daysByDateKey: ReadonlyMap<string, PrayerDaySchedule>;
}

export interface PrayerStoreConfig {
	method?: number;
	school?: 'shafi' | 'hanafi' | number;
	use12H?: boolean;
	'use-12h'?: boolean;
	iconOnly?: boolean;
	'icon-only'?: boolean;
	notifyMinutes?: number;
	'notify-minutes'?: number;
	lat?: number;
	lon?: number;
	city?: string;
}

export interface AladhanHijriDate {
	day?: string | number;
	year?: string | number;
	month?: { number?: number | string; en?: string; ar?: string };
	weekday?: { en?: string; ar?: string };
}

export interface AladhanGregorianDate {
	date?: string;
	day?: string | number;
	weekday?: { en?: string };
}

export interface AladhanDayRecord {
	timings?: Record<string, string | undefined>;
	date?: {
		readable?: string;
		gregorian?: AladhanGregorianDate;
		hijri?: AladhanHijriDate;
	};
	meta?: {
		timezone?: string;
	};
}

interface AladhanCalendarResponse {
	code?: number;
	data?: AladhanDayRecord[];
}

const FETCH_MAX_BYTES = 8 * 1024 * 1024;

interface PersistedPrayerState {
	use12H?: boolean;
	use12HUserSet?: boolean;
	iconOnly?: boolean;
	iconOnlyUserSet?: boolean;
	fetchedLat?: number;
	fetchedLon?: number;
	fetchedCity?: string;
	fetchedMethod?: number;
	fetchedSchool?: number;
	fetchedAtMs?: number;
	calendarData?: AladhanDayRecord[];
}

const PRAYER_ICONS: Record<string, string> = {
	Imsak: 'moon_stars',
	Fajr: 'bedtime',
	Sunrise: 'wb_twilight',
	Dhuhr: 'wb_sunny',
	Asr: 'light_mode',
	Maghrib: 'wb_twilight',
	Isha: 'bedtime'
};

const PRAYER_ORDER = ['Imsak', 'Fajr', 'Sunrise', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'] as const;

const PRAYER_NAMES_AR: Record<(typeof PRAYER_ORDER)[number], string> = {
	Imsak: 'الإمساك',
	Fajr: 'الفجر',
	Sunrise: 'الشروق',
	Dhuhr: 'الظهر',
	Asr: 'العصر',
	Maghrib: 'المغرب',
	Isha: 'العشاء'
};

const HIJRI_SHORT_MONTHS: Record<number, string> = {
	1: 'Muh',
	2: 'Saf',
	3: 'Rab',
	4: 'Rab',
	5: 'Jum',
	6: 'Jum',
	7: 'Raj',
	8: 'Sha',
	9: 'Ram',
	10: 'Shw',
	11: 'Qad',
	12: 'Hij'
};

const HIJRI_MONTHS_AR: Record<number, string> = {
	1: 'مُحَرَّم',
	2: 'صَفَر',
	3: 'رَبيع الأوّل',
	4: 'رَبيع الثاني',
	5: 'جُمادى الأولى',
	6: 'جُمادى الآخرة',
	7: 'رَجَب',
	8: 'شَعبان',
	9: 'رَمَضان',
	10: 'شَوّال',
	11: 'ذو القعدة',
	12: 'ذو الحجة'
};

const HIJRI_SHORT_MONTHS_AR: Record<number, string> = {
	1: 'محرم',
	2: 'صفر',
	3: 'ربيع ١',
	4: 'ربيع ٢',
	5: 'جمادى ١',
	6: 'جمادى ٢',
	7: 'رجب',
	8: 'شعبان',
	9: 'رمضان',
	10: 'شوال',
	11: 'القعدة',
	12: 'الحجة'
};

function isArabicLocale(): boolean {
	for (const key of ['LC_ALL', 'LC_TIME', 'LC_MESSAGES', 'LANG', 'LANGUAGE']) {
		const raw = env.get(key)?.trim();
		if (raw) {
			const primary = (raw.split(':')[0] ?? '').trim().toLowerCase();
			if (primary) {
				return primary === 'ar' || primary.startsWith('ar_') || primary.startsWith('ar-');
			}
		}
	}
	try {
		const loc = Intl.DateTimeFormat().resolvedOptions().locale?.toLowerCase() ?? '';
		return loc === 'ar' || loc.startsWith('ar-') || loc.startsWith('ar_');
	} catch {
		return false;
	}
}

function localizePrayerName(key: string, arabic: boolean): string {
	if (!arabic) return key;
	return PRAYER_NAMES_AR[key as (typeof PRAYER_ORDER)[number]] ?? key;
}

function formatHijriDate(
	hijri: AladhanHijriDate | undefined,
	arabic: boolean
): { dateHijri: string; hijriMonthEn: string; hijriMonthAr: string } {
	if (!hijri) return { dateHijri: '', hijriMonthEn: '', hijriMonthAr: '' };
	const monthNum = Number(hijri.month?.number);
	const hijriMonthEn = String(hijri.month?.en ?? '').trim();
	const hijriMonthAr =
		String(hijri.month?.ar ?? '').trim() ||
		(Number.isFinite(monthNum) ? (HIJRI_MONTHS_AR[monthNum] ?? '') : '');
	const monthName = arabic ? hijriMonthAr || hijriMonthEn : hijriMonthEn || hijriMonthAr;
	const day = String(hijri.day ?? '').trim();
	const year = String(hijri.year ?? '').trim();
	const dateHijri = [day, monthName, year].filter(Boolean).join(' ');
	return { dateHijri, hijriMonthEn, hijriMonthAr };
}

const MAX_CACHED_DAYS = 140;
const COORD_CHANGE_THRESHOLD_DEG = 0.02;

function isValidCoord(val: unknown, min: number, max: number): val is number {
	return typeof val === 'number' && Number.isFinite(val) && val >= min && val <= max;
}

function coordsDiffer(aLat: number, aLon: number, bLat: number, bLon: number): boolean {
	return (
		Math.abs(aLat - bLat) > COORD_CHANGE_THRESHOLD_DEG ||
		Math.abs(aLon - bLon) > COORD_CHANGE_THRESHOLD_DEG
	);
}

function stripTz(val: string | undefined): string {
	if (!val) return '';
	const match = val.trim().match(/^(\d{1,2}):(\d{2})/);
	if (!match) return '';
	return `${match[1].padStart(2, '0')}:${match[2]}`;
}

function hasRequiredTimings(timings: Record<string, string | undefined> | undefined): boolean {
	if (!timings) return false;
	return Boolean(
		stripTz(timings.Fajr) &&
			stripTz(timings.Dhuhr) &&
			stripTz(timings.Asr) &&
			stripTz(timings.Maghrib) &&
			stripTz(timings.Isha)
	);
}

function toSeconds(hhmm: string): number {
	const [h = '0', m = '0'] = hhmm.split(':');
	return (parseInt(h, 10) || 0) * 3600 + (parseInt(m, 10) || 0) * 60;
}

function formatHhMm(totalSeconds: number): string {
	const clamped = Math.max(0, Math.floor(totalSeconds));
	const h = Math.floor(clamped / 3600);
	const m = Math.floor((clamped % 3600) / 60);
	return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function formatDmy(date: Date): string {
	const dd = String(date.getDate()).padStart(2, '0');
	const mm = String(date.getMonth() + 1).padStart(2, '0');
	return `${dd}-${mm}-${date.getFullYear()}`;
}

function dmyToIsoKey(dmy: string): string {
	const m = dmy.match(/^(\d{2})-(\d{2})-(\d{4})$/);
	if (!m) return '';
	return `${m[3]}-${m[2]}-${m[1]}`;
}

function formatShortHijri(hijri: AladhanHijriDate | undefined, arabic = false): string {
	if (!hijri) return '';
	const day = String(hijri.day ?? '').replace(/^0+/, '');
	const monthNum = Number(hijri.month?.number);
	if (arabic) {
		const shortAr =
			(Number.isFinite(monthNum) && HIJRI_SHORT_MONTHS_AR[monthNum]) ||
			String(hijri.month?.ar ?? '').trim();
		if (shortAr) return [day, shortAr].filter(Boolean).join(' ');
	}
	const shortMonth =
		(Number.isFinite(monthNum) && HIJRI_SHORT_MONTHS[monthNum]) ||
		String(hijri.month?.en ?? '')
			.normalize('NFD')
			.replace(/[\u0300-\u036f]/g, '')
			.replace(/[^A-Za-z]/g, '')
			.slice(0, 3);
	return [day, shortMonth].filter(Boolean).join(' ');
}

function mergeCalendarEntries(
	existing: readonly AladhanDayRecord[],
	incoming: readonly AladhanDayRecord[]
): AladhanDayRecord[] {
	const byIso = new Map<string, AladhanDayRecord>();
	for (const item of existing) {
		const dmy = String(item?.date?.gregorian?.date ?? '');
		const iso = dmyToIsoKey(dmy);
		if (iso && hasRequiredTimings(item?.timings)) byIso.set(iso, item);
	}
	for (const item of incoming) {
		const dmy = String(item?.date?.gregorian?.date ?? '');
		const iso = dmyToIsoKey(dmy);
		if (iso && hasRequiredTimings(item?.timings)) byIso.set(iso, item);
	}
	const sorted = [...byIso.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, item]) => item);
	if (sorted.length <= MAX_CACHED_DAYS) return sorted;
	return sorted.slice(sorted.length - MAX_CACHED_DAYS);
}

function determinePeriod(nowHHMM: string, t: Record<string, string>) {
	if (nowHHMM < t.Fajr) return { curr: 'Isha', next: 'Fajr', nextTime: t.Fajr };
	if (nowHHMM < t.Dhuhr) return { curr: 'Fajr', next: 'Dhuhr', nextTime: t.Dhuhr };
	if (nowHHMM < t.Asr) return { curr: 'Dhuhr', next: 'Asr', nextTime: t.Asr };
	if (nowHHMM < t.Maghrib) return { curr: 'Asr', next: 'Maghrib', nextTime: t.Maghrib };
	if (nowHHMM < t.Isha) return { curr: 'Maghrib', next: 'Isha', nextTime: t.Isha };
	return { curr: 'Isha', next: 'Fajr', nextTime: t.Fajr };
}

interface ScheduleMemo {
	key: string;
	days: PrayerDaySchedule[];
	daysByDateKey: ReadonlyMap<string, PrayerDaySchedule>;
	todayEntry: AladhanDayRecord | null;
	todayTimings: Record<string, string> | null;
}

export class PrayerAppletStore {
	status = $state<PrayerStatus>('idle');
	refreshing = $state(false);
	errorMessage = $state<string | null>(null);
	use12H = $state(true);
	iconOnly = $state(false);

	#nowMs = $state(Date.now());
	#calendarData = $state<AladhanDayRecord[]>([]);
	#locationLabel = $state('');
	#panelSubscribers = $state(0);
	#revision = $state(0);

	#diskStore: ReturnType<typeof createShellStore<PersistedPrayerState>> | null = null;
	#inFlightAbort: AbortController | null = null;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#requestedMonths = new Set<string>();
	#scheduleMemo: ScheduleMemo | null = null;

	#started = false;
	#disposed = false;
	#paused = false;
	#isArabic = false;
	#use12HUserSet = false;
	#iconOnlyUserSet = false;
	#invalidateOnRefresh = false;
	#refreshSeq = 0;
	#method = 2;
	#school = 0;
	#notifyThresholdSec = 15 * 60;
	#configLat: number | null = null;
	#configLon: number | null = null;
	#configCity: string | null = null;
	#fetchedLat: number | null = null;
	#fetchedLon: number | null = null;
	#fetchedMethod: number | null = null;
	#fetchedSchool: number | null = null;

	#getLocation: () => LocationContract | undefined = () => undefined;
	#getSession: () => SessionContract | undefined = () => undefined;

	get revision(): number {
		return this.#revision;
	}

	get daysByDateKey(): ReadonlyMap<string, PrayerDaySchedule> {
		return this.#getScheduleMemo().daysByDateKey;
	}

	#getScheduleMemo(): ScheduleMemo {
		const now = new Date(this.#nowMs);
		const todayStr = formatDmy(now);
		const data = this.#calendarData;
		const use12H = this.use12H;
		const arabic = this.#isArabic;
		const nowHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

		const todayEntry =
			data.find((e) => e?.date?.gregorian?.date === todayStr && hasRequiredTimings(e?.timings)) ?? null;
		let todayTimings: Record<string, string> | null = null;
		let periodKey = 'none';
		if (todayEntry?.timings) {
			todayTimings = {};
			for (const key of PRAYER_ORDER) {
				todayTimings[key] = stripTz(todayEntry.timings[key]);
			}
			const period = determinePeriod(nowHHMM, todayTimings);
			periodKey = `${period.curr}:${period.next}`;
		}

		const memo = this.#scheduleMemo;
		const cacheKey = `${use12H ? 1 : 0}:${arabic ? 1 : 0}:${todayStr}:${periodKey}`;
		if (memo && memo.key === cacheKey && memo.todayEntry === todayEntry && this.#lastMemoData === data) {
			return memo;
		}

		const validEntries = data.filter((d) => hasRequiredTimings(d?.timings));
		const allDays: PrayerDaySchedule[] = [];
		const daysByDateKey = new Map<string, PrayerDaySchedule>();

		for (let idx = 0; idx < validEntries.length; idx++) {
			const entry = validEntries[idx];
			const gregDate = String(entry?.date?.gregorian?.date ?? `day-${idx}`);
			const isoDateKey = dmyToIsoKey(gregDate);
			const isToday = gregDate === todayStr;
			const hijri = entry?.date?.hijri;
			const { dateHijri, hijriMonthEn, hijriMonthAr } = formatHijriDate(hijri, arabic);
			const shortHijri = formatShortHijri(hijri, arabic);
			const dateGreg = String(entry?.date?.readable ?? gregDate);
			const wd = arabic
				? String(
						entry?.date?.hijri?.weekday?.ar ??
							(isoDateKey
								? new Date(`${isoDateKey}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short' })
								: '')
					).trim()
				: String(entry?.date?.gregorian?.weekday?.en ?? '').slice(0, 3);
			const dayNum = String(entry?.date?.gregorian?.day ?? '');
			const shortLabel = isToday
				? arabic
					? 'اليوم'
					: 'Today'
				: wd
					? `${wd} ${dayNum}`.trim()
					: `Day ${idx + 1}`;

			const rawTimings: Record<string, string> = {};
			for (const key of PRAYER_ORDER) {
				rawTimings[key] = stripTz(entry.timings?.[key]);
			}
			const dayPeriod = isToday ? determinePeriod(nowHHMM, rawTimings) : null;

			const entries: PrayerEntry[] = PRAYER_ORDER.map((key) => ({
				label: localizePrayerName(key, arabic),
				time24: rawTimings[key],
				timeFormatted: formatTime12H(rawTimings[key], use12H),
				iconName: PRAYER_ICONS[key] ?? 'mosque',
				isCurrent: Boolean(dayPeriod && key === dayPeriod.curr),
				isNext: Boolean(dayPeriod && key === dayPeriod.next)
			}));

			const daySchedule: PrayerDaySchedule = {
				key: gregDate,
				isoDateKey,
				shortLabel,
				dateHijri,
				shortHijri,
				hijriMonthEn,
				hijriMonthAr,
				dateGreg,
				isToday,
				entries
			};
			allDays.push(daySchedule);
			if (isoDateKey) {
				daysByDateKey.set(isoDateKey, daySchedule);
			}
		}

		// Preserve 7-day rolling window starting from Today for PrayerPanel
		const todayIdx = allDays.findIndex((d) => d.isToday);
		const days =
			todayIdx >= 0 ? allDays.slice(todayIdx, todayIdx + 7) : allDays.slice(0, 7);

		const nextMemo: ScheduleMemo = {
			key: cacheKey,
			days,
			daysByDateKey,
			todayEntry,
			todayTimings
		};
		this.#lastMemoData = data;
		this.#scheduleMemo = nextMemo;
		return nextMemo;
	}

	#lastMemoData: AladhanDayRecord[] | null = null;

	get current(): PrayerSnapshot {
		const now = new Date(this.#nowMs);
		const use12H = this.use12H;
		const iconOnly = this.iconOnly;
		const arabic = this.#isArabic;
		const showLiveSeconds = this.#panelSubscribers > 0;
		const nowHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
		const memo = this.#getScheduleMemo();
		const { days, daysByDateKey, todayEntry, todayTimings } = memo;

		if (!todayEntry || !todayTimings) {
			return {
				available: false,
				use12H,
				iconOnly,
				dateHijri: '',
				hijriMonthEn: '',
				hijriMonthAr: '',
				dateGreg: now.toDateString(),
				locationLabel: this.#locationLabel,
				currName: '',
				nextName: '',
				nextTimeFormatted: '',
				countdownText: '',
				barName: '',
				barDeltaText: '',
				isElapsed: false,
				progressFraction: 0,
				isUrgent: false,
				currIconName: 'mosque',
				entries: [],
				days,
				daysByDateKey
			};
		}

		const period = determinePeriod(nowHHMM, todayTimings);

		const nowSec = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
		let diff = toSeconds(period.nextTime) - nowSec;
		if (diff < 0) diff += 86400;

		const currTimeStr = todayTimings[period.curr] ?? todayTimings.Fajr;
		let elapsedSec = nowSec - toSeconds(currTimeStr);
		if (elapsedSec < 0) elapsedSec += 86400;
		let span = toSeconds(period.nextTime) - toSeconds(currTimeStr);
		if (span <= 0) span += 86400;
		const progressFraction = Math.max(0, Math.min(1, 1 - diff / span));

		const postAdhanWindow =
			elapsedSec >= 0 &&
			elapsedSec <= 30 * 60 &&
			!(period.curr === 'Fajr' && todayTimings.Sunrise && nowHHMM >= todayTimings.Sunrise);
		const currName = localizePrayerName(period.curr, arabic);
		const nextName = localizePrayerName(period.next, arabic);
		const barName = postAdhanWindow ? currName : nextName;
		const barDeltaText = postAdhanWindow ? `+${formatHhMm(elapsedSec)}` : `-${formatHhMm(diff)}`;

		const hijri = todayEntry.date?.hijri;
		const { dateHijri, hijriMonthEn, hijriMonthAr } = formatHijriDate(hijri, arabic);
		const dateGreg = String(todayEntry.date?.readable ?? now.toDateString());
		const todaySchedule = days.find((d) => d.isToday);
		const entries: PrayerEntry[] =
			todaySchedule?.entries ??
			PRAYER_ORDER.map((key) => ({
				label: localizePrayerName(key, arabic),
				time24: todayTimings[key],
				timeFormatted: formatTime12H(todayTimings[key], use12H),
				iconName: PRAYER_ICONS[key] ?? 'mosque',
				isCurrent: key === period.curr,
				isNext: key === period.next
			}));

		return {
			available: true,
			use12H,
			iconOnly,
			dateHijri,
			hijriMonthEn,
			hijriMonthAr,
			dateGreg,
			locationLabel: this.#locationLabel,
			currName,
			nextName,
			nextTimeFormatted: formatTime12H(period.nextTime, use12H),
			countdownText: formatCountdown(diff, showLiveSeconds),
			barName,
			barDeltaText,
			isElapsed: postAdhanWindow,
			progressFraction,
			isUrgent: diff > 0 && diff <= this.#notifyThresholdSec,
			currIconName: PRAYER_ICONS[period.curr] ?? 'mosque',
			entries,
			days,
			daysByDateKey
		};
	}

	start(options: {
		config?: PrayerStoreConfig;
		getLocation: () => LocationContract | undefined;
		getSession: () => SessionContract | undefined;
	}): void {
		this.#disposed = false;
		this.#getLocation = options.getLocation;
		this.#getSession = options.getSession;
		this.#isArabic = isArabicLocale();

		const prevMethod = this.#method;
		const prevSchool = this.#school;
		const prevLat = this.#configLat;
		const prevLon = this.#configLon;
		const prevCity = this.#configCity;
		const prevNotifySec = this.#notifyThresholdSec;

		const cfg = options.config ?? {};
		this.#method = typeof cfg.method === 'number' && Number.isFinite(cfg.method) ? cfg.method : 2;
		this.#school = cfg.school === 'hanafi' || cfg.school === 1 ? 1 : 0;
		const notifyMin = Number(cfg.notifyMinutes ?? cfg['notify-minutes'] ?? 15);
		this.#notifyThresholdSec = Number.isFinite(notifyMin) && notifyMin > 0 ? notifyMin * 60 : 900;
		this.#configLat = isValidCoord(cfg.lat, -90, 90) ? cfg.lat : null;
		this.#configLon = isValidCoord(cfg.lon, -180, 180) ? cfg.lon : null;
		this.#configCity = typeof cfg.city === 'string' && cfg.city.trim() ? cfg.city.trim() : null;

		const default12H = Boolean(cfg.use12H ?? cfg['use-12h'] ?? true);
		const defaultIconOnly = Boolean(cfg.iconOnly ?? cfg['icon-only'] ?? false);

		if (!this.#diskStore) {
			try {
				// Consistent unified state path: $XDG_STATE_HOME/shell/prayer_state.json
				this.#diskStore = createShellStore<PersistedPrayerState>(
					'prayer_state.json',
					{
						use12H: default12H,
						use12HUserSet: false,
						iconOnly: defaultIconOnly,
						iconOnlyUserSet: false,
						calendarData: []
					},
					{ debounceMs: 250 }
				);
				const saved = this.#diskStore.current;
				this.#use12HUserSet = Boolean(saved.use12HUserSet);
				this.#iconOnlyUserSet = Boolean(saved.iconOnlyUserSet);
				this.use12H = this.#use12HUserSet && typeof saved.use12H === 'boolean' ? saved.use12H : default12H;
				this.iconOnly =
					this.#iconOnlyUserSet && typeof saved.iconOnly === 'boolean' ? saved.iconOnly : defaultIconOnly;
				this.#fetchedLat = isValidCoord(saved.fetchedLat, -90, 90) ? saved.fetchedLat : null;
				this.#fetchedLon = isValidCoord(saved.fetchedLon, -180, 180) ? saved.fetchedLon : null;
				this.#fetchedMethod = typeof saved.fetchedMethod === 'number' ? saved.fetchedMethod : null;
				this.#fetchedSchool = typeof saved.fetchedSchool === 'number' ? saved.fetchedSchool : null;
				if (Array.isArray(saved.calendarData) && saved.calendarData.length > 0) {
					this.#calendarData = saved.calendarData;
					if (this.#configCity) this.#locationLabel = this.#configCity;
					else if (saved.fetchedCity) this.#locationLabel = saved.fetchedCity;
					const todayKey = formatDmy(new Date());
					if (saved.calendarData.some((e) => e?.date?.gregorian?.date === todayKey)) {
						this.status = 'ready';
					}
					this.#revision += 1;
				}
			} catch {
				this.use12H = default12H;
				this.iconOnly = defaultIconOnly;
			}
		} else {
			if (!this.#use12HUserSet) this.use12H = default12H;
			if (!this.#iconOnlyUserSet) this.iconOnly = defaultIconOnly;
		}

		const cacheMismatch = this.#hasCacheMismatch();

		if (this.#started) {
			const settingsChanged =
				prevMethod !== this.#method ||
				prevSchool !== this.#school ||
				prevLat !== this.#configLat ||
				prevLon !== this.#configLon;
			if (prevCity !== this.#configCity && this.#configCity) {
				this.#locationLabel = this.#configCity;
				this.#revision += 1;
			}
			if (prevNotifySec !== this.#notifyThresholdSec) {
				this.#revision += 1;
			}
			if (settingsChanged || cacheMismatch) {
				this.#invalidateOnRefresh = true;
				this.#requestedMonths.clear();
				this.#scheduleMemo = null;
				this.#revision += 1;
				void this.refresh(false);
			}
			return;
		}

		this.#started = true;
		this.#nowMs = Date.now();
		this.#rescheduleTick();

		// Refresh if today or the full current Gregorian month isn't cached yet, or settings/coords changed
		const today = new Date();
		const todayKey = formatDmy(today);
		const hasToday = this.#calendarData.some((e) => e?.date?.gregorian?.date === todayKey);
		const monthSuffix = `-${String(today.getMonth() + 1).padStart(2, '0')}-${today.getFullYear()}`;
		const monthDaysCached = this.#calendarData.filter((e) =>
			String(e?.date?.gregorian?.date ?? '').endsWith(monthSuffix)
		).length;
		if (cacheMismatch) {
			this.#invalidateOnRefresh = true;
			this.#requestedMonths.clear();
		}
		if (cacheMismatch || !hasToday || monthDaysCached < 28) {
			void this.refresh(false);
		}
	}

	#hasCacheMismatch(): boolean {
		if (this.#calendarData.length === 0) return false;
		if (this.#fetchedMethod !== null && this.#fetchedMethod !== this.#method) return true;
		if (this.#fetchedSchool !== null && this.#fetchedSchool !== this.#school) return true;
		const coords = this.#resolveCoordinates(false);
		if (
			coords &&
			this.#fetchedLat !== null &&
			this.#fetchedLon !== null &&
			coordsDiffer(coords.lat, coords.lon, this.#fetchedLat, this.#fetchedLon)
		) {
			return true;
		}
		return false;
	}

	/** Called when the optional `location` capability updates coordinates reactively. */
	syncLocation(): void {
		if (this.#disposed || !this.#started || this.#paused) return;
		if (this.#configLat !== null && this.#configLon !== null) return;
		const loc = this.#getLocation();
		if (!loc || !isValidCoord(loc.lat, -90, 90) || !isValidCoord(loc.lon, -180, 180)) return;
		if (loc.city && !this.#locationLabel) {
			this.#locationLabel = loc.city;
			this.#revision += 1;
		}
		const moved =
			this.#fetchedLat !== null &&
			this.#fetchedLon !== null &&
			coordsDiffer(loc.lat, loc.lon, this.#fetchedLat, this.#fetchedLon);
		if (this.status === 'unconfigured' || moved) {
			if (moved) {
				this.#invalidateOnRefresh = true;
				this.#requestedMonths.clear();
			}
			void this.refresh(false);
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#started = false;
		this.#panelSubscribers = 0;
		this.#requestedMonths.clear();
		this.#scheduleMemo = null;
		this.#lastMemoData = null;
		this.#clearTimer();
		this.#cancelInFlight();
		this.#diskStore?.destroy();
		this.#diskStore = null;
	}

	/** Tracks open panels so live 1s countdown runs ONLY while a panel is open. */
	acquirePanel(): () => void {
		this.#panelSubscribers += 1;
		this.#nowMs = Date.now();
		this.#revision += 1;
		this.#rescheduleTick();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#panelSubscribers = Math.max(0, this.#panelSubscribers - 1);
			this.#rescheduleTick();
		};
	}

	/** Pauses or resumes the coalesced timer (`session?.locked || session?.dpmsOff`). */
	setPaused(paused: boolean): void {
		if (this.#paused === paused) return;
		this.#paused = paused;
		if (paused) {
			this.#clearTimer();
		} else {
			this.#nowMs = Date.now();
			this.#revision += 1;
			this.#rescheduleTick();
		}
	}

	toggle12H(): void {
		this.use12H = !this.use12H;
		this.#use12HUserSet = true;
		this.#revision += 1;
		this.#persist();
	}

	toggleIconOnly(): void {
		this.iconOnly = !this.iconOnly;
		this.#iconOnlyUserSet = true;
		this.#revision += 1;
		this.#persist();
	}

	/**
	 * Schedules a non-blocking background fetch for a browsed Gregorian month (`month`: 1..12)
	 * if not already cached. Safe to call from reactive view getters (never mutates state inline).
	 */
	ensureMonthLoaded(year: number, month: number): void {
		if (this.#disposed || !this.#started || this.#paused) return;
		if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return;

		const nowYear = new Date().getFullYear();
		if (Math.abs(year - nowYear) > 2) return;

		const sess = this.#getSession();
		if (sess?.locked || sess?.dpmsOff) return;

		const ymKey = `${year}-${String(month).padStart(2, '0')}`;
		if (this.#requestedMonths.has(ymKey)) return;

		const monthSuffix = `-${String(month).padStart(2, '0')}-${year}`;
		const cachedCount = this.#calendarData.filter((e) =>
			String(e?.date?.gregorian?.date ?? '').endsWith(monthSuffix)
		).length;
		if (cachedCount >= 28 && !this.#invalidateOnRefresh) {
			this.#requestedMonths.add(ymKey);
			return;
		}

		const coords = this.#resolveCoordinates();
		if (!coords) return;

		this.#requestedMonths.add(ymKey);
		queueMicrotask(() => {
			if (this.#disposed || !this.#started || this.#paused) {
				this.#requestedMonths.delete(ymKey);
				return;
			}
			void this.#fetchMonthIntoCache(year, month, coords).catch(() => {
				this.#requestedMonths.delete(ymKey);
			});
		});
	}

	#persist(extra?: Partial<PersistedPrayerState>): void {
		const prev = this.#diskStore?.current ?? {};
		this.#diskStore?.set({
			...prev,
			use12H: this.use12H,
			use12HUserSet: this.#use12HUserSet,
			iconOnly: this.iconOnly,
			iconOnlyUserSet: this.#iconOnlyUserSet,
			calendarData: this.#calendarData,
			...extra
		});
	}

	#resolveCoordinates(allowPersistedFallback = true): { lat: number; lon: number; city?: string } | null {
		if (this.#configLat !== null && this.#configLon !== null) {
			return {
				lat: this.#configLat,
				lon: this.#configLon,
				city: this.#configCity ?? undefined
			};
		}
		const loc = this.#getLocation();
		if (loc && isValidCoord(loc.lat, -90, 90) && isValidCoord(loc.lon, -180, 180)) {
			return {
				lat: loc.lat,
				lon: loc.lon,
				city: loc.city ?? undefined
			};
		}
		if (!allowPersistedFallback) return null;
		// Reuse previously fetched coordinates from unified state file if still available
		const saved = this.#diskStore?.current;
		if (
			saved &&
			isValidCoord(saved.fetchedLat, -90, 90) &&
			isValidCoord(saved.fetchedLon, -180, 180)
		) {
			return {
				lat: saved.fetchedLat,
				lon: saved.fetchedLon,
				city: saved.fetchedCity
			};
		}
		return null;
	}

	#buildMonthUrl(year: number, month: number, coords: { lat: number; lon: number }): string {
		return (
			`https://api.aladhan.com/v1/calendar/${year}/${month}` +
			`?latitude=${encodeURIComponent(String(coords.lat))}` +
			`&longitude=${encodeURIComponent(String(coords.lon))}` +
			`&method=${this.#method}&school=${this.#school}`
		);
	}

	#clearTimer(): void {
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
	}

	#handleTick(): void {
		if (this.#disposed || !this.#started || this.#paused) return;
		const prevDay = formatDmy(new Date(this.#nowMs));
		this.#nowMs = Date.now();
		this.#revision += 1;
		const nextDay = formatDmy(new Date(this.#nowMs));
		if (nextDay !== prevDay) {
			const hasDay = this.#calendarData.some((e) => e?.date?.gregorian?.date === nextDay);
			if (!hasDay) void this.refresh(false);
		}
		this.#rescheduleTick();
	}

	#rescheduleTick(): void {
		this.#clearTimer();
		if (this.#disposed || !this.#started || this.#paused) return;

		const now = new Date();
		const liveSeconds = this.#panelSubscribers > 0;
		const delayMs = liveSeconds
			? Math.max(50, 1000 - now.getMilliseconds())
			: Math.max(200, (60 - now.getSeconds()) * 1000 - now.getMilliseconds());
		this.#timer = setTimeout(() => {
			this.#timer = null;
			this.#handleTick();
		}, delayMs);
	}

	#cancelInFlight(): void {
		if (this.#inFlightAbort) {
			try {
				this.#inFlightAbort.abort();
			} catch {
				// ignore
			}
			this.#inFlightAbort = null;
		}
	}

	async #fetchJson(
		url: string,
		timeoutSec = 8,
		trackAbort = true
	): Promise<AladhanCalendarResponse> {
		const trimmed = String(url ?? '').trim();
		if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
			throw new Error(`Unsupported URL scheme (only http/https allowed): ${trimmed.slice(0, 64)}`);
		}
		if (trackAbort) this.#cancelInFlight();
		const ac = new AbortController();
		if (trackAbort) this.#inFlightAbort = ac;
		let timedOut = false;
		const tid = setTimeout(() => {
			timedOut = true;
			ac.abort();
		}, Math.max(1, timeoutSec) * 1000);
		try {
			const res = await fetch(trimmed, { signal: ac.signal });
			if (!res.ok) {
				throw new Error(`HTTP ${res.status || 'error'}`);
			}
			const buf = await res.arrayBuffer();
			if (buf.byteLength > FETCH_MAX_BYTES) {
				throw new Error(`HTTP response exceeded ${FETCH_MAX_BYTES} bytes`);
			}
			return JSON.parse(new TextDecoder('utf-8').decode(buf)) as AladhanCalendarResponse;
		} catch (err) {
			if (ac.signal.aborted) {
				throw new Error(
					timedOut ? `HTTP request timed out after ${timeoutSec}s` : 'HTTP request cancelled',
					{ cause: err }
				);
			}
			throw err;
		} finally {
			clearTimeout(tid);
			if (trackAbort && this.#inFlightAbort === ac) {
				this.#inFlightAbort = null;
			}
		}
	}

	async #fetchMonthIntoCache(
		year: number,
		month: number,
		coords: { lat: number; lon: number; city?: string }
	): Promise<void> {
		const reqSig = `${this.#method}:${this.#school}:${coords.lat.toFixed(3)}:${coords.lon.toFixed(3)}`;
		const url = this.#buildMonthUrl(year, month, coords);
		const json = await this.#fetchJson(url, 8, false);
		if (this.#disposed) return;
		const curCoords = this.#resolveCoordinates();
		const curSig = curCoords
			? `${this.#method}:${this.#school}:${curCoords.lat.toFixed(3)}:${curCoords.lon.toFixed(3)}`
			: '';
		if (curSig !== reqSig) return;
		if (json?.code !== 200 || !Array.isArray(json.data) || json.data.length === 0) return;

		this.#calendarData = mergeCalendarEntries(this.#calendarData, json.data);
		this.#revision += 1;
		this.#persist();
	}

	async refresh(manual = false): Promise<void> {
		if (this.#disposed) return;

		const sess = this.#getSession();
		if (!manual && (sess?.locked || sess?.dpmsOff)) return;

		let coords = this.#resolveCoordinates();
		if (!coords) {
			const loc = this.#getLocation();
			if (loc) {
				try {
					await loc.refresh();
					if (this.#disposed) return;
					coords = this.#resolveCoordinates();
				} catch {
					// continue to unconfigured handling
				}
			}
		}

		if (!coords) {
			this.status = this.current.available ? 'ready' : 'unconfigured';
			this.errorMessage =
				'Location unavailable. Enable the location provider or configure lat/lon in config.kdl.';
			return;
		}

		if (this.refreshing) {
			if (!manual) return;
			this.#cancelInFlight();
		}

		const seq = ++this.#refreshSeq;
		const method = this.#method;
		const school = this.#school;
		if (manual) this.#requestedMonths.clear();

		this.refreshing = true;
		this.errorMessage = null;
		if (!this.current.available) this.status = 'loading';

		const now = new Date();
		const year = now.getFullYear();
		const month = now.getMonth() + 1;
		const url = this.#buildMonthUrl(year, month, coords);

		// Also pre-fetch next Gregorian month if today is within 6 days of month-end
		const plusSix = new Date(year, now.getMonth(), now.getDate() + 6);
		const needsNextMonth = plusSix.getMonth() !== now.getMonth();
		const nextMonthUrl = needsNextMonth
			? this.#buildMonthUrl(plusSix.getFullYear(), plusSix.getMonth() + 1, coords)
			: null;

		try {
			const json = await this.#fetchJson(url, 8, true);
			if (this.#disposed || seq !== this.#refreshSeq) return;
			if (json?.code !== 200 || !Array.isArray(json.data) || json.data.length === 0) {
				throw new Error('Aladhan returned an empty prayer schedule');
			}

			let combined: AladhanDayRecord[] = json.data;
			this.#requestedMonths.add(`${year}-${String(month).padStart(2, '0')}`);

			if (nextMonthUrl) {
				try {
					const nextJson = await this.#fetchJson(nextMonthUrl, 8, false);
					if (
						!this.#disposed &&
						seq === this.#refreshSeq &&
						nextJson?.code === 200 &&
						Array.isArray(nextJson.data)
					) {
						combined = mergeCalendarEntries(combined, nextJson.data);
						this.#requestedMonths.add(
							`${plusSix.getFullYear()}-${String(plusSix.getMonth() + 1).padStart(2, '0')}`
						);
					}
				} catch {
					// Current month succeeded; ignore optional next-month prefetch failure
				}
			}

			if (this.#disposed || seq !== this.#refreshSeq) return;

			const baseData = this.#invalidateOnRefresh ? [] : this.#calendarData;
			this.#invalidateOnRefresh = false;
			this.#calendarData = mergeCalendarEntries(baseData, combined);
			this.#fetchedLat = coords.lat;
			this.#fetchedLon = coords.lon;
			this.#fetchedMethod = method;
			this.#fetchedSchool = school;
			this.#locationLabel =
				coords.city ||
				String(
					json.data[0]?.meta?.timezone ?? `${coords.lat.toFixed(2)}, ${coords.lon.toFixed(2)}`
				).replace(/_/g, ' ');
			this.#nowMs = Date.now();
			this.status = 'ready';
			this.errorMessage = null;
			this.#revision += 1;
			this.#persist({
				fetchedLat: coords.lat,
				fetchedLon: coords.lon,
				fetchedCity: this.#locationLabel,
				fetchedMethod: method,
				fetchedSchool: school,
				fetchedAtMs: Date.now()
			});
		} catch (err) {
			if (this.#disposed || seq !== this.#refreshSeq) return;
			const msg = err instanceof Error ? err.message : 'Unable to fetch prayer schedule';
			if (/cancelled/i.test(msg)) return;
			this.errorMessage = msg;
			this.status = this.current.available ? 'ready' : 'error';
		} finally {
			if (seq === this.#refreshSeq) {
				this.refreshing = false;
			}
		}
	}
}

let sharedStore: PrayerAppletStore | null = null;

export function getPrayerStore(): PrayerAppletStore {
	if (!sharedStore) {
		sharedStore = new PrayerAppletStore();
	}
	return sharedStore;
}

export function disposePrayerStore(): void {
	sharedStore?.dispose();
	sharedStore = null;
}
