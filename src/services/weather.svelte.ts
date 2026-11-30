/**
 * Weather service using Open-Meteo with exact Material Symbols Rounded weather icons,
 * disk snapshot caching (instant real temperature at t=0ms with zero `--°` flash),
 * hourly (next 6 hours) + 4-day forecast, and manual refresh.
 */

import { poll } from 'svelte-gjs';
import { fetchJson } from '../lib/http.js';
import { getHomeDir, readJsonFile, writeJsonFile } from '../lib/theme.js';
import { shellConfig } from './config.svelte.ts';

export interface HourlyPoint {
	hourLabel: string;
	tempC: number;
	iconName: string;
}

export interface DailyPoint {
	dayLabel: string;
	lowC: number;
	highC: number;
	iconName: string;
}

export interface WeatherState {
	available: boolean;
	tempC: number | null;
	feelsLikeC: number | null;
	humidity: number | null;
	windKmh: number | null;
	uvIndex: number | null;
	precipProb: number | null;
	sunrise: string;
	sunset: string;
	condition: string;
	iconName: string;
	location: string;
	hourly: HourlyPoint[];
	daily: DailyPoint[];
}

function wmoToInfo(code: number, isDay = true): { condition: string; iconName: string } {
	if (code === 0) {
		return {
			condition: isDay ? 'Clear' : 'Clear Night',
			iconName: isDay ? 'clear_day' : 'bedtime'
		};
	}
	if (code <= 2) {
		return {
			condition: 'Partly Cloudy',
			iconName: isDay ? 'partly_cloudy_day' : 'partly_cloudy_night'
		};
	}
	if (code === 3) return { condition: 'Overcast', iconName: 'cloud' };
	if (code === 45 || code === 48) return { condition: 'Foggy', iconName: 'foggy' };
	if (code >= 51 && code <= 67) return { condition: 'Rain', iconName: 'rainy' };
	if (code >= 71 && code <= 77) return { condition: 'Snow', iconName: 'weather_snowy' };
	if (code >= 80 && code <= 82) return { condition: 'Showers', iconName: 'rainy' };
	if (code >= 95) return { condition: 'Thunderstorm', iconName: 'thunderstorm' };
	return { condition: 'Cloudy', iconName: 'cloud' };
}

function getCachePath(): string {
	return `${getHomeDir()}/.local/state/shell/weather_cache.json`;
}

let cachedCoords: { lat: string; lon: string; city?: string } | null = null;

async function getCoordinates(): Promise<{ lat: string; lon: string; city?: string }> {
	const loc = shellConfig.current.location;
	if (!loc.auto && loc.latitude !== null && loc.longitude !== null) {
		return {
			lat: String(loc.latitude),
			lon: String(loc.longitude),
			city: loc.city || undefined
		};
	}

	if (cachedCoords) return cachedCoords;

	// Auto-detect real IP location via native libsoup3
	try {
		const geo = await fetchJson<any>('https://ipwho.is/', 5);
		if (geo?.success !== false && geo?.latitude != null && geo?.longitude != null) {
			cachedCoords = {
				lat: String(geo.latitude),
				lon: String(geo.longitude),
				city: geo.city ? `${geo.city}, ${geo.country_code ?? ''}`.replace(/,\s*$/, '') : undefined
			};
			return cachedCoords;
		}
	} catch {
		// fall back to prayer state
	}

	const state = readJsonFile<any>(`${getHomeDir()}/.local/state/dms/plugins/prayerTimes_state.json`);
	cachedCoords = {
		lat: state?.fetchedLat || '-6.2088',
		lon: state?.fetchedLon || '106.8456'
	};
	return cachedCoords;
}

const FALLBACK_INITIAL: WeatherState = {
	available: false,
	tempC: null,
	feelsLikeC: null,
	humidity: null,
	windKmh: null,
	uvIndex: null,
	precipProb: null,
	sunrise: '',
	sunset: '',
	condition: 'Loading…',
	iconName: 'partly_cloudy_day',
	location: 'Local',
	hourly: [],
	daily: []
};

function loadCachedWeather(): WeatherState {
	const cached = readJsonFile<{ savedAt?: number; state?: WeatherState }>(getCachePath());
	// Reuse disk cache if under 6 hours old so startup never flashes `--°`
	if (cached?.state?.available && cached.savedAt && Date.now() - cached.savedAt < 6 * 3600_000) {
		return cached.state;
	}
	return FALLBACK_INITIAL;
}

function fmtIsoTime(iso: string | undefined): string {
	if (!iso) return '';
	const parts = iso.split('T')[1];
	return parts ? parts.slice(0, 5) : '';
}

async function fetchWeather(prev: WeatherState): Promise<WeatherState> {
	const { lat, lon, city } = await getCoordinates();
	const url =
		`https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}` +
		`&longitude=${encodeURIComponent(lon)}` +
		`&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m` +
		`&hourly=temperature_2m,weather_code,precipitation_probability` +
		`&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max` +
		`&forecast_days=5&timezone=auto`;

	try {
		const json = await fetchJson<any>(url, 7);
		const cur = json?.current;
		if (!cur) return prev;

		const isDay = Boolean(cur.is_day ?? 1);
		const { condition, iconName } = wmoToInfo(Number(cur.weather_code ?? 0), isDay);

		// Extract next 6 hours
		const hourly: HourlyPoint[] = [];
		const nowMs = Date.now();
		const hTimes: string[] = json?.hourly?.time ?? [];
		const hTemps: number[] = json?.hourly?.temperature_2m ?? [];
		const hCodes: number[] = json?.hourly?.weather_code ?? [];
		const hPrecip: number[] = json?.hourly?.precipitation_probability ?? [];
		let firstPrecip: number | null = null;
		for (let i = 0; i < hTimes.length && hourly.length < 6; i++) {
			const dt = new Date(hTimes[i]);
			if (dt.getTime() < nowMs - 1800_000) continue;
			if (firstPrecip === null && hPrecip[i] !== undefined) {
				firstPrecip = Math.round(Number(hPrecip[i]));
			}
			const hr = dt.getHours();
			const ampm = hr >= 12 ? 'P' : 'A';
			const h12 = hr % 12 || 12;
			hourly.push({
				hourLabel: hourly.length === 0 ? 'Now' : `${h12}${ampm}`,
				tempC: Math.round(Number(hTemps[i] ?? 0)),
				iconName: wmoToInfo(Number(hCodes[i] ?? 0), hr >= 6 && hr < 18).iconName
			});
		}

		// Extract 4-day forecast
		const daily: DailyPoint[] = [];
		const dTimes: string[] = json?.daily?.time ?? [];
		const dMin: number[] = json?.daily?.temperature_2m_min ?? [];
		const dMax: number[] = json?.daily?.temperature_2m_max ?? [];
		const dCodes: number[] = json?.daily?.weather_code ?? [];
		for (let i = 0; i < Math.min(4, dTimes.length); i++) {
			const dt = new Date(`${dTimes[i]}T12:00:00`);
			daily.push({
				dayLabel: i === 0 ? 'Today' : dt.toLocaleDateString('en-US', { weekday: 'short' }),
				lowC: Math.round(Number(dMin[i] ?? 0)),
				highC: Math.round(Number(dMax[i] ?? 0)),
				iconName: wmoToInfo(Number(dCodes[i] ?? 0), true).iconName
			});
		}

		const nextState: WeatherState = {
			available: true,
			tempC: Math.round(Number(cur.temperature_2m)),
			feelsLikeC: Math.round(Number(cur.apparent_temperature)),
			humidity: Math.round(Number(cur.relative_humidity_2m)),
			windKmh: Math.round(Number(cur.wind_speed_10m)),
			uvIndex:
				json?.daily?.uv_index_max?.[0] !== undefined
					? Math.round(Number(json.daily.uv_index_max[0]) * 10) / 10
					: null,
			precipProb: firstPrecip,
			sunrise: fmtIsoTime(json?.daily?.sunrise?.[0]),
			sunset: fmtIsoTime(json?.daily?.sunset?.[0]),
			condition,
			iconName,
			location: city || (json?.timezone ?? `${lat}, ${lon}`).replace(/_/g, ' '),
			hourly,
			daily
		};

		writeJsonFile(getCachePath(), { savedAt: Date.now(), state: nextState });
		return nextState;
	} catch {
		return prev;
	}
}

export class WeatherService {
	#manualOverride = $state<WeatherState | null>(null);
	refreshing = $state(false);
	useFahrenheit = $state(false);
	#weatherBox = poll<WeatherState>(10 * 60 * 1000, loadCachedWeather(), fetchWeather);

	get current(): WeatherState {
		return this.#manualOverride ?? this.#weatherBox.current;
	}

	toggleUnit() {
		this.useFahrenheit = !this.useFahrenheit;
	}

	formatTemp(tempC: number | null, withUnit = false): string {
		if (tempC === null) return '--°';
		const v = this.useFahrenheit ? Math.round((tempC * 9) / 5 + 32) : tempC;
		return withUnit ? `${v}°${this.useFahrenheit ? 'F' : 'C'}` : `${v}°`;
	}

	async refresh() {
		if (this.refreshing) return;
		this.refreshing = true;
		try {
			this.#manualOverride = await fetchWeather(this.#weatherBox.current);
		} finally {
			this.refreshing = false;
		}
	}
}

export const weather = new WeatherService();
