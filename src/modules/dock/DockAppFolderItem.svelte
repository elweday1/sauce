<script lang="ts">
	/**
	 * Stateless 2x2 Frosted Glass App Folder Dock Item (`src/modules/dock/DockAppFolderItem.svelte`).
	 *
	 * - Pure launcher folder: zero running dots, zero unread/count badges, zero audio badges.
	 * - Matches `renderDockItem` & `DockFolderStack` exact `<overlay>` + `<fixed>` +
	 *   `can-target={false}` `.dock-icon-visual` structure so GPU `MagneticDockWave`
	 *   magnification, lift, and drag transforms stay pixel-locked.
	 * - Supports click-to-open, drag-to-reorder, drag-off-to-remove, right-click context menu,
	 *   drop-target ring highlight, and spring-loaded OS file-drag open.
	 */
	import { nativeDropTarget } from '#ui/gestures';
	import { setup, type UiAttachment } from '#ui/surface';
	import {
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import type {
		DockFolderAppItem,
		DockPinnedSlot,
		DockPosition
	} from './dock-store.svelte.ts';

	type FolderSlot = Extract<DockPinnedSlot, { kind: 'folder' }>;

	const SPRING_OPEN_MS = 550;

	let {
		folder,
		monKey: _monKey = '',
		iconSize,
		position,
		isOpen = false,
		isDropTarget = false,
		attachButton,
		attachVisual,
		attachDnd,
		onToggleOpen,
		onOpenRename,
		onOpenPicker,
		onUngroup,
		onDelete,
		onHoverEnter,
		onHoverLeave,
		onMenuOpenChange,
		onSpringOpen,
		onButtonReady
	}: {
		folder: FolderSlot;
		monKey?: string;
		iconSize: number;
		position: DockPosition;
		isOpen?: boolean;
		isDropTarget?: boolean;
		attachButton: UiAttachment;
		attachVisual: UiAttachment;
		attachDnd: UiAttachment;
		onToggleOpen?: (folderId: string, buttonWidget?: any) => void;
		onOpenRename?: (folderId: string, buttonWidget?: any) => void;
		onOpenPicker?: (folderId: string, buttonWidget?: any) => void;
		onUngroup?: (folderId: string) => void;
		onDelete?: (folderId: string) => void;
		onHoverEnter?: () => void;
		onHoverLeave?: () => void;
		onMenuOpenChange?: (open: boolean) => void;
		onSpringOpen?: (folderId: string, buttonWidget?: any) => void;
		onButtonReady?: (buttonWidget: any | null) => void;
	} = $props();

	let btnRef: any = null;
	let menuApi = $state<ContextMenuApi | null>(null);
	let springTimer: ReturnType<typeof setTimeout> | null = null;

	const isVertical = $derived(position === 'left' || position === 'right');
	const miniSize = $derived(Math.max(10, Math.floor((iconSize - 12) / 2)));
	const topApps = $derived(folder.apps.slice(0, 4));
	const row0 = $derived(topApps.slice(0, 2));
	const row1 = $derived(topApps.slice(2, 4));

	function clearSpringTimer(): void {
		if (springTimer !== null) {
			clearTimeout(springTimer);
			springTimer = null;
		}
	}

	const attachOwnBtnRef = setup((w: any) => {
		btnRef = w;
		onButtonReady?.(w);
		return () => {
			clearSpringTimer();
			if (btnRef === w) {
				btnRef = null;
				onButtonReady?.(null);
			}
		};
	});

	const attachMenuTrigger = contextMenuTrigger(() => {
		onMenuOpenChange?.(true);
		return menuApi;
	});

	const attachFileSpringDrop = nativeDropTarget({
		accept: ['files', 'text'],
		action: 'all',
		hoverClass: 'dnd-drop-over',
		onEnter: () => {
			clearSpringTimer();
			springTimer = setTimeout(() => {
				springTimer = null;
				onSpringOpen?.(folder.id, btnRef);
			}, SPRING_OPEN_MS);
		},
		onLeave: () => {
			clearSpringTimer();
		},
		onDrop: () => {
			clearSpringTimer();
			onSpringOpen?.(folder.id, btnRef);
			return true;
		}
	});

	function isGenericBrowserIcon(iconName: string): boolean {
		return (
			iconName === 'applications-internet' ||
			iconName === 'internet-web-browser' ||
			iconName === 'web-browser'
		);
	}

	function buildMenuItems(): ContextMenuItem[] {
		return [
			{ id: 'hdr', label: folder.name, section: true },
			{
				id: 'open',
				label: 'Open Folder',
				icon: 'folder_open',
				action: () => onToggleOpen?.(folder.id, btnRef)
			},
			{
				id: 'add-apps',
				label: 'Add Apps…',
				icon: 'add_circle',
				action: () => onOpenPicker?.(folder.id, btnRef)
			},
			{
				id: 'rename',
				label: 'Rename Folder',
				icon: 'edit',
				action: () => onOpenRename?.(folder.id, btnRef)
			},
			{ id: 'sep-manage', label: '', separator: true },
			{
				id: 'ungroup',
				label: 'Ungroup to Dock',
				icon: 'unfold_more',
				disabled: folder.apps.length === 0,
				action: () => onUngroup?.(folder.id)
			},
			{
				id: 'delete',
				label: 'Remove Folder',
				icon: 'delete',
				danger: true,
				action: () => onDelete?.(folder.id)
			}
		];
	}
</script>

{#snippet miniAppIcon(app: DockFolderAppItem)}
	{#if app.gicon}
		<image class="dock-app-folder-mini-img" gicon={app.gicon} pixel-size={miniSize} />
	{:else if app.iconName}
		{#if isGenericBrowserIcon(app.iconName)}
			<box
				class="dock-app-folder-mini-globe"
				width-request={miniSize}
				height-request={miniSize}
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="center"
			>
				<MatIcon name="public" size={Math.max(8, Math.round(miniSize * 0.72))} center />
			</box>
		{:else if app.iconName.startsWith('/') || app.iconName.startsWith('file://')}
			<CoverImage
				file={app.iconName.startsWith('file://') ? app.iconName.slice(7) : app.iconName}
				width={miniSize}
				height={miniSize}
				radius={Math.max(2, Math.round(miniSize * 0.22))}
			/>
		{:else}
			<image class="dock-app-folder-mini-img" icon-name={app.iconName} pixel-size={miniSize} />
		{/if}
	{:else if app.appId.startsWith('chrome-')}
		<box
			class="dock-app-folder-mini-globe"
			width-request={miniSize}
			height-request={miniSize}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
		>
			<MatIcon name="public" size={Math.max(8, Math.round(miniSize * 0.72))} center />
		</box>
	{:else}
		<MatIcon name="apps" size={Math.max(8, Math.round(miniSize * 0.76))} center />
	{/if}
{/snippet}

<box class="dock-item-wrap" hexpand vexpand>
	<ContextMenu
		label={`${folder.name} folder options`}
		items={buildMenuItems}
		onbind={(api) => {
			menuApi = api;
		}}
		onclose={() => {
			onMenuOpenChange?.(false);
		}}
	/>

	<button
		class="dock-item dock-app-folder-btn"
		class:active={isOpen}
		class:dnd-folder-target={isDropTarget}
		hexpand
		vexpand
		focusable
		aria-label={folder.apps.length === 1
			? `${folder.name} folder, 1 app`
			: `${folder.name} folder, ${folder.apps.length} apps`}
		onclick={() => onToggleOpen?.(folder.id, btnRef)}
		onpointerenter={() => onHoverEnter?.()}
		onpointerleave={() => onHoverLeave?.()}
		{@attach attachButton}
		{@attach attachOwnBtnRef}
		{@attach attachDnd}
		{@attach attachFileSpringDrop}
		{@attach attachMenuTrigger}
	>
		<box
			class="dock-item-inner"
			orientation={isVertical ? 'horizontal' : 'vertical'}
			spacing={2}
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
						<box
							class="dock-app-folder-squircle"
							class:open={isOpen}
							class:drop-target={isDropTarget}
							width-request={iconSize}
							height-request={iconSize}
							halign="center"
							valign="center"
							can-target={false}
						>
							{#if topApps.length === 0}
								<MatIcon name="folder" size={Math.round(iconSize * 0.56)} center />
							{:else}
								<box
									class="dock-app-folder-grid"
									orientation="vertical"
									spacing={2}
									halign="center"
									valign="center"
									can-target={false}
								>
									<box orientation="horizontal" spacing={2} halign="center" valign="center" can-target={false}>
										{#each row0 as app (app.key)}
											<box width-request={miniSize} height-request={miniSize} hexpand={false} vexpand={false} halign="center" valign="center" can-target={false}>
												{@render miniAppIcon(app)}
											</box>
										{/each}
										{#if row0.length === 1}
											<box width-request={miniSize} height-request={miniSize} hexpand={false} vexpand={false} can-target={false} />
										{/if}
									</box>
									<box orientation="horizontal" spacing={2} halign="center" valign="center" can-target={false}>
										{#each row1 as app (app.key)}
											<box width-request={miniSize} height-request={miniSize} hexpand={false} vexpand={false} halign="center" valign="center" can-target={false}>
												{@render miniAppIcon(app)}
											</box>
										{/each}
										{#if row1.length === 0}
											<box width-request={miniSize} height-request={miniSize} hexpand={false} vexpand={false} can-target={false} />
											<box width-request={miniSize} height-request={miniSize} hexpand={false} vexpand={false} can-target={false} />
										{:else if row1.length === 1}
											<box width-request={miniSize} height-request={miniSize} hexpand={false} vexpand={false} can-target={false} />
										{/if}
									</box>
								</box>
							{/if}
						</box>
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
