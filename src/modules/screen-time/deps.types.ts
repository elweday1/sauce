/** Type-only capability contract re-exports + local launcher provider shape (zero runtime coupling). */
export type { WindowInfo, CompositorContract } from '#modules/sauce-compositor/types';
export type { SessionContract } from '#modules/logind-idle/types';
export type { NotificationsContract } from '#modules/notifications/types';
export type { LauncherContract } from '#modules/launcher/types';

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
