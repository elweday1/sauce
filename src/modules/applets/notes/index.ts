import type { ModuleBehavior, ModuleContext } from '#host';
import { notesStore } from './notes-store.svelte.ts';

let activeCtx: ModuleContext | null = null;

/** Returns the active module context while the notes module is started. */
export function getNotesContext(): ModuleContext | null {
	return activeCtx;
}

export const notesModule: ModuleBehavior = {
	surfaces: {
		inline: () => import('./NotesPill.svelte').then((m) => m.default),
		card: () => import('./NotesCard.svelte').then((m) => m.default),
		detail: () => import('./NotesPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),

	start(ctx) {
		activeCtx = ctx;
		notesStore.ensureLoaded();
		return () => {
			if (activeCtx === ctx) activeCtx = null;
			notesStore.dispose();
		};
	},

	ipc(ctx) {
		return {
			add(...words: string[]) {
				const note = notesStore.add(words.join(' '));
				return { added: Boolean(note), note };
			},
			list() {
				notesStore.ensureLoaded();
				return [...notesStore.notes];
			},
			remove(id: string) {
				const removed = notesStore.remove(id);
				return { removed: Boolean(removed), note: removed };
			},
			clear() {
				notesStore.clear();
				return { cleared: true };
			},
			toggle() {
				const hasBar = Boolean(ctx.getActiveModules?.().some((m) => m.id === 'bar'));
				if (hasBar) {
					ctx.emit('bar:toggle-panel', { id: 'notes' });
				} else {
					ctx.emit('notes:toggle');
				}
				return { toggled: true };
			}
		};
	}
};

export default notesModule;
