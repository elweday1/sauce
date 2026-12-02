import { copyToClipboard, getStateDir, JsonStore } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';
import { EMOJI_CATALOG, type EmojiEntry } from './emoji-data.ts';

export interface EmojiModuleConfig {
	maxRecent?: number;
}

export interface EmojiPersistedState {
	recentIds: string[];
}

let activeCtx: ModuleContext<EmojiModuleConfig> | null = null;
let storeInstance: JsonStore<EmojiPersistedState> | null = null;

/** Returns the active module context while the emoji module is started. */
export function getEmojiContext(): ModuleContext<EmojiModuleConfig> | null {
	return activeCtx;
}

/** Lazily returns the persisted recent emoji history store (ZERO import-time I/O). */
export function getEmojiStore(): JsonStore<EmojiPersistedState> {
	if (!storeInstance) {
		storeInstance = new JsonStore<EmojiPersistedState>({
			path: `${getStateDir('shell')}/emoji_recent.json`,
			defaults: { recentIds: [] },
			debounceMs: 100
		});
	}
	return storeInstance;
}

/** Resolves recent {@link EmojiEntry} items from persisted IDs. */
export function getRecentEmojiEntries(recentIds: readonly string[]): EmojiEntry[] {
	if (!recentIds.length) return [];
	const byId = new Map(EMOJI_CATALOG.map((e) => [e.id, e]));
	const out: EmojiEntry[] = [];
	for (const id of recentIds) {
		const hit = byId.get(id);
		if (hit) out.push(hit);
	}
	return out;
}

/** Copies an emoji/symbol entry to clipboard and records it in recent history. */
export function selectEmojiEntry(entry: EmojiEntry, maxRecent = 18): void {
	copyToClipboard(entry.copyText);
	const store = getEmojiStore();
	const next = [entry.id, ...store.current.recentIds.filter((id) => id !== entry.id)].slice(
		0,
		Math.max(6, maxRecent)
	);
	store.set({ recentIds: next });
}

export const emojiModule: ModuleBehavior<EmojiModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
			storeInstance?.destroy();
			storeInstance = null;
		};
	},
	surfaces: {
		pill: () => import('./EmojiPill.svelte').then((m) => m.default),
		panel: () => import('./EmojiPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		return {
			recent: () => getRecentEmojiEntries(getEmojiStore().current.recentIds),
			clearRecent: () => {
				getEmojiStore().set({ recentIds: [] });
				return { cleared: true };
			},
			toggle: () => {
				ctx.emit('emoji:toggle');
				return { toggled: true };
			}
		};
	}
};

export default emojiModule;
