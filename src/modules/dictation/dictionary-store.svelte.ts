/**
 * Persistent Custom Dictionary Store (`src/modules/dictation/dictionary-store.svelte.ts`).
 *
 * Stores plain user words/names in `${getStateDir('shell')}/dictation_dictionary.json`.
 * Words are encoded into SentencePiece subword tokens for true acoustic boosting in sherpa-onnx.
 */

import { getStateDir, JsonStore } from '#sys/storage';

interface DictionaryFile {
	words?: string[];
}

const persistedStore = new JsonStore<DictionaryFile>({
	path: `${getStateDir('shell')}/dictation_dictionary.json`,
	defaults: { words: [] },
	debounceMs: 120
});

function sanitizeWords(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== 'string') continue;
		const cleaned = item.trim().replace(/\s+/g, ' ');
		if (!cleaned) continue;
		const key = cleaned.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(cleaned);
	}
	return out;
}

class DictationDictionaryStore {
	words = $state<string[]>([]);
	#loaded = false;

	init(): void {
		if (this.#loaded) return;
		this.#loaded = true;
		this.words = sanitizeWords(persistedStore.current?.words);
	}

	getWords(): string[] {
		this.init();
		return [...this.words];
	}

	#persist(): void {
		persistedStore.set({ words: [...this.words] });
	}

	addWord(raw: string): { added: boolean; word: string; words: string[] } {
		this.init();
		const cleaned = raw.trim().replace(/\s+/g, ' ');
		if (!cleaned) return { added: false, word: '', words: [...this.words] };
		const key = cleaned.toLowerCase();
		const existingIdx = this.words.findIndex((w) => w.toLowerCase() === key);
		if (existingIdx >= 0) {
			if (this.words[existingIdx] !== cleaned) {
				const next = [...this.words];
				next[existingIdx] = cleaned;
				this.words = next;
				this.#persist();
				return { added: true, word: cleaned, words: [...this.words] };
			}
			return { added: false, word: cleaned, words: [...this.words] };
		}
		this.words = [...this.words, cleaned];
		this.#persist();
		return { added: true, word: cleaned, words: [...this.words] };
	}

	removeWord(raw: string): { removed: boolean; words: string[] } {
		this.init();
		const key = raw.trim().replace(/\s+/g, ' ').toLowerCase();
		if (!key) return { removed: false, words: [...this.words] };
		const next = this.words.filter((w) => w.toLowerCase() !== key);
		if (next.length === this.words.length) {
			return { removed: false, words: [...this.words] };
		}
		this.words = next;
		this.#persist();
		return { removed: true, words: [...this.words] };
	}
}

export const dictationDictionary = new DictationDictionaryStore();
