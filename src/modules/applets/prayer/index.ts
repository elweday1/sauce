/**
 * Uniform Prayer Times Applet Module (`src/modules/applets/prayer/index.ts`).
 *
 * - Requires `[]`, enhances `'location'`, `'session'`, `'notifications'`,
 *   and `'calendar'`.
 * - Registers as a decoupled `CalendarSource` (`id: 'prayer'`) when `'calendar'` is active,
 *   providing Hijri day-cell/header decorations, daily timeline prayer markers, and a live
 *   next-prayer featured summary card without coupling Calendar to prayer logic.
 * - Consistent `$XDG_STATE_HOME/shell/prayer_state.json` persistence, minute-aligned coalesced timer,
 *   `LocationContract` coordinates, Hijri date + full-month Aladhan schedule.
 * - ZERO import-time side effects.
 */

import type {
	CalendarContract,
	CalendarDayDecoration,
	CalendarEvent,
	CalendarFeaturedCard,
	CalendarSource,
	LocationContract,
	SessionContract
} from './deps.types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import {
	disposePrayerStore,
	getPrayerStore,
	type PrayerAppletStore,
	type PrayerStoreConfig
} from './prayer-store.svelte.ts';

export type PrayerConfig = PrayerStoreConfig;

const PRAYER_SOURCE_ID = 'prayer';
const PRAYER_DEFAULT_COLOR = '#7eb6e6';
const MARKER_DURATION_MS = 15 * 60_000;

let activeCtx: ModuleContext<PrayerConfig> | null = null;

export function getPrayerContext(): ModuleContext<PrayerConfig> | null {
	return activeCtx;
}

function parseIsoDateParts(isoDateKey: string): [number, number, number] | null {
	const m = isoDateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (!m) return null;
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function parseHhMmParts(hhmm: string): [number, number] | null {
	const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})/);
	if (!m) return null;
	const hh = Number(m[1]);
	const mm = Number(m[2]);
	if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
	return [hh, mm];
}

/** Creates the decoupled {@link CalendarSource} adapter backed by {@link PrayerAppletStore}. */
export function createPrayerCalendarSource(store: PrayerAppletStore): CalendarSource {
	return {
		id: PRAYER_SOURCE_ID,
		label: 'Prayer Times',
		icon: 'mosque',
		defaultColor: PRAYER_DEFAULT_COLOR,
		kind: 'schedule',
		readOnly: true,
		defaultDisplay: {
			enabled: true,
			showInMonth: false,
			showDayDecoration: true,
			showInTimeline: true,
			showFeaturedCard: true
		},
		get revision(): number {
			return store.revision;
		},

		getDayDecoration(dateKey: string, date: Date): CalendarDayDecoration | null {
			const day = store.current.daysByDateKey.get(dateKey);
			if (!day) {
				store.ensureMonthLoaded(date.getFullYear(), date.getMonth() + 1);
				return null;
			}
			if (!day.dateHijri) return null;
			return {
				sourceId: PRAYER_SOURCE_ID,
				slot: 'sublabel',
				subLabel: day.shortHijri || day.dateHijri,
				headerText: day.dateHijri,
				tooltip: day.dateHijri
			};
		},

		getEvents(startMs: number, endMs: number): CalendarEvent[] {
			const snap = store.current;
			const events: CalendarEvent[] = [];

			// Trigger lazy month prefetch if queried window spans an uncached month
			const startDate = new Date(startMs);
			const endDate = new Date(endMs);
			store.ensureMonthLoaded(startDate.getFullYear(), startDate.getMonth() + 1);
			if (
				endDate.getFullYear() !== startDate.getFullYear() ||
				endDate.getMonth() !== startDate.getMonth()
			) {
				store.ensureMonthLoaded(endDate.getFullYear(), endDate.getMonth() + 1);
			}

			for (const day of snap.daysByDateKey.values()) {
				const parts = parseIsoDateParts(day.isoDateKey);
				if (!parts) continue;
				const [year, month, dayNum] = parts;
				const dayStartMs = new Date(year, month - 1, dayNum, 0, 0, 0, 0).getTime();
				const dayEndMs = new Date(year, month - 1, dayNum + 1, 0, 0, 0, 0).getTime();
				if (dayEndMs < startMs || dayStartMs > endMs) continue;

				for (const entry of day.entries) {
					const hm = parseHhMmParts(entry.time24);
					if (!hm) continue;
					const [hh, mm] = hm;
					const entryStartMs = new Date(year, month - 1, dayNum, hh, mm, 0, 0).getTime();
					const entryEndMs = entryStartMs + MARKER_DURATION_MS;
					if (entryEndMs < startMs || entryStartMs > endMs) continue;

					events.push({
						id: `${PRAYER_SOURCE_ID}:${day.isoDateKey}:${entry.label.toLowerCase()}`,
						sourceId: PRAYER_SOURCE_ID,
						title: entry.label,
						startMs: entryStartMs,
						endMs: entryEndMs,
						allDay: false,
						calendarName: 'Prayer Times',
						description: day.dateHijri
							? `${day.dateHijri} · ${entry.timeFormatted}`
							: entry.timeFormatted,
						icon: entry.iconName,
						...(entry.isNext ? { badge: 'Next' } : entry.isCurrent ? { badge: 'Now' } : {}),
						style: 'marker',
						readOnly: true
					});
				}
			}

			return events;
		},

		getFeaturedCard(dateKey: string, date: Date): CalendarFeaturedCard | null {
			const snap = store.current;
			const day = snap.daysByDateKey.get(dateKey);
			if (!day) {
				store.ensureMonthLoaded(date.getFullYear(), date.getMonth() + 1);
				return null;
			}

			const isToday = day.isToday && snap.available;
			const locationSuffix = snap.locationLabel ? ` · ${snap.locationLabel}` : '';

			return {
				sourceId: PRAYER_SOURCE_ID,
				icon: 'mosque',
				title: isToday ? `Next: ${snap.nextName}` : day.dateHijri || 'Prayer Times',
				subtitle: isToday
					? `at ${snap.nextTimeFormatted}${locationSuffix}`
					: [day.dateGreg, snap.locationLabel].filter(Boolean).join(' · '),
				...(isToday && snap.countdownText ? { badge: `in ${snap.countdownText}` } : {}),
				accent: true,
				...(isToday ? { progressFraction: snap.progressFraction } : {}),
				rows: day.entries.map((entry) => ({
					id: `${day.isoDateKey}:${entry.label.toLowerCase()}`,
					icon: entry.iconName,
					label: entry.label,
					value: entry.timeFormatted,
					...(entry.isNext ? { badge: 'Next' } : entry.isCurrent ? { badge: 'Now' } : {}),
					highlighted: entry.isNext,
					muted: !entry.isNext && !entry.isCurrent,
					copyText: `${entry.label}: ${entry.timeFormatted}`
				})),
				actions: [
					{
						id: '12h',
						label: snap.use12H ? '12H' : '24H',
						onTrigger: () => store.toggle12H()
					},
					{
						id: 'refresh',
						label: 'Refresh',
						icon: 'refresh',
						onTrigger: () => void store.refresh(true)
					}
				]
			};
		},

		refresh(): Promise<void> {
			return store.refresh(false);
		}
	};
}

export const prayerModule: ModuleBehavior<PrayerConfig> = {
	surfaces: {
		pill: () => import('./PrayerPill.svelte').then((m) => m.default),
		panel: () => import('./PrayerPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	start(ctx) {
		activeCtx = ctx;
		const store = getPrayerStore();
		const startOpts = {
			config: ctx.config,
			getLocation: () => ctx.useOptional<LocationContract>('location'),
			getSession: () => ctx.useOptional<SessionContract>('session')
		};
		store.start(startOpts);

		const offSettings = ctx.on('host:setting-changed', (ev: { moduleId?: string }) => {
			if (ev?.moduleId === 'prayer' || ev?.moduleId === 'applets/prayer' || ev?.moduleId === ctx.id) {
				store.start({ ...startOpts, config: ctx.config });
			}
		});
		ctx.scope.add(() => offSettings());

		const session = ctx.useOptional<SessionContract>('session');
		if (session?.onResume) {
			const offResume = session.onResume(() => store.setPaused(false));
			ctx.scope.add(() => offResume());
		}

		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
			disposePrayerStore();
		});

		const calendar = ctx.useOptional<CalendarContract>('calendar');
		if (calendar) {
			const unregister = calendar.registerSource(createPrayerCalendarSource(store));
			ctx.scope.add(() => unregister());
		}
	}
};

export default prayerModule;
