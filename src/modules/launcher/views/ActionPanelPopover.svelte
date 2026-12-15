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
	import { MatIcon } from '#ui';
	import type { IRAction, IRActionPanel, IRActionSubmenu } from '../ir.ts';
	import { formatShortcutLabel } from '../ir.ts';
	import LauncherIcon from './LauncherIcon.svelte';

	interface FlatActionRow {
		readonly id: string;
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
	let submenuStack = $state<IRActionSubmenu[]>([]);
	let filterEntry: any = null;
	let actionScrollWidget: any = null;

	const activeSubmenu = $derived(
		submenuStack.length > 0 ? submenuStack[submenuStack.length - 1] : null
	);
	const currentEntries = $derived(activeSubmenu ? activeSubmenu.items : (panel?.items ?? []));

	const flatRows = $derived.by<FlatActionRow[]>(() => {
		const out: FlatActionRow[] = [];
		const q = filterText.trim().toLowerCase();

		const pushEntry = (
			entry: IRAction | IRActionSubmenu,
			sectionTitle?: string
		) => {
			if (q && !entry.title.toLowerCase().includes(q)) return;
			if (entry.kind === 'action') {
				out.push({ id: entry.id, sectionTitle, action: entry });
			} else {
				out.push({ id: entry.id, sectionTitle, submenu: entry });
			}
		};

		for (const item of currentEntries) {
			if (item.kind === 'section') {
				let firstInSection = true;
				for (const sub of item.items) {
					const before = out.length;
					pushEntry(sub, firstInSection ? item.title : undefined);
					if (out.length > before) firstInSection = false;
				}
			} else {
				pushEntry(item);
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
			selectedIdx = 0;
			submenuStack = [];
			queueMicrotask(() => filterEntry?.grab_focus?.());
		}
	});

	$effect(() => {
		if (selectedIdx >= flatRows.length) {
			selectedIdx = Math.max(0, flatRows.length - 1);
		}
	});

	$effect(() => {
		if (!open) return;
		const idx = selectedIdx;
		queueMicrotask(() => scrollActionIntoView(idx));
	});

	function popSubmenu() {
		if (submenuStack.length === 0) return false;
		submenuStack = submenuStack.slice(0, -1);
		filterText = '';
		selectedIdx = 0;
		return true;
	}

	function triggerRow(row: FlatActionRow | undefined) {
		if (!row) return;
		if (row.submenu) {
			void row.submenu.onOpen?.();
			submenuStack = [...submenuStack, row.submenu];
			filterText = '';
			selectedIdx = 0;
			return;
		}
		if (row.action) {
			onSelectAction(row.action);
			onClose();
		}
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

	function handleKeyDown(e: ActionPanelKeyEvent): boolean {
		if (!open) return false;

		if (e.key === 'Escape') {
			handleEscape();
			e.preventDefault();
			return true;
		}
		if (e.key === 'Tab') {
			onClose();
			e.preventDefault();
			return true;
		}
		if (e.key === 'ArrowDown') {
			if (flatRows.length > 0) selectedIdx = (selectedIdx + 1) % flatRows.length;
			e.preventDefault();
			return true;
		}
		if (e.key === 'ArrowUp') {
			if (flatRows.length > 0) selectedIdx = (selectedIdx - 1 + flatRows.length) % flatRows.length;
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
		if (e.key === 'Enter') {
			triggerRow(flatRows[selectedIdx]);
			e.preventDefault();
			return true;
		}
		if (e.ctrlKey) {
			const lower = e.key.toLowerCase();
			if (lower === 'n') {
				if (flatRows.length > 0) selectedIdx = (selectedIdx + 1) % flatRows.length;
				e.preventDefault();
				return true;
			}
			if (lower === 'p') {
				if (flatRows.length > 0) selectedIdx = (selectedIdx - 1 + flatRows.length) % flatRows.length;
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
			</box>
			<box class="lnch-action-divider" height-request={1} hexpand={true} />
		{/if}

		<scrolledwindow
			class="lnch-action-scroll"
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			max-content-height={220}
			propagate-natural-height={true}
			{@attach setup((w) => {
				actionScrollWidget = w;
				return () => {
					actionScrollWidget = null;
				};
			})}
		>
			<box class="lnch-action-list" orientation="vertical" spacing={2} hexpand={true}>
				{#if flatRows.length === 0}
					<label class="muted lnch-action-empty" label="No matching actions" xalign={0.5} />
				{:else}
					{#each flatRows as row, idx (`act-${row.id}-${idx}`)}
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
							onpointerenter={() => {
								selectedIdx = idx;
							}}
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
					selectedIdx = 0;
				}}
				onactivate={() => triggerRow(flatRows[selectedIdx])}
			/>
		</box>
	</box>
{/if}
