/** Local self-contained capability interfaces consumed by `screen-time` (zero cross-module imports). */

export interface WindowInfo {
	readonly id: number | string;
	readonly title: string;
	readonly appId: string;
	readonly workspaceId: number | string | null;
	readonly output: string | null;
	readonly focused: boolean;
	readonly floating: boolean;
	readonly fullscreen: boolean;
	readonly urgent: boolean;
	readonly pid?: number;
	readonly iconName?: string | null;
}

export interface CompositorContract {
	readonly windows: WindowInfo[];
	readonly focusedWindow: WindowInfo | null;
}

export interface SessionContract {
	readonly locked: boolean;
	readonly dpmsOff: boolean;
	readonly suspended: boolean;
}

export interface NotificationsContract {
	notify?(options: {
		appName: string;
		summary: string;
		body?: string;
		appIcon?: string;
		imagePath?: string | null;
		urgency?: 0 | 1 | 2;
		category?: string;
		desktopEntry?: string;
		replacesKey?: string;
		actions?: ReadonlyArray<{ id: string; label: string }>;
		onAction?: (actionId: string) => void;
		onDismiss?: () => void;
	}): number;
}
