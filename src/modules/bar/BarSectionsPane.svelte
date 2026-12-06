<script lang="ts">
	/**
	 * Bar Pills & Sections Settings Pane (`src/modules/bar/BarSectionsPane.svelte`).
	 *
	 * Pure drag-and-drop bar layout management using `#gtk`'s `createDndContext`:
	 * - Clear CC-style dotted drop zones & primary insertion indicator lines while dragging.
	 * - Drag any pill to reorder within a section or drop into Left / Center / Right / Hidden.
	 * - "+ Add Pill" picker discovers available bar-capable modules dynamically via `#host`.
	 */
	import { createDndContext, closestCenter } from '#ui/gestures';
	import { MatIcon } from '#ui';
	import { barState, type BarSection } from './bar-state.svelte.ts';

	type DropSection = BarSection | 'hidden';
	type DragData = { id: string; section: DropSection };
	type DropData =
		| { kind: 'section'; section: DropSection }
		| { kind: 'item'; section: DropSection; id: string; index: number };

	const SECTIONS: ReadonlyArray<{ id: BarSection; label: string; icon: string }> = [
		{ id: 'start', label: 'Left (Start)', icon: 'align_horizontal_left' },
		{ id: 'center', label: 'Center', icon: 'align_horizontal_center' },
		{ id: 'end', label: 'Right (End)', icon: 'align_horizontal_right' }
	];

	let activeDragId = $state<string | null>(null);
	let overDropId = $state<string | null>(null);
	let addPickerOpen = $state(false);
	let addingIds = $state<Record<string, boolean>>({});

	const availableModuleMap = $derived.by(() => {
		const map = new Map<
			string,
			{ label: string; icon: string; description: string; active: boolean }
		>();
		for (const info of barState.ctx?.listAvailableModules?.() ?? []) {
			map.set(info.id, {
				label: info.meta?.label || info.id,
				icon: info.meta?.icon || 'widgets',
				description: info.meta?.description || '',
				active: info.active
			});
		}
		return map;
	});

	function metaFor(id: string): { label: string; icon: string; description: string } {
		const found = availableModuleMap.get(id);
		return found
			? { label: found.label, icon: found.icon, description: found.description }
			: { label: id, icon: 'widgets', description: '' };
	}

	const placedSet = $derived.by(() => {
		const s = new Set<string>();
		for (const id of barState.layout.start) s.add(id);
		for (const id of barState.layout.center) s.add(id);
		for (const id of barState.layout.end) s.add(id);
		return s;
	});

	/** All known modules exposing an `inline`/`pill` surface (including unloaded ones!) not currently on the bar. */
	const addablePills = $derived.by(() => {
		const out: Array<{
			id: string;
			label: string;
			icon: string;
			description: string;
			active: boolean;
		}> = [];
		const seen = new Set<string>();

		for (const id of barState.layout.hidden) {
			if (!placedSet.has(id) && !seen.has(id)) {
				seen.add(id);
				const found = availableModuleMap.get(id);
				const m = metaFor(id);
				out.push({ id, ...m, active: found ? found.active : true });
			}
		}

		for (const info of barState.ctx?.listAvailableModules?.() ?? []) {
			if (placedSet.has(info.id) || seen.has(info.id)) continue;
			const hasInline = info.surfaces.includes('inline') || info.surfaces.includes('pill');
			if (!hasInline) continue;
			seen.add(info.id);
			out.push({
				id: info.id,
				label: info.meta?.label || info.id,
				icon: info.meta?.icon || 'widgets',
				description: info.meta?.description || '',
				active: info.active
			});
		}

		return out.sort((a, b) => a.label.localeCompare(b.label));
	});

	async function addPillToBar(id: string, isActive: boolean): Promise<void> {
		if (addingIds[id]) return;
		addingIds = { ...addingIds, [id]: true };
		try {
			if (!isActive) {
				await barState.ctx?.enableModule?.(id);
			}
			barState.pinSubmodule(id, 'end');
		} catch (err) {
			console.error(`[shell:bar] Failed adding pill "${id}":`, err);
		} finally {
			const next = { ...addingIds };
			delete next[id];
			addingIds = next;
		}
	}

	const dnd = createDndContext<DragData, DropData>({
		collisionDetection: closestCenter,
		dragThreshold: 4,
		liftScale: 1.03,
		onDragStart: ({ activeId }) => {
			activeDragId = activeId;
			overDropId = null;
		},
		onDragOver: ({ overId }) => {
			overDropId = overId;
		},
		onDragEnd: ({ activeId, overData, cancelled }) => {
			activeDragId = null;
			overDropId = null;
			if (cancelled || !overData) return;

			if (overData.section === 'hidden') {
				barState.hideWidget(activeId);
				return;
			}
			if (overData.kind === 'item') {
				if (overData.id === activeId) return;
				const currentSec = barState.findSection(activeId);
				if (currentSec === overData.section) {
					barState.reorderInSection(overData.section, activeId, overData.index);
				} else {
					barState.moveToSection(activeId, overData.section, overData.index);
				}
			} else {
				barState.moveToSection(activeId, overData.section);
			}
		}
	});

	$effect(() => {
		return () => dnd.cancel();
	});
</script>

<overlay hexpand>
	<box type="child" orientation="vertical" spacing={12} {@attach dnd.root}>
		<centerbox hexpand>
			<box type="start" orientation="vertical" spacing={2}>
				<label xalign={0} class="shell-section-title">Bar Pills & Sections</label>
				<label xalign={0} class="shell-pop-sub" wrap max-width-chars={50}>
					Drag pills to reorder or move them across Left, Center, Right, or Hidden.
				</label>
			</box>
			<box type="end" spacing={6} valign="center">
				<button
					class={['shell-chip sm', { on: addPickerOpen }]}
					focusable
					aria-label="Add pill to bar"
					aria-expanded={addPickerOpen}
					tooltip={addPickerOpen ? 'Close pill picker' : 'Add a pill to the bar'}
					onclick={() => (addPickerOpen = !addPickerOpen)}
				>
					<box spacing={4} valign="center">
						<MatIcon name={addPickerOpen ? 'close' : 'add'} size={14} />
						<label>{addPickerOpen ? 'Done' : 'Add Pill'}</label>
					</box>
				</button>
				<button
					class="shell-chip sm"
					focusable
					aria-label="Reset bar layout to defaults"
					tooltip="Reset bar layout to defaults"
					onclick={() => barState.reset()}
				>
					<label>Reset</label>
				</button>
			</box>
		</centerbox>

		{#if addPickerOpen}
			<box class="shell-card" orientation="vertical" spacing={6}>
				<label xalign={0} class="shell-section-label">AVAILABLE PILLS</label>
				{#if addablePills.length === 0}
					<label xalign={0} class="shell-pop-sub">
						All active bar pills are already placed. Enable more modules in System → Modules to add them here.
					</label>
				{:else}
					{#each addablePills as pill (pill.id)}
						<centerbox class="bar-dnd-row" hexpand>
							<box type="start" spacing={8} valign="center">
								<MatIcon name={pill.icon} size={16} class="shell-primary-icon" />
								<box orientation="vertical" spacing={1}>
									<label xalign={0}>{pill.label}</label>
									{#if pill.description}
										<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={38}>
											{pill.description}
										</label>
									{/if}
								</box>
							</box>
							<button
								type="end"
								class="shell-chip sm on"
								focusable
								disabled={Boolean(addingIds[pill.id])}
								aria-label={`Add ${pill.label} to bar`}
								tooltip={pill.active ? `Add ${pill.label} to bar` : `Enable and add ${pill.label} to bar`}
								onclick={() => void addPillToBar(pill.id, pill.active)}
							>
								<label>{addingIds[pill.id] ? 'Adding…' : pill.active ? 'Add' : 'Enable & Add'}</label>
							</button>
						</centerbox>
					{/each}
				{/if}
			</box>
		{/if}

		<box spacing={8} homogeneous hexpand>
		{#each SECTIONS as sec (sec.id)}
			{@const items = barState.layout[sec.id]}
			{@const secDropId = `section:${sec.id}`}
			{@const isSecOver =
				overDropId === secDropId ||
				(overDropId !== null &&
					overDropId.startsWith('item:') &&
					items.includes(overDropId.slice(5)))}
			<box
				class={[
					'shell-card bar-dnd-section',
					{ 'dragging-any': Boolean(activeDragId), 'drop-over': Boolean(activeDragId) && isSecOver }
				]}
				orientation="vertical"
				spacing={5}
				valign="start"
				hexpand
				{@attach dnd.droppable(secDropId, { data: { kind: 'section', section: sec.id } })}
			>
				<box spacing={5} valign="center">
					<MatIcon name={sec.icon} size={13} class="shell-muted-icon" />
					<label xalign={0} class="shell-section-label" hexpand>{sec.label.toUpperCase()}</label>
					<label class="m3-source-pill" label={String(items.length)} />
				</box>

				{#if items.length === 0}
					<box class="bar-dnd-empty" halign="fill" valign="center">
						<label xalign={0.5} hexpand class="shell-pop-sub">Drop here</label>
					</box>
				{:else}
					<box orientation="vertical" spacing={3}>
						{#each items as id, idx (id)}
							{@const meta = metaFor(id)}
							{@const itemDropId = `item:${id}`}
							{@const showInsertLine = Boolean(activeDragId) && overDropId === itemDropId && activeDragId !== id}
							<box orientation="vertical" spacing={2}>
								{#if showInsertLine}
									<box class="bar-dnd-insert-bar" hexpand />
								{/if}
								<centerbox
									class={['bar-dnd-row', { 'is-dragging': activeDragId === id }]}
									cursor={activeDragId === id ? 'grabbing' : 'grab'}
									hexpand
									{@attach dnd.draggable(id, { data: { id, section: sec.id } })}
									{@attach dnd.droppable(itemDropId, {
										data: { kind: 'item', section: sec.id, id, index: idx }
									})}
								>
									<box type="start" spacing={6} valign="center">
										<MatIcon name="drag_indicator" size={14} class="shell-muted-icon" />
										<MatIcon name={meta.icon} size={14} class="shell-primary-icon" />
										<label xalign={0} ellipsize="end" max-width-chars={14}>{meta.label}</label>
									</box>
									<button
										type="end"
										class="shell-icon-btn sm"
										focusable
										aria-label={`Hide ${meta.label}`}
										tooltip="Hide from bar"
										onclick={() => barState.hideWidget(id)}
									>
										<MatIcon name="visibility_off" size={13} />
									</button>
								</centerbox>
							</box>
						{/each}
					</box>
				{/if}
			</box>
		{/each}
		</box>

		<box
			class={[
				'shell-card bar-dnd-section',
				{
					'dragging-any': Boolean(activeDragId),
					'drop-over': Boolean(activeDragId) && overDropId === 'section:hidden'
				}
			]}
			orientation="vertical"
			spacing={5}
			{@attach dnd.droppable('section:hidden', { data: { kind: 'section', section: 'hidden' } })}
		>
			<box spacing={6} valign="center">
				<MatIcon name="visibility_off" size={13} class="shell-muted-icon" />
				<label xalign={0} class="shell-section-label">HIDDEN PILLS</label>
			</box>
			{#if barState.layout.hidden.length === 0}
				<box class="bar-dnd-empty" halign="fill" valign="center">
					<label xalign={0.5} hexpand class="shell-pop-sub">Drag a pill here to hide it</label>
				</box>
			{:else}
				<adw-wrapbox child-spacing={6} line-spacing={6} hexpand>
					{#each barState.layout.hidden as id (id)}
						{@const meta = metaFor(id)}
						<box
							class={['bar-dnd-row', { 'is-dragging': activeDragId === id }]}
							cursor={activeDragId === id ? 'grabbing' : 'grab'}
							spacing={6}
							valign="center"
							{@attach dnd.draggable(id, { data: { id, section: 'hidden' } })}
						>
							<MatIcon name={meta.icon} size={13} class="shell-muted-icon" />
							<label xalign={0} class="shell-pop-sub">{meta.label}</label>
							<button
								class="shell-chip sm"
								focusable
								aria-label={`Restore ${meta.label} to bar`}
								tooltip={`Restore ${meta.label} to bar`}
								onclick={() => barState.showWidget(id, 'end')}
							>
								<label>Show</label>
							</button>
						</box>
					{/each}
				</adw-wrapbox>
			{/if}
		</box>
	</box>

	<box type="overlay" can-target={false} {@attach dnd.overlay}>
		<box class="bar-dnd-floating" width-request={260} {@attach dnd.floatingCard}>
			{#if activeDragId}
				{@const dragMeta = metaFor(activeDragId)}
				<box spacing={8} valign="center" hexpand>
					<MatIcon name="drag_indicator" size={16} class="shell-primary-icon" />
					<MatIcon name={dragMeta.icon} size={16} class="shell-primary-icon" />
					<label xalign={0}>{dragMeta.label}</label>
				</box>
			{/if}
		</box>
	</box>
</overlay>
