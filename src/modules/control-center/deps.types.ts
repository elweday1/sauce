/** Type-only capability contract re-exports (zero runtime coupling). */
export type { AudioPortInfo, AudioCardProfile, AudioBluetoothCodec, AudioCardInfo, AudioEndpoint, AudioStreamInfo, AudioPrivacyApp, AudioPrivacyState, AudioContract } from '#modules/audio/types';
export type { DeviceOrientation, InputModeContract } from '#modules/auto-rotate/types';
export type { PeripheralBatteryInfo, BatteryHistoryPoint, SleepInhibitor, EnergyCulprit, BatteryContract } from '#modules/battery/types';
export type { BluetoothPairingKind, BluetoothPairingRequest, BluetoothAdapterInfo, BluetoothDeviceInfo, BluetoothContract } from '#modules/bluetooth/types';
export type { ThermalState, MemoryPressure, SessionContract } from '#modules/logind-idle/types';
export type { NightLightScheduleMode, NightLightScheduleOptions, NightLightContract } from '#modules/night-light/types';
export type { NotificationUrgency, FocusModeId, NotificationAction, NotificationAppRule, NotificationEntry, NotificationsContract } from '#modules/notifications/types';
export type { WorkspaceId, WindowId, OutputTransform, OutputMode, OutputInfo, WorkspaceInfo, WindowInfo, CastSessionInfo, KeybindEntry, CompositorOverviewFacet, CompositorKeyboardLayoutsFacet, CompositorOutputConfigFacet, CompositorScreencastFacet, CompositorColorPickerFacet, CompositorWindowCaptureFacet, CompositorKeybindsFacet, CompositorSessionFacet, CompositorContract } from '#modules/sauce-compositor/types';
export type { NetworkPrimaryKind, WifiSecurityType, WifiEapMethod, WifiPhase2Auth, WifiBand, VpnKind, WifiAccessPoint, SavedWifiConnection, WifiConnectOptions, NetworkSecretRequest, WifiHotspotState, WifiFacet, EthernetState, VpnEntry, WwanFacet, NetworkContract } from '#modules/wifi/types';
