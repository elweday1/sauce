/** Local self-contained capability interfaces consumed by `osd` (zero cross-module or host domain coupling). */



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

// Capability: brightness

export interface BrightnessDisplay {
	readonly id: string;
	readonly name: string;
	readonly kind: 'internal' | 'ddc' | 'gamma';
	readonly percent: number;
	readonly max: number;
	readonly bus?: number;
}

export interface BrightnessContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly displays: BrightnessDisplay[];
	readonly primaryPercent: number;
	readonly autoBrightness: boolean;
	setDisplay(id: string, percent: number): Promise<void>;
	adjustPrimary(delta: number): Promise<void>;
	setAutoBrightness?(enabled: boolean): Promise<void>;
	reprobeExternal?(): Promise<void>;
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

// Capability: hardware

export type PowerProfileId = string;

export type HardwareSeverity = 'normal' | 'warn' | 'danger';

export interface PowerProfileHold {
	readonly appId: string;
	readonly profile: PowerProfileId;
	readonly reason: string;
}

export interface HardwarePowerProfilesFacet {
	readonly active: PowerProfileId;
	readonly available: PowerProfileId[];
	readonly performanceDegraded: string | null;
	readonly activeHolds: PowerProfileHold[];
	set(profile: PowerProfileId): Promise<void>;
}

export interface HardwareChargeLimitFacet {
	readonly supported: boolean;
	readonly enabled: boolean;
	readonly threshold: number;
	readonly availableThresholds: number[];
	set(enabled: boolean, threshold?: number): Promise<void>;
}

export interface HardwareKeyboardBacklightFacet {
	readonly supported: boolean;
	readonly level: number;
	readonly max: number;
	set(level: number): Promise<void>;
}

export interface HardwareSensor {
	readonly id: string;
	readonly label: string;
	readonly value: number | string;
	readonly unit?: string;
	readonly icon?: string;
	readonly severity?: HardwareSeverity;
}

export type HardwareControl =
	| {
			readonly kind: 'toggle';
			readonly id: string;
			readonly label: string;
			readonly description?: string;
			readonly icon?: string;
			readonly value: boolean;
			readonly disabled?: boolean;
			onChange(enabled: boolean): Promise<void> | void;
	  }
	| {
			readonly kind: 'segmented';
			readonly id: string;
			readonly label: string;
			readonly description?: string;
			readonly icon?: string;
			readonly value: string;
			readonly disabled?: boolean;
			readonly options: readonly {
				readonly value: string;
				readonly label: string;
				readonly icon?: string;
			}[];
			onChange(value: string): Promise<void> | void;
	  }
	| {
			readonly kind: 'slider';
			readonly id: string;
			readonly label: string;
			readonly description?: string;
			readonly icon?: string;
			readonly value: number;
			readonly min: number;
			readonly max: number;
			readonly step?: number;
			readonly unit?: string;
			readonly disabled?: boolean;
			onChange(value: number): Promise<void> | void;
	  };

export interface HardwareContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly deviceName: string;
	readonly telemetry: HardwareSensor[];
	readonly controls: HardwareControl[];
	readonly powerProfiles?: HardwarePowerProfilesFacet;
	readonly chargeLimit?: HardwareChargeLimitFacet;
	readonly keyboardBacklight?: HardwareKeyboardBacklightFacet;
	refresh?(): Promise<void>;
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

// Capability: media

export type MediaLoopStatus = 'None' | 'Track' | 'Playlist';

export interface MediaPlayerInfo {
	readonly busName: string;
	readonly identity: string;
	readonly desktopEntry?: string;
	readonly playing: boolean;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly artUrl: string;
	readonly artLocalPath: string | null;
}

export interface MediaContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly players: MediaPlayerInfo[];
	readonly activePlayer: MediaPlayerInfo | null;
	readonly playing: boolean;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly artUrl: string;
	readonly artLocalPath: string | null;
	readonly positionSec: number;
	readonly durationSec: number;
	readonly canNext: boolean;
	readonly canPrev: boolean;
	readonly canSeek: boolean;
	readonly shuffle: boolean;
	readonly loopStatus: MediaLoopStatus;
	readonly rate?: number;
	readonly minRate?: number;
	readonly maxRate?: number;
	readonly volume?: number | null;
	readonly canRaise?: boolean;
	readonly canQuit?: boolean;
	playPause(): Promise<void>;
	next(): Promise<void>;
	prev(): Promise<void>;
	seek(sec: number): Promise<void>;
	selectPlayer(busName: string): Promise<void>;
	setShuffle?(enabled: boolean): Promise<void>;
	setLoopStatus?(status: MediaLoopStatus): Promise<void>;
	setRate?(rate: number): Promise<void>;
	setVolume?(volume: number): Promise<void>;
	raise?(): Promise<void>;
	quit?(): Promise<void>;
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
