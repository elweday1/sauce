<script lang="ts">
	import { onMount } from 'svelte';
	import { openFile } from 'svelte-gjs/dialogs';
	import { CoverImage, MatIcon } from '../index.js';
	import { wallpaper } from '../../services/wallpaper.svelte.ts';
	import { themeService } from '../../services/theme.svelte.ts';

	async function browseCustomWallpaper() {
		const files = await openFile({
			title: 'Choose Wallpaper',
			filters: [{ name: 'Images', mimeTypes: ['image/*'] }]
		});
		if (files && files[0]) {
			wallpaper.setWallpaper(files[0]);
		}
	}

	let {
		columns = 3,
		gridHeight = 310
	}: {
		columns?: 2 | 3;
		gridHeight?: number;
	} = $props();

	let searchQuery = $state('');
	let selectedFolder = $state<string>('all');

	onMount(() => {
		wallpaper.ensureScanned();
	});

	const filtered = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		return wallpaper.items.filter((item) => {
			if (selectedFolder !== 'all' && item.folder !== selectedFolder) return false;
			if (q && !item.name.toLowerCase().includes(q) && !item.folderLabel.toLowerCase().includes(q)) {
				return false;
			}
			return true;
		});
	});

	// Chunk into N-column rows for a crisp, balanced 16:10 wallpaper grid
	const rows = $derived.by(() => {
		const out: Array<Array<(typeof filtered)[number] | null>> = [];
		const list = filtered.slice(0, 60);
		for (let i = 0; i < list.length; i += columns) {
			const row: Array<(typeof filtered)[number] | null> = [];
			for (let c = 0; c < columns; c++) {
				row.push(list[i + c] ?? null);
			}
			out.push(row);
		}
		return out;
	});

	const activeEngineLabel = $derived(
		wallpaper.engines.find((e) => e.id === wallpaper.activeEngine)?.label ?? wallpaper.activeEngine
	);

	const engineTooltip = $derived.by(() => {
		const avail = wallpaper.engines
			.filter((e) => e.available)
			.map((e) => e.label)
			.join(', ');
		return `Wallpaper Engine: ${wallpaper.preferredEngine === 'auto' ? `Auto (${activeEngineLabel})` : activeEngineLabel}\nDetected: ${avail}\nClick to cycle engine`;
	});
</script>

<box orientation="vertical" spacing={8}>
	<!-- Top Toolbar: Search + Shuffle + Refresh -->
	<box spacing={6} valign="center">
		<searchentry
			hexpand
			class="wp-search"
			placeholder-text="Filter wallpapers…"
			text={searchQuery}
			oninput={(val: string) => (searchQuery = val ?? '')}
		/>
		<button
			class="wp-icon-btn"
			tooltip="Browse Image File…"
			onclick={browseCustomWallpaper}
		>
			<MatIcon name="folder_open" size={16} />
		</button>
		<button
			class="wp-icon-btn"
			tooltip="Random Wallpaper"
			onclick={() => wallpaper.randomWallpaper()}
		>
			<MatIcon name="shuffle" size={16} />
		</button>
		<button
			class="wp-icon-btn"
			tooltip="Rescan Wallpaper Folders"
			onclick={() => wallpaper.refresh()}
		>
			<MatIcon name="refresh" size={16} />
		</button>
	</box>

	<!-- Engine + Folder Chips Strip -->
	<box spacing={5} valign="center">
		<button
			class="wp-chip active"
			tooltip={engineTooltip}
			onclick={() => wallpaper.cycleEngine()}
		>
			<box spacing={4} valign="center">
				<MatIcon name="wallpaper" size={13} />
				<label class="wp-chip-lbl">
					{wallpaper.preferredEngine === 'auto' ? `Auto · ${activeEngineLabel}` : activeEngineLabel}
				</label>
			</box>
		</button>

		<button
			class="wp-chip"
			class:active={themeService.autoWallpaperTheme}
			tooltip="Automatically extract accent colors from wallpaper and hot-swap theme live"
			onclick={() => themeService.toggleAutoWallpaperTheme()}
		>
			<box spacing={4} valign="center">
				<MatIcon name="palette" size={13} />
				<label class="wp-chip-lbl">Auto Theme</label>
			</box>
		</button>

		{#if themeService.extractedPatch}
			<button
				class="wp-chip"
				tooltip="Reset dynamic accent back to default glass theme"
				onclick={() => themeService.resetPalette()}
			>
				<label class="wp-chip-lbl">Reset</label>
			</button>
		{/if}

		<box hexpand />
		<label class="dms-pop-sub dms-num">{filtered.length} img</label>
	</box>

	<!-- Folder Filter Row -->
	{#if wallpaper.folders.length > 1}
		<scrolledwindow vscrollbar-policy="never" hscrollbar-policy="automatic">
			<box spacing={5}>
				<button
					class="wp-folder-chip"
					class:active={selectedFolder === 'all'}
					onclick={() => (selectedFolder = 'all')}
				>
					<label>All</label>
				</button>
				{#each wallpaper.folders.slice(0, 6) as folder (folder.path)}
					<button
						class="wp-folder-chip"
						class:active={selectedFolder === folder.path}
						onclick={() => (selectedFolder = folder.path)}
					>
						<label>{folder.label} ({folder.count})</label>
					</button>
				{/each}
			</box>
		</scrolledwindow>
	{/if}

	<!-- Crisp 2-Column 16:10 HiDPI Thumbnail Grid -->
	{#if rows.length === 0}
		<box class="dms-card" orientation="vertical" spacing={6} halign="center" valign="center" height-request={180}>
			<MatIcon name="image_not_supported" size={28} class="dms-muted-icon" />
			<label class="dms-pop-sub">No wallpapers found</label>
			<label class="dms-pop-sub">Place images in ~/Pictures/Wallpapers or ~/Downloads</label>
		</box>
	{:else}
		<scrolledwindow
			class="wp-scroll"
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			height-request={gridHeight}
			propagate-natural-height={false}
		>
			<box orientation="vertical" spacing={8}>
				{#each rows as row, rowIdx (row[0]?.path ?? rowIdx)}
					<box spacing={8} homogeneous={true}>
						{#each row as item, colIdx (item ? item.path : `empty-${rowIdx}-${colIdx}`)}
							{#if item}
								{@const isCurrent = item.path === wallpaper.currentPath}
								<button
									class="wp-card"
									class:active={isCurrent}
									tooltip={`${item.name} (${item.folderLabel})`}
									onclick={() => wallpaper.applyWallpaper(item.path)}
								>
									<overlay>
										<CoverImage
											file={item.path}
											width={columns === 3 ? 164 : 170}
											height={columns === 3 ? 100 : 102}
											radius={9}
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
			</box>
		</scrolledwindow>
	{/if}

	{#if wallpaper.statusMessage}
		<label xalign={0} class="dms-accent-text">{wallpaper.statusMessage}</label>
	{/if}
</box>
