/** Local self-contained capability interfaces consumed by `applets/weather` (zero cross-module or host domain coupling). */



import type { Unsubscribe } from '#host/types';



// Capability: calendar

export type CalendarSourceKind = 'events' | 'schedule' | 'overlay';

export interface CalendarSourceDisplayPrefs {
	enabled: boolean;
	showInMonth: boolean;
	showDayDecoration: boolean;
	showInTimeline: boolean;
	showFeaturedCard: boolean;
	accentColor?: string;
}

export interface CalendarEvent {
	readonly id: string;
	readonly sourceId?: string;
	readonly title: string;
	readonly startMs: number;
	readonly endMs: number;
	readonly allDay: boolean;
	readonly location?: string;
	readonly description?: string;
	readonly meetingUrl?: string;
	readonly calendarName?: string;
	readonly color?: string;
	readonly icon?: string;
	readonly badge?: string;
	readonly style?: 'block' | 'marker';
	readonly readOnly?: boolean;
}

export interface CalendarEventInput {
	readonly title: string;
	readonly startMs: number;
	readonly endMs: number;
	readonly allDay?: boolean;
	readonly location?: string;
	readonly description?: string;
	readonly meetingUrl?: string;
	readonly calendarName?: string;
	readonly color?: string;
}

export interface CalendarDayDecoration {
	readonly sourceId: string;
	readonly slot: 'corner' | 'sublabel' | 'banner';
	readonly icon?: string;
	readonly subLabel?: string;
	readonly headerText?: string;
	readonly headerDetail?: string;
	readonly color?: string;
	readonly tooltip?: string;
}

export interface CalendarFeaturedRow {
	readonly id: string;
	readonly icon?: string;
	readonly label: string;
	readonly value: string;
	readonly badge?: string;
	readonly highlighted?: boolean;
	readonly muted?: boolean;
	readonly copyText?: string;
}

export interface CalendarFeaturedAction {
	readonly id: string;
	readonly label: string;
	readonly icon?: string;
	onTrigger(): void | Promise<void>;
}

export interface CalendarFeaturedCard {
	readonly sourceId: string;
	readonly icon?: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly badge?: string;
	readonly accent?: boolean;
	readonly progressFraction?: number;
	readonly rows: CalendarFeaturedRow[];
	readonly actions?: CalendarFeaturedAction[];
}

export interface CalendarSource {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly defaultColor: string;
	readonly kind: CalendarSourceKind;
	readonly readOnly?: boolean;
	readonly defaultDisplay?: Partial<CalendarSourceDisplayPrefs>;
	readonly revision?: number;
	getEvents?(startMs: number, endMs: number): CalendarEvent[];
	getDayDecoration?(dateKey: string, date: Date): CalendarDayDecoration | null;
	getFeaturedCard?(dateKey: string, date: Date): CalendarFeaturedCard | null;
	refresh?(): Promise<void>;
}

export interface CalendarSourceSummary {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly kind: CalendarSourceKind;
	readonly readOnly: boolean;
	readonly color: string;
	readonly display: CalendarSourceDisplayPrefs;
	readonly capabilities: {
		readonly events: boolean;
		readonly dayDecoration: boolean;
		readonly featuredCard: boolean;
	};
}

export interface CalendarContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly writable: boolean;
	readonly events: CalendarEvent[];
	readonly nextMeeting: CalendarEvent | null;
	readonly revision: number;
	readonly sources: CalendarSourceSummary[];
	registerSource(source: CalendarSource): Unsubscribe;
	unregisterSource(id: string): void;
	setSourceEnabled(id: string, enabled: boolean): void;
	updateSourceDisplay(id: string, patch: Partial<CalendarSourceDisplayPrefs>): void;
	getEventsInRange(startMs: number, endMs: number): CalendarEvent[];
	getDayDecorations(dateKey: string, date: Date): CalendarDayDecoration[];
	getFeaturedCards(dateKey: string, date: Date): CalendarFeaturedCard[];
	createEvent?(input: CalendarEventInput): Promise<CalendarEvent>;
	updateEvent?(id: string, patch: Partial<CalendarEventInput>): Promise<CalendarEvent | null>;
	deleteEvent?(id: string): Promise<boolean>;
	refresh(): Promise<void>;
}

// Capability: location

export type LocationSource = 'manual' | 'geoclue' | 'ip' | 'none';

export interface LocationContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly lat: number | null;
	readonly lon: number | null;
	readonly city: string | null;
	readonly source: LocationSource;
	/** `true` whenever `org.freedesktop.GeoClue2.Manager.InUse` reports active location access. */
	readonly inUse: boolean;
	/** `true` when the user has killed/blocked location sharing for this session. */
	readonly blocked?: boolean;
	refresh(): Promise<void>;
	/** Kills active location sharing (revokes portal grants & stops the user GeoClue2 agent). */
	killShare?(): Promise<void>;
	/** Re-enables location sharing after `killShare()`. */
	resumeShare?(): Promise<void>;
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
