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
