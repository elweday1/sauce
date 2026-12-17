/**
 * Dash Clock Tools, World Clocks & Wellbeing Service (`src/modules/dash/dash-tools.svelte.ts`).
 * Zero background ticks when paused/idle; single completion alarm + UI tick only while active.
 */

import { createSubscriber } from 'svelte/reactivity';
import { apps, settings } from '#sys/desktop';
import { exec } from '#sys/process';
import { getStateDir, JsonStore } from '#sys/storage';
import type { EventHandle, ModuleContext } from '#host';
import type { BatteryContract, CalendarContract, MediaContract, NotificationsContract, SessionContract } from './deps.types.ts';

export interface ActivityPayload extends Record<string, unknown> {
	readonly id?: string; readonly priority?: number; readonly icon?: string; readonly text: string; readonly subtext?: string;
	readonly tone?: 'accent' | 'danger' | 'warn' | 'good' | 'neutral'; readonly progress?: number; readonly pulse?: boolean;
	readonly onClick?: () => void; readonly onStop?: () => void;
}
export interface LiveActivityItem { readonly id: string; readonly handle: EventHandle<ActivityPayload>; readonly data: Readonly<ActivityPayload>; }
export type TimerKind = 'timer' | 'pomodoro';
export type PomodoroPhase = 'focus' | 'break';
export type WellbeingReminderKind = 'eyesight' | 'movement' | 'daily-limit';
export interface WorldClockEntry { id: string; label: string; tz: string; lat?: number; lon?: number; country?: string; }
export interface WorldClockDisplay {
	id: string; label: string; tz: string; lat?: number; lon?: number; country?: string;
	timeText: string; offsetText: string;
	dayDeltaText: '' | 'Tomorrow' | 'Yesterday'; hourNum: number; isDaytime: boolean;
}
export interface StopwatchLap { lapNumber: number; totalMs: number; splitMs: number; totalText: string; splitText: string; }
export interface WellbeingReminder { kind: WellbeingReminderKind; title: string; body: string; triggeredAtMs: number; }
export interface DashConfig {
	format24h: boolean; hasExplicitFormat24h: boolean; showSeconds: boolean; tabs: string[]; externalTabs: string[];
	worldClocks: WorldClockEntry[]; wellbeingEnabled: boolean; dailyLimitMinutes: number; dailyLimitEnabled: boolean;
	eyesightIntervalMin: number; movementIntervalMin: number;
}

const BUILTIN_TABS = new Set(['today', 'calendar', 'focus', 'world', 'overview', 'clock-tools', 'timer', 'stopwatch', 'wellbeing']);
export const WORLD_CLOCK_PRESETS: readonly WorldClockEntry[] = [
	{ id: 'london', label: 'London', tz: 'Europe/London', lat: 51.507, lon: -0.128, country: 'United Kingdom' },
	{ id: 'new-york', label: 'New York', tz: 'America/New_York', lat: 40.713, lon: -74.006, country: 'United States' },
	{ id: 'tokyo', label: 'Tokyo', tz: 'Asia/Tokyo', lat: 35.676, lon: 139.65, country: 'Japan' },
	{ id: 'cairo', label: 'Cairo', tz: 'Africa/Cairo', lat: 30.044, lon: 31.236, country: 'Egypt' },
	{ id: 'paris', label: 'Paris', tz: 'Europe/Paris', lat: 48.857, lon: 2.352, country: 'France' },
	{ id: 'berlin', label: 'Berlin', tz: 'Europe/Berlin', lat: 52.52, lon: 13.405, country: 'Germany' },
	{ id: 'dubai', label: 'Dubai', tz: 'Asia/Dubai', lat: 25.205, lon: 55.271, country: 'UAE' },
	{ id: 'riyadh', label: 'Riyadh', tz: 'Asia/Riyadh', lat: 24.714, lon: 46.675, country: 'Saudi Arabia' },
	{ id: 'san-francisco', label: 'San Francisco', tz: 'America/Los_Angeles', lat: 37.775, lon: -122.419, country: 'United States' },
	{ id: 'chicago', label: 'Chicago', tz: 'America/Chicago', lat: 41.878, lon: -87.63, country: 'United States' },
	{ id: 'toronto', label: 'Toronto', tz: 'America/Toronto', lat: 43.653, lon: -79.383, country: 'Canada' },
	{ id: 'sao-paulo', label: 'Sao Paulo', tz: 'America/Sao_Paulo', lat: -23.551, lon: -46.633, country: 'Brazil' },
	{ id: 'istanbul', label: 'Istanbul', tz: 'Europe/Istanbul', lat: 41.008, lon: 28.978, country: 'Turkey' },
	{ id: 'mumbai', label: 'Mumbai', tz: 'Asia/Kolkata', lat: 19.076, lon: 72.878, country: 'India' },
	{ id: 'singapore', label: 'Singapore', tz: 'Asia/Singapore', lat: 1.352, lon: 103.82, country: 'Singapore' },
	{ id: 'seoul', label: 'Seoul', tz: 'Asia/Seoul', lat: 37.567, lon: 126.978, country: 'South Korea' },
	{ id: 'sydney', label: 'Sydney', tz: 'Australia/Sydney', lat: -33.869, lon: 151.209, country: 'Australia' },
	{ id: 'utc', label: 'UTC', tz: 'UTC' }
];
const PRESET_BY_TZ = new Map<string, WorldClockEntry>(WORLD_CLOCK_PRESETS.map((p) => [p.tz.toLowerCase(), p]));
const DEFAULT_CLOCKS: WorldClockEntry[] = [
	{ id: 'london', label: 'London', tz: 'Europe/London', lat: 51.507, lon: -0.128, country: 'United Kingdom' },
	{ id: 'new-york', label: 'New York', tz: 'America/New_York', lat: 40.713, lon: -74.006, country: 'United States' },
	{ id: 'tokyo', label: 'Tokyo', tz: 'Asia/Tokyo', lat: 35.676, lon: 139.65, country: 'Japan' },
	{ id: 'cairo', label: 'Cairo', tz: 'Africa/Cairo', lat: 30.044, lon: 31.236, country: 'Egypt' }
];

const cloneClocks = (list: readonly WorldClockEntry[]): WorldClockEntry[] => list.map((w) => ({ ...w }));
const deriveLabel = (tz: string): string => (tz.split('/').pop() || tz).replace(/_/g, ' ');
const clampInt = (raw: unknown, min: number, max: number, fb: number): number =>
	Number.isFinite(Number(raw)) ? Math.max(min, Math.min(max, Math.round(Number(raw)))) : fb;
const readBool = (a: unknown, b: unknown): boolean | undefined => (typeof a === 'boolean' ? a : typeof b === 'boolean' ? b : undefined);
const toStringList = (raw: unknown): string[] =>
	typeof raw === 'string' ? (raw.trim() ? [raw.trim()] : [])
		: Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : [];

export function isValidTimezone(tz: string): boolean {
	if (!tz || typeof tz !== 'string' || !tz.trim()) return false;
	try { new Intl.DateTimeFormat(undefined, { timeZone: tz.trim() }).format(new Date()); return true; } catch { return false; }
}

function parseWorldClockList(raw: unknown): WorldClockEntry[] {
	const out: WorldClockEntry[] = [], seen = new Set<string>();
	for (const tz of toStringList(raw)) {
		if (!isValidTimezone(tz) || seen.has(tz)) continue;
		seen.add(tz); out.push({ id: tz.toLowerCase(), label: deriveLabel(tz), tz });
	}
	return out.length > 0 ? out : cloneClocks(DEFAULT_CLOCKS);
}

const gnomeClockFmt = (() => {
	const sub = createSubscriber((update) => settings.watch('org.gnome.desktop.interface', 'clock-format', () => update()));
	return { get current(): string { sub(); const v = settings.get('org.gnome.desktop.interface', 'clock-format'); return typeof v === 'string' && v ? v : '24h'; } };
})();

export function parseDashConfig(rawInput: Record<string, unknown> = {}): DashConfig {
	const raw = rawInput ?? {}, rawTabs = toStringList(raw.tabs), rawExt = toStringList(raw.externalTabs ?? raw['external-tabs']);
	const explicit24h = readBool(raw.format24h, raw['format-24h']);
	return {
		format24h: explicit24h ?? gnomeClockFmt.current !== '12h',
		hasExplicitFormat24h: explicit24h !== undefined,
		showSeconds: readBool(raw.showSeconds, raw['show-seconds']) ?? false,
		tabs: rawTabs.length > 0 ? rawTabs : ['today', 'calendar', 'focus', 'world'],
		externalTabs: [...new Set([...rawTabs, ...rawExt].filter((id) => !BUILTIN_TABS.has(id)))],
		worldClocks: parseWorldClockList(raw.worldClocks ?? raw['world-clocks']),
		wellbeingEnabled: readBool(raw.wellbeingEnabled, raw['wellbeing-enabled']) ?? false,
		dailyLimitMinutes: clampInt(raw.dailyLimitMinutes ?? raw['daily-limit-minutes'], 30, 1440, 480),
		dailyLimitEnabled: readBool(raw.dailyLimitEnabled, raw['daily-limit-enabled']) ?? false,
		eyesightIntervalMin: clampInt(raw.eyesightIntervalMin ?? raw['eyesight-interval-min'], 5, 120, 20),
		movementIntervalMin: clampInt(raw.movementIntervalMin ?? raw['movement-interval-min'], 15, 240, 60)
	};
}

/** Pure `children(config)` resolver returning configured external tab submodule IDs. */
export const resolveDashChildren = (rawConfig: Record<string, unknown> = {}): readonly string[] => parseDashConfig(rawConfig).externalTabs;

export function formatMmSs(totalSec: number): string {
	const s = Math.max(0, Math.ceil(totalSec)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), rem = s % 60;
	return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatStopwatch(ms: number): string {
	const tenths = Math.max(0, Math.floor(ms / 100)), totalSec = Math.floor(tenths / 10), min = Math.floor(totalSec / 60), hrs = Math.floor(min / 60);
	const tail = `${String(min % 60).padStart(2, '0')}:${String(totalSec % 60).padStart(2, '0')}.${tenths % 10}`;
	return hrs > 0 ? `${hrs}:${tail}` : `${String(min).padStart(2, '0')}:${String(totalSec % 60).padStart(2, '0')}.${tenths % 10}`;
}

export function formatScreenTime(minutes: number): string {
	const m = Math.max(0, Math.round(minutes)), h = Math.floor(m / 60), rem = m % 60;
	return h === 0 ? `${rem}m` : rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

function getTzParts(date: Date, tz?: string): { year: number; month: number; day: number; hour: number; minute: number } {
	const fmt = new Intl.DateTimeFormat('en-CA', { ...(tz ? { timeZone: tz } : {}), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
	const p: Record<string, number> = {};
	for (const part of fmt.formatToParts(date)) if (part.type !== 'literal') p[part.type] = Number(part.value);
	return { year: p.year ?? date.getFullYear(), month: p.month ?? date.getMonth() + 1, day: p.day ?? date.getDate(), hour: (p.hour ?? date.getHours()) % 24, minute: p.minute ?? date.getMinutes() };
}

export function formatWorldClock(entry: WorldClockEntry, now: Date = new Date(), format24h = true): WorldClockDisplay {
	let timeText = '--:--', offsetText = '', dayDeltaText: '' | 'Tomorrow' | 'Yesterday' = '', hourNum = 0, isDaytime = false;
	try {
		timeText = new Intl.DateTimeFormat(undefined, { timeZone: entry.tz, hour: '2-digit', minute: '2-digit', hour12: !format24h }).format(now);
		const local = getTzParts(now), remote = getTzParts(now, entry.tz);
		hourNum = remote.hour; isDaytime = hourNum >= 6 && hourNum < 18;
		const diffMin = Math.floor((Date.UTC(remote.year, remote.month - 1, remote.day, remote.hour, remote.minute) - Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)) / 60_000);
		if (diffMin === 0) offsetText = 'Local';
		else { const abs = Math.abs(diffMin); offsetText = `${diffMin > 0 ? '+' : '-'}${Math.floor(abs / 60)}h${abs % 60 > 0 ? `${abs % 60}m` : ''}`; }
		const dayDiff = Math.round((Date.UTC(remote.year, remote.month - 1, remote.day) - Date.UTC(local.year, local.month - 1, local.day)) / 86_400_000);
		dayDeltaText = dayDiff > 0 ? 'Tomorrow' : dayDiff < 0 ? 'Yesterday' : '';
	} catch { /* fallback to default timeText */ }
	return {
		id: entry.id,
		label: entry.label,
		tz: entry.tz,
		...(entry.lat !== undefined ? { lat: entry.lat } : {}),
		...(entry.lon !== undefined ? { lon: entry.lon } : {}),
		...(entry.country ? { country: entry.country } : {}),
		timeText,
		offsetText,
		dayDeltaText,
		hourNum,
		isDaytime
	};
}

export function isSafeMeetingUrl(url: string | undefined): url is string {
	if (!url || typeof url !== 'string') return false;
	const trimmed = url.trim();
	if (!/^https?:\/\/[^\s]+$/i.test(trimmed)) return false;
	try { const u = new URL(trimmed); return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.hostname); } catch { return false; }
}

export async function openMeetingUrl(url: string): Promise<boolean> {
	if (!isSafeMeetingUrl(url)) return false;
	const clean = url.trim();
	try { if (await apps.openUri(clean)) return true; } catch { /* fall back */ }
	try { return (await exec(['xdg-open', clean])).ok; } catch { return false; }
}

const localDateKey = (d = new Date()): string =>
	`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

interface PersistedDashData { worldClocks?: WorldClockEntry[] | null; dailyMinutes: Record<string, number>; dailyLimitEnabled?: boolean; dailyLimitMinutes?: number; eyesightEnabled?: boolean; movementEnabled?: boolean; }
interface TimerHandle { cancel(): void; }
const scheduleTimer = (repeat: boolean, ms: number, cb: () => void): TimerHandle => {
	const t = (repeat ? setInterval : setTimeout)(cb, Math.max(repeat ? 16 : 10, Math.round(ms)));
	return { cancel: () => (repeat ? clearInterval : clearTimeout)(t) };
};

function pickExtremeLap(laps: readonly StopwatchLap[], fastest: boolean): number | null {
	if (laps.length < 2) return null;
	let chosen = laps[0], minSplit = chosen.splitMs, maxSplit = chosen.splitMs;
	for (let i = 1; i < laps.length; i++) {
		const lap = laps[i];
		if (lap.splitMs < minSplit) minSplit = lap.splitMs;
		if (lap.splitMs > maxSplit) maxSplit = lap.splitMs;
		if (fastest ? lap.splitMs < chosen.splitMs : lap.splitMs > chosen.splitMs) chosen = lap;
	}
	return minSplit === maxSplit ? null : chosen.lapNumber;
}

export class DashToolsService {
	config = $state<DashConfig>({
		format24h: true, hasExplicitFormat24h: false, showSeconds: false, tabs: ['today', 'calendar', 'focus', 'world'], externalTabs: [],
		worldClocks: cloneClocks(DEFAULT_CLOCKS), wellbeingEnabled: false, dailyLimitMinutes: 480, dailyLimitEnabled: false, eyesightIntervalMin: 20, movementIntervalMin: 60
	});
	#format24hOverride = $state<boolean | null>(null);
	format24h = $derived(this.#format24hOverride ?? (this.config.hasExplicitFormat24h ? this.config.format24h : gnomeClockFmt.current !== '12h'));
	activeTab = $state<string>('today');
	panelOpen = $state(false);
	activities = $state.raw<LiveActivityItem[]>([]);
	readonly primaryActivity = $derived<LiveActivityItem | null>(this.activities[0] ?? null);
	#activityMap = new Map<string, LiveActivityItem>();

	timerKind = $state<TimerKind>('timer');
	pomodoroPhase = $state<PomodoroPhase>('focus');
	timerLabel = $state('Timer');
	timerTotalSec = $state(15 * 60);
	timerRemainingSec = $state(15 * 60);
	timerRunning = $state(false);
	timerDeadlineMs = $state<number | null>(null);
	pomodoroCycles = $state(0);
	pomodoroFocusSec = $state(25 * 60);
	pomodoroBreakSec = $state(5 * 60);

	swElapsedMs = $state(0);
	swRunning = $state(false);
	swLaps = $state.raw<StopwatchLap[]>([]);
	worldClocks = $state.raw<WorldClockEntry[]>(cloneClocks(DEFAULT_CLOCKS));
	todayKey = $state<string>(localDateKey());
	activeMinutesToday = $state(0);
	dailyLimitEnabled = $state(false);
	dailyLimitMinutes = $state(480);
	eyesightEnabled = $state(true);
	movementEnabled = $state(true);
	activeReminder = $state<WellbeingReminder | null>(null);

	ctx = $state.raw<ModuleContext<Record<string, unknown>> | null>(null);
	calendar = $state.raw<CalendarContract | null>(null);
	notifications = $state.raw<NotificationsContract | null>(null);
	session = $state.raw<SessionContract | null>(null);
	battery = $state.raw<BatteryContract | null>(null);
	media = $state.raw<MediaContract | null>(null);

	#deadlineHandle: TimerHandle | null = null;
	#timerUiHandle: TimerHandle | null = null;
	#swHandle: TimerHandle | null = null;
	#wellbeingHandle: TimerHandle | null = null;
	#resumeUnsub: (() => void) | null = null;
	#store: JsonStore<PersistedDashData> | null = null;
	#swCadenceMs = 0; #swStartMs = 0; #swBaseMs = 0; #swLastLapMs = 0; #swLapSeq = 0;
	#minsSinceEyesight = 0; #minsSinceMovement = 0; #snoozedUntilMs = 0; #dailyLimitNotifiedDay = '';

	timerProgress = $derived(this.timerTotalSec > 0 ? Math.max(0, Math.min(1, 1 - this.timerRemainingSec / this.timerTotalSec)) : 0);
	wellbeingProgress = $derived(this.dailyLimitMinutes > 0 ? Math.max(0, Math.min(1, this.activeMinutesToday / this.dailyLimitMinutes)) : 0);
	dailyLimitExceeded = $derived(this.dailyLimitEnabled && this.activeMinutesToday >= this.dailyLimitMinutes);
	fastestLapNumber = $derived.by<number | null>(() => pickExtremeLap(this.swLaps, true));
	slowestLapNumber = $derived.by<number | null>(() => pickExtremeLap(this.swLaps, false));
	barBadgeText = $derived.by(() => {
		if (this.timerRunning && this.timerDeadlineMs) return `${this.timerKind === 'pomodoro' ? (this.pomodoroPhase === 'focus' ? 'Focus' : 'Break') : 'Timer'} ${formatMmSs(this.timerRemainingSec)}`;
		return this.swRunning ? `SW ${formatMmSs(Math.floor(this.swElapsedMs / 1000))}` : '';
	});

	#ensureStore(): JsonStore<PersistedDashData> {
		return (this.#store ??= new JsonStore<PersistedDashData>({
			path: `${getStateDir('shell')}/dash_wellbeing.json`,
			defaults: { worldClocks: null, dailyMinutes: {} },
			debounceMs: 250
		}));
	}
	#isDpmsOrSuspended(): boolean { return Boolean(this.session?.dpmsOff || this.session?.suspended); }

	configure(rawConfig: Record<string, unknown>, ctx: ModuleContext<Record<string, unknown>>, deps: { calendar?: CalendarContract | null; notifications?: NotificationsContract | null; session?: SessionContract | null; battery?: BatteryContract | null; media?: MediaContract | null } = {}): void {
		this.#resumeUnsub?.();
		this.#resumeUnsub = null;
		const parsed = parseDashConfig(rawConfig);
		this.config = parsed; this.#format24hOverride = null; this.ctx = ctx;
		this.calendar = deps.calendar ?? null; this.notifications = deps.notifications ?? null;
		this.session = deps.session ?? null; this.battery = deps.battery ?? null; this.media = deps.media ?? null;
		this.#resumeUnsub = this.session?.onResume?.(() => this.syncPowerState()) ?? null;
		const persisted = this.#ensureStore().current;
		this.worldClocks = Array.isArray(persisted?.worldClocks) ? cloneClocks(persisted.worldClocks) : cloneClocks(parsed.worldClocks);
		this.todayKey = localDateKey();
		this.activeMinutesToday = Math.max(0, Number(persisted?.dailyMinutes?.[this.todayKey] ?? 0));
		this.dailyLimitEnabled = persisted?.dailyLimitEnabled ?? parsed.dailyLimitEnabled;
		this.dailyLimitMinutes = persisted?.dailyLimitMinutes ?? parsed.dailyLimitMinutes;
		this.eyesightEnabled = persisted?.eyesightEnabled ?? false;
		this.movementEnabled = persisted?.movementEnabled ?? false;
		if (parsed.wellbeingEnabled) this.#startWellbeingHeartbeat(); else this.#stopWellbeingHeartbeat();
	}

	teardown(): void {
		this.#resumeUnsub?.();
		this.#resumeUnsub = null;
		this.#stopTimerHandles(); this.#stopSwTick(); this.#stopWellbeingHeartbeat();
		this.timerRunning = this.swRunning = this.panelOpen = false;
		this.timerDeadlineMs = this.activeReminder = this.#format24hOverride = null;
		this.ctx = this.calendar = this.notifications = this.session = this.battery = this.media = null;
		this.#store?.destroy(); this.#store = null;
	}

	#persist(): void {
		const store = this.#ensureStore();
		const pruned: Record<string, number> = { ...(store.current?.dailyMinutes ?? {}), [this.todayKey]: this.activeMinutesToday };
		const keys = Object.keys(pruned).sort();
		while (keys.length > 7) delete pruned[keys.shift()!];
		store.set({ worldClocks: cloneClocks(this.worldClocks), dailyMinutes: pruned, dailyLimitEnabled: this.dailyLimitEnabled, dailyLimitMinutes: this.dailyLimitMinutes, eyesightEnabled: this.eyesightEnabled, movementEnabled: this.movementEnabled });
	}

	toggleFormat24h(): boolean { return (this.#format24hOverride = !this.format24h); }

	setPanelOpen(open: boolean): void {
		this.panelOpen = open;
		if (open && this.timerRunning && this.timerDeadlineMs) this.timerRemainingSec = Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000);
		if (open && this.swRunning) this.swElapsedMs = this.#swBaseMs + (Date.now() - this.#swStartMs);
		this.#reconcileTimerUiTick(); this.#reconcileStopwatchTick();
	}

	bindActivityHandle(ev: EventHandle<ActivityPayload>): void {
		const id = (typeof ev.data.id === 'string' && ev.data.id.trim()) || ev.id;
		const sync = () => { this.activities = [...this.#activityMap.values()].sort((a, b) => (b.data.priority ?? 50) - (a.data.priority ?? 50)); };
		this.#activityMap.set(id, { id, handle: ev, data: { ...ev.data } }); sync();
		ev.onUpdate((data) => { if (this.#activityMap.get(id)?.handle === ev) { this.#activityMap.set(id, { id, handle: ev, data: { ...data } }); sync(); } });
		ev.onDispose(() => { if (this.#activityMap.get(id)?.handle === ev) { this.#activityMap.delete(id); sync(); } });
	}
	clearActivities(): void { this.#activityMap.clear(); this.activities = []; }
	stopActivity(item: LiveActivityItem): void { try { item.data.onStop?.(); } catch { /* ignore */ } if (!item.handle.disposed) item.handle.dispose('stopped-by-user'); }
	syncPowerState(): void { this.#reconcileTimerUiTick(); this.#reconcileStopwatchTick(); }

	#stopTimerHandles(): void { this.#deadlineHandle?.cancel(); this.#deadlineHandle = null; this.#timerUiHandle?.cancel(); this.#timerUiHandle = null; }
	#reconcileTimerUiTick(): void {
		if (!this.timerRunning || this.#isDpmsOrSuspended()) { this.#timerUiHandle?.cancel(); this.#timerUiHandle = null; return; }
		if (!this.#timerUiHandle) this.#timerUiHandle = scheduleTimer(true, 1000, () => {
			if (!this.timerRunning || !this.timerDeadlineMs) { this.#timerUiHandle?.cancel(); this.#timerUiHandle = null; return; }
			const rem = Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000);
			this.timerRemainingSec = rem;
			if (rem <= 0) this.#completeTimer();
		});
	}

	startTimerSec(seconds: number, label = 'Timer', kind: TimerKind = 'timer'): void {
		const sec = Math.max(1, Math.round(seconds));
		this.timerKind = kind; this.timerLabel = label; this.timerTotalSec = this.timerRemainingSec = sec; this.resumeTimer();
	}
	startTimer(minutes: number, label = 'Timer', kind: TimerKind = 'timer'): void { this.startTimerSec(Math.max(10, Math.round(minutes * 60)), label, kind); }
	startPomodoro(phase: PomodoroPhase = 'focus'): void {
		this.pomodoroPhase = phase;
		this.startTimerSec(phase === 'focus' ? this.pomodoroFocusSec : this.pomodoroBreakSec, phase === 'focus' ? 'Focus' : 'Break', 'pomodoro');
	}
	setPomodoroDurations(focusMin: number, breakMin: number): void {
		this.pomodoroFocusSec = clampInt(focusMin, 1, 180, 25) * 60; this.pomodoroBreakSec = clampInt(breakMin, 1, 60, 5) * 60;
		if (this.timerKind === 'pomodoro' && !this.timerRunning) this.timerTotalSec = this.timerRemainingSec = this.pomodoroPhase === 'focus' ? this.pomodoroFocusSec : this.pomodoroBreakSec;
	}
	resumeTimer(): void {
		if (this.timerRemainingSec <= 0) this.timerRemainingSec = this.timerTotalSec;
		const remMs = Math.max(10, Math.round(this.timerRemainingSec * 1000));
		this.timerDeadlineMs = Date.now() + remMs; this.timerRunning = true;
		this.#deadlineHandle?.cancel();
		this.#deadlineHandle = scheduleTimer(false, remMs, () => { this.#deadlineHandle = null; this.#completeTimer(); });
		this.#reconcileTimerUiTick();
	}
	pauseTimer(): void {
		if (!this.timerRunning) return;
		this.#stopTimerHandles();
		if (this.timerDeadlineMs) this.timerRemainingSec = Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000);
		this.timerDeadlineMs = null; this.timerRunning = false;
	}
	toggleTimer(): void { if (this.timerRunning) this.pauseTimer(); else this.resumeTimer(); }
	resetTimer(): void { this.#stopTimerHandles(); this.timerRunning = false; this.timerDeadlineMs = null; this.timerRemainingSec = this.timerTotalSec; }

	#completeTimer(): void {
		if (!this.timerRunning) return;
		this.#stopTimerHandles(); this.timerRunning = false; this.timerDeadlineMs = null; this.timerRemainingSec = 0;
		const label = this.timerLabel, kind = this.timerKind;
		let title = 'Timer Done', body = `${label} finished`;
		if (kind === 'pomodoro') {
			const wasFocus = this.pomodoroPhase === 'focus';
			if (wasFocus) this.pomodoroCycles += 1;
			this.pomodoroPhase = wasFocus ? 'break' : 'focus';
			const nextSec = wasFocus ? this.pomodoroBreakSec : this.pomodoroFocusSec;
			this.timerTotalSec = this.timerRemainingSec = nextSec;
			this.timerLabel = wasFocus ? 'Break' : 'Focus';
			title = wasFocus ? 'Focus Session Complete' : 'Break Finished';
			body = wasFocus ? `Time for a ${Math.round(nextSec / 60)}-minute break` : `Ready for your next ${Math.round(nextSec / 60)}-minute focus block`;
		}
		this.ctx?.emit('dash:timer-done', { label, kind, title, body });
		this.ctx?.emit('toast', { id: 'dash-timer', level: 'info', title, body });
	}

	#stopSwTick(): void { this.#swHandle?.cancel(); this.#swHandle = null; this.#swCadenceMs = 0; }
	#reconcileStopwatchTick(): void {
		if (!this.swRunning || this.#isDpmsOrSuspended()) { this.#stopSwTick(); return; }
		const desiredMs = this.panelOpen ? 100 : 1000;
		if (this.#swHandle && this.#swCadenceMs === desiredMs) return;
		this.#stopSwTick(); this.#swCadenceMs = desiredMs;
		this.#swHandle = scheduleTimer(true, desiredMs, () => {
			if (!this.swRunning) { this.#stopSwTick(); return; }
			this.swElapsedMs = this.#swBaseMs + (Date.now() - this.#swStartMs);
		});
	}
	startStopwatch(): void { if (!this.swRunning) { this.#swStartMs = Date.now(); this.swRunning = true; this.#reconcileStopwatchTick(); } }
	pauseStopwatch(): void { if (!this.swRunning) return; this.#stopSwTick(); this.swElapsedMs = this.#swBaseMs = this.#swBaseMs + (Date.now() - this.#swStartMs); this.swRunning = false; }
	toggleStopwatch(): void { if (this.swRunning) this.pauseStopwatch(); else this.startStopwatch(); }
	lapStopwatch(): void {
		const elapsed = this.swRunning ? this.#swBaseMs + (Date.now() - this.#swStartMs) : this.swElapsedMs;
		if (elapsed <= 0) return;
		this.swElapsedMs = elapsed;
		const splitMs = Math.max(0, elapsed - this.#swLastLapMs); this.#swLastLapMs = elapsed;
		this.swLaps = [{ lapNumber: ++this.#swLapSeq, totalMs: elapsed, splitMs, totalText: formatStopwatch(elapsed), splitText: `+${formatStopwatch(splitMs)}` }, ...this.swLaps].slice(0, 50);
	}
	resetStopwatch(): void { this.#stopSwTick(); this.swRunning = false; this.#swBaseMs = this.#swLastLapMs = this.#swLapSeq = this.swElapsedMs = 0; this.swLaps = []; }

	addWorldClock(
		entry: string | { id?: string; label?: string; tz: string; lat?: number; lon?: number; country?: string },
		label?: string
	): boolean {
		const cleanTz = (typeof entry === 'string' ? entry : entry?.tz ?? '').trim();
		if (!cleanTz || !isValidTimezone(cleanTz)) return false;
		const customLabel = typeof entry === 'object' ? entry.label : label;
		const resolvedLabel = customLabel?.trim() || deriveLabel(cleanTz);
		const id = (typeof entry === 'object' && entry.id?.trim()) || cleanTz.toLowerCase();
		if (
			this.worldClocks.some(
				(w) => w.id === id || (w.tz === cleanTz && w.label.toLowerCase() === resolvedLabel.toLowerCase())
			)
		) {
			return false;
		}
		const preset = PRESET_BY_TZ.get(cleanTz.toLowerCase());
		const lat = typeof entry === 'object' && typeof entry.lat === 'number' ? entry.lat : preset?.lat;
		const lon = typeof entry === 'object' && typeof entry.lon === 'number' ? entry.lon : preset?.lon;
		const country = (typeof entry === 'object' && entry.country?.trim()) || preset?.country;
		this.worldClocks = [
			...this.worldClocks,
			{
				id,
				label: resolvedLabel,
				tz: cleanTz,
				...(lat !== undefined ? { lat } : {}),
				...(lon !== undefined ? { lon } : {}),
				...(country ? { country } : {})
			}
		];
		this.#persist(); return true;
	}
	removeWorldClock(id: string): boolean {
		const next = this.worldClocks.filter((w) => w.id !== id && w.tz !== id);
		if (next.length === this.worldClocks.length) return false;
		this.worldClocks = next; this.#persist(); return true;
	}
	moveWorldClock(id: string, delta: number): boolean {
		const fromIdx = this.worldClocks.findIndex((w) => w.id === id || w.tz === id);
		const toIdx = fromIdx < 0 ? -1 : Math.max(0, Math.min(this.worldClocks.length - 1, fromIdx + Math.trunc(delta)));
		if (fromIdx < 0 || fromIdx === toIdx) return false;
		const next = [...this.worldClocks], [moved] = next.splice(fromIdx, 1); next.splice(toIdx, 0, moved);
		this.worldClocks = next; this.#persist(); return true;
	}
	getWorldClockDisplays(now: Date = new Date()): WorldClockDisplay[] { return this.worldClocks.map((e) => formatWorldClock(e, now, this.format24h)); }

	#startWellbeingHeartbeat(): void { this.#stopWellbeingHeartbeat(); this.#wellbeingHandle = scheduleTimer(true, 60_000, () => this.#tickWellbeingMinute()); }
	#stopWellbeingHeartbeat(): void { this.#wellbeingHandle?.cancel(); this.#wellbeingHandle = null; }
	#tickWellbeingMinute(): void {
		const today = localDateKey();
		if (today !== this.todayKey) { this.todayKey = today; this.activeMinutesToday = this.#minsSinceEyesight = this.#minsSinceMovement = 0; this.#dailyLimitNotifiedDay = ''; }
		if (this.session?.locked || this.#isDpmsOrSuspended()) { this.#minsSinceEyesight = this.#minsSinceMovement = 0; return; }
		this.activeMinutesToday += 1; this.#minsSinceEyesight += 1; this.#minsSinceMovement += 1; this.#persist();
		if (Date.now() < this.#snoozedUntilMs) return;
		if (this.dailyLimitEnabled && this.activeMinutesToday >= this.dailyLimitMinutes && this.#dailyLimitNotifiedDay !== today) {
			this.#dailyLimitNotifiedDay = today;
			this.#triggerReminder('daily-limit', 'Daily Screen Time Limit Reached', `You have been active for ${formatScreenTime(this.activeMinutesToday)} today.`);
		} else if (this.movementEnabled && this.#minsSinceMovement >= this.config.movementIntervalMin) {
			this.#minsSinceMovement = 0;
			this.#triggerReminder('movement', 'Movement Break', `Active for ${this.config.movementIntervalMin} min — stand up and stretch for a minute.`);
		} else if (this.eyesightEnabled && this.#minsSinceEyesight >= this.config.eyesightIntervalMin) {
			this.#minsSinceEyesight = 0;
			this.#triggerReminder('eyesight', 'Eyesight Break (20-20-20)', 'Look at something 20 feet away for 20 seconds to rest your eyes.');
		}
	}
	#triggerReminder(kind: WellbeingReminderKind, title: string, body: string): void {
		this.activeReminder = { kind, title, body, triggeredAtMs: Date.now() };
		this.ctx?.emit('dash:wellbeing-reminder', this.activeReminder);
	}
	dismissReminder(): void { this.activeReminder = null; }
	snoozeReminder(minutes = 10): void { this.activeReminder = null; this.#snoozedUntilMs = Date.now() + Math.max(1, minutes) * 60_000; }
	setDailyLimit(enabledOrMins: boolean | number | null, mins?: number): void {
		if (typeof enabledOrMins === 'boolean') {
			this.dailyLimitEnabled = enabledOrMins;
			if (typeof mins === 'number' && Number.isFinite(mins)) this.dailyLimitMinutes = Math.max(30, Math.min(1440, Math.round(mins)));
		} else if (enabledOrMins === null || enabledOrMins <= 0) this.dailyLimitEnabled = false;
		else { this.dailyLimitEnabled = true; this.dailyLimitMinutes = Math.max(30, Math.min(1440, Math.round(enabledOrMins))); }
		this.#persist();
	}
	toggleEyesightReminder(): void { this.eyesightEnabled = !this.eyesightEnabled; this.#minsSinceEyesight = 0; this.#persist(); }
	toggleMovementReminder(): void { this.movementEnabled = !this.movementEnabled; this.#minsSinceMovement = 0; this.#persist(); }
}

export const dashTools = new DashToolsService();
