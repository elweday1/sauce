<script lang="ts">
	/**
	 * Standalone LayerShell popup window for the unified Recents Dock Stack.
	 *
	 * Mounted as a top-level sibling of the dock `<window>` (never nested inside a `<box>`)
	 * so GTK4/Wayland treats it as a real LayerShell overlay surface with zero `xdg_popup` grab,
	 * making cross-app `nativeDragSource` file dragging completely reliable.
	 */
	import { untrack } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { exec } from '#sys/process';
	import { trash, watch } from '#sys/fs';
	import { nativeDragSource } from '#ui/gestures';
	import { onFrame, scaleDuration } from '#ui/motion';
	import { setup, SignalScope, type UiAttachment } from '#ui/surface';
	import { CoverImage, MatIcon, openUriInAppScope } from '#ui';
	import type { DockPosition } from './dock-store.svelte.ts';
	import {
		fetchRecentItems,
		formatBytes,
		formatRelTime,
		resolveWatchedFolders,
		type RecentItem,
		type RecentsFolderSource
	} from './recents-helper.ts';

	let {
		folderPaths,
		iconSize = 38,
		position = 'bottom',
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
		position?: DockPosition;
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
			readonly entries: readonly {
				readonly id: string;
				readonly kind: 'text' | 'image';
				readonly preview: string;
				readonly text?: string;
				readonly imagePath?: string;
				readonly size: number;
				readonly timestamp: number;
			}[];
			select(id: string): Promise<void>;
			remove?(id: string): Promise<void>;
			refresh?(): Promise<void>;
		} | null;
		shelvedItems?: ReadonlyArray<{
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
		}>;
		onUnshelve?: (id: string) => void;
		onclose?: () => void;
	} = $props();

	let allItems = $state<RecentItem[]>([]);
	let existingFolders = $state<RecentsFolderSource[]>([]);
	let totalVisibleCount = $state(0);
	let activeFilter = $state<string>('__all__');
	let copiedPath = $state<string | null>(null);
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;
	let copiedClipId = $state<string | null>(null);
	let copiedClipTimer: ReturnType<typeof setTimeout> | null = null;
	let revealed = $state(false);
	let winRef = $state<any>(null);
	let closing = false;
	let closeTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingCloseCallback: (() => void) | null = null;
	let refreshGen = 0;
	const dragSourceCache = new Map<string, UiAttachment>();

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
		| { kind: 'clip'; key: string; mtimeMs: number; clip: (typeof clipboardItems)[number] };

	function dedupeKey(seen: Map<string, number>, raw: string): string {
		const count = seen.get(raw) ?? 0;
		seen.set(raw, count + 1);
		return count === 0 ? raw : `${raw}#${count}`;
	}

	const clipboardRows = $derived.by(() => {
		const seen = new Map<string, number>();
		return clipboardItems.map((entry, idx) => ({
			entry,
			renderKey: dedupeKey(seen, String(entry.id || idx))
		}));
	});

	const shelvedRows = $derived.by(() => {
		const seen = new Map<string, number>();
		return shelvedItems.map((item, idx) => ({
			item,
			renderKey: dedupeKey(seen, String(item.id || idx))
		}));
	});

	const existingFolderRows = $derived.by(() => {
		const seen = new Map<string, number>();
		return existingFolders.map((src, idx) => ({
			src,
			renderKey: dedupeKey(seen, String(src.path || idx))
		}));
	});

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
	const filteredRows = $derived.by(() => {
		const seen = new Map<string, number>();
		return filteredItems.map((it, idx) => ({
			it,
			renderKey: dedupeKey(seen, String(it.path || idx))
		}));
	});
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
	const revealTransitionType = $derived<'slide-up' | 'slide-right' | 'slide-left'>(
		position === 'left' ? 'slide-right' : position === 'right' ? 'slide-left' : 'slide-up'
	);

	// Dynamically fit window (grow AND shrink cleanly with zero hardcoded heights)
	$effect(() => {
		void activeFilter;
		void unifiedAllItems.length;
		void clipboardItems.length;
		void filteredItems.length;
		void shelvedItems.length;
		const win = winRef;
		if (!win) return;
		try {
			win.set_default_size?.(-1, -1);
			win.queue_resize?.();
		} catch {
			// ignore mock
		}
	});

	function requestClose(afterClose?: () => void): void {
		if (afterClose) pendingCloseCallback = afterClose;
		if (closing) return;
		closing = true;
		const dur = scaleDuration(145);
		if (dur <= 0 || !revealed) {
			const cb = pendingCloseCallback;
			pendingCloseCallback = null;
			onclose?.();
			cb?.();
			return;
		}
		revealed = false;
		if (closeTimer !== null) clearTimeout(closeTimer);
		closeTimer = setTimeout(() => {
			closeTimer = null;
			const cb = pendingCloseCallback;
			pendingCloseCallback = null;
			onclose?.();
			cb?.();
		}, dur);
	}

	let dragOutActive = false;
	const attachDismissOnBlur = setup((win: any) => {
		winRef = win;
		const scope = new SignalScope();
		let wasActive = false;
		scope.connect(win, 'notify::is-active', () => {
			if (closing || dragOutActive) return;
			const active = Boolean(win.is_active ?? win.get_property?.('is-active'));
			if (active) {
				wasActive = true;
			} else if (wasActive) {
				requestClose();
			}
		});
		return () => {
			if (winRef === win) winRef = null;
			scope.dispose();
		};
	});

	const attachRevealOnMap = setup((widget: any) => {
		let stopFrame: (() => void) | null = null;
		let cancelled = false;
		const start = () => {
			if (cancelled || closing) return;
			stopFrame = onFrame(widget, () => {
				stopFrame = null;
				if (!cancelled && !closing) {
					revealed = true;
				}
				return false;
			});
		};
		if (widget?.get_mapped?.()) {
			start();
		} else {
			queueMicrotask(start);
		}
		return () => {
			cancelled = true;
			stopFrame?.();
			stopFrame = null;
			if (closeTimer !== null) {
				clearTimeout(closeTimer);
				closeTimer = null;
			}
		};
	});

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
		if (
			activeFilter !== '__all__' &&
			!result.existingFolders.some((f) => f.path === activeFilter)
		) {
			activeFilter = '__all__';
		}
	}

	$effect(() => {
		const key = watchedFolders.map((f) => f.path).join('\0');
		void key;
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
			if (debounceTimer !== null) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}
			if (copiedTimer !== null) {
				clearTimeout(copiedTimer);
				copiedTimer = null;
			}
			if (copiedClipTimer !== null) {
				clearTimeout(copiedClipTimer);
				copiedClipTimer = null;
			}
			for (const stop of stops) {
				try {
					stop();
				} catch {
					// ignore
				}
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
				onBegin: () => {
					dragOutActive = true;
				},
				onEnd: () => {
					dragOutActive = false;
				}
			});
			dragSourceCache.set(key, fn);
		}
		return fn;
	}

	function copyItemPath(path: string): void {
		void clipboard.writeText(path);
		copiedPath = path;
		if (copiedTimer !== null) clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => {
			copiedTimer = null;
			if (copiedPath === path) copiedPath = null;
		}, 1000);
	}

	function copyClipboardItem(id: string): void {
		void clipboardService?.select(id);
		copiedClipId = id;
		if (copiedClipTimer !== null) clearTimeout(copiedClipTimer);
		copiedClipTimer = setTimeout(() => {
			copiedClipTimer = null;
			if (copiedClipId === id) copiedClipId = null;
		}, 1000);
	}

	async function trashItem(path: string): Promise<void> {
		try {
			await trash(path);
			void refresh();
		} catch {
			// ignore
		}
	}

	async function restoreTrashItem(name: string): Promise<void> {
		try {
			await exec(['gio', 'trash', '--restore', `trash:///${encodeURIComponent(name)}`]);
			void refresh();
		} catch {
			// ignore
		}
	}
</script>

{#snippet renderClipboardRow(entry: (typeof clipboardItems)[number], showSourceBadge: boolean)}
	<box class="dock-stack-row" spacing={6} valign="center" vexpand={false}>
		<box
			class="dock-stack-thumb-drag"
			width-request={30}
			height-request={30}
			hexpand={false}
			vexpand={false}
			overflow="hidden"
			halign="start"
			valign="center"
		>
			{#if entry.kind === 'image' && entry.imagePath}
				<CoverImage
					file={entry.imagePath}
					width={30}
					height={30}
					radius={6}
					label={entry.preview || 'Image'}
				/>
			{:else}
				<box
					class="dock-stack-item-icon"
					width-request={30}
					height-request={30}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<MatIcon
						name={entry.kind === 'image' ? 'image' : 'content_paste'}
						size={15}
						center
						class="shell-primary-icon"
					/>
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
				<label
					class="dock-stack-item-name"
					xalign={0}
					halign="start"
					ellipsize="end"
					max-width-chars={22}
				>
					{entry.preview || (entry.kind === 'image' ? 'Copied image' : 'Text')}
				</label>
				<box spacing={5} valign="center" halign="start" vexpand={false}>
					{#if showSourceBadge}
						<label class="dock-stack-source-badge">Clipboard</label>
					{/if}
					<label class="shell-pop-sub shell-num" xalign={0} halign="start">
						{[formatRelTime(entry.timestamp), formatBytes(entry.size)]
							.filter(Boolean)
							.join(' · ')}
					</label>
				</box>
			</box>
		</button>
		<button
			class="dock-stack-act-btn"
			class:copied={copiedClipId === entry.id}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
			focusable
			tooltip={copiedClipId === entry.id ? 'Copied' : 'Copy to clipboard'}
			aria-label="Copy to clipboard"
			onclick={() => copyClipboardItem(entry.id)}
		>
			<MatIcon
				name={copiedClipId === entry.id ? 'check' : 'content_copy'}
				size={14}
				center
				class={copiedClipId === entry.id ? 'shell-primary-icon' : 'shell-muted'}
			/>
		</button>
		<button
			class="dock-stack-act-btn danger"
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
			focusable
			tooltip="Remove from clipboard history"
			aria-label="Remove from clipboard history"
			onclick={() => void clipboardService?.remove?.(entry.id)}
		>
			<MatIcon name="delete" size={14} center class="shell-muted" />
		</button>
	</box>
{/snippet}

<window
	class="shell-popover dock-stack-layer-window blur-r-card"
	namespace="shell-dock-stack"
	layer="overlay"
	anchor={anchor ??
		(position === 'left'
			? 'left bottom'
			: position === 'right'
				? 'right bottom'
				: 'bottom right')}
	layer-margin-bottom={marginBottom ?? (position === 'bottom' ? Math.max(76, iconSize + 36) : 24)}
	layer-margin-top={marginTop ?? 0}
	layer-margin-right={marginRight ?? (position === 'bottom' || position === 'right' ? 24 : 0)}
	layer-margin-left={marginLeft ?? (position === 'left' ? 24 : 0)}
	exclusivity="ignore"
	keymode="on-demand"
	resizable={false}
	{monitor}
	decorated={false}
	oncloserequest={() => requestClose()}
	{@attach attachDismissOnBlur}
>
	<revealer
		class="dock-stack-revealer"
		reveal-child={revealed}
		transition-type={revealTransitionType}
		transition-duration={scaleDuration(180)}
		{@attach attachRevealOnMap}
	>
		<box
			class="dock-stack-popover-body dock-stack-layer-body"
			orientation="vertical"
			spacing={8}
			width-request={320}
		>
			<centerbox class="dock-stack-header">
				<box type="start" spacing={6} valign="center">
					<MatIcon name={headerIcon} size={16} class={isTrash ? 'shell-muted' : 'shell-primary-icon'} />
					<label
						class="shell-pop-title"
						accessible-role="heading"
						ellipsize="end"
						max-width-chars={18}
					>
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
							onclick={() => {
								onEmptyTrash();
								requestClose();
							}}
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
							onclick={() =>
								requestClose(() => void openUriInAppScope(openTargetUri))}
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
									onclick={() => {
										onUnshelve?.(s.id);
										requestClose();
									}}
								>
									<box orientation="vertical" spacing={0} hexpand halign="start" valign="center">
										<label
											class="dock-stack-item-name"
											xalign={0}
											halign="start"
											ellipsize="end"
											max-width-chars={22}
										>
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
									<button
										class="dock-stack-act-btn"
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
										focusable
										tooltip={act.label}
										aria-label={act.label}
										onclick={() => void act.onActivate()}
									>
										<MatIcon name={act.icon || 'open_in_new'} size={13} center class="shell-muted" />
									</button>
								{/each}
							</box>
							<box class="dock-stack-shelved-track" hexpand overflow="hidden">
								{#if s.progress < 0}
									<box class="dock-stack-shelved-fill" width-request={96} />
								{:else}
									<box
										class="dock-stack-shelved-fill"
										width-request={Math.max(6, Math.round(Math.max(0, Math.min(1, s.progress)) * 284))}
									/>
								{/if}
							</box>
						</box>
					{/each}
				</box>
			{/if}

			{#if showFilterChips}
				<box class="dock-stack-filters" spacing={4}>
					<button
						class="shell-chip sm dock-stack-filter-chip"
						class:active={activeFilter === '__all__'}
						focusable
						onclick={() => (activeFilter = '__all__')}
					>
						<label>All</label>
					</button>
					{#each existingFolderRows as row (row.renderKey)}
						{@const src = row.src}
						<button
							class="shell-chip sm dock-stack-filter-chip"
							class:active={activeFilter === src.path}
							focusable
							onclick={() => (activeFilter = src.path)}
						>
							<label>{src.label}</label>
						</button>
					{/each}
					{#if hasClipboard}
						<button
							class="shell-chip sm dock-stack-filter-chip"
							class:active={activeFilter === '__clipboard__'}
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
				<scrolledwindow
					max-content-height={340}
					propagate-natural-height={true}
					vscrollbar-policy="automatic"
					hscrollbar-policy="never"
				>
					<box orientation="vertical" spacing={3} valign="start" vexpand={false}>
						{#each unifiedAllItems as u (u.key)}
							{#if u.kind === 'clip'}
								{@render renderClipboardRow(u.clip, showFilterChips)}
							{:else}
								{@const it = u.file}
								{@const metaParts = [
									formatRelTime(it.mtimeMs),
									formatBytes(it.size)
								].filter(Boolean)}
								<box
									class="dock-stack-row"
									spacing={6}
									valign="center"
									vexpand={false}
									tooltip={`Drag ${it.name} to another app`}
									{@attach getRowDragSource(it.path, it.isDir)}
								>
									<box
										class="dock-stack-thumb-drag"
										width-request={30}
										height-request={30}
										hexpand={false}
										vexpand={false}
										overflow="hidden"
										halign="start"
										valign="center"
									>
										{#if it.isImage}
											<CoverImage
												file={it.path}
												width={30}
												height={30}
												radius={6}
												label={it.name}
											/>
										{:else}
											<box
												class="dock-stack-item-icon"
												width-request={30}
												height-request={30}
												hexpand={false}
												vexpand={false}
												halign="center"
												valign="center"
											>
												<MatIcon
													name={it.isDir ? 'folder' : 'description'}
													size={16}
													center
													class={it.isDir ? 'shell-primary-icon' : 'shell-muted'}
												/>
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
										onclick={() =>
											requestClose(() => void openUriInAppScope(`file://${it.path}`))}
									>
										<box orientation="vertical" spacing={1} hexpand valign="center">
											<label
												class="dock-stack-item-name"
												xalign={0}
												ellipsize="end"
												max-width-chars={22}
											>
												{it.name}
											</label>
											<box spacing={5} valign="center">
												{#if showFilterChips}
													<label class="dock-stack-source-badge">{it.sourceLabel}</label>
												{/if}
												{#if metaParts.length > 0}
													<label class="shell-pop-sub shell-num" xalign={0}>
														{metaParts.join(' · ')}
													</label>
												{/if}
											</box>
										</box>
									</button>
									<button
										class="dock-stack-act-btn"
										class:copied={copiedPath === it.path}
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
										focusable
										tooltip={copiedPath === it.path ? 'Copied path' : 'Copy path'}
										aria-label={`Copy path for ${it.name}`}
										onclick={() => copyItemPath(it.path)}
									>
										<MatIcon
											name={copiedPath === it.path ? 'check' : 'content_copy'}
											size={14}
											center
											class={copiedPath === it.path ? 'shell-primary-icon' : 'shell-muted'}
										/>
									</button>
									<button
										class="dock-stack-act-btn danger"
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
										focusable
										tooltip="Move to Trash"
										aria-label={`Move ${it.name} to Trash`}
										onclick={() => void trashItem(it.path)}
									>
										<MatIcon name="delete" size={14} center class="shell-muted" />
									</button>
								</box>
							{/if}
						{/each}
					</box>
				</scrolledwindow>
			{:else if isClipboardTab}
				{#if clipboardItems.length === 0}
					<box class="dock-stack-empty" orientation="vertical" spacing={4} halign="fill">
						<MatIcon name="content_paste" size={22} class="shell-muted" />
						<label class="shell-pop-sub" halign="center">Clipboard history is empty</label>
					</box>
				{:else}
					<scrolledwindow
						max-content-height={340}
						propagate-natural-height={true}
						vscrollbar-policy="automatic"
						hscrollbar-policy="never"
					>
						<box orientation="vertical" spacing={3} valign="start" vexpand={false}>
							{#each clipboardRows as row (row.renderKey)}
								{@render renderClipboardRow(row.entry, false)}
							{/each}
						</box>
					</scrolledwindow>
				{/if}
			{:else if existingFolders.length === 0 || filteredItems.length === 0}
				<box class="dock-stack-empty" orientation="vertical" spacing={4} halign="fill">
					<MatIcon name="folder_open" size={22} class="shell-muted" />
					<label class="shell-pop-sub" halign="center">
						{isTrash
							? 'Trash is empty'
							: existingFolders.length === 0
								? 'No watched folders found'
								: 'No recent files'}
					</label>
				</box>
			{:else}
				<scrolledwindow
					max-content-height={340}
					propagate-natural-height={true}
					vscrollbar-policy="automatic"
					hscrollbar-policy="never"
				>
					<box orientation="vertical" spacing={3} valign="start" vexpand={false}>
						{#each filteredRows as row (row.renderKey)}
							{@const it = row.it}
							{@const metaParts = [
								formatRelTime(it.mtimeMs),
								formatBytes(it.size)
							].filter(Boolean)}
							<box
								class="dock-stack-row"
								spacing={6}
								valign="center"
								vexpand={false}
								tooltip={`Drag ${it.name} to another app`}
								{@attach getRowDragSource(it.path, it.isDir)}
							>
								<box
									class="dock-stack-thumb-drag"
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									overflow="hidden"
									halign="start"
									valign="center"
								>
									{#if it.isImage}
										<CoverImage
											file={it.path}
											width={30}
											height={30}
											radius={6}
											label={it.name}
										/>
									{:else}
										<box
											class="dock-stack-item-icon"
											width-request={30}
											height-request={30}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										>
											<MatIcon
												name={it.isDir ? 'folder' : 'description'}
												size={16}
												center
												class={it.isDir ? 'shell-primary-icon' : 'shell-muted'}
											/>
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
									onclick={() =>
										requestClose(() => void openUriInAppScope(`file://${it.path}`))}
								>
									<box orientation="vertical" spacing={1} hexpand valign="center">
										<label
											class="dock-stack-item-name"
											xalign={0}
											ellipsize="end"
											max-width-chars={22}
										>
											{it.name}
										</label>
										<box spacing={5} valign="center">
											{#if activeFilter === '__all__' && showFilterChips}
												<label class="dock-stack-source-badge">{it.sourceLabel}</label>
											{/if}
											{#if metaParts.length > 0}
												<label class="shell-pop-sub shell-num" xalign={0}>
													{metaParts.join(' · ')}
												</label>
											{/if}
										</box>
									</box>
								</button>

								<button
									class="dock-stack-act-btn"
									class:copied={copiedPath === it.path}
									hexpand={false}
									vexpand={false}
									halign="center"
									valign="center"
									focusable
									tooltip={copiedPath === it.path ? 'Copied path' : 'Copy path'}
									aria-label={`Copy path for ${it.name}`}
									onclick={() => copyItemPath(it.path)}
								>
									<MatIcon
										name={copiedPath === it.path ? 'check' : 'content_copy'}
										size={14}
										center
										class={copiedPath === it.path ? 'shell-primary-icon' : 'shell-muted'}
									/>
								</button>

								{#if isTrash}
									<button
										class="dock-stack-act-btn"
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
										focusable
										tooltip="Restore from Trash"
										aria-label={`Restore ${it.name}`}
										onclick={() => void restoreTrashItem(it.name)}
									>
										<MatIcon name="restore_from_trash" size={14} center class="shell-primary-icon" />
									</button>
								{:else}
									<button
										class="dock-stack-act-btn danger"
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
										focusable
										tooltip="Move to Trash"
										aria-label={`Move ${it.name} to Trash`}
										onclick={() => void trashItem(it.path)}
									>
										<MatIcon name="delete" size={14} center class="shell-muted" />
									</button>
								{/if}
							</box>
						{/each}
					</box>
				</scrolledwindow>
			{/if}
		</box>
	</revealer>
</window>
