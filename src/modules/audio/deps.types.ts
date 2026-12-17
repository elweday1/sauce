/** Local self-contained capability interfaces consumed by `applets/audio` (zero cross-module or host domain coupling). */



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
	readonly pid?: number;
	readonly endpointId?: number | string;
	readonly volume: number;
	readonly muted: boolean;
	readonly active: boolean;
	readonly audible?: boolean;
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

// Optional Capability: media (resolved dynamically via useOptional('media') to avoid manifest cycles)

export interface MediaPlayerInfo {
	readonly busName: string;
	readonly identity: string;
	readonly desktopEntry?: string;
	readonly pid?: number | null;
	readonly tabId?: number;
	readonly url?: string;
	readonly source?: 'mpris' | 'browser';
	readonly playing: boolean;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly artUrl?: string;
	readonly artLocalPath: string | null;
}

export interface MediaContract {
	readonly id: string;
	readonly players: readonly MediaPlayerInfo[];
	readonly activePlayer: MediaPlayerInfo | null;
	readonly playing: boolean;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly artLocalPath: string | null;
}

// Optional Capability: browser (resolved dynamically via useOptional('browser'))

export interface BrowserTabInfo {
	readonly id: number;
	readonly windowId: number;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly siteName: string;
	readonly iconPath: string | null;
	readonly favIconUrl: string;
	readonly active: boolean;
	readonly focused: boolean;
	readonly audible: boolean;
	readonly muted: boolean;
	readonly loading: boolean;
	readonly pinned: boolean;
	readonly themeColor: string | null;
	readonly lastAudibleAt: number;
	readonly lastFocusedAt: number;
}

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

export interface BrowserWindowHint {
	readonly id?: number | string;
	readonly title?: string;
	readonly appId?: string;
}

export interface BrowserContract {
	readonly id: string;
	readonly connected: boolean;
	readonly tabs: BrowserTabInfo[];
	readonly privacyEntries: BrowserPrivacyEntry[];
	findTabForWindow(win: BrowserWindowHint): BrowserTabInfo | null;
}
