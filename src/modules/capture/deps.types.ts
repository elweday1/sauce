/** Local self-contained capability interfaces consumed by `capture` (zero cross-module or host domain coupling). */



// Capability: audio

export interface AudioPortInfo {
	readonly name: string;
	readonly description: string;
	readonly available: boolean;
}

export interface AudioCardProfile {
	readonly name: string;
	readonly description: string;
	readonly available: boolean;
}

export interface AudioBluetoothCodec {
	readonly name: string;
	readonly description: string;
}

export interface AudioCardInfo {
	readonly index: number;
	readonly name: string;
	readonly description: string;
	readonly activeProfile: string | null;
	readonly isBluetooth?: boolean;
	readonly profiles: AudioCardProfile[];
}

export interface AudioEndpoint {
	readonly id: number | string;
	readonly name: string;
	readonly nodeName?: string;
	readonly cardIndex?: number;
	readonly activePort?: string | null;
	readonly ports?: AudioPortInfo[];
	readonly isDefault: boolean;
	readonly volume: number;
	readonly muted: boolean;
	readonly isBluetooth?: boolean;
	readonly formFactor?: string;
	readonly icon?: string;
	readonly categoryLabel?: string;
}

export interface AudioStreamInfo {
	readonly id: number | string;
	readonly name: string;
	readonly mediaName?: string;
	readonly appId?: string;
	readonly iconName?: string | null;
	readonly endpointId?: number | string;
	readonly volume: number;
	readonly muted: boolean;
	readonly active: boolean;
	readonly isMonitor?: boolean;
}

export interface AudioPrivacyApp {
	readonly name: string;
	readonly appId?: string;
	readonly iconName?: string | null;
	readonly kind: 'mic' | 'camera' | 'screen';
}

export interface AudioPrivacyState {
	readonly micActive: boolean;
	readonly cameraActive: boolean;
	readonly cameraBlocked?: boolean;
	readonly cameraCanBlock?: boolean;
	readonly cameraCanKill?: boolean;
	readonly screenShareActive: boolean;
	readonly screenBlocked?: boolean;
	readonly screenCanBlock?: boolean;
	readonly apps: AudioPrivacyApp[];
}

export interface AudioContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly cards: AudioCardInfo[];
	readonly sinks: AudioEndpoint[];
	readonly sources: AudioEndpoint[];
	readonly streams: AudioStreamInfo[];
	readonly recorders: AudioStreamInfo[];
	readonly defaultSink: AudioEndpoint | null;
	readonly defaultSource: AudioEndpoint | null;
	readonly volume: number;
	readonly muted: boolean;
	readonly micVolume: number;
	readonly micMuted: boolean;
	readonly monoAudio: boolean;
	readonly overdriveEnabled: boolean;
	readonly nativeHelperAvailable?: boolean;
	readonly btCodecs?: Record<string, AudioBluetoothCodec[]>;
	readonly btActiveCodec?: Record<string, string | null>;
	readonly micLevel?: number;
	readonly noiseSuppressionAvailable?: boolean;
	readonly noiseSuppression?: boolean;
	readonly privacy: AudioPrivacyState;
	setVolume(percent: number): Promise<void>;
	adjustVolume(deltaPercent: number): Promise<void>;
	toggleMute(): Promise<void>;
	setDefaultSink(sinkId: number | string): Promise<void>;
	setMicVolume(percent: number): Promise<void>;
	toggleMicMute(): Promise<void>;
	setDefaultSource(sourceId: number | string): Promise<void>;
	setStreamVolume(streamId: number | string, percent: number): Promise<void>;
	toggleStreamMute(streamId: number | string): Promise<void>;
	moveStream(streamId: number | string, sinkId: number | string): Promise<void>;
	setRecorderVolume(recorderId: number | string, percent: number): Promise<void>;
	toggleRecorderMute(recorderId: number | string): Promise<void>;
	moveRecorder(recorderId: number | string, sourceId: number | string): Promise<void>;
	setCardProfile(cardIndex: number, profileName: string): Promise<void>;
	setSinkPort(sinkId: number | string, portName: string): Promise<void>;
	setSourcePort(sourceId: number | string, portName: string): Promise<void>;
	setMonoAudio(enabled: boolean): Promise<void>;
	setOverdrive(enabled: boolean): Promise<void>;
	listBluetoothCodecs?(cardName: string): Promise<void>;
	setBluetoothCodec?(cardName: string, codec: string): Promise<void>;
	setMicMeterActive?(active: boolean): void;
	setNoiseSuppression?(enabled: boolean): Promise<void>;
	setCameraBlocked?(blocked: boolean): Promise<void>;
	toggleCameraBlock?(): Promise<void>;
	killCameraShare?(): Promise<void>;
	setScreenBlocked?(blocked: boolean): Promise<void>;
	toggleScreenBlock?(): Promise<void>;
}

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

export interface VisibleWindowRect {
	readonly id: string;
	readonly title: string;
	readonly appId: string;
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
	readonly floating?: boolean;
	readonly focused?: boolean;
}

export interface CompositorWindowCaptureFacet {
	pickWindow(): Promise<string | null>;
	screenshotWindow(windowId: string, path: string): Promise<boolean>;
	listVisibleWindowRects?(output: string): Promise<VisibleWindowRect[]>;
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

// Capability: portal

export interface PortalContract {
	readonly id: string;
	screenshot?(options?: { interactive?: boolean }): Promise<string | null>;
}
