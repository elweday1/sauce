/**
 * Uniform Clock & Upcoming Meeting Applet Module (`src/modules/applets/clock/index.ts`).
 *
 * - Requires `[]`, enhances `'calendar'` and `'session'`.
 * - Shared singleton minute-aligned clock paused on `session?.dpmsOff || session?.locked`.
 * - ZERO import-time side effects.
 */

import type { CalendarEvent } from '#modules/calendar/types';
import { execAsync, getGI, GioSetting } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';
import { truncate } from '#ui';
import { disposeSharedClock } from './clock-store.svelte.ts';

export interface ClockConfig {
	format24h?: boolean;
	'format-24h'?: boolean;
	showSeconds?: boolean;
	'show-seconds'?: boolean;
	showDate?: boolean;
	'show-date'?: boolean;
	meetingLeadMinutes?: number;
}

const gnomeClockFormat = new GioSetting<string>(
	'org.gnome.desktop.interface',
	'clock-format',
	'string',
	'24h'
);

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
	const format24h =
		explicit !== undefined ? explicit : gnomeClockFormat.current !== '12h';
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
	const diffMs = ev.startMs - nowMs;
	const leadMs = leadMinutes * 60_000;

	// Currently in progress (up to event end)
	if (nowMs >= ev.startMs && nowMs < ev.endMs) {
		return {
			label: `${truncate(ev.title, 16)} · Now`,
			isNow: true,
			minutesUntil: 0
		};
	}

	// Upcoming within leadMinutes (default 15m)
	if (diffMs > 0 && diffMs <= leadMs) {
		const mins = Math.max(1, Math.ceil(diffMs / 60_000));
		return {
			label: `${truncate(ev.title, 14)} in ${mins}m`,
			isNow: false,
			minutesUntil: mins
		};
	}

	return null;
}

/** Launches a meeting URL cleanly via `Gio.AppInfo.launch_default_for_uri` (fallback `xdg-open`). */
export async function launchMeetingUrl(url: string): Promise<void> {
	const clean = url.trim();
	if (!clean) return;
	const Gio = getGI('Gio', '2.0');
	if (Gio?.AppInfo?.launch_default_for_uri) {
		try {
			Gio.AppInfo.launch_default_for_uri(clean, null);
			return;
		} catch {
			// Fall back to xdg-open
		}
	}
	try {
		await execAsync(['xdg-open', clean]);
	} catch {
		// ignore
	}
}

export const clockModule: ModuleBehavior<ClockConfig> = {
	surfaces: {
		pill: () => import('./ClockPill.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	start(ctx) {
		activeCtx = ctx;
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
			disposeSharedClock();
		});
	}
};

export default clockModule;
