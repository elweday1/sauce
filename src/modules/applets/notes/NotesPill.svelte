<script lang="ts">
	import { onDestroy } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import type { ModuleContext } from '#host';
	import { MatIcon, StatusPill, truncate, type ContextMenuItem } from '#ui';
	import { getNotesContext } from './index.ts';
	import { formatNotePreview, notesStore } from './notes-store.svelte.ts';
	import NotesPanel from './NotesPanel.svelte';

	let {
		ctx,
		active = false,
		orientation: _orientation = 'horizontal',
		onOpenPanel,
		onTogglePanel
	}: {
		ctx?: ModuleContext | null;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
	} = $props();

	notesStore.ensureLoaded();

	const resolvedCtx = $derived(ctx ?? getNotesContext());
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const notes = $derived(notesStore.notes);
	const count = $derived(notes.length);
	const latestPreview = $derived(notes[0] ? formatNotePreview(notes[0].text) : '');

	let popoverOpen = $state(false);
	let pillWidget: unknown = null;
	let destroyed = false;
	onDestroy(() => {
		destroyed = true;
	});

	$effect(() => {
		if (delegateOpen && popoverOpen) popoverOpen = false;
	});

	$effect(() => {
		const activeCtx = resolvedCtx;
		if (!activeCtx || delegateOpen) return;
		return activeCtx.on('notes:toggle', () => {
			popoverOpen = !popoverOpen;
		});
	});

	$effect(() => resolvedCtx?.on('surface:close-all', () => (popoverOpen = false)));

	async function saveClipboardAsNote(): Promise<void> {
		try {
			const clip = await clipboard.readText();
			if (destroyed) return;
			const clean = clip?.trim();
			if (!clean) {
				if (pillWidget) announce(pillWidget, 'Clipboard has no text to save', 'low');
				return;
			}
			const saved = notesStore.add(clean);
			if (saved && pillWidget) {
				announce(pillWidget, `Saved note: ${truncate(formatNotePreview(saved.text), 40)}`, 'medium');
			}
		} catch {
			// Ignore clipboard read errors
		}
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: count > 0 ? `Quick Notes (${count})` : 'Quick Notes', section: true },
		{
			id: 'paste-note',
			label: 'Save Clipboard as Note',
			icon: 'content_paste',
			action: () => void saveClipboardAsNote()
		},
		...(notes.length > 0
			? [
					{ id: 'sep-recent', label: '', separator: true } satisfies ContextMenuItem,
					...notes.slice(0, 3).map(
						(note): ContextMenuItem => ({
							id: `copy-${note.id}`,
							label: `Copy: ${truncate(formatNotePreview(note.text), 28)}`,
							icon: 'content_copy',
							action: () => {
								clipboard.writeText(note.text);
								if (pillWidget) announce(pillWidget, 'Copied note to clipboard', 'medium');
							}
						})
					),
					{ id: 'sep-clear', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'clear',
						label: 'Clear All Notes',
						icon: 'delete_sweep',
						danger: true,
						action: () => {
							notesStore.clear();
							if (pillWidget) announce(pillWidget, 'Cleared all quick notes', 'medium');
						}
					} satisfies ContextMenuItem
				]
			: [])
	]);
</script>

<StatusPill
	bind:open={popoverOpen}
	class={['notes-pill', { 'icon-only': count === 0 }]}
	{active}
	ariaLabel={latestPreview ? `Quick Notes (${count}): ${truncate(latestPreview, 48)}` : 'Quick Notes (empty)'}
	tooltip={active || popoverOpen
		? ''
		: latestPreview
			? `Quick Notes (${count}): ${truncate(latestPreview, 56)} · Right-click for actions`
			: 'Quick Notes · Click to jot down a note'}
	onOpenPanel={delegateOpen}
	menuItems={ctxItems}
	menuLabel="Quick Notes actions"
	onbind={(w) => (pillWidget = w)}
>
	{#snippet popover(close)}
		<NotesPanel presentation="popover" active ctx={resolvedCtx ?? undefined} onClose={close} />
	{/snippet}

	<box spacing={5} valign="center" halign="center">
		<MatIcon
			name="sticky_note_2"
			size={15}
			filled={count > 0}
			class={active || popoverOpen || count > 0 ? 'shell-primary-icon' : ''}
		/>
		{#if count > 0}
			<label class="shell-num">{count}</label>
		{/if}
	</box>
</StatusPill>
