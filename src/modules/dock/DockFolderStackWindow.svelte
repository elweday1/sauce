<script lang="ts">
	/**
	 * Standalone LayerShell popup window for the unified Recents Dock Stack.
	 *
	 * Mounted as a top-level sibling of the dock `<window>` via `DockPopupWindow`
	 * so GTK4/Wayland treats it as a real LayerShell overlay surface with zero `xdg_popup` grab,
	 * making cross-app `nativeDragSource` file dragging completely reliable.
	 */
	import { untrack, type Snippet } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { exec } from '#sys/process';
	import { trash, watch } from '#sys/fs';
	import { nativeDragSource } from '#ui/gestures';
	import type { UiAttachment } from '#ui/surface';
	import { CoverImage, MatIcon, openUriInAppScope, useCopyFeedback } from '#ui';
	import type { DockPosition } from './dock-store.svelte.ts';
	import DockPopupWindow from './DockPopupWindow.svelte';
	import {
		fetchRecentItems,
		formatBytes,
		formatRelTime,
		resolveWatchedFolders,
		type RecentItem,
		type RecentsFolderSource
	} from './recents-helper.ts';

	interface ClipboardEntryLike {
		readonly id: string;
		readonly kind: 'text' | 'image';
		readonly preview: string;
		readonly text?: string;
		readonly imagePath?: string;
		readonly size: number;
		readonly timestamp: number;
	}

	interface ShelvedItemLike {
		id: string;
		title: string;
		detail: string;
		statusNote: string;
		icon: string;
		progress: number;
		actions: ReadonlyArray<{
			id: string;
			label: string;
			icon?: string;
			onActivate: () => void | Promise<void>;
		}>;
	}

	let {
		folderPaths,
		iconSize = 38,
		position = 'bottom',
		exclusivity = 'ignore',
		monitor = undefined,
		anchor = undefined,
		marginLeft = undefined,
		marginRight = undefined,
		marginTop = undefined,
		marginBottom = undefined,
		titleOverride = undefined,
		iconOverride = undefined,
		openUriOverride = undefined,
		isTrash = false,
		onEmptyTrash = undefined,
		clipboardService = null,
		shelvedItems = [],
		onUnshelve = undefined,
		onclose
	}: {
		folderPaths: readonly string[];
		iconSize?: number;
		position?: DockPosition | 'top';
		exclusivity?: 'ignore' | 'normal';
		monitor?: any;
		anchor?: string;
		marginLeft?: number;
		marginRight?: number;
		marginTop?: number;
		marginBottom?: number;
		titleOverride?: string;
		iconOverride?: string;
		openUriOverride?: string;
		isTrash?: boolean;
		onEmptyTrash?: () => void;
		clipboardService?: {
			readonly entries: readonly ClipboardEntryLike[];
			select(id: string): Promise<void>;
			remove?(id: string): Promise<void>;
			refresh?(): Promise<void>;
		} | null;
		shelvedItems?: readonly ShelvedItemLike[];
		onUnshelve?: (id: string) => void;
		onclose?: () => void;
	} = $props();

	let allItems = $state<RecentItem[]>([]);
	let existingFolders = $state<RecentsFolderSource[]>([]);
	let totalVisibleCount = $state(0);
	let activeFilter = $state<string>('__all__');
	let dragOutActive = false;
	let refreshGen = 0;
	const dragSourceCache = new Map<string, UiAttachment>();
	const copiedPath = useCopyFeedback(1000);
	const copiedClip = useCopyFeedback(1000);

	const watchedFolders = $derived(resolveWatchedFolders(folderPaths));
	const headerTitle = $derived(
		titleOverride ?? (watchedFolders.length === 1 ? watchedFolders[0].label : 'Recents')
	);
	const headerIcon = $derived(iconOverride ?? (isTrash ? 'delete' : 'history'));
	const clipboardItems = $derived(
		!isTrash && clipboardService ? clipboardService.entries.slice(0, 24) : []
	);
	const hasClipboard = $derived(!isTrash && Boolean(clipboardService));
	const showFilterChips = $derived(!isTrash && (existingFolders.length > 1 || hasClipboard));
	const isClipboardTab = $derived(activeFilter === '__clipboard__');
	const isAllTab = $derived(activeFilter === '__all__');

	type UnifiedFeedItem =
		| { kind: 'file'; key: string; mtimeMs: number; file: RecentItem }
		| { kind: 'clip'; key: string; mtimeMs: number; clip: ClipboardEntryLike };

	function dedupeKey(seen: Map<string, number>, raw: string): string {
		const count = seen.get(raw) ?? 0;
		seen.set(raw, count + 1);
		return count === 0 ? raw : `${raw}#${count}`;
	}

	function withRenderKeys<T>(list: readonly T[], getKey: (item: T, idx: number) => string) {
		const seen = new Map<string, number>();
		return list.map((item, idx) => ({ item, renderKey: dedupeKey(seen, getKey(item, idx)) }));
	}

	const clipboardRows = $derived(withRenderKeys(clipboardItems, (e, i) => String(e.id || i)));
	const shelvedRows = $derived(withRenderKeys(shelvedItems, (s, i) => String(s.id || i)));
	const existingFolderRows = $derived(withRenderKeys(existingFolders, (f, i) => String(f.path || i)));

	const unifiedAllItems = $derived.by<UnifiedFeedItem[]>(() => {
		const seen = new Map<string, number>();
		const out: UnifiedFeedItem[] = allItems.map((file, idx) => ({
			kind: 'file',
			key: dedupeKey(seen, `f:${file.path || idx}`),
			mtimeMs: file.mtimeMs,
			file
		}));
		if (hasClipboard) {
			for (let idx = 0; idx < clipboardItems.length; idx++) {
				const clip = clipboardItems[idx]!;
				out.push({
					kind: 'clip',
					key: dedupeKey(seen, `c:${clip.id || idx}`),
					mtimeMs: clip.timestamp || 0,
					clip
				});
			}
		}
		out.sort((a, b) => b.mtimeMs - a.mtimeMs);
		return out.slice(0, 40);
	});

	const filteredItems = $derived(
		isAllTab || isClipboardTab
			? allItems
			: allItems.filter((it) => it.sourcePath === activeFilter)
	);
	const filteredRows = $derived(withRenderKeys(filteredItems, (it, i) => String(it.path || i)));
	const effectiveCount = $derived(
		isClipboardTab
			? clipboardItems.length
			: isAllTab
				? totalVisibleCount + clipboardItems.length
				: filteredItems.length
	);
	const openTargetUri = $derived(
		openUriOverride ??
			(isClipboardTab
				? ''
				: activeFilter !== '__all__'
					? `file://${activeFilter}`
					: existingFolders[0]?.path
						? `file://${existingFolders[0].path}`
						: watchedFolders[0]?.path
							? `file://${watchedFolders[0].path}`
							: '')
	);
	const resizeKey = $derived(
		`${activeFilter}:${unifiedAllItems.length}:${clipboardItems.length}:${filteredItems.length}:${shelvedItems.length}`
	);

	async function refresh(): Promise<void> {
		const gen = ++refreshGen;
		const folders = watchedFolders;
		if (folders.length === 0) {
			allItems = [];
			existingFolders = [];
			totalVisibleCount = 0;
			return;
		}
		const result = await fetchRecentItems(folders, {
			perFolderStatLimit: 64,
			totalLimit: 40,
			isStale: () => gen !== refreshGen
		});
		if (gen !== refreshGen) return;
		allItems = result.items;
		existingFolders = result.existingFolders;
		totalVisibleCount = result.totalVisibleCount;
		if (activeFilter !== '__all__' && !result.existingFolders.some((f) => f.path === activeFilter)) {
			activeFilter = '__all__';
		}
	}

	$effect(() => {
		void watchedFolders.map((f) => f.path).join('\0');
		const folders = watchedFolders;
		let disposed = false;
		let debounceTimer: ReturnType<typeof setTimeout> | null = null;
		const stops: Array<() => void> = [];

		untrack(() => {
			void refresh();
			if (hasClipboard) void clipboardService?.refresh?.();
		});

		const scheduleRefresh = () => {
			if (disposed) return;
			if (debounceTimer !== null) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				debounceTimer = null;
				if (!disposed) void refresh();
			}, 180);
		};

		for (const folder of folders) {
			try {
				const stop = watch(folder.path, scheduleRefresh);
				if (stop) stops.push(stop);
			} catch {
				// ignore missing folder
			}
		}

		return () => {
			disposed = true;
			refreshGen += 1;
			if (debounceTimer !== null) clearTimeout(debounceTimer);
			for (const stop of stops) {
				try { stop(); } catch { /* ignore */ }
			}
			dragSourceCache.clear();
		};
	});

	function getRowDragSource(path: string, isDir: boolean): UiAttachment {
		const key = `${path}:${isDir ? 'd' : 'f'}`;
		let fn = dragSourceCache.get(key);
		if (!fn) {
			fn = nativeDragSource({
				action: 'copy',
				getFiles: () => [path],
				iconName: isDir ? 'folder' : 'image-x-generic',
				onDragBegin: () => { dragOutActive = true; },
				onDragEnd: () => { dragOutActive = false; }
			});
			dragSourceCache.set(key, fn);
		}
		return fn;
	}

	function copyItemPath(path: string): void {
		void clipboard.writeText(path);
		copiedPath.mark(path, path);
	}

	function copyClipboardItem(id: string): void {
		void clipboardService?.select(id);
		copiedClip.mark(id, id);
	}

	async function trashItem(path: string): Promise<void> {
		try {
			await trash(path);
			void refresh();
		} catch { /* ignore */ }
	}

	async function restoreTrashItem(name: string): Promise<void> {
		try {
			await exec(['gio', 'trash', '--restore', `trash:///${encodeURIComponent(name)}`]);
			void refresh();
		} catch { /* ignore */ }
	}
</script>

{#snippet iconActBtn(
	icon: string,
	tooltip: string,
	ariaLabel: string,
	onclick: () => void,
	opts?: { danger?: boolean; copied?: boolean; iconClass?: string; size?: number }
)}
	<button
		class="dock-stack-act-btn"
		class:danger={Boolean(opts?.danger)}
		class:copied={Boolean(opts?.copied)}
		hexpand={false}
		vexpand={false}
		halign="center"
		valign="center"
		focusable
		{tooltip}
		aria-label={ariaLabel}
		{onclick}
	>
		<MatIcon
			name={icon}
			size={opts?.size ?? 14}
			center
			class={opts?.iconClass ?? 'shell-muted'}
		/>
	</button>
{/snippet}

{#snippet feedScroll(content: Snippet)}
	<scrolledwindow
		max-content-height={340}
		propagate-natural-height={true}
		vscrollbar-policy="automatic"
		hscrollbar-policy="never"
	>
		<box orientation="vertical" spacing={3} valign="start" vexpand={false}>
			{@render content()}
		</box>
	</scrolledwindow>
{/snippet}

{#snippet renderClipboardRow(
	entry: ClipboardEntryLike,
	showSourceBadge: boolean,
	requestClose: (afterClose?: () => void) => void
)}
	{@const isCopied = copiedClip.isCopied(entry.id)}
	<box class="dock-stack-row" spacing={6} valign="center" vexpand={false}>
		<box class="dock-stack-thumb-drag" width-request={30} height-request={30} hexpand={false} vexpand={false} overflow="hidden" halign="start" valign="center">
			{#if entry.kind === 'image' && entry.imagePath}
				<CoverImage file={entry.imagePath} width={30} height={30} radius={6} label={entry.preview || 'Image'} />
			{:else}
				<box class="dock-stack-item-icon" width-request={30} height-request={30} hexpand={false} vexpand={false} halign="center" valign="center">
					<MatIcon name={entry.kind === 'image' ? 'image' : 'content_paste'} size={15} center class="shell-primary-icon" />
				</box>
			{/if}
		</box>
		<button
			class="dock-stack-open-btn"
			hexpand={true}
			vexpand={false}
			halign="fill"
			valign="center"
			focusable
			tooltip="Copy back to clipboard"
			onclick={() => {
				void clipboardService?.select(entry.id);
				requestClose();
			}}
		>
			<box orientation="vertical" spacing={1} hexpand={true} vexpand={false} halign="fill" valign="center">
				<label class="dock-stack-item-name" xalign={0} halign="start" ellipsize="end" max-width-chars={22}>
					{entry.preview || (entry.kind === 'image' ? 'Copied image' : 'Text')}
				</label>
				<box spacing={5} valign="center" halign="start" vexpand={false}>
					{#if showSourceBadge}
						<label class="dock-stack-source-badge">Clipboard</label>
					{/if}
					<label class="shell-pop-sub shell-num" xalign={0} halign="start">
						{[formatRelTime(entry.timestamp), formatBytes(entry.size)].filter(Boolean).join(' · ')}
					</label>
				</box>
			</box>
		</button>
		{@render iconActBtn(
			isCopied ? 'check' : 'content_copy',
			isCopied ? 'Copied' : 'Copy to clipboard',
			'Copy to clipboard',
			() => copyClipboardItem(entry.id),
			{ copied: isCopied, iconClass: isCopied ? 'shell-primary-icon' : 'shell-muted' }
		)}
		{@render iconActBtn(
			'delete',
			'Remove from clipboard history',
			'Remove from clipboard history',
			() => void clipboardService?.remove?.(entry.id),
			{ danger: true }
		)}
	</box>
{/snippet}

{#snippet renderFileRow(
	it: RecentItem,
	showSourceBadge: boolean,
	requestClose: (afterClose?: () => void) => void
)}
	{@const metaParts = [formatRelTime(it.mtimeMs), formatBytes(it.size)].filter(Boolean)}
	{@const isCopied = copiedPath.isCopied(it.path)}
	<box
		class="dock-stack-row"
		spacing={6}
		valign="center"
		vexpand={false}
		tooltip={`Drag ${it.name} to another app`}
		{@attach getRowDragSource(it.path, it.isDir)}
	>
		<box class="dock-stack-thumb-drag" width-request={30} height-request={30} hexpand={false} vexpand={false} overflow="hidden" halign="start" valign="center">
			{#if it.isImage}
				<CoverImage file={it.path} width={30} height={30} radius={6} label={it.name} />
			{:else}
				<box class="dock-stack-item-icon" width-request={30} height-request={30} hexpand={false} vexpand={false} halign="center" valign="center">
					<MatIcon name={it.isDir ? 'folder' : 'description'} size={16} center class={it.isDir ? 'shell-primary-icon' : 'shell-muted'} />
				</box>
			{/if}
		</box>
		<button
			class="dock-stack-open-btn"
			hexpand
			vexpand={false}
			valign="center"
			focusable
			aria-label={`Open ${it.name}`}
			tooltip={`${it.name} · ${it.sourceLabel} · Drag anywhere on row or click to open`}
			onclick={() => requestClose(() => void openUriInAppScope(`file://${it.path}`))}
		>
			<box orientation="vertical" spacing={1} hexpand valign="center">
				<label class="dock-stack-item-name" xalign={0} ellipsize="end" max-width-chars={22}>{it.name}</label>
				<box spacing={5} valign="center">
					{#if showSourceBadge}
						<label class="dock-stack-source-badge">{it.sourceLabel}</label>
					{/if}
					{#if metaParts.length > 0}
						<label class="shell-pop-sub shell-num" xalign={0}>{metaParts.join(' · ')}</label>
					{/if}
				</box>
			</box>
		</button>
		{@render iconActBtn(
			isCopied ? 'check' : 'content_copy',
			isCopied ? 'Copied path' : 'Copy path',
			`Copy path for ${it.name}`,
			() => copyItemPath(it.path),
			{ copied: isCopied, iconClass: isCopied ? 'shell-primary-icon' : 'shell-muted' }
		)}
		{#if isTrash}
			{@render iconActBtn(
				'restore_from_trash',
				'Restore from Trash',
				`Restore ${it.name}`,
				() => void restoreTrashItem(it.name),
				{ iconClass: 'shell-primary-icon' }
			)}
		{:else}
			{@render iconActBtn(
				'delete',
				'Move to Trash',
				`Move ${it.name} to Trash`,
				() => void trashItem(it.path),
				{ danger: true }
			)}
		{/if}
	</box>
{/snippet}

<DockPopupWindow
	namespace="shell-dock-stack"
	windowClass="dock-stack-layer-window"
	revealerClass="dock-stack-revealer"
	bodyClass="dock-stack-popover-body dock-stack-layer-body shell-surface-popover"
	bodyWidth={320}
	defaultBottomAlign="right"
	sideDockOffset={false}
	closeDurationMs={145}
	{position}
	{exclusivity}
	{iconSize}
	{monitor}
	{anchor}
	{marginLeft}
	{marginRight}
	{marginTop}
	{marginBottom}
	{resizeKey}
	preventBlurDismiss={() => dragOutActive}
	{onclose}
>
	{#snippet children(requestClose)}
		<centerbox class="dock-stack-header">
			<box type="start" spacing={6} valign="center">
				<MatIcon name={headerIcon} size={16} class={isTrash ? 'shell-muted' : 'shell-primary-icon'} />
				<label class="shell-pop-title" accessible-role="heading" ellipsize="end" max-width-chars={18}>
					{headerTitle}
				</label>
				{#if effectiveCount > 0}
					<label class="shell-badge shell-num">{effectiveCount}</label>
				{/if}
			</box>
			<box type="end" spacing={4} valign="center">
				{#if isTrash && totalVisibleCount > 0 && onEmptyTrash}
					<button
						class="shell-chip sm"
						focusable
						aria-label="Empty Trash"
						onclick={() => { onEmptyTrash(); requestClose(); }}
					>
						<box spacing={4} valign="center">
							<MatIcon name="delete_forever" size={13} />
							<label>Empty</label>
						</box>
					</button>
				{/if}
				{#if openTargetUri}
					<button
						class="shell-chip sm"
						focusable
						aria-label={`Open ${headerTitle} in file manager`}
						onclick={() => requestClose(() => void openUriInAppScope(openTargetUri))}
					>
						<box spacing={4} valign="center">
							<MatIcon name="open_in_new" size={13} />
							<label>Open</label>
						</box>
					</button>
				{/if}
				<button
					class="shell-icon-btn sm"
					focusable
					aria-label={`Close ${headerTitle}`}
					tooltip="Close"
					onclick={() => requestClose()}
				>
					<MatIcon name="close" size={14} />
				</button>
			</box>
		</centerbox>

		{#if !isTrash && shelvedItems.length > 0}
			<box class="dock-stack-shelved" orientation="vertical" spacing={4}>
				{#each shelvedRows as row (row.renderKey)}
					{@const s = row.item}
					<box class="dock-stack-shelved-row" orientation="vertical" spacing={4}>
						<box spacing={6} valign="center">
							<MatIcon name={s.icon || 'downloading'} size={15} class="shell-primary-icon" />
							<button
								class="dock-stack-open-btn"
								hexpand
								vexpand={false}
								halign="fill"
								valign="center"
								focusable
								tooltip="Pop back out as floating card"
								onclick={() => { onUnshelve?.(s.id); requestClose(); }}
							>
								<box orientation="vertical" spacing={0} hexpand halign="start" valign="center">
									<label class="dock-stack-item-name" xalign={0} halign="start" ellipsize="end" max-width-chars={22}>
										{s.statusNote || s.title}
									</label>
									{#if s.detail}
										<label class="shell-pop-sub shell-num" xalign={0} halign="start" ellipsize="end" max-width-chars={24}>
											{s.detail}
										</label>
									{/if}
								</box>
							</button>
							{#each s.actions.slice(0, 2) as act (act.id)}
								{@render iconActBtn(act.icon || 'open_in_new', act.label, act.label, () => void act.onActivate(), { size: 13 })}
							{/each}
						</box>
						<box class="dock-stack-shelved-track" hexpand overflow="hidden">
							<box
								class="dock-stack-shelved-fill"
								width-request={s.progress < 0 ? 96 : Math.max(6, Math.round(Math.max(0, Math.min(1, s.progress)) * 284))}
							/>
						</box>
					</box>
				{/each}
			</box>
		{/if}

		{#if showFilterChips}
			<box class="dock-stack-filters" spacing={4}>
				<button class="shell-chip sm dock-stack-filter-chip" class:active={isAllTab} focusable onclick={() => (activeFilter = '__all__')}>
					<label>All</label>
				</button>
				{#each existingFolderRows as row (row.renderKey)}
					{@const src = row.item}
					<button class="shell-chip sm dock-stack-filter-chip" class:active={activeFilter === src.path} focusable onclick={() => (activeFilter = src.path)}>
						<label>{src.label}</label>
					</button>
				{/each}
				{#if hasClipboard}
					<button
						class="shell-chip sm dock-stack-filter-chip"
						class:active={isClipboardTab}
						focusable
						onclick={() => {
							activeFilter = '__clipboard__';
							void clipboardService?.refresh?.();
						}}
					>
						<label>Clipboard</label>
					</button>
				{/if}
			</box>
		{/if}

		{#if isAllTab && !isTrash && unifiedAllItems.length > 0}
			{#snippet allFeed()}
				{#each unifiedAllItems as u (u.key)}
					{#if u.kind === 'clip'}
						{@render renderClipboardRow(u.clip, showFilterChips, requestClose)}
					{:else}
						{@render renderFileRow(u.file, showFilterChips, requestClose)}
					{/if}
				{/each}
			{/snippet}
			{@render feedScroll(allFeed)}
		{:else if isClipboardTab}
			{#if clipboardItems.length === 0}
				<box class="dock-stack-empty" orientation="vertical" spacing={4} halign="fill">
					<MatIcon name="content_paste" size={22} class="shell-muted" />
					<label class="shell-pop-sub" halign="center">Clipboard history is empty</label>
				</box>
			{:else}
				{#snippet clipFeed()}
					{#each clipboardRows as row (row.renderKey)}
						{@render renderClipboardRow(row.item, false, requestClose)}
					{/each}
				{/snippet}
				{@render feedScroll(clipFeed)}
			{/if}
		{:else if existingFolders.length === 0 || filteredItems.length === 0}
			<box class="dock-stack-empty" orientation="vertical" spacing={4} halign="fill">
				<MatIcon name="folder_open" size={22} class="shell-muted" />
				<label class="shell-pop-sub" halign="center">
					{isTrash ? 'Trash is empty' : existingFolders.length === 0 ? 'No watched folders found' : 'No recent files'}
				</label>
			</box>
		{:else}
			{#snippet fileFeed()}
				{#each filteredRows as row (row.renderKey)}
					{@render renderFileRow(row.item, activeFilter === '__all__' && showFilterChips, requestClose)}
				{/each}
			{/snippet}
			{@render feedScroll(fileFeed)}
		{/if}
	{/snippet}
</DockPopupWindow>
