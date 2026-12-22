/** Type-only capability contract re-exports + local event payload types (zero runtime coupling). */
import type { HardwareSensor, PowerProfileHold, PowerProfileId } from '#ui/lib/hardware-types.ts';

export type * from '#ui/lib/hardware-types.ts';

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
