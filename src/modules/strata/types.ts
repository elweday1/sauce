/** Types and `CompositorContract` implementation types for the Strata Wayland compositor module. */

export type WorkspaceId = number | string;

export type WindowId = number | string;

export type OutputTransform =
	| 'normal'
	| '90'
	| '180'
	| '270'
	| 'flipped'
	| 'flipped-90'
	| 'flipped-180'
	| 'flipped-270';

export interface OutputMode {
	readonly width: number;
	readonly height: number;
	readonly refreshHz: number;
	readonly preferred: boolean;
	readonly current: boolean;
}

export interface OutputInfo {
	readonly name: string;
	readonly make: string;
	readonly model: string;
	readonly serial: string;
	readonly edidKey: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly scale: number;
	readonly refreshHz: number;
	readonly transform: OutputTransform;
	readonly vrrSupported: boolean;
	readonly vrrEnabled: boolean;
	readonly focused: boolean;
	readonly enabled: boolean;
	readonly modes: OutputMode[];
}

export interface WorkspaceInfo {
	readonly id: WorkspaceId;
	readonly idx: number;
	readonly name: string | null;
	readonly output: string | null;
	readonly active: boolean;
	readonly focused: boolean;
	readonly urgent: boolean;
	readonly windowCount: number;
}

export interface WindowInfo {
	readonly id: WindowId;
	readonly title: string;
	readonly appId: string;
	readonly workspaceId: WorkspaceId | null;
	readonly output: string | null;
	readonly focused: boolean;
	readonly floating: boolean;
	readonly fullscreen: boolean;
	readonly urgent: boolean;
	readonly pid?: number;
}

export interface CastSessionInfo {
	readonly streamId: number;
	readonly sessionId?: number;
	readonly kind: 'window' | 'output' | 'nothing';
	readonly targetId: WindowId | null;
	readonly output: string | null;
	readonly isActive: boolean;
	readonly isDynamicTarget: boolean;
	readonly pid?: number;
}

export interface KeybindEntry {
	readonly combo: string;
	readonly action: string;
	readonly description?: string;
	readonly category: string;
	readonly allowWhenLocked?: boolean;
}

export interface CompositorOverviewFacet {
	readonly isOpen: boolean;
	toggle(): Promise<void>;
	open(): Promise<void>;
	close(): Promise<void>;
}

export interface CompositorKeyboardLayoutsFacet {
	readonly names: string[];
	readonly currentIdx: number;
	readonly currentName: string;
	switchNext(): Promise<void>;
	switchTo(idx: number): Promise<void>;
}

export interface CompositorOutputConfigFacet {
	setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void>;
	setScale(output: string, scale: number): Promise<void>;
	setTransform(output: string, transform: OutputTransform): Promise<void>;
	setVrr(output: string, enabled: boolean, onDemand?: boolean): Promise<void>;
	setPosition(output: string, x: number, y: number): Promise<void>;
	setEnabled(output: string, enabled: boolean): Promise<void>;
}

export interface CompositorScreencastFacet {
	readonly casts: CastSessionInfo[];
	setDynamicCastWindow(id?: WindowId): Promise<void>;
	setDynamicCastOutput(name?: string): Promise<void>;
	clearDynamicCast(): Promise<void>;
	stopCast?(sessionId: number): Promise<void>;
}

export interface CompositorColorPickerFacet {
	pickColor(): Promise<string | null>;
}

export interface CompositorWindowCaptureFacet {
	pickWindow(): Promise<string | null>;
	screenshotWindow(windowId: string, path: string): Promise<boolean>;
}

export interface CompositorKeybindsFacet {
	listKeybinds(): Promise<KeybindEntry[]>;
}

export interface CompositorSessionFacet {
	quit(): Promise<void>;
}

export interface CompositorContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly outputs: OutputInfo[];
	readonly workspaces: WorkspaceInfo[];
	readonly windows: WindowInfo[];
	readonly focusedOutput: OutputInfo | null;
	readonly focusedWindow: WindowInfo | null;
	readonly isFullscreen: boolean;
	readonly touchpadEnabled?: boolean;
	readonly overview?: CompositorOverviewFacet;
	readonly keyboardLayouts?: CompositorKeyboardLayoutsFacet;
	readonly outputConfig?: CompositorOutputConfigFacet;
	readonly screencast?: CompositorScreencastFacet;
	readonly colorPicker?: CompositorColorPickerFacet;
	readonly windowCapture?: CompositorWindowCaptureFacet;
	readonly keybinds?: CompositorKeybindsFacet;
	readonly session?: CompositorSessionFacet;
	hasMaximizedOn?(output: string): boolean;
	hasMaximizedOrTiledOn(output: string): boolean;
	focusWorkspace(idOrIdx: WorkspaceId): Promise<void>;
	focusWindow(id: WindowId): Promise<void>;
	closeWindow(id: WindowId): Promise<void>;
	moveWindowToWorkspace(windowId: WindowId, workspaceIdOrIdx: WorkspaceId): Promise<void>;
	toggleWindowFloating(id?: WindowId): Promise<void>;
	toggleWindowFullscreen(id?: WindowId): Promise<void>;
	setOutputsPower(on: boolean): Promise<void>;
}

/* ---------- Strata Wire Protocol Types ---------- */

export interface StrataOutputWire {
	readonly name: string;
	readonly width: number;
	readonly height: number;
	readonly refresh_mhz: number;
	readonly scale: number;
}

export interface StrataWorkspaceWire {
	readonly id: number;
	readonly idx: number;
	readonly name: string;
	readonly output: string;
	readonly active: boolean;
	readonly focused: boolean;
	readonly window_count: number;
}

export interface StrataWindowWire {
	readonly id: number;
	readonly app_id: string;
	readonly title: string;
	readonly workspace_id?: number;
	readonly focused: boolean;
	readonly fullscreen?: boolean;
	readonly floating?: boolean;
}

export interface StrataOutputConfig {
	readonly scale?: number;
	readonly refresh_hz?: number | null;
	readonly vrr?: 'off' | 'on' | 'on-demand';
	readonly transform?: string;
	readonly enabled?: boolean;
}

export interface StrataKeyboardConfig {
	readonly layout?: string;
	readonly variant?: string;
	readonly options?: string;
	readonly repeat_delay_ms?: number;
	readonly repeat_rate?: number;
	readonly per_window_layout?: boolean;
}

export interface StrataTouchpadConfig {
	readonly tap?: boolean;
	readonly natural_scroll?: boolean;
	readonly dwt?: boolean;
	readonly accel_speed?: number;
}

export interface StrataActionWire {
	readonly type: string;
	readonly [key: string]: unknown;
}

export interface StrataStateWire {
	readonly outputs?: Record<string, StrataOutputConfig>;
	readonly input?: {
		readonly keyboard?: StrataKeyboardConfig;
		readonly touchpad?: StrataTouchpadConfig;
		readonly touch?: Record<string, unknown>;
	};
	readonly layout?: Record<string, unknown>;
	readonly effects?: Record<string, unknown>;
	readonly binds?: Record<string, StrataActionWire>;
	readonly release_binds?: Record<string, StrataActionWire>;
	readonly active_profile?: string | null;
}

export interface StrataIpcResponse<T = unknown> {
	readonly status: 'ok' | 'error' | 'event';
	readonly data?: T;
	readonly error?: string;
	readonly event?: {
		readonly event?: string;
		readonly [key: string]: unknown;
	};
}

export interface BusKeybindEntry {
	readonly key: string;
	readonly action: string;
	readonly title: string;
	readonly category: string;
	readonly allowWhenLocked: boolean;
	readonly repeat: boolean;
	readonly sourceFile: string;
	readonly isOverride: boolean;
	readonly hasConflict: boolean;
}
