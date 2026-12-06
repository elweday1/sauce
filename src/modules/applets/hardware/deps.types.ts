/** Local self-contained capability interfaces consumed by `applets/hardware` (zero cross-module or host domain coupling). */

// Capability: hardware

export type PowerProfileId = string;

export type HardwareSeverity = 'normal' | 'warn' | 'danger';

export interface PowerProfileHold {
	readonly appId: string;
	readonly profile: PowerProfileId;
	readonly reason: string;
}

export interface PowerProfilesPayload {
	readonly deviceName?: string;
	readonly active?: PowerProfileId;
	readonly available?: readonly PowerProfileId[];
	readonly performanceDegraded?: string | null;
	readonly activeHolds?: readonly PowerProfileHold[];
}

export interface TelemetryPayload {
	readonly source?: string;
	readonly sensors?: readonly HardwareSensor[];
}

export interface ChargeLimitPayload {
	readonly supported?: boolean;
	readonly enabled?: boolean;
	readonly threshold?: number;
	readonly availableThresholds?: readonly number[];
}

// Capability: battery (optional enhancement on HardwarePowerPane)

export interface BatteryTelemetryContract {
	readonly present?: boolean;
	readonly percent?: number;
	readonly charging?: boolean;
	readonly pluggedIn?: boolean;
	readonly powerWatts?: number | null;
	readonly watts?: number | null;
	readonly timeToEmptySec?: number | null;
	readonly timeToFullSec?: number | null;
	readonly healthPercent?: number | null;
	readonly cycleCount?: number | null;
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
