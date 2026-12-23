<script lang="ts">
	/**
	 * Reusable Editable 2D Spring Grid Stage (`src/ui/components/EditableGridStage.svelte`).
	 *
	 * Renders a `createSortableGrid` layout with edit-mode tile overlays (context menu,
	 * floating action capsule, size badge, X/Y/XY resize grips) and unclipped GPU-transformed
	 * DnD overlay (drop shadow, resize ghost + HUD, floating drag card), while preserving
	 * per-module CSS class prefixes (`cc-*` / `dash-*`).
	 */
	import type { Snippet } from 'svelte';
	import type { PlacedGridItem } from '../lib/gestures.ts';
	import ContextMenu from './ContextMenu.svelte';
	import MatIcon from './Icon.svelte';
	import { contextMenuTrigger } from '../lib/context-menu-trigger.ts';
	import type { EditableGridDndHandle } from '../lib/editable-grid.svelte.ts';
	import type { UiAttachment } from '../lib/surface.ts';
	import type { ContextMenuApi, ContextMenuItem } from '../lib/types.ts';

	let {
		gridKey,
		cssPrefix,
		dnd,
		items,
		editMode,
		selectedId,
		canRemove,
		getItemMeta,
		getAllowedSpans,
		getAllowedRowSpans,
		buildContextMenu,
		onRemove,
		itemKindLabel = 'tile',
		compactMaxSpan = 1,
		minSizeBadgeSpan = 1,
		minBottomGripSpan = 1,
		minGhostLabelSpan = 2,
		ghostIconClass = 'shell-primary-icon',
		rowHeight,
		rowGap = 8,
		clipTileWrap = false,
		removeBtnSize,
		removeIconSize = 11,
		centerCompactCapsule = false,
		getCapsulePinned,
		getTileExtraClass,
		attachTileWidget,
		capsuleExtra,
		renderTile,
		renderFloatingTile,
		extraOverlays
	}: {
		gridKey: string | number;
		cssPrefix: string;
		dnd: EditableGridDndHandle<string>;
		items: readonly PlacedGridItem<string>[];
		editMode: boolean;
		selectedId: string | null;
		canRemove: boolean;
		getItemMeta: (id: string) => { label: string; icon: string };
		getAllowedSpans: (id: string) => readonly number[];
		getAllowedRowSpans: (id: string) => readonly number[];
		buildContextMenu: (id: string, span: number, rowSpan: number) => ContextMenuItem[];
		onRemove: (id: string) => void;
		itemKindLabel?: string;
		compactMaxSpan?: number;
		minSizeBadgeSpan?: number;
		minBottomGripSpan?: number;
		minGhostLabelSpan?: number;
		ghostIconClass?: string;
		rowHeight?: number;
		rowGap?: number;
		clipTileWrap?: boolean;
		removeBtnSize?: number;
		removeIconSize?: number;
		centerCompactCapsule?: boolean;
		getCapsulePinned?: (id: string) => boolean;
		getTileExtraClass?: (id: string, span: number, rowSpan: number) => Record<string, boolean>;
		attachTileWidget?: (id: string) => UiAttachment;
		capsuleExtra?: Snippet<[PlacedGridItem<string>, { label: string; icon: string }]>;
		renderTile: Snippet<[PlacedGridItem<string>, number]>;
		renderFloatingTile: Snippet<[string, number, number]>;
		extraOverlays?: Snippet;
	} = $props();

	const ctxMenus = new Map<string, ContextMenuApi>();
	const noopAttach: UiAttachment = () => {};

	$effect(() => {
		if (!editMode) ctxMenus.clear();
		return () => ctxMenus.clear();
	});

	const dragCtrl = $derived(dnd.controller);
	const draggingItem = $derived(
		dnd.draggingId ? items.find((i) => i.id === dnd.draggingId) ?? null : null
	);
</script>

{#key gridKey}
	<overlay vexpand valign="start">
		<box
			{@attach dragCtrl.grid}
			class="{cssPrefix}-spring-grid"
			class:is-dragging={dnd.draggingId !== null}
			valign="start"
			halign="start"
		>
			{#each items as item (item.id)}
				{@const meta = getItemMeta(item.id)}
				{@const rSpan = item.rowspan ?? item.rowSpan ?? 1}
				{@const tileH = rowHeight ? rSpan * rowHeight + (rSpan - 1) * rowGap : undefined}
				{@const canResizeX = getAllowedSpans(item.id).length > 1}
				{@const canResizeY = getAllowedRowSpans(item.id).length > 1}
				{@const isSelected = editMode && selectedId === item.id}
				{@const isPinned = getCapsulePinned?.(item.id) ?? false}
				{@const extraCls = getTileExtraClass?.(item.id, item.span, rSpan)}
				<box
					{@attach dragCtrl.item(item.id)}
					{@attach attachTileWidget ? attachTileWidget(item.id) : noopAttach}
					height-request={tileH}
					overflow={clipTileWrap ? 'hidden' : undefined}
					class={[
						`${cssPrefix}-tile-wrap`,
						extraCls,
						{
							editing: editMode,
							compact: item.span <= compactMaxSpan,
							selected: isSelected,
							dragging: dnd.draggingId === item.id,
							resizing: dnd.resizingId === item.id
						}
					]}
					orientation="vertical"
					spacing={0}
				>
					{#if editMode}
						<ContextMenu
							label={`${meta.label} ${itemKindLabel} options`}
							items={buildContextMenu(item.id, item.span, rSpan)}
							onbind={(api) => ctxMenus.set(item.id, api)}
						/>
					{/if}
					<overlay vexpand valign="fill" hexpand>
						{@render renderTile(item, rSpan)}

						{#if editMode}
							<overlay
								type="overlay"
								class="{cssPrefix}-edit-overlay"
								vexpand
								valign="fill"
								hexpand
								cursor={dnd.draggingId === item.id ? 'grabbing' : 'grab'}
								tooltip="{meta.label} ({item.span}×{rSpan}) · Drag to move · Pull edge or corner to resize"
								{@attach contextMenuTrigger(() => ctxMenus.get(item.id))}
							>
								<box type="child" hexpand vexpand />

								{#if capsuleExtra || canRemove}
									{@const centerCap = centerCompactCapsule && item.span === 1}
									<box
										type="overlay"
										class="{cssPrefix}-edit-capsule"
										class:has-pinned={isPinned}
										spacing={1}
										halign={centerCap ? 'center' : 'end'}
										valign="start"
										margin-top={centerCap ? 3 : removeBtnSize ? 6 : 5}
										margin-end={centerCap ? 0 : removeBtnSize ? 6 : 7}
									>
										{#if capsuleExtra}
											{@render capsuleExtra(item, meta)}
										{/if}
										{#if canRemove}
											<button
												class="{cssPrefix}-edit-remove"
												width-request={removeBtnSize}
												height-request={removeBtnSize}
												hexpand={removeBtnSize ? false : undefined}
												vexpand={removeBtnSize ? false : undefined}
												focusable
												aria-label={`Remove ${meta.label}`}
												tooltip={`Remove ${meta.label}`}
												onclick={() => onRemove(item.id)}
											>
												<MatIcon name="close" size={removeIconSize} center />
											</button>
										{/if}
									</box>
								{/if}

								{#if item.span >= minSizeBadgeSpan && (isSelected || dnd.resizingId === item.id)}
									<label
										type="overlay"
										class="{cssPrefix}-edit-size-badge shell-num"
										halign="start"
										valign="end"
										margin-start={8}
										margin-bottom={6}
									>
										{item.span}×{rSpan}
									</label>
								{/if}

								{#if canResizeX}
									<box
										type="overlay"
										class="{cssPrefix}-resize-handle-zone"
										valign="fill"
										halign="end"
										margin-bottom={canResizeY ? 16 : 0}
										cursor="ew-resize"
										tooltip="Drag right edge to resize width ({item.span}×{rSpan})"
									>
										<box class="{cssPrefix}-resize-pill" hexpand valign="center" halign="end" />
									</box>
								{/if}

								{#if canResizeY && item.span >= minBottomGripSpan}
									<box
										type="overlay"
										class="{cssPrefix}-resize-bottom-zone"
										valign="end"
										halign="fill"
										margin-end={16}
										cursor="ns-resize"
										tooltip="Drag bottom edge to resize height ({item.span}×{rSpan})"
									>
										<box class="{cssPrefix}-resize-pill-y" vexpand valign="end" halign="center" />
									</box>
								{/if}

								{#if canResizeY}
									<box
										type="overlay"
										class="{cssPrefix}-resize-corner-zone"
										valign="end"
										halign="end"
										cursor="nwse-resize"
										tooltip="Drag corner to resize ({item.span}×{rSpan})"
									>
										<box class="{cssPrefix}-resize-corner-grip" halign="end" valign="end" />
									</box>
								{/if}
							</overlay>
						{/if}
					</overlay>
				</box>
			{/each}
		</box>

		<!-- Unclipped GPU-Transformed DnD Overlay -->
		<box type="overlay" can-target={false} {@attach dragCtrl.overlay}>
			{#if (dnd.draggingId && !dnd.settlingDrag) || (dnd.resizingId && !dnd.settlingResize)}
				<box {@attach dragCtrl.dropShadow} class="{cssPrefix}-drop-shadow" can-target={false} />
			{/if}

			{#if dnd.resizingId}
				{@const rMeta = getItemMeta(dnd.resizingId)}
				<box
					{@attach dragCtrl.resizeGhost}
					class="{cssPrefix}-resize-ghost"
					class:axis-x={dnd.activeResizeAxis === 'x'}
					class:axis-y={dnd.activeResizeAxis === 'y'}
					class:axis-xy={dnd.activeResizeAxis === 'xy'}
					valign="fill"
					can-target={false}
				>
					<box hexpand vexpand spacing={8} halign="center" valign="center">
						<MatIcon name={rMeta.icon} size={18} class={ghostIconClass} />
						{#if dnd.resizePreviewSpan >= minGhostLabelSpan}
							<label class="shell-pop-title" ellipsize="end" width-chars={1}>
								{rMeta.label}
							</label>
						{/if}
						<label class="{cssPrefix}-resize-hud shell-num">
							{dnd.resizePreviewSpan}×{dnd.resizePreviewRowSpan}
						</label>
					</box>
				</box>
			{/if}

			{#if dnd.draggingId}
				<box
					{@attach dragCtrl.floatingCard}
					class="{cssPrefix}-drag-overlay"
					class:settling={dnd.settlingDrag}
					orientation="vertical"
					can-target={false}
				>
					{#if draggingItem}
						{@render renderFloatingTile(
							draggingItem.id,
							draggingItem.span,
							draggingItem.rowspan ?? draggingItem.rowSpan ?? 1
						)}
					{/if}
				</box>
			{/if}
		</box>

		{#if extraOverlays}
			{@render extraOverlays()}
		{/if}
	</overlay>
{/key}
