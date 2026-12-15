/**
 * Native NetworkManager D-Bus Capability Provider (`shell.network` -> `nm`).
 *
 * - Zero import-time side effects: connects D-Bus signals only inside `start()`,
 *   and cleanly unsubscribes every signal & clears every timer inside `stop()`.
 * - Zero `nmcli` subprocesses: Wi-Fi connect/forget/QR password retrieval (`GetSecrets`),
 *   Hotspot creation (`AddAndActivateConnection`), VPN/WireGuard toggles, metered &
 *   captive-portal telemetry all run natively over `org.freedesktop.NetworkManager` D-Bus.
 * - Supports WPA-PSK, WPA3-SAE (`sae`), 802.1X Enterprise (`wpa-eap` w/ identity),
 *   Open networks, and hidden SSIDs (`hidden: true`).
 * - Stateful Airplane Mode saves and restores BOTH Wi-Fi AND Bluetooth (plus WWAN).
 * - Optional passive WWAN (`org.freedesktop.ModemManager1`) & Tailscale detection.
 */

import {
	callDbusMethod,
	exportDbusService,
	getAllDbusProperties,
	hasDbusBus,
	packVariant,
	setDbusProperty,
	subscribeDbusSignal,
	unpackVariant
} from '#sys/dbus';
import { env } from '#sys/desktop';
import { exec } from '#sys/process';
import type { Unsubscribe } from '#sys/types';
import type { BluetoothContract } from './nm-deps.types.ts';
import type {
	EthernetState,
	NetworkContract,
	NetworkPrimaryKind,
	NetworkSecretRequest,
	SavedWifiConnection,
	VpnEntry,
	VpnKind,
	WifiAccessPoint,
	WifiBand,
	WifiConnectOptions,
	WifiFacet,
	WifiHotspotState,
	WifiSecurityType,
	WwanFacet
} from './types.ts';
import { findProgramInPathSync } from '#host/env';
import type { ModuleBehavior, ModuleContext } from '#host';
import { wifiFrequencyToBand } from '#ui/lib/device-icons.ts';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';
const OBJECT_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';

const NM_BUS = 'org.freedesktop.NetworkManager';
const NM_PATH = '/org/freedesktop/NetworkManager';
const NM_IFACE = 'org.freedesktop.NetworkManager';
const NM_SETTINGS_PATH = '/org/freedesktop/NetworkManager/Settings';
const NM_SETTINGS_IFACE = 'org.freedesktop.NetworkManager.Settings';
const NM_CONN_IFACE = 'org.freedesktop.NetworkManager.Settings.Connection';
const NM_ACTIVE_IFACE = 'org.freedesktop.NetworkManager.Connection.Active';
const NM_DEVICE_IFACE = 'org.freedesktop.NetworkManager.Device';
const NM_WIRED_IFACE = 'org.freedesktop.NetworkManager.Device.Wired';
const NM_WIFI_IFACE = 'org.freedesktop.NetworkManager.Device.Wireless';
const NM_AP_IFACE = 'org.freedesktop.NetworkManager.AccessPoint';
const NM_IP4_IFACE = 'org.freedesktop.NetworkManager.IP4Config';
const NM_IP6_IFACE = 'org.freedesktop.NetworkManager.IP6Config';
const NM_AGENT_MANAGER_PATH = '/org/freedesktop/NetworkManager/AgentManager';
const NM_AGENT_MANAGER_IFACE = 'org.freedesktop.NetworkManager.AgentManager';
const NM_SECRET_AGENT_PATH = '/org/freedesktop/NetworkManager/SecretAgent';
const NM_SECRET_AGENT_SPEC = `
<node>
  <interface name="org.freedesktop.NetworkManager.SecretAgent">
    <method name="GetSecrets">
      <arg name="connection" type="a{sa{sv}}" direction="in"/>
      <arg name="connection_path" type="o" direction="in"/>
      <arg name="setting_name" type="s" direction="in"/>
      <arg name="hints" type="as" direction="in"/>
      <arg name="flags" type="u" direction="in"/>
      <arg name="secrets" type="a{sa{sv}}" direction="out"/>
    </method>
    <method name="CancelGetSecrets">
      <arg name="connection_path" type="o" direction="in"/>
      <arg name="setting_name" type="s" direction="in"/>
    </method>
    <method name="SaveSecrets">
      <arg name="connection" type="a{sa{sv}}" direction="in"/>
      <arg name="connection_path" type="o" direction="in"/>
    </method>
    <method name="DeleteSecrets">
      <arg name="connection" type="a{sa{sv}}" direction="in"/>
      <arg name="connection_path" type="o" direction="in"/>
    </method>
  </interface>
</node>
`;
const NM_SECRET_AGENT_FLAG_ALLOW_INTERACTION = 0x1;
const MAX_AP_SCAN_ENTRIES = 256;

const MM_BUS = 'org.freedesktop.ModemManager1';
const MM_PATH = '/org/freedesktop/ModemManager1';
const MM_MODEM_IFACE = 'org.freedesktop.ModemManager1.Modem';
const MM_3GPP_IFACE = 'org.freedesktop.ModemManager1.Modem.Modem3gpp';

const NM_DEVICE_TYPE_ETHERNET = 1;
const NM_DEVICE_TYPE_WIFI = 2;
const NM_DEVICE_TYPE_MODEM = 8;

const NM_DEVICE_STATE_ACTIVATED = 100;
const NM_STATE_CONNECTED_SITE = 60;
const NM_CONNECTIVITY_PORTAL = 2;

const NM_METERED_YES = 1;
const NM_METERED_GUESS_YES = 3;

const NM_WIFI_DEVICE_CAP_AP = 0x40;
const NM_802_11_AP_FLAGS_PRIVACY = 0x1;
const NM_802_11_AP_SEC_KEY_MGMT_PSK = 0x100;
const NM_802_11_AP_SEC_KEY_MGMT_802_1X = 0x200;
const NM_802_11_AP_SEC_KEY_MGMT_SAE = 0x400;

interface InternalApRecord extends WifiAccessPoint {
	apPath: string;
}

interface InternalSavedWifi extends SavedWifiConnection {
	connectionPath: string;
}

interface InternalVpnRecord {
	entry: VpnEntry;
	connectionPath: string | null;
	activePath: string | null;
}

interface InternalWwanState {
	modemPath: string;
	available: boolean;
	enabled: boolean;
	connected: boolean;
	carrier: string;
	signal: number;
	tech: string;
}

interface AirplaneSnapshot {
	wifiWasEnabled: boolean;
	btWasEnabled: boolean;
	wwanWasEnabled: boolean;
}

function encodeUtf8Bytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

function decodeSsid(raw: unknown): string {
	if (typeof raw === 'string') return raw.replace(/\0+$/, '').trim();
	if (raw instanceof Uint8Array) {
		return new TextDecoder('utf-8').decode(raw).replace(/\0+$/, '').trim();
	}
	if (Array.isArray(raw)) {
		return new TextDecoder('utf-8').decode(Uint8Array.from(raw as number[])).replace(/\0+$/, '').trim();
	}
	return '';
}

function isMeteredCode(code: unknown): boolean {
	const n = Number(code ?? 0);
	return n === NM_METERED_YES || n === NM_METERED_GUESS_YES;
}

function classifyApSecurity(
	flags: number,
	wpaFlags: number,
	rsnFlags: number
): { label: string; type: WifiSecurityType } {
	if (rsnFlags & NM_802_11_AP_SEC_KEY_MGMT_SAE) {
		return { label: 'WPA3', type: 'sae' };
	}
	if ((rsnFlags & NM_802_11_AP_SEC_KEY_MGMT_802_1X) || (wpaFlags & NM_802_11_AP_SEC_KEY_MGMT_802_1X)) {
		return { label: 'WPA-EAP', type: 'wpa-eap' };
	}
	if ((rsnFlags & NM_802_11_AP_SEC_KEY_MGMT_PSK) || rsnFlags > 0) {
		return { label: 'WPA2', type: 'wpa-psk' };
	}
	if ((wpaFlags & NM_802_11_AP_SEC_KEY_MGMT_PSK) || wpaFlags > 0) {
		return { label: 'WPA', type: 'wpa-psk' };
	}
	if (flags & NM_802_11_AP_FLAGS_PRIVACY) {
		return { label: 'WEP', type: 'wep' };
	}
	return { label: '', type: 'open' };
}

function encodeNmFilePathBytes(filePath: string): number[] {
	const trimmed = filePath.trim();
	const uri = trimmed.startsWith('file://') ? trimmed : `file://${trimmed}`;
	return [...encodeUtf8Bytes(uri), 0];
}

function isValidWepKey(key: string): boolean {
	if (key.length === 5 || key.length === 13) return true;
	if ((key.length === 10 || key.length === 26) && /^[0-9a-fA-F]+$/.test(key)) return true;
	return false;
}

function classifyVpnKind(connType: string, vpnServiceType: string): VpnKind {
	if (connType === 'wireguard') return 'wireguard';
	const svc = vpnServiceType.toLowerCase();
	if (svc.includes('openvpn')) return 'openvpn';
	if (svc.includes('wireguard')) return 'wireguard';
	if (svc.includes('strongswan') || svc.includes('libreswan') || svc.includes('ipsec') || svc.includes('l2tp')) {
		return 'ipsec';
	}
	return 'other';
}

function decodeModemAccessTech(mask: number): string {
	// MMModemAccessTechnology bitflags
	if (mask & 0x8000) return '5G';
	if (mask & 0x4000) return 'LTE';
	if (mask & 0x01e0) return '3G';
	if (mask & 0x0010) return 'EDGE';
	if (mask & 0x0008) return 'GPRS';
	if (mask & 0x0007) return '2G';
	return '';
}

function readCsprngBytes(count: number): Uint8Array | null {
	const webCrypto = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } })
		.crypto;
	if (typeof webCrypto?.getRandomValues === 'function') {
		return webCrypto.getRandomValues(new Uint8Array(count));
	}
	return null;
}

function generateHotspotPassword(): string {
	const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
	const length = 12;
	// Unbiased rejection sampling ceiling (largest multiple of alphabet.length <= 256)
	const limit = Math.floor(256 / alphabet.length) * alphabet.length;
	let out = '';

	for (let attempt = 0; attempt < 8 && out.length < length; attempt++) {
		const bytes = readCsprngBytes(32);
		if (!bytes) break;
		for (let i = 0; i < bytes.byteLength && out.length < length; i++) {
			const b = bytes[i];
			if (b < limit) {
				out += alphabet[b % alphabet.length];
			}
		}
	}

	if (out.length === length) return out;
	throw new Error('[shell/network] CSPRNG unavailable (/dev/urandom and crypto.getRandomValues failed)');
}

function getDefaultHotspotSsid(): string {
	const host = env.host || '';
	const clean = host.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20);
	return clean ? `${clean}-Hotspot` : 'Shell-Hotspot';
}

async function hasSystemDbusService(serviceName: string): Promise<boolean> {
	if (!hasDbusBus('system')) return false;
	try {
		const owned = await callDbusMethod<boolean>({
			bus: 'system',
			name: DBUS_NAME,
			path: DBUS_PATH,
			iface: DBUS_NAME,
			method: 'NameHasOwner',
			signature: '(s)',
			args: [serviceName],
			timeoutMs: 1200
		});
		if (owned) return true;
	} catch {
		// fall through to activatable check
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
		return Array.isArray(activatable) && activatable.includes(serviceName);
	} catch {
		return false;
	}
}

async function readIpAddress(ip4Path: string, ip6Path: string): Promise<string> {
	if (ip4Path && ip4Path !== '/') {
		try {
			const ip4 = await getAllDbusProperties({
				bus: 'system',
				name: NM_BUS,
				path: ip4Path,
				iface: NM_IP4_IFACE
			});
			const list = Array.isArray(ip4.AddressData) ? ip4.AddressData : [];
			const addr = String(list[0]?.address ?? '').trim();
			if (addr) return addr;
		} catch {
			// fall through to IPv6
		}
	}
	if (ip6Path && ip6Path !== '/') {
		try {
			const ip6 = await getAllDbusProperties({
				bus: 'system',
				name: NM_BUS,
				path: ip6Path,
				iface: NM_IP6_IFACE
			});
			const list = Array.isArray(ip6.AddressData) ? ip6.AddressData : [];
			const addr = String(list[0]?.address ?? '').trim();
			if (addr) return addr;
		} catch {
			// ignore
		}
	}
	return '';
}

class NmNetworkProvider implements NetworkContract {
	readonly id = 'nm';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext;
	#started = false;
	#signalUnsubs: Unsubscribe[] = [];
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;
	#scanTimer: ReturnType<typeof setTimeout> | null = null;
	#wwanTimer: ReturnType<typeof setTimeout> | null = null;
	#activeApUnsub: Unsubscribe | null = null;
	#subscribedActiveApPath: string | null = null;
	#refreshInFlight: Promise<void> | null = null;
	#refreshQueued = false;
	#tailscaleChecked = false;
	#tailscaleBin: string | null = null;
	#tailscaleDirty = true;
	#cachedTailscaleRecord: InternalVpnRecord | null = null;
	#modemManagerActive = false;

	// SecretAgent state
	#secretAgentExport: { unexport(): void } | null = null;
	#secretAgentRegistered = false;
	#pendingSecret = $state.raw<NetworkSecretRequest | null>(null);
	#secretResolver: ((res: { accept: boolean; secret?: string }) => void) | null = null;
	#secretTimer: ReturnType<typeof setTimeout> | null = null;
	#secretSeq = 0;

	// Core reactive state
	#primaryKind = $state<NetworkPrimaryKind>('disconnected');
	#online = $state(false);
	#airplaneMode = $state(false);
	#airplaneSnapshot: AirplaneSnapshot | null = null;

	// Wi-Fi reactive state
	#wifiEnabled = $state(false);
	#wifiScanning = $state(false);
	#wifiConnected = $state(false);
	#wifiSsid = $state('');
	#wifiSignal = $state(0);
	#wifiSecurity = $state('');
	#wifiBand = $state<WifiBand>('');
	#wifiIp = $state('');
	#wifiBitrateMbps = $state(0);
	#wifiMetered = $state(false);
	#wifiCaptivePortal = $state(false);
	#accessPoints = $state.raw<WifiAccessPoint[]>([]);
	#savedConnections = $state.raw<SavedWifiConnection[]>([]);

	// Internal lookup caches
	#wifiDevicePath: string | null = null;
	#apRecords: InternalApRecord[] = [];
	#savedRecords: InternalSavedWifi[] = [];
	#vpnRecords: InternalVpnRecord[] = [];

	// Hotspot reactive state
	#hotspotSupported = $state(false);
	#hotspotActive = $state(false);
	#hotspotBusy = $state(false);
	#hotspotSsid = $state<string | undefined>(undefined);
	#hotspotPassword = $state<string | undefined>(undefined);
	#hotspotActivePath: string | null = null;

	// Ethernet reactive state
	#ethAvailable = $state(false);
	#ethConnected = $state(false);
	#ethInterface = $state('');
	#ethIp = $state('');
	#ethSpeedMbps = $state(0);
	#ethMetered = $state(false);

	// VPN reactive state
	#vpns = $state.raw<VpnEntry[]>([]);

	// Optional WWAN reactive state
	#wwanState = $state.raw<InternalWwanState | null>(null);

	readonly wifi: WifiFacet;
	readonly ethernet: EthernetState;
	#wwanFacet: WwanFacet;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;

		const self = this;

		const hotspotFacet: WifiHotspotState = {
			get supported() {
				return self.#hotspotSupported;
			},
			get active() {
				return self.#hotspotActive;
			},
			get busy() {
				return self.#hotspotBusy;
			},
			get ssid() {
				return self.#hotspotSsid;
			},
			get password() {
				return self.#hotspotPassword;
			},
			toggle: () => self.#toggleHotspot(),
			start: (ssid?: string, password?: string) => self.#startHotspot(ssid, password),
			stop: () => self.#stopHotspot()
		};

		this.wifi = {
			get enabled() {
				return self.#wifiEnabled;
			},
			get scanning() {
				return self.#wifiScanning;
			},
			get connected() {
				return self.#wifiConnected;
			},
			get ssid() {
				return self.#wifiSsid;
			},
			get signal() {
				return self.#wifiSignal;
			},
			get security() {
				return self.#wifiSecurity;
			},
			get band() {
				return self.#wifiBand;
			},
			get ipAddress() {
				return self.#wifiIp;
			},
			get bitrateMbps() {
				return self.#wifiBitrateMbps;
			},
			get metered() {
				return self.#wifiMetered;
			},
			get captivePortal() {
				return self.#wifiCaptivePortal;
			},
			get accessPoints() {
				return self.#accessPoints;
			},
			get savedConnections() {
				return self.#savedConnections;
			},
			hotspot: hotspotFacet,
			setEnabled: (enabled: boolean) => self.#setWifiEnabled(enabled),
			scan: () => self.#scanWifi(),
			connect: (ssid: string, opts?: WifiConnectOptions) => self.#connectWifi(ssid, opts),
			disconnect: () => self.#disconnectWifi(),
			forget: (ssidOrId: string) => self.#forgetWifi(ssidOrId),
			getPassword: (ssidOrId: string) => self.#getWifiPassword(ssidOrId)
		};

		this.ethernet = {
			get available() {
				return self.#ethAvailable;
			},
			get connected() {
				return self.#ethConnected;
			},
			get interfaceName() {
				return self.#ethInterface;
			},
			get ipAddress() {
				return self.#ethIp;
			},
			get speedMbps() {
				return self.#ethSpeedMbps;
			},
			get metered() {
				return self.#ethMetered;
			}
		};

		this.#wwanFacet = {
			get available() {
				return Boolean(self.#wwanState?.available);
			},
			get enabled() {
				return Boolean(self.#wwanState?.enabled);
			},
			get carrier() {
				return self.#wwanState?.carrier ?? '';
			},
			get signal() {
				return self.#wwanState?.signal ?? 0;
			},
			get tech() {
				return self.#wwanState?.tech ?? '';
			},
			setEnabled: (enabled: boolean) => self.#setWwanEnabled(enabled)
		};
	}

	get primaryKind(): NetworkPrimaryKind {
		return this.#primaryKind;
	}

	get online(): boolean {
		return this.#online;
	}

	get vpns(): VpnEntry[] {
		return this.#vpns;
	}

	get airplaneMode(): boolean {
		return this.#airplaneMode;
	}

	get wwan(): WwanFacet | undefined {
		return this.#wwanState?.available ? this.#wwanFacet : undefined;
	}

	get pendingSecret(): NetworkSecretRequest | null {
		return this.#pendingSecret;
	}

	respondToSecret(accept: boolean, secret?: string): void {
		if (!this.#secretResolver) return;
		const resolve = this.#secretResolver;
		this.#secretResolver = null;
		if (this.#secretTimer !== null) {
			clearTimeout(this.#secretTimer);
			this.#secretTimer = null;
		}
		this.#pendingSecret = null;
		resolve({ accept: Boolean(accept), secret });
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		if (!hasDbusBus('system')) return;

		// Watch NetworkManager root PropertiesChanged (WirelessEnabled, WwanEnabled, Connectivity, ActiveConnections, State, Metered)
		this.#signalUnsubs.push(
			subscribeDbusSignal(
				'system',
				{
					sender: NM_BUS,
					interfaceName: PROPS_IFACE,
					member: 'PropertiesChanged',
					objectPath: NM_PATH,
					arg0: NM_IFACE
				},
				(unpacked) => {
					if (!this.#started) return;
					if (!Array.isArray(unpacked) || unpacked.length < 2) return;
					const [ifaceName, changed] = unpacked;
					if (ifaceName !== NM_IFACE || !changed || typeof changed !== 'object') return;

					if ('WirelessEnabled' in changed) {
						const enabled = Boolean(changed.WirelessEnabled);
						this.#wifiEnabled = enabled;
						if (enabled && this.#airplaneMode) {
							this.#airplaneMode = false;
						}
					}
					if ('Connectivity' in changed) {
						this.#wifiCaptivePortal = Number(changed.Connectivity) === NM_CONNECTIVITY_PORTAL;
					}
					if (
						'ActiveConnections' in changed ||
						'PrimaryConnection' in changed ||
						'WirelessEnabled' in changed ||
						'WwanEnabled' in changed ||
						'Connectivity' in changed ||
						'State' in changed ||
						'Metered' in changed
					) {
						this.#scheduleRefresh(140, 'ActiveConnections' in changed);
					}
				}
			)
		);

		// Watch scoped Device / Wireless / Wired / ActiveConnection PropertiesChanged (excludes neighbor AP & IP/DHCP storms)
		const handleScopedNmProps = (unpacked: unknown, meta: { path: string }) => {
			if (!this.#started) return;
			if (!Array.isArray(unpacked) || unpacked.length < 2) return;
			const [ifaceName, changed] = unpacked;
			if (!changed || typeof changed !== 'object') return;

			if (ifaceName === NM_WIFI_IFACE && 'Bitrate' in changed) {
				if (!this.#wifiDevicePath || meta.path === this.#wifiDevicePath) {
					const bitrateKbps = Number(changed.Bitrate ?? 0);
					this.#wifiBitrateMbps =
						this.#wifiConnected && Number.isFinite(bitrateKbps) && bitrateKbps > 0
							? Math.round(bitrateKbps / 1000)
							: 0;
				}
			}
			if (
				'ActiveAccessPoint' in changed ||
				'State' in changed ||
				'AccessPoints' in changed ||
				'Metered' in changed ||
				'Speed' in changed
			) {
				this.#scheduleRefresh(200);
			}
		};

		for (const scopedIface of [NM_WIFI_IFACE, NM_DEVICE_IFACE, NM_WIRED_IFACE, NM_ACTIVE_IFACE]) {
			this.#signalUnsubs.push(
				subscribeDbusSignal(
					'system',
					{
						sender: NM_BUS,
						interfaceName: PROPS_IFACE,
						member: 'PropertiesChanged',
						arg0: scopedIface,
						...(scopedIface === NM_WIFI_IFACE
							? { match: (meta) => !this.#wifiDevicePath || meta.path === this.#wifiDevicePath }
							: {})
					},
					handleScopedNmProps
				)
			);
		}

		// Watch Settings NewConnection / ConnectionRemoved for live saved Wi-Fi & VPN updates
		for (const sigName of ['NewConnection', 'ConnectionRemoved']) {
			this.#signalUnsubs.push(
				subscribeDbusSignal(
					'system',
					{
						sender: NM_BUS,
						interfaceName: NM_SETTINGS_IFACE,
						member: sigName,
						objectPath: NM_SETTINGS_PATH
					},
					() => {
						if (this.#started) this.#scheduleRefresh(180);
					}
				)
			);
		}

		// Watch DeviceAdded / DeviceRemoved
		for (const sigName of ['DeviceAdded', 'DeviceRemoved']) {
			this.#signalUnsubs.push(
				subscribeDbusSignal(
					'system',
					{
						sender: NM_BUS,
						interfaceName: NM_IFACE,
						member: sigName,
						objectPath: NM_PATH
					},
					() => {
						if (this.#started) this.#scheduleRefresh(180);
					}
				)
			);
		}

		// Passive ModemManager1 check (only subscribe if MM is actively running)
		void this.#initModemManager();

		void this.#initSecretAgent();
		void this.#refresh(true);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		this.#stopSecretAgent();

		if (this.#refreshTimer !== null) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}
		if (this.#scanTimer !== null) {
			clearTimeout(this.#scanTimer);
			this.#scanTimer = null;
		}
		if (this.#wwanTimer !== null) {
			clearTimeout(this.#wwanTimer);
			this.#wwanTimer = null;
		}
		this.#refreshQueued = false;
		this.#wifiScanning = false;
		this.#syncActiveApSubscription(null);

		for (const unsub of this.#signalUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#signalUnsubs = [];
		this.#modemManagerActive = false;
	}

	async #initSecretAgent(): Promise<void> {
		if (!this.#started || this.#secretAgentExport) return;
		const impl = {
			GetSecretsAsync: (
				[rawConn, connectionPath, settingName, hints, flags]: [
					Record<string, Record<string, any>>,
					string,
					string,
					string[],
					number
				],
				invocation: any
			) => {
				if (!this.#started) {
					invocation.return_dbus_error(
						'org.freedesktop.NetworkManager.SecretAgent.AgentCanceled',
						'Agent stopped'
					);
					return;
				}
				const allowInteraction = (Number(flags) & NM_SECRET_AGENT_FLAG_ALLOW_INTERACTION) !== 0;
				if (!allowInteraction) {
					invocation.return_dbus_error(
						'org.freedesktop.NetworkManager.SecretAgent.NoSecrets',
						'No cached secrets'
					);
					return;
				}

				const connSection = rawConn?.connection ?? {};
				const connId = String(unpackVariant(connSection.id) ?? settingName ?? 'Network');
				const connType = String(unpackVariant(connSection.type) ?? '');
				const secSection = rawConn?.[settingName] ?? {};
				const keyMgmt = String(unpackVariant(secSection['key-mgmt']) ?? '');
				const hintList = Array.isArray(hints) ? hints.map(String) : [];

				let secretKey = hintList[0] || 'password';
				if (settingName === '802-11-wireless-security') {
					secretKey = keyMgmt === 'none' ? 'wep-key0' : 'psk';
				} else if (settingName === '802-1x') {
					secretKey = hintList.includes('private-key-password')
						? 'private-key-password'
						: 'password';
				} else if (settingName === 'vpn') {
					secretKey = hintList[0] || 'password';
				}

				const req: NetworkSecretRequest = {
					id: `nm-secret-${++this.#secretSeq}`,
					connectionId: connId,
					connectionType: connType,
					connectionPath: String(connectionPath),
					settingName: String(settingName),
					secretKey,
					hints: hintList,
					isVpn: settingName === 'vpn' || connType === 'vpn' || connType === 'wireguard'
				};

				// Cancel any superseded secret prompt
				if (this.#secretResolver) {
					this.respondToSecret(false);
				}

				const decisionPromise = new Promise<{ accept: boolean; secret?: string }>((resolve) => {
					this.#pendingSecret = req;
					this.#secretResolver = resolve;
					this.#secretTimer = setTimeout(() => {
						if (this.#secretResolver === resolve) {
							this.respondToSecret(false);
						}
					}, 90_000);
				});

				void decisionPromise.then((decision) => {
					try {
						if (decision.accept && decision.secret && decision.secret.length > 0) {
							const settingDict: Record<string, any> =
								req.settingName === 'vpn'
									? { secrets: packVariant('a{ss}', { [req.secretKey]: decision.secret }) }
									: { [req.secretKey]: packVariant('s', decision.secret) };
							invocation.return_value(
								packVariant('(a{sa{sv}})', [{ [req.settingName]: settingDict }])
							);
						} else {
							invocation.return_dbus_error(
								'org.freedesktop.NetworkManager.SecretAgent.UserCanceled',
								'Secret request canceled by user'
							);
						}
					} catch {
						// invocation already completed
					}
				});
			},
			CancelGetSecrets: (connectionPath: string, settingName: string) => {
				if (
					this.#pendingSecret &&
					this.#pendingSecret.connectionPath === String(connectionPath) &&
					this.#pendingSecret.settingName === String(settingName)
				) {
					this.respondToSecret(false);
				}
			},
			SaveSecrets: (_connection: any, _connectionPath: string) => {
				// Secrets are stored by NetworkManager system/user settings; do not persist plaintext copies here.
			},
			DeleteSecrets: (_connection: any, _connectionPath: string) => {
				// No local secret cache to delete.
			}
		};

		try {
			this.#secretAgentExport = exportDbusService({
				bus: 'system',
				path: NM_SECRET_AGENT_PATH,
				interfaceSpec: NM_SECRET_AGENT_SPEC,
				implementation: impl
			});
			await callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: NM_AGENT_MANAGER_PATH,
				iface: NM_AGENT_MANAGER_IFACE,
				method: 'Register',
				signature: '(s)',
				args: ['org.shell.NetworkSecretAgent'],
				timeoutMs: 3000
			});
			if (!this.#started) {
				void callDbusMethod({
					bus: 'system',
					name: NM_BUS,
					path: NM_AGENT_MANAGER_PATH,
					iface: NM_AGENT_MANAGER_IFACE,
					method: 'Unregister',
					timeoutMs: 2000
				}).catch(() => {});
				this.#stopSecretAgent();
				return;
			}
			this.#secretAgentRegistered = true;
		} catch {
			// AgentManager unavailable or policy denied — unexport orphan D-Bus object
			if (this.#secretAgentExport) {
				try {
					this.#secretAgentExport.unexport();
				} catch {
					// ignore
				}
				this.#secretAgentExport = null;
			}
		}
	}

	#stopSecretAgent(): void {
		if (this.#secretResolver) {
			this.respondToSecret(false);
		}
		if (this.#secretAgentRegistered) {
			this.#secretAgentRegistered = false;
			void callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: NM_AGENT_MANAGER_PATH,
				iface: NM_AGENT_MANAGER_IFACE,
				method: 'Unregister',
				timeoutMs: 2000
			}).catch(() => {});
		}
		if (this.#secretAgentExport) {
			try {
				this.#secretAgentExport.unexport();
			} catch {
				// ignore
			}
			this.#secretAgentExport = null;
		}
	}

	async #initModemManager(): Promise<void> {
		try {
			const owned = await callDbusMethod<boolean>({
				bus: 'system',
				name: DBUS_NAME,
				path: DBUS_PATH,
				iface: DBUS_NAME,
				method: 'NameHasOwner',
				signature: '(s)',
				args: [MM_BUS],
				timeoutMs: 1000
			});
			if (!owned || !this.#started) return;
			this.#modemManagerActive = true;

			const scheduleWwan = () => {
				if (!this.#started) return;
				if (this.#wwanTimer !== null) clearTimeout(this.#wwanTimer);
				this.#wwanTimer = setTimeout(() => {
					this.#wwanTimer = null;
					if (this.#started) void this.#refreshWwan();
				}, 180);
			};

			this.#signalUnsubs.push(
				subscribeDbusSignal(
					'system',
					{
						sender: MM_BUS,
						interfaceName: OBJECT_MANAGER_IFACE,
						member: 'InterfacesAdded',
						objectPath: MM_PATH
					},
					scheduleWwan
				)
			);
			this.#signalUnsubs.push(
				subscribeDbusSignal(
					'system',
					{
						sender: MM_BUS,
						interfaceName: OBJECT_MANAGER_IFACE,
						member: 'InterfacesRemoved',
						objectPath: MM_PATH
					},
					scheduleWwan
				)
			);
			for (const mmIface of [MM_MODEM_IFACE, MM_3GPP_IFACE]) {
				this.#signalUnsubs.push(
					subscribeDbusSignal(
						'system',
						{
							sender: MM_BUS,
							interfaceName: PROPS_IFACE,
							member: 'PropertiesChanged',
							arg0: mmIface
						},
						scheduleWwan
					)
				);
			}
		} catch {
			// ModemManager not running
		}
	}

	#syncActiveApSubscription(apPath: string | null): void {
		const target = this.#started && apPath && apPath !== '/' ? apPath : null;
		if (target === this.#subscribedActiveApPath) return;

		if (this.#activeApUnsub) {
			try {
				this.#activeApUnsub();
			} catch {
				// ignore
			}
			this.#activeApUnsub = null;
		}
		this.#subscribedActiveApPath = target;
		if (!target) return;

		this.#activeApUnsub = subscribeDbusSignal(
			'system',
			{
				sender: NM_BUS,
				interfaceName: PROPS_IFACE,
				member: 'PropertiesChanged',
				objectPath: target,
				arg0: NM_AP_IFACE
			},
			(unpacked, meta) => {
				if (!this.#started || meta.path !== this.#subscribedActiveApPath) return;
				if (!Array.isArray(unpacked) || unpacked.length < 2) return;
				const [ifaceName, changed] = unpacked;
				if (ifaceName !== NM_AP_IFACE || !changed || typeof changed !== 'object') return;
				if (!('Strength' in changed)) return;
				const activeAp = this.#apRecords.find((a) => a.inUse);
				if (activeAp && activeAp.apPath === meta.path) {
					const sig = Math.max(0, Math.min(100, Number(changed.Strength ?? 0)));
					if (Number.isFinite(sig) && (sig !== this.#wifiSignal || sig !== activeAp.signal)) {
						this.#wifiSignal = sig;
						activeAp.signal = sig;
						this.#accessPoints = this.#apRecords.map(({ apPath: _p, ...rest }) => rest);
					}
				}
			}
		);
	}

	#scheduleRefresh(delayMs = 180, includeTailscale = false): void {
		if (!this.#started) return;
		if (includeTailscale) this.#tailscaleDirty = true;
		if (this.#refreshTimer !== null) clearTimeout(this.#refreshTimer);
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = null;
			if (this.#started) void this.#refresh(false);
		}, delayMs);
	}

	#refresh(includeTailscale = true): Promise<void> {
		if (includeTailscale) this.#tailscaleDirty = true;
		if (this.#refreshInFlight) {
			this.#refreshQueued = true;
			return this.#refreshInFlight;
		}
		this.#refreshInFlight = this.#doRefresh().finally(() => {
			this.#refreshInFlight = null;
			if (this.#refreshQueued && this.#started) {
				this.#refreshQueued = false;
				this.#scheduleRefresh(80);
			}
		});
		return this.#refreshInFlight;
	}

	async #doRefresh(): Promise<void> {
		try {
			const nmProps = await getAllDbusProperties({
				bus: 'system',
				name: NM_BUS,
				path: NM_PATH,
				iface: NM_IFACE
			});
			if (!this.#started) return;

			const wifiEnabled = Boolean(nmProps.WirelessEnabled ?? false);
			const wwanEnabled = Boolean(nmProps.WwanEnabled ?? false);
			const nmState = Number(nmProps.State ?? 0);
			const connectivity = Number(nmProps.Connectivity ?? 0);
			const globalMetered = isMeteredCode(nmProps.Metered);

			this.#wifiEnabled = wifiEnabled;

			const activePaths: string[] = Array.isArray(nmProps.ActiveConnections)
				? nmProps.ActiveConnections.map(String)
				: [];
			const devicePaths: string[] = Array.isArray(nmProps.AllDevices)
				? nmProps.AllDevices.map(String)
				: Array.isArray(nmProps.Devices)
					? nmProps.Devices.map(String)
					: [];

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
								state: Number(props.State ?? 0),
								connection: String(props.Connection ?? '/'),
								ip4Config: String(props.Ip4Config ?? '/'),
								ip6Config: String(props.Ip6Config ?? '/')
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
								interfaceName: String(props.Interface ?? ''),
								deviceType: Number(props.DeviceType ?? 0),
								state: Number(props.State ?? 0),
								metered: isMeteredCode(props.Metered),
								activeConn: String(props.ActiveConnection ?? '/'),
								ip4Config: String(props.Ip4Config ?? '/'),
								ip6Config: String(props.Ip6Config ?? '/')
							};
						} catch {
							return null;
						}
					})
				)
			]);
			if (!this.#started) return;

			const validActives = activeInfos.filter((x): x is NonNullable<typeof x> => x !== null);
			const validDevices = deviceInfos.filter((x): x is NonNullable<typeof x> => x !== null);
			const activeByPath = new Map(validActives.map((a) => [a.path, a]));
			const activeByUuid = new Map(validActives.map((a) => [a.uuid, a]));

			// Saved connections (Wi-Fi + VPN/WireGuard) & Hotspot detection
			const savedWifiList: InternalSavedWifi[] = [];
			const savedSsidSet = new Set<string>();
			const nmVpns: InternalVpnRecord[] = [];
			let activeHotspotPath: string | null = null;
			let activeHotspotSsid: string | undefined = undefined;
			let activeHotspotConnPath: string | null = null;

			try {
				const connPaths = await callDbusMethod<string[]>({
					bus: 'system',
					name: NM_BUS,
					path: NM_SETTINGS_PATH,
					iface: NM_SETTINGS_IFACE,
					method: 'ListConnections',
					timeoutMs: 2500
				});
				if (Array.isArray(connPaths)) {
					await Promise.all(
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
								const conn = settings?.connection;
								if (!conn) return;
								const type = String(conn.type ?? '');
								const uuid = String(conn.uuid ?? '');
								const id = String(conn.id ?? uuid);

								if (type === '802-11-wireless') {
									const wifiSec = settings?.['802-11-wireless'] ?? {};
									const ssid = decodeSsid(wifiSec.ssid) || id;
									const mode = String(wifiSec.mode ?? 'infrastructure');
									const activeConn = activeByUuid.get(uuid);

									if (mode === 'ap') {
										if (activeConn) {
											activeHotspotPath = activeConn.path;
											activeHotspotConnPath = cPath;
											activeHotspotSsid = ssid;
										}
										return;
									}
									if (ssid) {
										savedSsidSet.add(ssid);
										const tsSec = Number(conn.timestamp ?? 0);
										savedWifiList.push({
											id,
											ssid,
											uuid: uuid || undefined,
											autoConnect: conn.autoconnect !== false,
											lastUsedMs: Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : undefined,
											connectionPath: cPath
										});
									}
									return;
								}

								if (type === 'vpn' || type === 'wireguard') {
									const activeConn = activeByUuid.get(uuid) ?? null;
									const svcType = String(settings?.vpn?.['service-type'] ?? '');
									const ipAddr = activeConn
										? await readIpAddress(activeConn.ip4Config, activeConn.ip6Config)
										: '';
									nmVpns.push({
										entry: {
											id: uuid || id,
											name: id,
											kind: classifyVpnKind(type, svcType),
											active: activeConn !== null && activeConn.state === 2,
											connecting: activeConn !== null && activeConn.state === 1,
											ipAddress: ipAddr || undefined
										},
										connectionPath: cPath,
										activePath: activeConn?.path ?? null
									});
								}
							} catch {
								// ignore individual connection read errors
							}
						})
					);
				}
			} catch {
				// NM Settings unavailable
			}
			if (!this.#started) return;

			savedWifiList.sort((a, b) => (b.lastUsedMs ?? 0) - (a.lastUsedMs ?? 0) || a.ssid.localeCompare(b.ssid));
			this.#savedRecords = savedWifiList;
			this.#savedConnections = savedWifiList.map(({ connectionPath: _p, ...rest }) => rest);

			// Hotspot state
			this.#hotspotActivePath = activeHotspotPath;
			this.#hotspotActive = activeHotspotPath !== null;
			this.#hotspotSsid = activeHotspotSsid;
			if (activeHotspotConnPath && !this.#hotspotPassword) {
				this.#hotspotPassword = (await this.#readConnectionSecret(activeHotspotConnPath)) ?? undefined;
			} else if (!activeHotspotPath) {
				this.#hotspotPassword = undefined;
			}

			// Tailscale detection (optional, only re-queried when ActiveConnections changes or on explicit refresh)
			let tailscaleRecord = this.#cachedTailscaleRecord;
			if (this.#tailscaleDirty) {
				this.#tailscaleDirty = false;
				tailscaleRecord = await this.#queryTailscale();
				this.#cachedTailscaleRecord = tailscaleRecord;
			}
			if (tailscaleRecord) {
				nmVpns.push(tailscaleRecord);
			}
			nmVpns.sort(
				(a, b) =>
					Number(b.entry.active) - Number(a.entry.active) || a.entry.name.localeCompare(b.entry.name)
			);
			this.#vpnRecords = nmVpns;
			this.#vpns = nmVpns.map((r) => r.entry);

			// Ethernet devices
			const ethDevices = validDevices.filter((d) => d.deviceType === NM_DEVICE_TYPE_ETHERNET);
			const activeEth = ethDevices.find((d) => d.state === NM_DEVICE_STATE_ACTIVATED) ?? null;
			this.#ethAvailable = ethDevices.length > 0;
			this.#ethConnected = activeEth !== null;
			if (activeEth) {
				this.#ethInterface = activeEth.interfaceName;
				this.#ethMetered = activeEth.metered || globalMetered;
				const [ip, wiredProps] = await Promise.all([
					readIpAddress(activeEth.ip4Config, activeEth.ip6Config),
					getAllDbusProperties({
						bus: 'system',
						name: NM_BUS,
						path: activeEth.path,
						iface: NM_WIRED_IFACE
					}).catch(() => ({} as Record<string, any>))
				]);
				this.#ethIp = ip;
				const speed = Number(wiredProps.Speed ?? 0);
				this.#ethSpeedMbps = Number.isFinite(speed) && speed > 0 ? speed : 0;
			} else {
				this.#ethInterface = ethDevices[0]?.interfaceName ?? '';
				this.#ethIp = '';
				this.#ethSpeedMbps = 0;
				this.#ethMetered = false;
			}

			// Wi-Fi device
			const wifiDev = validDevices.find((d) => d.deviceType === NM_DEVICE_TYPE_WIFI) ?? null;
			this.#wifiDevicePath = wifiDev?.path ?? null;

			if (wifiDev) {
				const wifiActive = wifiDev.state === NM_DEVICE_STATE_ACTIVATED && !this.#hotspotActive;
				this.#wifiConnected = wifiActive;
				this.#wifiMetered = wifiActive ? wifiDev.metered || globalMetered : false;
				this.#wifiCaptivePortal = wifiActive && connectivity === NM_CONNECTIVITY_PORTAL;

				if (wifiActive) {
					this.#wifiIp = await readIpAddress(wifiDev.ip4Config, wifiDev.ip6Config);
				} else {
					this.#wifiIp = '';
				}

				try {
					const wifiProps = await getAllDbusProperties({
						bus: 'system',
						name: NM_BUS,
						path: wifiDev.path,
						iface: NM_WIFI_IFACE
					});
					const caps = Number(wifiProps.WirelessCapabilities ?? 0);
					this.#hotspotSupported = Boolean(caps & NM_WIFI_DEVICE_CAP_AP);

					const activeApPath = String(wifiProps.ActiveAccessPoint ?? '/');
					const bitrateKbps = Number(wifiProps.Bitrate ?? 0);
					this.#wifiBitrateMbps =
						wifiActive && Number.isFinite(bitrateKbps) && bitrateKbps > 0
							? Math.round(bitrateKbps / 1000)
							: 0;

					const apPaths: string[] = Array.isArray(wifiProps.AccessPoints)
						? wifiProps.AccessPoints.map(String)
						: [];

					const rawAps = await Promise.all(
						apPaths.slice(0, MAX_AP_SCAN_ENTRIES).map(async (apPath): Promise<InternalApRecord | null> => {
							try {
								const ap = await getAllDbusProperties({
									bus: 'system',
									name: NM_BUS,
									path: apPath,
									iface: NM_AP_IFACE
								});
								const ssid = decodeSsid(ap.Ssid);
								if (!ssid) return null;
								const freq = Number(ap.Frequency ?? 0);
								const sec = classifyApSecurity(
									Number(ap.Flags ?? 0),
									Number(ap.WpaFlags ?? 0),
									Number(ap.RsnFlags ?? 0)
								);
								const inUse = wifiActive && apPath === activeApPath;
								const rawSig = Number(ap.Strength ?? 0);
								return {
									ssid,
									bssid: String(ap.HwAddress ?? '').trim() || undefined,
									signal: Number.isFinite(rawSig) ? Math.max(0, Math.min(100, rawSig)) : 0,
									security: sec.label,
									securityType: sec.type,
									frequency: Number.isFinite(freq) && freq > 0 ? freq : undefined,
									band: wifiFrequencyToBand(freq),
									inUse,
									saved: inUse || savedSsidSet.has(ssid),
									apPath
								};
							} catch {
								return null;
							}
						})
					);

					const bySsid = new Map<string, InternalApRecord>();
					for (const ap of rawAps) {
						if (!ap) continue;
						const prev = bySsid.get(ap.ssid);
						if (!prev || ap.inUse || (!prev.inUse && ap.signal > prev.signal)) {
							bySsid.set(ap.ssid, ap);
						}
					}

					const sortedAps = [...bySsid.values()].sort(
						(a, b) =>
							Number(b.inUse) - Number(a.inUse) ||
							Number(b.saved) - Number(a.saved) ||
							b.signal - a.signal ||
							a.ssid.localeCompare(b.ssid)
					);

					this.#apRecords = sortedAps;
					this.#accessPoints = sortedAps.map(({ apPath: _p, ...rest }) => rest);

					const activeAp = sortedAps.find((a) => a.inUse);
					this.#syncActiveApSubscription(activeAp?.apPath ?? null);
					if (activeAp) {
						this.#wifiSsid = activeAp.ssid;
						this.#wifiSignal = activeAp.signal;
						this.#wifiSecurity = activeAp.security;
						this.#wifiBand = activeAp.band;
					} else if (wifiActive) {
						this.#wifiSsid = activeByPath.get(wifiDev.activeConn)?.id || 'Wi-Fi';
					} else {
						this.#wifiSsid = '';
						this.#wifiSignal = 0;
						this.#wifiSecurity = '';
						this.#wifiBand = '';
					}
				} catch {
					// Wi-Fi properties unavailable
				}
			} else {
				this.#syncActiveApSubscription(null);
				this.#hotspotSupported = false;
				this.#wifiConnected = false;
				this.#wifiSsid = '';
				this.#wifiSignal = 0;
				this.#wifiSecurity = '';
				this.#wifiBand = '';
				this.#wifiIp = '';
				this.#wifiBitrateMbps = 0;
				this.#wifiMetered = false;
				this.#wifiCaptivePortal = false;
				this.#apRecords = [];
				this.#accessPoints = [];
			}

			// Optional WWAN refresh
			const wwanDev = validDevices.find((d) => d.deviceType === NM_DEVICE_TYPE_MODEM) ?? null;
			if (this.#modemManagerActive || wwanDev) {
				await this.#refreshWwan(wwanEnabled, wwanDev?.state === NM_DEVICE_STATE_ACTIVATED);
			}

			// Compute primary transport kind & online status
			if (this.#ethConnected) {
				this.#primaryKind = 'ethernet';
			} else if (this.#wifiConnected) {
				this.#primaryKind = 'wifi';
			} else if (this.#wwanState?.connected) {
				this.#primaryKind = 'wwan';
			} else {
				this.#primaryKind = 'disconnected';
			}
			this.#online = nmState >= NM_STATE_CONNECTED_SITE || this.#primaryKind !== 'disconnected';
		} catch {
			// NetworkManager unreachable
		}
	}

	async #refreshWwan(nmWwanEnabled?: boolean, nmWwanConnected?: boolean): Promise<void> {
		if (!this.#modemManagerActive) return;
		try {
			const managed = await callDbusMethod<Record<string, Record<string, Record<string, any>>>>({
				bus: 'system',
				name: MM_BUS,
				path: MM_PATH,
				iface: OBJECT_MANAGER_IFACE,
				method: 'GetManagedObjects',
				timeoutMs: 2000
			});
			if (!this.#started) return;
			if (!managed || typeof managed !== 'object') {
				this.#wwanState = null;
				return;
			}

			for (const [objPath, ifaces] of Object.entries(managed)) {
				const modem = ifaces?.[MM_MODEM_IFACE];
				if (!modem) continue;
				const gpp = ifaces?.[MM_3GPP_IFACE] ?? {};
				const state = Number(modem.State ?? 0);
				// MM_MODEM_STATE_ENABLED = 6, REGISTERED = 8, CONNECTING = 10, CONNECTED = 11
				const sigQuality = Array.isArray(modem.SignalQuality) ? Number(modem.SignalQuality[0] ?? 0) : 0;
				const accessTech = Number(modem.AccessTechnologies ?? 0);
				const carrier = String(gpp.OperatorName ?? '').trim();
				this.#wwanState = {
					modemPath: objPath,
					available: true,
					enabled: nmWwanEnabled ?? state >= 6,
					connected: nmWwanConnected ?? state === 11,
					carrier,
					signal: Math.max(0, Math.min(100, Number.isFinite(sigQuality) ? sigQuality : 0)),
					tech: decodeModemAccessTech(accessTech)
				};
				return;
			}
			this.#wwanState = null;
		} catch {
			this.#wwanState = null;
		}
	}

	async #queryTailscale(): Promise<InternalVpnRecord | null> {
		if (!this.#tailscaleChecked) {
			this.#tailscaleChecked = true;
			this.#tailscaleBin = findProgramInPathSync('tailscale');
		}
		if (!this.#tailscaleBin) return null;

		try {
			const res = await exec([this.#tailscaleBin, 'status', '--json']);
			if (!res.ok) return null;
			const data = JSON.parse(res.stdout);
			const backendState = String(data?.BackendState ?? '');
			if (!backendState || backendState === 'NoState') return null;
			const active = backendState === 'Running';
			const connecting = backendState === 'Starting';
			const ips: unknown[] = Array.isArray(data?.Self?.TailscaleIPs) ? data.Self.TailscaleIPs : [];
			const ipAddress = typeof ips[0] === 'string' ? ips[0] : undefined;
			return {
				entry: {
					id: 'tailscale',
					name: 'Tailscale',
					kind: 'tailscale',
					active,
					connecting,
					ipAddress
				},
				connectionPath: null,
				activePath: null
			};
		} catch {
			return null;
		}
	}

	async #setWifiEnabled(enabled: boolean): Promise<void> {
		const prev = this.#wifiEnabled;
		this.#wifiEnabled = enabled;
		if (enabled && this.#airplaneMode) {
			this.#airplaneMode = false;
		}
		try {
			await setDbusProperty(
				{ bus: 'system', name: NM_BUS, path: NM_PATH, iface: NM_IFACE },
				'WirelessEnabled',
				'b',
				enabled
			);
			this.#scheduleRefresh(400);
		} catch (err) {
			this.#wifiEnabled = prev;
			throw err;
		}
	}

	async #setWwanEnabled(enabled: boolean): Promise<void> {
		await setDbusProperty(
			{ bus: 'system', name: NM_BUS, path: NM_PATH, iface: NM_IFACE },
			'WwanEnabled',
			'b',
			enabled
		);
		if (this.#wwanState?.modemPath) {
			await callDbusMethod({
				bus: 'system',
				name: MM_BUS,
				path: this.#wwanState.modemPath,
				iface: MM_MODEM_IFACE,
				method: 'Enable',
				signature: '(b)',
				args: [enabled],
				timeoutMs: 4000
			}).catch(() => {});
		}
		this.#scheduleRefresh(400);
	}

	async #scanWifi(): Promise<void> {
		if (!this.#wifiDevicePath) await this.#refresh();
		const devPath = this.#wifiDevicePath;
		if (!devPath) return;

		this.#wifiScanning = true;
		if (this.#scanTimer !== null) {
			clearTimeout(this.#scanTimer);
			this.#scanTimer = null;
		}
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
			// Ignore NM scan rate-limiting errors
		} finally {
			if (!this.#started) {
				this.#wifiScanning = false;
			} else {
				this.#scanTimer = setTimeout(() => {
					this.#scanTimer = null;
					this.#wifiScanning = false;
					if (this.#started) void this.#refresh();
				}, 1400);
			}
		}
	}

	async #findSavedConnection(ssidOrId: string): Promise<InternalSavedWifi | null> {
		const hit = this.#savedRecords.find(
			(s) => s.ssid === ssidOrId || s.id === ssidOrId || s.uuid === ssidOrId
		);
		if (hit) return hit;

		await this.#refresh();
		return (
			this.#savedRecords.find(
				(s) => s.ssid === ssidOrId || s.id === ssidOrId || s.uuid === ssidOrId
			) ?? null
		);
	}

	async #connectWifi(ssid: string, opts?: WifiConnectOptions): Promise<void> {
		if (!ssid) return;
		if (!this.#wifiDevicePath) await this.#refresh();
		const devPath = this.#wifiDevicePath;
		if (!devPath) {
			throw new Error('No Wi-Fi adapter available');
		}

		const matchingAp = opts?.hidden ? undefined : this.#apRecords.find((a) => a.ssid === ssid);
		const apPath = matchingAp?.apPath ?? '/';

		// Reuse existing saved profile when caller did not supply new credentials or hidden override
		const hasExplicitAuth = Boolean(opts?.password || opts?.identity || opts?.security || opts?.hidden);
		if (!hasExplicitAuth) {
			const saved = await this.#findSavedConnection(ssid);
			if (saved) {
				await callDbusMethod({
					bus: 'system',
					name: NM_BUS,
					path: NM_PATH,
					iface: NM_IFACE,
					method: 'ActivateConnection',
					signature: '(ooo)',
					args: [saved.connectionPath, devPath, apPath],
					timeoutMs: 12000
				});
				this.#scheduleRefresh(700);
				return;
			}
		}

		const security: WifiSecurityType =
			opts?.security ??
			(opts?.identity ? 'wpa-eap' : matchingAp?.securityType ?? (opts?.password ? 'wpa-psk' : 'open'));

		const wifiSection: Record<string, any> = {
			ssid: packVariant('ay', encodeUtf8Bytes(ssid)),
			mode: packVariant('s', 'infrastructure')
		};
		if (opts?.hidden) {
			wifiSection.hidden = packVariant('b', true);
		}

		const connSettings: Record<string, Record<string, any>> = {
			connection: {
				id: packVariant('s', ssid),
				type: packVariant('s', '802-11-wireless'),
				autoconnect: packVariant('b', true)
			},
			'802-11-wireless': wifiSection
		};

		if (security === 'wep') {
			const wepKey = opts?.password ?? '';
			if (!isValidWepKey(wepKey)) {
				throw new Error('WEP key must be 5 or 13 ASCII characters (or 10 / 26 hex digits)');
			}
			connSettings['802-11-wireless-security'] = {
				'key-mgmt': packVariant('s', 'none'),
				'wep-key-type': packVariant('u', 1),
				'wep-key0': packVariant('s', wepKey)
			};
		} else if (security === 'wpa-psk' || security === 'sae') {
			const psk = opts?.password ?? '';
			const isRawHexPsk = psk.length === 64 && /^[0-9a-fA-F]+$/.test(psk);
			if (!isRawHexPsk && (psk.length < 8 || psk.length > 63)) {
				throw new Error('Wi-Fi passphrase must be 8–63 characters');
			}
			connSettings['802-11-wireless-security'] = {
				'key-mgmt': packVariant('s', security === 'sae' ? 'sae' : 'wpa-psk'),
				psk: packVariant('s', psk)
			};
		} else if (security === 'wpa-eap') {
			connSettings['802-11-wireless-security'] = {
				'key-mgmt': packVariant('s', 'wpa-eap')
			};
			const method = opts?.eapMethod ?? 'peap';
			const eapSection: Record<string, any> = {
				eap: packVariant('as', [method]),
				identity: packVariant('s', opts?.identity?.trim() ?? '')
			};
			if (method === 'peap' || method === 'ttls') {
				eapSection['phase2-auth'] = packVariant(
					's',
					opts?.phase2Auth ?? (method === 'ttls' ? 'pap' : 'mschapv2')
				);
				if (opts?.password) {
					eapSection.password = packVariant('s', opts.password);
				}
				if (opts?.anonymousIdentity?.trim()) {
					eapSection['anonymous-identity'] = packVariant('s', opts.anonymousIdentity.trim());
				}
			} else if (method === 'tls') {
				if (opts?.clientCertPath?.trim()) {
					eapSection['client-cert'] = packVariant('ay', encodeNmFilePathBytes(opts.clientCertPath));
				}
				if (opts?.privateKeyPath?.trim()) {
					eapSection['private-key'] = packVariant('ay', encodeNmFilePathBytes(opts.privateKeyPath));
				}
				if (opts?.privateKeyPassword) {
					eapSection['private-key-password'] = packVariant('s', opts.privateKeyPassword);
				}
			} else if (method === 'pwd') {
				if (opts?.password) {
					eapSection.password = packVariant('s', opts.password);
				}
			}
			if (opts?.caCertPath?.trim()) {
				eapSection['ca-cert'] = packVariant('ay', encodeNmFilePathBytes(opts.caCertPath));
			}
			if (opts?.domainSuffixMatch?.trim()) {
				eapSection['domain-suffix-match'] = packVariant('s', opts.domainSuffixMatch.trim());
			}
			connSettings['802-1x'] = eapSection;
		}

		await callDbusMethod({
			bus: 'system',
			name: NM_BUS,
			path: NM_PATH,
			iface: NM_IFACE,
			method: 'AddAndActivateConnection',
			signature: '(a{sa{sv}}oo)',
			args: [connSettings, devPath, apPath],
			timeoutMs: 15000
		});
		this.#scheduleRefresh(800);
	}

	async #disconnectWifi(): Promise<void> {
		if (!this.#wifiDevicePath) return;
		await callDbusMethod({
			bus: 'system',
			name: NM_BUS,
			path: this.#wifiDevicePath,
			iface: NM_DEVICE_IFACE,
			method: 'Disconnect',
			timeoutMs: 4000
		});
		this.#scheduleRefresh(400);
	}

	async #forgetWifi(ssidOrId: string): Promise<void> {
		const saved = await this.#findSavedConnection(ssidOrId);
		if (!saved) return;
		await callDbusMethod({
			bus: 'system',
			name: NM_BUS,
			path: saved.connectionPath,
			iface: NM_CONN_IFACE,
			method: 'Delete',
			timeoutMs: 4000
		});
		this.#scheduleRefresh(400);
	}

	async #readConnectionSecret(connectionPath: string): Promise<string | null> {
		try {
			const secrets = await callDbusMethod<Record<string, Record<string, any>>>({
				bus: 'system',
				name: NM_BUS,
				path: connectionPath,
				iface: NM_CONN_IFACE,
				method: 'GetSecrets',
				signature: '(s)',
				args: ['802-11-wireless-security'],
				timeoutMs: 4000
			});
			const sec = secrets?.['802-11-wireless-security'];
			const psk = sec?.psk ?? sec?.['wep-key0'];
			if (typeof psk === 'string' && psk.length > 0) return psk;
		} catch {
			// May be 802.1X or open network without wireless-security secrets
		}

		try {
			const eapSecrets = await callDbusMethod<Record<string, Record<string, any>>>({
				bus: 'system',
				name: NM_BUS,
				path: connectionPath,
				iface: NM_CONN_IFACE,
				method: 'GetSecrets',
				signature: '(s)',
				args: ['802-1x'],
				timeoutMs: 3000
			});
			const pw = eapSecrets?.['802-1x']?.password;
			if (typeof pw === 'string' && pw.length > 0) return pw;
		} catch {
			// ignore
		}

		return null;
	}

	async #getWifiPassword(ssidOrId: string): Promise<string | null> {
		if (!ssidOrId) return null;
		const saved = await this.#findSavedConnection(ssidOrId);
		if (!saved) return null;
		return this.#readConnectionSecret(saved.connectionPath);
	}

	async #startHotspot(ssid?: string, password?: string): Promise<void> {
		if (this.#hotspotBusy) return;
		if (!this.#wifiDevicePath) await this.#refresh();
		const devPath = this.#wifiDevicePath;
		if (!devPath) throw new Error('No Wi-Fi adapter available for hotspot');

		this.#hotspotBusy = true;
		try {
			if (!this.#wifiEnabled) {
				await this.#setWifiEnabled(true);
			}
			const targetSsid = (ssid ?? '').trim() || getDefaultHotspotSsid();
			const targetPassword = (password ?? '').trim() || generateHotspotPassword();

			const connSettings: Record<string, Record<string, any>> = {
				connection: {
					id: packVariant('s', 'Hotspot'),
					type: packVariant('s', '802-11-wireless'),
					autoconnect: packVariant('b', false)
				},
				'802-11-wireless': {
					ssid: packVariant('ay', encodeUtf8Bytes(targetSsid)),
					mode: packVariant('s', 'ap'),
					band: packVariant('s', 'bg')
				},
				'802-11-wireless-security': {
					'key-mgmt': packVariant('s', 'wpa-psk'),
					proto: packVariant('as', ['rsn']),
					pairwise: packVariant('as', ['ccmp']),
					group: packVariant('as', ['ccmp']),
					psk: packVariant('s', targetPassword)
				},
				ipv4: {
					method: packVariant('s', 'shared')
				},
				ipv6: {
					method: packVariant('s', 'ignore')
				}
			};

			const result = await callDbusMethod<[string, string]>({
				bus: 'system',
				name: NM_BUS,
				path: NM_PATH,
				iface: NM_IFACE,
				method: 'AddAndActivateConnection',
				signature: '(a{sa{sv}}oo)',
				args: [connSettings, devPath, '/'],
				timeoutMs: 12000
			});

			this.#hotspotActive = true;
			this.#hotspotSsid = targetSsid;
			this.#hotspotPassword = targetPassword;
			if (Array.isArray(result) && typeof result[1] === 'string') {
				this.#hotspotActivePath = result[1];
			}
			this.#scheduleRefresh(500);
		} finally {
			this.#hotspotBusy = false;
		}
	}

	async #stopHotspot(): Promise<void> {
		if (this.#hotspotBusy) return;
		this.#hotspotBusy = true;
		try {
			if (this.#hotspotActivePath) {
				await callDbusMethod({
					bus: 'system',
					name: NM_BUS,
					path: NM_PATH,
					iface: NM_IFACE,
					method: 'DeactivateConnection',
					signature: '(o)',
					args: [this.#hotspotActivePath],
					timeoutMs: 6000
				});
			}
			this.#hotspotActive = false;
			this.#hotspotActivePath = null;
			this.#hotspotSsid = undefined;
			this.#hotspotPassword = undefined;
			this.#scheduleRefresh(400);
		} finally {
			this.#hotspotBusy = false;
		}
	}

	async #toggleHotspot(): Promise<void> {
		if (this.#hotspotActive) {
			await this.#stopHotspot();
		} else {
			await this.#startHotspot();
		}
	}

	async toggleVpn(id: string): Promise<void> {
		const rec = this.#vpnRecords.find((r) => r.entry.id === id || r.entry.name === id);
		if (!rec) return;

		if (rec.entry.kind === 'tailscale' && this.#tailscaleBin) {
			const res = await exec([this.#tailscaleBin, rec.entry.active ? 'down' : 'up']);
			if (!res.ok) {
				throw new Error((res.stderr || res.stdout || 'Tailscale toggle failed').trim());
			}
			this.#scheduleRefresh(300, true);
			return;
		}

		if (rec.entry.active && rec.activePath) {
			await callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: NM_PATH,
				iface: NM_IFACE,
				method: 'DeactivateConnection',
				signature: '(o)',
				args: [rec.activePath],
				timeoutMs: 6000
			});
		} else if (!rec.entry.active && rec.connectionPath) {
			await callDbusMethod({
				bus: 'system',
				name: NM_BUS,
				path: NM_PATH,
				iface: NM_IFACE,
				method: 'ActivateConnection',
				signature: '(ooo)',
				args: [rec.connectionPath, '/', '/'],
				timeoutMs: 12000
			});
		}
		this.#scheduleRefresh(500);
	}

	async disconnectAllVpns(): Promise<void> {
		const active = this.#vpnRecords.filter((r) => r.entry.active);
		await Promise.all(active.map((r) => this.toggleVpn(r.entry.id).catch(() => {})));
	}

	async setAirplaneMode(enabled: boolean): Promise<void> {
		const bt = this.#ctx.useOptional<BluetoothContract>('bluetooth');

		if (enabled) {
			// Save prior radio states BEFORE turning radios off (only overwrite if not already in Airplane Mode)
			if (!this.#airplaneMode || !this.#airplaneSnapshot) {
				this.#airplaneSnapshot = {
					wifiWasEnabled: this.#wifiEnabled,
					btWasEnabled: Boolean(bt?.powered),
					wwanWasEnabled: Boolean(this.#wwanState?.enabled)
				};
			}
			this.#airplaneMode = true;

			const ops: Promise<unknown>[] = [];
			if (this.#wifiEnabled) {
				ops.push(this.#setWifiEnabled(false).catch(() => {}));
			}
			if (bt?.available && bt.powered) {
				ops.push(bt.setPowered(false).catch(() => {}));
			}
			if (this.#wwanState?.available && this.#wwanState.enabled) {
				ops.push(this.#setWwanEnabled(false).catch(() => {}));
			}
			await Promise.all(ops);
			this.#ctx.emit('network:airplane-mode', { enabled: true });
		} else {
			const snap = this.#airplaneSnapshot ?? {
				wifiWasEnabled: true,
				btWasEnabled: false,
				wwanWasEnabled: false
			};
			this.#airplaneMode = false;
			this.#airplaneSnapshot = null;

			const ops: Promise<unknown>[] = [];
			if (snap.wifiWasEnabled) {
				ops.push(this.#setWifiEnabled(true).catch(() => {}));
			}
			if (snap.btWasEnabled && bt?.available) {
				ops.push(bt.setPowered(true).catch(() => {}));
			}
			if (snap.wwanWasEnabled && this.#wwanState?.available) {
				ops.push(this.#setWwanEnabled(true).catch(() => {}));
			}
			await Promise.all(ops);
			this.#ctx.emit('network:airplane-mode', { enabled: false });
		}
	}
}

export const nmModule: ModuleBehavior = {
	probe: () => hasSystemDbusService(NM_BUS),
	async start(ctx: ModuleContext) {
		const instance = new NmNetworkProvider(ctx);
		ctx.provide<NetworkContract>('network', instance);
		await instance.start();
		const emitAirplane = ctx.register?.('toast', {
			id: 'airplane-mode',
			kind: 'info',
			label: 'Airplane Mode',
			icon: 'airplanemode_active',
			durationMs: 1800,
			singleton: true
		});
		let prevAirplane: boolean | null = null;
		const stopOsd = $effect.root(() => {
			$effect(() => {
				const ap = instance.airplaneMode;
				if (prevAirplane !== null && prevAirplane !== ap) {
					emitAirplane?.({
						icon: ap ? 'airplanemode_active' : 'airplanemode_inactive',
						displayText: ap ? 'Airplane Mode On' : 'Airplane Mode Off',
						muted: !ap
					});
				}
				prevAirplane = ap;
			});
		});
		return () => {
			stopOsd();
			return instance.stop();
		};
	}
};

export default nmModule;
