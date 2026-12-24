<script lang="ts">
	/**
	 * Vicinae / Raycast Action Panel Drawer (`src/modules/launcher/views/ActionPanelPopover.svelte`).
	 *
	 * Triggered by `Ctrl+K` (or clicking the Footer "Actions" button):
	 * - Live fuzzy filter over all actions & submenus
	 * - Keyboard navigation (`Up`/`Down`/`Ctrl+N`/`Ctrl+P`/`Enter`/`Esc`)
	 * - Section headers, icons, destructive styling, and keyboard shortcut badges
	 */
	import { setup } from '#ui/surface';
	import { createSearchIndex } from '#sys/search';
	import { MatIcon, createListNav } from '#ui';
	import type { IRAction, IRActionEntry, IRActionPanel, IRActionSubmenu } from '../ir.ts';
	import { formatShortcutLabel } from '../ir.ts';
	import LauncherIcon from './LauncherIcon.svelte';

	interface FlatActionRow {
		readonly id: string;
		readonly key: string;
		readonly sectionTitle?: string;
		readonly action?: IRAction;
		readonly submenu?: IRActionSubmenu;
	}

	let {
		open = false,
		panel,
		assetDir,
		onSelectAction,
		onClose
	}: {
		open?: boolean;
		panel?: IRActionPanel;
		assetDir?: string;
		onSelectAction: (action: IRAction) => void;
		onClose: () => void;
	} = $props();

	let filterText = $state('');
	let selectedIdx = $state(0);
	let selectionSource = $state<'keyboard' | 'pointer'>('keyboard');
	let submenuStack = $state<string[]>([]);
	let pendingSubmenuId: string | null = null;
	let filterEntry: any = null;
	let actionScrollWidget: any = null;
	let lastPointerX: number | null = null;
	let lastPointerY: number | null = null;
	let keyboardNavActive = false;
	let pointerHoverAllowed = false;

	function dedupeKey(seen: Map<string, number>, raw: string): string {
		const count = seen.get(raw) ?? 0;
		seen.set(raw, count + 1);
		return count === 0 ? raw : `${raw}~${count}`;
	}

	function resetPointerGuard() {
		lastPointerX = null;
		lastPointerY = null;
		keyboardNavActive = false;
		pointerHoverAllowed = false;
	}

	function handlePointerMove(e: { clientX?: number; clientY?: number }) {
		const x = Number(e?.clientX);
		const y = Number(e?.clientY);
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		if (lastPointerX === null || lastPointerY === null) {
			lastPointerX = x;
			lastPointerY = y;
			return;
		}
		if (Math.hypot(x - lastPointerX, y - lastPointerY) > 2) {
			lastPointerX = x;
			lastPointerY = y;
			keyboardNavActive = false;
			pointerHoverAllowed = true;
		}
	}

	function handleRowPointerEnter(idx: number, e: { clientX?: number; clientY?: number }) {
		handlePointerMove(e);
		if (keyboardNavActive || !pointerHoverAllowed) return;
		selectionSource = 'pointer';
		selectedIdx = idx;
	}

	function setKeyboardIndex(nextIdx: number) {
		selectionSource = 'keyboard';
		keyboardNavActive = true;
		pointerHoverAllowed = false;
		selectedIdx = nextIdx;
	}

	function findSubmenuById(
		items: ReadonlyArray<IRActionEntry>,
		id: string
	): IRActionSubmenu | null {
		for (const item of items) {
			if (item.kind === 'submenu' && item.id === id) return item;
			if (item.kind === 'section') {
				for (const sub of item.items) {
					if (sub.kind === 'submenu' && sub.id === id) return sub;
				}
			}
		}
		return null;
	}

	const activeSubmenu = $derived.by<IRActionSubmenu | null>(() => {
		if (submenuStack.length === 0) return null;
		let entries: ReadonlyArray<IRActionEntry> = panel?.items ?? [];
		let current: IRActionSubmenu | null = null;
		for (const id of submenuStack) {
			const next = findSubmenuById(entries, id);
			if (!next) return null;
			current = next;
			entries = next.items;
		}
		return current;
	});
	const currentEntries = $derived(activeSubmenu ? activeSubmenu.items : (panel?.items ?? []));

	interface IndexedActionEntry {
		readonly entry: IRAction | IRActionSubmenu;
		readonly sectionTitle?: string;
	}

	const indexedEntries = $derived.by<IndexedActionEntry[]>(() => {
		const out: IndexedActionEntry[] = [];
		for (const item of currentEntries) {
			if (item.kind === 'section') {
				for (const sub of item.items) {
					out.push({ entry: sub, sectionTitle: item.title });
				}
			} else {
				out.push({ entry: item });
			}
		}
		return out;
	});

	const actionSearchIndex = $derived(
		createSearchIndex(indexedEntries, (rec) =>
			rec.sectionTitle ? [rec.entry.title, rec.sectionTitle] : [rec.entry.title]
		)
	);

	const flatRows = $derived.by<FlatActionRow[]>(() => {
		const out: FlatActionRow[] = [];
		const seenIds = new Map<string, number>();
		const seenSections = new Set<string>();
		const matches = actionSearchIndex.search(filterText);

		for (const { entry, sectionTitle } of matches) {
			const header =
				sectionTitle && !seenSections.has(sectionTitle)
					? (seenSections.add(sectionTitle), sectionTitle)
					: undefined;
			const key = dedupeKey(seenIds, entry.id);
			if (entry.kind === 'action') {
				out.push({ id: entry.id, key, sectionTitle: header, action: entry });
			} else {
				out.push({ id: entry.id, key, sectionTitle: header, submenu: entry });
			}
		}
		return out;
	});

	function scrollActionIntoView(idx: number) {
		if (!actionScrollWidget) return;
		try {
			const adj = actionScrollWidget.get_vadjustment?.();
			if (!adj) return;
			const pageSize = Number(adj.get_page_size?.() ?? 0);
			const upper = Number(adj.get_upper?.() ?? 0);
			const lower = Number(adj.get_lower?.() ?? 0);
			const cur = Number(adj.get_value?.() ?? 0);
			if (pageSize <= 0 || upper <= pageSize) return;
			if (idx <= 0) {
				adj.set_value(lower);
				return;
			}
			const estTop = idx * 34;
			const estBottom = estTop + 42;
			if (estTop < cur) {
				adj.set_value(Math.max(lower, estTop - 6));
			} else if (estBottom > cur + pageSize) {
				adj.set_value(Math.min(upper - pageSize, estBottom - pageSize + 6));
			}
		} catch {
			// ignore headless
		}
	}

	$effect(() => {
		if (open) {
			filterText = '';
			selectionSource = 'keyboard';
			selectedIdx = 0;
			if (pendingSubmenuId) {
				const target = findSubmenuById(panel?.items ?? [], pendingSubmenuId);
				pendingSubmenuId = null;
				if (target) {
					void target.onOpen?.();
					submenuStack = [target.id];
				} else {
					submenuStack = [];
				}
			} else {
				submenuStack = [];
			}
			resetPointerGuard();
			queueMicrotask(() => filterEntry?.grab_focus?.());
		} else {
			pendingSubmenuId = null;
			resetPointerGuard();
		}
	});

	$effect(() => {
		if (selectedIdx >= flatRows.length) {
			selectedIdx = Math.max(0, flatRows.length - 1);
		}
	});

	$effect(() => {
		if (!open || selectionSource !== 'keyboard') return;
		const idx = selectedIdx;
		queueMicrotask(() => scrollActionIntoView(idx));
	});

	function popSubmenu() {
		if (submenuStack.length === 0) return false;
		submenuStack = submenuStack.slice(0, -1);
		filterText = '';
		resetPointerGuard();
		setKeyboardIndex(0);
		return true;
	}

	function triggerRow(row: FlatActionRow | undefined) {
		if (!row) return;
		if (row.submenu) {
			void row.submenu.onOpen?.();
			submenuStack = [...submenuStack, row.submenu.id];
			filterText = '';
			resetPointerGuard();
			setKeyboardIndex(0);
			return;
		}
		if (row.action) {
			onSelectAction(row.action);
			onClose();
		}
	}

	export function openSubmenuById(id: string): boolean {
		if (!open) {
			pendingSubmenuId = id;
			return true;
		}
		const target = findSubmenuById(currentEntries, id) ?? findSubmenuById(panel?.items ?? [], id);
		if (!target) return false;
		void target.onOpen?.();
		submenuStack = [target.id];
		filterText = '';
		resetPointerGuard();
		setKeyboardIndex(0);
		return true;
	}

	export interface ActionPanelKeyEvent {
		readonly key: string;
		readonly ctrlKey: boolean;
		preventDefault(): void;
	}

	export function handleEscape(): boolean {
		if (!open) return false;
		if (popSubmenu()) return true;
		onClose();
		return true;
	}

	export function handleExternalKey(e: ActionPanelKeyEvent): boolean {
		return handleKeyDown(e);
	}

	const actionListNav = createListNav({
		wrap: true,
		getCount: () => flatRows.length,
		getIndex: () => selectedIdx,
		setIndex: (idx) => setKeyboardIndex(idx),
		onCommit: (idx) => triggerRow(flatRows[idx]),
		onCancel: () => handleEscape()
	});

	function handleKeyDown(e: ActionPanelKeyEvent): boolean {
		if (!open) return false;

		if (e.key === 'Tab') {
			onClose();
			e.preventDefault();
			return true;
		}
		if (e.key === 'ArrowRight' && filterText.length === 0) {
			const row = flatRows[selectedIdx];
			if (row?.submenu) {
				triggerRow(row);
				e.preventDefault();
				return true;
			}
		}
		if ((e.key === 'ArrowLeft' || e.key === 'Backspace') && filterText.length === 0) {
			if (popSubmenu()) {
				e.preventDefault();
				return true;
			}
		}
		if (actionListNav.handleKey(e)) return true;
		if (e.ctrlKey) {
			const lower = e.key.toLowerCase();
			if (lower === 'n') {
				if (flatRows.length > 0) setKeyboardIndex((selectedIdx + 1) % flatRows.length);
				e.preventDefault();
				return true;
			}
			if (lower === 'p') {
				if (flatRows.length > 0) setKeyboardIndex((selectedIdx - 1 + flatRows.length) % flatRows.length);
				e.preventDefault();
				return true;
			}
			if (lower === 'k') {
				onClose();
				e.preventDefault();
				return true;
			}
		}
		return false;
	}
</script>

{#if open}
	<box
		class="lnch-action-drawer"
		orientation="vertical"
		spacing={0}
		halign="end"
		valign="end"
		width-request={320}
		onpointermovecapture={handlePointerMove}
	>
		{#if activeSubmenu}
			<box class="lnch-action-header" orientation="horizontal" spacing={6} valign="center">
				<button
					class="lnch-icon-btn"
					tooltip="Back to actions (←)"
					aria-label="Back to actions"
					valign="center"
					halign="center"
					width-request={24}
					height-request={24}
					onclick={() => {
						popSubmenu();
						filterEntry?.grab_focus?.();
					}}
				>
					<MatIcon name="arrow_back" size={16} />
				</button>
				<label
					class="lnch-action-title"
					label={activeSubmenu.title}
					xalign={0}
					hexpand={true}
					ellipsize="end"
				/>
				{#if activeSubmenu.isLoading}
					<spinner spinning={true} />
				{/if}
			</box>
			<box class="lnch-action-divider" height-request={1} hexpand={true} />
		{/if}

		<scrolledwindow
			class="lnch-action-scroll"
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			max-content-height={220}
			propagate-natural-height={true}
			onwheelcapture={() => {
				pointerHoverAllowed = false;
			}}
			{@attach setup((w) => {
				actionScrollWidget = w;
				return () => {
					actionScrollWidget = null;
				};
			})}
		>
			<box class="lnch-action-list" orientation="vertical" spacing={2} hexpand={true}>
				{#if activeSubmenu?.isLoading && flatRows.length === 0}
					<box orientation="horizontal" spacing={8} halign="center" valign="center">
						<spinner spinning={true} />
						<label class="muted lnch-action-empty" label="Loading actions…" xalign={0.5} />
					</box>
				{:else if flatRows.length === 0}
					<label class="muted lnch-action-empty" label="No matching actions" xalign={0.5} />
				{:else}
					{#each flatRows as row, idx (`act-${row.key}`)}
						{#if row.sectionTitle}
							<label class="lnch-section-header" label={row.sectionTitle} xalign={0} />
						{/if}
						{@const entry = row.action ?? row.submenu}
						{@const shortcutLabel = formatShortcutLabel(entry?.shortcut)}
						<button
							class="lnch-action-row"
							class:selected={idx === selectedIdx}
							class:destructive={row.action?.style === 'destructive'}
							aria-label={entry?.title ?? 'Action'}
							hexpand={true}
							onclick={() => triggerRow(row)}
							onpointerenter={(e: any) => handleRowPointerEnter(idx, e)}
						>
							<box orientation="horizontal" spacing={8} hexpand={true} valign="center">
								<LauncherIcon
									icon={entry?.icon}
									size={16}
									{assetDir}
									fallback={row.submenu ? 'chevron_right' : 'bolt'}
								/>
								<label
									class="lnch-action-row-title"
									label={entry?.title ?? ''}
									xalign={0}
									hexpand={true}
									ellipsize="end"
								/>
								{#if row.submenu}
									<MatIcon name="chevron_right" size={16} />
								{:else if shortcutLabel}
									<label class="lnch-kbd-badge" label={shortcutLabel} />
								{/if}
							</box>
						</button>
					{/each}
				{/if}
			</box>
		</scrolledwindow>

		<box class="lnch-action-divider" height-request={1} hexpand={true} />

		<box class="lnch-action-filter-row" orientation="horizontal" spacing={6} valign="center">
			<entry
				class="lnch-action-filter"
				aria-label="Filter actions"
				{@attach setup((w) => {
					filterEntry = w;
					return () => {
						filterEntry = null;
					};
				})}
				text={filterText}
				placeholder-text="Filter actions..."
				hexpand={true}
				oninput={(val: string) => {
					filterText = val;
					setKeyboardIndex(0);
				}}
				onactivate={() => triggerRow(flatRows[selectedIdx])}
			/>
		</box>
	</box>
{/if}
