/** Local self-contained capability interfaces consumed by `window-switcher` (zero cross-module or host domain coupling). */



// Capability: compositor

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
	readonly parentId?: WindowId | null;
	readonly isModal?: boolean;
	readonly isPopupLike?: boolean;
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

// Optional Capability: audio (used only via ctx.useOptional('audio'))

export interface AudioStreamInfo {
	readonly id: number | string;
	readonly name: string;
	readonly mediaName?: string;
	readonly appId?: string;
	readonly muted: boolean;
	readonly active: boolean;
}

export interface AudioContract {
	readonly streams: AudioStreamInfo[];
	toggleStreamMute(streamId: number | string): Promise<void>;
}

// Optional Capability: browser (used only via ctx.useOptional('browser'))

export type BrowserTabAction =
	| 'focus'
	| 'close'
	| 'reload'
	| 'hard_reload'
	| 'back'
	| 'forward'
	| 'mute_toggle'
	| 'set_muted'
	| 'duplicate'
	| 'toggle_chrome'
	| 'bookmark';

export interface BrowserTabInfo {
	readonly id: number;
	readonly windowId: number;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly siteName: string;
	readonly iconPath: string | null;
	readonly active: boolean;
	readonly focused: boolean;
	readonly audible: boolean;
	readonly muted: boolean;
	readonly loading: boolean;
	readonly pinned: boolean;
	readonly themeColor: string | null;
}

export interface BrowserWindowHint {
	readonly id?: number | string;
	readonly title?: string;
	readonly appId?: string;
}

export interface BrowserContract {
	readonly connected: boolean;
	readonly tabs: BrowserTabInfo[];
	findTabForWindow(win: BrowserWindowHint): BrowserTabInfo | null;
	tabAction(tabId: number, action: BrowserTabAction, opts?: { muted?: boolean }): Promise<void>;
}
