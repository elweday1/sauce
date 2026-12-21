/**
 * Weather Applet Supervised Worker (`src/modules/applets/weather/worker.ts`).
 *
 * Executes Open-Meteo geocoding + forecast HTTP fetches and JSON normalization inside
 * the `sauce-core` worker daemon using standard Node/Web `fetch()` + `AbortController`
 * with a strict 512 KiB response cap, keeping network & JSON work off the GTK/GJS thread.
 */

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
	dateKey?: string;
	condition?: string;
	precipProb?: number | null;
	sunrise?: string;
	sunset?: string;
}

export interface WeatherSnapshot {
	tempC: number;
	feelsLikeC: number;
	humidity: number;
	windKmh: number;
	uvIndex: number | null;
	precipProb: number | null;
	sunrise: string;
	sunset: string;
	condition: string;
	iconName: string;
	location: string;
	hourly: HourlyPoint[];
	daily: DailyPoint[];
	fetchedAtMs: number;
}

export interface WeatherFetchParams {
	readonly lat?: number | null;
	readonly lon?: number | null;
	readonly city?: string | null;
	readonly timeoutSec?: number;
	readonly forecastBaseUrl?: string;
	readonly geocodingBaseUrl?: string;
}

export interface GeocodedCityResult {
	readonly lat: number;
	readonly lon: number;
	readonly name: string;
	readonly country?: string;
	readonly admin1?: string;
}

interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
}

const FETCH_MAX_BYTES = 512 * 1024;
const DEFAULT_FORECAST_BASE_URL = 'https://api.open-meteo.com/v1/forecast';
const DEFAULT_GEOCODING_BASE_URL = 'https://geocoding-api.open-meteo.com/v1/search';

function parseCoord(val: unknown, min: number, max: number): number | null {
	if (typeof val === 'number') {
		return Number.isFinite(val) && val >= min && val <= max ? val : null;
	}
	if (typeof val === 'string') {
		const trimmed = val.trim();
		if (!trimmed) return null;
		const n = Number(trimmed);
		return Number.isFinite(n) && n >= min && n <= max ? n : null;
	}
	return null;
}

function parseFiniteNum(val: unknown): number | null {
	if (val === null || val === undefined) return null;
	const n = typeof val === 'number' ? val : Number(val);
	return Number.isFinite(n) ? n : null;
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

function fmtIsoTime(iso: string | undefined): string {
	if (!iso) return '';
	const parts = iso.split('T')[1];
	return parts ? parts.slice(0, 5) : '';
}

const GEOCLUE_TECH_DESC_RE =
	/^(geoip|gps|gnss|wifi|wi-fi|3g|4g|5g|modem|cdma|gsm|nmea|static|ichnaea|mls|beacon)\b/i;
const GEOCLUE_TECH_TAG_RE = /\((?:ichnaea|mls|geoip)\)/i;

function sanitizeLocationLabel(raw: unknown): string {
	if (typeof raw !== 'string') return '';
	const clean = raw.trim();
	if (!clean) return '';
	if (GEOCLUE_TECH_DESC_RE.test(clean) || GEOCLUE_TECH_TAG_RE.test(clean)) return '';
	return clean;
}

function timezoneToCity(tz: unknown): string {
	if (typeof tz !== 'string') return '';
	const clean = tz.trim();
	return clean ? clean.replace(/_/g, ' ') : '';
}

function assertHttpUrl(url: string): string {
	const trimmed = String(url ?? '').trim();
	if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
		throw new Error(`Unsupported URL scheme (only http/https allowed): ${trimmed.slice(0, 64)}`);
	}
	return trimmed;
}

export function normalizeOpenMeteoForecast(
	json: any,
	coords: { lat: number; lon: number; city?: string | null },
	nowMs = Date.now()
): WeatherSnapshot {
	const cur = json?.current;
	const curTemp = parseFiniteNum(cur?.temperature_2m);
	if (!cur || curTemp === null) {
		throw new Error('Unexpected response from weather service');
	}

	const isDay = Boolean(cur.is_day ?? 1);
	const { condition, iconName } = wmoToInfo(Number(cur.weather_code ?? 0), isDay);

	const hourly: HourlyPoint[] = [];
	const hTimes: unknown[] = Array.isArray(json?.hourly?.time) ? json.hourly.time : [];
	const hTemps: unknown[] = Array.isArray(json?.hourly?.temperature_2m) ? json.hourly.temperature_2m : [];
	const hCodes: unknown[] = Array.isArray(json?.hourly?.weather_code) ? json.hourly.weather_code : [];
	const hPrecip: unknown[] = Array.isArray(json?.hourly?.precipitation_probability)
		? json.hourly.precipitation_probability
		: [];
	let firstPrecip: number | null = null;

	for (let i = 0; i < hTimes.length && hourly.length < 6; i++) {
		const rawTime = hTimes[i];
		if (typeof rawTime !== 'string') continue;
		const dt = new Date(rawTime);
		if (Number.isNaN(dt.getTime()) || dt.getTime() < nowMs - 1800_000) continue;

		const precipVal = parseFiniteNum(hPrecip[i]);
		if (firstPrecip === null && precipVal !== null) {
			firstPrecip = Math.round(precipVal);
		}

		const tempVal = parseFiniteNum(hTemps[i]);
		if (tempVal === null) continue;

		const hr = dt.getHours();
		const h12 = hr % 12 || 12;
		hourly.push({
			hourLabel: hourly.length === 0 ? 'Now' : `${h12}${hr >= 12 ? 'P' : 'A'}`,
			tempC: Math.round(tempVal),
			iconName: wmoToInfo(Number(hCodes[i] ?? 0), hr >= 6 && hr < 18).iconName
		});
	}

	const daily: DailyPoint[] = [];
	const dTimes: unknown[] = Array.isArray(json?.daily?.time) ? json.daily.time : [];
	const dMin: unknown[] = Array.isArray(json?.daily?.temperature_2m_min) ? json.daily.temperature_2m_min : [];
	const dMax: unknown[] = Array.isArray(json?.daily?.temperature_2m_max) ? json.daily.temperature_2m_max : [];
	const dCodes: unknown[] = Array.isArray(json?.daily?.weather_code) ? json.daily.weather_code : [];
	const dPrecip: unknown[] = Array.isArray(json?.daily?.precipitation_probability_max)
		? json.daily.precipitation_probability_max
		: [];
	const dSunrise: unknown[] = Array.isArray(json?.daily?.sunrise) ? json.daily.sunrise : [];
	const dSunset: unknown[] = Array.isArray(json?.daily?.sunset) ? json.daily.sunset : [];

	for (let i = 0; i < Math.min(7, dTimes.length); i++) {
		const dateKey = String(dTimes[i] ?? '').slice(0, 10);
		if (!dateKey) continue;
		const dt = new Date(`${dateKey}T12:00:00`);
		const info = wmoToInfo(Number(dCodes[i] ?? 0), true);
		const precipVal = parseFiniteNum(dPrecip[i]);
		const lowVal = parseFiniteNum(dMin[i]);
		const highVal = parseFiniteNum(dMax[i]);
		if (lowVal === null || highVal === null) continue;

		daily.push({
			dayLabel:
				i === 0
					? 'Today'
					: Number.isNaN(dt.getTime())
						? dateKey
						: dt.toLocaleDateString(undefined, { weekday: 'short' }),
			lowC: Math.round(lowVal),
			highC: Math.round(highVal),
			iconName: info.iconName,
			dateKey,
			condition: info.condition,
			precipProb: precipVal !== null ? Math.round(precipVal) : null,
			sunrise: fmtIsoTime(typeof dSunrise[i] === 'string' ? (dSunrise[i] as string) : undefined),
			sunset: fmtIsoTime(typeof dSunset[i] === 'string' ? (dSunset[i] as string) : undefined)
		});
	}

	const feelsVal = parseFiniteNum(cur.apparent_temperature);
	const humVal = parseFiniteNum(cur.relative_humidity_2m);
	const windVal = parseFiniteNum(cur.wind_speed_10m);
	const uvVal = parseFiniteNum(json?.daily?.uv_index_max?.[0]);
	const cleanCity = sanitizeLocationLabel(coords.city);

	return {
		tempC: Math.round(curTemp),
		feelsLikeC: Math.round(feelsVal ?? curTemp),
		humidity: Math.round(humVal ?? 0),
		windKmh: Math.round(windVal ?? 0),
		uvIndex: uvVal !== null ? Math.round(uvVal * 10) / 10 : null,
		precipProb: firstPrecip,
		sunrise: fmtIsoTime(typeof dSunrise[0] === 'string' ? (dSunrise[0] as string) : undefined),
		sunset: fmtIsoTime(typeof dSunset[0] === 'string' ? (dSunset[0] as string) : undefined),
		condition,
		iconName,
		location:
			cleanCity ||
			timezoneToCity(json?.timezone) ||
			`${coords.lat.toFixed(2)}, ${coords.lon.toFixed(2)}`,
		hourly,
		daily,
		fetchedAtMs: nowMs
	};
}

export function createWorkerService(_ctx?: WorkerServiceContext) {
	const activeControllers = new Set<AbortController>();
	let disposed = false;

	async function fetchCappedJson(url: string, timeoutSec = 8): Promise<any> {
		if (disposed) {
			throw new Error('Weather worker disposed');
		}
		const trimmed = assertHttpUrl(url);
		const ac = new AbortController();
		activeControllers.add(ac);
		let timedOut = false;
		const safeTimeoutSec = Math.max(1, Number.isFinite(timeoutSec) ? timeoutSec : 8);
		const tid = setTimeout(() => {
			timedOut = true;
			ac.abort();
		}, safeTimeoutSec * 1000);

		try {
			const res = await fetch(trimmed, {
				signal: ac.signal,
				headers: { Accept: 'application/json' }
			});
			if (!res.ok) {
				throw new Error(`HTTP ${res.status || 'error'}`);
			}
			const cl = Number(res.headers.get('content-length') ?? 0);
			if (Number.isFinite(cl) && cl > FETCH_MAX_BYTES) {
				ac.abort();
				throw new Error(`HTTP response exceeded ${FETCH_MAX_BYTES} bytes`);
			}

			let bytes: Uint8Array;
			if (res.body && typeof res.body.getReader === 'function') {
				const reader = res.body.getReader();
				const chunks: Uint8Array[] = [];
				let total = 0;
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					if (!value) continue;
					total += value.byteLength;
					if (total > FETCH_MAX_BYTES) {
						try {
							await reader.cancel();
						} catch {
							// ignore
						}
						throw new Error(`HTTP response exceeded ${FETCH_MAX_BYTES} bytes`);
					}
					chunks.push(value);
				}
				bytes = new Uint8Array(total);
				let offset = 0;
				for (const chunk of chunks) {
					bytes.set(chunk, offset);
					offset += chunk.byteLength;
				}
			} else {
				const buf = await res.arrayBuffer();
				if (buf.byteLength > FETCH_MAX_BYTES) {
					throw new Error(`HTTP response exceeded ${FETCH_MAX_BYTES} bytes`);
				}
				bytes = new Uint8Array(buf);
			}

			return JSON.parse(new TextDecoder('utf-8').decode(bytes));
		} catch (err) {
			if (ac.signal.aborted) {
				throw new Error(
					timedOut ? `HTTP request timed out after ${safeTimeoutSec}s` : 'HTTP request cancelled',
					{ cause: err }
				);
			}
			throw err;
		} finally {
			clearTimeout(tid);
			activeControllers.delete(ac);
		}
	}

	async function geocodeCity(
		city: string,
		timeoutSec = 8,
		geocodingBaseUrl = DEFAULT_GEOCODING_BASE_URL
	): Promise<GeocodedCityResult | null> {
		const clean = String(city ?? '').trim();
		if (!clean) return null;
		const base = assertHttpUrl(geocodingBaseUrl).replace(/\?+$/, '');
		const sep = base.includes('?') ? '&' : '?';
		const url = `${base}${sep}name=${encodeURIComponent(clean)}&count=1&language=en&format=json`;
		const json = await fetchCappedJson(url, timeoutSec);
		const first = Array.isArray(json?.results) ? json.results[0] : null;
		const lat = parseCoord(first?.latitude, -90, 90);
		const lon = parseCoord(first?.longitude, -180, 180);
		if (lat === null || lon === null) return null;
		return {
			lat,
			lon,
			name: typeof first?.name === 'string' && first.name.trim() ? first.name.trim() : clean,
			...(typeof first?.country === 'string' ? { country: first.country } : {}),
			...(typeof first?.admin1 === 'string' ? { admin1: first.admin1 } : {})
		};
	}

	async function fetchWeather(params: WeatherFetchParams = {}): Promise<WeatherSnapshot> {
		let lat = parseCoord(params.lat, -90, 90);
		let lon = parseCoord(params.lon, -180, 180);
		let city = sanitizeLocationLabel(params.city) || null;
		const timeoutSec = params.timeoutSec ?? 8;

		if (lat === null || lon === null) {
			if (!city) {
				throw new Error('Location unavailable: missing coordinates or city');
			}
			const geo = await geocodeCity(city, timeoutSec, params.geocodingBaseUrl);
			if (!geo) {
				throw new Error(`Location not found for "${city}"`);
			}
			lat = geo.lat;
			lon = geo.lon;
			city = geo.name;
		}

		const forecastBase = assertHttpUrl(params.forecastBaseUrl ?? DEFAULT_FORECAST_BASE_URL).replace(/\?+$/, '');
		const sep = forecastBase.includes('?') ? '&' : '?';
		const url =
			`${forecastBase}${sep}latitude=${encodeURIComponent(String(lat))}` +
			`&longitude=${encodeURIComponent(String(lon))}` +
			`&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m` +
			`&hourly=temperature_2m,weather_code,precipitation_probability` +
			`&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max,precipitation_probability_max` +
			`&forecast_days=7&timezone=auto`;

		const json = await fetchCappedJson(url, timeoutSec);
		return normalizeOpenMeteoForecast(json, { lat, lon, city });
	}

	function dispose(): void {
		disposed = true;
		for (const ac of [...activeControllers]) {
			try {
				ac.abort();
			} catch {
				// ignore
			}
		}
		activeControllers.clear();
	}

	return {
		methods: {
			fetchWeather,
			geocodeCity
		},
		dispose
	};
}
