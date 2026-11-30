/**
 * Native BlueZ D-Bus Domain Service (`org.bluez` on system bus).
 *
 * Zero `bluetoothctl` subprocesses:
 * - Discovers adapters, paired/nearby devices, and live battery percentages in a single
 *   `org.freedesktop.DBus.ObjectManager.GetManagedObjects` call.
 * - Subscribes to `InterfacesAdded`, `InterfacesRemoved`, and `PropertiesChanged` signals
 *   for instant reactive updates at 0.00% idle CPU.
 */

import {
	callDbusMethod,
	getAllDbusProperties,
	getDbusConnection,
	setDbusProperty,
	unpackVariant
} from 'svelte-gjs/dbus';
import { getGI } from 'svelte-gjs';
import { classifyDevice, type DeviceCategory } from '../lib/device-icons.js';
import { toast } from './toast.svelte.ts';

export interface BtDevice {
	path: string;
	mac: string;
	name: string;
	icon: string;
	deviceIcon: string;
	category: DeviceCategory;
	categoryLabel: string;
	deviceClass: number | null;
	appearance: number | null;
	uuids: string[];
	rssi: number | null;
	connected: boolean;
	paired: boolean;
	trusted: boolean;
	batteryPercent: number | null;
}

const BLUEZ_BUS = 'org.bluez';
const ADAPTER_IFACE = 'org.bluez.Adapter1';
const DEVICE_IFACE = 'org.bluez.Device1';
const BATTERY_IFACE = 'org.bluez.Battery1';
const OBJECT_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';
const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';

interface RawDeviceRecord {
	path: string;
	mac: string;
	name: string;
	icon: string;
	deviceIcon: string;
	category: DeviceCategory;
	categoryLabel: string;
	deviceClass: number | null;
	appearance: number | null;
	uuids: string[];
	rssi: number | null;
	connected: boolean;
	paired: boolean;
	trusted: boolean;
	batteryPercent: number | null;
}

export class BluetoothService {
	powered = $state(false);
	discovering = $state(false);
	available = $state(false);
	adapterPath = $state<string | null>(null);
	devices = $state<BtDevice[]>([]);
	busyMac = $state<string | null>(null);

	#deviceMap = new Map<string, RawDeviceRecord>();
	#signalIds: number[] = [];
	#started = false;
	#scanTimer: ReturnType<typeof setTimeout> | null = null;

	connectedDevices = $derived(this.devices.filter((d) => d.connected));
	connectedCount = $derived(this.connectedDevices.length);

	constructor() {
		this.start();
	}

	#rebuildDeviceList(): void {
		const list: BtDevice[] = [];
		for (const rec of this.#deviceMap.values()) {
			if (!rec.mac) continue;
			list.push({ ...rec });
		}
		list.sort(
			(a, b) =>
				Number(b.connected) - Number(a.connected) ||
				Number(b.paired) - Number(a.paired) ||
				Number(b.trusted) - Number(a.trusted) ||
				a.name.localeCompare(b.name)
		);
		this.devices = list;
	}

	#applyInterfaces(path: string, ifaces: Record<string, Record<string, any>>): boolean {
		let dirty = false;

		if (ifaces[ADAPTER_IFACE]) {
			const props = ifaces[ADAPTER_IFACE];
			if (!this.adapterPath || this.adapterPath === path) {
				this.adapterPath = path;
				this.available = true;
				if ('Powered' in props) this.powered = Boolean(props.Powered);
				if ('Discovering' in props) this.discovering = Boolean(props.Discovering);
			}
		}

		if (ifaces[DEVICE_IFACE]) {
			const props = ifaces[DEVICE_IFACE];
			const existing = this.#deviceMap.get(path);
			const mac = String(props.Address ?? existing?.mac ?? '').toUpperCase();
			const name = String(props.Alias ?? props.Name ?? existing?.name ?? mac).trim() || mac;
			const icon = String(props.Icon ?? existing?.icon ?? '');
			const deviceClass =
				'Class' in props && Number.isFinite(Number(props.Class))
					? Number(props.Class)
					: (existing?.deviceClass ?? null);
			const appearance =
				'Appearance' in props && Number.isFinite(Number(props.Appearance))
					? Number(props.Appearance)
					: (existing?.appearance ?? null);
			const uuids = Array.isArray(props.UUIDs)
				? props.UUIDs.map((u: unknown) => String(u))
				: (existing?.uuids ?? []);
			const rssi =
				'RSSI' in props && Number.isFinite(Number(props.RSSI))
					? Number(props.RSSI)
					: (existing?.rssi ?? null);
			const classified = classifyDevice({
				name,
				alias: name,
				iconHint: icon,
				deviceClass,
				appearance,
				uuids,
				mediaRole: 'bluetooth',
				isBluetooth: true
			});
			const next: RawDeviceRecord = {
				path,
				mac,
				name,
				icon: icon || 'bluetooth',
				deviceIcon: classified.icon,
				category: classified.category,
				categoryLabel: classified.label,
				deviceClass,
				appearance,
				uuids,
				rssi,
				connected: 'Connected' in props ? Boolean(props.Connected) : (existing?.connected ?? false),
				paired: 'Paired' in props ? Boolean(props.Paired) : (existing?.paired ?? false),
				trusted: 'Trusted' in props ? Boolean(props.Trusted) : (existing?.trusted ?? false),
				batteryPercent: existing?.batteryPercent ?? null
			};
			this.#deviceMap.set(path, next);
			dirty = true;
		}

		if (ifaces[BATTERY_IFACE]) {
			const pct = Number(ifaces[BATTERY_IFACE].Percentage);
			const existing = this.#deviceMap.get(path);
			if (existing && Number.isFinite(pct)) {
				existing.batteryPercent = Math.max(0, Math.min(100, Math.round(pct)));
				dirty = true;
			}
		}

		return dirty;
	}

	#findDeviceByMac(mac: string): RawDeviceRecord | null {
		const norm = mac.toUpperCase();
		for (const rec of this.#deviceMap.values()) {
			if (rec.mac === norm || rec.path === mac) return rec;
		}
		return null;
	}

	start(): void {
		if (this.#started) return;
		const conn = getDbusConnection('system');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) return;
		this.#started = true;

		const flags = Gio.DBusSignalFlags?.NONE ?? 0;

		this.#signalIds.push(
			conn.signal_subscribe(
				BLUEZ_BUS,
				OBJECT_MANAGER_IFACE,
				'InterfacesAdded',
				null,
				null,
				flags,
				(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
					const unpacked = unpackVariant(params);
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [objPath, ifaces] = unpacked;
					if (typeof objPath === 'string' && ifaces && typeof ifaces === 'object') {
						if (this.#applyInterfaces(objPath, ifaces)) {
							this.#rebuildDeviceList();
						}
					}
				}
			)
		);

		this.#signalIds.push(
			conn.signal_subscribe(
				BLUEZ_BUS,
				OBJECT_MANAGER_IFACE,
				'InterfacesRemoved',
				null,
				null,
				flags,
				(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
					const unpacked = unpackVariant(params);
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [objPath, removed] = unpacked;
					if (typeof objPath !== 'string' || !Array.isArray(removed)) return;
					let dirty = false;
					if (removed.includes(ADAPTER_IFACE) && this.adapterPath === objPath) {
						this.adapterPath = null;
						this.powered = false;
						this.discovering = false;
						this.available = false;
					}
					if (removed.includes(DEVICE_IFACE)) {
						if (this.#deviceMap.delete(objPath)) dirty = true;
					} else if (removed.includes(BATTERY_IFACE)) {
						const rec = this.#deviceMap.get(objPath);
						if (rec && rec.batteryPercent !== null) {
							rec.batteryPercent = null;
							dirty = true;
						}
					}
					if (dirty) this.#rebuildDeviceList();
				}
			)
		);

		this.#signalIds.push(
			conn.signal_subscribe(
				BLUEZ_BUS,
				PROPS_IFACE,
				'PropertiesChanged',
				null,
				null,
				flags,
				(_c: any, _s: string, objPath: string, _i: string, _sig: string, params: any) => {
					const unpacked = unpackVariant(params);
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [ifaceName, changed] = unpacked;
					if (!ifaceName || !changed || typeof changed !== 'object') return;
					if (this.#applyInterfaces(objPath, { [ifaceName]: changed })) {
						this.#rebuildDeviceList();
					}
				}
			)
		);

		void this.refresh();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		if (this.#scanTimer) {
			clearTimeout(this.#scanTimer);
			this.#scanTimer = null;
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

	async refresh(): Promise<void> {
		try {
			const managed = await callDbusMethod<Record<string, Record<string, Record<string, any>>>>({
				bus: 'system',
				name: BLUEZ_BUS,
				path: '/',
				iface: OBJECT_MANAGER_IFACE,
				method: 'GetManagedObjects',
				timeoutMs: 3000
			});
			if (!managed || typeof managed !== 'object') return;

			this.#deviceMap.clear();
			this.adapterPath = null;
			this.available = false;
			for (const [objPath, ifaces] of Object.entries(managed)) {
				if (ifaces && typeof ifaces === 'object') {
					this.#applyInterfaces(objPath, ifaces);
				}
			}
			this.#rebuildDeviceList();
			void this.#syncUpowerBatteries();
		} catch {
			// BlueZ daemon unavailable
		}
	}

	/**
	 * Queries UPower for HID/BLE peripheral batteries (keyboards, mice, controllers, headsets)
	 * that report battery via kernel HID/UPower rather than `org.bluez.Battery1`.
	 */
	async #syncUpowerBatteries(): Promise<void> {
		try {
			const paths = await callDbusMethod<string[]>({
				bus: 'system',
				name: UPOWER_BUS,
				path: UPOWER_PATH,
				iface: UPOWER_IFACE,
				method: 'EnumerateDevices',
				timeoutMs: 2000
			});
			if (!Array.isArray(paths) || paths.length === 0) return;

			const deviceInfos = await Promise.all(
				paths.map(async (p) => {
					try {
						const props = await getAllDbusProperties({
							bus: 'system',
							name: UPOWER_BUS,
							path: p,
							iface: UPOWER_DEVICE_IFACE
						});
						return {
							nativePath: String(props.NativePath ?? ''),
							serial: String(props.Serial ?? '').toUpperCase(),
							model: String(props.Model ?? '').trim().toLowerCase(),
							percentage: Number(props.Percentage ?? -1),
							isPresent: Boolean(props.IsPresent)
						};
					} catch {
						return null;
					}
				})
			);

			let dirty = false;
			for (const info of deviceInfos) {
				if (!info || !info.isPresent || !Number.isFinite(info.percentage) || info.percentage < 0) continue;
				const pct = Math.max(0, Math.min(100, Math.round(info.percentage)));
				for (const rec of this.#deviceMap.values()) {
					if (!rec.connected) continue;
					const matches =
						(info.nativePath && info.nativePath === rec.path) ||
						(info.serial && info.serial === rec.mac) ||
						(info.nativePath &&
							info.nativePath.toUpperCase().includes(rec.mac.replace(/:/g, '_')));
					if (matches && rec.batteryPercent !== pct) {
						rec.batteryPercent = pct;
						dirty = true;
					}
				}
			}
			if (dirty) this.#rebuildDeviceList();
		} catch {
			// UPower unavailable
		}
	}

	async setPowered(on: boolean): Promise<void> {
		if (!this.adapterPath) await this.refresh();
		const adapter = this.adapterPath;
		if (!adapter) return;
		const prev = this.powered;
		this.powered = on;
		try {
			await setDbusProperty(
				{ bus: 'system', name: BLUEZ_BUS, path: adapter, iface: ADAPTER_IFACE },
				'Powered',
				'b',
				on
			);
		} catch {
			this.powered = prev;
		}
	}

	togglePower(): void {
		void this.setPowered(!this.powered);
	}

	async startScan(durationMs = 8000): Promise<void> {
		if (!this.adapterPath) await this.refresh();
		const adapter = this.adapterPath;
		if (!adapter) return;
		if (!this.powered) {
			await this.setPowered(true);
		}
		if (this.#scanTimer) {
			clearTimeout(this.#scanTimer);
			this.#scanTimer = null;
		}
		try {
			this.discovering = true;
			await callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: adapter,
				iface: ADAPTER_IFACE,
				method: 'StartDiscovery',
				timeoutMs: 3000
			});
		} catch {
			// Already discovering or permission error
		}
		this.#scanTimer = setTimeout(() => {
			this.#scanTimer = null;
			void this.stopScan();
		}, durationMs);
	}

	async stopScan(): Promise<void> {
		if (this.#scanTimer) {
			clearTimeout(this.#scanTimer);
			this.#scanTimer = null;
		}
		const adapter = this.adapterPath;
		this.discovering = false;
		if (!adapter) return;
		try {
			await callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: adapter,
				iface: ADAPTER_IFACE,
				method: 'StopDiscovery',
				timeoutMs: 2000
			});
		} catch {
			// ignore
		}
	}

	async toggleDevice(mac: string, currentlyConnected?: boolean): Promise<void> {
		const dev = this.#findDeviceByMac(mac);
		if (!dev) return;
		const isConn = currentlyConnected ?? dev.connected;
		this.busyMac = dev.mac;
		try {
			if (!isConn && !dev.paired) {
				await callDbusMethod({
					bus: 'system',
					name: BLUEZ_BUS,
					path: dev.path,
					iface: DEVICE_IFACE,
					method: 'Pair',
					timeoutMs: 18000
				});
				await this.setTrusted(dev.mac, true);
			}
			await callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: dev.path,
				iface: DEVICE_IFACE,
				method: isConn ? 'Disconnect' : 'Connect',
				timeoutMs: 12000
			});
			if (!isConn) {
				setTimeout(() => void this.#syncUpowerBatteries(), 1200);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			toast.warn('Bluetooth', `${dev.name}: ${msg.replace(/^.*GDBus\.Error:[^:]+:\s*/, '')}`);
		} finally {
			if (this.busyMac === dev.mac) this.busyMac = null;
		}
	}

	async setTrusted(mac: string, trusted: boolean): Promise<void> {
		const dev = this.#findDeviceByMac(mac);
		if (!dev) return;
		try {
			await setDbusProperty(
				{ bus: 'system', name: BLUEZ_BUS, path: dev.path, iface: DEVICE_IFACE },
				'Trusted',
				'b',
				trusted
			);
		} catch {
			// ignore
		}
	}

	async removeDevice(mac: string): Promise<void> {
		const dev = this.#findDeviceByMac(mac);
		const adapter = this.adapterPath;
		if (!dev || !adapter) return;
		try {
			await callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: adapter,
				iface: ADAPTER_IFACE,
				method: 'RemoveDevice',
				signature: '(o)',
				args: [dev.path],
				timeoutMs: 4000
			});
		} catch {
			// ignore
		}
	}
}

export const bluetooth = new BluetoothService();
