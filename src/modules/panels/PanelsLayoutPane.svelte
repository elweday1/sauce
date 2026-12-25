<script lang="ts">
	/**
	 * Panel Items Settings Pane (`src/modules/panels/PanelsLayoutPane.svelte`).
	 *
	 * Drag-and-drop editor for the bottom panel row:
	 * - Drop an item into a gap to insert it, onto another item to group the two, or onto a group
	 *   to add it to the group.
	 * - Drag a member inside its group to reorder it, or out of the group to ungroup it.
	 * - Drag an item from Available into the layout. Clicking an item there appends it.
	 * - The dock and spacers can't be grouped.
	 */
	import { createDndContext, closestCenter } from '#ui/gestures';
	import { listGlances, MatIcon, resolveGlance, resolveSlots } from '#ui';
	import { getPanelsContext } from './index.ts';
	import {
		applyPanelDrop,
		PANEL_SPACER,
		type PanelEntry,
		type PanelTarget,
		ungroupPanelEntry
	} from './panels-layout-ops.ts';
	import {
		itemModuleId,
		panelEntries,
		resetLayout,
		saveLayout
	} from './panels-layout.svelte.ts';

	type DropData = PanelTarget;

	let activeId = $state<string | null>(null);
	let overId = $state<string | null>(null);

	const panelsCtx = getPanelsContext();
	const entries = $derived(panelEntries());
	const placed = $derived(
		new Set(entries.flatMap((entry) => (typeof entry === 'string' ? [entry] : entry)).map(itemModuleId))
	);

	/** Discovers available panel items dynamically from modules, glances, and slots (zero hardcoded list). */
	const catalog = $derived.by(() => {
		const map = new Map<string, { label: string; icon: string }>();
		const upsert = (id: string, meta: { label?: string; icon?: string }) => {
			if (!id || id === PANEL_SPACER) return;
			const prev = map.get(id);
			map.set(id, {
				label: prev?.label || meta.label || id,
				icon: prev?.icon || meta.icon || 'widgets'
			});
		};
		for (const slotEntry of resolveSlots('panel-item')) {
			upsert(slotEntry.id, {});
		}
		for (const gid of listGlances()) {
			const g = resolveGlance(gid);
			upsert(gid, { label: g?.label, icon: g?.icon });
		}
		for (const info of panelsCtx?.listAvailableModules?.() ?? []) {
			const hasStrip = info.surfaces.includes('inline') || info.surfaces.includes('pill');
			if (!hasStrip && !map.has(info.id)) continue;
			map.set(info.id, {
				label: info.meta?.label || map.get(info.id)?.label || info.id,
				icon: info.meta?.icon || map.get(info.id)?.icon || 'widgets'
			});
		}
		return map;
	});

	const unused = $derived(
		[...catalog.keys()]
			.filter((id) => !placed.has(itemModuleId(id)))
			.sort((a, b) => label(a).localeCompare(label(b)))
	);

	function label(id: string): string {
		if (id === PANEL_SPACER) return 'Spacer';
		const gid = itemModuleId(id);
		return catalog.get(gid)?.label ?? gid;
	}

	function icon(id: string): string {
		if (id === PANEL_SPACER) return 'space_bar';
		const gid = itemModuleId(id);
		return catalog.get(gid)?.icon ?? 'widgets';
	}

	function apply(src: number[] | null, value: PanelEntry | undefined, target: PanelTarget): void {
		saveLayout(applyPanelDrop(entries, src, value, target));
	}

	/** Dragged source: `src:<i>` or `src:<g>:<m>` for layout entries, `pal:<id>` for Available. */
	function resolveSource(id: string): { path: number[] | null; value: string | undefined; itemId: string } {
		if (id.startsWith('pal:')) {
			const itemId = id.slice(4);
			return { path: null, value: itemId, itemId };
		}
		const path = id.slice(4).split(':').map(Number);
		const entry = entries[path[0]];
		if (path.length === 2 && Array.isArray(entry)) {
			return { path, value: undefined, itemId: entry[path[1]] };
		}
		return { path, value: undefined, itemId: Array.isArray(entry) ? 'group' : (entry as string) };
	}

	/** Dropping onto an item merges it into a group. Dock, spacers and groups can't merge. */
	function canMerge(itemId: string, target: PanelTarget): boolean {
		if (target.kind !== 'slot' && target.kind !== 'member') return true;
		if (itemId === 'dock' || itemId === PANEL_SPACER || itemId === 'group') return false;
		if (target.kind === 'slot') {
			const entry = entries[target.index];
			return entry !== undefined && entry !== 'dock' && entry !== PANEL_SPACER;
		}
		return true;
	}

	const dnd = createDndContext<{ id: string }, DropData>({
		collisionDetection: closestCenter,
		dragThreshold: 4,
		liftScale: 1.03,
		onDragStart: ({ activeId: id }) => {
			activeId = id;
			overId = null;
		},
		onDragOver: ({ overId: id }) => {
			overId = id;
		},
		onDragEnd: ({ activeId: id, overData, cancelled }) => {
			activeId = null;
			overId = null;
			if (cancelled || !overData) return;
			const src = resolveSource(id);
			if (overData.kind === 'remove') {
				if (src.path) apply(src.path, undefined, overData);
				return;
			}
			if (!canMerge(src.itemId, overData)) return;
			apply(src.path, src.value, overData);
		}
	});

	$effect(() => {
		return () => dnd.cancel();
	});

	const isDragging = $derived(activeId !== null);
	const draggedItem = $derived(activeId ? resolveSource(activeId).itemId : null);
	const mergeOver = (target: PanelTarget) =>
		isDragging && draggedItem !== null && canMerge(draggedItem, target);
</script>

<overlay hexpand>
	<box type="child" class="panels-dnd" orientation="vertical" spacing={12} {@attach dnd.root}>
		<box spacing={8} valign="center">
			<box orientation="vertical" spacing={2} hexpand>
				<label xalign={0} class="shell-section-title">Panel Items</label>
				<label xalign={0} class="shell-pop-sub" wrap>
					Drop an item onto another to group them. Drag out of a group to split it.
				</label>
			</box>
			<button
				class="shell-chip sm"
				focusable
				aria-label="Reset panel to defaults"
				tooltip="Reset panel to defaults"
				onclick={() => resetLayout()}
			>
				<label>Reset</label>
			</button>
		</box>

		<box class="shell-card panels-dnd-card" orientation="vertical" spacing={8}>
			<box spacing={8} valign="center">
				<label xalign={0} hexpand class="shell-section-label">LAYOUT</label>
				<box
					class={['panels-dnd-remove', { visible: isDragging, over: overId === 'remove' }]}
					spacing={6}
					valign="center"
					{@attach dnd.droppable('remove', { data: { kind: 'remove' } })}
				>
					<MatIcon name="delete" size={14} class="shell-muted-icon" />
					<label class="shell-pop-sub">Drop here to remove</label>
				</box>
			</box>

			<adw-wrapbox class="panels-dnd-track" child-spacing={4} line-spacing={6} hexpand>
				{#each entries as entry, index (`${index}:${typeof entry === 'string' ? entry : entry.join(',')}`)}
					<box
						class={['panels-dnd-gap', { over: isDragging && overId === `top:${index}` }]}
						{@attach dnd.droppable(`top:${index}`, { data: { kind: 'top', index } })}
					/>

					{#if typeof entry === 'string'}
						<box
							class={[
								'panels-dnd-chip',
								{
									'is-spacer': entry === PANEL_SPACER,
									'is-dragging': activeId === `src:${index}`,
									'is-merge': overId === `slot:${index}` && mergeOver({ kind: 'slot', index })
								}
							]}
							cursor={activeId === `src:${index}` ? 'grabbing' : 'grab'}
							spacing={6}
							valign="center"
							{@attach dnd.draggable(`src:${index}`, { data: { id: entry } })}
							{@attach dnd.droppable(`slot:${index}`, { data: { kind: 'slot', index } })}
						>
							<MatIcon name={icon(entry)} size={14} class="shell-primary-icon" />
							<label class="panels-dnd-name">{label(entry)}</label>
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label={`Remove ${label(entry)}`}
								tooltip="Remove"
								onclick={() => apply([index], undefined, { kind: 'remove' })}
							>
								<MatIcon name="close" size={12} />
							</button>
						</box>
					{:else}
						<box
							class={['panels-dnd-group', { 'is-merge': overId === `slot:${index}` && mergeOver({ kind: 'slot', index }) }]}
							spacing={4}
							valign="center"
							{@attach dnd.droppable(`slot:${index}`, { data: { kind: 'slot', index } })}
						>
							<box
								class={['panels-dnd-group-head', { 'is-dragging': activeId === `src:${index}` }]}
								spacing={4}
								valign="center"
								cursor={activeId === `src:${index}` ? 'grabbing' : 'grab'}
								{@attach dnd.draggable(`src:${index}`, { data: { id: 'group' } })}
							>
								<MatIcon name="drag_indicator" size={13} class="shell-muted-icon" />
								<label class="shell-pop-sub">Group</label>
							</box>

							{#each entry as member, memberIndex (`${memberIndex}:${member}`)}
								<box
									class={['panels-dnd-gap', { over: isDragging && overId === `mem:${index}:${memberIndex}` }]}
									{@attach dnd.droppable(`mem:${index}:${memberIndex}`, {
										data: { kind: 'member', group: index, index: memberIndex }
									})}
								/>
								<box
									class={[
										'panels-dnd-chip',
										'is-member',
										{ 'is-dragging': activeId === `src:${index}:${memberIndex}` }
									]}
									cursor={activeId === `src:${index}:${memberIndex}` ? 'grabbing' : 'grab'}
									spacing={6}
									valign="center"
									{@attach dnd.draggable(`src:${index}:${memberIndex}`, { data: { id: member } })}
								>
									<MatIcon name={icon(member)} size={14} class="shell-primary-icon" />
									<label class="panels-dnd-name">{label(member)}</label>
									<button
										class="shell-icon-btn sm"
										focusable
										aria-label={`Remove ${label(member)} from group`}
										tooltip="Remove from group"
										onclick={() => apply([index, memberIndex], undefined, { kind: 'remove' })}
									>
										<MatIcon name="close" size={12} />
									</button>
								</box>
							{/each}
							<box
								class={['panels-dnd-gap', { over: isDragging && overId === `mem:${index}:${entry.length}` }]}
								{@attach dnd.droppable(`mem:${index}:${entry.length}`, {
									data: { kind: 'member', group: index, index: entry.length }
								})}
							/>
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Ungroup"
								tooltip="Split into separate items"
								onclick={() => saveLayout(ungroupPanelEntry(entries, index))}
							>
								<MatIcon name="call_split" size={13} />
							</button>
						</box>
					{/if}
				{/each}
				{#if entries.length === 0}
					<label class="shell-pop-sub" xalign={0} hexpand>Nothing in the panel. Add items below.</label>
				{/if}
			</adw-wrapbox>

			<box
				class={['panels-dnd-end', { over: isDragging && overId === `top:${entries.length}` }]}
				hexpand
				{@attach dnd.droppable(`top:${entries.length}`, { data: { kind: 'top', index: entries.length } })}
			>
				{#if isDragging}<label class="shell-pop-sub" hexpand xalign={0.5}>Drop at end</label>{/if}
			</box>

		</box>

		<box class="shell-card panels-dnd-card" orientation="vertical" spacing={8}>
			<label xalign={0} class="shell-section-label">AVAILABLE</label>
			<adw-wrapbox child-spacing={6} line-spacing={6} hexpand>
				<button
					class="shell-chip panels-dnd-palette-chip"
					tooltip="Add a spacer to the end"
					aria-label="Add spacer"
					onclick={() => apply(null, PANEL_SPACER, { kind: 'top', index: entries.length })}
					{@attach dnd.draggable(`pal:${PANEL_SPACER}`, { data: { id: PANEL_SPACER } })}
				>
					<box spacing={6} valign="center">
						<MatIcon name={icon(PANEL_SPACER)} size={14} />
						<label>Spacer</label>
					</box>
				</button>
				{#each unused as id (id)}
					<button
						class={['shell-chip panels-dnd-palette-chip', { 'is-dragging': activeId === `pal:${id}` }]}
						tooltip={`Add ${label(id)} to the end`}
						aria-label={`Add ${label(id)}`}
						onclick={() => apply(null, id, { kind: 'top', index: entries.length })}
						{@attach dnd.draggable(`pal:${id}`, { data: { id } })}
					>
						<box spacing={6} valign="center">
							<MatIcon name={icon(id)} size={14} />
							<label>{label(id)}</label>
						</box>
					</button>
				{/each}
			</adw-wrapbox>
		</box>
	</box>

	<box type="overlay" can-target={false} {@attach dnd.overlay}>
		<box class="shell-card panels-dnd-floating" width-request={180} {@attach dnd.floatingCard}>
			{#if activeId}
				{@const dragged = resolveSource(activeId)}
				<box spacing={8} valign="center" hexpand>
					<MatIcon name={icon(dragged.itemId)} size={16} class="shell-primary-icon" />
					<label xalign={0}>{dragged.itemId === 'group' ? 'Group' : label(dragged.itemId)}</label>
				</box>
			{/if}
		</box>
	</box>
</overlay>
