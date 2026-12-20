<script lang="ts">
	import { onDestroy } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PillPopover,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getNotesContext } from './index.ts';
	import { formatNotePreview, notesStore } from './notes-store.svelte.ts';
	import NotesPanel from './NotesPanel.svelte';

	interface PopoverWidgetLike {
		popup?: () => void;
		popdown?: () => void;
		get_visible?: () => boolean;
	}

	let {
		ctx,
		active = false,
		orientation = 'horizontal',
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
	const isVertical = $derived(orientation === 'vertical');
	const notes = $derived(notesStore.notes);
	const count = $derived(notes.length);
	const latest = $derived(notes[0] ?? null);
	const latestPreview = $derived(latest ? formatNotePreview(latest.text) : '');

	let popoverOpen = $state(false);
	let popoverWidget: PopoverWidgetLike | null = null;
	let pillWidget: unknown = null;
	let ctxMenu: ContextMenuApi | null = null;
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	$effect(() => {
		if (delegateOpen && popoverOpen) {
			popoverOpen = false;
		}
	});

	$effect(() => {
		const activeCtx = resolvedCtx;
		if (!activeCtx || delegateOpen) return;
		return activeCtx.on('notes:toggle', () => {
			handleClick();
		});
	});

	$effect(() => {
		const activeCtx = resolvedCtx;
		if (!activeCtx) return;
		return activeCtx.on('surface:close-all', () => {
			closePopover();
			ctxMenu?.close();
		});
	});

	const pillAriaLabel = $derived(
		latestPreview
			? `Quick Notes (${count}): ${truncate(latestPreview, 48)}`
			: 'Quick Notes (empty)'
	);

	const pillTooltip = $derived(
		latestPreview
			? `Quick Notes (${count}): ${truncate(latestPreview, 56)} · Right-click for actions`
			: 'Quick Notes · Click to jot down a note'
	);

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
		{
			id: 'hdr',
			label: count > 0 ? `Quick Notes (${count})` : 'Quick Notes',
			section: true
		},
		{
			id: 'paste-note',
			label: 'Save Clipboard as Note',
			icon: 'content_paste',
			action: () => {
				void saveClipboardAsNote();
			}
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

	function closePopover(): void {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popoverOpen = false;
	}

	function handleClick(): void {
		if (delegateOpen) {
			delegateOpen();
			return;
		}
		if (popoverOpen) closePopover();
		else popoverOpen = true;
	}

	const attachPill = setup((w: unknown) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});
</script>

<button
	{@attach attachPill}
	class="shell-pill notes-pill"
	class:icon-only={count === 0}
	class:active={active || popoverOpen}
	valign="center"
	halign={isVertical ? 'center' : undefined}
	focusable
	aria-label={pillAriaLabel}
	aria-expanded={active || popoverOpen}
	aria-haspopup={true}
	tooltip={active || popoverOpen ? undefined : pillTooltip}
	onclick={handleClick}
	{@attach contextMenuTrigger(() => ctxMenu)}
>
	<ContextMenu items={ctxItems} label="Quick Notes actions" onbind={(api) => (ctxMenu = api)} />

	<PillPopover
		bind:open={popoverOpen}
		position="bottom"
		onbind={(w) => (popoverWidget = w)}
	>
		<NotesPanel
			presentation="popover"
			active={popoverOpen}
			ctx={resolvedCtx ?? undefined}
			onClose={closePopover}
		/>
	</PillPopover>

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
</button>
