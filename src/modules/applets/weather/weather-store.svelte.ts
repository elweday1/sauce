/**
 * Weather Applet Reactive Store (`src/modules/applets/weather/weather-store.svelte.ts`).
 *
 * - ZERO import-time side effects.
 * - Persists temperature unit (`c` | `f`) + last valid forecast snapshot in
 *   `$XDG_STATE_HOME/shell/weather_state.json` via `#ui/createShellStore`.
 * - Honors KDL `unit` and `refreshMinutes` (and `refresh-minutes`).
 * - Uses Web `fetch()` with timeout & `AbortController` (cancelling in-flight requests
 *   cleanly on dispose or overlapping refresh).
 * - Pauses automatic refreshes whenever `session?.locked || session?.dpmsOff || metered || !online`.
 * - Tracks explicit `offline` / `unconfigured` / `error` states so UI is NEVER stuck on "Loading…".
 */

import { untrack } from 'svelte';
import type { WorkerRuntimeBridge } from '#host/types';
import type { LocationContract } from './deps.types.ts';
import type { NetworkContract } from './deps.types.ts';
import type { SessionContract } from './deps.types.ts';
import { createShellStore } from '#host/state-store';
import { getWeatherContext } from './index.ts';
import {
	assertHttpUrl,
	buildForecastUrl,
	buildGeocodingUrl,
	FETCH_MAX_BYTES,
	normalizeOpenMeteoForecast,
	parseCoord,
	parseGeocodingResult,
	sanitizeLocationLabel,
	type DailyPoint,
	type HourlyPoint,
	type WeatherSnapshot
} from './shared.ts';

export type { DailyPoint, HourlyPoint, WeatherSnapshot };

export type TempUnit = 'c' | 'f';
export type WeatherStatus = 'idle' | 'loading' | 'ready' | 'offline' | 'unconfigured' | 'error';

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
	latitude?: number;
	longitude?: number;
	city?: string;
}

const SNAPSHOT_MAX_AGE_MS = 6 * 3600_000;

function isValidPersistedSnapshot(snap: unknown): snap is WeatherSnapshot {
	if (!snap || typeof snap !== 'object') return false;
	const s = snap as Partial<WeatherSnapshot>;
	return (
		typeof s.tempC === 'number' &&
		Number.isFinite(s.tempC) &&
		typeof s.fetchedAtMs === 'number' &&
		Number.isFinite(s.fetchedAtMs) &&
		Array.isArray(s.hourly) &&
		Array.isArray(s.daily)
	);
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
	snapshot = $state.raw<WeatherSnapshot | null>(null);

	#revision = $state(0);
	#diskStore: ReturnType<typeof createShellStore<PersistedWeatherState>> | null = null;
	#inFlightAbort: AbortController | null = null;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#stopReactive: (() => void) | null = null;
	#unsubResume: (() => void) | null = null;
	#unsubWorkerReady: (() => void) | null = null;
	#resumeHookedSession: SessionContract | null = null;
	#microtaskRefreshQueued = false;
	#refreshSeq = 0;
	#started = false;
	#disposed = false;
	#unitUserSet = false;
	#refreshMinutes = 20;
	#configLat: number | null = null;
	#configLon: number | null = null;
	#configCity: string | null = null;
	#rawConfig: WeatherStoreConfig = {};

	#getLocation: () => LocationContract | undefined = () => undefined;
	#getSession: () => SessionContract | undefined = () => undefined;
	#getNetwork: () => NetworkContract | undefined = () => undefined;
	#explicitWorker: Pick<WorkerRuntimeBridge, 'running' | 'call'> | null = null;
	#getWorker: (() => Pick<WorkerRuntimeBridge, 'running' | 'call'> | null | undefined) | null = null;

	#resolveWorker(): Pick<WorkerRuntimeBridge, 'running' | 'call'> | null {
		return this.#explicitWorker ?? this.#getWorker?.() ?? getWeatherContext()?.worker ?? null;
	}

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

	#applyConfig(cfg: WeatherStoreConfig): {
		coordsChanged: boolean;
		intervalChanged: boolean;
		kdlUnit: TempUnit | undefined;
	} {
		this.#rawConfig = { ...cfg };
		const rawMin = Number(cfg.refreshMinutes ?? cfg['refresh-minutes'] ?? 20);
		const nextMin = Number.isFinite(rawMin)
			? Math.max(5, Math.min(180, Math.round(rawMin)))
			: 20;
		const nextLat = parseCoord(cfg.lat ?? cfg.latitude, -90, 90);
		const nextLon = parseCoord(cfg.lon ?? cfg.longitude, -180, 180);
		const nextCity = typeof cfg.city === 'string' && cfg.city.trim() ? cfg.city.trim() : null;

		const intervalChanged = nextMin !== this.#refreshMinutes;
		const coordsChanged =
			nextLat !== this.#configLat ||
			nextLon !== this.#configLon ||
			nextCity !== this.#configCity;

		this.#refreshMinutes = nextMin;
		this.#configLat = nextLat;
		this.#configLon = nextLon;
		this.#configCity = nextCity;

		return {
			coordsChanged,
			intervalChanged,
			kdlUnit: normalizeUnit(cfg.unit)
		};
	}

	#isSnapshotStale(): boolean {
		if (!this.snapshot) return true;
		return Date.now() - this.snapshot.fetchedAtMs >= this.#refreshMinutes * 60_000;
	}

	#scheduleMicrotaskRefresh(): void {
		if (this.#microtaskRefreshQueued || this.#disposed || !this.#started) return;
		this.#microtaskRefreshQueued = true;
		queueMicrotask(() => {
			this.#microtaskRefreshQueued = false;
			if (this.#disposed || !this.#started) return;
			void this.refresh(false);
		});
	}

	#hookSessionResume(): void {
		const sess = this.#getSession();
		if (sess === this.#resumeHookedSession) return;
		this.#unsubResume?.();
		this.#unsubResume = null;
		this.#resumeHookedSession = sess ?? null;
		if (sess?.onResume) {
			this.#unsubResume = sess.onResume(() => {
				if (this.#disposed || !this.#started || this.isSessionPaused) return;
				if (!this.snapshot || this.#isSnapshotStale()) {
					void this.refresh(false);
				}
				this.#scheduleNext();
			});
		}
	}

	#startReactiveWatchers(): void {
		if (this.#stopReactive) return;
		let locInit = true;
		let netInit = true;
		let sessInit = true;
		let prevLat: number | null = null;
		let prevLon: number | null = null;
		let prevOnline: boolean | undefined;
		let prevPaused: boolean | undefined;

		this.#stopReactive = $effect.root(() => {
			$effect(() => {
				const loc = this.#getLocation();
				const lat = loc?.lat ?? null;
				const lon = loc?.lon ?? null;
				const blocked = Boolean(loc?.blocked);

				untrack(() => {
					const valid =
						lat !== null &&
						lon !== null &&
						Number.isFinite(lat) &&
						Number.isFinite(lon);
					const moved =
						valid &&
						(prevLat === null ||
							prevLon === null ||
							Math.abs(lat - prevLat) > 0.02 ||
							Math.abs(lon - prevLon) > 0.02);
					prevLat = valid ? lat : null;
					prevLon = valid ? lon : null;

					if (locInit) {
						locInit = false;
						return;
					}
					if (this.#disposed || !this.#started) return;
					if (this.#configLat !== null && this.#configLon !== null) return;
					if (valid && !blocked && (moved || this.status === 'unconfigured' || !this.snapshot)) {
						this.#scheduleMicrotaskRefresh();
					}
				});
			});

			$effect(() => {
				const net = this.#getNetwork();
				const online = net ? Boolean(net.online) : undefined;

				untrack(() => {
					const transitionedOnline = prevOnline === false && online === true;
					prevOnline = online;
					if (netInit) {
						netInit = false;
						return;
					}
					if (this.#disposed || !this.#started) return;
					if (
						transitionedOnline &&
						(!this.snapshot || this.status === 'offline' || this.#isSnapshotStale())
					) {
						this.#scheduleMicrotaskRefresh();
					}
				});
			});

			$effect(() => {
				const sess = this.#getSession();
				const paused = Boolean(sess?.locked || sess?.dpmsOff);

				untrack(() => {
					const wasPaused = prevPaused;
					prevPaused = paused;
					if (sessInit) {
						sessInit = false;
						if (paused) this.#clearTimer();
						return;
					}
					if (this.#disposed || !this.#started) return;
					if (paused) {
						this.#clearTimer();
						return;
					}
					if (wasPaused === true) {
						if (this.pausedReason === 'Paused while display is off or locked') {
							this.pausedReason = null;
						}
						if (!this.snapshot || this.#isSnapshotStale()) {
							this.#scheduleMicrotaskRefresh();
						}
						this.#scheduleNext();
					}
				});
			});
		});
	}

	start(options: {
		config?: WeatherStoreConfig;
		getLocation: () => LocationContract | undefined;
		getSession: () => SessionContract | undefined;
		getNetwork: () => NetworkContract | undefined;
		worker?: Pick<WorkerRuntimeBridge, 'running' | 'call'> | null;
		getWorker?: () => Pick<WorkerRuntimeBridge, 'running' | 'call'> | null | undefined;
	}): void {
		this.#disposed = false;
		this.#getLocation = options.getLocation;
		this.#getSession = options.getSession;
		this.#getNetwork = options.getNetwork;
		if (options.worker !== undefined) this.#explicitWorker = options.worker;
		if (options.getWorker !== undefined) this.#getWorker = options.getWorker;

		if (!this.#unsubWorkerReady) {
			const ctx = getWeatherContext();
			if (ctx && typeof ctx.on === 'function') {
				this.#unsubWorkerReady = ctx.on('worker:ready', () => {
					if (this.#disposed || !this.#started || this.isSessionPaused) return;
					if (!this.snapshot || this.#isSnapshotStale()) {
						void this.refresh(false);
					}
				});
			}
		}

		const { coordsChanged, intervalChanged, kdlUnit } = this.#applyConfig(options.config ?? {});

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
					isValidPersistedSnapshot(saved.snapshot) &&
					Date.now() - saved.snapshot.fetchedAtMs < SNAPSHOT_MAX_AGE_MS
				) {
					const cleanLoc = sanitizeLocationLabel(saved.snapshot.location);
					this.snapshot = cleanLoc
						? saved.snapshot
						: { ...saved.snapshot, location: '', fetchedAtMs: 0 };
					this.status = 'ready';
					this.#revision += 1;
				}
			} catch {
				this.unit = kdlUnit ?? 'c';
			}
		} else if (kdlUnit && !this.#unitUserSet && kdlUnit !== this.unit) {
			this.unit = kdlUnit;
			this.#revision += 1;
		}

		this.#hookSessionResume();
		this.#startReactiveWatchers();

		if (this.#started) {
			if (intervalChanged && !this.isSessionPaused) {
				this.#scheduleNext();
			}
			if (coordsChanged) {
				void this.refresh(false);
			}
			return;
		}
		this.#started = true;
		void this.refresh(false);
		if (!this.isSessionPaused) {
			this.#scheduleNext();
		}
	}

	updateConfig(cfg: WeatherStoreConfig): void {
		const { coordsChanged, intervalChanged, kdlUnit } = this.#applyConfig(cfg);
		if (kdlUnit && !this.#unitUserSet && kdlUnit !== this.unit) {
			this.unit = kdlUnit;
			this.#revision += 1;
		}
		if (!this.#started || this.#disposed) return;
		if (intervalChanged && !this.isSessionPaused) {
			this.#scheduleNext();
		}
		if (coordsChanged) {
			void this.refresh(false);
		}
	}

	applySetting(key: string, value: unknown): void {
		if (key === 'unit') {
			const nextUnit = normalizeUnit(value);
			if (nextUnit) {
				this.#rawConfig = { ...this.#rawConfig, unit: nextUnit };
				if (nextUnit !== this.unit) {
					this.unit = nextUnit;
					this.#unitUserSet = true;
					this.#revision += 1;
					this.#persist();
				}
			}
			return;
		}
		if (key === 'refreshMinutes' || key === 'refresh-minutes') {
			this.updateConfig({ ...this.#rawConfig, refreshMinutes: Number(value) });
			return;
		}
		if (key === 'lat' || key === 'latitude') {
			// Drop the KDL alias so the freshly edited value always wins (`lat` outranks `latitude`).
			const { lat: _lat, latitude: _latitude, ...rest } = this.#rawConfig;
			this.updateConfig({ ...rest, latitude: value as number });
			return;
		}
		if (key === 'lon' || key === 'longitude') {
			const { lon: _lon, longitude: _longitude, ...rest } = this.#rawConfig;
			this.updateConfig({ ...rest, longitude: value as number });
			return;
		}
		if (key === 'city') {
			this.updateConfig({ ...this.#rawConfig, city: typeof value === 'string' ? value : undefined });
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#started = false;
		this.#microtaskRefreshQueued = false;
		this.#refreshSeq += 1;
		this.#clearTimer();
		this.#cancelInFlight();
		this.#stopReactive?.();
		this.#stopReactive = null;
		this.#unsubResume?.();
		this.#unsubResume = null;
		this.#unsubWorkerReady?.();
		this.#unsubWorkerReady = null;
		this.#explicitWorker = null;
		this.#getWorker = null;
		this.#resumeHookedSession = null;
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
		const raw = this.unit === 'f' ? Math.round((tempC * 9) / 5 + 32) : Math.round(tempC);
		const val = raw === 0 ? 0 : raw;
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
		if (this.#inFlightAbort) {
			try {
				this.#inFlightAbort.abort();
			} catch {
				// ignore
			}
			this.#inFlightAbort = null;
		}
	}

	#clearTimer(): void {
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
	}

	#scheduleNext(): void {
		this.#clearTimer();
		if (this.#disposed || !this.#started || this.isSessionPaused) return;

		const intervalMs = this.#refreshMinutes * 60 * 1000;
		this.#timer = setTimeout(() => {
			this.#timer = null;
			if (this.#disposed || !this.#started) return;
			void this.refresh(false).finally(() => this.#scheduleNext());
		}, intervalMs);
	}

	async #fetchJson(url: string, timeoutSec = 8): Promise<any> {
		const trimmed = assertHttpUrl(url);
		this.#cancelInFlight();
		const ac = new AbortController();
		this.#inFlightAbort = ac;
		let timedOut = false;
		const tid = setTimeout(() => {
			timedOut = true;
			ac.abort();
		}, Math.max(1, timeoutSec) * 1000);
		try {
			const res = await fetch(trimmed, { signal: ac.signal });
			if (!res.ok) {
				throw new Error(`HTTP ${res.status || 'error'}`);
			}
			const buf = await res.arrayBuffer();
			if (buf.byteLength > FETCH_MAX_BYTES) {
				throw new Error(`HTTP response exceeded ${FETCH_MAX_BYTES} bytes`);
			}
			return JSON.parse(new TextDecoder('utf-8').decode(buf));
		} catch (err) {
			if (ac.signal.aborted) {
				throw new Error(
					timedOut ? `HTTP request timed out after ${timeoutSec}s` : 'HTTP request cancelled',
					{ cause: err }
				);
			}
			throw err;
		} finally {
			clearTimeout(tid);
			if (this.#inFlightAbort === ac) {
				this.#inFlightAbort = null;
			}
		}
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
			} else {
				this.errorMessage = null;
			}
			return;
		}

		if (this.refreshing && !manual) return;

		const seq = ++this.#refreshSeq;
		if (this.refreshing) {
			this.#cancelInFlight();
		}

		this.pausedReason = null;
		this.refreshing = true;
		this.errorMessage = null;
		if (!this.snapshot) this.status = 'loading';

		try {
			let coords = this.#resolveCoordinates();
			if (!coords) {
				const loc = this.#getLocation();
				if (loc?.blocked) {
					this.status = this.snapshot ? 'ready' : 'unconfigured';
					this.errorMessage =
						'Location sharing is blocked. Resume location sharing or configure lat/lon in config.kdl.';
					return;
				}
				if (loc) {
					try {
						await loc.refresh();
					} catch {
						// continue to unconfigured handling
					}
					if (this.#disposed || seq !== this.#refreshSeq) return;
					coords = this.#resolveCoordinates();
				}
			}

			if (!coords && !this.#configCity) {
				this.status = this.snapshot ? 'ready' : 'unconfigured';
				this.errorMessage =
					'Location unavailable. Enable the location provider or configure lat/lon in config.kdl.';
				return;
			}

			const worker = this.#resolveWorker();
			if (worker?.running) {
				const nextSnapshot = await worker.call<WeatherSnapshot>('weather', 'fetchWeather', {
					lat: coords?.lat ?? null,
					lon: coords?.lon ?? null,
					city: coords?.city ?? this.#configCity ?? null,
					timeoutSec: 8
				});
				if (this.#disposed || seq !== this.#refreshSeq) return;
				this.snapshot = nextSnapshot;
				this.status = 'ready';
				this.errorMessage = null;
				this.#revision += 1;
				this.#persist();
				return;
			}

			if (!coords) {
				if (!this.#configCity) {
					this.status = this.snapshot ? 'ready' : 'unconfigured';
					this.errorMessage =
						'Location unavailable. Enable the location provider or configure lat/lon in config.kdl.';
					return;
				}
				const geoJson = await this.#fetchJson(buildGeocodingUrl(this.#configCity), 8);
				if (this.#disposed || seq !== this.#refreshSeq) return;
				const geo = parseGeocodingResult(geoJson, this.#configCity);
				if (!geo) {
					throw new Error(`Location not found for "${this.#configCity}"`);
				}
				coords = { lat: geo.lat, lon: geo.lon, city: geo.name };
			}

			const json = await this.#fetchJson(buildForecastUrl(coords.lat, coords.lon), 8);
			if (this.#disposed || seq !== this.#refreshSeq) return;

			this.snapshot = normalizeOpenMeteoForecast(json, coords);
			this.status = 'ready';
			this.errorMessage = null;
			this.#revision += 1;
			this.#persist();
		} catch (err) {
			if (this.#disposed || seq !== this.#refreshSeq) return;
			const msg = err instanceof Error ? err.message : 'Unable to fetch weather forecast';
			if (/cancelled/i.test(msg)) {
				if (!this.snapshot) this.status = 'idle';
				return;
			}
			this.errorMessage = msg;
			this.status = this.snapshot ? 'ready' : 'error';
		} finally {
			if (seq === this.#refreshSeq) {
				this.refreshing = false;
			}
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
