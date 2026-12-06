/**
 * Persisted Quick Notes Store (`src/modules/applets/notes/notes-store.svelte.ts`).
 *
 * - Lazy `JsonStore` initialization (ZERO import-time I/O).
 * - External file watching (`watch: true`) + defensive payload sanitization.
 * - Clean `dispose()` flushing pending writes on module stop.
 */

import { getStateDir, JsonStore } from '#sys/storage';

export interface QuickNote {
	readonly id: string;
	readonly text: string;
	readonly updatedMs: number;
}

interface PersistedNotes {
	notes: QuickNote[];
}

export const MAX_QUICK_NOTES = 50;

function sanitizeNotes(raw: unknown): QuickNote[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: QuickNote[] = [];
	for (const item of raw) {
		if (!item || typeof item !== 'object') continue;
		const rec = item as Partial<QuickNote>;
		if (typeof rec.id !== 'string' || !rec.id) continue;
		if (typeof rec.text !== 'string') continue;
		const text = rec.text.trim();
		if (!text || seen.has(rec.id)) continue;
		seen.add(rec.id);
		const updatedMs =
			typeof rec.updatedMs === 'number' && Number.isFinite(rec.updatedMs) && rec.updatedMs > 0
				? rec.updatedMs
				: Date.now();
		out.push({ id: rec.id, text, updatedMs });
		if (out.length >= MAX_QUICK_NOTES) break;
	}
	return out;
}

/** Formats a compact relative timestamp (pure function — zero background timers). */
export function formatNoteAge(updatedMs: number, nowMs = Date.now()): string {
	if (!Number.isFinite(updatedMs) || updatedMs <= 0) return 'Just now';
	const diffSec = Math.max(0, Math.floor((nowMs - updatedMs) / 1000));
	if (diffSec < 45) return 'Just now';
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr}h ago`;
	const diffDay = Math.floor(diffHr / 24);
	if (diffDay < 7) return `${diffDay}d ago`;
	try {
		return new Date(updatedMs).toLocaleDateString(undefined, {
			month: 'short',
			day: 'numeric'
		});
	} catch {
		return `${diffDay}d ago`;
	}
}

/** Normalizes multi-line note text into a crisp single-line preview. */
export function formatNotePreview(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

class NotesStore {
	#store = $state.raw<JsonStore<PersistedNotes> | null>(null);
	#fallbackNotes = $state.raw<QuickNote[]>([]);
	#seq = 0;

	get notes(): readonly QuickNote[] {
		if (this.#store) {
			return sanitizeNotes(this.#store.current?.notes);
		}
		return this.#fallbackNotes;
	}

	ensureLoaded(): void {
		if (this.#store) return;
		try {
			this.#store = new JsonStore<PersistedNotes>({
				path: `${getStateDir('shell')}/quick_notes.json`,
				defaults: { notes: [] },
				debounceMs: 180,
				watch: true
			});
		} catch {
			// Headless/restricted environments fall back to in-memory #fallbackNotes
		}
	}

	#commit(next: QuickNote[]): void {
		const normalized = next.slice(0, MAX_QUICK_NOTES);
		try {
			this.ensureLoaded();
			if (this.#store) {
				this.#store.set({ notes: normalized });
				return;
			}
		} catch {
			// Fall back to in-memory state if store write fails
		}
		this.#fallbackNotes = normalized;
	}

	add(text: string): QuickNote | null {
		if (typeof text !== 'string') return null;
		const clean = text.trim();
		if (!clean) return null;
		this.ensureLoaded();
		const now = Date.now();
		const note: QuickNote = {
			id: `n-${now}-${++this.#seq}`,
			text: clean,
			updatedMs: now
		};
		this.#commit([note, ...this.notes]);
		return note;
	}

	update(id: string, text: string): QuickNote | null {
		if (!id || typeof text !== 'string') return null;
		const clean = text.trim();
		if (!clean) return null;
		this.ensureLoaded();
		const cur = this.notes;
		const idx = cur.findIndex((n) => n.id === id);
		if (idx < 0) return null;
		const updated: QuickNote = {
			id,
			text: clean,
			updatedMs: Date.now()
		};
		const next = [...cur];
		next[idx] = updated;
		this.#commit(next);
		return updated;
	}

	remove(id: string): QuickNote | null {
		if (!id) return null;
		this.ensureLoaded();
		const cur = this.notes;
		const target = cur.find((n) => n.id === id) ?? null;
		if (!target) return null;
		this.#commit(cur.filter((n) => n.id !== id));
		return target;
	}

	restore(note: QuickNote, index = 0): QuickNote | null {
		if (!note?.id || !note.text?.trim()) return null;
		this.ensureLoaded();
		const cur = this.notes;
		if (cur.some((n) => n.id === note.id)) return null;
		const next = [...cur];
		const insertAt = Math.max(0, Math.min(index, next.length));
		next.splice(insertAt, 0, {
			id: note.id,
			text: note.text.trim(),
			updatedMs: note.updatedMs
		});
		this.#commit(next);
		return note;
	}

	restoreAll(snapshot: readonly QuickNote[]): void {
		const valid = sanitizeNotes(snapshot);
		if (valid.length === 0) return;
		this.ensureLoaded();
		this.#commit(valid);
	}

	clear(): QuickNote[] {
		this.ensureLoaded();
		const prev = [...this.notes];
		if (prev.length === 0) return prev;
		this.#commit([]);
		return prev;
	}

	dispose(): void {
		try {
			this.#store?.destroy();
		} catch {
			// ignore cleanup errors on shutdown
		}
		this.#store = null;
	}
}

export const notesStore = new NotesStore();
