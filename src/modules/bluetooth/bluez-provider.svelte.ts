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
	createDbusService,
	exportService,
	hasBusService,
	hasDbusBus,
	packVariant,
	t,
	type DbusExportHandle,
	type ManagedObjectsMap
} from '#sys/dbus';
import { clamp } from '#sys/util';
import type {
	BluetoothAdapterInfo,
	BluetoothContract,
	BluetoothDeviceInfo,
	BluetoothPairingKind,
	BluetoothPairingRequest
} from './types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import { classifyDevice, createProviderLifecycle } from '#ui';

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

const bluezSvc = createDbusService('system', BLUEZ_BUS);
const upowerSvc = createDbusService('system', UPOWER_BUS);

const BLUEZ_AGENT_SCHEMA = {
	methods: {
		Release: {},
		RequestPinCode: { args: [t.objPath], returns: [t.str] },
		DisplayPinCode: { args: [t.objPath, t.str] },
		RequestPasskey: { args: [t.objPath], returns: [t.u32] },
		DisplayPasskey: { args: [t.objPath, t.u32, t.u16] },
		RequestConfirmation: { args: [t.objPath, t.u32] },
		RequestAuthorization: { args: [t.objPath] },
		AuthorizeService: { args: [t.objPath, t.str] },
		Cancel: {}
	}
} as const;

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

export class BluezBluetoothProvider implements BluetoothContract {
	readonly id = 'bluez';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext;
	#lifecycle = createProviderLifecycle();
	#discoveryTimer: ReturnType<typeof setTimeout> | null = null;
	#upowerSyncTimer: ReturnType<typeof setTimeout> | null = null;
	#deviceRebuildTimer: ReturnType<typeof setTimeout> | null = null;
	#adapterMap = new Map<string, InternalAdapterRecord>();
	#deviceMap = new Map<string, InternalDeviceRecord>();
	#userSelectedAdapterPath: string | null = null;
	#adapterPath: string | null = null;

	#agentExport: DbusExportHandle<typeof BLUEZ_AGENT_SCHEMA> | null = null;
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

	#setManagedTimeout(fn: () => void, ms: number): void {
		this.#lifecycle.timeout(fn, ms);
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
		if (!this.#lifecycle.alive || this.#deviceRebuildTimer !== null) return;
		this.#deviceRebuildTimer = setTimeout(() => {
			this.#deviceRebuildTimer = null;
			if (this.#lifecycle.alive) this.#rebuildDevices();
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
				existing.batteryPercent = clamp(Math.round(pct), 0, 100);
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

		const replyDecision = (
			invocation: any,
			decision: { accept: boolean; pin?: string },
			rejectMsg: string,
			getReturnValue?: (decision: { accept: boolean; pin?: string }) => any | undefined
		) => {
			try {
				if (decision.accept) {
					const val = getReturnValue ? getReturnValue(decision) : null;
					if (val !== undefined) {
						invocation.return_value(val);
						return;
					}
				}
				invocation.return_dbus_error('org.bluez.Error.Rejected', rejectMsg);
			} catch {
				// invocation already closed
			}
		};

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
				const path = String(devicePath);
				void this.#awaitUserPairingDecision(path, 'pin', {
					message: `Enter pairing PIN for ${this.#deviceMetaForPath(path).name}`
				}).then((decision) =>
					replyDecision(invocation, decision, 'PIN pairing rejected', (d) =>
						d.pin ? packVariant('(s)', [d.pin]) : undefined
					)
				);
			},
			RequestPasskeyAsync: ([devicePath]: [string], invocation: any) => {
				const path = String(devicePath);
				void this.#awaitUserPairingDecision(path, 'request-passkey', {
					message: `Enter 6-digit passkey for ${this.#deviceMetaForPath(path).name}`
				}).then((decision) =>
					replyDecision(invocation, decision, 'Passkey pairing rejected', (d) => {
						const rawDigits = d.pin ? d.pin.trim() : '';
						const parsed = /^\d{1,6}$/.test(rawDigits) ? Number.parseInt(rawDigits, 10) : NaN;
						return Number.isFinite(parsed) && parsed >= 0 && parsed <= 999_999
							? packVariant('(u)', [parsed])
							: undefined;
					})
				);
			},
			RequestConfirmationAsync: ([devicePath, passkey]: [string, number], invocation: any) => {
				const path = String(devicePath);
				const formatted = formatPasskey6(passkey);
				const meta = this.#deviceMetaForPath(path);
				void this.#awaitUserPairingDecision(path, 'confirm', {
					passkey: formatted,
					message: `Confirm passkey ${formatted} matches on ${meta.name}`
				}).then((decision) =>
					replyDecision(invocation, decision, 'Passkey confirmation rejected')
				);
			},
			RequestAuthorizationAsync: ([devicePath]: [string], invocation: any) => {
				const path = String(devicePath);
				const meta = this.#deviceMetaForPath(path);
				void this.#awaitUserPairingDecision(path, 'authorize', {
					message: `Allow pairing with ${meta.name}?`
				}).then((decision) => replyDecision(invocation, decision, 'Authorization rejected'));
			},
			AuthorizeServiceAsync: ([devicePath, uuid]: [string, string], invocation: any) => {
				const path = String(devicePath);
				const meta = this.#deviceMetaForPath(path);
				void this.#awaitUserPairingDecision(path, 'authorize', {
					message: `Allow ${meta.name} to access service ${uuid}?`
				}).then((decision) =>
					replyDecision(invocation, decision, 'Service authorization rejected')
				);
			}
		};

		try {
			this.#agentExport = exportService({
				bus: 'system',
				path: AGENT_PATH,
				iface: AGENT_IFACE,
				schema: BLUEZ_AGENT_SCHEMA,
				implementation: impl
			});

			const epoch = this.#lifecycle.epoch;
			await bluezSvc.call(BLUEZ_ROOT, AGENT_MANAGER_IFACE, 'RegisterAgent', '(os)', [AGENT_PATH, 'KeyboardDisplay'], 3000);
			if (!this.#lifecycle.isCurrent(epoch)) {
				void bluezSvc.call(BLUEZ_ROOT, AGENT_MANAGER_IFACE, 'UnregisterAgent', '(o)', [AGENT_PATH], 1500).catch(() => {});
				return;
			}
			this.#agentRegistered = true;

			await bluezSvc.call(BLUEZ_ROOT, AGENT_MANAGER_IFACE, 'RequestDefaultAgent', '(o)', [AGENT_PATH], 2500).catch(() => {
				// Non-fatal if another agent currently holds default status
			});
		} catch {
			// BlueZ AgentManager unavailable or policy denied
			try {
				this.#agentExport?.dispose();
			} catch {
				// ignore
			}
			this.#agentExport = null;
		}
	}

	#applyManagedSnapshot(managed: ManagedObjectsMap): void {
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
	}

	async start(): Promise<void> {
		if (!this.#lifecycle.start()) return;

		if (!hasDbusBus('system')) return;

		this.#lifecycle.track(
			bluezSvc.watchObjectManager('/', {
				onInitial: (managed) => {
					if (!this.#lifecycle.alive) return;
					this.#applyManagedSnapshot(managed);
					void this.#syncUpowerBatteries();
				},
				onInterfacesAdded: (objPath, ifaces) => {
					if (!this.#lifecycle.alive) return;
					if (this.#applyInterfaces(objPath, ifaces)) {
						this.#rebuildDevices();
					}
				},
				onInterfacesRemoved: (objPath, removed) => {
					if (!this.#lifecycle.alive) return;
					let dirty = false;
					if (removed.includes(ADAPTER_IFACE) && this.#adapterMap.delete(objPath)) {
						if (this.#userSelectedAdapterPath === objPath) {
							this.#userSelectedAdapterPath = null;
						}
						this.#rebuildAdapters();
						dirty = true;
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
			})
		);

		const onBluezPropertiesChanged = (changed: Record<string, any>, meta: { path: string; ifaceName: string }) => {
			if (!this.#lifecycle.alive) return;
			const objPath = meta.path;
			const ifaceName = meta.ifaceName;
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
			this.#lifecycle.track(bluezSvc.watchProps(bluezIface, onBluezPropertiesChanged));
		}

		// Watch UPower peripheral battery updates (ignoring host battery/AC adapter noise before variant unpack)
		this.#lifecycle.track(
			upowerSvc.watchProps(
				UPOWER_DEVICE_IFACE,
				() => {
					if (this.#lifecycle.alive) this.#scheduleUpowerSync(1200);
				},
				{
					match: (meta) =>
						!meta.path.startsWith('/org/freedesktop/UPower/devices/battery_BAT') &&
						!meta.path.startsWith('/org/freedesktop/UPower/devices/line_power_')
				}
			)
		);

		void this.#registerPairingAgent();
	}

	#scheduleUpowerSync(delayMs = 1200): void {
		if (!this.#lifecycle.alive) return;
		if (this.#upowerSyncTimer !== null) clearTimeout(this.#upowerSyncTimer);
		this.#upowerSyncTimer = setTimeout(() => {
			this.#upowerSyncTimer = null;
			if (this.#lifecycle.alive) void this.#syncUpowerBatteries();
		}, Math.max(1000, delayMs));
	}

	stop(): void {
		if (!this.#lifecycle.alive) return;

		for (const tmr of [this.#discoveryTimer, this.#upowerSyncTimer, this.#deviceRebuildTimer]) {
			if (tmr !== null) clearTimeout(tmr);
		}
		this.#discoveryTimer = null;
		this.#upowerSyncTimer = null;
		this.#deviceRebuildTimer = null;

		this.#clearPendingPairing('stopped');

		if (this.#agentRegistered) {
			this.#agentRegistered = false;
			void bluezSvc.call(BLUEZ_ROOT, AGENT_MANAGER_IFACE, 'UnregisterAgent', '(o)', [AGENT_PATH], 1500).catch(() => {});
		}

		try {
			this.#agentExport?.dispose();
		} catch {
			// ignore
		}
		this.#agentExport = null;
		this.#lifecycle.stop();
	}

	async #refresh(): Promise<void> {
		try {
			const epoch = this.#lifecycle.epoch;
			const managed = await bluezSvc.getManagedObjects('/', 3000);
			if (!this.#lifecycle.isCurrent(epoch)) return;
			this.#applyManagedSnapshot(managed);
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
			const epoch = this.#lifecycle.epoch;
			const paths = await upowerSvc.call<string[]>(UPOWER_PATH, UPOWER_IFACE, 'EnumerateDevices', undefined, undefined, 2000);
			if (!this.#lifecycle.isCurrent(epoch) || !Array.isArray(paths) || paths.length === 0) return;

			const infos = await Promise.all(
				paths.map(async (p) => {
					try {
						const props = await upowerSvc.getProps(p, UPOWER_DEVICE_IFACE);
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
			if (!this.#lifecycle.isCurrent(epoch)) return;

			let dirty = false;
			for (const info of infos) {
				if (!info || !info.isPresent || !Number.isFinite(info.percentage) || info.percentage < 0) continue;
				const pct = clamp(Math.round(info.percentage), 0, 100);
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
			await bluezSvc.setProp(adapter, ADAPTER_IFACE, 'Powered', 'b', powered);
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
			await bluezSvc.setProp(adapter, ADAPTER_IFACE, 'Discoverable', 'b', discoverable);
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
			await bluezSvc.call(adapter, ADAPTER_IFACE, 'StartDiscovery', undefined, undefined, 3000);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (!/InProgress|Already/i.test(msg)) {
				this.#discovering = false;
				throw err;
			}
		}
		if (!this.#lifecycle.alive) return;
		this.#discoveryTimer = setTimeout(() => {
			this.#discoveryTimer = null;
			if (this.#lifecycle.alive) void this.stopDiscovery();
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
			await bluezSvc.call(adapter, ADAPTER_IFACE, 'StopDiscovery', undefined, undefined, 2000);
		} catch {
			// Ignore NotDiscovering
		}
	}

	async connect(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) throw new Error(`Bluetooth device not found: ${address}`);
		await bluezSvc.call(dev.path, DEVICE_IFACE, 'Connect', undefined, undefined, 15_000);
		this.#setManagedTimeout(() => void this.#syncUpowerBatteries(), 1200);
	}

	async disconnect(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) return;
		await bluezSvc.call(dev.path, DEVICE_IFACE, 'Disconnect', undefined, undefined, 8000);
	}

	async pair(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) throw new Error(`Bluetooth device not found: ${address}`);
		await bluezSvc.call(dev.path, DEVICE_IFACE, 'Pair', undefined, undefined, PAIRING_TIMEOUT_MS + 5000);
		await bluezSvc.setProp(dev.path, DEVICE_IFACE, 'Trusted', 'b', true).catch(() => {});
	}

	async remove(address: string): Promise<void> {
		const dev = this.#findDevice(address);
		const adapter = dev?.adapterPath || this.#adapterPath;
		if (!dev || !adapter) return;
		await bluezSvc.call(adapter, ADAPTER_IFACE, 'RemoveDevice', '(o)', [dev.path], 4000);
	}

	async #setDeviceBoolProp(
		address: string,
		prop: 'Trusted' | 'Blocked',
		field: 'trusted' | 'blocked',
		value: boolean
	): Promise<void> {
		const dev = this.#findDevice(address);
		if (!dev) throw new Error(`Bluetooth device not found: ${address}`);
		const prev = dev[field];
		dev[field] = value;
		this.#rebuildDevices();
		try {
			await bluezSvc.setProp(dev.path, DEVICE_IFACE, prop, 'b', value);
		} catch (err) {
			dev[field] = prev;
			this.#rebuildDevices();
			throw err;
		}
	}

	setTrusted(address: string, trusted: boolean): Promise<void> {
		return this.#setDeviceBoolProp(address, 'Trusted', 'trusted', trusted);
	}

	setBlocked(address: string, blocked: boolean): Promise<void> {
		return this.#setDeviceBoolProp(address, 'Blocked', 'blocked', blocked);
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
	probe: () => hasBusService('system', BLUEZ_BUS),
	async start(ctx: ModuleContext) {
		const instance = new BluezBluetoothProvider(ctx);
		ctx.provide<BluetoothContract>('bluetooth', instance);
		await instance.start();
		return () => instance.stop();
	}
};

export default bluezModule;
