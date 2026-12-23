import { compileStyleRules } from '#ui';
import { createModuleSlot, type ModuleBehavior } from '#host';
import { notesStore } from './notes-store.svelte.ts';

const slot = createModuleSlot();
export const getNotesContext = slot.get;

export const notesModule: ModuleBehavior = {
	surfaces: {
		inline: () => import('./NotesPill.svelte').then((m) => m.default),
		card: () => import('./NotesCard.svelte').then((m) => m.default),
		detail: () => import('./NotesPanel.svelte').then((m) => m.default)
	},
	style: () => import('./styles.ts').then((m) => compileStyleRules(m.appletStyles)),

	start(ctx) {
		slot.bind(ctx);
		notesStore.ensureLoaded();
		return () => notesStore.dispose();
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
				if (ctx.hasCapability?.('bar-host')) ctx.emit('panel:toggle', { id: 'notes' });
				else ctx.emit('notes:toggle');
				return { toggled: true };
			}
		};
	}
};

export default notesModule;
