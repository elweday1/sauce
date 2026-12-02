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
