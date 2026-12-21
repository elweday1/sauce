<script lang="ts">
	/**
	 * Universal Grid View Renderer (`src/modules/launcher/views/GridView.svelte`).
	 *
	 * Renders `IRGridView` for any Raycast/Vicinae Grid extension as well as built-in grids.
	 * Uses the native virtualized `Gtk.ListView` wrapper (`VirtualList`) with row descriptors
	 * so only visible grid rows are mounted and recycled while scrolling thousands of icons.
	 */
	import { VirtualList } from '#ui';
	import { resolveIRColor } from '../icons.ts';
	import {
		flattenActionPanel,
		type IRAction,
		type IRGridAspectRatio,
		type IRGridItem,
		type IRGridSection,
		type IRGridView,
		type IRIcon
	} from '../ir.ts';
	import LauncherIcon from './LauncherIcon.svelte';

	let {
		view,
		selectedIndex = 0,
		selectionSource = 'keyboard',
		assetDir,
		onSelectIndex,
		onActivateItem,
		onRunAction
	}: {
		view: IRGridView;
		selectedIndex?: number;
		selectionSource?: 'keyboard' | 'pointer';
		assetDir?: string;
		onSelectIndex: (idx: number, source?: 'keyboard' | 'pointer') => void;
		onActivateItem: (item: IRGridItem) => void;
		onRunAction?: (action: IRAction) => void;
	} = $props();

	let lastPointerX: number | null = null;
	let lastPointerY: number | null = null;
	let keyboardNavActive = false;
	let pointerHoverAllowed = false;
	let virtualListRef = $state<any>(null);

	interface GridEntry {
		key: string;
		item: IRGridItem;
		flatIdx: number;
	}

	type GridRow =
		| {
				kind: 'header';
				key: string;
				title?: string;
				subtitle?: string;
		  }
		| {
				kind: 'items';
				key: string;
				cols: number;
				tileH: number;
				iconW: number;
				iconH: number;
				isMediaCard: boolean;
				entries: GridEntry[];
				padding: number;
		  };

	function dedupeKey(seen: Map<string, number>, raw: string): string {
		const count = seen.get(raw) ?? 0;
		seen.set(raw, count + 1);
		return count === 0 ? raw : `${raw}~${count}`;
	}

	function handlePointerMove(e: { clientX?: number; clientY?: number }) {
		const x = Number(e?.clientX);
		const y = Number(e?.clientY);
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		if (lastPointerX === null || lastPointerY === null) {
			lastPointerX = x;
			lastPointerY = y;
			return;
		}
		if (Math.hypot(x - lastPointerX, y - lastPointerY) > 2) {
			lastPointerX = x;
			lastPointerY = y;
			keyboardNavActive = false;
			pointerHoverAllowed = true;
		}
	}

	function handleTilePointerEnter(flatIdx: number, e: { clientX?: number; clientY?: number }) {
		handlePointerMove(e);
		if (keyboardNavActive || !pointerHoverAllowed) return;
		onSelectIndex(flatIdx, 'pointer');
	}

	const keyedSections = $derived.by(() => {
		const seenSec = new Map<string, number>();
		const seenItem = new Map<string, number>();
		const out: Array<{
			key: string;
			section: IRGridSection;
			items: Array<{ key: string; item: IRGridItem; flatIdx: number }>;
		}> = [];
		let flatIdx = 0;
		for (const section of view.sections) {
			const secKey = dedupeKey(seenSec, section.id);
			const items: Array<{ key: string; item: IRGridItem; flatIdx: number }> = [];
			for (const item of section.items) {
				items.push({
					key: dedupeKey(seenItem, `${secKey}:${item.id}`),
					item,
					flatIdx: flatIdx++
				});
			}
			out.push({ key: secKey, section, items });
		}
		return out;
	});

	const totalItems = $derived(keyedSections.reduce((sum, s) => sum + s.items.length, 0));

	function computeTileHeight(cols: number, aspect?: IRGridAspectRatio): number {
		const baseW = Math.max(72, Math.floor(660 / Math.max(2, Math.min(8, cols))));
		switch (aspect) {
			case '16/9':
				return Math.round((baseW * 9) / 16);
			case '21/9':
				return Math.round((baseW * 9) / 21);
			case '4/3':
				return Math.round((baseW * 3) / 4);
			case '3/2':
				return Math.round((baseW * 2) / 3);
			case '3/4':
				return Math.round((baseW * 4) / 3);
			case '2/3':
				return Math.round((baseW * 3) / 2);
			case '9/16':
				return Math.round((baseW * 16) / 9);
			default:
				return baseW;
		}
	}

	function extractContentColor(content: IRGridItem['content']): string | undefined {
		if (!content || typeof content !== 'object') return undefined;
		if ('color' in content && !('source' in content)) {
			return resolveIRColor(content.color);
		}
		if (
			'value' in content &&
			content.value &&
			typeof content.value === 'object' &&
			'color' in content.value &&
			!('source' in content.value)
		) {
			return resolveIRColor(content.value.color);
		}
		return undefined;
	}

	function extractContentIcon(content: IRGridItem['content']): IRIcon | undefined {
		if (typeof content === 'string') return content;
		if (content && typeof content === 'object') {
			if ('value' in content) {
				const v = content.value;
				if (v && typeof v === 'object' && 'color' in v && !('source' in v)) return undefined;
				return v as IRIcon;
			}
			if ('source' in content) return content;
		}
		return undefined;
	}

	const defaultCols = $derived(Math.max(2, Math.min(8, view.columns ?? 5)));

	const gridModel = $derived.by(() => {
		const rows: GridRow[] = [];
		const flatToRow = new Map<number, number>();
		for (const sec of keyedSections) {
			const section = sec.section;
			if (sec.items.length === 0) continue;
			const cols = Math.max(2, Math.min(8, section.columns ?? defaultCols));
			const aspect = section.aspectRatio ?? view.aspectRatio;
			const tileW = Math.max(72, Math.floor(620 / cols) - 14);
			const tileH = computeTileHeight(cols, aspect);
			const isMediaCard =
				aspect === '16/9' || aspect === '21/9' || aspect === '4/3' || aspect === '3/2';
			const iconW = isMediaCard ? tileW : Math.max(36, Math.min(tileH - 12, 112));
			const iconH = isMediaCard ? tileH : iconW;
			if (section.title || section.subtitle) {
				rows.push({
					kind: 'header',
					key: `h:${sec.key}`,
					title: section.title,
					subtitle: section.subtitle
				});
			}
			for (let i = 0; i < sec.items.length; i += cols) {
				const entries = sec.items.slice(i, i + cols);
				const rowIndex = rows.length;
				for (const entry of entries) flatToRow.set(entry.flatIdx, rowIndex);
				rows.push({
					kind: 'items',
					key: `r:${sec.key}:${i}`,
					cols,
					tileH,
					iconW,
					iconH,
					isMediaCard,
					entries,
					padding: Math.max(0, cols - entries.length)
				});
			}
		}
		return { rows, flatToRow };
	});

	const gridRows = $derived(gridModel.rows);

	$effect(() => {
		const idx = selectedIndex;
		const src = selectionSource;
		if (src !== 'keyboard') return;
		keyboardNavActive = true;
		pointerHoverAllowed = false;
		const rowIndex = gridModel.flatToRow.get(idx);
		if (rowIndex !== undefined && typeof virtualListRef?.scrollToIndex === 'function') {
			try {
				virtualListRef.scrollToIndex(rowIndex);
			} catch {
				// ignore headless scroll errors
			}
		}
	});
</script>

{#if totalItems === 0 && view.isLoading}
	<scrolledwindow
		class="lnch-grid-scroll"
		hexpand={true}
		vexpand={true}
		hscrollbar-policy="never"
		vscrollbar-policy="automatic"
	>
		<box class="lnch-grid-root" orientation="vertical" spacing={10} hexpand={true}>
			<box class="lnch-empty-state" orientation="vertical" spacing={6} halign="center" valign="center" vexpand={true}>
				<spinner spinning={true} />
				<label class="lnch-empty-title" label="Loading…" />
			</box>
		</box>
	</scrolledwindow>
{:else if totalItems === 0}
	{@const emptyActions = flattenActionPanel(view.emptyView?.actions)}
	<scrolledwindow
		class="lnch-grid-scroll"
		hexpand={true}
		vexpand={true}
		hscrollbar-policy="never"
		vscrollbar-policy="automatic"
	>
		<box class="lnch-grid-root" orientation="vertical" spacing={10} hexpand={true}>
			<box class="lnch-empty-state" orientation="vertical" spacing={6} halign="center" valign="center" vexpand={true}>
				<LauncherIcon icon={view.emptyView?.icon} size={32} {assetDir} fallback="grid_view" />
				<label class="lnch-empty-title" label={view.emptyView?.title ?? 'No results'} />
				{#if view.emptyView?.description}
					<label class="muted" label={view.emptyView.description} wrap={true} />
				{/if}
				{#if emptyActions.length > 0 && onRunAction}
					<button
						class="shell-chip sm on"
						focusable
						aria-label={emptyActions[0].title}
						onclick={() => onRunAction?.(emptyActions[0])}
					>
						{#if emptyActions[0].icon}
							<LauncherIcon icon={emptyActions[0].icon} size={14} {assetDir} fallback="refresh" />
						{/if}
						<label label={emptyActions[0].title} />
					</button>
				{/if}
			</box>
		</box>
	</scrolledwindow>
{:else}
	<box
		hexpand={true}
		vexpand={true}
		onpointermovecapture={handlePointerMove}
		onwheelcapture={() => {
			pointerHoverAllowed = false;
		}}
	>
	<VirtualList
		bind:this={virtualListRef}
		items={gridRows}
		class="lnch-grid-list"
		scrollClass="lnch-grid-scroll"
		hexpand={true}
		vexpand={true}
		ariaLabel={view.navigationTitle ?? 'Grid results'}
	>
		{#snippet row(row: GridRow)}
			{#if row.kind === 'header'}
				<box
					class="lnch-grid-section-row"
					orientation="horizontal"
					spacing={8}
					valign="center"
					hexpand={true}
				>
					{#if row.title}
						<label class="lnch-section-header" label={row.title} xalign={0} />
					{/if}
					{#if row.subtitle}
						<label class="caption muted" label={row.subtitle} xalign={0} />
					{/if}
				</box>
			{:else}
				<box
					class="lnch-grid-row"
					orientation="horizontal"
					spacing={8}
					homogeneous={true}
					hexpand={true}
				>
					{#each row.entries as entry (`gi-${entry.key}`)}
						{@const item = entry.item}
						{@const flatIdx = entry.flatIdx}
						{@const swatchColor = extractContentColor(item.content)}
						{@const itemIcon = extractContentIcon(item.content)}
						{@const tileTooltip =
							(item.content && typeof item.content === 'object' && 'tooltip' in item.content
								? item.content.tooltip
								: undefined) ?? item.accessory?.tooltip}
						<button
							class="lnch-grid-tile"
							class:selected={flatIdx === selectedIndex}
							tooltip={tileTooltip}
							aria-label={item.title ?? item.subtitle ?? 'Grid item'}
							hexpand={true}
							onclick={() => {
								onSelectIndex(flatIdx, 'pointer');
								onActivateItem(item);
							}}
							onpointerenter={(e: any) => handleTilePointerEnter(flatIdx, e)}
						>
							<box orientation="vertical" spacing={4} hexpand={true} halign="fill">
								<box
									class="lnch-grid-media"
									height-request={row.tileH}
									hexpand={true}
									halign="fill"
									valign="center"
									style={swatchColor ? `background-color: ${swatchColor};` : undefined}
								>
									{#if !swatchColor}
										<box halign="center" valign="center" hexpand={true} vexpand={true}>
											<LauncherIcon
												icon={itemIcon}
												size={Math.min(row.iconW, row.iconH)}
												width={row.iconW}
												height={row.iconH}
												{assetDir}
												fallback="image"
												radius={8}
											/>
										</box>
									{/if}
								</box>
								{#if item.title || item.subtitle || item.accessory?.icon}
									<box orientation="horizontal" spacing={4} valign="center" hexpand={true}>
										<box orientation="vertical" spacing={1} hexpand={true}>
											{#if item.title}
												<label
													class="lnch-grid-title"
													label={item.title}
													ellipsize="end"
													xalign={row.isMediaCard || item.accessory?.icon ? 0 : 0.5}
													hexpand={true}
												/>
											{/if}
											{#if item.subtitle}
												<label
													class="caption muted"
													label={item.subtitle}
													ellipsize="end"
													xalign={row.isMediaCard || item.accessory?.icon ? 0 : 0.5}
													hexpand={true}
												/>
											{/if}
										</box>
										{#if item.accessory?.icon}
											<LauncherIcon
												icon={item.accessory.icon}
												size={14}
												{assetDir}
												fallback="info"
												radius={3}
											/>
										{/if}
									</box>
								{/if}
							</box>
						</button>
					{/each}
					{#each Array.from({ length: row.padding }) as _, padIdx (`pad-${padIdx}`)}
						<box class="lnch-grid-filler" hexpand={true} />
					{/each}
				</box>
			{/if}
		{/snippet}
	</VirtualList>
	</box>
{/if}
