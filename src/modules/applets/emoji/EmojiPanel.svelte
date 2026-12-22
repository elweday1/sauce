<script lang="ts">
	import { clipboard } from '#sys/desktop';
	import { announce, rovingTabIndex } from '#ui/a11y';
	import { ref, type UiAttachment } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		EmptyState,
		MatIcon,
		PanelShell,
		truncate,
		useCopyFeedback,
		useDeferredReady,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		EMOJI_CATEGORIES,
		getCategoryLabel,
		searchEmojiCatalog,
		type EmojiCategoryId,
		type EmojiEntry
	} from './emoji-data.ts';
	import {
		clearRecentEmojiHistory,
		getEmojiContext,
		getEmojiStore,
		getRecentEmojiEntries,
		removeRecentEmojiId,
		selectEmojiEntry,
		type EmojiModuleConfig
	} from './index.ts';

	interface SearchEntryLike {
		grab_focus?: () => void;
	}

	let {
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		onClose,
		onclose,
		ctx,
		config
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
		ctx?: ModuleContext<EmojiModuleConfig>;
		config?: EmojiModuleConfig;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getEmojiContext());
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});
	const handleClose = $derived(onClose ?? onclose);

	const store = getEmojiStore();
	const recentEntries = $derived(getRecentEmojiEntries(store.current?.recentIds));
	const recentIdSet = $derived(new Set(recentEntries.map((entry) => entry.id)));

	let query = $state('');
	let category = $state<EmojiCategoryId>('all');
	const copyFb = useCopyFeedback(2500);
	const list = useDeferredReady(() => active);
	let panelWidget: unknown = null;
	let searchEntryWidget: SearchEntryLike | null = null;
	let sharedCellMenu: ContextMenuApi | null = null;
	let activeMenuEntry = $state<EmojiEntry | null>(null);
	let visibleLimit = $state(48);
	let prevActive = false;

	const cellMenuAttachCache = new WeakMap<EmojiEntry, UiAttachment>();

	$effect(() => {
		void query;
		void category;
		visibleLimit = 48;
	});

	$effect(() => {
		if (!active) {
			sharedCellMenu?.close();
			activeMenuEntry = null;
			copyFb.clear();
			prevActive = false;
			return;
		}
		if (!prevActive) {
			prevActive = true;
			const focusTimer = setTimeout(() => {
				try {
					if (active) searchEntryWidget?.grab_focus?.();
				} catch {
					// ignore in headless/unmapped states
				}
			}, 60);
			return () => clearTimeout(focusTimer);
		}
	});

	const results = $derived(searchEmojiCatalog(query, category));
	const visibleResults = $derived(results.slice(0, visibleLimit));
	const remainingResults = $derived(Math.max(0, results.length - visibleResults.length));
	const columns = $derived(presentation === 'tab' || presentation === 'standalone' ? 8 : 6);
	const visibleRecent = $derived(recentEntries.slice(0, columns));
	const activeMenuItems = $derived(activeMenuEntry ? entryMenu(activeMenuEntry) : []);
	const headerSubtitle = $derived(
		copyFb.copiedValue
			? `Copied: ${truncate(copyFb.copiedValue, 28)}`
			: `${results.length} glyph${results.length === 1 ? '' : 's'} available`
	);

	function openCellMenu(entry: EmojiEntry) {
		activeMenuEntry = entry;
		queueMicrotask(() => sharedCellMenu?.open());
	}

	function attachCellMenu(entry: EmojiEntry): UiAttachment {
		let fn = cellMenuAttachCache.get(entry);
		if (!fn) {
			const proxyApi: ContextMenuApi = {
				open: () => openCellMenu(entry),
				close: () => sharedCellMenu?.close(),
				isOpen: () => Boolean(sharedCellMenu?.isOpen?.() && activeMenuEntry?.id === entry.id)
			};
			fn = contextMenuTrigger(() => proxyApi);
			cellMenuAttachCache.set(entry, fn);
		}
		return fn;
	}

	function pickEntry(entry: EmojiEntry) {
		selectEmojiEntry(entry, effectiveConfig.maxRecent);
		copyFb.mark(`${entry.isMaterialIcon ? entry.copyText : entry.glyph} ${entry.name}`, entry.id);
		if (panelWidget) announce(panelWidget, `Copied ${entry.name}`, 'medium');
		if (presentation === 'popover') {
			handleClose?.();
		}
	}

	function entryMenu(entry: EmojiEntry): ContextMenuItem[] {
		const items: ContextMenuItem[] = [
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
					clipboard.writeText(entry.name);
					copyFb.mark(entry.name, `name:${entry.id}`);
					if (panelWidget) announce(panelWidget, `Copied name ${entry.name}`, 'medium');
				}
			}
		];
		if (recentIdSet.has(entry.id)) {
			items.push(
				{ id: 'sep-recent', label: '', separator: true },
				{
					id: 'remove-recent',
					label: 'Remove from Recent',
					icon: 'history_toggle_off',
					action: () => {
						removeRecentEmojiId(entry.id);
						if (panelWidget) announce(panelWidget, `Removed ${entry.name} from recent`, 'low');
					}
				}
			);
		}
		return items;
	}
</script>

{#snippet glyphContent(entry: EmojiEntry)}
	{#if entry.isMaterialIcon}
		<MatIcon name={entry.glyph} size={20} class="shell-primary-icon" />
	{:else}
		<label class="em-glyph">{entry.glyph}</label>
	{/if}
{/snippet}

<PanelShell
	title="Emoji & Symbols"
	subtitle={headerSubtitle}
	icon="mood"
	{presentation}
	{onBack}
	{onback}
	{onClose}
	{onclose}
	width={344}
	spacing={8}
	minBodyHeight={presentation === 'subpage' ? 200 : undefined}
	maxBodyHeight={presentation === 'subpage' ? 320 : presentation === 'popover' ? 256 : undefined}
	scrollVexpand={presentation === 'tab' || presentation === 'standalone'}
	class="em-panel"
	ariaLabel="Emoji, NerdFont, and Material Symbols picker"
	onbind={(w) => (panelWidget = w)}
>
	{#snippet top()}
		<searchentry
			{@attach ref<SearchEntryLike>((w) => (searchEntryWidget = w))}
			class="shell-entry"
			hexpand
			placeholder-text="Search emoji, nerdfont, or icon name…"
			aria-label="Search emoji and symbols"
			value={query}
			oninput={(v: string) => (query = v ?? '')}
			onactivate={() => {
				if (visibleResults.length > 0) pickEntry(visibleResults[0]);
			}}
			onstop-search={() => {
				if (query) query = '';
				else if (presentation === 'popover') handleClose?.();
			}}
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
		{#if list.ready && !query.trim() && visibleRecent.length > 0}
			<box class="shell-card compact" orientation="vertical" spacing={5}>
				<centerbox>
					<label type="start" class="shell-section-label">RECENT</label>
					<button
						type="end"
						class="shell-chip sm"
						focusable
						aria-label="Clear recent emoji history"
						onclick={() => {
							clearRecentEmojiHistory();
							if (panelWidget) announce(panelWidget, 'Cleared recent emoji history', 'medium');
						}}
					>
						Clear
					</button>
				</centerbox>
				<box spacing={4} valign="center">
					{#each visibleRecent as entry (entry.id)}
						<button
							class="em-cell-btn"
							focusable
							aria-label={`Copy recent ${entry.name}`}
							tooltip={`${entry.name} · Click to copy`}
							onclick={() => pickEntry(entry)}
							{@attach attachCellMenu(entry)}
						>
							{@render glyphContent(entry)}
						</button>
					{/each}
				</box>
			</box>
		{/if}
	{/snippet}

	<box class="shell-card compact" orientation="vertical" spacing={6} valign="start">
		{#if !list.ready}
			<EmptyState icon="mood" title="Loading symbols…" margin={22} />
		{:else if results.length === 0}
			<EmptyState icon="search_off" title="No matching emoji or symbols" margin={22} spacing={8}>
				{#snippet action()}
					{#if query.trim() || category !== 'all'}
						<button
							class="shell-chip sm"
							focusable
							aria-label="Reset search and category filter"
							onclick={() => {
								query = '';
								category = 'all';
							}}
						>
							Reset filters
						</button>
					{/if}
				{/snippet}
			</EmptyState>
		{:else}
			<grid column-spacing={4} row-spacing={4} column-homogeneous halign="start">
				{#each visibleResults as entry, idx (entry.id)}
					<button
						col={idx % columns}
						row={Math.floor(idx / columns)}
						class="em-cell-btn"
						focusable
						aria-label={`Copy ${entry.name}`}
						tooltip={`${entry.name} (${getCategoryLabel(entry.category)}) · Click to copy`}
						onclick={() => pickEntry(entry)}
						{@attach attachCellMenu(entry)}
					>
						{@render glyphContent(entry)}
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

	{#snippet footer()}
		<ContextMenu
			items={activeMenuItems}
			label={activeMenuEntry ? `Actions for ${activeMenuEntry.name}` : 'Symbol actions'}
			onbind={(api) => (sharedCellMenu = api)}
		/>
	{/snippet}
</PanelShell>
