<script lang="ts">
	import { onDestroy } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { ref } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import { EmptyState, MatIcon, PanelShell, truncate, useDeferredReady } from '#ui';
	import {
		formatNoteAge,
		formatNotePreview,
		notesStore,
		type QuickNote
	} from './notes-store.svelte.ts';

	interface EntryWidgetLike {
		grab_focus?: () => void;
	}

	type UndoSnapshot =
		| { kind: 'single'; note: QuickNote; index: number }
		| { kind: 'clear'; notes: QuickNote[] };

	let {
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		onClose,
		onclose
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
		ctx?: ModuleContext;
	} = $props();

	notesStore.ensureLoaded();

	const handleClose = $derived(onClose ?? onclose);
	const list = useDeferredReady(() => active);

	const notes = $derived(notesStore.notes);
	const count = $derived(notes.length);

	let draft = $state('');
	let editingId = $state<string | null>(null);
	let editDraft = $state('');
	let copiedId = $state<string | null>(null);
	let statusNotice = $state('');
	let undoState = $state<UndoSnapshot | null>(null);
	let nowMs = $state(Date.now());

	let panelWidget: unknown = null;
	let composerEntry: EntryWidgetLike | null = null;
	let editEntry: EntryWidgetLike | null = null;
	let statusTimer: ReturnType<typeof setTimeout> | null = null;
	let undoTimer: ReturnType<typeof setTimeout> | null = null;
	let focusTimer: ReturnType<typeof setTimeout> | null = null;
	let destroyed = false;
	let prevActive = false;

	function clearStatusTimer(): void {
		if (statusTimer !== null) {
			clearTimeout(statusTimer);
			statusTimer = null;
		}
	}

	function clearUndoTimer(): void {
		if (undoTimer !== null) {
			clearTimeout(undoTimer);
			undoTimer = null;
		}
	}

	function clearFocusTimer(): void {
		if (focusTimer !== null) {
			clearTimeout(focusTimer);
			focusTimer = null;
		}
	}

	function flashStatus(msg: string, copiedNoteId: string | null = null): void {
		clearStatusTimer();
		statusNotice = msg;
		copiedId = copiedNoteId;
		statusTimer = setTimeout(() => {
			statusTimer = null;
			statusNotice = '';
			copiedId = null;
		}, 1600);
	}

	function setUndo(snapshot: UndoSnapshot): void {
		clearUndoTimer();
		undoState = snapshot;
		undoTimer = setTimeout(() => {
			undoTimer = null;
			undoState = null;
		}, 6000);
	}

	function dismissUndo(): void {
		clearUndoTimer();
		undoState = null;
	}

	onDestroy(() => {
		destroyed = true;
		clearStatusTimer();
		clearUndoTimer();
		clearFocusTimer();
	});

	$effect(() => {
		if (!active) {
			prevActive = false;
			editingId = null;
			editDraft = '';
			clearStatusTimer();
			statusNotice = '';
			copiedId = null;
			return;
		}
		nowMs = Date.now();
		if (!prevActive) {
			prevActive = true;
			const focusTimerLocal = setTimeout(() => {
				try {
					if (active && !editingId) composerEntry?.grab_focus?.();
				} catch {
					// Ignore focus errors in headless/unmapped states
				}
			}, 50);
			return () => clearTimeout(focusTimerLocal);
		}
	});

	$effect(() => {
		const targetId = editingId;
		if (!targetId) return;
		if (!notes.some((n) => n.id === targetId)) {
			editingId = null;
			editDraft = '';
			return;
		}
		const timer = setTimeout(() => {
			try {
				editEntry?.grab_focus?.();
			} catch {
				// Ignore focus errors in headless/unmapped states
			}
		}, 30);
		return () => clearTimeout(timer);
	});

	const headerSubtitle = $derived(
		statusNotice || `${count} saved note${count === 1 ? '' : 's'}`
	);

	function submitNote(): void {
		const added = notesStore.add(draft);
		if (!added) return;
		draft = '';
		nowMs = Date.now();
		dismissUndo();
		flashStatus('Note saved');
		if (panelWidget) announce(panelWidget, 'Note saved', 'low');
	}

	async function pasteClipboardNote(): Promise<void> {
		try {
			const clip = await clipboard.readText();
			if (destroyed) return;
			const clean = clip?.trim();
			if (!clean) {
				flashStatus('Clipboard is empty');
				if (panelWidget) announce(panelWidget, 'Clipboard is empty', 'low');
				return;
			}
			const added = notesStore.add(clean);
			if (added) {
				nowMs = Date.now();
				dismissUndo();
				flashStatus('Saved from clipboard');
				if (panelWidget) {
					announce(panelWidget, `Saved note from clipboard: ${truncate(formatNotePreview(added.text), 40)}`, 'medium');
				}
			}
		} catch {
			if (!destroyed) flashStatus('Clipboard unavailable');
		}
	}

	function copyNote(note: QuickNote): void {
		clipboard.writeText(note.text);
		flashStatus('Copied to clipboard', note.id);
		if (panelWidget) announce(panelWidget, 'Copied note to clipboard', 'medium');
	}

	function startEdit(note: QuickNote): void {
		editingId = note.id;
		editDraft = note.text;
	}

	function cancelEdit(): void {
		editingId = null;
		editDraft = '';
		clearFocusTimer();
		focusTimer = setTimeout(() => {
			focusTimer = null;
			try {
				composerEntry?.grab_focus?.();
			} catch {
				// Ignore focus errors
			}
		}, 20);
	}

	function commitEdit(): void {
		if (!editingId) return;
		const updated = notesStore.update(editingId, editDraft);
		if (!updated) return;
		editingId = null;
		editDraft = '';
		nowMs = Date.now();
		flashStatus('Note updated');
		if (panelWidget) announce(panelWidget, 'Note updated', 'low');
	}

	function removeNote(note: QuickNote, index: number): void {
		if (editingId === note.id) {
			editingId = null;
			editDraft = '';
		}
		const removed = notesStore.remove(note.id);
		if (!removed) return;
		nowMs = Date.now();
		setUndo({ kind: 'single', note: removed, index });
		if (panelWidget) announce(panelWidget, 'Note deleted', 'low');
	}

	function clearAllNotes(): void {
		if (count === 0) return;
		editingId = null;
		editDraft = '';
		const snapshot = notesStore.clear();
		if (snapshot.length === 0) return;
		nowMs = Date.now();
		setUndo({ kind: 'clear', notes: snapshot });
		if (panelWidget) announce(panelWidget, `Cleared ${snapshot.length} notes`, 'medium');
	}

	function applyUndo(): void {
		const snap = undoState;
		if (!snap) return;
		dismissUndo();
		if (snap.kind === 'single') {
			notesStore.restore(snap.note, snap.index);
			flashStatus('Note restored');
			if (panelWidget) announce(panelWidget, 'Note restored', 'low');
		} else {
			notesStore.restoreAll(snap.notes);
			flashStatus(`Restored ${snap.notes.length} note${snap.notes.length === 1 ? '' : 's'}`);
			if (panelWidget) announce(panelWidget, 'Restored cleared notes', 'medium');
		}
		nowMs = Date.now();
	}

</script>

<PanelShell
	title="Quick Notes"
	subtitle={headerSubtitle}
	icon="sticky_note_2"
	{presentation}
	{onBack}
	{onback}
	onClose={handleClose
		? () => {
				if (editingId) {
					cancelEdit();
					return;
				}
				handleClose();
			}
		: undefined}
	width={356}
	scrollable={notes.length > 0 && list.ready}
	scrollVexpand={presentation === 'tab' || presentation === 'standalone'}
	maxBodyHeight={presentation === 'popover' ? 260 : presentation === 'subpage' ? 340 : undefined}
	class="notes-panel"
	ariaLabel="Quick Notes"
	onbind={(w) => (panelWidget = w)}
>
	{#snippet headerActions()}
		<button
			class="shell-icon-btn sm"
			focusable
			aria-label="Paste clipboard as note"
			tooltip="Paste clipboard as note"
			onclick={() => void pasteClipboardNote()}
		>
			<MatIcon name="content_paste" size={15} />
		</button>
		{#if count > 0}
			<button
				class="shell-icon-btn sm danger"
				focusable
				aria-label="Clear all notes"
				tooltip="Clear all notes"
				onclick={clearAllNotes}
			>
				<MatIcon name="delete_sweep" size={15} />
			</button>
		{/if}
	{/snippet}

	{#snippet top()}
		<box spacing={6} valign="center">
			<entry
				{@attach ref<EntryWidgetLike>((w) => (composerEntry = w))}
				class="shell-entry"
				hexpand
				placeholder-text="Jot down a note…"
				aria-label="New note text"
				text={draft}
				oninput={(v: string) => (draft = v ?? '')}
				onactivate={submitNote}
				onkeydown={(ev) => {
					if (ev.key === 'Escape') {
						if (draft) {
							draft = '';
							ev.preventDefault();
							return true;
						}
						if (presentation === 'popover' && handleClose) {
							handleClose();
							ev.preventDefault();
							return true;
						}
					}
					return false;
				}}
			/>
			<button
				class="shell-chip sm on"
				focusable
				disabled={!draft.trim()}
				aria-label="Add note"
				tooltip="Add note (Enter)"
				onclick={submitNote}
			>
				<label>Add</label>
			</button>
		</box>

		{#if undoState}
			<centerbox class="notes-undo-bar" hexpand>
				<box type="start" spacing={6} valign="center">
					<MatIcon name="history" size={14} class="shell-primary-icon" />
					<label class="shell-pop-sub">
						{undoState.kind === 'single'
							? 'Note deleted'
							: `Cleared ${undoState.notes.length} note${undoState.notes.length === 1 ? '' : 's'}`}
					</label>
				</box>
				<box type="end" spacing={4} valign="center">
					<button
						class="shell-chip sm on"
						focusable
						aria-label="Undo delete"
						onclick={applyUndo}
					>
						Undo
					</button>
					<button
						class="shell-micro-btn"
						focusable
						aria-label="Dismiss undo"
						tooltip="Dismiss"
						onclick={dismissUndo}
					>
						<MatIcon name="close" size={13} />
					</button>
				</box>
			</centerbox>
		{/if}
	{/snippet}

	{#if notes.length === 0}
		<box class="shell-card notes-empty" halign="fill" valign="center">
			<EmptyState
				icon="edit_note"
				iconSize={26}
				title="No notes yet"
				subtitle="Type above and press Enter, or paste from your clipboard."
				margin={0}
			/>
		</box>
	{:else if !list.ready}
		<box class="shell-card notes-empty" halign="fill" valign="center">
			<EmptyState icon="sticky_note_2" title="Loading notes…" margin={0} />
		</box>
	{:else}
		<box orientation="vertical" spacing={6}>
			{#each notes as note, idx (note.id)}
				{#if editingId === note.id}
					<box class="shell-card compact notes-item" hexpand spacing={6} valign="center">
						<entry
							{@attach ref<EntryWidgetLike>((w) => (editEntry = w))}
							class="shell-entry"
							hexpand
							aria-label="Edit note text"
							text={editDraft}
							oninput={(v: string) => (editDraft = v ?? '')}
							onactivate={commitEdit}
							onkeydown={(ev) => {
								if (ev.key === 'Escape') {
									ev.preventDefault();
									cancelEdit();
									return true;
								}
								return false;
							}}
						/>
						<button
							class="shell-icon-btn sm on"
							focusable
							disabled={!editDraft.trim()}
							aria-label="Save edited note"
							tooltip="Save (Enter)"
							onclick={commitEdit}
						>
							<MatIcon name="check" size={14} />
						</button>
						<button
							class="shell-icon-btn sm"
							focusable
							aria-label="Cancel editing note"
							tooltip="Cancel (Esc)"
							onclick={cancelEdit}
						>
							<MatIcon name="close" size={14} />
						</button>
					</box>
				{:else}
					<box class="shell-card compact notes-item" hexpand spacing={8} valign="start">
						<box orientation="vertical" spacing={2} hexpand valign="center">
							<label
								xalign={0}
								hexpand
								wrap
								wrap-mode="word-char"
								max-width-chars={presentation === 'popover' ? 28 : 42}
								class="notes-item-text"
							>
								{note.text}
							</label>
							<label xalign={0} class="notes-item-time shell-num">
								{formatNoteAge(note.updatedMs, nowMs)}
							</label>
						</box>
						<box spacing={3} valign="start" hexpand={false}>
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label={`Copy note: ${truncate(formatNotePreview(note.text), 36)}`}
								tooltip={copiedId === note.id ? 'Copied!' : 'Copy'}
								onclick={() => copyNote(note)}
							>
								<MatIcon
									name={copiedId === note.id ? 'check' : 'content_copy'}
									size={14}
									class={copiedId === note.id ? 'shell-good-icon' : ''}
								/>
							</button>
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label={`Edit note: ${truncate(formatNotePreview(note.text), 36)}`}
								tooltip="Edit"
								onclick={() => startEdit(note)}
							>
								<MatIcon name="edit" size={14} />
							</button>
							<button
								class="shell-icon-btn sm danger"
								focusable
								aria-label={`Delete note: ${truncate(formatNotePreview(note.text), 36)}`}
								tooltip="Delete"
								onclick={() => removeNote(note, idx)}
							>
								<MatIcon name="delete" size={14} />
							</button>
						</box>
					</box>
				{/if}
			{/each}
		</box>
	{/if}
</PanelShell>
