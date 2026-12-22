/** Type-only capability contract re-exports (zero runtime coupling). */
export type { PeripheralBatteryInfo, BatteryHistoryPoint, SleepInhibitor, EnergyCulprit, BatteryContract } from '#modules/battery/types';
export type { BrightnessDisplay, BrightnessContract } from '#modules/displays/types';
export type { ThermalState, MemoryPressure, SessionContract } from '#modules/logind-idle/types';
export type { PowerProfileId, HardwareSeverity, PowerProfileHold, HardwarePowerProfilesFacet, HardwareChargeLimitFacet, HardwareKeyboardBacklightFacet, HardwareSensor, HardwareControl, HardwareContract } from '#ui/lib/hardware-types.ts';
