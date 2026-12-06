export interface WindowThumbEntry {
	id: string;
	appId: string;
	title: string;
	path: string;
	width: number;
	height: number;
	version: number;
}

export interface WindowThumbLookupTarget {
	id: number | string;
	appId?: string;
	title?: string;
}

export interface WindowThumbsContract {
	readonly available: boolean;
	readonly version: number;
	requestCaptureAll(): void;
	requestCaptureApp(appId: string): void;
	requestCaptureWindow(id: number | string): void;
	startStreamApp?(appId: string): void;
	startStreamWindow?(id: number | string): void;
	stopStream?(): void;
	getThumb(win: WindowThumbLookupTarget): WindowThumbEntry | null;
	getThumbPath(win: WindowThumbLookupTarget): string | null;
	getThumbTexture(win: WindowThumbLookupTarget): any | null;
}
