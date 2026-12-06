/** Local self-contained capability interfaces consumed by `applets/keep-awake` (zero cross-module or host domain coupling). */



import type { Unsubscribe } from '#host/types';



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

// Optional capability: notifications
export interface NotificationsContract {
	readonly dnd: boolean;
	setDnd(on: boolean, durationMs?: number): Promise<void>;
}
