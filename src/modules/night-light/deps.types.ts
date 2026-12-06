/** Local self-contained capability interfaces consumed by `night-light` (zero cross-module or host domain coupling). */

import type { Unsubscribe } from '#host/types';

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
