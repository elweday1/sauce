/**
 * Weather Applet Reactive Store (`src/modules/applets/weather/weather-store.svelte.ts`).
 *
 * - ZERO import-time side effects.
 * - Persists temperature unit (`c` | `f`) + last valid forecast snapshot in
 *   `$XDG_STATE_HOME/shell/weather_state.json` via `#ui/createShellStore`.
 * - Honors KDL `unit` and `refreshMinutes` (and `refresh-minutes`).
 * - Uses native `Soup.Session` with timeout & `Gio.Cancellable` (cancelling in-flight requests
 *   cleanly on dispose or overlapping refresh).
 * - Pauses automatic refreshes whenever `session?.locked || session?.dpmsOff || metered || !online`.
 * - Tracks explicit `offline` / `unconfigured` / `error` states so UI is NEVER stuck on "Loading…".
 */

import type { LocationContract } from '#modules/geoclue/types';
import type { NetworkContract } from '#modules/nm/types';
import type { SessionContract } from '#modules/logind-idle/types';
import { execAsync, getGI } from '#gtk';
import { createShellStore } from '#host/state-store';

export type TempUnit = 'c' | 'f';
export type WeatherStatus = 'idle' | 'loading' | 'ready' | 'offline' | 'unconfigured' | 'error';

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

interface PersistedWeatherState {
	unit?: TempUnit;
	unitUserSet?: boolean;
	snapshot?: WeatherSnapshot | null;
}

export interface WeatherStoreConfig {
	unit?: TempUnit;
	refreshMinutes?: number;
	'refresh-minutes'?: number;
	lat?: number;
	lon?: number;
	city?: string;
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

function normalizeUnit(raw: unknown): TempUnit | undefined {
	if (typeof raw !== 'string') return undefined;
	const clean = raw.trim().toLowerCase();
	if (clean === 'f' || clean === 'fahrenheit') return 'f';
	if (clean === 'c' || clean === 'celsius') return 'c';
	return undefined;
}

export class WeatherAppletStore {
	unit = $state<TempUnit>('c');
	status = $state<WeatherStatus>('idle');
	refreshing = $state(false);
	errorMessage = $state<string | null>(null);
	pausedReason = $state<string | null>(null);
	snapshot = $state<WeatherSnapshot | null>(null);

	#revision = $state(0);
	#diskStore: ReturnType<typeof createShellStore<PersistedWeatherState>> | null = null;
	#soupSession: any = null;
	#inFlightCancellable: any = null;
	#timerId: number | null = null;
	#fallbackTimer: ReturnType<typeof setTimeout> | null = null;
	#started = false;
	#disposed = false;
	#unitUserSet = false;
	#refreshMinutes = 15;
	#configLat: number | null = null;
	#configLon: number | null = null;
	#configCity: string | null = null;

	#getLocation: () => LocationContract | undefined = () => undefined;
	#getSession: () => SessionContract | undefined = () => undefined;
	#getNetwork: () => NetworkContract | undefined = () => undefined;

	get revision(): number {
		return this.#revision;
	}

	get available(): boolean {
		return this.snapshot !== null;
	}

	get isMetered(): boolean {
		const net = this.#getNetwork();
		return Boolean(net?.wifi?.metered || net?.ethernet?.metered);
	}

	get isOffline(): boolean {
		const net = this.#getNetwork();
		return Boolean(net && !net.online);
	}

	get isSessionPaused(): boolean {
		const sess = this.#getSession();
		return Boolean(sess?.locked || sess?.dpmsOff);
	}

	start(options: {
		config?: WeatherStoreConfig;
		getLocation: () => LocationContract | undefined;
		getSession: () => SessionContract | undefined;
		getNetwork: () => NetworkContract | undefined;
	}): void {
		this.#disposed = false;
		this.#getLocation = options.getLocation;
		this.#getSession = options.getSession;
		this.#getNetwork = options.getNetwork;

		const cfg = options.config ?? {};
		const rawMin = Number(cfg.refreshMinutes ?? cfg['refresh-minutes'] ?? 15);
		this.#refreshMinutes = Number.isFinite(rawMin)
			? Math.max(5, Math.min(180, Math.round(rawMin)))
			: 15;
		this.#configLat = typeof cfg.lat === 'number' && Number.isFinite(cfg.lat) ? cfg.lat : null;
		this.#configLon = typeof cfg.lon === 'number' && Number.isFinite(cfg.lon) ? cfg.lon : null;
		this.#configCity = typeof cfg.city === 'string' && cfg.city.trim() ? cfg.city.trim() : null;

		const kdlUnit = normalizeUnit(cfg.unit);

		if (!this.#diskStore) {
			try {
				this.#diskStore = createShellStore<PersistedWeatherState>(
					'weather_state.json',
					{ unit: kdlUnit ?? 'c', unitUserSet: false, snapshot: null },
					{ debounceMs: 250 }
				);
				const saved = this.#diskStore.current;
				this.#unitUserSet = Boolean(saved.unitUserSet);
				if (saved.unitUserSet && (saved.unit === 'c' || saved.unit === 'f')) {
					this.unit = saved.unit;
				} else if (kdlUnit) {
					this.unit = kdlUnit;
				} else if (saved.unit === 'c' || saved.unit === 'f') {
					this.unit = saved.unit;
				}
				if (
					saved.snapshot &&
					typeof saved.snapshot.tempC === 'number' &&
					Date.now() - saved.snapshot.fetchedAtMs < 6 * 3600_000
				) {
					this.snapshot = saved.snapshot;
					this.status = 'ready';
					this.#revision += 1;
				}
			} catch {
				this.unit = kdlUnit ?? 'c';
			}
		} else if (kdlUnit && !this.#unitUserSet) {
			this.unit = kdlUnit;
		}

		if (this.#started) return;
		this.#started = true;
		void this.refresh(false);
		this.#scheduleNext();
	}

	dispose(): void {
		this.#disposed = true;
		this.#started = false;
		this.#clearTimer();
		this.#cancelInFlight();
		this.#soupSession = null;
		this.#diskStore?.destroy();
		this.#diskStore = null;
	}

	setUnit(next: TempUnit): void {
		this.unit = next;
		this.#unitUserSet = true;
		this.#revision += 1;
		this.#persist();
	}

	toggleUnit(): void {
		this.setUnit(this.unit === 'f' ? 'c' : 'f');
	}

	formatTemp(tempC: number | null | undefined, withUnit = false): string {
		if (tempC === null || tempC === undefined || !Number.isFinite(tempC)) return '--°';
		const val = this.unit === 'f' ? Math.round((tempC * 9) / 5 + 32) : Math.round(tempC);
		return withUnit ? `${val}°${this.unit.toUpperCase()}` : `${val}°`;
	}

	#persist(): void {
		this.#diskStore?.set({
			unit: this.unit,
			unitUserSet: this.#unitUserSet,
			snapshot: this.snapshot
		});
	}

	#resolveCoordinates(): { lat: number; lon: number; city?: string } | null {
		if (this.#configLat !== null && this.#configLon !== null) {
			return {
				lat: this.#configLat,
				lon: this.#configLon,
				city: this.#configCity ?? undefined
			};
		}
		const loc = this.#getLocation();
		if (loc && loc.lat !== null && loc.lon !== null && Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) {
			return {
				lat: loc.lat,
				lon: loc.lon,
				city: loc.city ?? undefined
			};
		}
		return null;
	}

	#cancelInFlight(): void {
		if (this.#inFlightCancellable) {
			try {
				this.#inFlightCancellable.cancel?.();
			} catch {
				// ignore
			}
			this.#inFlightCancellable = null;
		}
	}

	#clearTimer(): void {
		if (this.#timerId !== null) {
			try {
				const GLib = getGI('GLib', '2.0');
				GLib?.Source?.remove?.(this.#timerId);
			} catch {
				// ignore
			}
			this.#timerId = null;
		}
		if (this.#fallbackTimer !== null) {
			clearTimeout(this.#fallbackTimer);
			this.#fallbackTimer = null;
		}
	}

	#scheduleNext(): void {
		this.#clearTimer();
		if (this.#disposed || !this.#started) return;

		const intervalSec = this.#refreshMinutes * 60;
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add_seconds) {
			this.#timerId = GLib.timeout_add_seconds(
				GLib.PRIORITY_DEFAULT_IDLE ?? 200,
				intervalSec,
				() => {
					this.#timerId = null;
					if (this.#disposed || !this.#started) return GLib.SOURCE_REMOVE ?? false;
					void this.refresh(false).finally(() => this.#scheduleNext());
					return GLib.SOURCE_REMOVE ?? false;
				}
			);
			return;
		}

		this.#fallbackTimer = setTimeout(() => {
			this.#fallbackTimer = null;
			if (this.#disposed || !this.#started) return;
			void this.refresh(false).finally(() => this.#scheduleNext());
		}, intervalSec * 1000);
	}

	async #fetchJsonWithSoup(url: string, timeoutSec = 8): Promise<any> {
		this.#cancelInFlight();
		const Soup = getGI('Soup', '3.0');
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');

		if (Soup?.Session && Soup?.Message && GLib) {
			if (!this.#soupSession) {
				this.#soupSession = new Soup.Session({ timeout: timeoutSec });
			}
			const session = this.#soupSession;
			session.timeout = timeoutSec;
			const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
			this.#inFlightCancellable = cancellable;

			return new Promise<any>((resolve, reject) => {
				try {
					const msg = Soup.Message.new('GET', url);
					if (!msg) {
						reject(new Error('Invalid weather request URL'));
						return;
					}
					session.send_and_read_async(
						msg,
						GLib.PRIORITY_DEFAULT ?? 0,
						cancellable,
						(_s: any, res: any) => {
							if (this.#inFlightCancellable === cancellable) {
								this.#inFlightCancellable = null;
							}
							try {
								const bytes = session.send_and_read_finish(res);
								const httpStatus = msg.get_status?.() ?? 200;
								if (httpStatus < 200 || httpStatus >= 300) {
									reject(new Error(`Weather server returned HTTP ${httpStatus}`));
									return;
								}
								const data = bytes?.get_data?.();
								const text = data ? new TextDecoder('utf-8').decode(data) : '';
								resolve(JSON.parse(text));
							} catch (err) {
								reject(err);
							}
						}
					);
				} catch (err) {
					reject(err);
				}
			});
		}

		const raw = await execAsync(['curl', '-fsS', '--max-time', String(timeoutSec), url]);
		return JSON.parse(raw);
	}

	/** Refreshes forecast data. Pass `manual = true` for explicit user Retry clicks. */
	async refresh(manual = false): Promise<void> {
		if (this.#disposed) return;

		// Pause automatic background fetches when locked, DPMS-off, offline, or on a metered link
		if (!manual && this.isSessionPaused) {
			this.pausedReason = 'Paused while display is off or locked';
			return;
		}
		if (this.isOffline) {
			this.pausedReason = 'Offline';
			this.errorMessage = 'No internet connection. Connect to a network and retry.';
			if (!this.snapshot) this.status = 'offline';
			return;
		}
		if (!manual && this.isMetered) {
			this.pausedReason = 'Auto-refresh paused on metered network';
			if (!this.snapshot) {
				this.status = 'offline';
				this.errorMessage = 'Metered network detected. Click Retry to fetch weather manually.';
			}
			return;
		}

		this.pausedReason = null;

		let coords = this.#resolveCoordinates();
		if (!coords) {
			const loc = this.#getLocation();
			if (loc) {
				try {
					await loc.refresh();
					coords = this.#resolveCoordinates();
				} catch {
					// continue to unconfigured handling
				}
			}
		}

		if (!coords) {
			this.status = this.snapshot ? 'ready' : 'unconfigured';
			this.errorMessage =
				'Location unavailable. Enable the location provider or configure lat/lon in config.kdl.';
			return;
		}

		if (this.refreshing) {
			if (!manual) return;
			this.#cancelInFlight();
		}

		this.refreshing = true;
		this.errorMessage = null;
		if (!this.snapshot) this.status = 'loading';

		const url =
			`https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(String(coords.lat))}` +
			`&longitude=${encodeURIComponent(String(coords.lon))}` +
			`&current=temperature_2m,relative_humidity_2m,apparent_temperature,is_day,weather_code,wind_speed_10m` +
			`&hourly=temperature_2m,weather_code,precipitation_probability` +
			`&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,uv_index_max,precipitation_probability_max` +
			`&forecast_days=7&timezone=auto`;

		try {
			const json = await this.#fetchJsonWithSoup(url, 8);
			if (this.#disposed) return;
			const cur = json?.current;
			if (!cur || typeof cur.temperature_2m !== 'number') {
				throw new Error('Unexpected response from weather service');
			}

			const isDay = Boolean(cur.is_day ?? 1);
			const { condition, iconName } = wmoToInfo(Number(cur.weather_code ?? 0), isDay);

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
				const h12 = hr % 12 || 12;
				hourly.push({
					hourLabel: hourly.length === 0 ? 'Now' : `${h12}${hr >= 12 ? 'P' : 'A'}`,
					tempC: Math.round(Number(hTemps[i] ?? 0)),
					iconName: wmoToInfo(Number(hCodes[i] ?? 0), hr >= 6 && hr < 18).iconName
				});
			}

			const daily: DailyPoint[] = [];
			const dTimes: string[] = json?.daily?.time ?? [];
			const dMin: number[] = json?.daily?.temperature_2m_min ?? [];
			const dMax: number[] = json?.daily?.temperature_2m_max ?? [];
			const dCodes: number[] = json?.daily?.weather_code ?? [];
			const dPrecip: Array<number | null | undefined> =
				json?.daily?.precipitation_probability_max ?? [];
			const dSunrise: string[] = json?.daily?.sunrise ?? [];
			const dSunset: string[] = json?.daily?.sunset ?? [];
			for (let i = 0; i < Math.min(7, dTimes.length); i++) {
				const dateKey = String(dTimes[i] ?? '').slice(0, 10);
				const dt = new Date(`${dateKey}T12:00:00`);
				const info = wmoToInfo(Number(dCodes[i] ?? 0), true);
				const rawPrecip = dPrecip[i];
				const precipProb =
					rawPrecip !== null && rawPrecip !== undefined && Number.isFinite(Number(rawPrecip))
						? Math.round(Number(rawPrecip))
						: null;
				daily.push({
					dayLabel: i === 0 ? 'Today' : dt.toLocaleDateString(undefined, { weekday: 'short' }),
					lowC: Math.round(Number(dMin[i] ?? 0)),
					highC: Math.round(Number(dMax[i] ?? 0)),
					iconName: info.iconName,
					dateKey,
					condition: info.condition,
					precipProb,
					sunrise: fmtIsoTime(dSunrise[i]),
					sunset: fmtIsoTime(dSunset[i])
				});
			}

			this.snapshot = {
				tempC: Math.round(Number(cur.temperature_2m)),
				feelsLikeC: Math.round(Number(cur.apparent_temperature ?? cur.temperature_2m)),
				humidity: Math.round(Number(cur.relative_humidity_2m ?? 0)),
				windKmh: Math.round(Number(cur.wind_speed_10m ?? 0)),
				uvIndex:
					json?.daily?.uv_index_max?.[0] !== undefined
						? Math.round(Number(json.daily.uv_index_max[0]) * 10) / 10
						: null,
				precipProb: firstPrecip,
				sunrise: fmtIsoTime(json?.daily?.sunrise?.[0]),
				sunset: fmtIsoTime(json?.daily?.sunset?.[0]),
				condition,
				iconName,
				location:
					coords.city ||
					(typeof json?.timezone === 'string'
						? json.timezone.replace(/_/g, ' ')
						: `${coords.lat.toFixed(2)}, ${coords.lon.toFixed(2)}`),
				hourly,
				daily,
				fetchedAtMs: Date.now()
			};
			this.status = 'ready';
			this.errorMessage = null;
			this.#revision += 1;
			this.#persist();
		} catch (err) {
			if (this.#disposed) return;
			const msg = err instanceof Error ? err.message : 'Unable to fetch weather forecast';
			if (/cancelled/i.test(msg)) return;
			this.errorMessage = msg;
			this.status = this.snapshot ? 'ready' : 'error';
		} finally {
			this.refreshing = false;
		}
	}
}

let sharedStore: WeatherAppletStore | null = null;

export function getWeatherStore(): WeatherAppletStore {
	if (!sharedStore) {
		sharedStore = new WeatherAppletStore();
	}
	return sharedStore;
}

export function disposeWeatherStore(): void {
	sharedStore?.dispose();
	sharedStore = null;
}
