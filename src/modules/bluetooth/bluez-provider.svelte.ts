/**
 * Native BlueZ D-Bus Capability Provider (`shell.bluetooth` -> `bluez`).
 *
 * - Zero import-time side effects: exports `org.bluez.Agent1`, registers with
 *   `org.bluez.AgentManager1`, and subscribes to D-Bus signals ONLY in `start()`.
 * - Clean `stop()` unregisters the Agent1, unexports `/dev/shell/BluetoothAgent`,
 *   rejects any in-flight pairing prompt, cancels all timers, and unsubscribes all signals.
 * - Enriches peripheral battery readings from both `org.bluez.Battery1` and UPower HID devices.
 * - Interactive `org.bluez.Agent1` pairing flows (`RequestPinCode`, `RequestPasskey`,
 *   `RequestConfirmation`, `DisplayPasskey`, `DisplayPinCode`, `AuthorizeService`,
 *   `Cancel`, `Release`) exposed via reactive `pendingPairing` + `respondToPairing()`
 *   with an automatic 60-second safety timeout.
 */

import {
	callDbusMethod,
	exportDbusService,
	getAllDbusProperties,
	hasDbusBus,
	packVariant,
	setDbusProperty,
	subscribeDbusSignal,
	type DbusInterfaceSpec,
	type ExportedDbusService
} from '#sys/dbus';
import type {
	BluetoothAdapterInfo,
	BluetoothContract,
	BluetoothDeviceInfo,
	BluetoothPairingKind,
	BluetoothPairingRequest
} from './types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import { classifyDevice } from '#ui';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const OBJECT_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const BLUEZ_BUS = 'org.bluez';
const BLUEZ_ROOT = '/org/bluez';
const ADAPTER_IFACE = 'org.bluez.Adapter1';
const DEVICE_IFACE = 'org.bluez.Device1';
const BATTERY_IFACE = 'org.bluez.Battery1';
const AGENT_MANAGER_IFACE = 'org.bluez.AgentManager1';
const AGENT_IFACE = 'org.bluez.Agent1';
const AGENT_PATH = '/dev/shell/BluetoothAgent';

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';

const PAIRING_TIMEOUT_MS = 60_000;
const DISCOVERY_AUTO_STOP_MS = 15_000;

const BLUEZ_AGENT_SPEC: DbusInterfaceSpec = {
	name: AGENT_IFACE,
	methods: [
		{ name: 'Release' },
		{
			name: 'RequestPinCode',
			args: [
				{ name: 'device', type: 'o', direction: 'in' },
				{ name: 'pincode', type: 's', direction: 'out' }
			]
		},
		{
			name: 'DisplayPinCode',
			args: [
				{ name: 'device', type: 'o', direction: 'in' },
				{ name: 'pincode', type: 's', direction: 'in' }
			]
		},
		{
			name: 'RequestPasskey',
			args: [
				{ name: 'device', type: 'o', direction: 'in' },
				{ name: 'passkey', type: 'u', direction: 'out' }
			]
		},
		{
			name: 'DisplayPasskey',
			args: [
				{ name: 'device', type: 'o', direction: 'in' },
				{ name: 'passkey', type: 'u', direction: 'in' },
				{ name: 'entered', type: 'q', direction: 'in' }
			]
		},
		{
			name: 'RequestConfirmation',
			args: [
				{ name: 'device', type: 'o', direction: 'in' },
				{ name: 'passkey', type: 'u', direction: 'in' }
			]
		},
		{
			name: 'RequestAuthorization',
			args: [{ name: 'device', type: 'o', direction: 'in' }]
		},
		{
			name: 'AuthorizeService',
			args: [
				{ name: 'device', type: 'o', direction: 'in' },
				{ name: 'uuid', type: 's', direction: 'in' }
			]
		},
		{ name: 'Cancel' }
	]
};

interface InternalAdapterRecord {
	path: string;
	id: string;
	name: string;
	address: string;
	powered: boolean;
	discoverable: boolean;
	discovering: boolean;
}

interface InternalDeviceRecord {
	path: string;
	adapterPath: string;
	address: string;
	name: string;
	icon: string;
	paired: boolean;
	trusted: boolean;
	blocked: boolean;
	connected: boolean;
	batteryPercent: number | null;
	rssi: number | null;
	profiles: string[];
}

interface ActivePairingWaiter {
	request: BluetoothPairingRequest;
	timer: ReturnType<typeof setTimeout>;
	resolve: (decision: { accept: boolean; pin?: string }) => void;
}

function formatPasskey6(passkey: number): string {
	return String(Math.max(0, Math.floor(Number(passkey) || 0))).padStart(6, '0');
}

function addressFromBluezPath(objPath: string): string {
	const match = objPath.match(/dev_([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})/);
	return match ? match[1].replace(/_/g, ':').toUpperCase() : objPath;
}

async function hasBluezService(): Promise<boolean> {
	if (!hasDbusBus('system')) return false;
	try {
		const owned = await callDbusMethod<boolean>({
			bus: 'system',
			name: DBUS_NAME,
			path: DBUS_PATH,
			iface: DBUS_NAME,
			method: 'NameHasOwner',
			signature: '(s)',
			args: [BLUEZ_BUS],
			timeoutMs: 1200
		});
		if (owned) return true;
	} catch {
		// fall through
	}
	try {
		const activatable = await callDbusMethod<string[]>({
			bus: 'system',
			name: DBUS_NAME,
			path: DBUS_PATH,
			iface: DBUS_NAME,
			method: 'ListActivatableNames',
			timeoutMs: 1200
		});
		return Array.isArray(activatable) && activatable.includes(BLUEZ_BUS);
	} catch {
		return false;
	}
}

export class BluezBluetoothProvider implements BluetoothContract {
	readonly id = 'bluez';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext;
	#started = false;
	#signalUnsubs: Array<() => void> = [];
	#timers = new Set<ReturnType<typeof setTimeout>>();
	#discoveryTimer: ReturnType<typeof setTimeout> | null = null;
	#upowerSyncTimer: ReturnType<typeof setTimeout> | null = null;
	#deviceRebuildTimer: ReturnType<typeof setTimeout> | null = null;
	#adapterMap = new Map<string, InternalAdapterRecord>();
	#deviceMap = new Map<string, InternalDeviceRecord>();
	#userSelectedAdapterPath: string | null = null;
	#adapterPath: string | null = null;

	#agentExport: ExportedDbusService | null = null;
	#agentRegistered = false;
	#pairingSeq = 0;
	#activeWaiter: ActivePairingWaiter | null = null;

	#available = $state(false);
	#powered = $state(false);
	#discoverable = $state(false);
	#discovering = $state(false);
	#adapters = $state.raw<BluetoothAdapterInfo[]>([]);
	#selectedAdapter = $state.raw<BluetoothAdapterInfo | null>(null);
	#selectedAdapterPath = $state<string | null>(null);
	#devices = $state.raw<BluetoothDeviceInfo[]>([]);
	#pendingPairing = $state.raw<BluetoothPairingRequest | null>(null);

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	get available(): boolean {
		return this.#available;
	}

	get powered(): boolean {
		return this.#powered;
	}

	get discoverable(): boolean {
		return this.#discoverable;
	}

	get discovering(): boolean {
		return this.#discovering;
	}

	get adapters(): BluetoothAdapterInfo[] {
		return this.#adapters;
	}

	get selectedAdapter(): BluetoothAdapterInfo | null {
		return this.#selectedAdapter;
	}

	get selectedAdapterPath(): string | null {
		return this.#selectedAdapterPath;
	}

	get devices(): BluetoothDeviceInfo[] {
		return this.#devices;
	}

	get pendingPairing(): BluetoothPairingRequest | null {
		return this.#pendingPairing;
	}

	#setManagedTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
		const handle = setTimeout(() => {
			this.#timers.delete(handle);
			if (this.#started) fn();
		}, ms);
		this.#timers.add(handle);
		return handle;
	}

	#rebuildAdapters(): void {
		const list: BluetoothAdapterInfo[] = [];
		for (const rec of this.#adapterMap.values()) {
			list.push({
				path: rec.path,
				id: rec.id,
				name: rec.name,
				address: rec.address,
				powered: rec.powered,
				discoverable: rec.discoverable,
				discovering: rec.discovering
			});
		}
		list.sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path));
		this.#adapters = list;

		if (list.length === 0) {
			this.#adapterPath = null;
			this.#selectedAdapterPath = null;
			this.#selectedAdapter = null;
			this.#available = false;
			this.#powered = false;
			this.#discoverable = false;
			this.#discovering = false;
			return;
		}

		let chosen =
			(this.#userSelectedAdapterPath
				? list.find((a) => a.path === this.#userSelectedAdapterPath)
				: undefined) ??
			(this.#adapterPath ? list.find((a) => a.path === this.#adapterPath) : undefined);

		// Default to first powered adapter when no explicit user selection is set
		if (!this.#userSelectedAdapterPath) {
			const firstPowered = list.find((a) => a.powered);
			if (firstPowered && (!chosen || !chosen.powered)) {
				chosen = firstPowered;
			}
		}
		if (!chosen) {
			chosen = list.find((a) => a.powered) ?? list[0];
		}

		this.#adapterPath = chosen.path;
		this.#selectedAdapterPath = chosen.path;
		this.#selectedAdapter = chosen;
		this.#available = true;
		this.#powered = chosen.powered;
		this.#discoverable = chosen.discoverable;
		this.#discovering = chosen.discovering;
	}

	#scheduleRebuildDevices(delayMs = 150): void {
		if (!this.#started || this.#deviceRebuildTimer !== null) return;
		this.#deviceRebuildTimer = setTimeout(() => {
			this.#deviceRebuildTimer = null;
			if (this.#started) this.#rebuildDevices();
		}, delayMs);
	}

	#rebuildDevices(): void {
		if (this.#deviceRebuildTimer !== null) {
			clearTimeout(this.#deviceRebuildTimer);
			this.#deviceRebuildTimer = null;
		}
		const activeAdapter = this.#adapterPath;
		const hasMultipleAdapters = this.#adapterMap.size > 1;
		const list: BluetoothDeviceInfo[] = [];
		for (const rec of this.#deviceMap.values()) {
			if (!rec.address) continue;
			if (hasMultipleAdapters && activeAdapter && rec.adapterPath && rec.adapterPath !== activeAdapter) {
				continue;
			}
			list.push({
				address: rec.address,
				name: rec.name,
				icon: rec.icon,
				paired: rec.paired,
				trusted: rec.trusted,
				blocked: rec.blocked,
				connected: rec.connected,
				batteryPercent: rec.batteryPercent,
				rssi: rec.rssi,
				profiles: rec.profiles.length > 0 ? [...rec.profiles] : undefined,
				adapterPath: rec.adapterPath || undefined
			});
		}
		list.sort(
			(a, b) =>
				Number(b.connected) - Number(a.connected) ||
				Number(b.paired) - Number(a.paired) ||
				Number(b.trusted) - Number(a.trusted) ||
				a.name.localeCompare(b.name)
		);
		this.#devices = list;
	}

	#applyInterfaces(path: string, ifaces: Record<string, Record<string, any>>): boolean {
		let dirty = false;

		if (ifaces[ADAPTER_IFACE]) {
			const props = ifaces[ADAPTER_IFACE];
			const existing = this.#adapterMap.get(path);
			const id = path.split('/').filter(Boolean).pop() || path;
			const address = String(props.Address ?? existing?.address ?? '').toUpperCase();
			const name = String(props.Alias ?? props.Name ?? existing?.name ?? id).trim() || id;
			const next: InternalAdapterRecord = {
				path,
				id,
				name,
				address,
				powered: 'Powered' in props ? Boolean(props.Powered) : (existing?.powered ?? false),
				discoverable:
					'Discoverable' in props ? Boolean(props.Discoverable) : (existing?.discoverable ?? false),
				discovering:
					'Discovering' in props ? Boolean(props.Discovering) : (existing?.discovering ?? false)
			};
			this.#adapterMap.set(path, next);
			this.#rebuildAdapters();
			dirty = true;
		}

		if (ifaces[DEVICE_IFACE]) {
			const props = ifaces[DEVICE_IFACE];
			const existing = this.#deviceMap.get(path);
			const inferredAdapter = path.replace(/\/dev_[^/]+$/, '');
			const adapterPath = String(
				props.Adapter ?? existing?.adapterPath ?? (inferredAdapter !== path ? inferredAdapter : '')
			);
			const address = String(props.Address ?? existing?.address ?? '').toUpperCase();
			const name = String(props.Alias ?? props.Name ?? existing?.name ?? address).trim() || address;
			const rawIcon = String(props.Icon ?? '').trim();
			const uuids = Array.isArray(props.UUIDs)
				? props.UUIDs.map((u: unknown) => String(u))
				: (existing?.profiles ?? []);
			const deviceClass =
				'Class' in props && Number.isFinite(Number(props.Class)) ? Number(props.Class) : null;
			const appearance =
				'Appearance' in props && Number.isFinite(Number(props.Appearance))
					? Number(props.Appearance)
					: null;
			const rssi =
				'RSSI' in props && Number.isFinite(Number(props.RSSI))
					? Number(props.RSSI)
					: (existing?.rssi ?? null);

			let icon = rawIcon || existing?.icon || '';
			if (!icon) {
				const classified = classifyDevice({
					name,
					alias: name,
					iconHint: rawIcon,
					deviceClass,
					appearance,
					uuids,
					mediaRole: 'bluetooth',
					isBluetooth: true
				});
				icon = classified.icon || 'bluetooth';
			}

			const next: InternalDeviceRecord = {
				path,
				adapterPath,
				address,
				name,
				icon,
				paired: 'Paired' in props ? Boolean(props.Paired) : (existing?.paired ?? false),
				trusted: 'Trusted' in props ? Boolean(props.Trusted) : (existing?.trusted ?? false),
				blocked: 'Blocked' in props ? Boolean(props.Blocked) : (existing?.blocked ?? false),
				connected: 'Connected' in props ? Boolean(props.Connected) : (existing?.connected ?? false),
				batteryPercent: existing?.batteryPercent ?? null,
				rssi,
				profiles: uuids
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

	#findDevice(addressOrPath: string): InternalDeviceRecord | null {
		const norm = addressOrPath.toUpperCase();
		let fallback: InternalDeviceRecord | null = null;
		for (const rec of this.#deviceMap.values()) {
			if (rec.path === addressOrPath) return rec;
			if (rec.address === norm) {
				if (!this.#adapterPath || rec.adapterPath === this.#adapterPath) return rec;
				if (!fallback) fallback = rec;
			}
		}
		return fallback;
	}

	#deviceMetaForPath(objPath: string): { address: string; name: string } {
		const rec = this.#deviceMap.get(objPath);
		if (rec) return { address: rec.address, name: rec.name };
		const addr = addressFromBluezPath(objPath);
		return { address: addr, name: addr };
	}

	#pairingPromptHandle: import('#host').EventHandle | null = null;
	#emitPairingPrompt: import('#host').EventEmitter | null = null;

	#closePairingNotification(): void {
		const handle = this.#pairingPromptHandle;
		this.#pairingPromptHandle = null;
		if (handle && !handle.disposed) {
			handle.dispose('closed');
		}
	}

	#notifyPairingRequest(req: BluetoothPairingRequest): void {
		this.#ctx.emit('bluetooth:pairing-request', req);

		if (!this.#emitPairingPrompt) {
			this.#emitPairingPrompt =
				this.#ctx.register?.('prompt', {
					source: 'bluez',
					label: 'Bluetooth Pairing',
					retain: true,
					singleton: true,
					sensitive: true
				}) ?? null;
		}
		if (!this.#emitPairingPrompt) return;

		const isInputKind = req.kind === 'pin' || req.kind === 'request-passkey';
		const isConfirmKind = req.kind === 'confirm' || req.kind === 'authorize';
		const status =
			req.kind === 'display-passkey' && typeof req.enteredDigits === 'number'
				? `${req.enteredDigits} / 6 digits entered`
				: undefined;

		const payload: Record<string, unknown> = {
			id: req.id,
			title: `Pair with ${req.deviceName}`,
			identityLabel: 'Bluetooth',
			icon: 'bluetooth_searching',
			message:
				req.message ||
				(req.passkey ? `Passkey: ${req.passkey}` : `Device ${req.deviceAddress} wants to pair`),
			detail: req.deviceAddress,
			status,
			statusTone: 'info',
			...(isInputKind
				? {
						input: {
							kind: 'text',
							label: req.kind === 'pin' ? 'PIN Code' : 'Passkey',
							placeholder: req.kind === 'pin' ? 'Enter PIN…' : 'Enter 6-digit passkey…'
						},
						submitLabel: 'Pair',
						onSubmit: (pin: string) => {
							void this.respondToPairing(true, pin);
						}
					}
				: {}),
			...(isConfirmKind
				? {
						actions: [
							{
								id: 'reject',
								label: req.kind === 'authorize' ? 'Deny' : 'Reject',
								onActivate: () => void this.respondToPairing(false)
							},
							{
								id: 'accept',
								label: req.kind === 'authorize' ? 'Allow' : 'Pair',
								primary: true,
								onActivate: () => void this.respondToPairing(true)
							}
						]
					}
				: {}),
			onCancel: () => {
				if (this.#activeWaiter?.request.id === req.id) {
					void this.respondToPairing(false);
				} else if (this.#pendingPairing?.id === req.id) {
					this.#pendingPairing = null;
				}
			}
		};

		if (
			this.#pairingPromptHandle &&
			!this.#pairingPromptHandle.disposed &&
			this.#pairingPromptHandle.data.id === req.id
		) {
			this.#pairingPromptHandle.emit(payload);
		} else {
			const h = this.#emitPairingPrompt(payload);
			this.#pairingPromptHandle = h;
			h.onDispose((reason) => {
				if (this.#pairingPromptHandle === h) {
					this.#pairingPromptHandle = null;
					if (reason === 'dismissed' && this.#activeWaiter?.request.id === req.id) {
						void this.respondToPairing(false);
					}
				}
			});
		}
	}

	#clearPendingPairing(cancelReason?: string): void {
		const waiter = this.#activeWaiter;
		this.#activeWaiter = null;
		this.#pendingPairing = null;
		this.#closePairingNotification();
		if (waiter) {
			clearTimeout(waiter.timer);
			if (cancelReason !== undefined) {
				waiter.resolve({ accept: false });
			}
		}
	}

	#awaitUserPairingDecision(
		devicePath: string,
		kind: BluetoothPairingKind,
		extras: { passkey?: string; enteredDigits?: number; message?: string } = {}
	): Promise<{ accept: boolean; pin?: string }> {
		// Supersede any stale waiter cleanly
		this.#clearPendingPairing('superseded');

		const meta = this.#deviceMetaForPath(devicePath);
		const req: BluetoothPairingRequest = {
			id: `pair_${++this.#pairingSeq}`,
			deviceAddress: meta.address,
			deviceName: meta.name,
			kind,
			...(extras.passkey !== undefined ? { passkey: extras.passkey } : {}),
			...(extras.enteredDigits !== undefined ? { enteredDigits: extras.enteredDigits } : {}),
			...(extras.message !== undefined ? { message: extras.message } : {})
		};
		this.#pendingPairing = req;
		this.#notifyPairingRequest(req);

		return new Promise<{ accept: boolean; pin?: string }>((resolve) => {
			const timer = setTimeout(() => {
				if (this.#activeWaiter?.request.id === req.id) {
					this.#activeWaiter = null;
					this.#pendingPairing = null;
					this.#closePairingNotification();
					resolve({ accept: false });
				}
			}, PAIRING_TIMEOUT_MS);

			this.#activeWaiter = {
				request: req,
				timer,
				resolve
			};
		});
	}

	async #registerPairingAgent(): Promise<void> {
		if (!hasDbusBus('system')) return;

		const impl = {
			Release: () => {
				this.#agentRegistered = false;
				this.#clearPendingPairing('released');
			},
			Cancel: () => {
				this.#clearPendingPairing('canceled');
			},
			DisplayPinCode: (devicePath: string, pincode: string) => {
				const meta = this.#deviceMetaForPath(devicePath);
				const req: BluetoothPairingRequest = {
					id: `pair_${++this.#pairingSeq}`,
					deviceAddress: meta.address,
					deviceName: meta.name,
					kind: 'pin',
					passkey: String(pincode),
					message: `Enter PIN ${pincode} on ${meta.name}`
				};
				this.#pendingPairing = req;
				this.#notifyPairingRequest(req);
			},
			DisplayPasskey: (devicePath: string, passkey: number, entered: number) => {
				const meta = this.#deviceMetaForPath(devicePath);
				const formatted = formatPasskey6(passkey);
				const isDigitUpdate =
					this.#pendingPairing?.kind === 'display-passkey' &&
					this.#pendingPairing.deviceAddress === meta.address &&
					this.#pendingPairing.passkey === formatted;
				const req: BluetoothPairingRequest = {
					id: isDigitUpdate ? this.#pendingPairing!.id : `pair_${++this.#pairingSeq}`,
					deviceAddress: meta.address,
					deviceName: meta.name,
					kind: 'display-passkey',
					passkey: formatted,
					enteredDigits: Number(entered) || 0,
					message: `Type passkey ${formatted} on ${meta.name}`
				};
				this.#pendingPairing = req;
				this.#notifyPairingRequest(req);
			},
			RequestPinCodeAsync: ([devicePath]: [string], invocation: any) => {
				void this.#awaitUserPairingDecision(String(devicePath), 'pin', {
					message: `Enter pairing PIN for ${this.#deviceMetaForPath(String(devicePath)).name}`
				}).then((decision) => {
					try {
						if (decision.accept && decision.pin) {
							invocation.return_value(packVariant('(s)', [decision.pin]));
						} else {
							invocation.return_dbus_error('org.bluez.Error.Rejected', 'PIN pairing rejected');
						}
					} catch {
						// invocation already closed
					}
				});
			},
			RequestPasskeyAsync: ([devicePath]: [string], invocation: any) => {
				void this.#awaitUserPairingDecision(String(devicePath), 'request-passkey', {
					message: `Enter 6-digit passkey for ${this.#deviceMetaForPath(String(devicePath)).name}`
				}).then((decision) => {
					try {
						const rawDigits = decision.pin ? decision.pin.trim() : '';
						const parsed = /^\d{1,6}$/.test(rawDigits) ? Number.parseInt(rawDigits, 10) : NaN;
						if (decision.accept && Number.isFinite(parsed) && parsed >= 0 && parsed <= 999_999) {
							invocation.return_value(packVariant('(u)', [parsed]));
						} else {
							invocation.return_dbus_error('org.bluez.Error.Rejected', 'Passkey pairing rejected');
						}
					} catch {
						// ignore
					}
				});
			},
			RequestConfirmationAsync: ([devicePath, passkey]: [string, number], invocation: any) => {
				const formatted = formatPasskey6(passkey);
				const meta = this.#deviceMetaForPath(String(devicePath));
				void this.#awaitUserPairingDecision(String(devicePath), 'confirm', {
					passkey: formatted,
					message: `Confirm passkey ${formatted} matches on ${meta.name}`
				}).then((decision) => {
					try {
						if (decision.accept) {
							invocation.return_value(null);
						} else {
							invocation.return_dbus_error('org.bluez.Error.Rejected', 'Passkey confirmation rejected');
						}
					} catch {
						// ignore
					}
				});
			},
			RequestAuthorizationAsync: ([devicePath]: [string], invocation: any) => {
				const meta = this.#deviceMetaForPath(String(devicePath));
				void this.#awaitUserPairingDecision(String(devicePath), 'authorize', {
					message: `Allow pairing with ${meta.name}?`
				}).then((decision) => {
					try {
						if (decision.accept) {
							invocation.return_value(null);
						} else {
							invocation.return_dbus_error('org.bluez.Error.Rejected', 'Authorization rejected');
						}
					} catch {
						// ignore
					}
				});
			},
			AuthorizeServiceAsync: ([devicePath, uuid]: [string, string], invocation: any) => {
				const meta = this.#deviceMetaForPath(String(devicePath));
				void this.#awaitUserPairingDecision(String(devicePath), 'authorize', {
					message: `Allow ${meta.name} to access service ${uuid}?`
				}).then((decision) => {
					try {
						if (decision.accept) {
							invocation.return_value(null);
						} else {
							invocation.return_dbus_error('org.bluez.Error.Rejected', 'Service authorization rejected');
						}
					} catch {
						// ignore
					}
				});
			}
		};

		try {
			this.#agentExport = exportDbusService({
				bus: 'system',
				path: AGENT_PATH,
				interfaceSpec: BLUEZ_AGENT_SPEC,
				implementation: impl
			});

			await callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: BLUEZ_ROOT,
				iface: AGENT_MANAGER_IFACE,
				method: 'RegisterAgent',
				signature: '(os)',
				args: [AGENT_PATH, 'KeyboardDisplay'],
				timeoutMs: 3000
			});

			if (!this.#started) {
				void callDbusMethod({
					bus: 'system',
					name: BLUEZ_BUS,
					path: BLUEZ_ROOT,
					iface: AGENT_MANAGER_IFACE,
					method: 'UnregisterAgent',
					signature: '(o)',
					args: [AGENT_PATH],
					timeoutMs: 1500
				}).catch(() => {});
				return;
			}
			this.#agentRegistered = true;

			await callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: BLUEZ_ROOT,
				iface: AGENT_MANAGER_IFACE,
				method: 'RequestDefaultAgent',
				signature: '(o)',
				args: [AGENT_PATH],
				timeoutMs: 2500
			}).catch(() => {
				// Non-fatal if another agent currently holds default status
			});
		} catch {
			// BlueZ AgentManager unavailable or policy denied
			if (this.#agentExport) {
				try {
					this.#agentExport.unexport();
				} catch {
					// ignore
				}
				this.#agentExport = null;
			}
		}
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		if (!hasDbusBus('system')) return;

		this.#signalUnsubs.push(
			subscribeDbusSignal(
				'system',
				{
					sender: BLUEZ_BUS,
					interfaceName: OBJECT_MANAGER_IFACE,
					member: 'InterfacesAdded',
					objectPath: '/'
				},
				(unpacked) => {
					if (!this.#started) return;
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [objPath, ifaces] = unpacked;
					if (typeof objPath === 'string' && ifaces && typeof ifaces === 'object') {
						if (this.#applyInterfaces(objPath, ifaces)) {
							this.#rebuildDevices();
						}
					}
				}
			)
		);

		this.#signalUnsubs.push(
			subscribeDbusSignal(
				'system',
				{
					sender: BLUEZ_BUS,
					interfaceName: OBJECT_MANAGER_IFACE,
					member: 'InterfacesRemoved',
					objectPath: '/'
				},
				(unpacked) => {
					if (!this.#started) return;
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [objPath, removed] = unpacked;
					if (typeof objPath !== 'string' || !Array.isArray(removed)) return;

					let dirty = false;
					if (removed.includes(ADAPTER_IFACE)) {
						if (this.#adapterMap.delete(objPath)) {
							if (this.#userSelectedAdapterPath === objPath) {
								this.#userSelectedAdapterPath = null;
							}
							this.#rebuildAdapters();
							dirty = true;
						}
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
					if (dirty) this.#rebuildDevices();
				}
			)
		);

		const onBluezPropertiesChanged = (unpacked: unknown, meta: { path: string }) => {
			if (!this.#started) return;
			const objPath = meta.path;
			if (!Array.isArray(unpacked) || unpacked.length < 2) return;
			const [ifaceName, changed] = unpacked;
			if (!ifaceName || !changed || typeof changed !== 'object') return;
			const wasConnected = this.#deviceMap.get(objPath)?.connected ?? false;
			if (this.#applyInterfaces(objPath, { [ifaceName]: changed })) {
				const changedKeys = Object.keys(changed);
				const rssiOnly =
					ifaceName === DEVICE_IFACE &&
					changedKeys.length > 0 &&
					changedKeys.every((k) => k === 'RSSI' || k === 'TxPower' || k === 'ManufacturerData' || k === 'ServiceData');
				if (rssiOnly) {
					this.#scheduleRebuildDevices(150);
					return;
				}
				this.#rebuildDevices();
				const nowConnected = this.#deviceMap.get(objPath)?.connected ?? false;
				const dev = this.#deviceMap.get(objPath);
				if (!wasConnected && nowConnected) {
					// Clear display-only pairing prompt once device finishes connecting
					if (this.#pendingPairing && !this.#activeWaiter) {
						this.#pendingPairing = null;
						this.#closePairingNotification();
					}
					if (dev?.name) {
						this.#ctx.emit('toast', {
							id: 'bluetooth-connection',
							kind: 'info',
							icon: 'bluetooth_connected',
							title: `${dev.name} Connected`,
							displayText: `${dev.name} Connected`,
							durationMs: 2000
						});
					}
					this.#setManagedTimeout(() => void this.#syncUpowerBatteries(), 1200);
				} else if (wasConnected && !nowConnected && dev?.name) {
					this.#ctx.emit('toast', {
						id: 'bluetooth-connection',
						kind: 'info',
						icon: 'bluetooth_disabled',
						title: `${dev.name} Disconnected`,
						displayText: `${dev.name} Disconnected`,
						durationMs: 1800
					});
				}
			}
		};

		for (const bluezIface of [ADAPTER_IFACE, DEVICE_IFACE, BATTERY_IFACE]) {
			this.#signalUnsubs.push(
				subscribeDbusSignal(
					'system',
					{
						sender: BLUEZ_BUS,
						interfaceName: PROPS_IFACE,
						member: 'PropertiesChanged',
						arg0: bluezIface
					},
					onBluezPropertiesChanged
				)
			);
		}

		// Watch UPower peripheral battery updates (ignoring host battery/AC adapter noise before variant unpack)
		this.#signalUnsubs.push(
			subscribeDbusSignal(
				'system',
				{
					sender: UPOWER_BUS,
					interfaceName: PROPS_IFACE,
					member: 'PropertiesChanged',
					arg0: UPOWER_DEVICE_IFACE,
					match: (meta) =>
						!meta.path.startsWith('/org/freedesktop/UPower/devices/battery_BAT') &&
						!meta.path.startsWith('/org/freedesktop/UPower/devices/line_power_')
				},
				(_unpacked, meta) => {
					if (!this.#started) return;
					const objPath = meta.path;
					if (
						typeof objPath === 'string' &&
						(objPath.startsWith('/org/freedesktop/UPower/devices/battery_BAT') ||
							objPath.startsWith('/org/freedesktop/UPower/devices/line_power_'))
					) {
						return;
					}
					this.#scheduleUpowerSync(1200);
				}
			)
		);

		void Promise.all([this.#refresh(), this.#registerPairingAgent()]);
	}

	#scheduleUpowerSync(delayMs = 1200): void {
		if (!this.#started) return;
		if (this.#upowerSyncTimer !== null) clearTimeout(this.#upowerSyncTimer);
		this.#upowerSyncTimer = setTimeout(() => {
			this.#upowerSyncTimer = null;
			if (this.#started) void this.#syncUpowerBatteries();
		}, Math.max(1000, delayMs));
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		if (this.#discoveryTimer !== null) {
			clearTimeout(this.#discoveryTimer);
			this.#discoveryTimer = null;
		}
		if (this.#upowerSyncTimer !== null) {
			clearTimeout(this.#upowerSyncTimer);
			this.#upowerSyncTimer = null;
		}
		if (this.#deviceRebuildTimer !== null) {
			clearTimeout(this.#deviceRebuildTimer);
			this.#deviceRebuildTimer = null;
		}
		for (const handle of this.#timers) {
			clearTimeout(handle);
		}
		this.#timers.clear();

		this.#clearPendingPairing('stopped');

		if (this.#agentRegistered) {
			this.#agentRegistered = false;
			void callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: BLUEZ_ROOT,
				iface: AGENT_MANAGER_IFACE,
				method: 'UnregisterAgent',
				signature: '(o)',
				args: [AGENT_PATH],
				timeoutMs: 1500
			}).catch(() => {});
		}

		if (this.#agentExport) {
			try {
				this.#agentExport.unexport();
			} catch {
				// ignore
			}
			this.#agentExport = null;
		}

		for (const unsub of this.#signalUnsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
	}

	async #refresh(): Promise<void> {
		try {
			const managed = await callDbusMethod<Record<string, Record<string, Record<string, any>>>>({
				bus: 'system',
				name: BLUEZ_BUS,
				path: '/',
				iface: OBJECT_MANAGER_IFACE,
				method: 'GetManagedObjects',
				timeoutMs: 3000
			});
			if (!this.#started || !managed || typeof managed !== 'object') return;

			this.#adapterMap.clear();
			this.#deviceMap.clear();
			this.#adapterPath = null;
			this.#available = false;

			for (const [objPath, ifaces] of Object.entries(managed)) {
				if (ifaces && typeof ifaces === 'object') {
					this.#applyInterfaces(objPath, ifaces);
				}
			}
			this.#rebuildAdapters();
			this.#rebuildDevices();
			await this.#syncUpowerBatteries();
		} catch {
			// BlueZ daemon unavailable
		}
	}

	async #syncUpowerBatteries(): Promise<void> {
		let hasConnected = false;
		for (const rec of this.#deviceMap.values()) {
			if (rec.connected) {
				hasConnected = true;
				break;
			}
		}
		if (!hasConnected) return;
		try {
			const paths = await callDbusMethod<string[]>({
				bus: 'system',
				name: UPOWER_BUS,
				path: UPOWER_PATH,
				iface: UPOWER_IFACE,
				method: 'EnumerateDevices',
				timeoutMs: 2000
			});
			if (!this.#started || !Array.isArray(paths) || paths.length === 0) return;

			const infos = await Promise.all(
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
							percentage: Number(props.Percentage ?? -1),
							isPresent: Boolean(props.IsPresent)
						};
					} catch {
						return null;
					}
				})
			);
			if (!this.#started) return;

			let dirty = false;
			for (const info of infos) {
				if (!info || !info.isPresent || !Number.isFinite(info.percentage) || info.percentage < 0) continue;
				const pct = Math.max(0, Math.min(100, Math.round(info.percentage)));
				for (const rec of this.#deviceMap.values()) {
					if (!rec.connected) continue;
					const normPathMac = rec.address.replace(/:/g, '_');
					const matches =
						(info.nativePath && info.nativePath === rec.path) ||
						(info.serial && info.serial === rec.address) ||
						(info.nativePath && info.nativePath.toUpperCase().includes(normPathMac));
					if (matches && rec.batteryPercent !== pct) {
						rec.batteryPercent = pct;
						dirty = true;
					}
				}
			}
			if (dirty) this.#rebuildDevices();
		} catch {
			// UPower unavailable
		}
	}

	selectAdapter(pathOrId: string): void {
		const target = pathOrId.trim();
		if (!target) return;
		for (const rec of this.#adapterMap.values()) {
			if (rec.path === target || rec.id === target) {
				if (this.#userSelectedAdapterPath === rec.path && this.#adapterPath === rec.path) return;
				if (this.#discoveryTimer !== null) {
					clearTimeout(this.#discoveryTimer);
					this.#discoveryTimer = null;
				}
				this.#userSelectedAdapterPath = rec.path;
				this.#rebuildAdapters();
				this.#rebuildDevices();
				return;
			}
		}
	}

	async setPowered(powered: boolean): Promise<void> {
		if (!this.#adapterPath) await this.#refresh();
		const adapter = this.#adapterPath;
		if (!adapter) return;
		const prev = this.#powered;
		this.#powered = powered;
		try {
			await setDbusProperty(
				{ bus: 'system', name: BLUEZ_BUS, path: adapter, iface: ADAPTER_IFACE },
				'Powered',
				'b',
				powered
			);
		} catch (err) {
			this.#powered = prev;
			throw err;
		}
	}

	async setDiscoverable(discoverable: boolean): Promise<void> {
		if (!this.#adapterPath) await this.#refresh();
		const adapter = this.#adapterPath;
		if (!adapter) return;
		const prev = this.#discoverable;
		this.#discoverable = discoverable;
		try {
			await setDbusProperty(
				{ bus: 'system', name: BLUEZ_BUS, path: adapter, iface: ADAPTER_IFACE },
				'Discoverable',
				'b',
				discoverable
			);
		} catch (err) {
			this.#discoverable = prev;
			throw err;
		}
	}

	async startDiscovery(): Promise<void> {
		if (!this.#adapterPath) await this.#refresh();
		const adapter = this.#adapterPath;
		if (!adapter) return;
		if (!this.#powered) {
			await this.setPowered(true);
		}
		if (this.#discoveryTimer !== null) {
			clearTimeout(this.#discoveryTimer);
			this.#discoveryTimer = null;
		}
		this.#discovering = true;
		try {
			await callDbusMethod({
				bus: 'system',
				name: BLUEZ_BUS,
				path: adapter,
				iface: ADAPTER_IFACE,
				method: 'StartDiscovery',
				timeoutMs: 3000
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (!/InProgress|Already/i.test(msg)) {
				this.#discovering = false;
				throw err;
			}
		}
		if (!this.#started) return;
		this.#discoveryTimer = setTimeout(() => {
			this.#discoveryTimer = null;
			if (this.#started) void this.stopDiscovery();
		}, DISCOVERY_AUTO_STOP_MS);
	}

	async stopDiscovery(): Promise<void> {
		if (this.#discoveryTimer !== null) {
			clearTimeout(this.#discoveryTimer);
			this.#discoveryTimer = null;
		}
		this.#discovering = false;
		const adapter = this.#adapterPath;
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
			// Ignore NotDiscovering
		}
	}

	async connect(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) throw new Error(`Bluetooth device not found: ${address}`);
		await callDbusMethod({
			bus: 'system',
			name: BLUEZ_BUS,
			path: dev.path,
			iface: DEVICE_IFACE,
			method: 'Connect',
			timeoutMs: 15000
		});
		this.#setManagedTimeout(() => void this.#syncUpowerBatteries(), 1200);
	}

	async disconnect(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) return;
		await callDbusMethod({
			bus: 'system',
			name: BLUEZ_BUS,
			path: dev.path,
			iface: DEVICE_IFACE,
			method: 'Disconnect',
			timeoutMs: 8000
		});
	}

	async pair(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) throw new Error(`Bluetooth device not found: ${address}`);
		await callDbusMethod({
			bus: 'system',
			name: BLUEZ_BUS,
			path: dev.path,
			iface: DEVICE_IFACE,
			method: 'Pair',
			timeoutMs: PAIRING_TIMEOUT_MS + 5000
		});
		await setDbusProperty(
			{ bus: 'system', name: BLUEZ_BUS, path: dev.path, iface: DEVICE_IFACE },
			'Trusted',
			'b',
			true
		).catch(() => {});
	}

	async remove(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		const adapter = dev?.adapterPath || this.#adapterPath;
		if (!dev || !adapter) return;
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
	}

	async setTrusted(address: string, trusted: boolean): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) throw new Error(`Bluetooth device not found: ${address}`);
		const prev = dev.trusted;
		dev.trusted = trusted;
		this.#rebuildDevices();
		try {
			await setDbusProperty(
				{ bus: 'system', name: BLUEZ_BUS, path: dev.path, iface: DEVICE_IFACE },
				'Trusted',
				'b',
				trusted
			);
		} catch (err) {
			dev.trusted = prev;
			this.#rebuildDevices();
			throw err;
		}
	}

	async setBlocked(address: string, blocked: boolean): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) throw new Error(`Bluetooth device not found: ${address}`);
		const prev = dev.blocked;
		dev.blocked = blocked;
		this.#rebuildDevices();
		try {
			await setDbusProperty(
				{ bus: 'system', name: BLUEZ_BUS, path: dev.path, iface: DEVICE_IFACE },
				'Blocked',
				'b',
				blocked
			);
		} catch (err) {
			dev.blocked = prev;
			this.#rebuildDevices();
			throw err;
		}
	}

	async respondToPairing(accept: boolean, pin?: string): Promise<void> {
		const waiter = this.#activeWaiter;
		this.#activeWaiter = null;
		this.#pendingPairing = null;
		this.#closePairingNotification();
		if (waiter) {
			clearTimeout(waiter.timer);
			waiter.resolve({ accept, pin });
		}
	}
}

export const bluezModule: ModuleBehavior = {
	probe: () => hasBluezService(),
	async start(ctx: ModuleContext) {
		const instance = new BluezBluetoothProvider(ctx);
		ctx.provide<BluetoothContract>('bluetooth', instance);
		await instance.start();
		return () => instance.stop();
	}
};

export default bluezModule;
