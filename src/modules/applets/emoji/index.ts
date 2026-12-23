import { compileStyleRules } from '#ui';
import { clipboard } from '#sys/desktop';
import { getStateDir, JsonStore } from '#sys/storage';
import { createModuleSlot, type ModuleBehavior } from '#host';
import { EMOJI_BY_ID, type EmojiEntry } from './emoji-data.ts';

export interface EmojiModuleConfig {
	maxRecent?: number;
}

export interface EmojiPersistedState {
	recentIds: string[];
}

const slot = createModuleSlot<EmojiModuleConfig>();
export const getEmojiContext = slot.get;

let storeInstance: JsonStore<EmojiPersistedState> | null = null;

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

export function getRecentEmojiEntries(recentIds: readonly string[] | null | undefined): EmojiEntry[] {
	if (!Array.isArray(recentIds) || recentIds.length === 0) return [];
	const out: EmojiEntry[] = [];
	for (const id of recentIds) {
		const hit = typeof id === 'string' ? EMOJI_BY_ID.get(id) : undefined;
		if (hit) out.push(hit);
	}
	return out;
}

export function selectEmojiEntry(entry: EmojiEntry, maxRecent = 18): void {
	if (!entry?.id || !entry?.copyText) return;
	clipboard.writeText(entry.copyText);
	const store = getEmojiStore();
	const prevIds = Array.isArray(store.current?.recentIds) ? store.current.recentIds : [];
	const limit = Number.isFinite(maxRecent) ? Math.max(6, Math.min(100, Math.trunc(maxRecent))) : 18;
	store.set({ recentIds: [entry.id, ...prevIds.filter((id) => id !== entry.id)].slice(0, limit) });
}

export function removeRecentEmojiId(id: string): void {
	if (!id) return;
	const store = getEmojiStore();
	const prevIds = Array.isArray(store.current?.recentIds) ? store.current.recentIds : [];
	if (prevIds.includes(id)) store.set({ recentIds: prevIds.filter((cur) => cur !== id) });
}

export function clearRecentEmojiHistory(): void {
	getEmojiStore().set({ recentIds: [] });
}

export const emojiModule: ModuleBehavior<EmojiModuleConfig> = {
	start(ctx) {
		slot.bind(ctx);
		return () => {
			storeInstance?.destroy();
			storeInstance = null;
		};
	},
	surfaces: {
		pill: () => import('./EmojiPill.svelte').then((m) => m.default),
		panel: () => import('./EmojiPanel.svelte').then((m) => m.default)
	},
	style: () => import('./styles.ts').then((m) => compileStyleRules(m.appletStyles)),
	ipc(ctx) {
		return {
			recent: () => getRecentEmojiEntries(getEmojiStore().current?.recentIds),
			clearRecent: () => {
				clearRecentEmojiHistory();
				return { cleared: true };
			},
			toggle: () => {
				if (ctx.hasCapability?.('bar-host')) ctx.emit('panel:toggle', { id: 'emoji' });
				else ctx.emit('emoji:toggle');
				return { toggled: true };
			}
		};
	}
};

export default emojiModule;
