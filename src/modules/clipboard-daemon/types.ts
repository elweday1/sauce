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
