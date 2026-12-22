/** Type-only capability contract re-exports (zero runtime coupling). */
export type { CalendarSourceKind, CalendarSourceDisplayPrefs, CalendarEvent, CalendarEventInput, CalendarDayDecoration, CalendarFeaturedRow, CalendarFeaturedAction, CalendarFeaturedCard, CalendarSource, CalendarSourceSummary, CalendarContract } from '#modules/calendar/types';
export type { LocationSource, LocationContract } from '#modules/geoclue/types';
export type { ThermalState, MemoryPressure, SessionContract } from '#modules/logind-idle/types';
export type { NetworkPrimaryKind, WifiSecurityType, WifiEapMethod, WifiPhase2Auth, WifiBand, VpnKind, WifiAccessPoint, SavedWifiConnection, WifiConnectOptions, NetworkSecretRequest, WifiHotspotState, WifiFacet, EthernetState, VpnEntry, WwanFacet, NetworkContract } from '#modules/wifi/types';
