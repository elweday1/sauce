<script lang="ts">
	/**
	 * Quick-Access Dock Folder Stack (`src/modules/dock/DockFolderStack.svelte`).
	 *
	 * Renders a stacked macOS-style dock item beside Trash with:
	 * - Live non-polling directory watch (`#sys/fs` `watch`) showing newest items.
	 * - Thumbnail/icon stack preview + item count badge + OS file-drop copy target.
	 * - Click popover with draggable rows (`nativeDragSource`) into any Wayland app,
	 *   click-to-open, Copy Path, and Move to Trash.
	 */
	import { untrack } from 'svelte';
	import { clipboard, icons } from '#sys/desktop';
	import { copyNoClobber, listDir, stat, trash, watch } from '#sys/fs';
	import { nativeDragSource, nativeDropTarget, type NativeDropPayload } from '#ui/gestures';
	import type { UiAttachment } from '#ui/surface';
	import { CoverImage, MatIcon, openUriInAppScope } from '#ui';
	import type { DockPosition } from './dock-store.svelte.ts';

	interface StackItem {
		readonly name: string;
		readonly path: string;
		readonly isDir: boolean;
		readonly isImage: boolean;
		readonly mtimeMs: number;
		readonly size: number;
	}

	const MAX_DISPLAY_ITEMS = 16;
	const MAX_STAT_ITEMS = 320;
	const STAT_BATCH_SIZE = 64;
	const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif)$/i;

	let {
		folderPath,
		iconSize,
		position,
		monKey: _monKey = '',
		attachVisual,
		attachButton,
		onOpenChange,
		onHoverEnter,
		onHoverLeave
	}: {
		folderPath: string;
		iconSize: number;
		position: DockPosition;
		monKey?: string;
		attachVisual: UiAttachment;
		attachButton: UiAttachment;
		onOpenChange?: (open: boolean) => void;
		onHoverEnter?: () => void;
		onHoverLeave?: () => void;
	} = $props();

	let items = $state<StackItem[]>([]);
	let totalCount = $state(0);
	let folderExists = $state(true);
	let isOpen = $state(false);
	let copiedPath = $state<string | null>(null);
	let refreshGen = 0;
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;
	const dragSourceCache = new Map<string, UiAttachment>();

	const isVertical = $derived(position === 'left' || position === 'right');
	const popPosition = $derived<'top' | 'right' | 'left'>(
		position === 'left' ? 'right' : position === 'right' ? 'left' : 'top'
	);
	const folderTitle = $derived.by(() => {
		const parts = folderPath.split('/').filter(Boolean);
		return parts[parts.length - 1] || 'Folder';
	});

	function resolveFolderIconName(path: string): string {
		const base = (path.split('/').filter(Boolean).pop() || '').toLowerCase();
		let candidates: string[];
		if (base === 'downloads') candidates = ['folder-download', 'folder'];
		else if (
			base === 'screenshots' ||
			base === 'pictures' ||
			base === 'photos' ||
			base === 'images'
		) {
			candidates = ['folder-pictures', 'folder'];
		} else if (base === 'documents' || base === 'docs') candidates = ['folder-documents', 'folder'];
		else if (base === 'music' || base === 'audio') candidates = ['folder-music', 'folder'];
		else if (base === 'videos' || base === 'movies') candidates = ['folder-videos', 'folder'];
		else if (base === 'desktop') candidates = ['user-desktop', 'folder'];
		else candidates = ['folder'];
		for (const candidate of candidates) {
			if (icons.exists(candidate)) return candidate;
		}
		return 'folder';
	}

	const folderIconName = $derived(resolveFolderIconName(folderPath));

	function extractLocalPaths(payload: NativeDropPayload): string[] {
		const raw =
			payload.files.length > 0
				? payload.files
				: payload.text
					? payload.text
							.split(/\r?\n/)
							.map((line) => line.trim())
							.filter(Boolean)
					: [];

		const out: string[] = [];
		for (const item of raw) {
			if (item.startsWith('/')) {
				out.push(item);
			} else if (/^file:\/\//i.test(item)) {
				try {
					out.push(decodeURIComponent(item.replace(/^file:\/\//i, '')));
				} catch {
					out.push(item.replace(/^file:\/\//i, ''));
				}
			}
		}
		return out;
	}

	function formatBytes(bytes: number): string {
		if (!Number.isFinite(bytes) || bytes <= 0) return '';
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
		if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
		return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
	}

	function formatRelTime(mtimeMs: number): string {
		if (!mtimeMs) return '';
		const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
		if (diffSec < 60) return 'just now';
		const mins = Math.floor(diffSec / 60);
		if (mins < 60) return `${mins}m`;
		const hrs = Math.floor(mins / 60);
		if (hrs < 24) return `${hrs}h`;
		const days = Math.floor(hrs / 24);
		return `${days}d`;
	}

	async function refreshFolder(): Promise<void> {
		const targetPath = folderPath;
		const gen = ++refreshGen;
		if (!targetPath) {
			items = [];
			totalCount = 0;
			folderExists = false;
			return;
		}
		try {
			const rawEntries = await listDir(targetPath);
			if (gen !== refreshGen) return;
			const visible = rawEntries.filter((e) => !e.name.startsWith('.'));
			totalCount = visible.length;
			folderExists = true;

			const toInspect = visible.slice(0, MAX_STAT_ITEMS);
			const inspected: StackItem[] = [];
			for (let i = 0; i < toInspect.length; i += STAT_BATCH_SIZE) {
				const slice = toInspect.slice(i, i + STAT_BATCH_SIZE);
				const batchStats = await Promise.all(
					slice.map(async (entry) => {
						const st = await stat(entry.path).catch(() => null);
						const isDir = entry.kind === 'directory' || st?.kind === 'directory';
						return {
							name: entry.name,
							path: entry.path,
							isDir,
							isImage: !isDir && IMAGE_EXT_RE.test(entry.name),
							mtimeMs: st?.mtimeMs ?? 0,
							size: st?.size ?? 0
						};
					})
				);
				if (gen !== refreshGen) return;
				inspected.push(...batchStats);
			}
			inspected.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
			items = inspected.slice(0, MAX_DISPLAY_ITEMS);
		} catch {
			if (gen !== refreshGen) return;
			items = [];
			totalCount = 0;
			folderExists = false;
		}
	}

	$effect(() => {
		const path = folderPath;
		let disposed = false;
		let debounceTimer: ReturnType<typeof setTimeout> | null = null;
		let stopWatch: (() => void) | null = null;

		untrack(() => {
			void refreshFolder();
		});

		try {
			stopWatch = watch(path, () => {
				if (disposed) return;
				if (debounceTimer !== null) clearTimeout(debounceTimer);
				debounceTimer = setTimeout(() => {
					debounceTimer = null;
					if (!disposed) void refreshFolder();
				}, 180);
			});
		} catch {
			stopWatch = null;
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
			try {
				stopWatch?.();
			} catch {
				// ignore
			}
			stopWatch = null;
			dragSourceCache.clear();
		};
	});

	function setOpen(next: boolean): void {
		if (isOpen === next) return;
		isOpen = next;
		onOpenChange?.(next);
		if (next) {
			void refreshFolder();
		}
	}

	function getRowDragSource(path: string, isDir: boolean): UiAttachment {
		const key = `${path}:${isDir ? 'd' : 'f'}`;
		let fn = dragSourceCache.get(key);
		if (!fn) {
			// Match notifications' proven `nativeDragSource` pattern (`action: 'copy'`, non-button widget).
			fn = nativeDragSource({
				action: 'copy',
				getFiles: () => [path],
				iconName: isDir ? 'folder' : 'image-x-generic'
			});
			dragSourceCache.set(key, fn);
		}
		return fn;
	}

	const attachDrop = nativeDropTarget({
		accept: ['files', 'text'],
		action: 'copy',
		hoverClass: 'dnd-drop-over',
		onEnter: () => onHoverEnter?.(),
		onLeave: () => onHoverLeave?.(),
		onDrop: (payload) => {
			const targets = extractLocalPaths(payload);
			if (targets.length === 0) return false;
			const destDir = folderPath.replace(/\/+$/, '');
			void Promise.all(
				targets.map((src) => {
					const clean = src.replace(/\/+$/, '');
					const name = clean.slice(clean.lastIndexOf('/') + 1);
					if (!name) return Promise.resolve(false);
					return copyNoClobber(src, `${destDir}/${name}`);
				})
			).then(() => {
				void refreshFolder();
			});
			return true;
		}
	});

	function copyItemPath(path: string): void {
		void clipboard.writeText(path);
		copiedPath = path;
		if (copiedTimer !== null) clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => {
			copiedTimer = null;
			if (copiedPath === path) copiedPath = null;
		}, 1000);
	}

	async function trashItem(path: string): Promise<void> {
		try {
			await trash(path);
			void refreshFolder();
		} catch {
			// ignore
		}
	}
</script>

<box class="dock-item-wrap" hexpand vexpand>
	{#if isOpen}
		<window
			class="shell-popover dock-stack-layer-window blur-r-card"
			namespace="shell-dock-stack"
			layer="overlay"
			anchor={position === 'left'
				? 'left bottom'
				: position === 'right'
					? 'right bottom'
					: 'bottom right'}
			layer-margin-bottom={position === 'bottom' ? Math.max(76, iconSize + 36) : 24}
			layer-margin-right={position === 'bottom' || position === 'right' ? 24 : 0}
			layer-margin-left={position === 'left' ? 24 : 0}
			exclusivity="ignore"
			keymode="on-demand"
			decorated={false}
			oncloserequest={() => setOpen(false)}
		>
			<box class="dock-stack-popover-body dock-stack-layer-body" orientation="vertical" spacing={8} width-request={304}>
				<centerbox class="dock-stack-header">
					<box type="start" spacing={6} valign="center">
						<MatIcon name="folder_special" size={16} class="shell-primary-icon" />
						<label class="shell-pop-title" accessible-role="heading" ellipsize="end" max-width-chars={18}>{folderTitle}</label>
						{#if totalCount > 0}
							<label class="shell-badge shell-num">{totalCount}</label>
						{/if}
					</box>
					<box type="end" spacing={4} valign="center">
						<button
							class="shell-chip sm"
							focusable
							aria-label={`Open ${folderTitle} in file manager`}
							onclick={() => {
								setOpen(false);
								void openUriInAppScope(`file://${folderPath}`);
							}}
						>
							<box spacing={4} valign="center">
								<MatIcon name="open_in_new" size={13} />
								<label>Open</label>
							</box>
						</button>
						<button
							class="shell-icon-btn sm"
							focusable
							aria-label={`Close ${folderTitle}`}
							tooltip="Close"
							onclick={() => setOpen(false)}
						>
							<MatIcon name="close" size={14} />
						</button>
					</box>
				</centerbox>

				{#if !folderExists || items.length === 0}
					<box class="dock-stack-empty" orientation="vertical" spacing={4} halign="fill">
						<MatIcon name="folder_open" size={22} class="shell-muted" />
						<label class="shell-pop-sub" halign="center">
							{folderExists ? 'Folder is empty' : 'Folder not found'}
						</label>
					</box>
				{:else}
					<scrolledwindow
						max-content-height={310}
						propagate-natural-height={true}
						vscrollbar-policy="automatic"
						hscrollbar-policy="never"
					>
						<box orientation="vertical" spacing={3}>
							{#each items as it (it.path)}
								{@const meta = [formatRelTime(it.mtimeMs), formatBytes(it.size)]
									.filter(Boolean)
									.join(' · ')}
								<box
									class="dock-stack-row"
									spacing={6}
									valign="center"
									tooltip={`Drag ${it.name} to another app`}
									{@attach getRowDragSource(it.path, it.isDir)}
								>
									<box
										class="dock-stack-thumb-drag"
										width-request={30}
										height-request={30}
										overflow="hidden"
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
										focusable
										aria-label={`Open ${it.name}`}
										tooltip={`${it.name} · Click to open, drag thumbnail to share`}
										onclick={() => {
											setOpen(false);
											void openUriInAppScope(`file://${it.path}`);
										}}
									>
										<box orientation="vertical" spacing={0} hexpand valign="center">
												<label
													class="dock-stack-item-name"
													xalign={0}
													ellipsize="end"
													max-width-chars={21}
												>
													{it.name}
												</label>
												{#if meta}
													<label class="shell-pop-sub shell-num" xalign={0}>{meta}</label>
												{/if}
											</box>
									</button>

									<button
										class="dock-stack-act-btn"
										width-request={26}
										height-request={26}
										hexpand={false}
										vexpand={false}
										focusable
										aria-label={`Copy path for ${it.name}`}
										tooltip="Copy path"
										onclick={() => copyItemPath(it.path)}
									>
										<MatIcon
											name={copiedPath === it.path ? 'check' : 'content_copy'}
											size={13}
											center
											class={copiedPath === it.path ? 'shell-primary-icon' : 'shell-muted'}
										/>
									</button>
									<button
										class="dock-stack-act-btn danger"
										width-request={26}
										height-request={26}
										hexpand={false}
										vexpand={false}
										focusable
										aria-label={`Move ${it.name} to Trash`}
										tooltip="Move to Trash"
										onclick={() => void trashItem(it.path)}
									>
										<MatIcon name="delete" size={13} center />
									</button>
								</box>
							{/each}
						</box>
					</scrolledwindow>
				{/if}
			</box>
		</window>
	{/if}

	<button
		class="dock-item dock-stack-btn"
		class:active={isOpen}
		hexpand
		vexpand
		focusable
		aria-label={totalCount > 0 ? `${folderTitle} stack (${totalCount} items)` : `${folderTitle} stack (empty)`}
		onclick={() => setOpen(!isOpen)}
		onpointerenter={() => onHoverEnter?.()}
		onpointerleave={() => onHoverLeave?.()}
		{@attach attachButton}
		{@attach attachDrop}
	>
		<box
			class="dock-item-inner"
			orientation={isVertical ? 'horizontal' : 'vertical'}
			spacing={3}
			halign="center"
			valign="center"
		>
			{#if position === 'right'}
				<box class="dock-dots vertical" valign="center" />
			{/if}

			<overlay
				class="dock-icon-slot"
				overflow="visible"
				width-request={iconSize}
				height-request={iconSize}
				can-target={false}
				halign="center"
				valign="center"
			>
				<box width-request={iconSize} height-request={iconSize} can-target={false} />
				<fixed
					type="overlay"
					class="dock-icon-fixed"
					overflow="visible"
					can-target={false}
					halign="fill"
					valign="fill"
				>
					<box
						class="dock-icon-visual"
						can-target={false}
						halign="center"
						valign="center"
						{@attach attachVisual}
					>
						<overlay
							class="dock-stack-visual"
							overflow="visible"
							width-request={iconSize}
							height-request={iconSize}
							can-target={false}
						>
							<image
								class="dock-icon-img"
								icon-name={folderIconName}
								pixel-size={iconSize}
							/>
							{#if totalCount > 0}
								<label
									type="overlay"
									class="dock-stack-count-badge shell-num"
									halign="end"
									valign="start"
									can-target={false}
								>
									{totalCount > 99 ? '99+' : String(totalCount)}
								</label>
							{/if}
						</overlay>
					</box>
				</fixed>
			</overlay>

			{#if position === 'bottom'}
				<box class="dock-dots horizontal" halign="center" />
			{:else if position === 'left'}
				<box class="dock-dots vertical" valign="center" />
			{/if}
		</box>
	</button>
</box>
