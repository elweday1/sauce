import {
	defineSettings,
	live,
	owned,
	type IpcActionMetaMap,
	type IpcHandlerMap,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { CATEGORY_LABELS, formatDurationCompact } from './analytics.ts';
import type {
	LauncherContract,
	LauncherSearchProvider,
	LauncherSearchResult
} from './deps.types.ts';
import { ScreenTimeProvider } from './provider.svelte.ts';
import type { ScreenTimeContract, ScreenTimeModuleConfig, ScreenTimeUsageEntry } from './types.ts';

let activeCtx: ModuleContext<ScreenTimeModuleConfig> | null = null;

export function getScreenTimeContext(): ModuleContext<ScreenTimeModuleConfig> | null {
	return activeCtx;
}

const SCREEN_TIME_IPC_META: IpcActionMetaMap = {
	status: {
		label: 'Screen Time Status',
		description: 'Report live tracking status, today total, daily goal progress, and break timer',
		bindable: false
	},
	today: {
		label: 'Today Screen Time Breakdown',
		description: 'Return hourly activity buckets, category breakdown, and per-app/site usage today',
		bindable: false
	},
	week: {
		label: '7-Day Screen Time Summary',
		description: 'Return the trailing 7-day daily totals and average',
		bindable: false
	},
	'set-limit': {
		label: 'Set App or Website Daily Limit',
		description: 'Set or clear a daily limit (in minutes, or off/0) for an app key, site, or label',
		argsHint: '<target> <minutes|off>',
		bindable: false
	},
	pause: {
		label: 'Pause Screen Time Tracking',
		description: 'Pause active screen time tracking until resumed',
		bindable: true,
		phrases: ['pause screen time', 'pause usage tracking']
	},
	resume: {
		label: 'Resume Screen Time Tracking',
		description: 'Resume active screen time tracking',
		bindable: true,
		phrases: ['resume screen time', 'resume usage tracking']
	},
	'reset-today': {
		label: 'Reset Today Screen Time',
		description: 'Clear all recorded usage for today',
		bindable: false
	},
	export: {
		label: 'Export Screen Time JSON',
		description: 'Return full persisted screen time history and rules as JSON',
		bindable: false
	}
};

function requireProvider(ctx: ModuleContext<ScreenTimeModuleConfig>): ScreenTimeContract {
	const p = ctx.useOptional<ScreenTimeContract>('screen-time');
	if (!p) throw new Error('Screen Time provider is not active');
	return p;
}

function resolveTargetKey(
	provider: ScreenTimeContract,
	rawTarget: string
): { readonly key: string; readonly label: string } {
	const q = rawTarget.trim().toLowerCase();
	if (!q) {
		throw new Error('Usage: screen-time set-limit <target> <minutes|off>');
	}
	const entries = provider.todayEntries;
	const exact = entries.find(
		(e) =>
			e.key.toLowerCase() === q ||
			e.label.toLowerCase() === q ||
			e.appId.toLowerCase() === q ||
			(e.host ? e.host.toLowerCase() === q : false)
	);
	if (exact) return { key: exact.key, label: exact.label };

	const partial = entries.find(
		(e) =>
			e.key.toLowerCase().includes(q) ||
			e.label.toLowerCase().includes(q) ||
			e.appId.toLowerCase().includes(q) ||
			(e.host ? e.host.toLowerCase().includes(q) : false)
	);
	if (partial) return { key: partial.key, label: partial.label };

	if (q.startsWith('app:') || q.startsWith('site:')) {
		return { key: q, label: q };
	}
	if (q.includes('.') && !q.includes(' ')) {
		return { key: `site:${q}`, label: q };
	}
	return { key: `app:${q}`, label: rawTarget.trim() };
}

function buildScreenTimeIpcHandlers(
	ctx: ModuleContext<ScreenTimeModuleConfig>
): IpcHandlerMap {
	return {
		status() {
			const p = requireProvider(ctx);
			return {
				paused: p.paused,
				trackingActive: p.trackingActive,
				activeTarget: p.activeTarget,
				todayKey: p.todayKey,
				todayTotalSeconds: p.todayTotalSeconds,
				todayFormatted: formatDurationCompact(p.todayTotalSeconds),
				dailyGoalEnabled: p.dailyGoalEnabled,
				dailyGoalMinutes: p.dailyGoalMinutes,
				dailyGoalProgress: p.dailyGoalProgress,
				dailyGoalExceeded: p.dailyGoalExceeded,
				breakRemindersEnabled: p.breakRemindersEnabled,
				breakIntervalMinutes: p.breakIntervalMinutes,
				breakElapsedSeconds: p.breakElapsedSeconds,
				limitCount: Object.keys(p.limits).length
			};
		},
		today() {
			const p = requireProvider(ctx);
			return {
				dateKey: p.todayKey,
				totalSeconds: p.todayTotalSeconds,
				formatted: formatDurationCompact(p.todayTotalSeconds),
				hourlySeconds: p.todayHourlySeconds,
				switches: p.todaySwitches,
				longestFocusSeconds: p.todayLongestFocusSeconds,
				categories: p.todayCategories,
				entries: p.todayEntries
			};
		},
		week() {
			const p = requireProvider(ctx);
			return {
				averageSeconds: p.weekAverageSeconds,
				averageFormatted: formatDurationCompact(p.weekAverageSeconds),
				days: p.weekDays
			};
		},
		'set-limit'(targetArg?: string, minutesArg?: string) {
			const p = requireProvider(ctx);
			const targetStr = String(targetArg ?? '').trim();
			const minsRaw = String(minutesArg ?? '').trim().toLowerCase();
			if (!targetStr || !minsRaw) {
				throw new Error('Usage: screen-time set-limit <target> <minutes|off>');
			}
			const resolved = resolveTargetKey(p, targetStr);
			if (minsRaw === 'off' || minsRaw === 'none' || minsRaw === 'clear' || minsRaw === '0') {
				p.setTargetLimit(resolved.key, null);
				return { key: resolved.key, label: resolved.label, limitMinutes: null };
			}
			const mins = Number(minsRaw);
			if (!Number.isFinite(mins) || mins <= 0 || mins > 1440) {
				throw new Error(`Invalid limit minutes "${minutesArg}". Use 1..1440 or "off".`);
			}
			const rounded = Math.round(mins);
			p.setTargetLimit(resolved.key, rounded);
			return { key: resolved.key, label: resolved.label, limitMinutes: rounded };
		},
		pause() {
			const p = requireProvider(ctx);
			p.setPaused(true);
			return { paused: true };
		},
		resume() {
			const p = requireProvider(ctx);
			p.setPaused(false);
			return { paused: false };
		},
		'reset-today'() {
			const p = requireProvider(ctx);
			p.resetToday();
			return { reset: true, todayKey: p.todayKey };
		},
		export() {
			const p = requireProvider(ctx);
			return JSON.parse(p.exportJson()) as Record<string, unknown>;
		}
	};
}

function buildEntryActionItems(
	provider: ScreenTimeContract,
	entry: ScreenTimeUsageEntry,
	closeLauncher: () => void
): NonNullable<LauncherSearchResult['actionPanel']>['items'] {
	const items: Array<NonNullable<LauncherSearchResult['actionPanel']>['items'][number]> = [
		{
			kind: 'action',
			id: `st-limit-30:${entry.key}`,
			title: 'Set 30m Daily Limit',
			icon: 'Clock',
			actionType: 'callback',
			onAction: () => {
				provider.setTargetLimit(entry.key, 30);
				closeLauncher();
			}
		},
		{
			kind: 'action',
			id: `st-limit-60:${entry.key}`,
			title: 'Set 1h Daily Limit',
			icon: 'Clock',
			actionType: 'callback',
			onAction: () => {
				provider.setTargetLimit(entry.key, 60);
				closeLauncher();
			}
		}
	];
	if (entry.overLimit) {
		items.push({
			kind: 'action',
			id: `st-snooze-15:${entry.key}`,
			title: 'Snooze Limit 15m',
			icon: 'BellOff',
			actionType: 'callback',
			onAction: () => {
				provider.snoozeTargetLimit(entry.key, 15);
				closeLauncher();
			}
		});
	}
	if (entry.limitMinutes !== null) {
		items.push({
			kind: 'action',
			id: `st-clear-limit:${entry.key}`,
			title: 'Remove Daily Limit',
			icon: 'Trash',
			actionType: 'callback',
			onAction: () => {
				provider.setTargetLimit(entry.key, null);
				closeLauncher();
			}
		});
	}
	return items;
}

function createScreenTimeLauncherProvider(
	provider: ScreenTimeContract,
	ctx: ModuleContext<ScreenTimeModuleConfig>
): LauncherSearchProvider {
	const closeLauncher = () => ctx.emit('launcher:close');
	const openPanel = () => {
		closeLauncher();
		ctx.emit('bar:open-panel', { id: 'screen-time' });
	};

	return {
		id: 'screen-time',
		name: 'Screen Time',
		categories: ['action'],
		priority: 68,
		search(text: string): LauncherSearchResult[] {
			const raw = String(text ?? '').trim().toLowerCase();
			if (!raw) return [];

			const isPrefix = raw.startsWith('st:') || raw.startsWith('screen:');
			const body = isPrefix ? raw.replace(/^(st|screen):/, '').trim() : raw;

			const summaryKeywords =
				'screen time digital wellbeing usage focus break stats today limits';
			const matchesSummary =
				isPrefix ||
				summaryKeywords.includes(body) ||
				body.includes('screen time') ||
				body.includes('wellbeing');

			const results: LauncherSearchResult[] = [];

			if (matchesSummary) {
				const active = provider.activeTarget;
				const sub = provider.paused
					? `${formatDurationCompact(provider.todayTotalSeconds)} today · Tracking paused`
					: active
						? `${formatDurationCompact(provider.todayTotalSeconds)} today · Active: ${active.label}`
						: `${formatDurationCompact(provider.todayTotalSeconds)} today · ${provider.todaySwitches} switches`;

				results.push({
					id: 'screen-time:open',
					provider: 'screen-time',
					title: 'Screen Time & Wellbeing',
					subtitle: sub,
					irIcon: 'Hourglass',
					score: isPrefix ? 980 : 860,
					category: 'action',
					accessories: [{ text: formatDurationCompact(provider.todayTotalSeconds) }],
					activate: openPanel
				});

				results.push({
					id: 'screen-time:toggle-pause',
					provider: 'screen-time',
					title: provider.paused
						? 'Resume Screen Time Tracking'
						: 'Pause Screen Time Tracking',
					subtitle: provider.paused
						? 'Continue measuring active apps & websites'
						: 'Temporarily suspend screen time counting',
					irIcon: provider.paused ? 'Play' : 'Pause',
					score: body.includes('pause') || body.includes('resume') ? 940 : 720,
					category: 'action',
					activate: () => {
						provider.setPaused(!provider.paused);
						closeLauncher();
					}
				});

				if (body.includes('reset')) {
					results.push({
						id: 'screen-time:reset-today',
						provider: 'screen-time',
						title: "Reset Today's Screen Time",
						subtitle: `Clear ${formatDurationCompact(provider.todayTotalSeconds)} recorded today`,
						irIcon: 'Trash',
						score: 790,
						category: 'action',
						activate: () => {
							provider.resetToday();
							closeLauncher();
						}
					});
				}
			}

			if (isPrefix || matchesSummary || body.length >= 3) {
				const matchingEntries = provider.todayEntries
					.filter((entry) => {
						if (isPrefix && !body) return true;
						if (matchesSummary && !body) return true;
						return (
							entry.label.toLowerCase().includes(body) ||
							(entry.host ? entry.host.toLowerCase().includes(body) : false) ||
							entry.appId.toLowerCase().includes(body)
						);
					})
					.slice(0, isPrefix ? 6 : 3);

				for (let i = 0; i < matchingEntries.length; i++) {
					const entry = matchingEntries[i];
					const accessories: NonNullable<LauncherSearchResult['accessories']> = [
						{ text: formatDurationCompact(entry.seconds) },
						...(entry.limitMinutes !== null
							? [
									{
										tag: {
											value: entry.overLimit
												? 'Over limit'
												: `${entry.limitMinutes}m limit`,
											color: entry.overLimit ? 'red' : 'blue'
										}
									}
								]
							: [])
					];

					results.push({
						id: `screen-time:entry:${entry.key}`,
						provider: 'screen-time',
						title: `Screen Time: ${entry.label}`,
						subtitle: `${CATEGORY_LABELS[entry.category]} · ${formatDurationCompact(entry.seconds)} today`,
						...(entry.iconPath || (entry.iconName && entry.iconName.trim())
							? { icon: entry.iconPath || entry.iconName || undefined }
							: {}),
						irIcon: entry.kind === 'site' ? 'Globe' : 'Hourglass',
						score: (isPrefix ? 900 : 610) - i * 10,
						category: 'action',
						accessories,
						actionPanel: {
							title: entry.label,
							items: buildEntryActionItems(provider, entry, closeLauncher)
						},
						activate: openPanel
					});
				}
			}

			return results;
		}
	};
}

export const screenTimeModule: ModuleBehavior<ScreenTimeModuleConfig> = {
	surfaces: {
		pill: () => import('./ScreenTimePill.svelte'),
		panel: () => import('./ScreenTimePanel.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'screen-time',
		page: 'workspace/screen-time',
		pages: [
			{
				id: 'workspace/screen-time',
				category: 'workspace',
				label: 'Screen Time & Wellbeing',
				description:
					'Track active app and website usage, set daily goals and per-target limits, and get 20-20-20 eye-break reminders',
				icon: 'hourglass_top',
				order: 52,
				keywords: [
					'screen time',
					'wellbeing',
					'digital wellbeing',
					'usage',
					'limits',
					'focus',
					'eye break',
					'20-20-20',
					'habits',
					'timer'
				],
				relatedPages: ['workspace/notifications', 'workspace/bar', 'workspace/clock-weather']
			}
		],
		groups: [
			{
				id: 'screen-time-tracking',
				page: 'workspace/screen-time',
				title: 'Tracking & Daily Goal',
				description:
					'Automatically counts active focused windows and websites (pauses while locked, sleeping, or screen off).',
				order: 10,
				fields: [
					live.toggle('paused', {
						label: 'Pause Tracking',
						description: 'Temporarily stop accumulating active screen time without losing history',
						icon: 'pause_circle',
						keywords: ['pause', 'stop', 'screen time', 'tracking', 'privacy'],
						get: (ctx) => Boolean(ctx?.useOptional<ScreenTimeContract>('screen-time')?.paused),
						set: (val, ctx) => {
							ctx?.useOptional<ScreenTimeContract>('screen-time')?.setPaused(Boolean(val));
						}
					}),
					owned.toggle('dailyGoalEnabled', false, {
						label: 'Daily Screen Time Goal',
						description: 'Show daily goal progress in the bar & panel and notify at 85% and 100%',
						icon: 'flag',
						keywords: ['daily goal', 'limit', 'target', 'wellbeing', 'alert']
					}),
					owned.slider('dailyGoalMinutes', 480, {
						label: 'Daily Goal Limit',
						description: 'Target daily active screen time budget before warning',
						icon: 'timer',
						min: 30,
						max: 720,
						step: 15,
						unit: 'min',
						keywords: ['daily goal', 'minutes', 'hours', 'budget', 'limit']
					})
				]
			},
			{
				id: 'screen-time-wellbeing',
				page: 'workspace/screen-time',
				title: 'Eye Health & Retention',
				description: 'Gentle 20-20-20 eye-break nudges and local usage history retention.',
				order: 20,
				fields: [
					owned.toggle('breakRemindersEnabled', false, {
						label: '20-20-20 Eye Break Reminders',
						description:
							'Notify every break interval to look 20 feet away for 20 seconds; resets automatically after 3 minutes idle/locked',
						icon: 'visibility',
						keywords: ['eye break', '20-20-20', 'break', 'reminder', 'rest', 'eyes']
					}),
					owned.slider('breakIntervalMinutes', 20, {
						label: 'Break Reminder Interval',
						description: 'Minutes of continuous active screen use between eye-break reminders',
						icon: 'notifications_active',
						min: 10,
						max: 90,
						step: 5,
						unit: 'min',
						keywords: ['break', 'interval', 'reminder', 'minutes']
					}),
					owned.slider('retentionDays', 30, {
						label: 'History Retention',
						description: 'Number of days of local usage statistics stored in ~/.local/state/shell',
						icon: 'history',
						min: 7,
						max: 180,
						step: 1,
						unit: 'days',
						keywords: ['history', 'retention', 'days', 'storage', 'privacy']
					})
				]
			}
		],
		panes: [
			{
				id: 'screen-time-overview',
				page: 'workspace/screen-time',
				title: 'Usage & App Limits',
				order: 30,
				seamless: true,
				searchEntries: [
					{
						id: 'screen-time-app-limits',
						title: 'Top Apps & Website Limits',
						description: 'Inspect today’s app/website usage breakdown and configure per-target daily limits',
						keywords: ['apps', 'websites', 'limits', 'breakdown', 'usage', 'chart']
					}
				],
				load: () => import('./ScreenTimePanel.svelte').then((m) => m.default)
			}
		]
	}),

	probe: () => true,

	start(ctx: ModuleContext<ScreenTimeModuleConfig>) {
		activeCtx = ctx;
		const provider = new ScreenTimeProvider(ctx);
		provider.start();
		ctx.provide<ScreenTimeContract>('screen-time', provider);

		const handlers = buildScreenTimeIpcHandlers(ctx);
		ctx.registerIpc?.(handlers, 'screen-time', SCREEN_TIME_IPC_META);

		const offSetting = ctx.on('host:setting-changed', (ev) => {
			if (!ev || (ev.moduleId !== 'screen-time' && ev.moduleId !== ctx.id)) return;
			provider.syncSettings();
		});
		const offConfig = ctx.on('host:config-applied', () => {
			provider.syncSettings();
		});

		const launcherProvider = createScreenTimeLauncherProvider(provider, ctx);
		let unsubLauncherProvider: (() => void) | null = null;
		let boundLauncher: LauncherContract | null = null;

		const unbindLauncher = () => {
			try {
				unsubLauncherProvider?.();
			} catch {
				// ignore unbind errors
			}
			unsubLauncherProvider = null;
			boundLauncher = null;
		};

		const bindLauncher = (force = false) => {
			const launcher = ctx.useOptional<LauncherContract>('launcher') ?? null;
			if (!launcher?.registerProvider) {
				unbindLauncher();
				return;
			}
			if (!force && launcher === boundLauncher && unsubLauncherProvider !== null) {
				return;
			}
			unbindLauncher();
			boundLauncher = launcher;
			unsubLauncherProvider = launcher.registerProvider(launcherProvider);
		};

		bindLauncher();
		const offHostStarted = ctx.on('host:started', () => bindLauncher(false));
		const offModEnabled = ctx.on('host:module-enabled', (ev) => {
			const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
			if (!modId || modId === 'launcher') bindLauncher(true);
		});
		const offModReloaded = ctx.on('host:module-reloaded', (ev) => {
			const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
			if (!modId || modId === 'launcher') bindLauncher(true);
		});
		const offModDisabled = ctx.on('host:module-disabled', (ev) => {
			const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
			if (modId === 'launcher') unbindLauncher();
		});

		return () => {
			offHostStarted();
			offModEnabled();
			offModReloaded();
			offModDisabled();
			unbindLauncher();
			offSetting();
			offConfig();
			provider.stop();
			if (activeCtx === ctx) activeCtx = null;
		};
	},

	ipc(ctx: ModuleContext<ScreenTimeModuleConfig>) {
		return buildScreenTimeIpcHandlers(ctx);
	}
};

export default screenTimeModule;
