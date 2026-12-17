/** Local self-contained capability interfaces consumed by `launcher` (zero cross-module or host domain coupling). */



import type { Unsubscribe } from '#host/types';



// Capability: browser

export type BrowserTabAction =
	| 'focus'
	| 'close'
	| 'reload'
	| 'hard_reload'
	| 'back'
	| 'forward'
	| 'mute_toggle'
	| 'set_muted'
	| 'duplicate'
	| 'toggle_chrome'
	| 'bookmark';

export type BrowserDownloadAction = 'open' | 'show' | 'pause' | 'resume' | 'cancel' | 'erase';

export interface BrowserTabInfo {
	readonly id: number;
	readonly windowId: number;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly siteName: string;
	readonly iconPath: string | null;
	readonly active: boolean;
	readonly focused: boolean;
	readonly audible: boolean;
	readonly muted: boolean;
	readonly loading: boolean;
}

export interface BrowserDownloadInfo {
	readonly id: number;
	readonly filename: string;
	readonly basename: string;
	readonly url: string;
	readonly state: 'in_progress' | 'complete' | 'interrupted';
	readonly paused: boolean;
	readonly progress: number | null;
	readonly speedBps: number;
	readonly etaSec: number | null;
	readonly exists: boolean;
}

export interface BrowserSessionEntry {
	readonly sessionId: string;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly iconPath: string | null;
	readonly closedAtMs: number;
}

export interface BrowserBookmarkEntry {
	readonly id: string;
	readonly title: string;
	readonly url: string;
	readonly folder: string;
	readonly iconPath: string | null;
}

export interface BrowserHistoryEntry {
	readonly id: string;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly visitCount: number;
	readonly lastVisitTime: number;
	readonly iconPath: string | null;
}

export interface BrowserContract {
	readonly id: string;
	readonly connected: boolean;
	readonly tabs: BrowserTabInfo[];
	readonly focusedTab: BrowserTabInfo | null;
	readonly downloads: BrowserDownloadInfo[];
	readonly recentSessions: BrowserSessionEntry[];
	tabAction(tabId: number, action: BrowserTabAction, opts?: { muted?: boolean }): Promise<void>;
	navigate(url: string, opts?: { tabId?: number; newWindow?: boolean; normal?: boolean }): Promise<void>;
	downloadAction(downloadId: number, action: BrowserDownloadAction): Promise<void>;
	listBookmarks(forceRefresh?: boolean): Promise<BrowserBookmarkEntry[]>;
	bookmarkAdd(url: string, title?: string): Promise<void>;
	bookmarkRemove(target: { id?: string; url?: string } | string): Promise<void>;
	searchHistory(query: string, limit?: number): Promise<BrowserHistoryEntry[]>;
	restoreSession(sessionId?: string): Promise<void>;
}

// Capability: clipboard

export type ClipboardEntryKind = 'text' | 'image';

export interface ClipboardEntry {
	readonly id: string;
	readonly kind: ClipboardEntryKind;
	readonly mime: string;
	readonly preview: string;
	readonly text?: string;
	readonly imagePath?: string;
	readonly size: number;
	readonly timestamp: number;
	readonly pinned: boolean;
}

export interface ClipboardContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly entries: ClipboardEntry[];
	select(id: string): Promise<void>;
	remove(id: string): Promise<void>;
	togglePin(id: string): Promise<void>;
	wipe(): Promise<void>;
	refresh?(): Promise<void>;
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
	readonly iconName?: string | null;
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
