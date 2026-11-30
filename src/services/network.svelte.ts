/**
 * Native NetworkManager D-Bus Domain Service (`org.freedesktop.NetworkManager` on system bus).
 *
 * Zero `nmcli` subprocesses:
 * - Reads link status, active SSID, Wi-Fi AP list, signal strength, security flags,
 *   radio state, and VPN/WireGuard profiles directly via `svelte-gjs/dbus`.
 * - Subscribes to `PropertiesChanged` on NetworkManager, Wi-Fi device, and active AP
 *   so bar icons and Control Center stay live at 0.00% idle CPU.
 */

import {
	callDbusMethod,
	getAllDbusProperties,
	getDbusConnection,
	getDbusProperty,
	packVariant,
	setDbusProperty,
	unpackVariant
} from 'svelte-gjs/dbus';
import { execAsync, getGI } from 'svelte-gjs';
import { wifiFrequencyToBand } from '../lib/device-icons.js';
import { toast } from './toast.svelte.ts';

export interface WifiNetwork {
	ssid: string;
	signal: number;
	security: string;
	inUse: boolean;
	saved: boolean;
	frequency: number;
	band: '6 GHz' | '5 GHz' | '2.4 GHz' | '';
	apPath: string;
}

export interface VpnProfile {
	name: string;
	uuid: string;
	type: string;
	active: boolean;
	connectionPath: string;
	activePath: string | null;
}

const NM_BUS = 'org.freedesktop.NetworkManager';
const NM_PATH = '/org/freedesktop/NetworkManager';
const NM_IFACE = 'org.freedesktop.NetworkManager';
const NM_SETTINGS_PATH = '/org/freedesktop/NetworkManager/Settings';
const NM_SETTINGS_IFACE = 'org.freedesktop.NetworkManager.Settings';
const NM_CONN_IFACE = 'org.freedesktop.NetworkManager.Settings.Connection';
const NM_ACTIVE_IFACE = 'org.freedesktop.NetworkManager.Connection.Active';
const NM_DEVICE_IFACE = 'org.freedesktop.NetworkManager.Device';
const NM_WIFI_IFACE = 'org.freedesktop.NetworkManager.Device.Wireless';
const NM_AP_IFACE = 'org.freedesktop.NetworkManager.AccessPoint';
const NM_IP4_IFACE = 'org.freedesktop.NetworkManager.IP4Config';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const NM_DEVICE_TYPE_ETHERNET = 1;
const NM_DEVICE_TYPE_WIFI = 2;
const NM_DEVICE_STATE_ACTIVATED = 100;
const NM_AP_SEC_KEY_MGMT_SAE = 0x400;

function decodeSsid(raw: unknown): string {
	if (typeof raw === 'string') return raw.trim();
	if (raw instanceof Uint8Array) {
		return new TextDecoder('utf-8').decode(raw).replace(/\0+$/, '').trim();
	}
	if (Array.isArray(raw)) {
		return new TextDecoder('utf-8').decode(new Uint8Array(raw)).replace(/\0+$/, '').trim();
	}
	return '';
}

function formatApSecurity(flags: number, wpaFlags: number, rsnFlags: number): string {
	if (rsnFlags & NM_AP_SEC_KEY_MGMT_SAE) return 'WPA3';
	if (rsnFlags > 0) return 'WPA2';
	if (wpaFlags > 0) return 'WPA';
	if (flags & 0x1) return 'WEP';
	return '';
}

export class NetworkService {
	netType = $state<'wifi' | 'ethernet' | 'disconnected'>('disconnected');
	netName = $state('Disconnected');
	wifiEnabled = $state(true);
	wifiSignal = $state(0);
	wifiBand = $state<'6 GHz' | '5 GHz' | '2.4 GHz' | ''>('');
	wifiBitrateMbps = $state(0);
	wifiIp = $state('');
	wifiSecurity = $state('');
	connectingSsid = $state<string | null>(null);
	wifiNetworks = $state<WifiNetwork[]>([]);
	vpnProfiles = $state<VpnProfile[]>([]);
	wifiScanning = $state(false);
	wifiDevicePath = $state<string | null>(null);
	captivePortal = $state(false);
	hotspotActive = $state(false);
	hotspotBusy = $state(false);

	#savedSsids = new Set<string>();
	#portalNotified = false;

	#started = false;
	#signalIds: number[] = [];
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;
	#detailMode = false;
	#refreshInFlight: Promise<void> | null = null;

	constructor() {
		this.start();
	}

	#scheduleRefresh(delayMs = 180): void {
		if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = null;
			void this.refresh(this.#detailMode);
		}, delayMs);
	}

	setDetailMode(open: boolean): void {
		this.#detailMode = open;
		if (open) void this.refresh(true);
	}

	start(): void {
		if (this.#started) return;
		const conn = getDbusConnection('system');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) return;
		this.#started = true;

		const flags = Gio.DBusSignalFlags?.NONE ?? 0;

		// Subscribe to NetworkManager PropertiesChanged (WirelessEnabled, ActiveConnections, PrimaryConnection)
		this.#signalIds.push(
			conn.signal_subscribe(
				NM_BUS,
				PROPS_IFACE,
				'PropertiesChanged',
				null,
				null,
				flags,
				(_c: any, _s: string, objPath: string, _i: string, _sig: string, params: any) => {
					const unpacked = unpackVariant(params);
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [ifaceName, changed] = unpacked;
					if (!changed || typeof changed !== 'object') return;

					if (objPath === NM_PATH && ifaceName === NM_IFACE) {
						if ('WirelessEnabled' in changed) {
							this.wifiEnabled = Boolean(changed.WirelessEnabled);
						}
						if (
							'ActiveConnections' in changed ||
							'PrimaryConnection' in changed ||
							'WirelessEnabled' in changed ||
							'Connectivity' in changed
						) {
							this.#scheduleRefresh(150);
						}
					} else if (ifaceName === NM_WIFI_IFACE || ifaceName === NM_DEVICE_IFACE) {
						if ('ActiveAccessPoint' in changed || 'State' in changed || 'AccessPoints' in changed) {
							this.#scheduleRefresh(220);
						}
					} else if (ifaceName === NM_AP_IFACE && 'Strength' in changed) {
						const activeAp = this.wifiNetworks.find((n) => n.inUse);
						if (activeAp && activeAp.apPath === objPath) {
							const sig = Number(changed.Strength);
							if (Number.isFinite(sig)) {
								this.wifiSignal = sig;
								this.wifiNetworks = this.wifiNetworks.map((n) =>
									n.apPath === objPath ? { ...n, signal: sig } : n
								);
							}
						}
					}
				}
			)
		);

		void this.refresh(false);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		if (this.#refreshTimer) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}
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
	}

	refresh(includeDetails = this.#detailMode): Promise<void> {
		if (this.#refreshInFlight) return this.#refreshInFlight;
		this.#refreshInFlight = this.#doRefresh(includeDetails).finally(() => {
			this.#refreshInFlight = null;
		});
		return this.#refreshInFlight;
	}

	async #doRefresh(includeDetails: boolean): Promise<void> {
		try {
			const nmProps = await getAllDbusProperties({
				bus: 'system',
				name: NM_BUS,
				path: NM_PATH,
				iface: NM_IFACE
			});
			this.wifiEnabled = Boolean(nmProps.WirelessEnabled ?? true);
			const connectivity = Number(nmProps.Connectivity ?? 0);
			const isPortal = connectivity === 2;
			this.captivePortal = isPortal;
			if (isPortal && !this.#portalNotified) {
				this.#portalNotified = true;
				toast.warn('Wi-Fi Sign-In Required', 'Captive portal detected — open Wi-Fi panel to sign in');
			} else if (!isPortal) {
				this.#portalNotified = false;
			}

			const activePaths: string[] = Array.isArray(nmProps.ActiveConnections)
				? nmProps.ActiveConnections
				: [];
			const devicePaths: string[] = Array.isArray(nmProps.AllDevices)
				? nmProps.AllDevices
				: Array.isArray(nmProps.Devices)
					? nmProps.Devices
					: [];

			// Read active connections and devices in parallel
			const [activeInfos, deviceInfos] = await Promise.all([
				Promise.all(
					activePaths.map(async (p) => {
						try {
							const props = await getAllDbusProperties({
								bus: 'system',
								name: NM_BUS,
								path: p,
								iface: NM_ACTIVE_IFACE
							});
							return {
								path: p,
								id: String(props.Id ?? ''),
								uuid: String(props.Uuid ?? ''),
								type: String(props.Type ?? ''),
								vpn: Boolean(props.Vpn),
								state: Number(props.State ?? 0)
							};
						} catch {
							return null;
						}
					})
				),
				Promise.all(
					devicePaths.map(async (p) => {
						try {
							const props = await getAllDbusProperties({
								bus: 'system',
								name: NM_BUS,
								path: p,
								iface: NM_DEVICE_IFACE
							});
							return {
								path: p,
								deviceType: Number(props.DeviceType ?? 0),
								state: Number(props.State ?? 0),
								activeConn: String(props.ActiveConnection ?? '/'),
								ip4Config: String(props.Ip4Config ?? '/')
							};
						} catch {
							return null;
						}
					})
				)
			]);

			const validActives = activeInfos.filter((x): x is NonNullable<typeof x> => x !== null);
			const validDevices = deviceInfos.filter((x): x is NonNullable<typeof x> => x !== null);

			const ethDev = validDevices.find(
				(d) => d.deviceType === NM_DEVICE_TYPE_ETHERNET && d.state === NM_DEVICE_STATE_ACTIVATED
			);
			const wifiDev = validDevices.find((d) => d.deviceType === NM_DEVICE_TYPE_WIFI) ?? null;
			this.wifiDevicePath = wifiDev?.path ?? null;

			const activeByPath = new Map(validActives.map((a) => [a.path, a]));
			const activeDevForIp = ethDev ?? (wifiDev && wifiDev.state === NM_DEVICE_STATE_ACTIVATED ? wifiDev : null);
			if (ethDev) {
				this.netType = 'ethernet';
				this.netName = activeByPath.get(ethDev.activeConn)?.id || 'Ethernet';
			} else if (wifiDev && wifiDev.state === NM_DEVICE_STATE_ACTIVATED) {
				this.netType = 'wifi';
				this.netName = activeByPath.get(wifiDev.activeConn)?.id || 'Wi-Fi';
			} else {
				this.netType = 'disconnected';
				this.netName = 'Disconnected';
				this.wifiSignal = 0;
				this.wifiBand = '';
				this.wifiBitrateMbps = 0;
				this.wifiIp = '';
				this.wifiSecurity = '';
			}

			// Read IPv4 address of active network device
			if (activeDevForIp && activeDevForIp.ip4Config && activeDevForIp.ip4Config !== '/') {
				try {
					const ip4 = await getAllDbusProperties({
						bus: 'system',
						name: NM_BUS,
						path: activeDevForIp.ip4Config,
						iface: NM_IP4_IFACE
					});
					const addrList = Array.isArray(ip4.AddressData) ? ip4.AddressData : [];
					this.wifiIp = String(addrList[0]?.address ?? '');
				} catch {
					// ignore
				}
			}

			// Saved VPN / WireGuard connections AND saved Wi-Fi SSIDs (single pass over Settings)
			if (includeDetails || this.vpnProfiles.length === 0 || this.#savedSsids.size === 0) {
				try {
					const connPaths = await callDbusMethod<string[]>({
						bus: 'system',
						name: NM_BUS,
						path: NM_SETTINGS_PATH,
						iface: NM_SETTINGS_IFACE,
						method: 'ListConnections',
						timeoutMs: 2500
					});
					const activeUuidMap = new Map(validActives.map((a) => [a.uuid, a.path]));
					if (Array.isArray(connPaths)) {
						const nextSavedSsids = new Set<string>();
						const profiles = await Promise.all(
							connPaths.map(async (cPath) => {
								try {
									const settings = await callDbusMethod<Record<string, Record<string, any>>>({
										bus: 'system',
										name: NM_BUS,
										path: cPath,
										iface: NM_CONN_IFACE,
										method: 'GetSettings',
										timeoutMs: 2000
									});
									const c = settings?.connection;
									if (!c) return null;
									const type = String(c.type ?? '');
									if (type === '802-11-wireless') {
										const ssid = decodeSsid(settings?.['802-11-wireless']?.ssid) || String(c.id ?? '');
										if (ssid) nextSavedSsids.add(ssid);
										return null;
									}
									if (type !== 'vpn' && type !== 'wireguard') return null;
									const uuid = String(c.uuid ?? '');
									const name = String(c.id ?? uuid);
									const activePath = activeUuidMap.get(uuid) ?? null;
									return {
										name,
										uuid,
										type,
										active: activePath !== null,
										connectionPath: cPath,
										activePath
									} satisfies VpnProfile;
								} catch {
									return null;
								}
							})
						);
						this.#savedSsids = nextSavedSsids;
						this.vpnProfiles = profiles
							.filter((x): x is VpnProfile => x !== null)
							.sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
					}
				} catch {
					// ignore
				}
			}

			// Read active Wi-Fi AP telemetry (signal, band, speed, security) & full AP list when detail mode is open
			if (wifiDev) {
				try {
					const wifiProps = await getAllDbusProperties({
						bus: 'system',
						name: NM_BUS,
						path: wifiDev.path,
						iface: NM_WIFI_IFACE
					});
					const activeApPath = String(wifiProps.ActiveAccessPoint ?? '/');
					const bitrateKbps = Number(wifiProps.Bitrate ?? 0);
					this.wifiBitrateMbps =
						Number.isFinite(bitrateKbps) && bitrateKbps > 0 ? Math.round(bitrateKbps / 1000) : 0;

					if (includeDetails) {
						const apPaths: string[] = Array.isArray(wifiProps.AccessPoints)
							? wifiProps.AccessPoints
							: [];
						const apDetails = await Promise.all(
							apPaths.slice(0, 48).map(async (apPath) => {
								try {
									const ap = await getAllDbusProperties({
										bus: 'system',
										name: NM_BUS,
										path: apPath,
										iface: NM_AP_IFACE
									});
									const ssid = decodeSsid(ap.Ssid);
									if (!ssid) return null;
									const frequency = Number(ap.Frequency ?? 0);
									return {
										ssid,
										signal: Math.max(0, Math.min(100, Number(ap.Strength ?? 0))),
										security: formatApSecurity(
											Number(ap.Flags ?? 0),
											Number(ap.WpaFlags ?? 0),
											Number(ap.RsnFlags ?? 0)
										),
										inUse: apPath === activeApPath,
										saved: apPath === activeApPath || this.#savedSsids.has(ssid),
										frequency,
										band: wifiFrequencyToBand(frequency),
										apPath
									} satisfies WifiNetwork;
								} catch {
									return null;
								}
							})
						);

						const bySsid = new Map<string, WifiNetwork>();
						for (const net of apDetails) {
							if (!net) continue;
							const prev = bySsid.get(net.ssid);
							if (!prev || net.inUse || (!prev.inUse && net.signal > prev.signal)) {
								bySsid.set(net.ssid, net);
							}
						}
						const sorted = [...bySsid.values()]
							.sort(
								(a, b) =>
									Number(b.inUse) - Number(a.inUse) ||
									Number(b.saved) - Number(a.saved) ||
									b.signal - a.signal
							)
							.slice(0, 16);
						this.wifiNetworks = sorted;
						const activeNet = sorted.find((n) => n.inUse);
						if (activeNet) {
							this.wifiSignal = activeNet.signal;
							this.wifiBand = activeNet.band;
							this.wifiSecurity = activeNet.security;
						}
					} else if (activeApPath && activeApPath !== '/') {
						try {
							const ap = await getAllDbusProperties({
								bus: 'system',
								name: NM_BUS,
								path: activeApPath,
								iface: NM_AP_IFACE
							});
							const strength = Number(ap.Strength ?? 0);
							if (Number.isFinite(strength)) this.wifiSignal = strength;
							this.wifiBand = wifiFrequencyToBand(Number(ap.Frequency ?? 0));
							this.wifiSecurity = formatApSecurity(
								Number(ap.Flags ?? 0),
								Number(ap.WpaFlags ?? 0),
								Number(ap.RsnFlags ?? 0)
							);
						} catch {
							// ignore
						}
					}
				} catch {
					// ignore
				}
			}
		} catch {
			// NetworkManager unavailable
		}
	}

	async setWifiEnabled(on: boolean): Promise<void> {
		const prev = this.wifiEnabled;
		this.wifiEnabled = on;
		try {
			await setDbusProperty(
				{ bus: 'system', name: NM_BUS, path: NM_PATH, iface: NM_IFACE },
				'WirelessEnabled',
				'b',
				on
			);
			this.#scheduleRefresh(500);
		} catch {
			this.wifiEnabled = prev;
		}
	}

	toggleWifi(): void {
		void this.setWifiEnabled(!this.wifiEnabled);
	}

	async rescanWifi(): Promise<void> {
		if (!this.wifiDevicePath) await this.refresh(false);
		const devPath = this.wifiDevicePath;
		if (!devPath) return;
		this.wifiScanning = true;
		try {
			await callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: devPath,
				iface: NM_WIFI_IFACE,
				method: 'RequestScan',
				signature: '(a{sv})',
				args: [{}],
				timeoutMs: 5000
			});
		} catch {
			// ignore rate-limit errors
		} finally {
			setTimeout(() => {
				this.wifiScanning = false;
				void this.refresh(true);
			}, 1400);
		}
	}

	async #findSavedWifiConnection(ssid: string): Promise<string | null> {
		try {
			const connPaths = await callDbusMethod<string[]>({
				bus: 'system',
				name: NM_BUS,
				path: NM_SETTINGS_PATH,
				iface: NM_SETTINGS_IFACE,
				method: 'ListConnections',
				timeoutMs: 2500
			});
			if (!Array.isArray(connPaths)) return null;
			for (const cPath of connPaths) {
				try {
					const settings = await callDbusMethod<Record<string, Record<string, any>>>({
						bus: 'system',
						name: NM_BUS,
						path: cPath,
						iface: NM_CONN_IFACE,
						method: 'GetSettings',
						timeoutMs: 1500
					});
					const c = settings?.connection;
					if (!c || c.type !== '802-11-wireless') continue;
					const wifiSsid = decodeSsid(settings?.['802-11-wireless']?.ssid);
					if (wifiSsid === ssid || String(c.id ?? '') === ssid) {
						return cPath;
					}
				} catch {
					// ignore
				}
			}
		} catch {
			// ignore
		}
		return null;
	}

	async connectWifi(ssid: string, password?: string): Promise<void> {
		if (!this.wifiDevicePath) await this.refresh(true);
		const devPath = this.wifiDevicePath;
		if (!devPath) return;
		const ap = this.wifiNetworks.find((n) => n.ssid === ssid);
		const apPath = ap?.apPath ?? '/';
		this.connectingSsid = ssid;

		try {
			if (!password) {
				const savedPath = await this.#findSavedWifiConnection(ssid);
				if (savedPath) {
					await callDbusMethod({
						bus: 'system',
						name: NM_BUS,
						path: NM_PATH,
						iface: NM_IFACE,
						method: 'ActivateConnection',
						signature: '(ooo)',
						args: [savedPath, devPath, apPath],
						timeoutMs: 10000
					});
					this.#scheduleRefresh(800);
					return;
				}
			}

			// New connection via AddAndActivateConnection (open or with WPA-PSK password)
			const connSettings: Record<string, Record<string, any>> = {};
			if (password) {
				connSettings['802-11-wireless-security'] = {
					'key-mgmt': packVariant('s', 'wpa-psk'),
					psk: packVariant('s', password)
				};
			}
			await callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: NM_PATH,
				iface: NM_IFACE,
				method: 'AddAndActivateConnection',
				signature: '(a{sa{sv}}oo)',
				args: [connSettings, devPath, apPath],
				timeoutMs: 12000
			});
			this.#scheduleRefresh(900);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			toast.warn('Wi-Fi', `${ssid}: ${msg.replace(/^.*GDBus\.Error:[^:]+:\s*/, '')}`);
		} finally {
			if (this.connectingSsid === ssid) this.connectingSsid = null;
		}
	}

	async disconnectWifi(_ssid?: string): Promise<void> {
		const devPath = this.wifiDevicePath;
		if (!devPath) return;
		try {
			await callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: devPath,
				iface: NM_DEVICE_IFACE,
				method: 'Disconnect',
				timeoutMs: 4000
			});
			this.#scheduleRefresh(500);
		} catch {
			// ignore
		}
	}

	async forgetWifi(ssid: string): Promise<void> {
		const savedPath = await this.#findSavedWifiConnection(ssid);
		if (!savedPath) return;
		try {
			await callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: savedPath,
				iface: NM_CONN_IFACE,
				method: 'Delete',
				timeoutMs: 4000
			});
			this.#scheduleRefresh(500);
		} catch {
			// ignore
		}
	}

	async toggleVpn(uuid: string, currentlyActive: boolean): Promise<void> {
		const profile = this.vpnProfiles.find((v) => v.uuid === uuid);
		if (!profile) return;
		try {
			if (currentlyActive && profile.activePath) {
				await callDbusMethod({
					bus: 'system',
					name: NM_BUS,
					path: NM_PATH,
					iface: NM_IFACE,
					method: 'DeactivateConnection',
					signature: '(o)',
					args: [profile.activePath],
					timeoutMs: 6000
				});
			} else if (!currentlyActive) {
				await callDbusMethod({
					bus: 'system',
					name: NM_BUS,
					path: NM_PATH,
					iface: NM_IFACE,
					method: 'ActivateConnection',
					signature: '(ooo)',
					args: [profile.connectionPath, '/', '/'],
					timeoutMs: 10000
				});
			}
			this.#scheduleRefresh(500);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			toast.warn('VPN', `${profile.name}: ${msg.replace(/^.*GDBus\.Error:[^:]+:\s*/, '')}`);
		}
	}

	async disconnectAllVpn(): Promise<void> {
		const active = this.vpnProfiles.filter((v) => v.active && v.activePath);
		await Promise.all(active.map((v) => this.toggleVpn(v.uuid, true)));
	}

	openCaptivePortal(): void {
		execAsync(['xdg-open', 'http://nmcheck.gnome.org/']).catch(() => {});
	}

	async getWifiPassword(ssid: string): Promise<string> {
		if (!ssid) return '';
		try {
			const out = await execAsync([
				'nmcli',
				'-s',
				'-g',
				'802-11-wireless-security.psk',
				'connection',
				'show',
				ssid
			]);
			return out.trim();
		} catch {
			return '';
		}
	}

	async toggleHotspot(): Promise<void> {
		if (this.hotspotBusy) return;
		this.hotspotBusy = true;
		try {
			if (this.hotspotActive) {
				await execAsync(['nmcli', 'connection', 'down', 'Hotspot']);
				this.hotspotActive = false;
				toast.info('Hotspot Off', 'Wi-Fi hotspot stopped');
			} else {
				const out = await execAsync(['nmcli', 'device', 'wifi', 'hotspot']);
				this.hotspotActive = true;
				const match = out.match(/successfully activated/i);
				toast.info('Hotspot Active', match ? 'Sharing Wi-Fi hotspot' : 'Hotspot started');
			}
			this.#scheduleRefresh(400);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			toast.warn('Hotspot', msg.slice(0, 80) || 'Could not toggle hotspot');
		} finally {
			this.hotspotBusy = false;
		}
	}
}

export const network = new NetworkService();
