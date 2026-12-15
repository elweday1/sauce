/**
 * Dash Host Container Module (`src/modules/dash/index.ts`).
 * Pure executable `ModuleBehavior` hooks; static metadata & dependencies live in `manifest.json`.
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import type {
	BatteryContract,
	CalendarContract,
	MediaContract,
	NotificationsContract,
	SessionContract
} from './deps.types.ts';
import { dashGrid } from './dash-grid.svelte.ts';
import {
	dashTools,
	resolveDashChildren,
	type ActivityPayload
} from './dash-tools.svelte.ts';

export {
	computeDashGridWidth,
	computeRowSpanHeight,
	DASH_ADD_SUBPAGE_ID,
	DASH_COL_GAP,
	DASH_GRID_COLS,
	DASH_ROW_GAP,
	DASH_ROW_HEIGHT,
	DASH_WIDGET_CATALOG,
	DEFAULT_DASH_LAYOUT,
	dashGrid,
	DashGridStore,
	getDashWidgetDef,
	isDashWidgetId,
	snapAllowedNumber,
	type DashWidgetDef,
	type DashWidgetId,
	type DashWidgetItem
} from './dash-grid.svelte.ts';

export {
	dashTools,
	DashToolsService,
	formatMmSs,
	formatScreenTime,
	formatStopwatch,
	formatWorldClock,
	isSafeMeetingUrl,
	isValidTimezone,
	openMeetingUrl,
	parseDashConfig,
	resolveDashChildren,
	WORLD_CLOCK_PRESETS,
	type ActivityPayload,
	type DashConfig,
	type LiveActivityItem,
	type PomodoroPhase,
	type StopwatchLap,
	type TimerKind,
	type WellbeingReminder,
	type WellbeingReminderKind,
	type WorldClockDisplay,
	type WorldClockEntry
} from './dash-tools.svelte.ts';

const LEGACY_TAB_ALIASES: Record<string, string> = {
	overview: 'today',
	'clock-tools': 'focus',
	timer: 'focus',
	stopwatch: 'focus'
};

function resolveDashTab(tab?: string): string | undefined {
	const clean = tab?.trim();
	if (!clean) return undefined;
	return LEGACY_TAB_ALIASES[clean.toLowerCase()] ?? clean;
}

function parseDurationSeconds(arg: string): number | null {
	const clean = arg.trim().toLowerCase();
	if (!clean) return null;
	const m = clean.match(/^(\d+(?:\.\d+)?)(s|m|h)?$/);
	if (!m) return null;
	const value = Number(m[1]);
	if (!Number.isFinite(value) || value <= 0) return null;
	const unit = m[2] ?? 's';
	if (unit === 'h') return Math.round(value * 3600);
	if (unit === 'm') return Math.round(value * 60);
	return Math.round(value);
}

export const dashModule: ModuleBehavior<Record<string, unknown>> = {
	children(config) {
		return resolveDashChildren(config);
	},

	surfaces: {
		pill: () => import('./DashPill.svelte'),
		panel: () => import('./DashPanel.svelte')
	},

	style: async () => (await import('./style.css')).default,

	start(ctx: ModuleContext<Record<string, unknown>>) {
		dashGrid.bindContext(ctx);
		dashGrid.ensureInitialized();
		dashTools.configure(ctx.config, ctx, {
			calendar: ctx.useOptional<CalendarContract>('calendar') ?? null,
			session: ctx.useOptional<SessionContract>('session') ?? null,
			notifications: ctx.useOptional<NotificationsContract>('notifications') ?? null,
			battery: ctx.useOptional<BatteryContract>('battery') ?? null,
			media: ctx.useOptional<MediaContract>('media') ?? null
		});

		const offActivity = ctx.on<ActivityPayload>('activity', (_data, ev) => {
			dashTools.bindActivityHandle(ev);
		});

		const offCloseAll = ctx.on('surface:close-all', () => {
			dashGrid.resetSubpages();
			dashGrid.toggleEditMode(false);
			dashTools.setPanelOpen(false);
			ctx.emit('panel:close', { id: 'dash' });
		});

		return () => {
			offActivity?.();
			offCloseAll();
			dashTools.clearActivities();
			dashTools.teardown();
			dashGrid.teardown();
		};
	},

	ipc(ctx) {
		return {
			toggle: (tab?: string) => {
				const resolved = resolveDashTab(tab);
				if (resolved) dashTools.activeTab = resolved;
				ctx?.emit('panel:toggle', { id: 'dash', subpage: resolved });
				return { ok: true, tab: dashTools.activeTab };
			},
			open: (tab?: string) => {
				const resolved = resolveDashTab(tab);
				if (resolved) dashTools.activeTab = resolved;
				ctx?.emit('panel:open', { id: 'dash', subpage: resolved });
				return { ok: true, tab: dashTools.activeTab };
			},
			close: () => {
				ctx?.emit('panel:close', { id: 'dash' });
				return { ok: true };
			},
			timer: (arg?: string, label?: string) => {
				if (!arg) {
					return {
						running: dashTools.timerRunning,
						remainingSec: Math.ceil(dashTools.timerRemainingSec),
						totalSec: dashTools.timerTotalSec,
						label: dashTools.timerLabel
					};
				}
				const lower = arg.trim().toLowerCase();
				if (lower === 'pause') {
					dashTools.pauseTimer();
				} else if (lower === 'resume' || lower === 'start') {
					dashTools.resumeTimer();
				} else if (lower === 'toggle') {
					dashTools.toggleTimer();
				} else if (lower === 'reset' || lower === 'stop') {
					dashTools.resetTimer();
				} else if (lower === 'pomodoro' || lower === 'pomo') {
					dashTools.startPomodoro('focus');
				} else {
					const sec = parseDurationSeconds(arg);
					if (sec === null) {
						return {
							ok: false,
							error: `Invalid timer duration "${arg}". Pass seconds (e.g. 300) or pause|resume|reset|pomodoro.`
						};
					}
					dashTools.startTimerSec(sec, label?.trim() || 'Timer');
				}
				return {
					ok: true,
					running: dashTools.timerRunning,
					remainingSec: Math.ceil(dashTools.timerRemainingSec),
					totalSec: dashTools.timerTotalSec,
					label: dashTools.timerLabel
				};
			},
			stopwatch: (cmd?: string) => {
				const lower = (cmd ?? '').trim().toLowerCase();
				if (lower === 'start') dashTools.startStopwatch();
				else if (lower === 'pause' || lower === 'stop') dashTools.pauseStopwatch();
				else if (lower === 'toggle') dashTools.toggleStopwatch();
				else if (lower === 'reset') dashTools.resetStopwatch();
				else if (lower === 'lap') dashTools.lapStopwatch();
				else {
					return {
						ok: false,
						error: 'Usage: dash stopwatch <start|pause|toggle|reset|lap>'
					};
				}
				return {
					ok: true,
					running: dashTools.swRunning,
					elapsedMs: dashTools.swElapsedMs,
					laps: dashTools.swLaps.length
				};
			},
			status: () => ({
				open: dashTools.panelOpen,
				activeTab: dashTools.activeTab,
				widgets: dashGrid.items.map((w) => ({ id: w.id, span: w.span, rowSpan: w.rowSpan })),
				timer: {
					kind: dashTools.timerKind,
					running: dashTools.timerRunning,
					remainingSec: Math.ceil(dashTools.timerRemainingSec),
					totalSec: dashTools.timerTotalSec,
					label: dashTools.timerLabel,
					pomodoroCycles: dashTools.pomodoroCycles
				},
				stopwatch: {
					running: dashTools.swRunning,
					elapsedMs: dashTools.swElapsedMs,
					laps: dashTools.swLaps.length
				},
				wellbeing: {
					activeMinutesToday: dashTools.activeMinutesToday,
					dailyLimitEnabled: dashTools.dailyLimitEnabled,
					dailyLimitMinutes: dashTools.dailyLimitMinutes,
					activeReminder: dashTools.activeReminder
				},
				nextMeeting: dashTools.calendar?.nextMeeting ?? null
			})
		};
	}
};

export default dashModule;
