<script lang="ts">
	/**
	 * Standalone LayerShell Glass Launcher Popover for Dock App Folders
	 * (`src/modules/dock/DockAppFolderWindow.svelte`).
	 *
	 * - Mounted as a top-level sibling of the dock `<window>` (same pattern as `DockFolderStackWindow`)
	 *   so compositor blur, dismiss-on-blur, OS file drops, and tile context menus all behave cleanly.
	 * - Stateless launcher grid: ZERO running dots, ZERO count/audio badges, ZERO window previews.
	 * - Features inline title rename, live searchable Add-Apps picker, middle-click new window,
	 *   OS file drops directly onto app tiles, keyboard Escape layering, and full tile context menus.
	 */
	import { untrack } from 'svelte';
	import { apps, type DesktopAppInfo } from '#sys/desktop';
	import { nativeDropTarget } from '#ui/gestures';
	import { onFrame, scaleDuration } from '#ui/motion';
	import { setup, SignalScope, type UiAttachment } from '#ui/surface';
	import {
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { computeFolderGridNextIndex } from './dock-folder-ops.ts';
	import {
		normalizeAppKey,
		type DockFolderAppItem,
		type DockPinnedSlot,
		type DockPosition
	} from './dock-store.svelte.ts';

	type FolderSlot = Extract<DockPinnedSlot, { kind: 'folder' }>;

	let {
		folder,
		allFolders = [],
		iconSize = 38,
		position = 'bottom',
		monitor = undefined,
		anchor = undefined,
		marginLeft = undefined,
		marginRight = undefined,
		marginTop = undefined,
		marginBottom = undefined,
		initialRename = false,
		initialPicker = false,
		openRequestSeq = 0,
		onLaunchApp,
		onNewWindow,
		onLaunchAction,
		onDropFilesOnApp,
		onRename,
		onAddApp,
		onRemoveApp,
		onMoveOutToDock,
		onMoveInside,
		onMoveBetweenFolders,
		onclose
	}: {
		folder: FolderSlot;
		allFolders?: readonly FolderSlot[];
		iconSize?: number;
		position?: DockPosition;
		monitor?: any;
		anchor?: string;
		marginLeft?: number;
		marginRight?: number;
		marginTop?: number;
		marginBottom?: number;
		initialRename?: boolean;
		initialPicker?: boolean;
		openRequestSeq?: number;
		onLaunchApp?: (item: DockFolderAppItem) => void;
		onNewWindow?: (item: DockFolderAppItem) => void;
		onLaunchAction?: (item: DockFolderAppItem, actionId: string) => void;
		onDropFilesOnApp?: (item: DockFolderAppItem, payload: any) => void;
		onRename?: (folderId: string, name: string) => void;
		onAddApp?: (folderId: string, appId: string) => void;
		onRemoveApp?: (folderId: string, appKey: string) => void;
		onMoveOutToDock?: (folderId: string, appKey: string) => void;
		onMoveInside?: (folderId: string, appKey: string, targetIndex: number) => void;
		onMoveBetweenFolders?: (fromId: string, toId: string, appKey: string) => void;
		onclose?: () => void;
	} = $props();

	let revealed = $state(false);
	let winRef = $state<any>(null);
	let closing = false;
	let closeTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingCloseCallback: (() => void) | null = null;
	let childMenuOpen = false;

	let renaming = $state(false);
	let draftName = $state('');
	let renameEntryWidget: any = null;

	let pickerOpen = $state(false);
	let pickerQuery = $state('');
	let pickerSearchWidget: any = null;
	let installedApps = $state<DesktopAppInfo[] | null>(null);

	const tileMenus = new Map<string, ContextMenuApi>();
	const tileMenuAttachments = new Map<string, UiAttachment>();
	const tileDropAttachments = new Map<string, UiAttachment>();
	const tileButtonWidgets = new Map<string, any>();
	const tileButtonAttachments = new Map<string, UiAttachment>();

	const cols = $derived(folder.apps.length > 9 ? 4 : 3);
	const popoverWidth = $derived(cols === 4 ? 404 : 318);
	const otherFolders = $derived(allFolders.filter((f) => f.id !== folder.id));
	const inFolderKeys = $derived(new Set(folder.apps.map((a) => a.key)));
	const revealTransitionType = $derived(
		position === 'left' ? 'slide-right' : position === 'right' ? 'slide-left' : 'slide-up'
	);

	const gridRows = $derived.by(() => {
		const rows: Array<Array<{ item: DockFolderAppItem; idx: number } | null>> = [];
		const list = folder.apps;
		for (let i = 0; i < list.length; i += cols) {
			const row: Array<{ item: DockFolderAppItem; idx: number } | null> = [];
			for (let c = 0; c < cols; c++) {
				const idx = i + c;
				row.push(idx < list.length ? { item: list[idx]!, idx } : null);
			}
			rows.push(row);
		}
		return rows;
	});

	const filteredInstalledApps = $derived.by(() => {
		if (!installedApps) return [];
		const q = pickerQuery.trim().toLowerCase();
		if (!q) {
			const inFolder: DesktopAppInfo[] = [];
			const others: DesktopAppInfo[] = [];
			for (const a of installedApps) {
				if (inFolderKeys.has(normalizeAppKey(a.id))) {
					inFolder.push(a);
				} else {
					others.push(a);
				}
			}
			return [...inFolder, ...others].slice(0, 100);
		}
		const prefix: DesktopAppInfo[] = [];
		const rest: DesktopAppInfo[] = [];
		for (const a of installedApps) {
			const lowerName = a.name.toLowerCase();
			if (lowerName.startsWith(q)) {
				prefix.push(a);
			} else if (
				lowerName.includes(q) ||
				a.id.toLowerCase().includes(q) ||
				a.executable?.toLowerCase().includes(q) ||
				a.keywords?.some((kw) => kw.toLowerCase().includes(q))
			) {
				rest.push(a);
			}
		}
		return [...prefix, ...rest].slice(0, 60);
	});

	let lastHandledOpenSeq = -1;
	$effect(() => {
		const seq = openRequestSeq;
		if (seq === lastHandledOpenSeq) return;
		lastHandledOpenSeq = seq;
		untrack(() => {
			if (initialRename) {
				startRename();
			} else if (initialPicker) {
				openPicker();
			} else {
				renaming = false;
				pickerOpen = false;
			}
		});
	});

	// Dynamically fit window (grow AND shrink cleanly with zero hardcoded heights)
	$effect(() => {
		void folder.apps.length;
		void pickerOpen;
		void renaming;
		void filteredInstalledApps.length;
		const win = winRef;
		if (!win) return;
		try {
			win.set_default_size?.(-1, -1);
			win.queue_resize?.();
		} catch {
			// ignore mock
		}
	});

	$effect(() => {
		if (!pickerOpen || installedApps !== null) return;
		untrack(() => {
			try {
				const seen = new Set<string>();
				const list: DesktopAppInfo[] = [];
				for (const app of apps.list()) {
					if (seen.has(app.id)) continue;
					seen.add(app.id);
					list.push(app);
				}
				list.sort((a, b) => a.name.localeCompare(b.name));
				installedApps = list;
			} catch {
				installedApps = [];
			}
		});
	});

	function requestClose(afterClose?: () => void): void {
		if (afterClose) pendingCloseCallback = afterClose;
		if (closing) return;
		closing = true;
		const dur = scaleDuration(165);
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

	function startRename(): void {
		pickerOpen = false;
		draftName = folder.name;
		renaming = true;
		queueMicrotask(() => {
			try {
				renameEntryWidget?.grab_focus?.();
				renameEntryWidget?.select_region?.(0, -1);
			} catch {
				// ignore
			}
		});
	}

	function commitRename(): void {
		if (!renaming) return;
		const clean = draftName.trim();
		renaming = false;
		if (clean && clean !== folder.name) {
			onRename?.(folder.id, clean);
		}
	}

	function cancelRename(): void {
		renaming = false;
		draftName = folder.name;
	}

	function openPicker(): void {
		renaming = false;
		pickerQuery = '';
		pickerOpen = true;
		queueMicrotask(() => {
			try {
				pickerSearchWidget?.grab_focus?.();
			} catch {
				// ignore
			}
		});
	}

	function togglePicker(): void {
		if (pickerOpen) {
			pickerOpen = false;
		} else {
			openPicker();
		}
	}

	function clearPickerQuery(): void {
		pickerQuery = '';
		queueMicrotask(() => {
			try {
				pickerSearchWidget?.grab_focus?.();
			} catch {
				// ignore
			}
		});
	}

	function handleWindowKeyDown(e: { key?: string; preventDefault?: () => void }): boolean {
		const key = e.key ?? '';
		if (key === 'Escape') {
			e.preventDefault?.();
			if (renaming) {
				cancelRename();
				return true;
			}
			if (pickerOpen && pickerQuery.length > 0) {
				clearPickerQuery();
				return true;
			}
			if (pickerOpen) {
				pickerOpen = false;
				return true;
			}
			requestClose();
			return true;
		}
		if (!renaming && !pickerOpen) {
			if (key === 'F2') {
				e.preventDefault?.();
				startRename();
				return true;
			}
			if (
				key === 'ArrowLeft' ||
				key === 'ArrowRight' ||
				key === 'ArrowUp' ||
				key === 'ArrowDown' ||
				key === 'Home' ||
				key === 'End'
			) {
				const curIdx = folder.apps.findIndex((a) =>
					Boolean(tileButtonWidgets.get(a.key)?.has_focus?.())
				);
				const nextIdx = computeFolderGridNextIndex(curIdx, folder.apps.length, cols, key);
				if (nextIdx !== null) {
					const target = folder.apps[nextIdx];
					if (target) {
						e.preventDefault?.();
						try {
							tileButtonWidgets.get(target.key)?.grab_focus?.();
						} catch {
							// ignore
						}
						return true;
					}
				}
			}
		}
		return false;
	}

	const attachDismissOnBlur = setup((win: any) => {
		winRef = win;
		const scope = new SignalScope();
		let wasActive = false;
		scope.connect(win, 'notify::is-active', () => {
			if (closing || childMenuOpen) return;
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
			tileMenus.clear();
			tileMenuAttachments.clear();
			tileDropAttachments.clear();
			tileButtonWidgets.clear();
			tileButtonAttachments.clear();
		};
	});

	const attachRenameEntry = setup((w: any) => {
		renameEntryWidget = w;
		queueMicrotask(() => {
			try {
				w?.grab_focus?.();
				w?.select_region?.(0, -1);
			} catch {
				// ignore
			}
		});
		return () => {
			if (renameEntryWidget === w) renameEntryWidget = null;
		};
	});

	const attachPickerSearch = setup((w: any) => {
		pickerSearchWidget = w;
		queueMicrotask(() => {
			try {
				w?.grab_focus?.();
			} catch {
				// ignore
			}
		});
		return () => {
			if (pickerSearchWidget === w) pickerSearchWidget = null;
		};
	});

	function isGenericBrowserIcon(iconName: string | null | undefined): boolean {
		return (
			iconName === 'applications-internet' ||
			iconName === 'internet-web-browser' ||
			iconName === 'web-browser'
		);
	}

	function attachTileMenu(key: string): UiAttachment {
		const cached = tileMenuAttachments.get(key);
		if (cached) return cached;
		const fn = contextMenuTrigger(() => {
			childMenuOpen = true;
			return tileMenus.get(key);
		});
		tileMenuAttachments.set(key, fn);
		return fn;
	}

	function attachTileButton(key: string): UiAttachment {
		const cached = tileButtonAttachments.get(key);
		if (cached) return cached;
		const fn = setup((w: any) => {
			tileButtonWidgets.set(key, w);
			return () => {
				if (tileButtonWidgets.get(key) === w) {
					tileButtonWidgets.delete(key);
				}
			};
		});
		tileButtonAttachments.set(key, fn);
		return fn;
	}

	function attachTileDrop(itemKey: string): UiAttachment {
		const cached = tileDropAttachments.get(itemKey);
		if (cached) return cached;
		const fn = nativeDropTarget({
			accept: ['files', 'text'],
			action: 'all',
			hoverClass: 'dnd-drop-over',
			onDrop: (payload) => {
				if (!onDropFilesOnApp) return false;
				const latest = folder.apps.find((a) => a.key === itemKey);
				if (!latest) return false;
				requestClose(() => onDropFilesOnApp(latest, payload));
				return true;
			}
		});
		tileDropAttachments.set(itemKey, fn);
		return fn;
	}

	function buildTileMenuItems(item: DockFolderAppItem, idx: number): ContextMenuItem[] {
		const items: ContextMenuItem[] = [
			{ id: 'hdr', label: item.name, section: true },
			{
				id: 'open',
				label: 'Open',
				icon: 'play_arrow',
				action: () => requestClose(() => onLaunchApp?.(item))
			},
			{
				id: 'new-win',
				label: 'New Window',
				icon: 'open_in_new',
				action: () => requestClose(() => onNewWindow?.(item))
			}
		];

		if (item.actions.length > 0) {
			items.push({ id: 'sep-actions', label: '', separator: true });
			for (const act of item.actions.slice(0, 5)) {
				items.push({
					id: `action-${act.id}`,
					label: act.name,
					icon: 'bolt',
					action: () => requestClose(() => onLaunchAction?.(item, act.id))
				});
			}
		}

		items.push({ id: 'sep-order', label: '', separator: true });
		if (idx > 0) {
			items.push({
				id: 'move-left',
				label: 'Move Left',
				icon: 'arrow_back',
				action: () => onMoveInside?.(folder.id, item.key, idx - 1)
			});
		}
		if (idx < folder.apps.length - 1) {
			items.push({
				id: 'move-right',
				label: 'Move Right',
				icon: 'arrow_forward',
				action: () => onMoveInside?.(folder.id, item.key, idx + 1)
			});
		}
		items.push({
			id: 'move-dock',
			label: 'Move to Dock',
			icon: 'push_pin',
			action: () => onMoveOutToDock?.(folder.id, item.key)
		});

		for (const target of otherFolders.slice(0, 4)) {
			items.push({
				id: `move-folder-${target.id}`,
				label: `Move to ${target.name}`,
				icon: 'drive_file_move',
				action: () => onMoveBetweenFolders?.(folder.id, target.id, item.key)
			});
		}

		items.push(
			{ id: 'sep-rm', label: '', separator: true },
			{
				id: 'remove',
				label: 'Remove from Folder',
				icon: 'delete',
				danger: true,
				action: () => onRemoveApp?.(folder.id, item.key)
			}
		);
		const seenIds = new Set<string>();
		const uniqueItems: ContextMenuItem[] = [];
		for (const menuItem of items) {
			const baseId = menuItem.id || 'item';
			let id = baseId;
			let n = 1;
			while (seenIds.has(id)) {
				n += 1;
				id = `${baseId}-${n}`;
			}
			seenIds.add(id);
			uniqueItems.push(id === menuItem.id ? menuItem : { ...menuItem, id });
		}
		return uniqueItems;
	}

	function togglePickerApp(app: DesktopAppInfo): void {
		const key = normalizeAppKey(app.id);
		if (inFolderKeys.has(key)) {
			onRemoveApp?.(folder.id, key);
		} else {
			onAddApp?.(folder.id, app.id);
		}
	}
</script>

{#snippet tileIcon(gicon: any | null, iconName: string | null | undefined, appId: string, size: number)}
	{#if gicon}
		<image class="dock-folder-tile-img" {gicon} pixel-size={size} />
	{:else if iconName}
		{#if isGenericBrowserIcon(iconName)}
			<box
				class="dock-fallback-globe"
				width-request={size}
				height-request={size}
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="center"
			>
				<MatIcon name="public" size={Math.round(size * 0.64)} center />
			</box>
		{:else if iconName.startsWith('/') || iconName.startsWith('file://')}
			<CoverImage
				file={iconName.startsWith('file://') ? iconName.slice(7) : iconName}
				width={size}
				height={size}
				radius={Math.max(4, Math.round(size * 0.22))}
			/>
		{:else}
			<image class="dock-folder-tile-img" icon-name={iconName} pixel-size={size} />
		{/if}
	{:else if appId.startsWith('chrome-')}
		<box
			class="dock-fallback-globe"
			width-request={size}
			height-request={size}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
		>
			<MatIcon name="public" size={Math.round(size * 0.64)} center />
		</box>
	{:else}
		<box
			width-request={size}
			height-request={size}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
		>
			<MatIcon name="apps" size={Math.round(size * 0.68)} center />
		</box>
	{/if}
{/snippet}

<window
	class="shell-popover dock-app-folder-window blur-r-card"
	namespace="shell-dock-folder"
	layer="overlay"
	anchor={anchor ??
		(position === 'left'
			? 'left bottom'
			: position === 'right'
				? 'right bottom'
				: 'bottom left')}
	layer-margin-bottom={marginBottom ?? (position === 'bottom' ? Math.max(76, iconSize + 36) : 24)}
	layer-margin-top={marginTop ?? 0}
	layer-margin-right={marginRight ?? (position === 'right' ? Math.max(76, iconSize + 36) : 0)}
	layer-margin-left={marginLeft ?? (position === 'left' ? Math.max(76, iconSize + 36) : 24)}
	exclusivity="ignore"
	keymode="on-demand"
	resizable={false}
	{monitor}
	decorated={false}
	oncloserequest={() => requestClose()}
	onkeydown={handleWindowKeyDown}
	{@attach attachDismissOnBlur}
>
	<revealer
		class="dock-folder-revealer"
		reveal-child={revealed}
		transition-type={revealTransitionType}
		transition-duration={scaleDuration(180)}
		{@attach attachRevealOnMap}
	>
		<box
			class="dock-app-folder-body"
			orientation="vertical"
			spacing={8}
			width-request={popoverWidth}
		>
			<!-- Header: inline rename or clickable title + Add Apps toggle + Close -->
			<box class="dock-folder-header" orientation="horizontal" spacing={6} valign="center">
				{#if renaming}
					<entry
						class="shell-entry dock-folder-rename-entry"
						hexpand={true}
						value={draftName}
						placeholder-text="Folder name…"
						aria-label="Folder name"
						oninput={(v: string) => {
							draftName = v;
						}}
						onactivate={commitRename}
						{@attach attachRenameEntry}
					/>
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label="Save folder name"
						tooltip="Save"
						onclick={commitRename}
					>
						<MatIcon name="check" size={15} />
					</button>
				{:else}
					<button
						class="dock-folder-title-btn"
						hexpand={true}
						halign="start"
						focusable
						aria-label={`Rename ${folder.name}`}
						tooltip="Click to rename"
						onclick={startRename}
					>
						<box orientation="horizontal" spacing={5} valign="center">
							<label
								class="shell-pop-title dock-folder-title-label"
								accessible-role="heading"
								ellipsize="end"
								max-width-chars={18}
							>
								{folder.name}
							</label>
							<MatIcon name="edit" size={12} class="dock-folder-edit-icon" />
						</box>
					</button>
				{/if}

				{#if !renaming}
					<button
						class="shell-icon-btn sm dock-folder-add-btn"
						class:active={pickerOpen}
						focusable
						aria-label={pickerOpen ? 'Done adding apps' : 'Add apps to folder'}
						tooltip={pickerOpen ? 'Done' : 'Add Apps'}
						onclick={togglePicker}
					>
						<MatIcon name={pickerOpen ? 'check' : 'add'} size={15} />
					</button>
				{/if}

				<button
					class="shell-icon-btn sm"
					focusable
					aria-label={`Close ${folder.name}`}
					tooltip="Close"
					onclick={() => requestClose()}
				>
					<MatIcon name="close" size={15} />
				</button>
			</box>

			{#if pickerOpen}
				<!-- Searchable Add-Apps Picker -->
				<box orientation="vertical" spacing={8}>
					<box class="dock-folder-picker-bar" orientation="horizontal" spacing={6} valign="center">
						<entry
							class="shell-entry dock-folder-picker-search"
							hexpand={true}
							value={pickerQuery}
							placeholder-text="Search apps to add…"
							aria-label="Search apps to add"
							oninput={(v: string) => {
								pickerQuery = v;
							}}
							onactivate={() => {
								const first = filteredInstalledApps[0];
								if (first) togglePickerApp(first);
							}}
							{@attach attachPickerSearch}
						/>
						{#if pickerQuery.length > 0}
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Clear search"
								tooltip="Clear"
								onclick={clearPickerQuery}
							>
								<MatIcon name="close" size={14} />
							</button>
						{/if}
					</box>

					<scrolledwindow
						class="dock-folder-scroll"
						hscrollbar-policy="never"
						vscrollbar-policy="automatic"
						max-content-height={290}
						propagate-natural-height={true}
					>
						<box orientation="vertical" spacing={2} valign="start" vexpand={false}>
							{#if filteredInstalledApps.length === 0}
								<box
									class="dock-folder-empty"
									orientation="vertical"
									spacing={6}
									halign="center"
									valign="center"
								>
									<MatIcon name="search_off" size={22} class="shell-muted" center />
									<label class="shell-muted" label="No matching apps" />
								</box>
							{:else}
								{#each filteredInstalledApps as app (app.id)}
									{@const appKey = normalizeAppKey(app.id)}
									{@const inFolder = inFolderKeys.has(appKey)}
									<button
										class="dock-folder-picker-row"
										class:in-folder={inFolder}
										hexpand={true}
										vexpand={false}
										focusable
										aria-label={inFolder
											? `Remove ${app.name} from ${folder.name}`
											: `Add ${app.name} to ${folder.name}`}
										onclick={() => togglePickerApp(app)}
									>
										<box orientation="horizontal" spacing={9} valign="center" hexpand={true}>
											{@render tileIcon(null, app.iconPath ?? app.icon, app.id, 24)}
											<label
												class="dock-folder-picker-name"
												label={app.name}
												xalign={0}
												hexpand={true}
												ellipsize="end"
											/>
											<MatIcon
												name={inFolder ? 'check_circle' : 'add_circle_outline'}
												size={16}
												class={inFolder ? 'shell-primary-icon' : 'shell-muted'}
											/>
										</box>
									</button>
								{/each}
							{/if}
						</box>
					</scrolledwindow>

					<box class="dock-folder-footer" orientation="horizontal" valign="center" hexpand={true}>
						<label
							class="dock-folder-count-label"
							label={folder.apps.length === 1
								? '1 app in folder'
								: `${folder.apps.length} apps in folder`}
							xalign={0}
							hexpand={true}
						/>
						<button
							class="shell-chip sm"
							focusable
							aria-label="Done editing folder apps"
							onclick={() => {
								pickerOpen = false;
							}}
						>
							<label>Done</label>
						</button>
					</box>
				</box>
			{:else if folder.apps.length === 0}
				<!-- Clean Empty Folder State -->
				<box
					class="dock-folder-empty"
					orientation="vertical"
					spacing={8}
					halign="fill"
					valign="center"
				>
					<MatIcon name="folder_open" size={28} class="shell-muted" center />
					<label class="shell-muted" label="Empty folder" />
					<button
						class="shell-chip sm"
						halign="center"
						focusable
						onclick={openPicker}
					>
						<box orientation="horizontal" spacing={5} valign="center">
							<MatIcon name="add" size={14} />
							<label>Add Apps</label>
						</box>
					</button>
				</box>
			{:else}
				<!-- Stateless App Launcher Grid -->
				<scrolledwindow
					class="dock-folder-scroll"
					hscrollbar-policy="never"
					vscrollbar-policy="automatic"
					max-content-height={340}
					propagate-natural-height={true}
				>
					<box
						class="dock-folder-grid"
						orientation="vertical"
						spacing={4}
						hexpand={true}
						vexpand={false}
						valign="start"
					>
						{#each gridRows as row, rIdx (`row-${rIdx}`)}
							<box orientation="horizontal" spacing={4} homogeneous={true} hexpand={true} vexpand={false}>
								{#each row as cell, cIdx (cell ? cell.item.key : `empty-${rIdx}-${cIdx}`)}
									{#if cell}
										{@const item = cell.item}
										{@const idx = cell.idx}
										<box class="dock-folder-tile-wrap" halign="fill" valign="start" vexpand={false}>
											<ContextMenu
												label={`${item.name} options`}
												items={() => buildTileMenuItems(item, idx)}
												onbind={(api) => tileMenus.set(item.key, api)}
												onclose={() => {
													childMenuOpen = false;
												}}
											/>
											<button
												class="dock-folder-app-tile"
												hexpand={true}
												vexpand={false}
												valign="start"
												focusable
												tooltip={item.name}
												aria-label={`Launch ${item.name}`}
												onclick={() => requestClose(() => onLaunchApp?.(item))}
												onpointerup={(e: { button?: number }) => {
													if (e?.button === 1) {
														requestClose(() => onNewWindow?.(item));
													}
												}}
												{@attach attachTileButton(item.key)}
												{@attach attachTileMenu(item.key)}
												{@attach attachTileDrop(item.key)}
											>
												<box
													orientation="vertical"
													spacing={6}
													halign="center"
													valign="center"
												>
													{@render tileIcon(item.gicon, item.iconName, item.appId, 44)}
													<label
														class="dock-folder-app-label"
														label={item.name}
														max-width-chars={12}
														ellipsize="end"
														xalign={0.5}
													/>
												</box>
											</button>
										</box>
									{:else}
										<box class="dock-folder-tile-spacer" />
									{/if}
								{/each}
							</box>
						{/each}
					</box>
				</scrolledwindow>
			{/if}
		</box>
	</revealer>
</window>
