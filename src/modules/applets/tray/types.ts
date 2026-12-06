export type TrayItemVisibility = 'visible' | 'hidden' | 'disabled';

export interface TrayIconPixmap {
	readonly width: number;
	readonly height: number;
	readonly format: 'rgba';
	readonly data: Uint8Array;
}

export interface TrayItemInfo {
	readonly id: string;
	readonly normalizedId: string;
	readonly title: string;
	readonly iconName: string | null;
	readonly iconPixmap: TrayIconPixmap | null;
	readonly tooltip: string;
	readonly visibility: TrayItemVisibility;
	readonly hasMenu: boolean;
	readonly itemIsMenu?: boolean;
}

export interface TrayMenuEntry {
	readonly id: number;
	readonly label: string;
	readonly enabled: boolean;
	readonly visible: boolean;
	readonly isSeparator: boolean;
	readonly toggleType: 'none' | 'checkmark' | 'radio';
	readonly toggleState: number;
	readonly iconName: string | null;
	readonly children: TrayMenuEntry[];
}

export interface TrayContract {
	readonly id?: string;
	readonly items: TrayItemInfo[];
	start?(): void | Promise<void>;
	stop?(): void | Promise<void>;
	activate(id: string, x: number, y: number): Promise<void>;
	secondaryActivate?(id: string, x: number, y: number): Promise<void>;
	scroll?(id: string, delta: number, orientation?: 'horizontal' | 'vertical'): Promise<void>;
	contextMenu(id: string): Promise<TrayMenuEntry[] | void>;
	invokeMenuItem?(id: string, menuItemId: number): Promise<void>;
	setVisibility?(normalizedId: string, vis: TrayItemVisibility): Promise<void>;
}

export interface TrayService extends TrayContract {
	readonly id: string;
	start(): Promise<void>;
	stop(): void;
}
