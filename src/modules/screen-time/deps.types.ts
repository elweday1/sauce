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

export interface LauncherActionItem {
	readonly kind: 'action';
	readonly id: string;
	readonly title: string;
	readonly icon?: string;
	readonly actionType?: 'callback';
	readonly onAction?: () => void | Promise<void>;
}

export interface LauncherSearchResult {
	readonly id: string;
	readonly provider: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly copyValue?: string;
	readonly icon?: string;
	readonly irIcon?: string;
	readonly score: number;
	readonly category: 'action' | (string & {});
	readonly accessories?: ReadonlyArray<{
		readonly text?: string;
		readonly tag?: { readonly value: string; readonly color?: string };
	}>;
	readonly actionPanel?: {
		readonly title?: string;
		readonly items: ReadonlyArray<LauncherActionItem>;
	};
	activate(args?: Record<string, string>): void | Promise<void>;
}

export interface LauncherSearchProvider {
	readonly id: string;
	readonly name: string;
	readonly categories: readonly ('action' | (string & {}))[];
	readonly priority?: number;
	search(
		text: string,
		category?: 'action' | (string & {}),
		signal?: AbortSignal
	): LauncherSearchResult[] | Promise<LauncherSearchResult[]>;
}

export interface LauncherContract {
	registerProvider(provider: LauncherSearchProvider): () => void;
}
