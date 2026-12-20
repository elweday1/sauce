import { untrack } from 'svelte';
import type { ModuleContext } from '#host';
import { apps } from '#sys/desktop';
import { getStateDir, JsonStore } from '#sys/storage';
import { createWmBusClient, resolveWindowDecoration, type WmBusClient } from '#ui';
import {
	addElapsedToHourlyBuckets,
	buildCategoryBreakdown,
	buildPeriodSummary,
	buildWeekSummary,
	createEmptyDailyRecord,
	deriveWindowTitleLabel,
	formatDurationCompact,
	humanizeAppLabel,
	localDateKey,
	pruneDailyHistory,
	resolveTrackingTarget,
	splitSpanByLocalDay
} from './analytics.ts';
import type {
	CompositorContract,
	NotificationsContract,
	SessionContract,
	WindowInfo
} from './deps.types.ts';
import type {
	ScreenTimeCategory,
	ScreenTimeCategorySummary,
	ScreenTimeContract,
	ScreenTimeDailyRecord,
	ScreenTimeDaySummary,
	ScreenTimeLimitRule,
	ScreenTimePeriodSummary,
	ScreenTimeRangeMode,
	ScreenTimeTarget,
	ScreenTimeUsageEntry
} from './types.ts';

const MAX_DEADLINE_MS = 2_147_483_647;
const AWAY_BREAK_RESET_MS = 180_000;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_DAILY_GOAL_MIN = 480;
const DEFAULT_BREAK_INTERVAL_MIN = 20;

interface PersistedScreenTimeState {
	paused?: boolean;
	dailyGoalEnabled?: boolean;
	dailyGoalMinutes?: number;
	breakRemindersEnabled?: boolean;
	breakIntervalMinutes?: number;
	limits?: Record<string, ScreenTimeLimitRule>;
	categoryOverrides?: Record<string, ScreenTimeCategory>;
	days?: Record<string, ScreenTimeDailyRecord>;
}

export interface ScreenTimeProviderOptions {
	readonly storagePath?: string;
	readonly nowFn?: () => number;
}

function readBoolOpt(raw: Record<string, unknown>, camel: string, kebab: string): boolean | undefined {
	if (typeof raw[camel] === 'boolean') return raw[camel] as boolean;
	if (typeof raw[kebab] === 'boolean') return raw[kebab] as boolean;
	return undefined;
}

function readNumOpt(
	raw: Record<string, unknown>,
	camel: string,
	kebab: string,
	min: number,
	max: number
): number | undefined {
	const v = raw[camel] !== undefined ? raw[camel] : raw[kebab];
	const n = Number(v);
	if (!Number.isFinite(n)) return undefined;
	return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Reactive local Screen Time & Digital Wellbeing tracker (`ScreenTimeProvider`).
 *
 * - Combines compositor focus (`CompositorContract` / `wm:windows`) with generic `#ui`
 *   window decorations (`resolveWindowDecoration`) to attribute active usage cleanly per
 *   desktop application (`app:*`) and active website hostname (`site:*`) with ZERO direct
 *   browser dependency.
 * - Immediately halts ticks and flushes elapsed seconds when locked, asleep, DPMS-off, or paused.
 */
export class ScreenTimeProvider implements ScreenTimeContract {
	readonly id = 'screen-time';

	readonly #ctx: ModuleContext<Record<string, unknown>> | null;
	readonly #now: () => number;
	readonly #store: JsonStore<PersistedScreenTimeState>;

	#started = false;
	#wm: WmBusClient | null = null;
	#effectCleanup: (() => void) | null = null;
	#appsWatchUnsub: (() => void) | null = null;
	#unsubs: Array<() => void> = [];
	#deadlineTimer: ReturnType<typeof setTimeout> | null = null;

	#desktopCache = new Map<string, { name: string; icon: string | null } | null>();
	#lastTickMs = 0;
	#awaySinceMs = 0;
	#currentFocusSeconds = 0;
	#locked = $state(false);
	#dirty = false;

	#dailyGoalWarnDay = '';
	#dailyGoalHitDay = '';
	#targetWarnDay = new Map<string, string>();
	#targetHitDay = new Map<string, string>();

	#paused = $state(false);
	#activeTarget = $state<ScreenTimeTarget | null>(null);
	#todayKey = $state(localDateKey());
	#daysByDate = $state<Record<string, ScreenTimeDailyRecord>>({});
	#limits = $state<Record<string, ScreenTimeLimitRule>>({});
	#categoryOverrides = $state<Record<string, ScreenTimeCategory>>({});

	#dailyGoalEnabled = $state(false);
	#dailyGoalMinutes = $state(DEFAULT_DAILY_GOAL_MIN);
	#breakRemindersEnabled = $state(false);
	#breakIntervalMinutes = $state(DEFAULT_BREAK_INTERVAL_MIN);
	#breakElapsedSeconds = $state(0);
	#retentionDays = $state(DEFAULT_RETENTION_DAYS);

	constructor(
		ctx: ModuleContext<Record<string, unknown>> | null = null,
		opts?: ScreenTimeProviderOptions
	) {
		this.#ctx = ctx;
		this.#now = opts?.nowFn ?? (() => Date.now());
		this.#todayKey = localDateKey(this.#now());

		const storePath =
			opts?.storagePath?.trim() || `${getStateDir('shell')}/screen_time.json`;
		this.#store = new JsonStore<PersistedScreenTimeState>({
			path: storePath,
			defaults: {
				paused: false,
				dailyGoalEnabled: false,
				dailyGoalMinutes: DEFAULT_DAILY_GOAL_MIN,
				breakRemindersEnabled: false,
				breakIntervalMinutes: DEFAULT_BREAK_INTERVAL_MIN,
				limits: {},
				categoryOverrides: {},
				days: {}
			},
			debounceMs: 800
		});
		this.#hydrateFromStore();
		this.syncSettings();
	}

	get paused(): boolean {
		return this.#paused;
	}

	get trackingActive(): boolean {
		return this.#started && !this.#isIdleBlocked() && this.#activeTarget !== null;
	}

	get activeTarget(): ScreenTimeTarget | null {
		return this.#activeTarget;
	}

	get todayKey(): string {
		return this.#todayKey;
	}

	get #todayRecord(): ScreenTimeDailyRecord {
		return this.#daysByDate[this.#todayKey] ?? createEmptyDailyRecord();
	}

	#liveActiveElapsedSec(nowMs = this.#now()): number {
		if (!this.#started || this.#isIdleBlocked() || !this.#activeTarget || this.#lastTickMs <= 0) {
			return 0;
		}
		return Math.max(0, (nowMs - this.#lastTickMs) / 1000);
	}

	get todayTotalSeconds(): number {
		return Math.round(this.#todayRecord.totalSeconds + this.#liveActiveElapsedSec());
	}

	get todayHourlySeconds(): readonly number[] {
		return this.#todayRecord.hourlySeconds.map((s) => Math.round(s));
	}

	get todaySwitches(): number {
		return Math.round(this.#todayRecord.switches);
	}

	get todayLongestFocusSeconds(): number {
		const live = this.#liveActiveElapsedSec();
		return Math.round(Math.max(this.#todayRecord.longestFocusSeconds, this.#currentFocusSeconds + live));
	}

	todayEntries = $derived.by<readonly ScreenTimeUsageEntry[]>(() => {
		const rec = this.#daysByDate[this.#todayKey];
		if (!rec?.byTarget) return [];
		const nowMs = this.#now();
		const liveSec = this.#liveActiveElapsedSec(nowMs);
		const activeKey = this.#activeTarget?.key ?? null;
		const total = Math.max(1, rec.totalSeconds + liveSec);
		const out: ScreenTimeUsageEntry[] = [];
		for (const item of Object.values(rec.byTarget)) {
			if (!item) continue;
			const itemSec = item.seconds + (activeKey === item.key ? liveSec : 0);
			if (itemSec <= 0) continue;
			const roundedSec = Math.round(itemSec);
			const rule = this.#limits[item.key];
			const limitMinutes = rule && rule.limitMinutes > 0 ? rule.limitMinutes : null;
			const snoozedUntilMs = rule?.snoozedUntilMs ?? null;
			const limitSec = limitMinutes !== null ? limitMinutes * 60 : null;
			const remainingSeconds =
				limitSec !== null ? Math.max(0, Math.round(limitSec - itemSec)) : null;
			const isSnoozed = Boolean(snoozedUntilMs && snoozedUntilMs > nowMs);
			out.push({
				key: item.key,
				kind: item.kind,
				label: item.label,
				appId: item.appId,
				...(item.host ? { host: item.host } : {}),
				category: this.#categoryOverrides[item.key] ?? item.category,
				seconds: roundedSec,
				share: Math.max(0, Math.min(1, itemSec / total)),
				launches: item.launches,
				iconName: item.iconName ?? null,
				iconPath: item.iconPath ?? null,
				limitMinutes,
				snoozedUntilMs: isSnoozed ? snoozedUntilMs : null,
				remainingSeconds,
				overLimit: Boolean(limitSec !== null && itemSec >= limitSec && !isSnoozed)
			});
		}
		out.sort((a, b) => b.seconds - a.seconds);
		return out;
	});

	todayCategories = $derived.by<readonly ScreenTimeCategorySummary[]>(() => {
		return buildCategoryBreakdown(this.todayEntries, this.todayTotalSeconds);
	});

	#weekData = $derived.by(() => buildWeekSummary(this.#daysByDate, this.#todayKey, 7));

	get weekDays(): readonly ScreenTimeDaySummary[] {
		return this.#weekData.days;
	}

	get weekAverageSeconds(): number {
		return this.#weekData.avgSeconds;
	}

	get dailyGoalEnabled(): boolean {
		return this.#dailyGoalEnabled;
	}

	get dailyGoalMinutes(): number {
		return this.#dailyGoalMinutes;
	}

	get dailyGoalProgress(): number {
		const goalSec = this.#dailyGoalMinutes * 60;
		if (goalSec <= 0) return 0;
		return Math.max(0, Math.min(1, this.todayTotalSeconds / goalSec));
	}

	get dailyGoalExceeded(): boolean {
		return (
			this.#dailyGoalEnabled &&
			this.#dailyGoalMinutes > 0 &&
			this.todayTotalSeconds >= this.#dailyGoalMinutes * 60
		);
	}

	get breakRemindersEnabled(): boolean {
		return this.#breakRemindersEnabled;
	}

	get breakIntervalMinutes(): number {
		return this.#breakIntervalMinutes;
	}

	get breakElapsedSeconds(): number {
		return Math.round(this.#breakElapsedSeconds + this.#liveActiveElapsedSec());
	}

	get limits(): Readonly<Record<string, ScreenTimeLimitRule>> {
		return this.#limits;
	}

	get categoryOverrides(): Readonly<Record<string, ScreenTimeCategory>> {
		return this.#categoryOverrides;
	}

	#hydrateFromStore(): void {
		const data = this.#store.current;
		if (!data || typeof data !== 'object') return;
		if (typeof data.paused === 'boolean') this.#paused = data.paused;
		if (typeof data.dailyGoalEnabled === 'boolean') {
			this.#dailyGoalEnabled = data.dailyGoalEnabled;
		}
		if (typeof data.dailyGoalMinutes === 'number' && data.dailyGoalMinutes >= 15) {
			this.#dailyGoalMinutes = Math.round(data.dailyGoalMinutes);
		}
		if (typeof data.breakRemindersEnabled === 'boolean') {
			this.#breakRemindersEnabled = data.breakRemindersEnabled;
		}
		if (typeof data.breakIntervalMinutes === 'number' && data.breakIntervalMinutes >= 5) {
			this.#breakIntervalMinutes = Math.round(data.breakIntervalMinutes);
		}
		if (data.limits && typeof data.limits === 'object') {
			this.#limits = { ...data.limits };
		}
		if (data.categoryOverrides && typeof data.categoryOverrides === 'object') {
			this.#categoryOverrides = { ...data.categoryOverrides };
		}
		if (data.days && typeof data.days === 'object') {
			this.#daysByDate = pruneDailyHistory(
				data.days,
				this.#todayKey,
				this.#retentionDays
			);
		}
	}

	syncSettings(): void {
		const raw = (this.#ctx?.config ?? {}) as Record<string, unknown>;
		const pausedCfg = readBoolOpt(raw, 'paused', 'paused');
		const enabledCfg = readBoolOpt(raw, 'enabled', 'enabled');
		if (pausedCfg !== undefined) {
			this.#paused = pausedCfg;
		} else if (enabledCfg === false) {
			this.#paused = true;
		}
		const goalOn = readBoolOpt(raw, 'dailyGoalEnabled', 'daily-goal-enabled');
		if (goalOn !== undefined) this.#dailyGoalEnabled = goalOn;
		const goalMin = readNumOpt(raw, 'dailyGoalMinutes', 'daily-goal-minutes', 15, 1440);
		if (goalMin !== undefined) this.#dailyGoalMinutes = goalMin;

		const brkOn = readBoolOpt(raw, 'breakRemindersEnabled', 'break-reminders-enabled');
		if (brkOn !== undefined) this.#breakRemindersEnabled = brkOn;
		const brkMin = readNumOpt(raw, 'breakIntervalMinutes', 'break-interval-minutes', 5, 240);
		if (brkMin !== undefined) this.#breakIntervalMinutes = brkMin;

		const retDays = readNumOpt(raw, 'retentionDays', 'retention-days', 7, 180);
		if (retDays !== undefined) this.#retentionDays = retDays;

		if (this.#started) {
			this.#syncTimerState();
		}
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		this.#lastTickMs = this.#now();
		this.#todayKey = localDateKey(this.#lastTickMs);
		this.#awaySinceMs = 0;

		this.#wm = createWmBusClient(this.#ctx);

		try {
			this.#appsWatchUnsub = apps.watchInstalled(() => {
				this.#desktopCache.clear();
			});
		} catch {
			this.#appsWatchUnsub = null;
		}

		if (typeof this.#ctx?.on === 'function') {
			this.#unsubs.push(
				this.#ctx.on('wm:windows', () => this.sampleNow()),
				this.#ctx.on('session:locked', () => {
					const nowMs = this.#now();
					this.sampleNow(nowMs);
					this.#locked = true;
					this.#awaySinceMs = nowMs;
					this.#activeTarget = null;
					this.#currentFocusSeconds = 0;
					this.#syncTimerState();
					this.#flushToDisk();
				}),
				this.#ctx.on('session:unlocked', () => {
					const nowMs = this.#now();
					this.#locked = false;
					if (this.#awaySinceMs > 0 && nowMs - this.#awaySinceMs >= AWAY_BREAK_RESET_MS) {
						this.#breakElapsedSeconds = 0;
					}
					this.#awaySinceMs = 0;
					this.#lastTickMs = nowMs;
					this.sampleNow(nowMs);
					this.#syncTimerState();
				}),
				this.#ctx.on('session:sleep', () => {
					const nowMs = this.#now();
					this.sampleNow(nowMs);
					this.#awaySinceMs = nowMs;
					this.#activeTarget = null;
					this.#currentFocusSeconds = 0;
					this.#syncTimerState();
					this.#flushToDisk();
				}),
				this.#ctx.on('session:resume', () => {
					const nowMs = this.#now();
					this.#breakElapsedSeconds = 0;
					this.#awaySinceMs = 0;
					this.#lastTickMs = nowMs;
					this.sampleNow(nowMs);
					this.#syncTimerState();
				}),
				this.#ctx.on('session:idle-stage', (ev) => {
					const stage = (ev as { stage?: string } | null)?.stage;
					if (stage === 'dpms' || stage === 'lock') {
						this.sampleNow();
						this.#syncTimerState();
					}
				}),
				this.#ctx.on('session:idle-resumed', () => {
					const nowMs = this.#now();
					this.#lastTickMs = nowMs;
					this.sampleNow(nowMs);
					this.#syncTimerState();
				}),
				this.#ctx.on('host:setting-changed', (ev) => {
					const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
					if (modId === 'screen-time' || modId === this.#ctx?.id) {
						this.syncSettings();
					}
				})
			);
		}

		// Reactively observe active window changes, decorator site transitions, and session idle state
		try {
			this.#effectCleanup = $effect.root(() => {
				$effect(() => {
					const win = this.#getFocusedWindow();
					if (win) {
						void resolveWindowDecoration({
							id: win.id,
							title: win.title,
							appId: win.appId
						});
					}
					untrack(() => {
						if (this.#started) {
							this.sampleNow();
						}
					});
				});
				$effect(() => {
					const sess = this.#ctx?.useOptional<SessionContract>('session');
					const blocked = Boolean(sess?.locked || sess?.dpmsOff || sess?.suspended);
					untrack(() => {
						if (!this.#started) return;
						if (blocked) {
							this.sampleNow();
						} else {
							this.#lastTickMs = this.#now();
							this.sampleNow(this.#lastTickMs);
						}
						this.#syncTimerState();
					});
				});
			});
		} catch {
			this.#effectCleanup = null;
		}

		this.sampleNow(this.#lastTickMs);
		this.#syncTimerState();
	}

	stop(): void {
		if (!this.#started) return;
		this.sampleNow(this.#now());
		this.#started = false;
		this.#stopTimer();
		this.#flushToDisk();
		this.#store.destroy();

		try {
			this.#effectCleanup?.();
		} catch {
			// ignore
		}
		this.#effectCleanup = null;

		try {
			this.#appsWatchUnsub?.();
		} catch {
			// ignore
		}
		this.#appsWatchUnsub = null;

		for (const u of this.#unsubs) {
			try {
				u();
			} catch {
				// ignore
			}
		}
		this.#unsubs = [];

		this.#wm?.dispose();
		this.#wm = null;
		this.#activeTarget = null;
		this.#currentFocusSeconds = 0;
		this.#desktopCache.clear();
	}

	#getFocusedWindow(): WindowInfo | null {
		const comp = this.#ctx?.useOptional<CompositorContract>('compositor');
		if (comp?.focusedWindow) return comp.focusedWindow;
		if (comp?.windows?.length) {
			return comp.windows.find((w) => w.focused) ?? null;
		}
		const wmWin = this.#wm?.focusedWindow;
		if (wmWin) return wmWin as WindowInfo;
		const wmList = this.#wm?.windows;
		if (Array.isArray(wmList) && wmList.length > 0) {
			return (wmList.find((w) => w?.focused) as WindowInfo | undefined) ?? null;
		}
		return null;
	}

	#isIdleBlocked(): boolean {
		if (this.#paused || this.#locked) return true;
		const sess = this.#ctx?.useOptional<SessionContract>('session');
		return Boolean(sess?.locked || sess?.dpmsOff || sess?.suspended);
	}

	#computeNextDeadlineMs(nowMs: number): number | null {
		if (!this.#activeTarget) return null;
		let minDelayMs = Infinity;
		const consider = (delayMs: number) => {
			if (Number.isFinite(delayMs) && delayMs >= 0 && delayMs < minDelayMs) {
				minDelayMs = delayMs;
			}
		};

		const liveSec = this.#liveActiveElapsedSec(nowMs);
		const dayKey = this.#todayKey;

		// 1. Daily goal nudge (85% warn, 100% hit)
		if (this.#dailyGoalEnabled && this.#dailyGoalMinutes > 0 && this.#dailyGoalHitDay !== dayKey) {
			const goalSec = this.#dailyGoalMinutes * 60;
			const todaySec = this.#todayRecord.totalSeconds + liveSec;
			if (this.#dailyGoalWarnDay !== dayKey && todaySec < goalSec * 0.85) {
				consider((goalSec * 0.85 - todaySec) * 1000);
			} else if (todaySec < goalSec) {
				consider((goalSec - todaySec) * 1000);
			}
		}

		// 2. Active target per-app / per-site limit nudge
		const targetKey = this.#activeTarget.key;
		const rule = this.#limits[targetKey];
		if (rule && rule.limitMinutes > 0 && this.#targetHitDay.get(targetKey) !== dayKey) {
			if (rule.snoozedUntilMs && rule.snoozedUntilMs > nowMs) {
				consider(rule.snoozedUntilMs - nowMs);
			} else {
				const usedSec = (this.#daysByDate[dayKey]?.byTarget[targetKey]?.seconds ?? 0) + liveSec;
				const limitSec = rule.limitMinutes * 60;
				const warnThreshold = limitSec - 300;
				if (
					rule.limitMinutes >= 10 &&
					this.#targetWarnDay.get(targetKey) !== dayKey &&
					usedSec < warnThreshold
				) {
					consider((warnThreshold - usedSec) * 1000);
				} else if (usedSec < limitSec) {
					consider((limitSec - usedSec) * 1000);
				}
			}
		}

		// 3. Eye-break interval reminder (20-20-20)
		if (this.#breakRemindersEnabled && this.#breakIntervalMinutes > 0) {
			const intervalSec = this.#breakIntervalMinutes * 60;
			const breakSec = this.#breakElapsedSeconds + liveSec;
			if (breakSec < intervalSec) {
				consider((intervalSec - breakSec) * 1000);
			}
		}

		// 4. Local midnight rollover so todayKey stays fresh across midnight
		const nextMidnight = new Date(nowMs);
		nextMidnight.setHours(24, 0, 0, 500);
		consider(nextMidnight.getTime() - nowMs);

		return Number.isFinite(minDelayMs) ? Math.max(1000, Math.min(Math.ceil(minDelayMs), MAX_DEADLINE_MS)) : null;
	}

	#syncTimerState(): void {
		this.#stopTimer();
		if (!this.#started || this.#isIdleBlocked() || !this.#activeTarget) {
			return;
		}
		const delayMs = this.#computeNextDeadlineMs(this.#now());
		if (delayMs === null) return;
		this.#deadlineTimer = setTimeout(() => {
			this.#deadlineTimer = null;
			if (this.#started) {
				this.sampleNow();
			}
		}, delayMs);
	}

	#stopTimer(): void {
		if (this.#deadlineTimer !== null) {
			clearTimeout(this.#deadlineTimer);
			this.#deadlineTimer = null;
		}
	}

	#lookupDesktopMeta(
		appId: string,
		title?: string | null
	): { name: string; icon: string | null } | null {
		const clean = appId.trim();
		if (!clean) return null;
		let hit: { name: string; icon: string | null } | null = null;
		if (this.#desktopCache.has(clean)) {
			hit = this.#desktopCache.get(clean) ?? null;
		} else {
			try {
				const candidate = clean.endsWith('.desktop') ? clean : `${clean}.desktop`;
				const info = apps.find(candidate);
				if (info?.name) {
					hit = { name: info.name, icon: info.icon ?? null };
				} else {
					const normTarget = clean.replace(/\.desktop$/i, '').toLowerCase();
					for (const item of apps.list()) {
						const itemNorm = String(item.id ?? '').replace(/\.desktop$/i, '').toLowerCase();
						const wmNorm = String(item.startupWmClass ?? '').toLowerCase();
						if (itemNorm === normTarget || (wmNorm && wmNorm === normTarget)) {
							hit = { name: item.name, icon: item.icon ?? null };
							break;
						}
					}
				}
			} catch {
				// headless / desktop registry unavailable
			}
			this.#desktopCache.set(clean, hit);
		}
		if (hit) return hit;

		// Generic fallback for apps/games whose .desktop file omits StartupWMClass
		// (e.g. "Marvel Rivals.desktop" with app_id "steam_app_2767030"):
		// match the normalized window title against installed .desktop Name= entries.
		const titleLabel = deriveWindowTitleLabel(title);
		const normTitle = titleLabel?.trim().toLowerCase() ?? '';
		if (!normTitle) return null;
		const titleKey = `${clean}\0${normTitle}`;
		if (this.#desktopCache.has(titleKey)) {
			return this.#desktopCache.get(titleKey) ?? null;
		}
		let titleHit: { name: string; icon: string | null } | null = null;
		try {
			for (const item of apps.list()) {
				const nameNorm = String(item.name ?? '').trim().toLowerCase();
				if (nameNorm && nameNorm === normTitle) {
					titleHit = { name: item.name, icon: item.icon ?? null };
					break;
				}
			}
		} catch {
			// headless / desktop registry unavailable
		}
		this.#desktopCache.set(titleKey, titleHit);
		return titleHit;
	}

	/** Samples active window/site state and attributes elapsed time since the previous sample. */
	sampleNow(explicitNowMs?: number): void {
		if (!this.#started) return;
		const nowMs = explicitNowMs ?? this.#now();
		const currentDayKey = localDateKey(nowMs);
		if (this.#todayKey !== currentDayKey) {
			this.#todayKey = currentDayKey;
			this.#daysByDate = pruneDailyHistory(
				this.#daysByDate,
				currentDayKey,
				this.#retentionDays
			);
			this.#dailyGoalWarnDay = '';
			this.#dailyGoalHitDay = '';
		}

		const prevMs = this.#lastTickMs > 0 ? this.#lastTickMs : nowMs;
		this.#lastTickMs = nowMs;

		const rawDeltaSec = Math.max(0, (nowMs - prevMs) / 1000);
		const blocked = this.#isIdleBlocked();

		if (!blocked && this.#activeTarget && rawDeltaSec > 0.05) {
			const spanStart = nowMs - rawDeltaSec * 1000;
			this.#creditElapsed(this.#activeTarget, spanStart, nowMs);
			this.#breakElapsedSeconds += rawDeltaSec;
			this.#checkNudges(this.#activeTarget, nowMs);
			this.#dirty = true;
		}

		if (blocked) {
			this.#activeTarget = null;
			this.#currentFocusSeconds = 0;
			this.#syncTimerState();
			if (this.#dirty) this.#schedulePersist();
			return;
		}

		const win = this.#getFocusedWindow();
		const decor = win
			? resolveWindowDecoration({
					id: win.id,
					title: win.title,
					appId: win.appId
				})
			: null;
		const nextTarget = resolveTrackingTarget(
			win,
			decor,
			(id) => this.#lookupDesktopMeta(id, win?.title),
			this.#categoryOverrides
		);

		if (!nextTarget) {
			this.#activeTarget = null;
			this.#currentFocusSeconds = 0;
		} else if (!this.#activeTarget || this.#activeTarget.key !== nextTarget.key) {
			this.#recordSwitchAndLaunch(nextTarget, currentDayKey, nowMs);
			this.#activeTarget = nextTarget;
			this.#currentFocusSeconds = 0;
			this.#dirty = true;
		} else {
			const effectiveLabel = this.#pickBetterTargetLabel(nextTarget, this.#activeTarget.label);
			if (
				effectiveLabel !== this.#activeTarget.label ||
				nextTarget.iconPath !== this.#activeTarget.iconPath ||
				nextTarget.iconName !== this.#activeTarget.iconName ||
				nextTarget.category !== this.#activeTarget.category
			) {
				const updatedTarget =
					effectiveLabel !== nextTarget.label
						? { ...nextTarget, label: effectiveLabel }
						: nextTarget;
				this.#activeTarget = updatedTarget;
				this.#syncTargetMetadata(updatedTarget, currentDayKey);
				this.#dirty = true;
			}
		}

		this.#syncTimerState();
		if (this.#dirty) {
			this.#schedulePersist();
		}
	}

	#ensureDay(dateKey: string): ScreenTimeDailyRecord {
		const existing = this.#daysByDate[dateKey];
		if (existing) {
			return {
				totalSeconds: existing.totalSeconds,
				hourlySeconds: [...existing.hourlySeconds],
				byTarget: { ...existing.byTarget },
				switches: existing.switches,
				longestFocusSeconds: existing.longestFocusSeconds
			};
		}
		return createEmptyDailyRecord();
	}

	#pickBetterTargetLabel(target: ScreenTimeTarget, prevLabel?: string | null): string {
		if (!prevLabel || target.kind !== 'app') return target.label;
		const fallback = humanizeAppLabel(target.appId);
		if (target.label !== fallback) return target.label;
		if (prevLabel !== fallback) return prevLabel;
		return target.label;
	}

	#recordSwitchAndLaunch(target: ScreenTimeTarget, dateKey: string, nowMs: number): void {
		const day = this.#ensureDay(dateKey);
		day.switches += 1;
		const prev = day.byTarget[target.key];
		day.byTarget[target.key] = {
			key: target.key,
			kind: target.kind,
			label: this.#pickBetterTargetLabel(target, prev?.label),
			appId: target.appId,
			...(target.host ? { host: target.host } : {}),
			category: this.#categoryOverrides[target.key] ?? target.category,
			seconds: prev?.seconds ?? 0,
			launches: (prev?.launches ?? 0) + 1,
			iconName: target.iconName ?? prev?.iconName ?? null,
			iconPath: target.iconPath ?? prev?.iconPath ?? null,
			lastSeenMs: nowMs
		};
		this.#daysByDate = { ...this.#daysByDate, [dateKey]: day };
	}

	#syncTargetMetadata(target: ScreenTimeTarget, dateKey: string): void {
		const rec = this.#daysByDate[dateKey];
		const prev = rec?.byTarget[target.key];
		if (!rec || !prev) return;
		const nextLabel = this.#pickBetterTargetLabel(target, prev.label);
		const day = this.#ensureDay(dateKey);
		day.byTarget[target.key] = {
			...prev,
			label: nextLabel,
			category: this.#categoryOverrides[target.key] ?? target.category,
			iconName: target.iconName ?? prev.iconName ?? null,
			iconPath: target.iconPath ?? prev.iconPath ?? null
		};
		this.#daysByDate = { ...this.#daysByDate, [dateKey]: day };
	}

	#creditElapsed(target: ScreenTimeTarget, startMs: number, endMs: number): void {
		const chunks = splitSpanByLocalDay(startMs, endMs);
		if (chunks.length === 0) return;

		const updatedDays = { ...this.#daysByDate };
		for (const chunk of chunks) {
			const deltaSec = (chunk.endMs - chunk.startMs) / 1000;
			if (deltaSec <= 0) continue;

			const day = updatedDays[chunk.dateKey]
				? {
						totalSeconds: updatedDays[chunk.dateKey]!.totalSeconds,
						hourlySeconds: [...updatedDays[chunk.dateKey]!.hourlySeconds],
						byTarget: { ...updatedDays[chunk.dateKey]!.byTarget },
						switches: updatedDays[chunk.dateKey]!.switches,
						longestFocusSeconds: updatedDays[chunk.dateKey]!.longestFocusSeconds
					}
				: createEmptyDailyRecord();

			addElapsedToHourlyBuckets(day.hourlySeconds, chunk.startMs, chunk.endMs);
			day.totalSeconds += deltaSec;

			this.#currentFocusSeconds += deltaSec;
			if (this.#currentFocusSeconds > day.longestFocusSeconds) {
				day.longestFocusSeconds = this.#currentFocusSeconds;
			}

			const prev = day.byTarget[target.key];
			day.byTarget[target.key] = {
				key: target.key,
				kind: target.kind,
				label: this.#pickBetterTargetLabel(target, prev?.label),
				appId: target.appId,
				...(target.host ? { host: target.host } : {}),
				category: this.#categoryOverrides[target.key] ?? target.category,
				seconds: (prev?.seconds ?? 0) + deltaSec,
				launches: prev ? Math.max(1, prev.launches) : 1,
				iconName: target.iconName ?? prev?.iconName ?? null,
				iconPath: target.iconPath ?? prev?.iconPath ?? null,
				lastSeenMs: chunk.endMs
			};

			updatedDays[chunk.dateKey] = day;
		}
		this.#daysByDate = updatedDays;
	}

	#checkNudges(target: ScreenTimeTarget, nowMs: number): void {
		const notifs = this.#ctx?.useOptional<NotificationsContract>('notifications');
		const notify = notifs?.notify?.bind(notifs);
		const dayKey = this.#todayKey;

		// 1. Daily Goal (85% warning + 100% reached)
		if (notify && this.#dailyGoalEnabled && this.#dailyGoalMinutes > 0) {
			const goalSec = this.#dailyGoalMinutes * 60;
			const todaySec = this.todayTotalSeconds;
			if (todaySec >= goalSec && this.#dailyGoalHitDay !== dayKey) {
				this.#dailyGoalHitDay = dayKey;
				this.#dailyGoalWarnDay = dayKey;
				notify({
					appName: 'Screen Time',
					summary: 'Daily Screen Time Goal Reached',
					body: `You've been active for ${formatDurationCompact(todaySec)} today (goal: ${formatDurationCompact(goalSec)}).`,
					appIcon: 'hourglass_top',
					category: 'wellbeing',
					replacesKey: 'screen-time:daily-goal'
				});
			} else if (
				todaySec >= goalSec * 0.85 &&
				todaySec < goalSec &&
				this.#dailyGoalWarnDay !== dayKey
			) {
				this.#dailyGoalWarnDay = dayKey;
				const remSec = Math.max(60, goalSec - todaySec);
				notify({
					appName: 'Screen Time',
					summary: 'Approaching Daily Screen Time Goal',
					body: `${formatDurationCompact(remSec)} left in today's ${formatDurationCompact(goalSec)} budget.`,
					appIcon: 'hourglass_top',
					category: 'wellbeing',
					replacesKey: 'screen-time:daily-goal'
				});
			}
		}

		// 2. Per-app / per-site daily limits
		const rule = this.#limits[target.key];
		if (notify && rule && rule.limitMinutes > 0) {
			const isSnoozed = Boolean(rule.snoozedUntilMs && rule.snoozedUntilMs > nowMs);
			if (!isSnoozed) {
				const usedSec = this.#daysByDate[dayKey]?.byTarget[target.key]?.seconds ?? 0;
				const limitSec = rule.limitMinutes * 60;
				if (usedSec >= limitSec && this.#targetHitDay.get(target.key) !== dayKey) {
					this.#targetHitDay.set(target.key, dayKey);
					this.#targetWarnDay.set(target.key, dayKey);
					notify({
						appName: 'Screen Time',
						summary: `${target.label} Limit Reached`,
						body: `Used ${formatDurationCompact(usedSec)} of your ${formatDurationCompact(limitSec)} daily limit.`,
						appIcon: target.iconName ?? 'hourglass_disabled',
						imagePath: target.iconPath ?? null,
						urgency: 1,
						category: 'wellbeing',
						replacesKey: `screen-time:limit:${target.key}`,
						actions: [{ id: 'snooze-15', label: 'Snooze 15m' }],
						onAction: (aid) => {
							if (aid === 'snooze-15') {
								this.snoozeTargetLimit(target.key, 15);
							}
						}
					});
				} else if (
					rule.limitMinutes >= 10 &&
					limitSec - usedSec <= 300 &&
					usedSec < limitSec &&
					this.#targetWarnDay.get(target.key) !== dayKey
				) {
					this.#targetWarnDay.set(target.key, dayKey);
					notify({
						appName: 'Screen Time',
						summary: `5m Left in ${target.label}`,
						body: `Daily limit of ${formatDurationCompact(limitSec)} is nearly reached.`,
						appIcon: target.iconName ?? 'hourglass_top',
						imagePath: target.iconPath ?? null,
						category: 'wellbeing',
						replacesKey: `screen-time:limit:${target.key}`
					});
				}
			}
		}

		// 3. Eye-break interval reminder (20-20-20)
		if (notify && this.#breakRemindersEnabled && this.#breakIntervalMinutes > 0) {
			const intervalSec = this.#breakIntervalMinutes * 60;
			if (this.#breakElapsedSeconds >= intervalSec) {
				this.#breakElapsedSeconds = 0;
				notify({
					appName: 'Screen Time',
					summary: 'Time for a 20-Second Eye Break',
					body: `You've focused continuously for ${this.#breakIntervalMinutes} minutes. Look 20 ft away and stretch.`,
					appIcon: 'visibility',
					category: 'wellbeing',
					replacesKey: 'screen-time:break'
				});
			}
		}
	}

	setPaused(paused: boolean): void {
		const next = Boolean(paused);
		if (next === this.#paused) return;
		this.sampleNow(this.#now());
		this.#paused = next;
		if (next) {
			this.#activeTarget = null;
			this.#currentFocusSeconds = 0;
		} else {
			this.#lastTickMs = this.#now();
			this.sampleNow(this.#lastTickMs);
		}
		this.#syncTimerState();
		this.#persistNow();
	}

	setDailyGoal(enabled: boolean, minutes?: number): void {
		this.#dailyGoalEnabled = Boolean(enabled);
		if (minutes !== undefined && Number.isFinite(minutes)) {
			this.#dailyGoalMinutes = Math.max(15, Math.min(1440, Math.round(minutes)));
		}
		if (this.#started) this.#syncTimerState();
		this.#persistNow();
	}

	setTargetLimit(key: string, limitMinutes: number | null): void {
		const clean = String(key ?? '').trim();
		if (!clean) return;
		const next = { ...this.#limits };
		if (limitMinutes === null || !Number.isFinite(limitMinutes) || limitMinutes <= 0) {
			delete next[clean];
		} else {
			next[clean] = {
				key: clean,
				limitMinutes: Math.max(1, Math.min(1440, Math.round(limitMinutes))),
				snoozedUntilMs: null
			};
		}
		this.#targetWarnDay.delete(clean);
		this.#targetHitDay.delete(clean);
		this.#limits = next;
		if (this.#started) this.#syncTimerState();
		this.#persistNow();
	}

	snoozeTargetLimit(key: string, minutes = 15): void {
		const clean = String(key ?? '').trim();
		const prev = this.#limits[clean];
		if (!clean || !prev) return;
		const snoozeMs = Math.max(1, Math.min(240, Math.round(minutes))) * 60_000;
		this.#limits = {
			...this.#limits,
			[clean]: {
				...prev,
				snoozedUntilMs: this.#now() + snoozeMs
			}
		};
		this.#targetHitDay.delete(clean);
		if (this.#started) this.#syncTimerState();
		this.#persistNow();
	}

	setTargetCategory(key: string, category: ScreenTimeCategory): void {
		const clean = String(key ?? '').trim();
		if (!clean) return;
		this.#categoryOverrides = {
			...this.#categoryOverrides,
			[clean]: category
		};
		this.#persistNow();
	}

	resetToday(): void {
		this.#daysByDate = {
			...this.#daysByDate,
			[this.#todayKey]: createEmptyDailyRecord()
		};
		this.#currentFocusSeconds = 0;
		this.#breakElapsedSeconds = 0;
		this.#dailyGoalWarnDay = '';
		this.#dailyGoalHitDay = '';
		this.#targetWarnDay.clear();
		this.#targetHitDay.clear();
		this.#lastTickMs = this.#now();
		this.#persistNow();
	}

	getDaySnapshot(dateKey: string): ScreenTimePeriodSummary {
		return this.getRangeSummary('day', dateKey);
	}

	getRangeSummary(
		mode: ScreenTimeRangeMode,
		anchorDateKey: string = this.#todayKey
	): ScreenTimePeriodSummary {
		const nowMs = this.#now();
		const liveSec = this.#liveActiveElapsedSec(nowMs);
		return buildPeriodSummary(this.#daysByDate, mode, anchorDateKey, this.#todayKey, {
			activeTargetKey: this.#activeTarget?.key ?? null,
			liveSec,
			liveLongestFocusSeconds: this.#currentFocusSeconds + liveSec,
			nowMs,
			limits: this.#limits,
			categoryOverrides: this.#categoryOverrides
		});
	}

	exportJson(): string {
		return JSON.stringify(
			{
				exportedAt: new Date(this.#now()).toISOString(),
				todayKey: this.#todayKey,
				todayTotalSeconds: this.todayTotalSeconds,
				weekAverageSeconds: this.weekAverageSeconds,
				limits: this.#limits,
				days: this.#daysByDate
			},
			null,
			2
		);
	}

	#buildPersistPayload(): PersistedScreenTimeState {
		return {
			paused: this.#paused,
			dailyGoalEnabled: this.#dailyGoalEnabled,
			dailyGoalMinutes: this.#dailyGoalMinutes,
			breakRemindersEnabled: this.#breakRemindersEnabled,
			breakIntervalMinutes: this.#breakIntervalMinutes,
			limits: this.#limits,
			categoryOverrides: this.#categoryOverrides,
			days: pruneDailyHistory(this.#daysByDate, this.#todayKey, this.#retentionDays)
		};
	}

	#schedulePersist(): void {
		this.#dirty = false;
		this.#store.set(this.#buildPersistPayload());
	}

	#persistNow(): void {
		this.#dirty = false;
		this.#store.set(this.#buildPersistPayload());
		this.#store.flush();
	}

	#flushToDisk(): void {
		if (this.#dirty) {
			this.#store.set(this.#buildPersistPayload());
			this.#dirty = false;
		}
		this.#store.flush();
	}
}
