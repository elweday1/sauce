<script lang="ts">
	import { clipboardService } from '../../services/clipboard.svelte.ts';
	import { ActionRow, CoverImage, MatIcon, PopoverHeader, truncate } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();

	let searchText = $state('');

	const filteredPins = $derived.by(() => {
		const q = searchText.trim().toLowerCase();
		if (!q) return clipboardService.pins;
		return clipboardService.pins.filter((p) => p.text.toLowerCase().includes(q));
	});

	const filteredEntries = $derived.by(() => {
		const q = searchText.trim().toLowerCase();
		if (!q) return clipboardService.entries;
		return clipboardService.entries.filter((e) => e.preview.toLowerCase().includes(q));
	});
</script>

<PopoverHeader
	title="Clipboard"
	subtitle={clipboardService.hasCliphist
		? `${clipboardService.entries.length} items${clipboardService.pins.length > 0 ? ` · ${clipboardService.pins.length} pinned` : ''}`
		: 'Install cliphist for full history'}
	showBack
	{onback}
>
	{#snippet actions()}
		<box spacing={4} valign="center">
			<button
				class="dms-icon-btn sm"
				tooltip="Refresh Clipboard"
				onclick={() => void clipboardService.refresh()}
			>
				<MatIcon name="refresh" size={16} />
			</button>
			{#if clipboardService.entries.length > 0}
				<button
					class="dms-icon-btn sm"
					tooltip="Clear Clipboard History (keeps pins)"
					onclick={() => void clipboardService.wipeHistory()}
				>
					<MatIcon name="delete_sweep" size={16} />
				</button>
			{/if}
		</box>
	{/snippet}
</PopoverHeader>

<entry
	placeholder-text="Search clipboard history…"
	text={searchText}
	onchange={(t: string) => (searchText = t)}
/>

<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
	<box orientation="vertical" spacing={8} valign="start">
		{#if filteredPins.length > 0}
			<label xalign={0} class="dms-section-label">PINNED ({filteredPins.length})</label>
			<box class="dms-card compact" orientation="vertical" spacing={2}>
				{#each filteredPins as pin (pin.id)}
					<ActionRow
						tooltip="{truncate(pin.text, 120)} · Click to copy · Right-click to unpin"
						onclick={() => clipboardService.copyPinned(pin)}
						menuItems={[
							{ id: 'copy', label: 'Copy Snippet', icon: 'content_copy', action: () => clipboardService.copyPinned(pin) },
							{ id: 'unpin', label: 'Unpin', icon: 'keep_off', danger: true, action: () => clipboardService.unpin(pin.id) }
						]}
					>
						<box spacing={8} valign="center" hexpand>
							<MatIcon name="push_pin" size={14} class="dms-primary-icon" />
							<label xalign={0} hexpand ellipsize="end" max-width-chars={38}>
								{pin.text.replace(/\s+/g, ' ').trim()}
							</label>
						</box>
					</ActionRow>
				{/each}
			</box>
		{/if}

		{#if filteredEntries.length > 0}
			<label xalign={0} class="dms-section-label">RECENT ({filteredEntries.length})</label>
			<box class="dms-card compact" orientation="vertical" spacing={2}>
				{#each filteredEntries as entry (entry.id)}
					<ActionRow
						tooltip="{entry.preview} · Click to copy · Right-click for actions"
						onclick={() => clipboardService.copyEntry(entry)}
						menuItems={[
							{ id: 'copy', label: 'Copy to Clipboard', icon: 'content_copy', action: () => clipboardService.copyEntry(entry) },
							...(!entry.isImage
								? [{ id: 'pin', label: 'Pin Snippet', icon: 'push_pin', action: () => void clipboardService.pinEntry(entry) }]
								: []),
							{ id: 'del', label: 'Delete Entry', icon: 'delete', danger: true, action: () => void clipboardService.deleteEntry(entry) }
						]}
					>
						<box spacing={8} valign="center" hexpand>
							{#if entry.isImage && entry.thumbPath}
								<CoverImage path={entry.thumbPath} width={40} height={28} radius={6} />
							{:else}
								<MatIcon
									name={entry.isImage ? 'image' : 'notes'}
									size={15}
									class="dms-muted"
								/>
							{/if}
							<label xalign={0} hexpand ellipsize="end" max-width-chars={36}>
								{entry.preview.replace(/\s+/g, ' ').trim()}
							</label>
						</box>
					</ActionRow>
				{/each}
			</box>
		{:else if !clipboardService.loading}
			<box class="dms-card cc-empty-state" orientation="vertical" spacing={6} halign="fill" valign="center" vexpand>
				<MatIcon name="content_paste_off" size={28} class="dms-muted" />
				<label class="dms-pop-title">{searchText ? 'No matching clips' : 'Clipboard is empty'}</label>
				<label class="dms-pop-sub">Copy text or images to see them here</label>
			</box>
		{/if}
	</box>
</scrolledwindow>
