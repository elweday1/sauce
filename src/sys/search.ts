/**
 * Shared text normalization, scoring, and pre-normalized search index.
 *
 * Pre-normalizing candidates once removes repeated `toLowerCase()` / allocation
 * churn on every keystroke across launcher, switcher, emoji, and settings search.
 */

export function normalizeSearchText(input: string): string {
	return input.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Scores how strongly `query` matches `target` (`0` = no match, higher = better).
 * Expects both inputs to be normalized when called in hot loops.
 */
export function scoreTextMatch(rawQuery: string, rawTarget: string, preNormalized = false): number {
	const query = preNormalized ? rawQuery : normalizeSearchText(rawQuery);
	if (!query) return 1;
	const target = preNormalized ? rawTarget : normalizeSearchText(rawTarget);
	if (!target) return 0;

	if (target === query) return 1000;
	if (target.startsWith(query)) return 800 - Math.min(100, target.length - query.length);

	const idx = target.indexOf(query);
	if (idx >= 0) {
		const atBoundary = idx === 0 || /[\s._\-/]/.test(target[idx - 1]);
		return (atBoundary ? 600 : 400) - Math.min(150, idx);
	}

	// Subsequence match fallback (word-boundary bonus).
	let qi = 0;
	let bonus = 0;
	let lastMatch = -2;
	for (let ti = 0; ti < target.length && qi < query.length; ti++) {
		if (target[ti] === query[qi]) {
			if (ti === lastMatch + 1) bonus += 12;
			else if (ti === 0 || /[\s._\-/]/.test(target[ti - 1])) bonus += 18;
			lastMatch = ti;
			qi += 1;
		}
	}
	if (qi !== query.length) return 0;
	return Math.max(1, 120 + bonus - Math.min(80, target.length - query.length));
}

export interface SearchIndexEntry<T> {
	readonly item: T;
	readonly fields: readonly string[];
}

export interface SearchIndex<T> {
	search(query: string, limit?: number): T[];
	readonly size: number;
}

/** Builds a lightweight pre-normalized search index for repeated interactive queries. */
export function createSearchIndex<T>(
	items: readonly T[],
	getFields: (item: T) => readonly string[]
): SearchIndex<T> {
	const entries: SearchIndexEntry<T>[] = items.map((item) => ({
		item,
		fields: getFields(item).map(normalizeSearchText).filter(Boolean)
	}));

	return {
		get size(): number {
			return entries.length;
		},
		search(rawQuery: string, limit = Infinity): T[] {
			const query = normalizeSearchText(rawQuery);
			if (!query) return items.slice(0, limit);
			const scored: Array<{ item: T; score: number }> = [];
			for (const entry of entries) {
				let best = 0;
				for (let i = 0; i < entry.fields.length; i++) {
					const weight = i === 0 ? 1 : 0.78;
					const s = scoreTextMatch(query, entry.fields[i], true) * weight;
					if (s > best) best = s;
				}
				if (best > 0) scored.push({ item: entry.item, score: best });
			}
			scored.sort((a, b) => b.score - a.score);
			const out = new Array<T>(Math.min(limit, scored.length));
			for (let i = 0; i < out.length; i++) out[i] = scored[i].item;
			return out;
		}
	};
}

/** One-shot filter + rank convenience wrapper. */
export function filterAndRank<T>(
	items: readonly T[],
	query: string,
	getFields: (item: T) => readonly string[],
	limit?: number
): T[] {
	return createSearchIndex(items, getFields).search(query, limit);
}
