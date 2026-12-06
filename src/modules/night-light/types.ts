export type NightLightScheduleMode = 'manual' | 'sunset' | 'custom';

export interface NightLightScheduleOptions {
	readonly mode: NightLightScheduleMode;
	readonly dayKelvin?: number;
	readonly nightKelvin?: number;
	readonly startMinutes?: number;
	readonly endMinutes?: number;
}

export interface NightLightContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly enabled: boolean;
	readonly kelvin: number;
	readonly scheduleMode: NightLightScheduleMode;
	readonly dayKelvin: number;
	readonly nightKelvin: number;
	readonly hdrConflict: boolean;
	setEnabled(enabled: boolean): Promise<void>;
	setKelvin(kelvin: number): Promise<void>;
	setSchedule?(schedule: NightLightScheduleOptions): Promise<void>;
}
