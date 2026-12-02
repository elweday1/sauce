/** Local self-contained capability interfaces consumed by `applets/dark-mode` (zero cross-module or host domain coupling). */



// Capability: portal

export type PortalColorScheme = 'default' | 'prefer-dark' | 'prefer-light';

export interface BackgroundApp {
	readonly appId: string;
	readonly name: string;
	readonly instance: string;
	readonly message?: string;
}

export interface PortalContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly colorScheme: PortalColorScheme;
	readonly accentColor: string | null;
	readonly highContrast: boolean;
	readonly reducedMotion: boolean;
	readonly reducedTransparency: boolean;
	readonly textScale: number;
	readonly backgroundApps: BackgroundApp[];
	setColorScheme(scheme: PortalColorScheme): Promise<void>;
	setAccentColor?(color: string | null): Promise<void>;
	setHighContrast?(enabled: boolean): Promise<void>;
	setReducedMotion?(enabled: boolean): Promise<void>;
	setReducedTransparency?(enabled: boolean): Promise<void>;
	setTextScale?(scale: number): Promise<void>;
	killBackgroundApp?(appId: string, instance: string): Promise<void>;
	pickColor?(): Promise<string | null>;
}
