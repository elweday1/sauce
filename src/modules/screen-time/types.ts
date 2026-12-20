export type ScreenTimeCategory =
	| 'dev'
	| 'web'
	| 'social'
	| 'communication'
	| 'media'
	| 'productivity'
	| 'gaming'
	| 'other';

export type ScreenTimeTargetKind = 'app' | 'site';

export type ScreenTimeRangeMode = 'day' | 'week' | 'month';

export interface ScreenTimePeriodBar {
	readonly index: number;
	readonly label: string;
	readonly tooltip: string;
	readonly seconds: number;
	readonly isCurrent: boolean;
	readonly dateKey?: string;
	readonly topLabel?: string | null;
}

export interface ScreenTimePeriodSummary {
	readonly mode: ScreenTimeRangeMode;
	readonly anchorDateKey: string;
	readonly startDateKey: string;
	readonly endDateKey: string;
	readonly label: string;
	readonly isCurrent: boolean;
	readonly totalSeconds: number;
	readonly averageSeconds: number;
	readonly activeDays: number;
	readonly switches: number;
	readonly longestFocusSeconds: number;
	readonly hourlySeconds: readonly number[];
	readonly entries: readonly ScreenTimeUsageEntry[];
	readonly categories: readonly ScreenTimeCategorySummary[];
	readonly bars: readonly ScreenTimePeriodBar[];
}

export interface ScreenTimeTarget {
	readonly key: string;
	readonly kind: ScreenTimeTargetKind;
	readonly label: string;
	readonly appId: string;
	readonly host?: string;
	readonly category: ScreenTimeCategory;
	readonly iconName?: string | null;
	readonly iconPath?: string | null;
}

export interface ScreenTimeUsageEntry {
	readonly key: string;
	readonly kind: ScreenTimeTargetKind;
	readonly label: string;
	readonly appId: string;
	readonly host?: string;
	readonly category: ScreenTimeCategory;
	readonly seconds: number;
	readonly share: number;
	readonly launches: number;
	readonly iconName?: string | null;
	readonly iconPath?: string | null;
	readonly limitMinutes: number | null;
	readonly snoozedUntilMs: number | null;
	readonly remainingSeconds: number | null;
	readonly overLimit: boolean;
}

export interface ScreenTimeCategorySummary {
	readonly category: ScreenTimeCategory;
	readonly label: string;
	readonly seconds: number;
	readonly share: number;
}

export interface ScreenTimeDaySummary {
	readonly dateKey: string;
	readonly label: string;
	readonly totalSeconds: number;
	readonly switches: number;
	readonly longestFocusSeconds: number;
	readonly topLabel: string | null;
}

export interface ScreenTimeDailyRecord {
	totalSeconds: number;
	hourlySeconds: number[];
	byTarget: Record<
		string,
		{
			key: string;
			kind: ScreenTimeTargetKind;
			label: string;
			appId: string;
			host?: string;
			category: ScreenTimeCategory;
			seconds: number;
			launches: number;
			iconName?: string | null;
			iconPath?: string | null;
			lastSeenMs: number;
		}
	>;
	switches: number;
	longestFocusSeconds: number;
}

export interface ScreenTimeLimitRule {
	readonly key: string;
	readonly limitMinutes: number;
	readonly snoozedUntilMs?: number | null;
}

export interface ScreenTimeModuleConfig {
	[key: string]: unknown;
	enabled?: boolean;
	paused?: boolean;
	dailyGoalEnabled?: boolean;
	'daily-goal-enabled'?: boolean;
	dailyGoalMinutes?: number;
	'daily-goal-minutes'?: number;
	breakRemindersEnabled?: boolean;
	'break-reminders-enabled'?: boolean;
	breakIntervalMinutes?: number;
	'break-interval-minutes'?: number;
	retentionDays?: number;
	'retention-days'?: number;
}

export interface ScreenTimeContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly paused: boolean;
	readonly trackingActive: boolean;
	readonly activeTarget: ScreenTimeTarget | null;
	readonly todayKey: string;
	readonly todayTotalSeconds: number;
	readonly todayHourlySeconds: readonly number[];
	readonly todayEntries: readonly ScreenTimeUsageEntry[];
	readonly todayCategories: readonly ScreenTimeCategorySummary[];
	readonly todaySwitches: number;
	readonly todayLongestFocusSeconds: number;
	readonly weekDays: readonly ScreenTimeDaySummary[];
	readonly weekAverageSeconds: number;
	readonly dailyGoalEnabled: boolean;
	readonly dailyGoalMinutes: number;
	readonly dailyGoalProgress: number;
	readonly dailyGoalExceeded: boolean;
	readonly breakRemindersEnabled: boolean;
	readonly breakIntervalMinutes: number;
	readonly breakElapsedSeconds: number;
	readonly limits: Readonly<Record<string, ScreenTimeLimitRule>>;
	readonly categoryOverrides: Readonly<Record<string, ScreenTimeCategory>>;
	setPaused(paused: boolean): void;
	setDailyGoal(enabled: boolean, minutes?: number): void;
	setTargetLimit(key: string, limitMinutes: number | null): void;
	snoozeTargetLimit(key: string, minutes?: number): void;
	setTargetCategory(key: string, category: ScreenTimeCategory): void;
	resetToday(): void;
	getDaySnapshot(dateKey: string): ScreenTimePeriodSummary;
	getRangeSummary(mode: ScreenTimeRangeMode, anchorDateKey?: string): ScreenTimePeriodSummary;
	exportJson(): string;
	syncSettings(): void;
}
