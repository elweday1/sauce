/** Type-only capability contract re-exports (zero runtime coupling). */
export type { DeviceOrientation, InputModeContract } from '#modules/auto-rotate/types';
export type { ThermalState, MemoryPressure, SessionContract } from '#modules/logind-idle/types';
export type { NotificationUrgency, FocusModeId, NotificationAction, NotificationAppRule, NotificationEntry, NotificationsContract } from '#modules/notifications/types';
export type { WorkspaceId, WindowId, OutputTransform, OutputMode, OutputInfo, WorkspaceInfo, WindowInfo, CastSessionInfo, KeybindEntry, CompositorOverviewFacet, CompositorKeyboardLayoutsFacet, CompositorOutputConfigFacet, CompositorScreencastFacet, CompositorColorPickerFacet, CompositorWindowCaptureFacet, CompositorKeybindsFacet, CompositorSessionFacet, CompositorContract } from '#modules/sauce-compositor/types';
