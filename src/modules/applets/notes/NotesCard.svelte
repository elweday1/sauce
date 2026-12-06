<script lang="ts">
	import { MatIcon, truncate } from '#ui';
	import { formatNotePreview, notesStore } from './notes-store.svelte.ts';

	let {
		host,
		span = 4,
		expanded = false,
		onOpenSubpage,
		onOpenPanel,
		onExpand
	}: {
		host?: { openDetail?: () => void };
		span?: number;
		expanded?: boolean;
		onOpenSubpage?: () => void;
		onOpenPanel?: () => void;
		onExpand?: () => void;
	} = $props();

	notesStore.ensureLoaded();

	const count = $derived(notesStore.notes.length);
	const latest = $derived(notesStore.notes[0] ?? null);
	const latestPreview = $derived(latest ? formatNotePreview(latest.text) : '');
	const cardAriaLabel = $derived(
		latestPreview
			? `Quick Notes, ${count} saved — ${truncate(latestPreview, 64)}`
			: 'Quick Notes — Empty, tap to jot down a note'
	);
	const cardTooltip = $derived(
		latestPreview
			? `Quick Notes (${count}): ${truncate(latestPreview, 80)}`
			: 'Quick Notes · Tap to jot down a note'
	);

	function handleOpen(): void {
		if (host?.openDetail) {
			host.openDetail();
			return;
		}
		(onOpenSubpage ?? onOpenPanel ?? onExpand)?.();
	}
</script>

<button
	class="shell-card compact notes-card"
	class:accent={expanded}
	hexpand
	vexpand
	focusable
	aria-label={cardAriaLabel}
	aria-expanded={expanded}
	tooltip={cardTooltip}
	onclick={handleOpen}
>
	{#if span <= 1}
		<box halign="center" valign="center" hexpand vexpand>
			<MatIcon
				name="sticky_note_2"
				size={18}
				filled={count > 0}
				center
				class={count > 0 ? 'shell-primary-icon' : 'shell-muted'}
			/>
		</box>
	{:else if span === 2}
		<box spacing={6} valign="center" halign="center" hexpand vexpand>
			<MatIcon
				name="sticky_note_2"
				size={16}
				filled={count > 0}
				class={count > 0 ? 'shell-primary-icon' : 'shell-muted'}
			/>
			<label class="tile-compact-lbl" ellipsize="end" width-chars={1}>
				{count > 0 ? `${count}` : 'Notes'}
			</label>
		</box>
	{:else}
		<box orientation="vertical" spacing={4} hexpand valign="center">
			<centerbox hexpand>
				<box type="start" spacing={6} valign="center">
					<MatIcon
						name="sticky_note_2"
						size={16}
						filled={count > 0}
						class={count > 0 ? 'shell-primary-icon' : 'shell-muted'}
					/>
					<label xalign={0} class="tile-title">Quick Notes</label>
					{#if count > 0}
						<label class="shell-badge accent shell-num">{count}</label>
					{/if}
				</box>
				<MatIcon type="end" name="chevron_right" size={16} class="tile-chevron" />
			</centerbox>
			<label
				xalign={0}
				class="shell-pop-sub"
				ellipsize="end"
				width-chars={1}
				max-width-chars={span >= 6 ? 40 : 28}
			>
				{latestPreview || 'Tap to jot down a quick note…'}
			</label>
		</box>
	{/if}
</button>
