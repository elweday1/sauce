import { clipboard } from '#sys/desktop';
import { getStateDir, JsonStore } from '#sys/storage';
import type { ModuleBehavior, ModuleContext } from '#host';
import { EMOJI_BY_ID, type EmojiEntry } from './emoji-data.ts';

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
export function getRecentEmojiEntries(
	recentIds: readonly string[] | null | undefined
): EmojiEntry[] {
	if (!Array.isArray(recentIds) || recentIds.length === 0) return [];
	const out: EmojiEntry[] = [];
	for (const id of recentIds) {
		if (typeof id !== 'string') continue;
		const hit = EMOJI_BY_ID.get(id);
		if (hit) out.push(hit);
	}
	return out;
}

/** Copies an emoji/symbol entry to clipboard and records it in recent history. */
export function selectEmojiEntry(entry: EmojiEntry, maxRecent = 18): void {
	if (!entry?.id || !entry?.copyText) return;
	clipboard.writeText(entry.copyText);
	const store = getEmojiStore();
	const prevIds = Array.isArray(store.current?.recentIds) ? store.current.recentIds : [];
	const limit = Number.isFinite(maxRecent) ? Math.max(6, Math.min(100, Math.trunc(maxRecent))) : 18;
	const next = [entry.id, ...prevIds.filter((id) => id !== entry.id)].slice(0, limit);
	store.set({ recentIds: next });
}

/** Removes a single entry ID from persisted recent emoji history. */
export function removeRecentEmojiId(id: string): void {
	if (!id) return;
	const store = getEmojiStore();
	const prevIds = Array.isArray(store.current?.recentIds) ? store.current.recentIds : [];
	if (!prevIds.includes(id)) return;
	store.set({ recentIds: prevIds.filter((cur) => cur !== id) });
}

/** Clears all persisted recent emoji history. */
export function clearRecentEmojiHistory(): void {
	getEmojiStore().set({ recentIds: [] });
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
			recent: () => getRecentEmojiEntries(getEmojiStore().current?.recentIds),
			clearRecent: () => {
				clearRecentEmojiHistory();
				return { cleared: true };
			},
			toggle: () => {
				const hasBar = Boolean(ctx.getActiveModules?.().some((m) => m.id === 'bar'));
				if (hasBar) {
					ctx.emit('bar:toggle-panel', { id: 'emoji' });
				} else {
					ctx.emit('emoji:toggle');
				}
				return { toggled: true };
			}
		};
	}
};

export default emojiModule;
