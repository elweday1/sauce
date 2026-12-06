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
	let activeSubmenu = $state<IRActionSubmenu | null>(null);
	let filterEntry: any = null;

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

	$effect(() => {
		if (open) {
			filterText = '';
			selectedIdx = 0;
			activeSubmenu = null;
			queueMicrotask(() => filterEntry?.grab_focus?.());
		}
	});

	$effect(() => {
		if (selectedIdx >= flatRows.length) {
			selectedIdx = Math.max(0, flatRows.length - 1);
		}
	});

	function triggerRow(row: FlatActionRow | undefined) {
		if (!row) return;
		if (row.submenu) {
			void row.submenu.onOpen?.();
			activeSubmenu = row.submenu;
			filterText = '';
			selectedIdx = 0;
			return;
		}
		if (row.action) {
			onSelectAction(row.action);
			onClose();
		}
	}

	interface ActionPanelKeyEvent {
		readonly key: string;
		readonly ctrlKey: boolean;
		preventDefault(): void;
	}

	function handleKeyDown(e: ActionPanelKeyEvent) {
		if (!open) return false;

		if (e.key === 'Escape') {
			if (activeSubmenu) {
				activeSubmenu = null;
				filterText = '';
				selectedIdx = 0;
			} else {
				onClose();
			}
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
		width-request={310}
		onkeydown={handleKeyDown}
	>
		{#if activeSubmenu}
			<box class="lnch-action-header" orientation="horizontal" spacing={6} valign="center">
				<button
					class="lnch-icon-btn"
					tooltip="Back to actions"
					aria-label="Back to actions"
					valign="center"
					halign="center"
					width-request={24}
					height-request={24}
					onclick={() => {
						activeSubmenu = null;
						filterText = '';
						selectedIdx = 0;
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
			max-content-height={260}
			propagate-natural-height={true}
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
