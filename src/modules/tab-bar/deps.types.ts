/** Local self-contained capability interfaces consumed by `tab-bar` (zero cross-module or host domain coupling). */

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

// Optional Capability: window-thumbs (used only via ctx.useOptional('window-thumbs'))

export interface WindowThumbLookupTarget {
	readonly id: number | string;
	readonly appId?: string;
	readonly title?: string;
}

export interface WindowThumbsContract {
	readonly available: boolean;
	readonly version: number;
	requestCaptureWindow(id: number | string): void;
	getThumbTexture(win: WindowThumbLookupTarget): any | null;
}
