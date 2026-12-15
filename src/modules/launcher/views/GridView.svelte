<script lang="ts">
	/**
	 * Universal Grid View Renderer (`src/modules/launcher/views/GridView.svelte`).
	 *
	 * Renders `IRGridView` for Raycast/Vicinae Grid extensions (e.g. `awww-switcher`,
	 * `gif-search`, `@nasser/web` bang grid) as well as built-in Emoji/Symbols grids.
	 */
	import { setup } from '#ui/surface';
	import { resolveIRColor } from '../icons.ts';
	import type { IRGridAspectRatio, IRGridItem, IRGridView, IRIcon } from '../ir.ts';
	import LauncherIcon from './LauncherIcon.svelte';

	let {
		view,
		selectedIndex = 0,
		assetDir,
		onSelectIndex,
		onActivateItem
	}: {
		view: IRGridView;
		selectedIndex?: number;
		assetDir?: string;
		onSelectIndex: (idx: number) => void;
		onActivateItem: (item: IRGridItem) => void;
	} = $props();

	const flatItems = $derived.by(() => {
		const out: Array<{ item: IRGridItem; flatIdx: number; sectionIdx: number }> = [];
		let idx = 0;
		for (let s = 0; s < view.sections.length; s++) {
			for (const item of view.sections[s].items) {
				out.push({ item, flatIdx: idx++, sectionIdx: s });
			}
		}
		return out;
	});

	function getFlatIndex(sectionIdx: number, itemIdx: number): number {
		let offset = 0;
		for (let s = 0; s < sectionIdx; s++) {
			offset += view.sections[s].items.length;
		}
		return offset + itemIdx;
	}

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
		if (content && typeof content === 'object' && 'color' in content && !('source' in content)) {
			return resolveIRColor(content.color);
		}
		return undefined;
	}

	function extractContentIcon(content: IRGridItem['content']): IRIcon | undefined {
		if (typeof content === 'string') return content;
		if (content && typeof content === 'object') {
			if ('value' in content) return content.value;
			if ('source' in content) return content;
		}
		return undefined;
	}

	const defaultCols = $derived(Math.max(2, Math.min(8, view.columns ?? 5)));
	let gridScroller: any = null;

	$effect(() => {
		const idx = selectedIndex;
		const cols = defaultCols;
		const tileH = computeTileHeight(cols, view.aspectRatio);
		if (!gridScroller) return;
		try {
			const adj = gridScroller.get_vadjustment?.();
			if (!adj) return;
			const pageSize = Number(adj.get_page_size?.() ?? 0);
			const upper = Number(adj.get_upper?.() ?? 0);
			const lower = Number(adj.get_lower?.() ?? 0);
			const cur = Number(adj.get_value?.() ?? 0);
			if (pageSize <= 0 || upper <= pageSize) return;
			const row = Math.floor(Math.max(0, idx) / cols);
			const rowH = tileH + 56;
			const estTop = row * rowH + 24;
			const estBottom = estTop + rowH;
			if (estTop < cur) adj.set_value(Math.max(lower, estTop - 8));
			else if (estBottom > cur + pageSize) adj.set_value(Math.min(upper - pageSize, estBottom - pageSize + 8));
		} catch {
			// ignore headless
		}
	});
</script>

<scrolledwindow
	class="lnch-grid-scroll"
	hexpand={true}
	vexpand={true}
	hscrollbar-policy="never"
	vscrollbar-policy="automatic"
	{@attach setup((w) => {
		gridScroller = w;
		return () => {
			if (gridScroller === w) gridScroller = null;
		};
	})}
>
	<box class="lnch-grid-root" orientation="vertical" spacing={10} hexpand={true}>
		{#if flatItems.length === 0}
			<box class="lnch-empty-state" orientation="vertical" spacing={6} halign="center" valign="center" vexpand={true}>
				<LauncherIcon icon={view.emptyView?.icon} size={32} {assetDir} fallback="grid_view" />
				<label class="lnch-empty-title" label={view.emptyView?.title ?? 'No results'} />
				{#if view.emptyView?.description}
					<label class="muted" label={view.emptyView.description} wrap={true} />
				{/if}
			</box>
		{:else}
			{#each view.sections as section, sIdx (`gs-${section.id}-${sIdx}`)}
				{@const cols = Math.max(2, Math.min(8, section.columns ?? defaultCols))}
				{@const aspect = section.aspectRatio ?? view.aspectRatio}
				{@const tileW = Math.max(72, Math.floor(620 / cols) - 14)}
				{@const tileH = computeTileHeight(cols, aspect)}
				{@const isMediaCard = aspect === '16/9' || aspect === '21/9' || aspect === '4/3' || aspect === '3/2'}
				{@const iconW = isMediaCard ? tileW : Math.max(36, Math.min(tileH - 12, 112))}
				{@const iconH = isMediaCard ? tileH : iconW}
				{#if section.items.length > 0}
					<box orientation="vertical" spacing={6} hexpand={true}>
						{#if section.title}
							<box orientation="horizontal" spacing={8} valign="center">
								<label class="lnch-section-header" label={section.title} xalign={0} />
								{#if section.subtitle}
									<label class="caption muted" label={section.subtitle} xalign={0} />
								{/if}
							</box>
						{/if}
						<flowbox
							class="lnch-grid-flow"
							selection-mode="none"
							homogeneous={true}
							min-children-per-line={cols}
							max-children-per-line={cols}
							column-spacing={8}
							row-spacing={8}
							hexpand={true}
						>
							{#each section.items as item, iIdx (`gi-${item.id}-${iIdx}`)}
								{@const flatIdx = getFlatIndex(sIdx, iIdx)}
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
										onSelectIndex(flatIdx);
										onActivateItem(item);
									}}
									onpointerenter={() => onSelectIndex(flatIdx)}
								>
									<box orientation="vertical" spacing={4} hexpand={true} halign="fill">
										<box
											class="lnch-grid-media"
											height-request={tileH}
											hexpand={true}
											halign="fill"
											valign="center"
											style={swatchColor ? `background-color: ${swatchColor};` : undefined}
										>
											{#if !swatchColor}
												<box halign="center" valign="center" hexpand={true} vexpand={true}>
													<LauncherIcon
														icon={itemIcon}
														size={Math.min(iconW, iconH)}
														width={iconW}
														height={iconH}
														{assetDir}
														fallback="image"
														radius={8}
													/>
												</box>
											{/if}
										</box>
										{#if item.title || item.subtitle}
											<box orientation="vertical" spacing={1} hexpand={true}>
												{#if item.title}
													<label
														class="lnch-grid-title"
														label={item.title}
														ellipsize="end"
														xalign={isMediaCard ? 0 : 0.5}
														hexpand={true}
													/>
												{/if}
												{#if item.subtitle}
													<label
														class="caption muted"
														label={item.subtitle}
														ellipsize="end"
														xalign={isMediaCard ? 0 : 0.5}
														hexpand={true}
													/>
												{/if}
											</box>
										{/if}
									</box>
								</button>
							{/each}
						</flowbox>
					</box>
				{/if}
			{/each}
		{/if}
	</box>
</scrolledwindow>
