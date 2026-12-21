export type MediaLoopStatus = 'None' | 'Track' | 'Playlist';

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
	readonly artUrl: string;
	readonly artLocalPath: string | null;
}

export interface MediaContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly players: MediaPlayerInfo[];
	readonly activePlayer: MediaPlayerInfo | null;
	readonly playing: boolean;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly artUrl: string;
	readonly artLocalPath: string | null;
	readonly positionSec: number;
	readonly durationSec: number;
	readonly canNext: boolean;
	readonly canPrev: boolean;
	readonly canSeek: boolean;
	readonly canShuffle?: boolean;
	readonly canLoop?: boolean;
	readonly shuffle: boolean;
	readonly loopStatus: MediaLoopStatus;
	readonly rate?: number;
	readonly minRate?: number;
	readonly maxRate?: number;
	readonly volume?: number | null;
	readonly canRaise?: boolean;
	readonly canQuit?: boolean;
	playPause(busName?: string): Promise<void>;
	next(): Promise<void>;
	prev(): Promise<void>;
	seek(sec: number): Promise<void>;
	selectPlayer(busName: string): Promise<void>;
	setShuffle?(enabled: boolean): Promise<void>;
	setLoopStatus?(status: MediaLoopStatus): Promise<void>;
	setRate?(rate: number): Promise<void>;
	setVolume?(volume: number): Promise<void>;
	raise?(): Promise<void>;
	quit?(): Promise<void>;
}
