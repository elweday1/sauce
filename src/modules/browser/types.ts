export type BrowserMediaAction =
	| 'play'
	| 'pause'
	| 'toggle'
	| 'next'
	| 'prev'
	| 'seek'
	| 'setRate'
	| 'setVolume';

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

export type BrowserDownloadAction = 'open' | 'show' | 'pause' | 'resume' | 'cancel' | 'erase';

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
	readonly badgeCount: number | null;
	readonly badgeFlag: boolean;
	readonly wakeLockActive: boolean;
	readonly lastAudibleAt: number;
	readonly lastFocusedAt: number;
}

export interface BrowserMediaPlayerInfo {
	readonly id: `browser:tab:${number}` | string;
	readonly tabId: number;
	readonly windowId: number;
	readonly url: string;
	readonly hostname: string;
	readonly siteName: string;
	readonly iconPath: string | null;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly artUrl: string;
	readonly artLocalPath: string | null;
	readonly playing: boolean;
	readonly muted: boolean;
	readonly positionSec: number;
	readonly durationSec: number;
	readonly rate: number;
	readonly volume: number;
	readonly canNext: boolean;
	readonly canPrev: boolean;
	readonly canSeek: boolean;
	readonly updatedAtMs: number;
	readonly isMusic: boolean;
	readonly isCall: boolean;
}

export interface BrowserDownloadInfo {
	readonly id: number;
	readonly filename: string;
	readonly basename: string;
	readonly url: string;
	readonly state: 'in_progress' | 'complete' | 'interrupted';
	readonly paused: boolean;
	readonly bytesReceived: number;
	readonly totalBytes: number;
	readonly progress: number | null;
	readonly speedBps: number;
	readonly etaSec: number | null;
	readonly mime: string;
	readonly exists: boolean;
	readonly startTime: string;
	readonly endTime?: string;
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

export interface BrowserSessionEntry {
	readonly sessionId: string;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly iconPath: string | null;
	readonly closedAtMs: number;
}

export interface BrowserBookmarkEntry {
	readonly id: string;
	readonly title: string;
	readonly url: string;
	readonly folder: string;
	readonly iconPath: string | null;
}

export interface BrowserHistoryEntry {
	readonly id: string;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly visitCount: number;
	readonly lastVisitTime: number;
	readonly iconPath: string | null;
}

export interface BrowserManifestShortcut {
	readonly name: string;
	readonly shortName: string;
	readonly description: string;
	readonly url: string;
	readonly iconUrl: string;
	readonly iconPath: string | null;
}

export interface BrowserManifestShareTarget {
	readonly action: string;
	readonly method: 'GET';
	readonly params: {
		readonly title?: string;
		readonly text?: string;
		readonly url?: string;
	};
}

export interface BrowserManifestProtocolHandler {
	readonly protocol: string;
	readonly url: string;
}

export interface BrowserAppManifest {
	readonly origin: string;
	readonly hostname: string;
	readonly manifestUrl: string;
	readonly id: string;
	readonly name: string;
	readonly shortName: string;
	readonly description: string;
	readonly startUrl: string;
	readonly scope: string;
	readonly display: string;
	readonly themeColor: string | null;
	readonly backgroundColor: string | null;
	readonly iconUrl: string;
	readonly iconPath: string | null;
	readonly iconMaskable: boolean;
	readonly categories: readonly string[];
	readonly shortcuts: readonly BrowserManifestShortcut[];
	readonly shareTarget: BrowserManifestShareTarget | null;
	readonly protocolHandlers: readonly BrowserManifestProtocolHandler[];
	readonly updatedAtMs: number;
}

export interface BrowserSharePayload {
	readonly title?: string;
	readonly text?: string;
	readonly url?: string;
}

export interface BrowserProtocolResolution {
	readonly protocol: string;
	readonly url: string;
	readonly appName: string;
	readonly manifest: BrowserAppManifest | null;
	readonly iconPath: string | null;
}

export interface BrowserWindowHint {
	readonly id?: number | string;
	readonly title?: string;
	readonly appId?: string;
}

export interface BrowserPipInfo {
	tabId: number;
	title: string;
	active: boolean;
}

export interface BrowserContract {
	readonly id: string;
	readonly connected: boolean;
	readonly noTabsEnabled: boolean;
	readonly tabThemeTint?: boolean;
	readonly tabs: BrowserTabInfo[];
	readonly focusedTab: BrowserTabInfo | null;
	readonly mediaPlayers: BrowserMediaPlayerInfo[];
	readonly downloads: BrowserDownloadInfo[];
	readonly activeDownloads: BrowserDownloadInfo[];
	readonly pip?: BrowserPipInfo | null;
	pipToggle?(): Promise<void>;
	readonly privacyEntries: BrowserPrivacyEntry[];
	readonly activeCallTabs: BrowserPrivacyEntry[];
	readonly recentSessions: BrowserSessionEntry[];
	readonly manifests: BrowserAppManifest[];
	readonly activeWakeLockTabs: BrowserTabInfo[];
	findTabForWindow(win: BrowserWindowHint): BrowserTabInfo | null;
	findManifestForUrl(url: string): BrowserAppManifest | null;
	findManifestForWindow(win: BrowserWindowHint): BrowserAppManifest | null;
	launchManifestApp(
		manifest: BrowserAppManifest,
		opts?: { url?: string; newWindow?: boolean }
	): Promise<void>;
	openAppWindow(url: string): Promise<void>;
	shareToManifest(
		manifest: BrowserAppManifest,
		payload: BrowserSharePayload,
		opts?: { newWindow?: boolean }
	): Promise<boolean>;
	resolveProtocolUri(uri: string): BrowserProtocolResolution | null;
	openProtocolUri(uri: string, opts?: { newWindow?: boolean }): Promise<boolean>;
	mediaControl(tabId: number, action: BrowserMediaAction, value?: number): Promise<void>;
	tabAction(tabId: number, action: BrowserTabAction, opts?: { muted?: boolean }): Promise<void>;
	navigate(url: string, opts?: { tabId?: number; newWindow?: boolean; normal?: boolean }): Promise<void>;
	downloadAction(downloadId: number, action: BrowserDownloadAction): Promise<void>;
	listBookmarks(forceRefresh?: boolean): Promise<BrowserBookmarkEntry[]>;
	bookmarkAdd(url: string, title?: string): Promise<void>;
	bookmarkRemove(target: { id?: string; url?: string } | string): Promise<void>;
	searchHistory(query: string, limit?: number): Promise<BrowserHistoryEntry[]>;
	restoreSession(sessionId?: string): Promise<void>;
	setNoTabsEnabled(enabled: boolean): Promise<void>;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
}
