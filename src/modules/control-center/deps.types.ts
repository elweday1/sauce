/** Local self-contained capability interfaces consumed by `control-center` (zero cross-module or host domain coupling). */



import type { Unsubscribe } from '#host/types';



// Capability: audio

export interface AudioPortInfo {
	readonly name: string;
	readonly description: string;
	readonly available: boolean;
}

export interface AudioCardProfile {
	readonly name: string;
	readonly description: string;
	readonly available: boolean;
}

export interface AudioBluetoothCodec {
	readonly name: string;
	readonly description: string;
}

export interface AudioCardInfo {
	readonly index: number;
	readonly name: string;
	readonly description: string;
	readonly activeProfile: string | null;
	readonly isBluetooth?: boolean;
	readonly profiles: AudioCardProfile[];
}

export interface AudioEndpoint {
	readonly id: number | string;
	readonly name: string;
	readonly nodeName?: string;
	readonly cardIndex?: number;
	readonly activePort?: string | null;
	readonly ports?: AudioPortInfo[];
	readonly isDefault: boolean;
	readonly volume: number;
	readonly muted: boolean;
	readonly isBluetooth?: boolean;
	readonly formFactor?: string;
	readonly icon?: string;
	readonly categoryLabel?: string;
}

export interface AudioStreamInfo {
	readonly id: number | string;
	readonly name: string;
	readonly mediaName?: string;
	readonly appId?: string;
	readonly iconName?: string | null;
	readonly endpointId?: number | string;
	readonly volume: number;
	readonly muted: boolean;
	readonly active: boolean;
	readonly isMonitor?: boolean;
}

export interface AudioPrivacyApp {
	readonly name: string;
	readonly appId?: string;
	readonly iconName?: string | null;
	readonly kind: 'mic' | 'camera' | 'screen';
}

export interface AudioPrivacyState {
	readonly micActive: boolean;
	readonly cameraActive: boolean;
	readonly cameraBlocked?: boolean;
	readonly cameraCanBlock?: boolean;
	readonly cameraCanKill?: boolean;
	readonly screenShareActive: boolean;
	readonly screenBlocked?: boolean;
	readonly screenCanBlock?: boolean;
	readonly apps: AudioPrivacyApp[];
}

export interface AudioContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly cards: AudioCardInfo[];
	readonly sinks: AudioEndpoint[];
	readonly sources: AudioEndpoint[];
	readonly streams: AudioStreamInfo[];
	readonly recorders: AudioStreamInfo[];
	readonly defaultSink: AudioEndpoint | null;
	readonly defaultSource: AudioEndpoint | null;
	readonly volume: number;
	readonly muted: boolean;
	readonly micVolume: number;
	readonly micMuted: boolean;
	readonly monoAudio: boolean;
	readonly overdriveEnabled: boolean;
	readonly nativeHelperAvailable?: boolean;
	readonly btCodecs?: Record<string, AudioBluetoothCodec[]>;
	readonly btActiveCodec?: Record<string, string | null>;
	readonly micLevel?: number;
	readonly noiseSuppressionAvailable?: boolean;
	readonly noiseSuppression?: boolean;
	readonly privacy: AudioPrivacyState;
	setVolume(percent: number): Promise<void>;
	adjustVolume(deltaPercent: number): Promise<void>;
	toggleMute(): Promise<void>;
	setDefaultSink(sinkId: number | string): Promise<void>;
	setMicVolume(percent: number): Promise<void>;
	toggleMicMute(): Promise<void>;
	setDefaultSource(sourceId: number | string): Promise<void>;
	setStreamVolume(streamId: number | string, percent: number): Promise<void>;
	toggleStreamMute(streamId: number | string): Promise<void>;
	moveStream(streamId: number | string, sinkId: number | string): Promise<void>;
	setRecorderVolume(recorderId: number | string, percent: number): Promise<void>;
	toggleRecorderMute(recorderId: number | string): Promise<void>;
	moveRecorder(recorderId: number | string, sourceId: number | string): Promise<void>;
	setCardProfile(cardIndex: number, profileName: string): Promise<void>;
	setSinkPort(sinkId: number | string, portName: string): Promise<void>;
	setSourcePort(sourceId: number | string, portName: string): Promise<void>;
	setMonoAudio(enabled: boolean): Promise<void>;
	setOverdrive(enabled: boolean): Promise<void>;
	listBluetoothCodecs?(cardName: string): Promise<void>;
	setBluetoothCodec?(cardName: string, codec: string): Promise<void>;
	setMicMeterActive?(active: boolean): void;
	setNoiseSuppression?(enabled: boolean): Promise<void>;
	setCameraBlocked?(blocked: boolean): Promise<void>;
	toggleCameraBlock?(): Promise<void>;
	killCameraShare?(): Promise<void>;
	setScreenBlocked?(blocked: boolean): Promise<void>;
	toggleScreenBlock?(): Promise<void>;
}

// Capability: battery

export interface PeripheralBatteryInfo {
	readonly id: string;
	readonly name: string;
	readonly percent: number;
	readonly charging?: boolean;
	readonly icon?: string;
	readonly kind?: string;
	readonly address?: string;
}

export interface BatteryHistoryPoint {
	readonly timestampMs: number;
	readonly percent: number;
	readonly charging?: boolean;
	readonly powerWatts?: number;
}

export interface SleepInhibitor {
	readonly app: string;
	readonly reason: string;
	readonly what: string;
	readonly pid?: number;
	readonly mode?: 'block' | 'delay';
}

export interface EnergyCulprit {
	readonly pid: number;
	readonly name: string;
	readonly appId?: string;
	readonly cpuPercent: number;
	readonly wakeupsPerSec: number;
	readonly energyImpact: number;
}

export interface BatteryContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly present: boolean;
	readonly percent: number;
	readonly charging: boolean;
	readonly pluggedIn: boolean;
	readonly powerWatts: number;
	readonly timeToEmptySec: number | null;
	readonly timeToFullSec: number | null;
	readonly healthPercent: number | null;
	readonly cycleCount: number | null;
	readonly peripherals: PeripheralBatteryInfo[];
	readonly history: BatteryHistoryPoint[];
	readonly sleepInhibitors: SleepInhibitor[];
	readonly energyCulprits: EnergyCulprit[];
	refreshHistory?(): Promise<void>;
	refreshEnergyCulprits?(): Promise<void>;
}

// Capability: bluetooth

export type BluetoothPairingKind =
	| 'pin'
	| 'display-passkey'
	| 'request-passkey'
	| 'confirm'
	| 'authorize';

export interface BluetoothPairingRequest {
	readonly id: string;
	readonly deviceAddress: string;
	readonly deviceName: string;
	readonly kind: BluetoothPairingKind;
	readonly passkey?: string;
	readonly enteredDigits?: number;
	readonly message?: string;
}

export interface BluetoothAdapterInfo {
	readonly path: string;
	readonly id: string;
	readonly name: string;
	readonly address: string;
	readonly powered: boolean;
	readonly discoverable: boolean;
	readonly discovering: boolean;
}

export interface BluetoothDeviceInfo {
	readonly address: string;
	readonly name: string;
	readonly icon?: string;
	readonly paired: boolean;
	readonly trusted: boolean;
	readonly blocked?: boolean;
	readonly connected: boolean;
	readonly batteryPercent: number | null;
	readonly rssi: number | null;
	readonly profiles?: string[];
	readonly adapterPath?: string;
}

export interface BluetoothContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly available: boolean;
	readonly powered: boolean;
	readonly discoverable?: boolean;
	readonly discovering: boolean;
	readonly adapters?: BluetoothAdapterInfo[];
	readonly selectedAdapter?: BluetoothAdapterInfo | null;
	readonly selectedAdapterPath?: string | null;
	readonly devices: BluetoothDeviceInfo[];
	readonly pendingPairing: BluetoothPairingRequest | null;
	selectAdapter?(pathOrId: string): void | Promise<void>;
	setPowered(powered: boolean): Promise<void>;
	setDiscoverable?(discoverable: boolean): Promise<void>;
	startDiscovery(): Promise<void>;
	stopDiscovery(): Promise<void>;
	connect(address: string): Promise<void>;
	disconnect(address: string): Promise<void>;
	pair(address: string): Promise<void>;
	remove(address: string): Promise<void>;
	setTrusted?(address: string, trusted: boolean): Promise<void>;
	setBlocked?(address: string, blocked: boolean): Promise<void>;
	respondToPairing?(accept: boolean, pin?: string): Promise<void>;
}

// Capability: compositor

export type WorkspaceId = number | string;

export type WindowId = number | string;

export type OutputTransform =
	| 'normal'
	| '90'
	| '180'
	| '270'
	| 'flipped'
	| 'flipped-90'
	| 'flipped-180'
	| 'flipped-270';

export interface OutputMode {
	readonly width: number;
	readonly height: number;
	readonly refreshHz: number;
	readonly preferred: boolean;
	readonly current: boolean;
}

export interface OutputInfo {
	readonly name: string;
	readonly make: string;
	readonly model: string;
	readonly serial: string;
	readonly edidKey: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly scale: number;
	readonly refreshHz: number;
	readonly transform: OutputTransform;
	readonly vrrSupported: boolean;
	readonly vrrEnabled: boolean;
	readonly focused: boolean;
	readonly enabled: boolean;
	readonly modes: OutputMode[];
}

export interface WorkspaceInfo {
	readonly id: WorkspaceId;
	readonly idx: number;
	readonly name: string | null;
	readonly output: string | null;
	readonly active: boolean;
	readonly focused: boolean;
	readonly urgent: boolean;
	readonly windowCount: number;
}

export interface WindowInfo {
	readonly id: WindowId;
	readonly title: string;
	readonly appId: string;
	readonly workspaceId: WorkspaceId | null;
	readonly output: string | null;
	readonly focused: boolean;
	readonly floating: boolean;
	readonly fullscreen: boolean;
	readonly urgent: boolean;
	readonly pid?: number;
}

export interface CastSessionInfo {
	readonly streamId: number;
	readonly sessionId?: number;
	readonly kind: 'window' | 'output' | 'nothing';
	readonly targetId: WindowId | null;
	readonly output: string | null;
	readonly isActive: boolean;
	readonly isDynamicTarget: boolean;
	readonly pid?: number;
}

export interface KeybindEntry {
	readonly combo: string;
	readonly action: string;
	readonly description?: string;
	readonly category: string;
	readonly allowWhenLocked?: boolean;
}

export interface CompositorOverviewFacet {
	readonly isOpen: boolean;
	toggle(): Promise<void>;
	open(): Promise<void>;
	close(): Promise<void>;
}

export interface CompositorKeyboardLayoutsFacet {
	readonly names: string[];
	readonly currentIdx: number;
	readonly currentName: string;
	switchNext(): Promise<void>;
	switchTo(idx: number): Promise<void>;
}

export interface CompositorOutputConfigFacet {
	setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void>;
	setScale(output: string, scale: number): Promise<void>;
	setTransform(output: string, transform: OutputTransform): Promise<void>;
	setVrr(output: string, enabled: boolean, onDemand?: boolean): Promise<void>;
	setPosition(output: string, x: number, y: number): Promise<void>;
	setEnabled(output: string, enabled: boolean): Promise<void>;
}

export interface CompositorScreencastFacet {
	readonly casts: CastSessionInfo[];
	setDynamicCastWindow(id?: WindowId): Promise<void>;
	setDynamicCastOutput(name?: string): Promise<void>;
	clearDynamicCast(): Promise<void>;
	stopCast?(sessionId: number): Promise<void>;
}

export interface CompositorColorPickerFacet {
	pickColor(): Promise<string | null>;
}

export interface CompositorWindowCaptureFacet {
	pickWindow(): Promise<string | null>;
	screenshotWindow(windowId: string, path: string): Promise<boolean>;
}

export interface CompositorKeybindsFacet {
	listKeybinds(): Promise<KeybindEntry[]>;
}

export interface CompositorSessionFacet {
	quit(): Promise<void>;
}

export interface CompositorContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly outputs: OutputInfo[];
	readonly workspaces: WorkspaceInfo[];
	readonly windows: WindowInfo[];
	readonly focusedOutput: OutputInfo | null;
	readonly focusedWindow: WindowInfo | null;
	readonly isFullscreen: boolean;
	readonly touchpadEnabled?: boolean;
	readonly overview?: CompositorOverviewFacet;
	readonly keyboardLayouts?: CompositorKeyboardLayoutsFacet;
	readonly outputConfig?: CompositorOutputConfigFacet;
	readonly screencast?: CompositorScreencastFacet;
	readonly colorPicker?: CompositorColorPickerFacet;
	readonly windowCapture?: CompositorWindowCaptureFacet;
	readonly keybinds?: CompositorKeybindsFacet;
	readonly session?: CompositorSessionFacet;
	hasMaximizedOn?(output: string): boolean;
	hasMaximizedOrTiledOn(output: string): boolean;
	focusWorkspace(idOrIdx: WorkspaceId): Promise<void>;
	focusWindow(id: WindowId): Promise<void>;
	closeWindow(id: WindowId): Promise<void>;
	moveWindowToWorkspace(windowId: WindowId, workspaceIdOrIdx: WorkspaceId): Promise<void>;
	toggleWindowFloating(id?: WindowId): Promise<void>;
	toggleWindowFullscreen(id?: WindowId): Promise<void>;
	setOutputsPower(on: boolean): Promise<void>;
}

// Capability: input-mode

export type DeviceOrientation = 'normal' | 'left-up' | 'right-up' | 'bottom-up';

export interface InputModeContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly tabletMode: boolean;
	readonly hasTouch: boolean;
	readonly hasStylus: boolean;
	readonly touchpadEnabled?: boolean;
	readonly orientation: DeviceOrientation;
	readonly autoRotate: boolean;
	readonly ambientLux: number | null;
	readonly oskVisible: boolean;
	readonly oskAvailable: boolean;
	readonly oskBackend: string | null;
	hasAccelerometer?: boolean;
	setAutoRotate?(enabled: boolean): Promise<void>;
	showOsk?(): Promise<void>;
	hideOsk?(): Promise<void>;
	toggleOsk?(): Promise<void>;
}

// Capability: network

export type NetworkPrimaryKind = 'ethernet' | 'wifi' | 'wwan' | 'disconnected';

export type WifiSecurityType = 'open' | 'wep' | 'wpa-psk' | 'sae' | 'wpa-eap';

export type WifiEapMethod = 'peap' | 'ttls' | 'tls' | 'pwd';

export type WifiPhase2Auth = 'mschapv2' | 'pap';

export type WifiBand = '6 GHz' | '5 GHz' | '2.4 GHz' | '';

export type VpnKind = 'wireguard' | 'openvpn' | 'ipsec' | 'tailscale' | 'other';

export interface WifiAccessPoint {
	readonly ssid: string;
	readonly bssid?: string;
	signal: number;
	readonly security: string;
	readonly securityType: WifiSecurityType;
	readonly frequency?: number;
	readonly band: WifiBand;
	readonly inUse: boolean;
	readonly saved: boolean;
}

export interface SavedWifiConnection {
	readonly id: string;
	readonly ssid: string;
	readonly uuid?: string;
	readonly autoConnect: boolean;
	readonly lastUsedMs?: number;
}

export interface WifiConnectOptions {
	readonly password?: string;
	readonly identity?: string;
	readonly security?: WifiSecurityType;
	readonly hidden?: boolean;
	readonly eapMethod?: WifiEapMethod;
	readonly phase2Auth?: WifiPhase2Auth;
	readonly anonymousIdentity?: string;
	readonly caCertPath?: string;
	readonly domainSuffixMatch?: string;
	readonly clientCertPath?: string;
	readonly privateKeyPath?: string;
	readonly privateKeyPassword?: string;
}

export interface NetworkSecretRequest {
	readonly id: string;
	readonly connectionId: string;
	readonly connectionType: string;
	readonly connectionPath: string;
	readonly settingName: string;
	readonly secretKey: string;
	readonly hints: string[];
	readonly isVpn: boolean;
}

export interface WifiHotspotState {
	readonly supported: boolean;
	readonly active: boolean;
	readonly busy: boolean;
	readonly ssid?: string;
	readonly password?: string;
	toggle(): Promise<void>;
	start(ssid?: string, password?: string): Promise<void>;
	stop(): Promise<void>;
}

export interface WifiFacet {
	readonly enabled: boolean;
	readonly scanning: boolean;
	readonly connected: boolean;
	readonly ssid: string;
	readonly signal: number;
	readonly security: string;
	readonly band: WifiBand;
	readonly ipAddress: string;
	readonly bitrateMbps: number;
	readonly metered: boolean;
	readonly captivePortal: boolean;
	readonly accessPoints: WifiAccessPoint[];
	readonly savedConnections: SavedWifiConnection[];
	readonly hotspot: WifiHotspotState;
	setEnabled(enabled: boolean): Promise<void>;
	scan(): Promise<void>;
	connect(ssid: string, opts?: WifiConnectOptions): Promise<void>;
	disconnect(): Promise<void>;
	forget(ssidOrId: string): Promise<void>;
	getPassword?(ssidOrId: string): Promise<string | null>;
}

export interface EthernetState {
	readonly available: boolean;
	readonly connected: boolean;
	readonly interfaceName: string;
	readonly ipAddress: string;
	readonly speedMbps: number;
	readonly metered: boolean;
}

export interface VpnEntry {
	readonly id: string;
	readonly name: string;
	readonly kind: VpnKind;
	readonly active: boolean;
	readonly connecting?: boolean;
	readonly ipAddress?: string;
}

export interface WwanFacet {
	readonly available: boolean;
	readonly enabled: boolean;
	readonly carrier: string;
	readonly signal: number;
	readonly tech: string;
	setEnabled(enabled: boolean): Promise<void>;
}

export interface NetworkContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly primaryKind: NetworkPrimaryKind;
	readonly online: boolean;
	readonly airplaneMode: boolean;
	readonly wifi: WifiFacet;
	readonly ethernet: EthernetState;
	readonly vpns: VpnEntry[];
	readonly wwan?: WwanFacet;
	readonly pendingSecret?: NetworkSecretRequest | null;
	respondToSecret?(accept: boolean, secret?: string): void;
	toggleVpn(id: string): Promise<void>;
	disconnectAllVpns?(): Promise<void>;
	setAirplaneMode(enabled: boolean): Promise<void>;
}

// Capability: night-light

export type NightLightScheduleMode = 'manual' | 'sunset' | 'custom';

export interface NightLightScheduleOptions {
	readonly mode: NightLightScheduleMode;
	readonly dayKelvin?: number;
	readonly nightKelvin?: number;
	readonly startMinutes?: number;
	readonly endMinutes?: number;
}

export interface NightLightContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly enabled: boolean;
	readonly kelvin: number;
	readonly scheduleMode: NightLightScheduleMode;
	readonly dayKelvin: number;
	readonly nightKelvin: number;
	readonly hdrConflict: boolean;
	setEnabled(enabled: boolean): Promise<void>;
	setKelvin(kelvin: number): Promise<void>;
	setSchedule?(schedule: NightLightScheduleOptions): Promise<void>;
}

// Capability: notifications

export type NotificationUrgency = 0 | 1 | 2;

export type FocusModeId =
	| 'none'
	| 'dnd'
	| 'work'
	| 'gaming'
	| 'presentation'
	| 'sleep'
	| (string & {});

export interface NotificationAction {
	readonly key: string;
	readonly label: string;
	readonly iconName?: string;
}

export interface NotificationAppRule {
	readonly muted?: boolean;
	readonly mutedUntilMs?: number | null;
	readonly bypassDnd?: boolean;
}

export interface NotificationEntry {
	readonly id: string;
	readonly appName: string;
	readonly appIcon?: string;
	readonly desktopEntry?: string;
	readonly summary: string;
	readonly body: string;
	readonly urgency: NotificationUrgency;
	readonly timestampMs: number;
	readonly read: boolean;
	readonly imagePath: string | null;
	readonly actions: NotificationAction[];
	readonly supportsReply?: boolean;
	readonly replyPlaceholder?: string;
	readonly repliedText?: string | null;
	readonly snoozedUntilMs?: number | null;
}

export interface NotificationsContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly items: NotificationEntry[];
	readonly popups: NotificationEntry[];
	readonly unreadCount: number;
	readonly dnd: boolean;
	readonly dndUntilMs: number | null;
	readonly focusMode: FocusModeId;
	readonly privacyMask: boolean;
	readonly mutedApps: string[];
	readonly bypassApps: string[];
	dismiss(id: string): Promise<void>;
	dismissPopup(id: string): Promise<void>;
	invokeAction(id: string, key: string): Promise<void>;
	sendReply?(id: string, text: string): Promise<void>;
	snooze?(id: string, durationMs: number): Promise<void>;
	clearAll(): Promise<void>;
	undoClearAll?(): Promise<void>;
	setDnd(on: boolean, durationMs?: number): Promise<void>;
	setFocusMode?(mode: FocusModeId): Promise<void>;
	setAppRule?(appName: string, rule: NotificationAppRule): Promise<void>;
	setPrivacyMask?(enabled: boolean): Promise<void>;
	pausePopup?(id: string): void;
	resumePopup?(id: string): void;
	getProgressValue?(id: string): number | null;
	markRead?(id?: string): void;
}

// Capability: session

export type ThermalState = 'nominal' | 'fair' | 'serious' | 'critical';

export type MemoryPressure = 'normal' | 'warning' | 'critical';

export interface SessionContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly locked: boolean;
	readonly dpmsOff: boolean;
	readonly suspended: boolean;
	readonly onBattery: boolean;
	readonly powerSaver: boolean;
	readonly thermalState: ThermalState;
	readonly memoryPressure: MemoryPressure;
	readonly idleInhibited: boolean;
	readonly sessionId: string | null;
	onPrepareForSleep?(cb: () => Promise<void> | void): Unsubscribe;
	onResume?(cb: () => void): Unsubscribe;
	onLockRequest?(cb: () => void): Unsubscribe;
	onUnlockRequest?(cb: () => void): Unsubscribe;
	setLockedHint?(locked: boolean): Promise<void>;
	setIdleInhibit(enabled: boolean, reason?: string): Promise<void>;
	suspend(): Promise<void>;
	hibernate(): Promise<void>;
	reboot(): Promise<void>;
	powerOff(): Promise<void>;
	logout(): Promise<void>;
}
