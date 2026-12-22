/** Type-only capability contract re-exports (zero runtime coupling). */
export type { DeviceOrientation, InputModeContract } from '#modules/auto-rotate/types';
export type { PeripheralBatteryInfo, BatteryHistoryPoint, SleepInhibitor, EnergyCulprit, BatteryContract } from '#modules/battery/types';
export type { CalendarSourceKind, CalendarSourceDisplayPrefs, CalendarEvent, CalendarEventInput, CalendarDayDecoration, CalendarFeaturedRow, CalendarFeaturedAction, CalendarFeaturedCard, CalendarSource, CalendarSourceSummary, CalendarContract } from '#modules/calendar/types';
export type { ThermalState, MemoryPressure, SessionContract } from '#modules/logind-idle/types';
export type { MediaLoopStatus, MediaPlayerInfo, MediaContract } from '#modules/media/types';
export type { NotificationUrgency, FocusModeId, NotificationAction, NotificationAppRule, NotificationEntry, NotificationsContract } from '#modules/notifications/types';
