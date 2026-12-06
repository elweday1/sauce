/**
 * Uniform Weather Applet Module (`src/modules/applets/weather/index.ts`).
 *
 * - Requires `[]`, enhances `'location'`, `'session'`, `'network'`,
 *   and `'calendar'`.
 * - Registers as a decoupled `CalendarSource` (`id: 'weather'`) when `'calendar'` is active,
 *   providing corner temperature/icon day decorations, sunrise/sunset timeline markers, and an
 *   optional featured forecast summary card without coupling Calendar to meteorology logic.
 * - Honors KDL `unit` (`c` | `f`, persisted) and `refreshMinutes`.
 * - ZERO import-time side effects.
 */

import type {
	CalendarContract,
	CalendarDayDecoration,
	CalendarEvent,
	CalendarFeaturedCard,
	CalendarFeaturedRow,
	CalendarSource
} from './deps.types.ts';
import type { LocationContract } from './deps.types.ts';
import type { NetworkContract } from './deps.types.ts';
import type { SessionContract } from './deps.types.ts';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import {
	disposeWeatherStore,
	getWeatherStore,
	type DailyPoint,
	type WeatherAppletStore,
	type WeatherSnapshot,
	type WeatherStoreConfig
} from './weather-store.svelte.ts';

export type WeatherConfig = WeatherStoreConfig;

const WEATHER_SOURCE_ID = 'weather';
const WEATHER_DEFAULT_COLOR = '#f5b963';
const MARKER_DURATION_MS = 15 * 60_000;
const DAY_MS = 86_400_000;

let activeCtx: ModuleContext<WeatherConfig> | null = null;

export function getWeatherContext(): ModuleContext<WeatherConfig> | null {
	return activeCtx;
}

function formatLocalIsoDate(date: Date): string {
	const yyyy = date.getFullYear();
	const mm = String(date.getMonth() + 1).padStart(2, '0');
	const dd = String(date.getDate()).padStart(2, '0');
	return `${yyyy}-${mm}-${dd}`;
}

function parseIsoDateParts(dateKey: string): [number, number, number] | null {
	const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (!m) return null;
	return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function parseHhMmParts(hhmm: string | undefined): [number, number] | null {
	if (!hhmm) return null;
	const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})/);
	if (!m) return null;
	const hh = Number(m[1]);
	const mm = Number(m[2]);
	if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
		return null;
	}
	return [hh, mm];
}

function resolveDailyDateKey(pt: DailyPoint, idx: number, fetchedAtMs: number): string {
	if (pt.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(pt.dateKey)) {
		return pt.dateKey;
	}
	return formatLocalIsoDate(new Date(fetchedAtMs + idx * DAY_MS));
}

function findDailyPoint(
	snap: WeatherSnapshot,
	dateKey: string
): { point: DailyPoint; index: number } | null {
	for (let i = 0; i < snap.daily.length; i++) {
		const pt = snap.daily[i];
		if (resolveDailyDateKey(pt, i, snap.fetchedAtMs) === dateKey) {
			return { point: pt, index: i };
		}
	}
	return null;
}

/** Creates the decoupled {@link CalendarSource} adapter backed by {@link WeatherAppletStore}. */
export function createWeatherCalendarSource(store: WeatherAppletStore): CalendarSource {
	return {
		id: WEATHER_SOURCE_ID,
		label: 'Weather Forecast',
		icon: 'partly_cloudy_day',
		defaultColor: WEATHER_DEFAULT_COLOR,
		kind: 'overlay',
		readOnly: true,
		defaultDisplay: {
			enabled: true,
			showInMonth: false,
			showDayDecoration: true,
			showInTimeline: true,
			showFeaturedCard: false
		},
		get revision(): number {
			return store.revision;
		},

		getDayDecoration(dateKey: string, _date: Date): CalendarDayDecoration | null {
			const snap = store.snapshot;
			if (!snap) return null;

			const found = findDailyPoint(snap, dateKey);
			if (!found) return null;
			const { point: pt, index } = found;

			const todayKey = formatLocalIsoDate(new Date());
			const isToday = dateKey === todayKey;
			const highStr = store.formatTemp(pt.highC);
			const lowStr = store.formatTemp(pt.lowC);
			const headerText = `${highStr} / ${lowStr}`;

			const cond = isToday ? snap.condition : pt.condition || '';
			const precip = isToday ? (snap.precipProb ?? pt.precipProb ?? null) : (pt.precipProb ?? null);
			const precipStr = precip !== null && precip !== undefined ? `Rain ${precip}%` : '';

			const headerDetail = isToday
				? [
						`Now ${store.formatTemp(snap.tempC)}`,
						`Feels ${store.formatTemp(snap.feelsLikeC)}`,
						precipStr || cond
					]
						.filter(Boolean)
						.join(' · ')
				: [cond, precipStr].filter(Boolean).join(' · ');

			const sunrise = pt.sunrise || (index === 0 ? snap.sunrise : '');
			const sunset = pt.sunset || (index === 0 ? snap.sunset : '');
			const daylightPart = sunrise && sunset ? `Daylight ${sunrise}–${sunset}` : '';
			const locationPrefix = snap.location ? `${snap.location}: ` : '';
			const tooltip = [
				`${locationPrefix}${cond || 'Forecast'}`,
				`High ${store.formatTemp(pt.highC, true)}, Low ${store.formatTemp(pt.lowC, true)}`,
				isToday ? `Currently ${store.formatTemp(snap.tempC, true)} (feels ${store.formatTemp(snap.feelsLikeC, true)})` : '',
				precipStr,
				daylightPart
			]
				.filter(Boolean)
				.join(' · ');

			return {
				sourceId: WEATHER_SOURCE_ID,
				slot: 'corner',
				icon: isToday ? snap.iconName : pt.iconName,
				subLabel: highStr,
				headerText,
				...(headerDetail ? { headerDetail } : {}),
				tooltip
			};
		},

		getEvents(startMs: number, endMs: number): CalendarEvent[] {
			const snap = store.snapshot;
			if (!snap) return [];

			const events: CalendarEvent[] = [];
			for (let i = 0; i < snap.daily.length; i++) {
				const pt = snap.daily[i];
				const dateKey = resolveDailyDateKey(pt, i, snap.fetchedAtMs);
				const parts = parseIsoDateParts(dateKey);
				if (!parts) continue;
				const [year, month, dayNum] = parts;

				const dayStartMs = new Date(year, month - 1, dayNum, 0, 0, 0, 0).getTime();
				const dayEndMs = new Date(year, month - 1, dayNum + 1, 0, 0, 0, 0).getTime();
				if (dayEndMs < startMs || dayStartMs > endMs) continue;

				const sunriseStr = pt.sunrise || (i === 0 ? snap.sunrise : '');
				const sunsetStr = pt.sunset || (i === 0 ? snap.sunset : '');

				const sunriseHm = parseHhMmParts(sunriseStr);
				if (sunriseHm) {
					const ms = new Date(year, month - 1, dayNum, sunriseHm[0], sunriseHm[1], 0, 0).getTime();
					if (ms + MARKER_DURATION_MS >= startMs && ms <= endMs) {
						events.push({
							id: `${WEATHER_SOURCE_ID}:${dateKey}:sunrise`,
							sourceId: WEATHER_SOURCE_ID,
							title: 'Sunrise',
							startMs: ms,
							endMs: ms + MARKER_DURATION_MS,
							allDay: false,
							calendarName: 'Weather Forecast',
							description: snap.location ? `${snap.location} · Sunrise ${sunriseStr}` : `Sunrise ${sunriseStr}`,
							icon: 'wb_twilight',
							style: 'marker',
							readOnly: true
						});
					}
				}

				const sunsetHm = parseHhMmParts(sunsetStr);
				if (sunsetHm) {
					const ms = new Date(year, month - 1, dayNum, sunsetHm[0], sunsetHm[1], 0, 0).getTime();
					if (ms + MARKER_DURATION_MS >= startMs && ms <= endMs) {
						events.push({
							id: `${WEATHER_SOURCE_ID}:${dateKey}:sunset`,
							sourceId: WEATHER_SOURCE_ID,
							title: 'Sunset',
							startMs: ms,
							endMs: ms + MARKER_DURATION_MS,
							allDay: false,
							calendarName: 'Weather Forecast',
							description: snap.location ? `${snap.location} · Sunset ${sunsetStr}` : `Sunset ${sunsetStr}`,
							icon: 'wb_twilight',
							style: 'marker',
							readOnly: true
						});
					}
				}
			}

			return events;
		},

		getFeaturedCard(dateKey: string, _date: Date): CalendarFeaturedCard | null {
			const snap = store.snapshot;
			if (!snap) return null;

			const found = findDailyPoint(snap, dateKey);
			if (!found) return null;
			const { point: pt, index } = found;

			const todayKey = formatLocalIsoDate(new Date());
			const isToday = dateKey === todayKey;
			const precip = isToday ? (snap.precipProb ?? pt.precipProb ?? null) : (pt.precipProb ?? null);
			const sunrise = pt.sunrise || (index === 0 ? snap.sunrise : '');
			const sunset = pt.sunset || (index === 0 ? snap.sunset : '');

			const rows: CalendarFeaturedRow[] = [];
			if (isToday) {
				rows.push({
					id: `${dateKey}:range`,
					icon: 'thermostat',
					label: 'High / Low',
					value: `${store.formatTemp(pt.highC)} / ${store.formatTemp(pt.lowC)}`,
					copyText: `High ${store.formatTemp(pt.highC, true)}, Low ${store.formatTemp(pt.lowC, true)}`
				});
				rows.push({
					id: `${dateKey}:humidity-wind`,
					icon: 'air',
					label: 'Humidity · Wind',
					value: `${snap.humidity}% · ${snap.windKmh} km/h`,
					muted: true
				});
				for (let i = 0; i < Math.min(4, snap.hourly.length); i++) {
					const hr = snap.hourly[i];
					rows.push({
						id: `${dateKey}:hour:${i}`,
						icon: hr.iconName,
						label: hr.hourLabel,
						value: store.formatTemp(hr.tempC, true),
						highlighted: i === 0,
						muted: i > 0
					});
				}
			} else {
				rows.push({
					id: `${dateKey}:range`,
					icon: 'thermostat',
					label: 'High / Low',
					value: `${store.formatTemp(pt.highC, true)} / ${store.formatTemp(pt.lowC, true)}`,
					highlighted: true
				});
				if (precip !== null && precip !== undefined) {
					rows.push({
						id: `${dateKey}:rain`,
						icon: 'rainy',
						label: 'Precipitation',
						value: `${precip}%`,
						muted: precip === 0
					});
				}
				if (sunrise && sunset) {
					rows.push({
						id: `${dateKey}:daylight`,
						icon: 'wb_twilight',
						label: 'Daylight',
						value: `${sunrise}–${sunset}`,
						muted: true
					});
				}
			}

			return {
				sourceId: WEATHER_SOURCE_ID,
				icon: isToday ? snap.iconName : pt.iconName,
				title: isToday
					? `${store.formatTemp(snap.tempC, true)} · ${snap.condition}`
					: `${store.formatTemp(pt.highC)} / ${store.formatTemp(pt.lowC)}${pt.condition ? ` · ${pt.condition}` : ''}`,
				subtitle: isToday
					? [snap.location, `Feels ${store.formatTemp(snap.feelsLikeC)}`].filter(Boolean).join(' · ')
					: [snap.location, pt.dayLabel].filter(Boolean).join(' · '),
				...(precip !== null && precip !== undefined ? { badge: `Rain ${precip}%` } : {}),
				accent: false,
				rows,
				actions: [
					{
						id: 'unit',
						label: `°${store.unit.toUpperCase()}`,
						onTrigger: () => store.toggleUnit()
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

export const weatherModule: ModuleBehavior<WeatherConfig> = {
	surfaces: {
		pill: () => import('./WeatherPill.svelte').then((m) => m.default),
		panel: () => import('./WeatherPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'weather',
		page: 'workspace/weather',
		pages: [
			{
				id: 'workspace/weather',
				category: 'workspace',
				label: 'Weather',
				description: 'Temperature units and forecast refresh interval',
				icon: 'partly_cloudy_day',
				order: 45
			}
		],
		groups: [
			{
				id: 'weather-prefs',
				page: 'workspace/weather',
				title: 'Forecast Preferences',
				order: 10,
				fields: [
					owned.select(
						'unit',
						'c',
						[
							{ value: 'c', label: 'Celsius (°C)' },
							{ value: 'f', label: 'Fahrenheit (°F)' }
						],
						{
							label: 'Temperature Unit',
							description: 'Display temperatures in metric or imperial units',
							icon: 'thermostat',
							keywords: ['weather', 'temperature', 'celsius', 'fahrenheit', 'units']
						}
					),
					owned.slider('refreshMinutes', 20, {
						label: 'Refresh Interval',
						description: 'Minutes between automatic Open-Meteo forecast updates',
						icon: 'update',
						min: 10,
						max: 120,
						step: 5,
						unit: 'min',
						keywords: ['weather', 'refresh', 'interval', 'forecast']
					})
				]
			}
		]
	}),
	start(ctx) {
		activeCtx = ctx;
		const store = getWeatherStore();
		store.start({
			config: ctx.config,
			getLocation: () => ctx.useOptional<LocationContract>('location'),
			getSession: () => ctx.useOptional<SessionContract>('session'),
			getNetwork: () => ctx.useOptional<NetworkContract>('network')
		});

		ctx.scope.add(
			ctx.on('host:setting-changed', (ev) => {
				if (ev?.moduleId === 'weather' || ev?.moduleId === 'applets/weather' || ev?.moduleId === ctx.id) {
					store.applySetting(ev.key, ev.value);
				}
			})
		);
		ctx.scope.add(
			ctx.on('host:config-applied', () => {
				store.updateConfig(ctx.config);
			})
		);

		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
			disposeWeatherStore();
		});

		const calendar = ctx.useOptional<CalendarContract>('calendar');
		if (calendar) {
			const unregister = calendar.registerSource(createWeatherCalendarSource(store));
			ctx.scope.add(() => unregister());
		}
	}
};

export default weatherModule;
