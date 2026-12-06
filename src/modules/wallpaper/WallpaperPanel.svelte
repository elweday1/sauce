<script lang="ts">
	/**
	 * Reusable Accessible Wallpaper Picker Panel (`src/modules/wallpaper/WallpaperPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'`.
	 * - Fixes `applyWallpaper` method name bug (works with Browse file picker & grid click!).
	 * - Per-monitor display selector (keyed by stable `edidKey`!) when >1 display connected.
	 * - Async thumbnail grid via `#ui/CoverImage` (`requestThumbnail` — zero 4K decode jank!).
	 * - 2D keyboard arrow navigation (`rovingTabIndex({ orientation: 'both' })` + column-aware Up/Down!).
	 */
	import { onMount } from 'svelte';
	import type { ModuleContext, PresentationMode } from '#host';
	import { openFile } from '#sys/dialog';
	import { CoverImage, MatIcon, PopoverHeader } from '#ui';
	import { announce, collectFocusableChildren, rovingTabIndex } from '#ui/a11y';
	import { setup, SignalScope } from '#ui/surface';
	import { wallpaperStore } from './wallpaper-store.svelte.ts';

	let {
		ctx,
		presentation = 'standalone',
		columns = 3,
		gridHeight = 310,
		showHeader = false,
		onback,
		onBack
	}: {
		ctx?: ModuleContext;
		presentation?: PresentationMode;
		columns?: 2 | 3;
		gridHeight?: number;
		showHeader?: boolean;
		onback?: () => void;
		onBack?: () => void;
	} = $props();

	const handleBack = $derived(onback ?? onBack);

	let panelWidget: any = null;
	let searchQuery = $state('');
	let selectedFolder = $state<string>('all');
	const LAZY_BATCH_SIZE = 24;
	let visibleCount = $state(LAZY_BATCH_SIZE);
	let gridHydrated = $state(false);

	const outputTargets = $derived(wallpaperStore.listOutputTargets(ctx));
	const activeTargetPath = $derived(
		wallpaperStore.getWallpaperForTarget(wallpaperStore.selectedTargetEdidKey)
	);

	const filtered = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		return wallpaperStore.items.filter((item) => {
			if (selectedFolder !== 'all' && item.folder !== selectedFolder) return false;
			if (q && !item.name.toLowerCase().includes(q) && !item.folderLabel.toLowerCase().includes(q)) {
				return false;
			}
			return true;
		});
	});

	// Reset progressive window when filter criteria change
	$effect(() => {
		void searchQuery;
		void selectedFolder;
		visibleCount = LAZY_BATCH_SIZE;
	});

	// Clear stale folder filter if a rescan removes that folder
	$effect(() => {
		if (
			selectedFolder !== 'all' &&
			!wallpaperStore.folders.some((f) => f.path === selectedFolder)
		) {
			selectedFolder = 'all';
		}
	});

	// Fall back to 'all' if a previously selected target monitor is unplugged
	$effect(() => {
		const target = wallpaperStore.selectedTargetEdidKey;
		if (
			target !== 'all' &&
			outputTargets.length > 0 &&
			!outputTargets.some((t) => t.edidKey === target)
		) {
			wallpaperStore.selectedTargetEdidKey = 'all';
		}
	});

	const visibleItems = $derived(filtered.slice(0, visibleCount));
	const hasMore = $derived(visibleCount < filtered.length);

	function loadMoreWallpapers(): void {
		if (visibleCount < filtered.length) {
			visibleCount = Math.min(filtered.length, visibleCount + LAZY_BATCH_SIZE);
		}
	}

	const rows = $derived.by(() => {
		const out: Array<Array<(typeof filtered)[number] | null>> = [];
		const list = visibleItems;
		for (let i = 0; i < list.length; i += columns) {
			const row: Array<(typeof filtered)[number] | null> = [];
			for (let c = 0; c < columns; c++) {
				row.push(list[i + c] ?? null);
			}
			out.push(row);
		}
		return out;
	});

	const attachProgressiveScroll = setup((scrollWidget: any) => {
		const scope = new SignalScope();
		const vadj = scrollWidget?.get_vadjustment?.();
		if (vadj && typeof vadj.connect === 'function') {
			const checkLoadMore = () => {
				if (visibleCount >= filtered.length) return;
				const val = Number(vadj.get_value?.() ?? 0);
				const page = Number(vadj.get_page_size?.() ?? 0);
				const upper = Number(vadj.get_upper?.() ?? 0);
				if (upper > 0 && val + page >= upper - 220) {
					loadMoreWallpapers();
				}
			};
			scope.connect(vadj, 'value-changed', checkLoadMore);
			scope.connect(vadj, 'changed', checkLoadMore);
		}
		return () => scope.dispose();
	});

	const activeEngineLabel = $derived(
		wallpaperStore.engines.find((e) => e.id === wallpaperStore.activeEngine)?.label ??
			wallpaperStore.activeEngine
	);

	async function browseCustomWallpaper(): Promise<void> {
		const files = await openFile({
			title: 'Choose Wallpaper',
			filters: [{ name: 'Images', mimeTypes: ['image/*'] }]
		});
		if (files && files[0]) {
			await wallpaperStore.applyWallpaper(files[0], wallpaperStore.selectedTargetEdidKey);
			announce(panelWidget, 'Custom wallpaper applied', 'medium');
		}
	}

	async function applyItem(path: string, name: string): Promise<void> {
		await wallpaperStore.applyWallpaper(path, wallpaperStore.selectedTargetEdidKey);
		announce(panelWidget, `Wallpaper set to ${name}`, 'medium');
	}

	let gridWidget: any = null;
	const attachGridRef = setup((w: any) => {
		gridWidget = w;
		return () => {
			if (gridWidget === w) gridWidget = null;
		};
	});

	/**
	 * Enhances `rovingTabIndex` with true 2D Up/Down column jumps across the N-column wallpaper grid.
	 */
	function handleGridKeyDown(ev: { key: string }): boolean {
		if (ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return false;
		if (!gridWidget) return false;
		const focusables = collectFocusableChildren(gridWidget);
		if (focusables.length === 0) return false;
		// Note: in GJS, `Gtk.Widget.has_focus` is a boolean GObject property (shadows gtk_widget_has_focus).
		const curIdx = focusables.findIndex((f: any) => Boolean(f.has_focus));
		if (curIdx < 0) return false;
		const delta = ev.key === 'ArrowDown' ? columns : -columns;
		const nextIdx = curIdx + delta;
		if (nextIdx >= 0 && nextIdx < focusables.length) {
			focusables[nextIdx]?.grab_focus?.();
			return true;
		}
		return false;
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});

	onMount(() => {
		void wallpaperStore.ensureScanned();
		// Defer heavy 24-card thumbnail grid hydration by 1 frame so modal/popover enter animation stays 60fps
		const t = setTimeout(() => {
			gridHydrated = true;
		}, 16);
		return () => clearTimeout(t);
	});
</script>

<box
	{@attach attachPanel}
	class={['wp-panel', `pres-${presentation}`]}
	orientation="vertical"
	spacing={8}
	accessible-role="region"
	aria-label="Wallpaper gallery"
>
	{#if showHeader}
		<PopoverHeader
			title="Wallpapers"
			subtitle={wallpaperStore.isLightTopStrip ? 'Light top strip detected' : 'Per-display wallpaper manager'}
			icon="wallpaper"
			showBack={presentation === 'subpage' && Boolean(handleBack)}
			onback={() => handleBack?.()}
		/>
	{/if}

	<!-- Top Toolbar: Search + Browse + Shuffle + Refresh -->
	<box spacing={6} valign="center">
		<searchentry
			hexpand
			class="shell-entry wp-search"
			placeholder-text="Filter wallpapers…"
			aria-label="Filter wallpapers"
			text={searchQuery}
			oninput={(val: string) => (searchQuery = val ?? '')}
		/>
		<button
			class="wp-icon-btn"
			focusable
			aria-label="Browse image file"
			tooltip="Browse Image File…"
			onclick={() => void browseCustomWallpaper()}
		>
			<MatIcon name="folder_open" size={16} />
		</button>
		<button
			class="wp-icon-btn"
			focusable
			sensitive={wallpaperStore.items.length > 0}
			aria-label="Random wallpaper"
			tooltip="Random Wallpaper"
			onclick={() => void wallpaperStore.randomWallpaper(wallpaperStore.selectedTargetEdidKey)}
		>
			<MatIcon name="shuffle" size={16} />
		</button>
		<button
			class="wp-icon-btn"
			focusable
			sensitive={!wallpaperStore.scanning}
			aria-label="Rescan wallpaper folders"
			tooltip="Rescan Wallpaper Folders"
			onclick={() => void wallpaperStore.refresh()}
		>
			<MatIcon name="refresh" size={16} />
		</button>
	</box>

	<!-- Per-Monitor Target Selector (keyed by stable edidKey!) -->
	{#if outputTargets.length > 1}
		<scrolledwindow vscrollbar-policy="never" hscrollbar-policy="automatic">
			<box spacing={5} valign="center" accessible-role="group" aria-label="Target display">
				<button
					class="wp-folder-chip"
					class:active={wallpaperStore.selectedTargetEdidKey === 'all'}
					focusable
					aria-pressed={wallpaperStore.selectedTargetEdidKey === 'all'}
					onclick={() => (wallpaperStore.selectedTargetEdidKey = 'all')}
				>
					<box spacing={4} valign="center">
						<MatIcon name="desktop_windows" size={13} />
						<label>All Displays</label>
					</box>
				</button>
				{#each outputTargets as target (target.edidKey)}
					<button
						class="wp-folder-chip"
						class:active={wallpaperStore.selectedTargetEdidKey === target.edidKey}
						focusable
						aria-pressed={wallpaperStore.selectedTargetEdidKey === target.edidKey}
						onclick={() => (wallpaperStore.selectedTargetEdidKey = target.edidKey)}
					>
						<box spacing={4} valign="center">
							<MatIcon name="monitor" size={13} />
							<label>{target.label}</label>
						</box>
					</button>
				{/each}
			</box>
		</scrolledwindow>
	{/if}

	<!-- Engine + Matugen + Count Strip -->
	<box spacing={5} valign="center">
		<button
			class="wp-chip active"
			focusable
			aria-label={`Wallpaper engine ${activeEngineLabel}. Activate to cycle`}
			tooltip="Cycle wallpaper backend engine"
			onclick={() => wallpaperStore.cycleEngine()}
		>
			<box spacing={4} valign="center">
				<MatIcon name="wallpaper" size={13} />
				<label class="wp-chip-lbl">
					{wallpaperStore.preferredEngine === 'auto'
						? `Auto · ${activeEngineLabel}`
						: activeEngineLabel}
				</label>
			</box>
		</button>

		{#if wallpaperStore.matugenAvailable}
			<button
				class="wp-chip"
				class:active={wallpaperStore.matugenSync}
				focusable
				aria-pressed={wallpaperStore.matugenSync}
				tooltip="Sync Material You palette via matugen"
				onclick={() => wallpaperStore.toggleMatugenSync()}
			>
				<box spacing={4} valign="center">
					<MatIcon name="palette" size={13} />
					<label class="wp-chip-lbl">Matugen</label>
				</box>
			</button>
		{/if}

		<box hexpand />
		<label class="shell-pop-sub shell-num">
			{wallpaperStore.scanning ? 'Scanning…' : `${filtered.length} img`}
		</label>
	</box>

	<!-- Folder Filter Chips -->
	{#if wallpaperStore.folders.length > 1}
		<scrolledwindow vscrollbar-policy="never" hscrollbar-policy="automatic">
			<box spacing={5} accessible-role="group" aria-label="Filter by folder">
				<button
					class="wp-folder-chip"
					class:active={selectedFolder === 'all'}
					focusable
					aria-pressed={selectedFolder === 'all'}
					onclick={() => (selectedFolder = 'all')}
				>
					<label>All</label>
				</button>
				{#each wallpaperStore.folders.slice(0, 6) as folder (folder.path)}
					<button
						class="wp-folder-chip"
						class:active={selectedFolder === folder.path}
						focusable
						aria-pressed={selectedFolder === folder.path}
						onclick={() => (selectedFolder = folder.path)}
					>
						<label>{folder.label} ({folder.count})</label>
					</button>
				{/each}
			</box>
		</scrolledwindow>
	{/if}

	<!-- 2D Keyboard-Navigable Async Thumbnail Grid (`#ui/CoverImage`) -->
	{#if !gridHydrated}
		<box height-request={gridHeight} hexpand halign="fill" valign="center">
			<box orientation="vertical" spacing={6} halign="center" valign="center" hexpand vexpand>
				<spinner spinning={true} width-request={20} height-request={20} />
			</box>
		</box>
	{:else if rows.length === 0}
		<box
			class="shell-card wp-empty-card"
			orientation="vertical"
			spacing={8}
			hexpand
			halign="fill"
			valign="center"
			height-request={180}
		>
			<box orientation="vertical" spacing={6} halign="center" valign="center" vexpand>
				{#if wallpaperStore.scanning && wallpaperStore.items.length === 0}
					<spinner spinning={true} width-request={24} height-request={24} />
					<label class="shell-pop-sub">Scanning wallpaper folders…</label>
				{:else if wallpaperStore.items.length > 0}
					<MatIcon name="filter_list_off" size={28} class="shell-muted" />
					<label class="shell-pop-sub">No matching wallpapers</label>
					<button
						class="shell-btn ghost"
						halign="center"
						focusable
						onclick={() => {
							searchQuery = '';
							selectedFolder = 'all';
						}}
					>
						Clear filters
					</button>
				{:else}
					<MatIcon name="image_not_supported" size={28} class="shell-muted" />
					<label class="shell-pop-sub">No wallpapers found</label>
					<label class="shell-pop-sub">Place images in ~/Pictures/Wallpapers or browse</label>
					<button
						class="shell-btn ghost"
						halign="center"
						focusable
						onclick={() => void browseCustomWallpaper()}
					>
						Browse Image…
					</button>
				{/if}
			</box>
		</box>
	{:else}
		<scrolledwindow
			{@attach attachProgressiveScroll}
			class="wp-scroll"
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			height-request={gridHeight}
			propagate-natural-height={false}
		>
			<box
				orientation="vertical"
				spacing={8}
				accessible-role="grid"
				aria-label="Wallpapers"
				{@attach attachGridRef}
				{@attach rovingTabIndex({ orientation: 'horizontal', wrap: false })}
				onkeydown={handleGridKeyDown}
			>
				{#each rows as row, rowIdx (row[0]?.path ?? rowIdx)}
					<box spacing={8} homogeneous={true}>
						{#each row as item, colIdx (item ? item.path : `empty-${rowIdx}-${colIdx}`)}
							{#if item}
								{@const isCurrent = item.path === activeTargetPath}
								{@const isApplying = item.path === wallpaperStore.applyingPath}
								<button
									class="wp-card"
									class:active={isCurrent}
									class:applying={isApplying}
									overflow="hidden"
									focusable
									aria-pressed={isCurrent}
									aria-label={`${item.name} in ${item.folderLabel}${isCurrent ? ', currently active' : ''}`}
									tooltip={`${item.name} (${item.folderLabel})`}
									onclick={() => void applyItem(item.path, item.name)}
								>
									<overlay>
										<CoverImage
											file={item.path}
											width={columns === 3 ? 164 : 170}
											height={columns === 3 ? 100 : 102}
											radius={0}
											scrim="bottom"
											hexpand={true}
										/>
										{#if isCurrent}
											<box
												type="overlay"
												class="wp-active-badge"
												halign="end"
												valign="start"
												margin-top={6}
												margin-end={6}
											>
												<box hexpand vexpand halign="center" valign="center">
													<MatIcon name="check" size={13} />
												</box>
											</box>
										{/if}
										<box
											type="overlay"
											halign="fill"
											valign="end"
											margin-start={8}
											margin-end={8}
											margin-bottom={6}
										>
											<label
												xalign={0}
												hexpand
												ellipsize="end"
												max-width-chars={18}
												class="wp-card-name"
											>
												{item.name}
											</label>
										</box>
									</overlay>
								</button>
							{:else}
								<box />
							{/if}
						{/each}
					</box>
				{/each}
				{#if hasMore}
					<button
						class="shell-btn ghost"
						halign="center"
						focusable
						aria-label={`Load more wallpapers (${visibleItems.length} of ${filtered.length} shown)`}
						onclick={loadMoreWallpapers}
					>
						Load more ({visibleItems.length} / {filtered.length})
					</button>
				{/if}
			</box>
		</scrolledwindow>
	{/if}

	{#if wallpaperStore.statusMessage}
		<label xalign={0} class="shell-accent-text" accessible-role="status">
			{wallpaperStore.statusMessage}
		</label>
	{/if}
</box>
