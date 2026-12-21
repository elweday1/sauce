/** Local self-contained capability interfaces consumed by `dash` (zero cross-module or host domain coupling). */

import type { Unsubscribe } from '#host/types';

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
	readonly canShuffle?: boolean;
	readonly canLoop?: boolean;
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
