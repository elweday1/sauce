/**
 * Privacy-First Geolocation Capability Provider (`shell.location` -> `geoclue`).
 *
 * Strict privacy-respecting resolution cascade (ZERO hardcoded coordinate fallbacks!):
 *  1. Manual coordinates from config (`lat`/`latitude`, `lon`/`longitude`, `city`) -> `source: 'manual'`
 *  2. Native `org.freedesktop.GeoClue2` D-Bus (`Manager.GetClient` -> `LocationUpdated`) -> `source: 'geoclue'`
 *  3. Opt-in IP geolocation ONLY when `allowIpLocation === true` via per-request `Soup.Message`
 *     + `Gio.Cancellable` timeout + strict byte cap (never mutates shared session timeout, never forks `curl`) -> `source: 'ip'`
 *  4. Otherwise cleanly reports `{ lat: null, lon: null, city: '', source: 'none' }`.
 */

import { getGI } from '#gtk';
import {
	callDbusMethod,
	getAllDbusProperties,
	getDbusConnection,
	getDbusProperty,
	setDbusProperty,
	unpackVariant,
	watchDbusName
} from '#gtk/dbus';
import type { LocationContract, LocationSource } from './types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';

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

const GCLUE_ACCURACY_CITY = 4;
const IP_LOOKUP_MAX_BYTES = 128 * 1024; // 128 KiB cap for JSON response
const HTTP_CHUNK_BYTES = 16_384;

function parseFiniteCoord(val: unknown, min: number, max: number): number | null {
	if (val === null || val === undefined || val === '') return null;
	const n = Number(val);
	if (!Number.isFinite(n) || n < min || n > max) return null;
	return n;
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
	const out = new Uint8Array(totalLength);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

class GeoclueLocationProvider implements LocationContract {
	readonly id = 'geoclue';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext;
	#started = false;
	#clientPath: string | null = null;
	#signalIds: number[] = [];
	#managerSignalIds: number[] = [];
	#unwatchGeoclue: (() => void) | null = null;
	#soupSession: any = null;
	#activeCancellables = new Set<any>();
	#activeTimers = new Set<ReturnType<typeof setTimeout>>();
	#geoclueStopTimer: ReturnType<typeof setTimeout> | null = null;
	#rawManagerInUse = false;
	#selfQueryActive = false;

	#manualLat: number | null;
	#manualLon: number | null;
	#manualCity: string;
	#allowIpLocation: boolean;
	#desktopId: string;

	#lat = $state<number | null>(null);
	#lon = $state<number | null>(null);
	#city = $state<string>('');
	#source = $state<LocationSource>('none');
	#inUse = $state<boolean>(false);
	#blocked = $state<boolean>(false);

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#manualLat = parseFiniteCoord(ctx.config.lat ?? ctx.config.latitude, -90, 90);
		this.#manualLon = parseFiniteCoord(ctx.config.lon ?? ctx.config.longitude, -180, 180);
		this.#manualCity = String(ctx.config.city ?? '').trim();
		this.#allowIpLocation = Boolean(
			ctx.config.allowIpLocation === true || ctx.config['allow-ip-location'] === true
		);
		this.#desktopId = String(
			ctx.config.desktopId ?? ctx.config['desktop-id'] ?? 'dev.shell.Desktop'
		).trim();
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

	#setGnomeLocationEnabled(enabled: boolean): void {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.Settings || !Gio?.SettingsSchemaSource) return;
		try {
			const source = Gio.SettingsSchemaSource.get_default?.();
			const schema = source?.lookup?.('org.gnome.system.location', true);
			if (!schema) return;
			const settings = new Gio.Settings({ schema_id: 'org.gnome.system.location' });
			settings.set_boolean('enabled', enabled);
		} catch {
			// ignore when schema unavailable
		}
	}

	async killShare(): Promise<void> {
		this.#blocked = true;
		await this.#stopGeoclueClient();

		// 1. Revoke any xdg-desktop-portal location permissions
		await callDbusMethod({
			bus: 'session',
			name: PERMISSION_STORE_BUS,
			path: PERMISSION_STORE_PATH,
			iface: PERMISSION_STORE_BUS,
			method: 'Delete',
			signature: '(ss)',
			args: ['location', 'location'],
			timeoutMs: 1500
		}).catch(() => {});

		// 2. Stop the user GeoClue2 authorization agent so geoclue immediately revokes
		//    all active non-system location clients for this UID and blocks new requests
		await callDbusMethod({
			bus: 'session',
			name: SYSTEMD_USER_BUS,
			path: SYSTEMD_USER_PATH,
			iface: SYSTEMD_MANAGER_IFACE,
			method: 'StopUnit',
			signature: '(ss)',
			args: [GEOCLUE_DEMO_AGENT_UNIT, 'replace'],
			timeoutMs: 2500
		}).catch(() => {});

		// 3. Mirror into GNOME location privacy setting if installed
		this.#setGnomeLocationEnabled(false);

		if (this.#started) {
			await this.#syncManagerInUse();
		}
	}

	async resumeShare(): Promise<void> {
		this.#blocked = false;

		await callDbusMethod({
			bus: 'session',
			name: SYSTEMD_USER_BUS,
			path: SYSTEMD_USER_PATH,
			iface: SYSTEMD_MANAGER_IFACE,
			method: 'StartUnit',
			signature: '(ss)',
			args: [GEOCLUE_DEMO_AGENT_UNIT, 'replace'],
			timeoutMs: 2500
		}).catch(() => {});

		this.#setGnomeLocationEnabled(true);

		if (this.#started) {
			await this.#syncManagerInUse();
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
		if (!this.#started) return;
		try {
			const val = await getDbusProperty<boolean>(
				{
					bus: 'system',
					name: GEOCLUE_BUS,
					path: GEOCLUE_MANAGER_PATH,
					iface: GEOCLUE_MANAGER_IFACE
				},
				'InUse'
			);
			if (!this.#started) return;
			this.#setRawManagerInUse(Boolean(val));
		} catch {
			if (this.#started) this.#setRawManagerInUse(false);
		}
	}

	#watchManagerInUse(): void {
		const conn = getDbusConnection('system');
		const Gio = getGI('Gio', '2.0');
		if (conn && Gio) {
			try {
				const flags = Gio.DBusSignalFlags?.NONE ?? 0;
				const subId = conn.signal_subscribe(
					GEOCLUE_BUS,
					'org.freedesktop.DBus.Properties',
					'PropertiesChanged',
					GEOCLUE_MANAGER_PATH,
					null,
					flags,
					(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
						if (!this.#started) return;
						const unpacked = unpackVariant(params);
						if (!Array.isArray(unpacked) || unpacked.length < 2) return;
						if (String(unpacked[0] ?? '') !== GEOCLUE_MANAGER_IFACE) return;
						const changed = unpacked[1];
						if (changed && typeof changed === 'object' && 'InUse' in changed) {
							this.#setRawManagerInUse(Boolean((changed as Record<string, unknown>).InUse));
						}
					}
				);
				if (typeof subId === 'number' && subId > 0) {
					this.#managerSignalIds.push(subId);
				}
			} catch {
				// ignore if system bus unavailable
			}
		}

		try {
			this.#unwatchGeoclue = watchDbusName(
				GEOCLUE_BUS,
				{
					onAppeared: () => {
						void this.#syncManagerInUse();
					},
					onVanished: () => {
						this.#setRawManagerInUse(false);
					}
				},
				'system'
			);
		} catch {
			// ignore headless
		}
	}

	#teardownManagerWatch(): void {
		if (this.#unwatchGeoclue) {
			try {
				this.#unwatchGeoclue();
			} catch {
				// ignore
			}
			this.#unwatchGeoclue = null;
		}
		const conn = getDbusConnection('system');
		if (conn) {
			for (const id of this.#managerSignalIds) {
				try {
					conn.signal_unsubscribe(id);
				} catch {
					// ignore
				}
			}
		}
		this.#managerSignalIds = [];
		this.#rawManagerInUse = false;
		this.#inUse = false;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#watchManagerInUse();
		void this.refresh();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		for (const t of this.#activeTimers) {
			clearTimeout(t);
		}
		this.#activeTimers.clear();

		for (const cancellable of this.#activeCancellables) {
			try {
				cancellable.cancel();
			} catch {
				// ignore
			}
		}
		this.#activeCancellables.clear();

		if (this.#soupSession) {
			try {
				this.#soupSession.abort?.();
			} catch {
				// ignore
			}
			this.#soupSession = null;
		}

		this.#teardownManagerWatch();
		this.#teardownGeoclue();
	}

	#clearGeoclueStopTimer(): void {
		if (this.#geoclueStopTimer !== null) {
			clearTimeout(this.#geoclueStopTimer);
			this.#activeTimers.delete(this.#geoclueStopTimer);
			this.#geoclueStopTimer = null;
		}
	}

	#teardownGeoclue(): void {
		this.#clearGeoclueStopTimer();
		this.#selfQueryActive = false;
		const conn = getDbusConnection('system');
		if (conn) {
			for (const id of this.#signalIds) {
				try {
					conn.signal_unsubscribe(id);
				} catch {
					// ignore
				}
			}
		}
		this.#signalIds = [];

		if (this.#clientPath) {
			const path = this.#clientPath;
			this.#clientPath = null;
			void callDbusMethod({
				bus: 'system',
				name: GEOCLUE_BUS,
				path,
				iface: GEOCLUE_CLIENT_IFACE,
				method: 'Stop',
				timeoutMs: 1500
			}).catch(() => {});
		}
	}

	/**
	 * Stops our temporary one-shot GeoClue2 client and re-syncs `Manager.InUse` so
	 * the shell releases GeoClue2 immediately after obtaining a fix (or timing out).
	 */
	async #stopGeoclueClient(): Promise<void> {
		this.#clearGeoclueStopTimer();
		const conn = getDbusConnection('system');
		if (conn) {
			for (const id of this.#signalIds) {
				try {
					conn.signal_unsubscribe(id);
				} catch {
					// ignore
				}
			}
		}
		this.#signalIds = [];

		const path = this.#clientPath;
		this.#clientPath = null;
		if (path) {
			await callDbusMethod({
				bus: 'system',
				name: GEOCLUE_BUS,
				path,
				iface: GEOCLUE_CLIENT_IFACE,
				method: 'Stop',
				timeoutMs: 1500
			}).catch(() => {});
		}

		this.#selfQueryActive = false;
		if (this.#started) {
			await this.#syncManagerInUse();
		} else {
			this.#recomputeInUse();
		}
	}

	async refresh(): Promise<void> {
		// 1. Manual configuration takes absolute priority (zero D-Bus or network traffic)
		if (this.#manualLat !== null && this.#manualLon !== null) {
			this.#lat = this.#manualLat;
			this.#lon = this.#manualLon;
			this.#city = this.#manualCity;
			this.#source = 'manual';
			return;
		}

		// 2. Native GeoClue2 D-Bus (skip when user has explicitly blocked location sharing)
		if (!this.#blocked) {
			const geoclueOk = await this.#tryGeoclue();
			if (geoclueOk) return;
			if (!this.#started) return;
		}

		// 3. Opt-in IP geolocation ONLY when explicitly enabled
		if (this.#allowIpLocation) {
			const ipOk = await this.#tryIpGeolocation();
			if (ipOk) return;
		}

		// 4. Privacy-first fallback: never fabricate coordinates
		if (this.#source !== 'geoclue' && this.#source !== 'manual') {
			this.#lat = null;
			this.#lon = null;
			this.#city = '';
			this.#source = 'none';
		}
	}

	async #readGeoclueLocation(locPath: string): Promise<boolean> {
		if (!this.#started || !locPath || locPath === '/') return false;
		try {
			const props = await getAllDbusProperties({
				bus: 'system',
				name: GEOCLUE_BUS,
				path: locPath,
				iface: GEOCLUE_LOCATION_IFACE
			});
			if (!this.#started) return false;
			const lat = parseFiniteCoord(props.Latitude, -90, 90);
			const lon = parseFiniteCoord(props.Longitude, -180, 180);
			if (lat === null || lon === null) return false;
			this.#lat = lat;
			this.#lon = lon;
			this.#city = String(props.Description ?? '').trim();
			this.#source = 'geoclue';
			this.#ctx.emit('location:updated', {
				lat: this.#lat,
				lon: this.#lon,
				city: this.#city,
				source: this.#source
			});
			return true;
		} catch {
			return false;
		}
	}

	async #tryGeoclue(): Promise<boolean> {
		const conn = getDbusConnection('system');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) return false;

		this.#selfQueryActive = true;
		this.#recomputeInUse();

		try {
			if (!this.#clientPath) {
				const clientPath = await callDbusMethod<string>({
					bus: 'system',
					name: GEOCLUE_BUS,
					path: GEOCLUE_MANAGER_PATH,
					iface: GEOCLUE_MANAGER_IFACE,
					method: 'GetClient',
					timeoutMs: 2500
				});
				if (!this.#started || typeof clientPath !== 'string' || !clientPath.startsWith('/')) {
					await this.#stopGeoclueClient();
					return false;
				}
				this.#clientPath = clientPath;

				// Configure DesktopId & city-level accuracy before Start()
				await setDbusProperty(
					{ bus: 'system', name: GEOCLUE_BUS, path: clientPath, iface: GEOCLUE_CLIENT_IFACE },
					'DesktopId',
					's',
					this.#desktopId
				).catch(() => {});
				await setDbusProperty(
					{ bus: 'system', name: GEOCLUE_BUS, path: clientPath, iface: GEOCLUE_CLIENT_IFACE },
					'RequestedAccuracyLevel',
					'u',
					GCLUE_ACCURACY_CITY
				).catch(() => {});
				await setDbusProperty(
					{ bus: 'system', name: GEOCLUE_BUS, path: clientPath, iface: GEOCLUE_CLIENT_IFACE },
					'DistanceThreshold',
					'u',
					1000
				).catch(() => {});

				const flags = Gio.DBusSignalFlags?.NONE ?? 0;
				this.#signalIds.push(
					conn.signal_subscribe(
						GEOCLUE_BUS,
						GEOCLUE_CLIENT_IFACE,
						'LocationUpdated',
						clientPath,
						null,
						flags,
						(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
							if (!this.#started) return;
							const unpacked = unpackVariant(params);
							const newLocPath = Array.isArray(unpacked) ? String(unpacked[1] ?? '') : '';
							if (newLocPath && newLocPath !== '/') {
								void this.#readGeoclueLocation(newLocPath).then((ok) => {
									if (ok) void this.#stopGeoclueClient();
								});
							}
						}
					)
				);

				await callDbusMethod({
					bus: 'system',
					name: GEOCLUE_BUS,
					path: clientPath,
					iface: GEOCLUE_CLIENT_IFACE,
					method: 'Start',
					timeoutMs: 3000
				});

				// Hard ceiling: never leave a GeoClue2 client running indefinitely if no fix arrives.
				this.#clearGeoclueStopTimer();
				const deadline = setTimeout(() => {
					this.#geoclueStopTimer = null;
					this.#activeTimers.delete(deadline);
					void this.#stopGeoclueClient();
				}, 12_000);
				this.#geoclueStopTimer = deadline;
				this.#activeTimers.add(deadline);
			}

			if (!this.#started || !this.#clientPath) {
				await this.#stopGeoclueClient();
				return false;
			}
			const clientProps = await getAllDbusProperties({
				bus: 'system',
				name: GEOCLUE_BUS,
				path: this.#clientPath,
				iface: GEOCLUE_CLIENT_IFACE
			});
			const curLoc = String(clientProps.Location ?? '/');
			if (curLoc && curLoc !== '/') {
				const ok = await this.#readGeoclueLocation(curLoc);
				if (ok) {
					await this.#stopGeoclueClient();
					return true;
				}
			}
			// GeoClue2 client is waiting up to 12s for initial LocationUpdated, then auto-stops.
			return this.#source === 'geoclue';
		} catch {
			await this.#stopGeoclueClient();
			return false;
		}
	}

	#getSoupSession(): any {
		if (this.#soupSession) return this.#soupSession;
		const Soup = getGI('Soup', '3.0');
		if (!Soup?.Session) return null;
		try {
			this.#soupSession = new Soup.Session();
			return this.#soupSession;
		} catch {
			return null;
		}
	}

	#soupFetchText(url: string, timeoutMs = 6000, maxBytes = IP_LOOKUP_MAX_BYTES): Promise<string> {
		const Soup = getGI('Soup', '3.0');
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const session = this.#getSoupSession();
		if (!session || !Soup?.Message || !Gio?.Cancellable || !GLib) {
			return Promise.reject(new Error('libsoup 3.0 unavailable'));
		}

		return new Promise<string>((resolve, reject) => {
			let settled = false;
			const cancellable = new Gio.Cancellable();
			this.#activeCancellables.add(cancellable);

			let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
				timer = null;
				try {
					cancellable.cancel();
				} catch {
					// ignore
				}
				fail(new Error(`HTTP timeout (${timeoutMs}ms)`));
			}, timeoutMs);
			this.#activeTimers.add(timer);

			const cleanup = () => {
				this.#activeCancellables.delete(cancellable);
				if (timer !== null) {
					clearTimeout(timer);
					this.#activeTimers.delete(timer);
					timer = null;
				}
			};
			const ok = (text: string) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(text);
			};
			const fail = (err: unknown) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(err instanceof Error ? err : new Error(String(err)));
			};

			try {
				const msg = Soup.Message.new('GET', url);
				if (!msg) {
					fail(new Error(`Invalid URL: ${url}`));
					return;
				}
				session.send_async(
					msg,
					GLib.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(_s: any, res: any) => {
						try {
							const stream = session.send_finish(res);
							const status = Number(msg.get_status?.() ?? 0);
							if (status < 200 || status >= 300) {
								try {
									stream?.close?.(null);
								} catch {
									// ignore
								}
								fail(new Error(`HTTP ${status}`));
								return;
							}
							const contentLen = Number(
								msg.get_response_headers?.()?.get_content_length?.() ?? 0
							);
							if (Number.isFinite(contentLen) && contentLen > maxBytes) {
								try {
									cancellable.cancel();
									stream?.close?.(null);
								} catch {
									// ignore
								}
								fail(new Error(`Response exceeds ${maxBytes} byte cap`));
								return;
							}

							const chunks: Uint8Array[] = [];
							let total = 0;

							const readNext = () => {
								if (settled || !this.#started) {
									try {
										stream.close(null);
									} catch {
										// ignore
									}
									return;
								}
								stream.read_bytes_async(
									HTTP_CHUNK_BYTES,
									GLib.PRIORITY_DEFAULT ?? 0,
									cancellable,
									(_st: any, readRes: any) => {
										try {
											const gbytes = stream.read_bytes_finish(readRes);
											const raw = gbytes?.get_data?.();
											if (!raw || raw.byteLength === 0) {
												try {
													stream.close(null);
												} catch {
													// ignore
												}
												ok(new TextDecoder('utf-8').decode(concatChunks(chunks, total)));
												return;
											}
											const chunk =
												raw instanceof Uint8Array ? raw : new Uint8Array(raw);
											total += chunk.byteLength;
											if (total > maxBytes) {
												try {
													cancellable.cancel();
													stream.close(null);
												} catch {
													// ignore
												}
												fail(new Error(`Response exceeds ${maxBytes} byte cap`));
												return;
											}
											chunks.push(chunk);
											readNext();
										} catch (err) {
											try {
												stream.close(null);
											} catch {
												// ignore
											}
											fail(err);
										}
									}
								);
							};
							readNext();
						} catch (err) {
							fail(err);
						}
					}
				);
			} catch (err) {
				fail(err);
			}
		});
	}

	async #tryIpGeolocation(): Promise<boolean> {
		try {
			const raw = await this.#soupFetchText('https://ipwho.is/', 5500, IP_LOOKUP_MAX_BYTES);
			if (!this.#started) return false;
			const geo = JSON.parse(raw);
			if (geo?.success === false) return false;
			const lat = parseFiniteCoord(geo?.latitude, -90, 90);
			const lon = parseFiniteCoord(geo?.longitude, -180, 180);
			if (lat === null || lon === null) return false;

			const cityName = geo.city
				? `${geo.city}${geo.country_code ? `, ${geo.country_code}` : ''}`
				: '';
			this.#lat = lat;
			this.#lon = lon;
			this.#city = cityName;
			this.#source = 'ip';
			this.#ctx.emit('location:updated', {
				lat: this.#lat,
				lon: this.#lon,
				city: this.#city,
				source: this.#source
			});
			return true;
		} catch {
			return false;
		}
	}
}

export const geoclueModule: ModuleBehavior = {
	probe: () => true,
	async start(ctx: ModuleContext) {
		const instance = new GeoclueLocationProvider(ctx);
		ctx.provide<LocationContract>('location', instance);
		await instance.start();
		return () => instance.stop();
	}
};

export default geoclueModule;
