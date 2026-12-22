<script lang="ts">
	/**
	 * Custom Dictionary Settings Pane (`src/modules/dictation/DictationDictionaryPane.svelte`).
	 *
	 * Lets users add plain words/names for true SentencePiece acoustic detection in sherpa-onnx
	 * (no manual from -> to replacement rules). Reloads the warm daemon automatically on edits.
	 */
	import { setup } from '#gtk';
	import { MatIcon } from '#ui';
	import { dictationDictionary } from './dictionary-store.svelte.ts';
	import { dictationStore } from './dictation-store.svelte.ts';

	let entryRef: any = null;
	let draft = $state('');

	const attachEntry = setup((w: any) => {
		entryRef = w;
		return () => {
			if (entryRef === w) entryRef = null;
		};
	});

	const words = $derived(dictationDictionary.words);

	function submitWord(): void {
		const raw = String(entryRef?.get_text?.() ?? draft).trim();
		if (!raw) return;
		const res = dictationDictionary.addWord(raw);
		draft = '';
		try {
			entryRef?.set_text?.('');
		} catch {
			// ignore
		}
		if (res.added) {
			dictationStore.reloadDaemon();
		}
	}

	function removeWord(word: string): void {
		const res = dictationDictionary.removeWord(word);
		if (res.removed) {
			dictationStore.reloadDaemon();
		}
	}
</script>

<box orientation="vertical" spacing={10} class="dictation-dict-pane">
	<label xalign={0} wrap class="dictation-dict-hint">
		Add names, libraries, or jargon you want the speech recognizer to detect acoustically. Exact casing is preserved automatically.
	</label>

	<box spacing={8} valign="center">
		<entry
			{@attach attachEntry}
			hexpand
			text={draft}
			placeholder-text="Add word or phrase (e.g. PipeWire)"
			onchange={(e: any) => {
				draft = String(e?.detail?.text ?? e?.target?.get_text?.() ?? '');
			}}
			onactivate={() => submitWord()}
		/>
		<button class="dictation-dict-add" onclick={() => submitWord()}>
			<box spacing={5} valign="center">
				<MatIcon name="add" size={16} />
				<label>Add</label>
			</box>
		</button>
	</box>

	{#if words.length > 0}
		<flowbox
			class="dictation-dict-flow"
			selection-mode="none"
			homogeneous={false}
			column-spacing={6}
			row-spacing={6}
			max-children-per-line={8}
			hexpand
		>
			{#each words as word (word.toLowerCase())}
				<box class="dictation-dict-chip" spacing={4} valign="center">
					<label class="dictation-dict-chip-label">{word}</label>
					<button
						class="dictation-dict-chip-remove"
						aria-label={`Remove ${word}`}
						onclick={() => removeWord(word)}
					>
						<MatIcon name="close" size={13} />
					</button>
				</box>
			{/each}
		</flowbox>
	{:else}
		<label xalign={0} class="dictation-dict-empty">No custom words yet.</label>
	{/if}
</box>
