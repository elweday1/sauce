/**
 * Global City Search & Live Sky Conditions (`src/modules/dash/world-cities.svelte.ts`).
 *
 * - ZERO import-time side effects, ZERO `#gtk` imports.
 * - Offline matching across built-in global presets + all ~400 standard IANA timezones.
 * - Live Open-Meteo Geocoding search when online (`searchWorldCities`).
 * - Batched single-request Open-Meteo sky temperature & WMO icon lookup (`worldCitySky`).
 */

import { isValidTimezone, WORLD_CLOCK_PRESETS, type WorldClockEntry } from './dash-tools.svelte.ts';

export interface CitySearchResult {
	readonly id: string;
	readonly label: string;
	readonly tz: string;
	readonly lat?: number;
	readonly lon?: number;
	readonly country?: string;
	readonly region?: string;
	readonly source: 'preset' | 'remote' | 'iana';
}

export type CitySkyTone = 'clear-day' | 'clear-night' | 'cloud' | 'rain' | 'storm' | 'snow';

export interface CitySkyCondition {
	readonly tempC: number;
	readonly tempText: string;
	readonly iconName: string;
	readonly skyTone: CitySkyTone;
	readonly label: string;
	readonly isDay: boolean;
	readonly fetchedAtMs: number;
}

const SKY_TTL_MS = 20 * 60_000;
const FETCH_MAX_BYTES = 256 * 1024;
const PRESET_BY_TZ = new Map<string, WorldClockEntry>(
	WORLD_CLOCK_PRESETS.map((p) => [p.tz.toLowerCase(), p])
);

let cachedIanaZones: readonly string[] | null = null;
function getAllIanaZones(): readonly string[] {
	if (cachedIanaZones) return cachedIanaZones;
	try {
		const supported = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
		if (typeof supported === 'function') {
			cachedIanaZones = supported('timeZone').filter((z) => z.includes('/'));
			return cachedIanaZones;
		}
	} catch {
		// fall back
	}
	cachedIanaZones = [];
	return cachedIanaZones;
}

function mapWmoToSky(code: number, isDay: boolean): { iconName: string; skyTone: CitySkyTone; label: string } {
	if (code === 0) {
		return {
			iconName: isDay ? 'wb_sunny' : 'bedtime',
			skyTone: isDay ? 'clear-day' : 'clear-night',
			label: 'Clear'
		};
	}
	if (code === 1 || code === 2) {
		return {
			iconName: isDay ? 'partly_cloudy_day' : 'nights_stay',
			skyTone: isDay ? 'clear-day' : 'clear-night',
			label: code === 1 ? 'Mostly clear' : 'Partly cloudy'
		};
	}
	if (code === 3) return { iconName: 'cloud', skyTone: 'cloud', label: 'Cloudy' };
	if (code === 45 || code === 48) return { iconName: 'foggy', skyTone: 'cloud', label: 'Fog' };
	if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) {
		return { iconName: 'rainy', skyTone: 'rain', label: 'Rain' };
	}
	if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
		return { iconName: 'ac_unit', skyTone: 'snow', label: 'Snow' };
	}
	if (code === 95 || code === 96 || code === 99) {
		return { iconName: 'thunderstorm', skyTone: 'storm', label: 'Storm' };
	}
	return {
		iconName: isDay ? 'partly_cloudy_day' : 'nights_stay',
		skyTone: isDay ? 'clear-day' : 'clear-night',
		label: 'Clear'
	};
}

async function fetchJsonCapped(url: string, timeoutMs: number, externalSignal?: AbortSignal): Promise<any> {
	if (typeof fetch !== 'function') return null;
	const ac = new AbortController();
	let onExternalAbort: (() => void) | null = null;
	if (externalSignal) {
		if (externalSignal.aborted) return null;
		onExternalAbort = () => ac.abort();
		externalSignal.addEventListener('abort', onExternalAbort, { once: true });
	}
	const tid = setTimeout(() => ac.abort(), Math.max(500, timeoutMs));
	try {
		const res = await fetch(url, { signal: ac.signal });
		if (!res.ok) return null;
		const buf = await res.arrayBuffer();
		if (buf.byteLength > FETCH_MAX_BYTES) return null;
		return JSON.parse(new TextDecoder('utf-8').decode(buf));
	} catch {
		return null;
	} finally {
		clearTimeout(tid);
		if (externalSignal && onExternalAbort) {
			externalSignal.removeEventListener('abort', onExternalAbort);
		}
	}
}

export function matchOfflineCities(query: string, limit = 16): CitySearchResult[] {
	const q = query.trim().toLowerCase();
	const out: CitySearchResult[] = [];
	const seenKey = new Set<string>();

	for (const p of WORLD_CLOCK_PRESETS) {
		const hay = `${p.label} ${p.country ?? ''} ${p.tz}`.toLowerCase();
		if (q && !hay.includes(q)) continue;
		const key = `${p.label.toLowerCase()}|${p.tz.toLowerCase()}`;
		seenKey.add(key);
		out.push({
			id: p.id,
			label: p.label,
			tz: p.tz,
			lat: p.lat,
			lon: p.lon,
			country: p.country,
			source: 'preset'
		});
		if (out.length >= limit) return out;
	}

	if (!q) return out;

	for (const tz of getAllIanaZones()) {
		const rawCity = tz.split('/').pop() || tz;
		const city = rawCity.replace(/_/g, ' ');
		if (!city.toLowerCase().includes(q) && !tz.toLowerCase().includes(q)) continue;
		const key = `${city.toLowerCase()}|${tz.toLowerCase()}`;
		if (seenKey.has(key)) continue;
		seenKey.add(key);
		const region = tz.split('/')[0]?.replace(/_/g, ' ');
		out.push({
			id: tz.toLowerCase(),
			label: city,
			tz,
			region,
			source: 'iana'
		});
		if (out.length >= limit) break;
	}

	if (q.includes('/') && out.length < limit && isValidTimezone(query.trim())) {
		const rawTz = query.trim();
		const city = (rawTz.split('/').pop() || rawTz).replace(/_/g, ' ');
		const key = `${city.toLowerCase()}|${rawTz.toLowerCase()}`;
		if (!seenKey.has(key)) {
			out.push({ id: rawTz.toLowerCase(), label: city, tz: rawTz, source: 'iana' });
		}
	}

	return out;
}

export async function searchWorldCities(
	query: string,
	signal?: AbortSignal
): Promise<CitySearchResult[]> {
	const offline = matchOfflineCities(query, 12);
	const clean = query.trim();
	if (clean.length < 2) return offline;

	const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(clean)}&count=8&language=en&format=json`;
	const json = await fetchJsonCapped(url, 4500, signal);
	if (signal?.aborted) return offline;

	const results: CitySearchResult[] = [];
	const seenCityTz = new Set<string>();

	const pushResult = (item: CitySearchResult) => {
		const key = `${item.label.toLowerCase()}|${item.tz.toLowerCase()}`;
		if (seenCityTz.has(key)) return;
		seenCityTz.add(key);
		results.push(item);
	};

	if (Array.isArray(json?.results)) {
		for (const row of json.results) {
			const tz = typeof row?.timezone === 'string' ? row.timezone.trim() : '';
			const name = typeof row?.name === 'string' ? row.name.trim() : '';
			const lat = Number(row?.latitude);
			const lon = Number(row?.longitude);
			if (!tz || !name || !isValidTimezone(tz) || !Number.isFinite(lat) || !Number.isFinite(lon)) {
				continue;
			}
			const country = typeof row?.country === 'string' ? row.country.trim() : undefined;
			const region = typeof row?.admin1 === 'string' ? row.admin1.trim() : undefined;
			const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
			pushResult({
				id: `${slug}-${tz.toLowerCase()}`,
				label: name,
				tz,
				lat,
				lon,
				country,
				region,
				source: 'remote'
			});
		}
	}

	for (const off of offline) {
		pushResult(off);
	}

	return results.slice(0, 14);
}

class WorldCitySkyStore {
	conditions = $state.raw<Record<string, CitySkyCondition>>({});
	#resolvedCoords = new Map<string, { lat: number; lon: number } | null>();
	#inFlight = false;
	#pendingKey = '';

	getForCity(entry: { id?: string; tz: string; label?: string }): CitySkyCondition | null {
		return (
			(entry.id ? this.conditions[entry.id] : undefined) ??
			this.conditions[entry.tz] ??
			null
		);
	}

	#findCoords(entry: WorldClockEntry): { lat: number; lon: number } | null {
		if (typeof entry.lat === 'number' && typeof entry.lon === 'number' && Number.isFinite(entry.lat) && Number.isFinite(entry.lon)) {
			return { lat: entry.lat, lon: entry.lon };
		}
		const preset = PRESET_BY_TZ.get(entry.tz.toLowerCase());
		if (preset && typeof preset.lat === 'number' && typeof preset.lon === 'number') {
			return { lat: preset.lat, lon: preset.lon };
		}
		return this.#resolvedCoords.get(entry.id || entry.tz) ?? null;
	}

	ensureLoaded(entries: readonly WorldClockEntry[]): void {
		if (!Array.isArray(entries) || entries.length === 0 || typeof fetch !== 'function') return;
		const now = Date.now();
		const stale = entries.filter((e) => {
			const cur = this.getForCity(e);
			return !cur || now - cur.fetchedAtMs >= SKY_TTL_MS;
		});
		if (stale.length === 0 || this.#inFlight) return;
		const batchKey = stale.map((e) => `${e.id}:${e.tz}`).join('|');
		if (batchKey === this.#pendingKey && this.#inFlight) return;

		this.#inFlight = true;
		this.#pendingKey = batchKey;
		void this.#fetchBatch(stale).finally(() => {
			this.#inFlight = false;
			this.#pendingKey = '';
		});
	}

	async #fetchBatch(entries: readonly WorldClockEntry[]): Promise<void> {
		const resolved: Array<{ entry: WorldClockEntry; lat: number; lon: number }> = [];
		let geocodeBudget = 4;

		for (const entry of entries) {
			let coords = this.#findCoords(entry);
			if (!coords && geocodeBudget > 0 && !this.#resolvedCoords.has(entry.id || entry.tz)) {
				geocodeBudget -= 1;
				const q = entry.label || entry.tz.split('/').pop()?.replace(/_/g, ' ') || '';
				if (q) {
					const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=3&language=en&format=json`;
					const geoJson = await fetchJsonCapped(geoUrl, 4000);
					const hit = Array.isArray(geoJson?.results)
						? geoJson.results.find((r: any) => r?.timezone === entry.tz) ?? geoJson.results[0]
						: null;
					const lat = Number(hit?.latitude);
					const lon = Number(hit?.longitude);
					if (Number.isFinite(lat) && Number.isFinite(lon)) {
						coords = { lat, lon };
					}
					this.#resolvedCoords.set(entry.id || entry.tz, coords ?? null);
				}
			}
			if (coords) resolved.push({ entry, lat: coords.lat, lon: coords.lon });
		}

		if (resolved.length === 0) return;

		const lats = resolved.map((r) => r.lat.toFixed(3)).join(',');
		const lons = resolved.map((r) => r.lon.toFixed(3)).join(',');
		const url = `https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}&current=temperature_2m,weather_code,is_day&timezone=UTC`;
		const json = await fetchJsonCapped(url, 6000);
		if (!json) return;

		const rows = Array.isArray(json) ? json : [json];
		const now = Date.now();
		const nextMap: Record<string, CitySkyCondition> = { ...this.conditions };
		let updated = false;

		for (let i = 0; i < Math.min(rows.length, resolved.length); i++) {
			const cur = rows[i]?.current;
			const tempRaw = Number(cur?.temperature_2m);
			if (!Number.isFinite(tempRaw)) continue;
			const code = Number.isFinite(Number(cur?.weather_code)) ? Math.round(Number(cur.weather_code)) : 0;
			const isDay = Number(cur?.is_day) === 1;
			const mapped = mapWmoToSky(code, isDay);
			const tempC = Math.round(tempRaw);
			const cond: CitySkyCondition = {
				tempC,
				tempText: `${tempC}°`,
				iconName: mapped.iconName,
				skyTone: mapped.skyTone,
				label: mapped.label,
				isDay,
				fetchedAtMs: now
			};
			const { entry } = resolved[i];
			nextMap[entry.id] = cond;
			nextMap[entry.tz] = cond;
			updated = true;
		}

		if (updated) {
			this.conditions = nextMap;
		}
	}
}

export const worldCitySky = new WorldCitySkyStore();
