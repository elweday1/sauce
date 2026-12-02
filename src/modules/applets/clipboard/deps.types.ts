/** Local self-contained capability interfaces consumed by `applets/clipboard` (zero cross-module or host domain coupling). */



// Capability: clipboard

export type ClipboardEntryKind = 'text' | 'image';

export interface ClipboardEntry {
	readonly id: string;
	readonly kind: ClipboardEntryKind;
	readonly mime: string;
	readonly preview: string;
	readonly text?: string;
	readonly imagePath?: string;
	readonly size: number;
	readonly timestamp: number;
	readonly pinned: boolean;
}

export interface ClipboardContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly entries: ClipboardEntry[];
	select(id: string): Promise<void>;
	remove(id: string): Promise<void>;
	togglePin(id: string): Promise<void>;
	wipe(): Promise<void>;
	refresh?(): Promise<void>;
}

// Capability: input-mode

export type DeviceOrientation = 'normal' | 'left-up' | 'right-up' | 'bottom-up';

export interface InputModeContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly tabletMode: boolean;
	readonly hasTouch: boolean;
	readonly hasStylus: boolean;
	readonly touchpadEnabled?: boolean;
	readonly orientation: DeviceOrientation;
	readonly autoRotate: boolean;
	readonly ambientLux: number | null;
	readonly oskVisible: boolean;
	readonly oskAvailable: boolean;
	readonly oskBackend: string | null;
	hasAccelerometer?: boolean;
	setAutoRotate?(enabled: boolean): Promise<void>;
	showOsk?(): Promise<void>;
	hideOsk?(): Promise<void>;
	toggleOsk?(): Promise<void>;
}
