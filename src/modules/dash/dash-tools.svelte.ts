/**
 * Dash Clock Tools, World Clocks & GNOME 48 Wellbeing / Screen Time Service
 * (`src/modules/dash/dash-tools.svelte.ts`).
 *
 * Strict Zero-Waste Tick Discipline:
 * - **Timer**: single one-shot `GLib.timeout_add` to deadline for completion alarm +
 *   1 Hz UI display ONLY while panel is open (0 wasted background ticks when closed!).
 * - **Stopwatch**: 10 Hz ONLY while panel is open; 1 Hz when closed & shown in Live Activity;
 *   0 Hz when paused or DPMS is off!
 * - **Wellbeing**: 1-minute active-session heartbeat paused whenever locked, DPMS off, or suspended.
 */

import { createSubscriber } from 'svelte/reactivity';
import { apps, settings } from '#sys/desktop';
import { exec } from '#sys/process';
import { getStateDir, JsonStore } from '#sys/storage';
import type { EventHandle, ModuleContext } from '#host';
import type { CalendarContract } from './deps.types.ts';
import type { NotificationsContract } from './deps.types.ts';
import type { SessionContract } from './deps.types.ts';

/** Live-activity entry hosted inside the center clock pill (`activity` topic). */
export interface ActivityPayload extends Record<string, unknown> {
	readonly id?: string;
	readonly priority?: number;
	readonly icon?: string;
	readonly text: string;
	readonly subtext?: string;
	readonly tone?: 'accent' | 'danger' | 'warn' | 'good' | 'neutral';
	readonly progress?: number;
	readonly pulse?: boolean;
	readonly onClick?: () => void;
	readonly onStop?: () => void;
}

export interface LiveActivityItem {
	readonly id: string;
	readonly handle: EventHandle<ActivityPayload>;
	readonly data: Readonly<ActivityPayload>;
}

export type TimerKind = 'timer' | 'pomodoro';
export type PomodoroPhase = 'focus' | 'break';
export type WellbeingReminderKind = 'eyesight' | 'movement' | 'daily-limit';

export interface WorldClockEntry {
	id: string;
	label: string;
	tz: string;
}

export interface WorldClockDisplay {
	id: string;
	label: string;
	tz: string;
	timeText: string;
	offsetText: string;
	dayDeltaText: '' | 'Tomorrow' | 'Yesterday';
}

export interface StopwatchLap {
	lapNumber: number;
	totalMs: number;
	splitMs: number;
	totalText: string;
	splitText: string;
}

export interface WellbeingReminder {
	kind: WellbeingReminderKind;
	title: string;
	body: string;
	triggeredAtMs: number;
}

export interface DashConfig {
	format24h: boolean;
	hasExplicitFormat24h: boolean;
	showSeconds: boolean;
	tabs: string[];
	externalTabs: string[];
	worldClocks: WorldClockEntry[];
	wellbeingEnabled: boolean;
	dailyLimitMinutes: number;
	dailyLimitEnabled: boolean;
	eyesightIntervalMin: number;
	movementIntervalMin: number;
}

const BUILTIN_DASH_TABS = new Set([
	'calendar',
	'clock-tools',
	'overview',
	'timer',
	'stopwatch',
	'wellbeing'
]);

export const WORLD_CLOCK_PRESETS: readonly WorldClockEntry[] = [
	{ id: 'utc', label: 'UTC', tz: 'UTC' },
	{ id: 'london', label: 'London', tz: 'Europe/London' },
	{ id: 'new-york', label: 'New York', tz: 'America/New_York' },
	{ id: 'san-francisco', label: 'San Francisco', tz: 'America/Los_Angeles' },
	{ id: 'dubai', label: 'Dubai', tz: 'Asia/Dubai' },
	{ id: 'riyadh', label: 'Riyadh', tz: 'Asia/Riyadh' },
	{ id: 'tokyo', label: 'Tokyo', tz: 'Asia/Tokyo' },
	{ id: 'sydney', label: 'Sydney', tz: 'Australia/Sydney' }
];

const DEFAULT_WORLD_CLOCKS: WorldClockEntry[] = [
	{ id: 'utc', label: 'UTC', tz: 'UTC' },
	{ id: 'london', label: 'London', tz: 'Europe/London' },
	{ id: 'new-york', label: 'New York', tz: 'America/New_York' },
	{ id: 'tokyo', label: 'Tokyo', tz: 'Asia/Tokyo' }
];

function toStringList(raw: unknown): string[] {
	if (typeof raw === 'string') {
		const clean = raw.trim();
		return clean ? [clean] : [];
	}
	if (Array.isArray(raw)) {
		return raw
			.filter((x): x is string => typeof x === 'string')
			.map((x) => x.trim())
			.filter(Boolean);
	}
	return [];
}

function dedupe(list: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const s of list) {
		if (!seen.has(s)) {
			seen.add(s);
			out.push(s);
		}
	}
	return out;
}

function parseWorldClockList(raw: unknown): WorldClockEntry[] {
	const list = toStringList(raw);
	if (list.length === 0) return DEFAULT_WORLD_CLOCKS.map((w) => ({ ...w }));
	const out: WorldClockEntry[] = [];
	const seen = new Set<string>();
	for (const tz of list) {
		if (!isValidTimezone(tz) || seen.has(tz)) continue;
		seen.add(tz);
		const parts = tz.split('/');
		const label = (parts[parts.length - 1] || tz).replace(/_/g, ' ');
		out.push({ id: tz.toLowerCase(), label, tz });
	}
	return out.length > 0 ? out : DEFAULT_WORLD_CLOCKS.map((w) => ({ ...w }));
}

export function isValidTimezone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat(undefined, { timeZone: tz }).format(new Date());
		return true;
	} catch {
		return false;
	}
}

function createClockFormatReader(): { readonly current: string } {
	const subscribe = createSubscriber((update) =>
		settings.watch('org.gnome.desktop.interface', 'clock-format', () => update())
	);
	return {
		get current(): string {
			subscribe();
			const val = settings.get('org.gnome.desktop.interface', 'clock-format');
			return typeof val === 'string' && val ? val : '24h';
		}
	};
}

const gnomeDashClockFormat = createClockFormatReader();

export function parseDashConfig(rawInput: Record<string, unknown> = {}): DashConfig {
	const raw = rawInput ?? {};
	const rawTabs = toStringList(raw.tabs);
	const rawExternal = toStringList(raw.externalTabs ?? raw['external-tabs']);
	const combinedExternal = dedupe([
		...rawTabs.filter((id) => !BUILTIN_DASH_TABS.has(id)),
		...rawExternal.filter((id) => !BUILTIN_DASH_TABS.has(id))
	]);

	const explicitFormat24h =
		typeof raw.format24h === 'boolean'
			? raw.format24h
			: typeof raw['format-24h'] === 'boolean'
				? raw['format-24h']
				: undefined;
	const format24h =
		explicitFormat24h !== undefined
			? explicitFormat24h
			: gnomeDashClockFormat.current !== '12h';

	const showSeconds =
		typeof raw.showSeconds === 'boolean'
			? raw.showSeconds
			: typeof raw['show-seconds'] === 'boolean'
				? raw['show-seconds']
				: false;

	const dailyLimitRaw = Number(raw.dailyLimitMinutes ?? raw['daily-limit-minutes']);
	const dailyLimitMinutes = Number.isFinite(dailyLimitRaw)
		? Math.max(30, Math.min(1440, Math.round(dailyLimitRaw)))
		: 480;

	const wellbeingEnabled =
		typeof raw.wellbeingEnabled === 'boolean'
			? raw.wellbeingEnabled
			: typeof raw['wellbeing-enabled'] === 'boolean'
				? raw['wellbeing-enabled']
				: false;

	const dailyLimitEnabled =
		typeof raw.dailyLimitEnabled === 'boolean'
			? raw.dailyLimitEnabled
			: typeof raw['daily-limit-enabled'] === 'boolean'
				? raw['daily-limit-enabled']
				: false;

	const eyesightRaw = Number(raw.eyesightIntervalMin ?? raw['eyesight-interval-min']);
	const eyesightIntervalMin = Number.isFinite(eyesightRaw)
		? Math.max(5, Math.min(120, Math.round(eyesightRaw)))
		: 20;

	const movementRaw = Number(raw.movementIntervalMin ?? raw['movement-interval-min']);
	const movementIntervalMin = Number.isFinite(movementRaw)
		? Math.max(15, Math.min(240, Math.round(movementRaw)))
		: 60;

	return {
		format24h,
		hasExplicitFormat24h: explicitFormat24h !== undefined,
		showSeconds,
		tabs: rawTabs.length > 0 ? rawTabs : ['calendar', 'timer', 'stopwatch'],
		externalTabs: combinedExternal,
		worldClocks: parseWorldClockList(raw.worldClocks ?? raw['world-clocks']),
		wellbeingEnabled,
		dailyLimitMinutes,
		dailyLimitEnabled,
		eyesightIntervalMin,
		movementIntervalMin
	};
}

/**
 * Pure `children(config)` resolver for `dash`:
 * returns ONLY configured external tab submodule IDs (e.g. `['weather', 'wallpaper', 'media', 'prayer']`).
 */
export function resolveDashChildren(rawConfig: Record<string, unknown> = {}): readonly string[] {
	return parseDashConfig(rawConfig).externalTabs;
}

export function formatMmSs(totalSec: number): string {
	const s = Math.max(0, Math.ceil(totalSec));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const rem = s % 60;
	if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
	return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function formatStopwatch(ms: number): string {
	const totalTenths = Math.max(0, Math.floor(ms / 100));
	const tenths = totalTenths % 10;
	const totalSec = Math.floor(totalTenths / 10);
	const sec = totalSec % 60;
	const min = Math.floor(totalSec / 60);
	const hrs = Math.floor(min / 60);
	if (hrs > 0) {
		return `${hrs}:${String(min % 60).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${tenths}`;
	}
	return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${tenths}`;
}

export function formatScreenTime(minutes: number): string {
	const m = Math.max(0, Math.round(minutes));
	const h = Math.floor(m / 60);
	const rem = m % 60;
	if (h === 0) return `${rem}m`;
	if (rem === 0) return `${h}h`;
	return `${h}h ${rem}m`;
}

function getTzParts(date: Date, tz?: string): { year: number; month: number; day: number; hour: number; minute: number } {
	const fmt = new Intl.DateTimeFormat('en-CA', {
		...(tz ? { timeZone: tz } : {}),
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23'
	});
	const map: Record<string, number> = {};
	for (const part of fmt.formatToParts(date)) {
		if (part.type !== 'literal') {
			map[part.type] = Number(part.value);
		}
	}
	return {
		year: map.year ?? date.getFullYear(),
		month: map.month ?? date.getMonth() + 1,
		day: map.day ?? date.getDate(),
		hour: map.hour ?? date.getHours(),
		minute: map.minute ?? date.getMinutes()
	};
}

export function formatWorldClock(
	entry: WorldClockEntry,
	now: Date,
	format24h = true
): WorldClockDisplay {
	let timeText: string;
	let offsetText = '';
	let dayDeltaText: '' | 'Tomorrow' | 'Yesterday' = '';

	try {
		timeText = new Intl.DateTimeFormat(undefined, {
			timeZone: entry.tz,
			hour: '2-digit',
			minute: '2-digit',
			hour12: !format24h
		}).format(now);

		const local = getTzParts(now);
		const remote = getTzParts(now, entry.tz);
		const localEpochMin = Math.floor(
			Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute) / 60_000
		);
		const remoteEpochMin = Math.floor(
			Date.UTC(remote.year, remote.month - 1, remote.day, remote.hour, remote.minute) / 60_000
		);
		const diffMin = remoteEpochMin - localEpochMin;

		if (diffMin === 0) {
			offsetText = 'Local';
		} else {
			const sign = diffMin > 0 ? '+' : '-';
			const abs = Math.abs(diffMin);
			const dh = Math.floor(abs / 60);
			const dm = abs % 60;
			offsetText = dm > 0 ? `${sign}${dh}h${dm}m` : `${sign}${dh}h`;
		}

		const localDay = Date.UTC(local.year, local.month - 1, local.day);
		const remoteDay = Date.UTC(remote.year, remote.month - 1, remote.day);
		const dayDiff = Math.round((remoteDay - localDay) / 86_400_000);
		if (dayDiff > 0) dayDeltaText = 'Tomorrow';
		else if (dayDiff < 0) dayDeltaText = 'Yesterday';
	} catch {
		timeText = '--:--';
	}

	return {
		id: entry.id,
		label: entry.label,
		tz: entry.tz,
		timeText,
		offsetText,
		dayDeltaText
	};
}

export function isSafeMeetingUrl(url: string | undefined): url is string {
	if (!url || typeof url !== 'string') return false;
	const trimmed = url.trim();
	return /^https?:\/\/[^\s]+$/i.test(trimmed);
}

export async function openMeetingUrl(url: string): Promise<boolean> {
	if (!isSafeMeetingUrl(url)) return false;
	const clean = url.trim();
	try {
		if (await apps.openUri(clean)) return true;
	} catch {
		// fall back to xdg-open
	}
	try {
		const res = await exec(['xdg-open', clean]);
		return res.ok;
	} catch {
		return false;
	}
}

function localDateKey(d = new Date()): string {
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

interface PersistedDashData {
	worldClocks: WorldClockEntry[];
	dailyMinutes: Record<string, number>;
	dailyLimitEnabled: boolean;
	dailyLimitMinutes: number;
	eyesightEnabled: boolean;
	movementEnabled: boolean;
}

function createDashToolsStore(): JsonStore<PersistedDashData> {
	return new JsonStore<PersistedDashData>({
		path: `${getStateDir('shell')}/dash_wellbeing.json`,
		defaults: {
			worldClocks: DEFAULT_WORLD_CLOCKS.map((w) => ({ ...w })),
			dailyMinutes: {},
			dailyLimitEnabled: true,
			dailyLimitMinutes: 480,
			eyesightEnabled: true,
			movementEnabled: true
		},
		debounceMs: 250
	});
}

interface TimerHandle {
	cancel(): void;
}

function scheduleOneShot(delayMs: number, cb: () => void): TimerHandle {
	const clamped = Math.max(10, Math.round(delayMs));
	const tid = setTimeout(cb, clamped);
	return { cancel: () => clearTimeout(tid) };
}

function scheduleRepeating(intervalMs: number, cb: () => void): TimerHandle {
	const clamped = Math.max(16, Math.round(intervalMs));
	const tid = setInterval(cb, clamped);
	return { cancel: () => clearInterval(tid) };
}

export class DashToolsService {
	config = $state<DashConfig>(parseDashConfig({}));
	format24h = $derived(
		this.config.hasExplicitFormat24h
			? this.config.format24h
			: gnomeDashClockFormat.current !== '12h'
	);
	activeTab = $state<string>('calendar');
	panelOpen = $state(false);
	activities = $state.raw<LiveActivityItem[]>([]);
	readonly primaryActivity = $derived<LiveActivityItem | null>(this.activities[0] ?? null);
	#activityMap = new Map<string, LiveActivityItem>();

	// Countdown Timer / Pomodoro
	timerKind = $state<TimerKind>('timer');
	pomodoroPhase = $state<PomodoroPhase>('focus');
	timerLabel = $state('Timer');
	timerTotalSec = $state(15 * 60);
	timerRemainingSec = $state(15 * 60);
	timerRunning = $state(false);
	timerDeadlineMs = $state<number | null>(null);
	pomodoroCycles = $state(0);

	// Stopwatch
	swElapsedMs = $state(0);
	swRunning = $state(false);
	swLaps = $state.raw<StopwatchLap[]>([]);

	// World Clocks
	worldClocks = $state.raw<WorldClockEntry[]>(DEFAULT_WORLD_CLOCKS.map((w) => ({ ...w })));

	// GNOME 48 Wellbeing / Screen Time
	todayKey = $state<string>(localDateKey());
	activeMinutesToday = $state(0);
	dailyLimitEnabled = $state(true);
	dailyLimitMinutes = $state(480);
	eyesightEnabled = $state(true);
	movementEnabled = $state(true);
	activeReminder = $state<WellbeingReminder | null>(null);

	ctx = $state.raw<ModuleContext<Record<string, unknown>> | null>(null);
	calendar = $state.raw<CalendarContract | null>(null);
	session = $state.raw<SessionContract | null>(null);
	notifications = $state.raw<NotificationsContract | null>(null);

	#deadlineHandle: TimerHandle | null = null;
	#timerUiHandle: TimerHandle | null = null;
	#swHandle: TimerHandle | null = null;
	#swCadenceMs = 0;
	#swStartMs = 0;
	#swBaseMs = 0;
	#swLastLapMs = 0;

	#wellbeingHandle: TimerHandle | null = null;
	#store: JsonStore<PersistedDashData> | null = null;
	#minsSinceEyesight = 0;
	#minsSinceMovement = 0;
	#snoozedUntilMs = 0;
	#dailyLimitNotifiedDay = '';

	#ensureStore(): JsonStore<PersistedDashData> {
		if (!this.#store) {
			this.#store = createDashToolsStore();
		}
		return this.#store;
	}

	timerProgress = $derived(
		this.timerTotalSec > 0
			? Math.max(0, Math.min(1, 1 - this.timerRemainingSec / this.timerTotalSec))
			: 0
	);

	wellbeingProgress = $derived(
		this.dailyLimitMinutes > 0
			? Math.max(0, Math.min(1, this.activeMinutesToday / this.dailyLimitMinutes))
			: 0
	);

	dailyLimitExceeded = $derived(
		this.dailyLimitEnabled && this.activeMinutesToday >= this.dailyLimitMinutes
	);

	barBadgeText = $derived.by(() => {
		if (this.timerRunning && this.timerDeadlineMs) {
			const rem = Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000);
			const prefix =
				this.timerKind === 'pomodoro'
					? this.pomodoroPhase === 'focus'
						? 'Focus'
						: 'Break'
					: 'Timer';
			return this.panelOpen
				? `${prefix} ${formatMmSs(this.timerRemainingSec)}`
				: `${prefix} ${Math.max(1, Math.ceil(rem / 60))}m`;
		}
		if (this.swRunning) {
			return `SW ${formatMmSs(Math.floor(this.swElapsedMs / 1000))}`;
		}
		return '';
	});

	#isDpmsOrSuspended(): boolean {
		return Boolean(this.session?.dpmsOff || this.session?.suspended);
	}

	#isInactiveForWellbeing(): boolean {
		return Boolean(this.session?.locked || this.session?.dpmsOff || this.session?.suspended);
	}

	configure(
		rawConfig: Record<string, unknown>,
		ctx: ModuleContext<Record<string, unknown>>,
		deps: {
			calendar?: CalendarContract | null;
			session?: SessionContract | null;
			notifications?: NotificationsContract | null;
		} = {}
	): void {
		const parsed = parseDashConfig(rawConfig);
		this.config = parsed;
		this.ctx = ctx;
		this.calendar = deps.calendar ?? null;
		this.session = deps.session ?? null;
		this.notifications = deps.notifications ?? null;

		const persisted = this.#ensureStore().current;
		this.worldClocks =
			Array.isArray(persisted?.worldClocks) && persisted.worldClocks.length > 0
				? persisted.worldClocks.map((w) => ({ ...w }))
				: parsed.worldClocks.map((w) => ({ ...w }));

		this.todayKey = localDateKey();
		this.activeMinutesToday = Math.max(0, Number(persisted?.dailyMinutes?.[this.todayKey] ?? 0));
		this.dailyLimitEnabled = persisted?.dailyLimitEnabled ?? parsed.dailyLimitEnabled;
		this.dailyLimitMinutes = persisted?.dailyLimitMinutes ?? parsed.dailyLimitMinutes;
		this.eyesightEnabled = persisted?.eyesightEnabled ?? false;
		this.movementEnabled = persisted?.movementEnabled ?? false;

		if (parsed.wellbeingEnabled) {
			this.#startWellbeingHeartbeat();
		} else {
			this.#stopWellbeingHeartbeat();
		}
	}

	teardown(): void {
		this.#cancelDeadline();
		this.#stopTimerUiTick();
		this.#stopSwTick();
		this.#stopWellbeingHeartbeat();
		this.timerRunning = false;
		this.timerDeadlineMs = null;
		this.swRunning = false;
		this.panelOpen = false;
		this.ctx = null;
		this.calendar = null;
		this.session = null;
		this.notifications = null;
		this.#store?.destroy();
		this.#store = null;
	}

	#persist(): void {
		const store = this.#ensureStore();
		const prev = store.current;
		const pruned: Record<string, number> = { ...(prev?.dailyMinutes ?? {}) };
		pruned[this.todayKey] = this.activeMinutesToday;
		const keys = Object.keys(pruned).sort();
		while (keys.length > 7) {
			const oldest = keys.shift();
			if (oldest) delete pruned[oldest];
		}
		store.set({
			worldClocks: this.worldClocks.map((w) => ({ ...w })),
			dailyMinutes: pruned,
			dailyLimitEnabled: this.dailyLimitEnabled,
			dailyLimitMinutes: this.dailyLimitMinutes,
			eyesightEnabled: this.eyesightEnabled,
			movementEnabled: this.movementEnabled
		});
	}

	setPanelOpen(open: boolean): void {
		this.panelOpen = open;
		if (open && this.timerRunning && this.timerDeadlineMs) {
			this.timerRemainingSec = Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000);
		}
		if (open && this.swRunning) {
			this.swElapsedMs = this.#swBaseMs + (Date.now() - this.#swStartMs);
		}
		this.#reconcileTimerUiTick();
		this.#reconcileStopwatchTick();
	}

	bindActivityHandle(ev: EventHandle<ActivityPayload>): void {
		const id = (typeof ev.data.id === 'string' && ev.data.id.trim()) || ev.id;
		const sync = () => {
			this.activities = [...this.#activityMap.values()].sort(
				(a, b) => (b.data.priority ?? 50) - (a.data.priority ?? 50)
			);
		};
		this.#activityMap.set(id, { id, handle: ev, data: { ...ev.data } });
		sync();
		ev.onUpdate((data) => {
			if (this.#activityMap.get(id)?.handle === ev) {
				this.#activityMap.set(id, { id, handle: ev, data: { ...data } });
				sync();
			}
		});
		ev.onDispose(() => {
			if (this.#activityMap.get(id)?.handle === ev) {
				this.#activityMap.delete(id);
				sync();
			}
		});
	}

	clearActivities(): void {
		this.#activityMap.clear();
		this.activities = [];
	}

	stopActivity(item: LiveActivityItem): void {
		try {
			item.data.onStop?.();
		} catch {
			// ignore
		}
		if (!item.handle.disposed) {
			item.handle.dispose('stopped-by-user');
		}
	}

	/** Re-evaluates display tick cadences when DPMS / suspend state changes. */
	syncPowerState(): void {
		this.#reconcileTimerUiTick();
		this.#reconcileStopwatchTick();
	}

	// ==================== COUNTDOWN TIMER & POMODORO ====================

	#cancelDeadline(): void {
		this.#deadlineHandle?.cancel();
		this.#deadlineHandle = null;
	}

	#stopTimerUiTick(): void {
		this.#timerUiHandle?.cancel();
		this.#timerUiHandle = null;
	}

	#reconcileTimerUiTick(): void {
		// 1 Hz UI display runs ONLY while timer is running AND Dash panel is open AND display is awake!
		const shouldTick = this.timerRunning && this.panelOpen && !this.#isDpmsOrSuspended();
		if (!shouldTick) {
			this.#stopTimerUiTick();
			return;
		}
		if (this.#timerUiHandle) return;
		this.#timerUiHandle = scheduleRepeating(1000, () => {
			if (!this.timerRunning || !this.timerDeadlineMs) {
				this.#stopTimerUiTick();
				return;
			}
			const rem = Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000);
			this.timerRemainingSec = rem;
			if (rem <= 0) {
				this.#completeTimer();
			}
		});
	}

	#armDeadline(remainingMs: number): void {
		this.#cancelDeadline();
		this.#deadlineHandle = scheduleOneShot(remainingMs, () => {
			this.#deadlineHandle = null;
			this.#completeTimer();
		});
	}

	startTimerSec(seconds: number, label = 'Timer', kind: TimerKind = 'timer'): void {
		const sec = Math.max(1, Math.round(seconds));
		this.timerKind = kind;
		this.timerLabel = label;
		this.timerTotalSec = sec;
		this.timerRemainingSec = sec;
		this.resumeTimer();
	}

	startTimer(minutes: number, label = 'Timer', kind: TimerKind = 'timer'): void {
		this.startTimerSec(Math.max(10, Math.round(minutes * 60)), label, kind);
	}

	startPomodoro(phase: PomodoroPhase = 'focus'): void {
		this.pomodoroPhase = phase;
		const mins = phase === 'focus' ? 25 : 5;
		this.startTimer(mins, phase === 'focus' ? 'Focus' : 'Break', 'pomodoro');
	}

	resumeTimer(): void {
		if (this.timerRemainingSec <= 0) {
			this.timerRemainingSec = this.timerTotalSec;
		}
		const remMs = Math.max(10, Math.round(this.timerRemainingSec * 1000));
		this.timerDeadlineMs = Date.now() + remMs;
		this.timerRunning = true;
		this.#armDeadline(remMs);
		this.#reconcileTimerUiTick();
	}

	pauseTimer(): void {
		if (!this.timerRunning) return;
		this.#cancelDeadline();
		this.#stopTimerUiTick();
		if (this.timerDeadlineMs) {
			this.timerRemainingSec = Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000);
		}
		this.timerDeadlineMs = null;
		this.timerRunning = false;
	}

	toggleTimer(): void {
		if (this.timerRunning) this.pauseTimer();
		else this.resumeTimer();
	}

	resetTimer(): void {
		this.#cancelDeadline();
		this.#stopTimerUiTick();
		this.timerRunning = false;
		this.timerDeadlineMs = null;
		this.timerRemainingSec = this.timerTotalSec;
	}

	bumpTimer(deltaMinutes: number): void {
		const curSec =
			this.timerRunning && this.timerDeadlineMs
				? Math.max(0, (this.timerDeadlineMs - Date.now()) / 1000)
				: this.timerRemainingSec;
		const nextSec = Math.max(60, Math.round(curSec + deltaMinutes * 60));
		this.timerRemainingSec = nextSec;
		if (nextSec > this.timerTotalSec) this.timerTotalSec = nextSec;
		if (this.timerRunning) {
			const remMs = nextSec * 1000;
			this.timerDeadlineMs = Date.now() + remMs;
			this.#armDeadline(remMs);
		}
	}

	#completeTimer(): void {
		if (!this.timerRunning) return;
		this.#cancelDeadline();
		this.#stopTimerUiTick();
		this.timerRunning = false;
		this.timerDeadlineMs = null;
		this.timerRemainingSec = 0;

		const label = this.timerLabel;
		const kind = this.timerKind;
		let title = 'Timer Done';
		let body = `${label} finished`;

		if (kind === 'pomodoro') {
			if (this.pomodoroPhase === 'focus') {
				this.pomodoroCycles++;
				title = 'Focus Session Complete';
				body = 'Time for a 5-minute break';
				this.pomodoroPhase = 'break';
				this.timerTotalSec = 5 * 60;
				this.timerRemainingSec = 5 * 60;
				this.timerLabel = 'Break';
			} else {
				title = 'Break Finished';
				body = 'Ready for your next 25-minute focus block';
				this.pomodoroPhase = 'focus';
				this.timerTotalSec = 25 * 60;
				this.timerRemainingSec = 25 * 60;
				this.timerLabel = 'Focus';
			}
		}

		this.ctx?.emit('dash:timer-done', { label, kind, title, body });
		this.ctx?.emit('toast', { id: 'dash-timer', level: 'info', title, body });
	}

	// ==================== STOPWATCH (10Hz OPEN · 1Hz CLOCK PILL · 0Hz PAUSED/DPMS) ====================

	#stopSwTick(): void {
		this.#swHandle?.cancel();
		this.#swHandle = null;
		this.#swCadenceMs = 0;
	}

	#reconcileStopwatchTick(): void {
		if (!this.swRunning || this.#isDpmsOrSuspended()) {
			this.#stopSwTick();
			return;
		}
		// 10 Hz when panel is open; 1 Hz when closed & displayed in the clock pill; 0 Hz when paused/DPMS!
		const desiredMs = this.panelOpen ? 100 : 1000;
		if (this.#swHandle && this.#swCadenceMs === desiredMs) return;
		this.#stopSwTick();
		this.#swCadenceMs = desiredMs;
		this.#swHandle = scheduleRepeating(desiredMs, () => {
			if (!this.swRunning) {
				this.#stopSwTick();
				return;
			}
			this.swElapsedMs = this.#swBaseMs + (Date.now() - this.#swStartMs);
		});
	}

	startStopwatch(): void {
		if (this.swRunning) return;
		this.#swStartMs = Date.now();
		this.swRunning = true;
		this.#reconcileStopwatchTick();
	}

	pauseStopwatch(): void {
		if (!this.swRunning) return;
		this.#stopSwTick();
		this.swElapsedMs = this.#swBaseMs + (Date.now() - this.#swStartMs);
		this.#swBaseMs = this.swElapsedMs;
		this.swRunning = false;
	}

	toggleStopwatch(): void {
		if (this.swRunning) this.pauseStopwatch();
		else this.startStopwatch();
	}

	lapStopwatch(): void {
		const elapsed = this.swRunning
			? this.#swBaseMs + (Date.now() - this.#swStartMs)
			: this.swElapsedMs;
		if (elapsed <= 0) return;
		this.swElapsedMs = elapsed;
		const splitMs = Math.max(0, elapsed - this.#swLastLapMs);
		this.#swLastLapMs = elapsed;
		const entry: StopwatchLap = {
			lapNumber: this.swLaps.length + 1,
			totalMs: elapsed,
			splitMs,
			totalText: formatStopwatch(elapsed),
			splitText: `+${formatStopwatch(splitMs)}`
		};
		this.swLaps = [entry, ...this.swLaps].slice(0, 12);
	}

	resetStopwatch(): void {
		this.#stopSwTick();
		this.swRunning = false;
		this.#swBaseMs = 0;
		this.#swLastLapMs = 0;
		this.swElapsedMs = 0;
		this.swLaps = [];
	}

	// ==================== WORLD CLOCKS ====================

	addWorldClock(tz: string, label?: string): boolean {
		const cleanTz = tz.trim();
		if (!cleanTz || !isValidTimezone(cleanTz)) return false;
		if (this.worldClocks.some((w) => w.tz === cleanTz)) return false;
		const parts = cleanTz.split('/');
		const resolvedLabel = label?.trim() || (parts[parts.length - 1] || cleanTz).replace(/_/g, ' ');
		this.worldClocks = [
			...this.worldClocks,
			{ id: cleanTz.toLowerCase(), label: resolvedLabel, tz: cleanTz }
		];
		this.#persist();
		return true;
	}

	removeWorldClock(id: string): void {
		this.worldClocks = this.worldClocks.filter((w) => w.id !== id && w.tz !== id);
		this.#persist();
	}

	// ==================== GNOME 48 WELLBEING & SCREEN TIME ====================

	#startWellbeingHeartbeat(): void {
		this.#stopWellbeingHeartbeat();
		this.#wellbeingHandle = scheduleRepeating(60_000, () => {
			this.#tickWellbeingMinute();
		});
	}

	#stopWellbeingHeartbeat(): void {
		this.#wellbeingHandle?.cancel();
		this.#wellbeingHandle = null;
	}

	#tickWellbeingMinute(): void {
		const today = localDateKey();
		if (today !== this.todayKey) {
			this.todayKey = today;
			this.activeMinutesToday = 0;
			this.#minsSinceEyesight = 0;
			this.#minsSinceMovement = 0;
			this.#dailyLimitNotifiedDay = '';
		}

		if (this.#isInactiveForWellbeing()) {
			// Resting while locked/DPMS-off resets eye/movement fatigue counters
			this.#minsSinceEyesight = 0;
			this.#minsSinceMovement = 0;
			return;
		}

		this.activeMinutesToday += 1;
		this.#minsSinceEyesight += 1;
		this.#minsSinceMovement += 1;
		this.#persist();

		const now = Date.now();
		if (now < this.#snoozedUntilMs) return;

		if (
			this.dailyLimitEnabled &&
			this.activeMinutesToday >= this.dailyLimitMinutes &&
			this.#dailyLimitNotifiedDay !== today
		) {
			this.#dailyLimitNotifiedDay = today;
			this.#triggerReminder(
				'daily-limit',
				'Daily Screen Time Limit Reached',
				`You have been active for ${formatScreenTime(this.activeMinutesToday)} today.`
			);
			return;
		}

		if (this.movementEnabled && this.#minsSinceMovement >= this.config.movementIntervalMin) {
			this.#minsSinceMovement = 0;
			this.#triggerReminder(
				'movement',
				'Movement Break',
				`Active for ${this.config.movementIntervalMin} min — stand up and stretch for a minute.`
			);
			return;
		}

		if (this.eyesightEnabled && this.#minsSinceEyesight >= this.config.eyesightIntervalMin) {
			this.#minsSinceEyesight = 0;
			this.#triggerReminder(
				'eyesight',
				'Eyesight Break (20-20-20)',
				'Look at something 20 feet away for 20 seconds to rest your eyes.'
			);
		}
	}

	#triggerReminder(kind: WellbeingReminderKind, title: string, body: string): void {
		const reminder: WellbeingReminder = {
			kind,
			title,
			body,
			triggeredAtMs: Date.now()
		};
		this.activeReminder = reminder;
		this.ctx?.emit('dash:wellbeing-reminder', reminder);
	}

	dismissReminder(): void {
		this.activeReminder = null;
	}

	snoozeReminder(minutes = 10): void {
		this.activeReminder = null;
		this.#snoozedUntilMs = Date.now() + Math.max(1, minutes) * 60_000;
	}

	setDailyLimit(minutes: number | null): void {
		if (minutes === null || minutes <= 0) {
			this.dailyLimitEnabled = false;
		} else {
			this.dailyLimitEnabled = true;
			this.dailyLimitMinutes = Math.max(30, Math.min(1440, Math.round(minutes)));
		}
		this.#persist();
	}

	toggleEyesightReminder(): void {
		this.eyesightEnabled = !this.eyesightEnabled;
		this.#minsSinceEyesight = 0;
		this.#persist();
	}

	toggleMovementReminder(): void {
		this.movementEnabled = !this.movementEnabled;
		this.#minsSinceMovement = 0;
		this.#persist();
	}
}

export const dashTools = new DashToolsService();
