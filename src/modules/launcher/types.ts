import type { Unsubscribe } from '#host';
import type {
	IRActionPanel,
	IRIcon,
	IRListAccessory,
	IRListItemDetail,
	IRViewNode
} from './ir.ts';

export * from './ir.ts';

export type SearchCategory =
	| 'app'
	| 'window'
	| 'calc'
	| 'clipboard'
	| 'emoji'
	| 'action'
	| 'file'
	| 'web'
	| 'extension'
	| 'script'
	| 'quicklink'
	| 'snippet'
	| 'krunner'
	| 'rofi'
	| (string & {});

export interface SearchResult {
	readonly id: string;
	readonly provider: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly copyValue?: string;
	readonly icon?: string;
	readonly irIcon?: IRIcon;
	readonly score: number;
	readonly category: SearchCategory;
	readonly accessories?: ReadonlyArray<IRListAccessory>;
	readonly detail?: IRListItemDetail;
	readonly actionPanel?: IRActionPanel;
	/** Optional view pushed onto the launcher navigation stack instead of closing. */
	readonly openView?: (args?: Record<string, string>) => IRViewNode | Promise<IRViewNode>;
	/** Optional command arguments required before execution. */
	readonly arguments?: ReadonlyArray<{
		readonly name: string;
		readonly type: 'text' | 'password' | 'dropdown';
		readonly placeholder: string;
		readonly required?: boolean;
		readonly data?: ReadonlyArray<{ title: string; value: string }>;
	}>;
	activate(args?: Record<string, string>): void | Promise<void>;
}

export interface SearchProvider {
	readonly id: string;
	readonly name: string;
	readonly categories: readonly SearchCategory[];
	readonly priority?: number;
	search(
		text: string,
		category?: SearchCategory,
		signal?: AbortSignal
	): SearchResult[] | Promise<SearchResult[]>;
}

export interface LauncherContract {
	readonly id?: string;
	start?(): void | Promise<void>;
	stop?(): void | Promise<void>;
	query(
		text: string,
		category?: SearchCategory,
		onProgress?: (batch: SearchResult[], complete: boolean) => void
	): Promise<SearchResult[]>;
	registerProvider(provider: SearchProvider): Unsubscribe;
	recordUsage?(itemId: string): void;
	openExternal?(): Promise<boolean>;
	getRecentResults?(): SearchResult[];
	getPinnedItems?(): SearchResult[];
	togglePin?(itemId: string): boolean;
	isPinned?(itemId: string): boolean;
}

export interface LauncherService extends LauncherContract {
	readonly id: string;
	start(): Promise<void>;
	stop(): void;
}
