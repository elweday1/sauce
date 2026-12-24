/**
 * Privacy-First Geolocation Capability Provider (`shell.location` -> `geoclue`).
 *
 * Strict privacy-respecting resolution cascade (ZERO hardcoded coordinate fallbacks!):
 *  1. Manual coordinates from config (`lat`/`latitude`, `lon`/`longitude`, `city`) -> `source: 'manual'`
 *  2. Native `org.freedesktop.GeoClue2` D-Bus (`Manager.GetClient` -> `LocationUpdated`) via `#sys/dbus` -> `source: 'geoclue'`
 *  3. Opt-in IP geolocation ONLY when `allowIpLocation === true` (and not blocked) via standard Web
 *     `fetch()` + `AbortSignal` + 128 KiB byte cap -> `source: 'ip'`
 *  4. Otherwise cleanly reports `{ lat: null, lon: null, city: '', source: 'none' }`.
 */

import {
	call,
	createDbusClient,
	getAllProps,
	getProp,
	hasDbusBus,
	t,
	watchName,
	type DbusInterfaceSchema
} from '#sys/dbus';
import { settings } from '#sys/desktop';
import type { GeoclueModuleConfig, LocationContract, LocationSource } from './types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import { createProviderLifecycle } from '#ui/lib/provider-lifecycle.ts';

const GEOCLUE_BUS = 'org.freedesktop.GeoClue2';
const GEOCLUE_MANAGER_PATH = '/org/freedesktop/GeoClue2/Manager';
const GEOCLUE_MANAGER_IFACE = 'org.freedesktop.GeoClue2.Manager';
const GEOCLUE_CLIENT_IFACE = 'org.freedesktop.GeoClue2.Client';
const GEOCLUE_LOCATION_IFACE = 'org.freedesktop.GeoClue2.Location';
const GEOCLUE_DEMO_AGENT_UNIT = 'app-geoclue\\x2ddemo\\x2dagent@autostart.service';
const PERMISSION_STORE_BUS = 'org.freedesktop.impl.portal.PermissionStore';
const PERMISSION_STORE_PATH = '/org/freedesktop/impl/portal/PermissionStore';
const SYSTEMD_USER_BUS = 'org.freedesktop.systemd1';
const SYSTEMD_USER_PATH = '/org/freedesktop/systemd1';
const SYSTEMD_MANAGER_IFACE = 'org.freedesktop.systemd1.Manager';

const DEFAULT_DESKTOP_ID = 'dev.sauce.shell';
const GCLUE_ACCURACY_CITY = 4;
const GEOCLUE_DISTANCE_THRESHOLD_M = 1000;
const GEOCLUE_CLIENT_TIMEOUT_SEC = 12;
const IP_LOOKUP_MAX_BYTES = 128 * 1024; // 128 KiB cap for JSON response
const IP_LOOKUP_TIMEOUT_SEC = 5.5;

const GEOCLUE_CLIENT_SCHEMA = {
	methods: {
		Start: { args: [] }
	},
	properties: {
		DesktopId: { type: t.str, writable: true },
		RequestedAccuracyLevel: { type: t.u32, writable: true },
		DistanceThreshold: { type: t.u32, writable: true },
		Location: { type: t.objPath }
	},
	signals: {
		LocationUpdated: [t.objPath, t.objPath]
	}
} as const satisfies DbusInterfaceSchema;

const GEOCLUE_MANAGER_SCHEMA = {
	properties: {
		InUse: { type: t.bool }
	}
} as const satisfies DbusInterfaceSchema;

function parseFiniteCoord(val: unknown, min: number, max: number): number | null {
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

const GEOCLUE_TECH_DESC_RE =
	/^(geoip|gps|gnss|wifi|wi-fi|3g|4g|5g|modem|cdma|gsm|nmea|static|ichnaea|mls|beacon)\b/i;
const GEOCLUE_TECH_TAG_RE = /\((?:ichnaea|mls|geoip)\)/i;

function sanitizeGeoclueCity(raw: unknown): string {
	if (typeof raw !== 'string') return '';
	const clean = raw.trim();
	if (!clean) return '';
	if (GEOCLUE_TECH_DESC_RE.test(clean) || GEOCLUE_TECH_TAG_RE.test(clean)) return '';
	return clean;
}

class GeoclueLocationProvider implements LocationContract {
	readonly id = 'geoclue';
	readonly apiVersion = 1 as const;

	readonly #ctx: ModuleContext<GeoclueModuleConfig>;
	readonly #scope = createProviderLifecycle();
	readonly #clientScope = createProviderLifecycle();
	readonly #requestScope = createProviderLifecycle();

	#epoch = 0;
	#clientPath: string | null = null;
	#rawManagerInUse = false;
	#selfQueryActive = false;
	#refreshPromise: Promise<void> | null = null;
	#refreshEpoch = -1;

	#manualLat: number | null = null;
	#manualLon: number | null = null;
	#manualCity = '';
	#allowIpLocation = false;
	#desktopId = DEFAULT_DESKTOP_ID;

	#lat = $state<number | null>(null);
	#lon = $state<number | null>(null);
	#city = $state<string>('');
	#source = $state<LocationSource>('none');
	#inUse = $state<boolean>(false);
	#blocked = $state<boolean>(false);

	constructor(ctx: ModuleContext<GeoclueModuleConfig>) {
		this.#ctx = ctx;
		this.#applyConfig();
	}

	get lat(): number | null {
		return this.#lat;
	}

	get lon(): number | null {
		return this.#lon;
	}

	get city(): string | null {
		return this.#city;
	}

	get source(): LocationSource {
		return this.#source;
	}

	get inUse(): boolean {
		return this.#inUse;
	}

	get blocked(): boolean {
		return this.#blocked;
	}

	#applyConfig(): boolean {
		const cfg = (this.#ctx.config ?? {}) as GeoclueModuleConfig;
		const nextLat = parseFiniteCoord(cfg.lat ?? cfg.latitude, -90, 90);
		const nextLon = parseFiniteCoord(cfg.lon ?? cfg.longitude, -180, 180);
		const nextCity = typeof cfg.city === 'string' ? cfg.city.trim() : '';
		const nextAllowIp = cfg.allowIpLocation === true;
		const rawDesktop = cfg.desktopId;
		const nextDesktopId =
			typeof rawDesktop === 'string' && rawDesktop.trim() ? rawDesktop.trim() : DEFAULT_DESKTOP_ID;

		const changed =
			nextLat !== this.#manualLat ||
			nextLon !== this.#manualLon ||
			nextCity !== this.#manualCity ||
			nextAllowIp !== this.#allowIpLocation ||
			nextDesktopId !== this.#desktopId;

		this.#manualLat = nextLat;
		this.#manualLon = nextLon;
		this.#manualCity = nextCity;
		this.#allowIpLocation = nextAllowIp;
		this.#desktopId = nextDesktopId;
		return changed;
	}

	#reapplyConfig(): void {
		const hadManual = this.#source === 'manual';
		const hadIp = this.#source === 'ip';
		if (!this.#applyConfig()) return;

		this.#epoch += 1;
		this.#refreshPromise = null;
		this.#requestScope.stop();

		if (
			(hadManual && (this.#manualLat === null || this.#manualLon === null)) ||
			(hadIp && !this.#allowIpLocation)
		) {
			this.#setLocation(null, null, '', 'none');
		}

		if (this.#scope.alive) {
			void this.refresh();
		}
	}

	#setLocation(lat: number | null, lon: number | null, city: string, source: LocationSource): void {
		const changed =
			this.#lat !== lat || this.#lon !== lon || this.#city !== city || this.#source !== source;
		this.#lat = lat;
		this.#lon = lon;
		this.#city = city;
		this.#source = source;
		if (changed && this.#scope.alive) {
			this.#ctx.emit('location:updated', {
				lat: this.#lat,
				lon: this.#lon,
				city: this.#city,
				source: this.#source
			});
		}
	}

	#setGnomeLocationEnabled(enabled: boolean): void {
		settings.set('org.gnome.system.location', 'enabled', enabled);
	}

	async killShare(): Promise<void> {
		this.#epoch += 1;
		this.#refreshPromise = null;
		this.#blocked = true;
		this.#requestScope.stop();
		await this.#stopGeoclueClient();

		// 1. Revoke any xdg-desktop-portal location permissions
		// 2. Stop the user GeoClue2 authorization agent so geoclue immediately revokes
		//    all active non-system location clients for this UID and blocks new requests
		await Promise.all([
			call(
				{
					bus: 'session',
					name: PERMISSION_STORE_BUS,
					path: PERMISSION_STORE_PATH,
					iface: PERMISSION_STORE_BUS
				},
				'Delete',
				['location', 'location'],
				[t.str, t.str],
				AbortSignal.timeout(1500)
			).catch(() => {}),
			call(
				{
					bus: 'session',
					name: SYSTEMD_USER_BUS,
					path: SYSTEMD_USER_PATH,
					iface: SYSTEMD_MANAGER_IFACE
				},
				'StopUnit',
				[GEOCLUE_DEMO_AGENT_UNIT, 'replace'],
				[t.str, t.str],
				AbortSignal.timeout(2500)
			).catch(() => {})
		]);

		// 3. Mirror into GNOME location privacy setting if installed
		this.#setGnomeLocationEnabled(false);

		if (this.#scope.alive && this.#blocked) {
			await this.#syncManagerInUse();
		}
	}

	async resumeShare(): Promise<void> {
		this.#epoch += 1;
		this.#refreshPromise = null;
		this.#blocked = false;

		await call(
			{
				bus: 'session',
				name: SYSTEMD_USER_BUS,
				path: SYSTEMD_USER_PATH,
				iface: SYSTEMD_MANAGER_IFACE
			},
			'StartUnit',
			[GEOCLUE_DEMO_AGENT_UNIT, 'replace'],
			[t.str, t.str],
			AbortSignal.timeout(2500)
		).catch(() => {});

		this.#setGnomeLocationEnabled(true);

		if (this.#scope.alive && !this.#blocked) {
			await this.#syncManagerInUse();
			if (this.#scope.alive && !this.#blocked && this.#source === 'none') {
				void this.refresh();
			}
		}
	}

	#setInUse(next: boolean): void {
		if (this.#inUse === next) return;
		this.#inUse = next;
		this.#ctx.emit('location:in-use', { inUse: next });
	}

	#recomputeInUse(): void {
		// Suppress our own short one-shot GeoClue2 startup/refresh query so the shell
		// never falsely trips the user's Location privacy indicator for itself.
		this.#setInUse(this.#rawManagerInUse && !this.#selfQueryActive);
	}

	#setRawManagerInUse(next: boolean): void {
		this.#rawManagerInUse = next;
		this.#recomputeInUse();
	}

	async #syncManagerInUse(): Promise<void> {
		if (!this.#scope.alive) return;
		try {
			const val = await getProp<boolean>(
				{
					bus: 'system',
					name: GEOCLUE_BUS,
					path: GEOCLUE_MANAGER_PATH,
					iface: GEOCLUE_MANAGER_IFACE
				},
				'InUse'
			);
			if (!this.#scope.alive) return;
			this.#setRawManagerInUse(Boolean(val));
		} catch {
			if (this.#scope.alive) this.#setRawManagerInUse(false);
		}
	}

	#watchManagerInUse(): void {
		try {
			const managerClient = createDbusClient(
				{
					bus: 'system',
					name: GEOCLUE_BUS,
					path: GEOCLUE_MANAGER_PATH,
					iface: GEOCLUE_MANAGER_IFACE
				},
				GEOCLUE_MANAGER_SCHEMA
			);
			this.#scope.track(() => managerClient.dispose());
			this.#scope.track(
				managerClient.watchProps((changed, invalidated) => {
					if (!this.#scope.alive) return;
					if ('InUse' in changed) {
						this.#setRawManagerInUse(Boolean(changed.InUse));
					} else if (invalidated.includes('InUse')) {
						void this.#syncManagerInUse();
					}
				})
			);
		} catch {
			// ignore if system bus unavailable
		}

		try {
			const unwatch = watchName('system', GEOCLUE_BUS, {
				onAppear: () => {
					if (!this.#scope.alive) return;
					void this.#syncManagerInUse();
					if (
						!this.#blocked &&
						this.#manualLat === null &&
						this.#source !== 'geoclue' &&
						!this.#refreshPromise
					) {
						void this.refresh();
					}
				},
				onVanish: () => {
					this.#clientScope.stop();
					this.#clientPath = null;
					this.#selfQueryActive = false;
					this.#setRawManagerInUse(false);
				}
			});
			this.#scope.track(unwatch);
		} catch {
			// ignore headless
		}
	}

	async start(): Promise<void> {
		if (!this.#scope.start()) return;
		this.#applyConfig();
		this.#scope.track(
			this.#ctx.on('host:setting-changed', (ev) => {
				if (ev?.moduleId === this.#ctx.id) {
					this.#reapplyConfig();
				}
			})
		);
		this.#watchManagerInUse();
		void this.refresh();
	}

	stop(): void {
		if (!this.#scope.alive) return;
		this.#epoch += 1;
		this.#refreshPromise = null;

		this.#requestScope.stop();
		this.#scope.stop();
		this.#teardownGeoclue();

		this.#rawManagerInUse = false;
		this.#inUse = false;
	}

	#stopClientPath(path: string): Promise<void> {
		return call(
			{
				bus: 'system',
				name: GEOCLUE_BUS,
				path,
				iface: GEOCLUE_CLIENT_IFACE
			},
			'Stop',
			undefined,
			undefined,
			AbortSignal.timeout(1500)
		)
			.then(() => {})
			.catch(() => {});
	}

	#teardownGeoclue(): void {
		this.#clientScope.stop();
		this.#selfQueryActive = false;
		const path = this.#clientPath;
		this.#clientPath = null;
		if (path) {
			void this.#stopClientPath(path);
		}
	}

	/**
	 * Stops our temporary one-shot GeoClue2 client and re-syncs `Manager.InUse` so
	 * the shell releases GeoClue2 immediately after obtaining a fix (or timing out).
	 */
	async #stopGeoclueClient(): Promise<void> {
		this.#clientScope.stop();

		const path = this.#clientPath;
		this.#clientPath = null;
		if (path) {
			await this.#stopClientPath(path);
		}

		this.#selfQueryActive = false;
		if (this.#scope.alive) {
			await this.#syncManagerInUse();
		} else {
			this.#recomputeInUse();
		}
	}

	async refresh(): Promise<void> {
		if (!this.#scope.alive) return;
		if (this.#refreshPromise && this.#refreshEpoch === this.#epoch) {
			return this.#refreshPromise;
		}

		const epoch = this.#epoch;
		const task = this.#runRefresh(epoch).finally(() => {
			if (this.#refreshPromise === task) {
				this.#refreshPromise = null;
			}
		});
		this.#refreshEpoch = epoch;
		this.#refreshPromise = task;
		return task;
	}

	async #runRefresh(epoch: number): Promise<void> {
		const isCurrent = () => this.#scope.alive && epoch === this.#epoch;

		// 1. Manual configuration takes absolute priority (zero D-Bus or network traffic)
		if (this.#manualLat !== null && this.#manualLon !== null) {
			this.#setLocation(this.#manualLat, this.#manualLon, this.#manualCity, 'manual');
			return;
		}

		// 2. Native GeoClue2 D-Bus (skip when user has explicitly blocked location sharing)
		if (!this.#blocked) {
			const geoclueOk = await this.#tryGeoclue(epoch);
			if (geoclueOk || !isCurrent()) return;
		}

		// 3. Opt-in IP geolocation ONLY when explicitly enabled and not blocked
		if (!this.#blocked && this.#allowIpLocation) {
			const ipOk = await this.#tryIpGeolocation(epoch);
			if (ipOk || !isCurrent()) return;
		}

		// 4. Privacy-first fallback: never fabricate coordinates
		if (isCurrent() && this.#source !== 'geoclue' && this.#source !== 'manual') {
			this.#setLocation(null, null, '', 'none');
		}
	}

	async #readGeoclueLocation(locPath: string, epoch: number): Promise<boolean> {
		if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked || !locPath || locPath === '/') {
			return false;
		}
		try {
			const props = await getAllProps({
				bus: 'system',
				name: GEOCLUE_BUS,
				path: locPath,
				iface: GEOCLUE_LOCATION_IFACE
			});
			if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked) return false;
			const lat = parseFiniteCoord(props.Latitude, -90, 90);
			const lon = parseFiniteCoord(props.Longitude, -180, 180);
			if (lat === null || lon === null) return false;
			const city = sanitizeGeoclueCity(props.Description);
			this.#setLocation(lat, lon, city, 'geoclue');
			return true;
		} catch {
			return false;
		}
	}

	async #tryGeoclue(epoch: number): Promise<boolean> {
		if (!hasDbusBus('system')) return false;

		await this.#stopGeoclueClient();
		if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked) return false;

		this.#selfQueryActive = true;
		this.#recomputeInUse();

		try {
			const clientPath = await call<string>(
				{
					bus: 'system',
					name: GEOCLUE_BUS,
					path: GEOCLUE_MANAGER_PATH,
					iface: GEOCLUE_MANAGER_IFACE
				},
				'GetClient',
				undefined,
				undefined,
				AbortSignal.timeout(2500)
			);
			if (
				!this.#scope.alive ||
				epoch !== this.#epoch ||
				this.#blocked ||
				typeof clientPath !== 'string' ||
				!clientPath.startsWith('/')
			) {
				if (typeof clientPath === 'string' && clientPath.startsWith('/')) {
					void this.#stopClientPath(clientPath);
				}
				await this.#stopGeoclueClient();
				return false;
			}

			this.#clientPath = clientPath;
			const clientTarget = {
				bus: 'system' as const,
				name: GEOCLUE_BUS,
				path: clientPath,
				iface: GEOCLUE_CLIENT_IFACE
			};
			const client = createDbusClient(clientTarget, GEOCLUE_CLIENT_SCHEMA);
			this.#clientScope.start(), this.#clientScope.track(() => client.dispose());

			// Configure DesktopId & city-level accuracy before Start()
			await Promise.allSettled([
				client.setProp('DesktopId', this.#desktopId),
				client.setProp('RequestedAccuracyLevel', GCLUE_ACCURACY_CITY),
				client.setProp('DistanceThreshold', GEOCLUE_DISTANCE_THRESHOLD_M)
			]);
			if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked) {
				await this.#stopGeoclueClient();
				return false;
			}

			let gotFixThisAttempt = false;
			let settleFix: (ok: boolean) => void = () => {};
			const fixPromise = new Promise<boolean>((resolve) => {
				let resolved = false;
				settleFix = (ok: boolean) => {
					if (resolved) return;
					resolved = true;
					resolve(ok);
				};
				this.#clientScope.start(), this.#clientScope.track(() => settleFix(false));
			});

			let readingLoc = false;
			const handleLocPath = async (locPath: string): Promise<void> => {
				if (!locPath || locPath === '/' || readingLoc) return;
				readingLoc = true;
				try {
					const ok = await this.#readGeoclueLocation(locPath, epoch);
					if (ok) {
						gotFixThisAttempt = true;
						settleFix?.(true);
						void this.#stopGeoclueClient();
					}
				} finally {
					readingLoc = false;
				}
			};

			this.#clientScope.start(), this.#clientScope.track(
				client.watchSignal('LocationUpdated', (_oldLoc, newLoc) => {
					if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked) return;
					const newLocPath = String(newLoc ?? '');
					if (newLocPath && newLocPath !== '/') {
						void handleLocPath(newLocPath);
					}
				})
			);

			// Hard ceiling: never leave a GeoClue2 client running indefinitely if no fix arrives.
			this.#clientScope.timeout(() => {
				settleFix?.(false);
				void this.#stopGeoclueClient();
			}, GEOCLUE_CLIENT_TIMEOUT_SEC * 1000);

			await call(clientTarget, 'Start', undefined, undefined, AbortSignal.timeout(3000));
			if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked) {
				await this.#stopGeoclueClient();
				return false;
			}

			// LocationUpdated may already have resolved while Start() was awaiting
			if (gotFixThisAttempt) {
				await this.#stopGeoclueClient();
				return true;
			}

			const curLoc = await client.getProp('Location').catch(() => '/');
			if (curLoc && curLoc !== '/') {
				const ok = await this.#readGeoclueLocation(String(curLoc), epoch);
				if (ok) {
					settleFix?.(true);
					await this.#stopGeoclueClient();
					return true;
				}
			}

			return await fixPromise;
		} catch {
			await this.#stopGeoclueClient();
			return false;
		}
	}

	async #tryIpGeolocation(epoch: number): Promise<boolean> {
		if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked) return false;
		const ac = new AbortController();
		this.#requestScope.start();
		this.#requestScope.track(() => ac.abort());
		const timeoutSig = AbortSignal.timeout(Math.round(IP_LOOKUP_TIMEOUT_SEC * 1000));
		const signal =
			typeof AbortSignal.any === 'function' ? AbortSignal.any([ac.signal, timeoutSig]) : ac.signal;

		try {
			const res = await fetch('https://ipwho.is/', { signal });
			if (!res.ok) return false;
			const buf = await res.arrayBuffer();
			if (buf.byteLength > IP_LOOKUP_MAX_BYTES) return false;
			const geo = JSON.parse(new TextDecoder('utf-8').decode(buf)) as Record<string, unknown>;
			if (!this.#scope.alive || epoch !== this.#epoch || this.#blocked) return false;
			if (!geo || typeof geo !== 'object' || geo.success === false) return false;

			const lat = parseFiniteCoord(geo.latitude, -90, 90);
			const lon = parseFiniteCoord(geo.longitude, -180, 180);
			if (lat === null || lon === null) return false;

			const rawCity = typeof geo.city === 'string' ? geo.city.trim() : '';
			const rawCountry = typeof geo.country_code === 'string' ? geo.country_code.trim() : '';
			const cityName = rawCity ? `${rawCity}${rawCountry ? `, ${rawCountry}` : ''}` : '';
			this.#setLocation(lat, lon, cityName, 'ip');
			return true;
		} catch {
			return false;
		} finally {
			this.#requestScope.stop();
		}
	}
}

export const geoclueModule: ModuleBehavior<GeoclueModuleConfig> = {
	probe: () => true,
	async start(ctx: ModuleContext<GeoclueModuleConfig>) {
		const instance = new GeoclueLocationProvider(ctx);
		ctx.provide<LocationContract>('location', instance);
		await instance.start();
		return () => instance.stop();
	}
};

export default geoclueModule;
