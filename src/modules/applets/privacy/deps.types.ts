/** Local self-contained capability interfaces consumed by `applets/privacy` (zero cross-module or host domain coupling). */

// Capability: audio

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
	readonly recorders: AudioStreamInfo[];
	readonly micMuted: boolean;
	readonly privacy: AudioPrivacyState;
	toggleMicMute(): Promise<void>;
	toggleRecorderMute(recorderId: number | string): Promise<void>;
	toggleCameraBlock?(): Promise<void>;
	killCameraShare?(): Promise<void>;
	toggleScreenBlock?(): Promise<void>;
}

// Capability: compositor

export type WindowId = number | string;

export interface WindowInfo {
	readonly id: WindowId;
	readonly title: string;
	readonly appId: string;
	readonly workspaceId?: number | string | null;
	readonly output?: string | null;
	readonly focused?: boolean;
	readonly floating?: boolean;
	readonly fullscreen?: boolean;
	readonly urgent?: boolean;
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

export interface CompositorScreencastFacet {
	readonly casts: CastSessionInfo[];
	setDynamicCastWindow?(id?: WindowId): Promise<void>;
	setDynamicCastOutput?(name?: string): Promise<void>;
	clearDynamicCast(): Promise<void>;
	stopCast?(sessionId: number): Promise<void>;
}

export interface CompositorContract {
	readonly id: string;
	readonly windows: WindowInfo[];
	readonly screencast?: CompositorScreencastFacet;
}

// Capability: location

export type LocationSource = 'manual' | 'geoclue' | 'ip' | 'none';

export interface LocationContract {
	readonly id: string;
	readonly inUse: boolean;
	readonly blocked?: boolean;
	killShare?(): Promise<void>;
	resumeShare?(): Promise<void>;
}

// Capability: browser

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

export interface BrowserPrivacyEntry {
	readonly tabId: number;
	readonly windowId: number;
	readonly origin: string;
	readonly hostname: string;
	readonly siteName: string;
	readonly title: string;
	readonly iconPath: string | null;
	readonly mic: boolean;
	readonly camera: boolean;
	readonly screen: boolean;
	readonly isCall: boolean;
}

export interface BrowserContract {
	readonly id: string;
	readonly connected: boolean;
	readonly privacyEntries: BrowserPrivacyEntry[];
	tabAction(tabId: number, action: BrowserTabAction, opts?: { muted?: boolean }): Promise<void>;
}
