/**
 * Uniform Clock & Upcoming Meeting Applet Module (`src/modules/applets/clock/index.ts`).
 *
 * - Requires `[]`, enhances `'calendar'` and `'session'`.
 * - Shared singleton minute-aligned clock paused on `session?.dpmsOff || session?.locked`.
 * - ZERO import-time side effects.
 */

import { createSubscriber } from 'svelte/reactivity';
import type { CalendarEvent, SessionContract } from './deps.types.ts';
import { apps, settings } from '#sys/desktop';
import { exec } from '#sys/process';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { truncate } from '#ui';
import { disposeSharedClock, getSharedClock } from './clock-store.svelte.ts';

export interface ClockConfig {
	format24h?: boolean;
	'format-24h'?: boolean;
	showSeconds?: boolean;
	'show-seconds'?: boolean;
	showDate?: boolean;
	'show-date'?: boolean;
	meetingLeadMinutes?: number;
}

let cachedGnomeClockFormat: string | undefined;

function readGnomeClockFormat(): string {
	const raw = settings.get('org.gnome.desktop.interface', 'clock-format');
	return typeof raw === 'string' ? raw : '24h';
}

const subscribeClockFormat = createSubscriber((update) => {
	cachedGnomeClockFormat = readGnomeClockFormat();
	return settings.watch('org.gnome.desktop.interface', 'clock-format', (val) => {
		cachedGnomeClockFormat = typeof val === 'string' ? val : undefined;
		update();
	});
});

let activeCtx: ModuleContext<ClockConfig> | null = null;

export function getClockContext(): ModuleContext<ClockConfig> | null {
	return activeCtx;
}

export function resolveClockOptions(
	base?: ClockConfig | null,
	override?: Partial<ClockConfig> | null
): {
	format24h: boolean;
	hasExplicitFormat: boolean;
	showSeconds: boolean;
	showDate: boolean;
	meetingLeadMinutes: number;
} {
	const merged = { ...(base ?? {}), ...(override ?? {}) };
	const explicit =
		typeof merged.format24h === 'boolean'
			? merged.format24h
			: typeof merged['format-24h'] === 'boolean'
				? merged['format-24h']
				: undefined;
	let systemClockFormat = '24h';
	if (explicit === undefined) {
		subscribeClockFormat();
		systemClockFormat = cachedGnomeClockFormat ?? readGnomeClockFormat();
	}
	const format24h = explicit !== undefined ? explicit : systemClockFormat !== '12h';
	const showSeconds = Boolean(merged.showSeconds ?? merged['show-seconds'] ?? false);
	const showDate = merged.showDate ?? merged['show-date'] ?? true;
	const meetingLeadMinutes =
		typeof merged.meetingLeadMinutes === 'number' && merged.meetingLeadMinutes > 0
			? merged.meetingLeadMinutes
			: 15;
	return {
		format24h,
		hasExplicitFormat: explicit !== undefined,
		showSeconds,
		showDate: Boolean(showDate),
		meetingLeadMinutes
	};
}

/** Formats a compact upcoming meeting chip label when within `leadMinutes` of start (or active). */
export function formatMeetingChip(
	ev: CalendarEvent | null | undefined,
	nowMs: number,
	leadMinutes = 15
): { label: string; isNow: boolean; minutesUntil: number } | null {
	if (!ev || ev.allDay) return null;
	if (!Number.isFinite(ev.startMs) || !Number.isFinite(ev.endMs)) return null;
	const title = ev.title?.trim() || 'Meeting';
	const diffMs = ev.startMs - nowMs;
	const leadMs = leadMinutes * 60_000;

	// Currently in progress (up to event end)
	if (nowMs >= ev.startMs && nowMs < ev.endMs) {
		return {
			label: `${truncate(title, 16)} · Now`,
			isNow: true,
			minutesUntil: 0
		};
	}

	// Upcoming within leadMinutes (default 15m)
	if (diffMs > 0 && diffMs <= leadMs) {
		const mins = Math.max(1, Math.ceil(diffMs / 60_000));
		return {
			label: `${truncate(title, 14)} in ${mins}m`,
			isNow: false,
			minutesUntil: mins
		};
	}

	return null;
}

/** Launches a meeting URL cleanly via desktop URI handler (fallback `xdg-open`). */
export async function launchMeetingUrl(url: string): Promise<void> {
	const clean = url.trim();
	if (!clean || !/^[a-z][a-z0-9+.-]*:/i.test(clean)) return;
	try {
		if (await apps.openUri(clean)) return;
	} catch {
		// Fall back to xdg-open
	}
	try {
		await exec(['xdg-open', clean]);
	} catch {
		// ignore
	}
}

/** Shared Settings page for bar clock + forecast preferences (declared identically by `clock` and `weather`). */
const CLOCK_WEATHER_PAGE = {
	id: 'workspace/clock-weather',
	category: 'workspace',
	label: 'Clock & Weather',
	description:
		'Bar clock format and seconds, upcoming-meeting chip, temperature units, forecast refresh, and manual weather location',
	icon: 'schedule',
	order: 45
} as const;

export const clockModule: ModuleBehavior<ClockConfig> = {
	surfaces: {
		pill: () => import('./ClockPill.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'clock',
		page: 'system/date-time',
		pages: [
			{
				id: 'system/date-time',
				category: 'system',
				label: 'Date & Time',
				description: 'Timezone, automatic network time (NTP), and 12h/24h clock display',
				icon: 'schedule',
				order: 18
			},
			CLOCK_WEATHER_PAGE
		],
		panes: [
			{
				id: 'date-time-system',
				page: 'system/date-time',
				title: 'System Clock & Timezone',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'timezone',
						title: 'Timezone',
						description: 'Change system timezone via timedate1',
						keywords: ['timezone', 'time', 'date', 'clock', 'region', 'ntp', 'zone', 'utc']
					},
					{
						id: 'ntp',
						title: 'Automatic Network Time (NTP)',
						description: 'Synchronize system clock automatically over the network',
						keywords: ['ntp', 'time', 'sync', 'automatic', 'clock', 'network time', 'timesyncd']
					}
				],
				load: () => import('./DateTimePane.svelte').then((m) => m.default)
			}
		],
		groups: [
			{
				id: 'clock-display',
				page: 'workspace/clock-weather',
				title: 'Bar Clock',
				description: 'How the clock pill and upcoming-meeting chip appear in the status bar',
				order: 10,
				fields: [
					owned.toggle('format24h', true, {
						label: '24-Hour Clock',
						description:
							'Use 24-hour time instead of 12-hour AM/PM. Until changed here the clock follows the desktop (GNOME) clock-format preference.',
						icon: 'schedule',
						keywords: ['clock', '24h', '12h', 'time', 'format', 'am', 'pm', 'military'],
						alsoIn: ['system/date-time'],
						get: (ctx) => resolveClockOptions(ctx.config as ClockConfig).format24h
					}),
					owned.toggle('showSeconds', false, {
						label: 'Show Seconds',
						description: 'Display live seconds in the status bar clock',
						icon: 'timer',
						keywords: ['clock', 'seconds', 'time', 'bar']
					}),
					owned.toggle('showDate', true, {
						label: 'Show Date in Bar',
						description: 'Include the current weekday and date alongside the time',
						icon: 'calendar_today',
						keywords: ['clock', 'date', 'calendar', 'bar', 'weekday']
					}),
					owned.slider('meetingLeadMinutes', 15, {
						label: 'Upcoming Meeting Lead Time',
						description: 'Minutes before a calendar event to surface the join chip next to the clock',
						icon: 'event_upcoming',
						min: 5,
						max: 60,
						step: 5,
						unit: 'min',
						keywords: ['meeting', 'calendar', 'reminder', 'clock', 'join', 'chip', 'event']
					})
				]
			}
		]
	}),
	start(ctx) {
		activeCtx = ctx;
		const session = ctx.useOptional<SessionContract>('session');
		if (session?.onResume) {
			ctx.scope.add(session.onResume(() => getSharedClock().syncNow()));
		}
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
			disposeSharedClock();
		});
	}
};

export default clockModule;
