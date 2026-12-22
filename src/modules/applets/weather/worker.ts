/**
 * Weather Applet Supervised Worker (`src/modules/applets/weather/worker.ts`).
 *
 * Executes Open-Meteo geocoding + forecast HTTP fetches and JSON normalization inside
 * the `sauce-core` worker daemon using standard Node/Web `fetch()` + `AbortController`
 * with a strict 512 KiB response cap, keeping network & JSON work off the GTK/GJS thread.
 */

import {
	assertHttpUrl,
	buildForecastUrl,
	buildGeocodingUrl,
	DEFAULT_FORECAST_BASE_URL,
	DEFAULT_GEOCODING_BASE_URL,
	FETCH_MAX_BYTES,
	normalizeOpenMeteoForecast,
	parseCoord,
	parseGeocodingResult,
	sanitizeLocationLabel,
	type DailyPoint,
	type GeocodedCityResult,
	type HourlyPoint,
	type WeatherSnapshot
} from './shared.ts';

export { normalizeOpenMeteoForecast };
export type { DailyPoint, GeocodedCityResult, HourlyPoint, WeatherSnapshot };

export interface WeatherFetchParams {
	readonly lat?: number | null;
	readonly lon?: number | null;
	readonly city?: string | null;
	readonly timeoutSec?: number;
	readonly forecastBaseUrl?: string;
	readonly geocodingBaseUrl?: string;
}

interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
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
		const json = await fetchCappedJson(buildGeocodingUrl(clean, geocodingBaseUrl), timeoutSec);
		return parseGeocodingResult(json, clean);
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

		const url = buildForecastUrl(lat, lon, params.forecastBaseUrl ?? DEFAULT_FORECAST_BASE_URL);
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
