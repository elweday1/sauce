/** Local self-contained capability interfaces consumed by `applets/battery` (zero cross-module or host domain coupling). */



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
