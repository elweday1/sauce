/** Local self-contained capability interfaces consumed by `applets/prayer` (zero cross-module or host domain coupling). */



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
