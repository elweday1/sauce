<script lang="ts">
	import { announce, copyToClipboard, focusOnMount, rovingTabIndex, setup } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ContextMenu,
		MatIcon,
		PopoverHeader,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		EMOJI_CATEGORIES,
		searchEmojiCatalog,
		type EmojiCategoryId,
		type EmojiEntry
	} from './emoji-data.ts';
	import {
		getEmojiContext,
		getEmojiStore,
		getRecentEmojiEntries,
		selectEmojiEntry,
		type EmojiModuleConfig
	} from './index.ts';

	let {
		presentation = 'popover',
		onBack,
		onback,
		onClose,
		ctx,
		config
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		ctx?: ModuleContext<EmojiModuleConfig>;
		config?: EmojiModuleConfig;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getEmojiContext());
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const store = getEmojiStore();
	const recentEntries = $derived(getRecentEmojiEntries(store.current.recentIds));

	let query = $state('');
	let category = $state<EmojiCategoryId>('all');
	let lastCopied = $state<string>('');
	let panelWidget: any = null;
	let sharedCellMenu: ContextMenuApi | null = null;
	let activeMenuEntry = $state<EmojiEntry | null>(null);
	let visibleLimit = $state(48);

	$effect(() => {
		void query;
		void category;
		visibleLimit = 48;
	});

	const results = $derived(searchEmojiCatalog(query, category));
	const visibleResults = $derived(results.slice(0, visibleLimit));
	const remainingResults = $derived(Math.max(0, results.length - visibleResults.length));
	const columns = $derived(presentation === 'popover' ? 6 : 8);
	const activeMenuItems = $derived(activeMenuEntry ? entryMenu(activeMenuEntry) : []);

	function openCellMenu(entry: EmojiEntry) {
		activeMenuEntry = entry;
		queueMicrotask(() => sharedCellMenu?.open());
	}

	function pickEntry(entry: EmojiEntry) {
		selectEmojiEntry(entry, effectiveConfig.maxRecent);
		lastCopied = `${entry.isMaterialIcon ? entry.copyText : entry.glyph} ${entry.name}`;
		announce(panelWidget, `Copied ${entry.name}`, 'medium');
		if (presentation === 'popover') {
			onClose?.();
		}
	}

	function entryMenu(entry: EmojiEntry): ContextMenuItem[] {
		return [
			{ id: 'hdr', label: entry.name, section: true },
			{
				id: 'copy-glyph',
				label: entry.isMaterialIcon ? `Copy "${entry.copyText}"` : `Copy ${entry.glyph}`,
				icon: 'content_copy',
				action: () => pickEntry(entry)
			},
			{
				id: 'copy-name',
				label: 'Copy Label Name',
				icon: 'label',
				action: () => {
					copyToClipboard(entry.name);
					announce(panelWidget, `Copied name ${entry.name}`, 'medium');
				}
			}
		];
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="em-panel"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 344 : undefined}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	accessible-role="region"
	aria-label="Emoji, NerdFont, and Material Symbols picker"
>
	<PopoverHeader
		title="Emoji & Symbols"
		subtitle={lastCopied ? `Copied: ${lastCopied}` : `${results.length} glyphs available`}
		icon="mood"
		{showBack}
		onback={handleBack}
	/>

	<searchentry
		{@attach focusOnMount()}
		class="shell-entry"
		hexpand
		placeholder-text="Search emoji, nerdfont, or icon name…"
		aria-label="Search emoji and symbols"
		value={query}
		oninput={(v: string) => (query = v)}
	/>

	<!-- Category Filter Bar -->
	<scrolledwindow vscrollbar-policy="never" hscrollbar-policy="automatic">
		<box
			spacing={4}
			valign="center"
			accessible-role="tab-list"
			aria-label="Symbol categories"
			{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
		>
			{#each EMOJI_CATEGORIES as cat (cat.id)}
				{@const selected = category === cat.id}
				<button
					class="shell-chip sm em-cat-btn"
					class:on={selected}
					focusable
					role="tab"
					aria-selected={selected}
					aria-label={`Category ${cat.label}`}
					onclick={() => (category = cat.id)}
				>
					<box spacing={4} valign="center">
						<MatIcon name={cat.icon} size={13} />
						<label>{cat.label}</label>
					</box>
				</button>
			{/each}
		</box>
	</scrolledwindow>

	<!-- Recent Picks Strip (only when not searching) -->
	{#if !query.trim() && recentEntries.length > 0}
		<box class="shell-card compact" orientation="vertical" spacing={5}>
			<centerbox>
				<label type="start" class="shell-section-label">RECENT</label>
				<button
					type="end"
					class="shell-chip sm"
					focusable
					aria-label="Clear recent emoji history"
					onclick={() => {
						store.set({ recentIds: [] });
						announce(panelWidget, 'Cleared recent emoji history', 'medium');
					}}
				>
					Clear
				</button>
			</centerbox>
			<box spacing={4} valign="center">
				{#each recentEntries.slice(0, 7) as entry (entry.id)}
					<button
						class="em-cell-btn"
						focusable
						aria-label={`Copy recent ${entry.name}`}
						tooltip={`${entry.name} · Click to copy`}
						onclick={() => pickEntry(entry)}
					>
						{#if entry.isMaterialIcon}
							<MatIcon name={entry.glyph} size={19} />
						{:else}
							<label class="em-glyph">{entry.glyph}</label>
						{/if}
					</button>
				{/each}
			</box>
		</box>
	{/if}

	<!-- Categorized Searchable Grid -->
	<scrolledwindow
		vexpand={presentation === 'tab'}
		max-content-height={presentation === 'popover' || presentation === 'subpage' ? 244 : undefined}
		propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
		vscrollbar-policy="automatic"
		hscrollbar-policy="never"
	>
		<box class="shell-card compact" orientation="vertical" spacing={6} valign="start">
			{#if results.length === 0}
				<box orientation="vertical" spacing={6} halign="center" margin={22}>
					<MatIcon name="search_off" size={24} class="shell-muted" />
					<label class="shell-muted">No matching emoji or symbols</label>
				</box>
			{:else}
				<grid column-spacing={4} row-spacing={4} column-homogeneous>
					{#each visibleResults as entry, idx (entry.id)}
						<button
							col={idx % columns}
							row={Math.floor(idx / columns)}
							class="em-cell-btn"
							focusable
							aria-label={`Copy ${entry.name}`}
							tooltip={`${entry.name} (${entry.category}) · Click to copy`}
							onclick={() => pickEntry(entry)}
							onrightclick={() => openCellMenu(entry)}
						>
							{#if entry.isMaterialIcon}
								<MatIcon name={entry.glyph} size={20} class="shell-primary-icon" />
							{:else}
								<label class="em-glyph">{entry.glyph}</label>
							{/if}
						</button>
					{/each}
				</grid>
				{#if remainingResults > 0}
					<button
						class="shell-btn ghost"
						halign="center"
						margin-top={4}
						focusable
						aria-label={`Show more symbols (${remainingResults} remaining)`}
						onclick={() => (visibleLimit += 48)}
					>
						Show more ({remainingResults} remaining)
					</button>
				{/if}
			{/if}
		</box>
	</scrolledwindow>

	<ContextMenu
		items={activeMenuItems}
		label={activeMenuEntry ? `Actions for ${activeMenuEntry.name}` : 'Symbol actions'}
		onbind={(api) => (sharedCellMenu = api)}
	/>
</box>
