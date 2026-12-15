<script lang="ts">
	/**
	 * Ultra-Clean Keyboard Shortcuts Studio (`src/modules/xdg/KeybindsPane.svelte`).
	 *
	 * - Clean single-line rows: action title on the left, clickable keycap pill + override reset + edit button on the right.
	 * - 1-click direct rebinding: click any keycap pill to record a new combo (with Wayland
	 *   `inhibit_system_shortcuts` so `Mod+Shift+...`, `Alt+Tab`, etc. are captured!) and conflict safety.
	 * - Dedicated clean editor view when clicking Edit or + New (no cramped inline accordions).
	 */
	import type { ModuleContext } from '#host';
	import { ConfirmBanner, createRetainedValue, MatIcon } from '#ui';
	import { setup } from '#ui/surface';
	import KeycapPills from './KeycapPills.svelte';
	import ShortcutEditor from './ShortcutEditor.svelte';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';
	import {
		attachGlobalShortcutCapture,
		humanizeAction,
		normalizeCombo,
		splitKeycaps,
		type CompositorKeybind,
		type CompositorKeybindsPayload
	} from './keybind-helpers.ts';

	interface PendingSaveSpec {
		key: string;
		action: string;
		replaceKey?: string;
		title?: string;
		allowWhenLocked?: boolean;
		repeat?: boolean;
	}

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	const bindsStore = $derived(
		createRetainedValue<CompositorKeybindsPayload>(ctx ?? null, 'compositor:keybinds', {
			backend: 'none',
			writable: false,
			binds: []
		})
	);

	let query = $state('');
	let activeCategory = $state('All');
	let findByKeyActive = $state(false);
	let quickRebindKey = $state<string | null>(null);
	let editingBind = $state<CompositorKeybind | null>(null);
	let creatingNew = $state(false);
	let newPrefillKey = $state('');
	let pendingConflict = $state<{ spec: PendingSaveSpec; existing: CompositorKeybind } | null>(null);
	let status = $state<PaneStatus | null>(null);
	let paneWidget: any = null;

	$effect(() => {
		const store = bindsStore;
		return () => store.dispose();
	});

	$effect(() => {
		if (activeCategory !== 'All' && !categories.includes(activeCategory)) {
			activeCategory = 'All';
		}
	});

	// Wayland-inhibited capture for "Find Key" lookup
	$effect(() => {
		if (!findByKeyActive || !paneWidget) return;
		return attachGlobalShortcutCapture(paneWidget, {
			onCapture: (combo) => {
				query = combo;
				activeCategory = 'All';
				findByKeyActive = false;
			},
			onCancel: () => {
				findByKeyActive = false;
			}
		});
	});

	// Wayland-inhibited 1-click direct rebind right on any row's keycap pill
	$effect(() => {
		const targetKey = quickRebindKey;
		if (!targetKey || !paneWidget) return;
		const bind = allBinds.find((b) => b.key === targetKey);
		if (!bind) {
			quickRebindKey = null;
			return;
		}
		return attachGlobalShortcutCapture(paneWidget, {
			onCapture: (combo) => {
				quickRebindKey = null;
				if (!combo) return;
				if (normalizeCombo(combo) === normalizeCombo(bind.key)) {
					status = { tone: 'info', text: `Shortcut remains ${bind.key}` };
					return;
				}
				const spec: PendingSaveSpec = {
					key: combo,
					action: bind.action,
					replaceKey: bind.key,
					title: bind.title || undefined,
					allowWhenLocked: bind.allowWhenLocked || undefined,
					repeat: bind.repeat === false ? false : undefined
				};
				const conflict = allBinds.find(
					(b) =>
						normalizeCombo(b.key) === normalizeCombo(combo) &&
						normalizeCombo(b.key) !== normalizeCombo(bind.key)
				);
				if (conflict) {
					pendingConflict = { spec, existing: conflict };
					return;
				}
				handleSave(spec);
			},
			onCancel: () => {
				quickRebindKey = null;
			}
		});
	});

	const attachPane = setup((w: any) => {
		paneWidget = w;
		return () => {
			if (paneWidget === w) paneWidget = null;
		};
	});

	const payload = $derived(bindsStore.value);
	const allBinds = $derived(payload.binds ?? []);
	const conflictCount = $derived(allBinds.filter((b) => b.hasConflict).length);

	const categories = $derived.by(() => {
		const order = ['Shell', 'Windows', 'Workspaces', 'Apps & Commands', 'Media & Hardware', 'System'];
		const present = new Set<string>();
		for (const b of allBinds) present.add(b.category || 'System');
		const sorted = [...present].sort((a, b) => {
			const ia = order.indexOf(a);
			const ib = order.indexOf(b);
			if (ia !== -1 && ib !== -1) return ia - ib;
			if (ia !== -1) return -1;
			if (ib !== -1) return 1;
			return a.localeCompare(b);
		});
		const chips = ['All', ...sorted];
		if (conflictCount > 0) chips.push('Conflicts');
		return chips;
	});

	const filteredBinds = $derived.by(() => {
		const q = query.trim().toLowerCase();
		const qCombo = q ? normalizeCombo(q) : '';
		return allBinds.filter((b) => {
			if (activeCategory === 'Conflicts' && !b.hasConflict) return false;
			if (activeCategory !== 'All' && activeCategory !== 'Conflicts' && b.category !== activeCategory) {
				return false;
			}
			if (!q) return true;
			if (qCombo && normalizeCombo(b.key) === qCombo) return true;
			const human = humanizeAction(b.action, b.title);
			const caps = splitKeycaps(b.key).join('+');
			return `${b.key} ${caps} ${b.action} ${b.title} ${human} ${b.category}`.toLowerCase().includes(q);
		});
	});

	const groupedBinds = $derived.by(() => {
		const groups = new Map<string, CompositorKeybind[]>();
		for (const b of filteredBinds) {
			const cat = b.category || 'System';
			const list = groups.get(cat) ?? [];
			list.push(b);
			groups.set(cat, list);
		}
		return [...groups.entries()];
	});

	function categoryIcon(cat: string): string {
		switch (cat) {
			case 'Shell':
				return 'dashboard';
			case 'Windows':
				return 'view_quilt';
			case 'Workspaces':
				return 'workspaces';
			case 'Apps & Commands':
				return 'terminal';
			case 'Media & Hardware':
				return 'volume_up';
			default:
				return 'settings';
		}
	}

	function handleSave(spec: PendingSaveSpec): void {
		ctx?.emit('compositor:set-keybind', spec);
		pendingConflict = null;
		editingBind = null;
		creatingNew = false;
		newPrefillKey = '';
		status = {
			tone: 'success',
			text: `Applied shortcut ${spec.key}`,
			detail: humanizeAction(spec.action, spec.title ?? '')
		};
	}

	function handleDelete(key: string): void {
		ctx?.emit('compositor:delete-keybind', { key });
		editingBind = null;
		pendingConflict = null;
		status = {
			tone: 'info',
			text: `Removed shortcut ${key}`
		};
	}

	function handleReset(key: string): void {
		ctx?.emit('compositor:reset-keybind', { key });
		editingBind = null;
		pendingConflict = null;
		status = {
			tone: 'info',
			text: `Reset override for ${key}`
		};
	}
</script>

<box {@attach attachPane} orientation="vertical" spacing={16} hexpand={true}>
	{#if !bindsStore.active}
		<StatusBanner
			status={{
				tone: 'warn',
				text: 'No active compositor shortcut service',
				detail: 'Start a supported compositor module (Niri, Hyprland, or Strata) to view and edit keybindings.'
			}}
		/>
	{:else if !payload.writable}
		<StatusBanner
			status={{
				tone: 'info',
				text: `Shortcuts are read-only (${payload.backend})`,
				detail: 'Your active compositor backend exposes keybindings for browsing only.'
			}}
		/>
	{/if}

	<StatusBanner {status} ondismiss={() => (status = null)} />

	{#if creatingNew || editingBind}
		<!-- Dedicated Spacious Shortcut Studio View -->
		<box orientation="vertical" spacing={12} hexpand>
			<box spacing={10} valign="center" hexpand>
				<button
					class="shell-btn"
					focusable
					aria-label="Back to shortcuts list"
					onclick={() => {
						creatingNew = false;
						editingBind = null;
						newPrefillKey = '';
					}}
				>
					<box spacing={5} valign="center">
						<MatIcon name="arrow_back" size={14} />
						<label label="Shortcuts" />
					</box>
				</button>
				<label
					class="hero-metric-title"
					label={editingBind
						? humanizeAction(editingBind.action, editingBind.title)
						: 'New Shortcut'}
					xalign={0}
					hexpand
				/>
			</box>

			<ShortcutEditor
				{ctx}
				{allBinds}
				originalBind={editingBind}
				prefillKey={newPrefillKey}
				onCancel={() => {
					creatingNew = false;
					editingBind = null;
					newPrefillKey = '';
				}}
				onSaved={handleSave}
				onDelete={editingBind ? handleDelete : undefined}
				onReset={editingBind?.isOverride ? handleReset : undefined}
			/>
		</box>
	{:else}
		{#if pendingConflict}
			<ConfirmBanner
				tone="warn"
				title={`Replace existing shortcut on ${pendingConflict.spec.key}?`}
				message={`"${humanizeAction(pendingConflict.existing.action, pendingConflict.existing.title)}" is currently bound to ${pendingConflict.spec.key}.`}
				confirmLabel="Replace"
				cancelLabel="Cancel"
				onconfirm={() => {
					if (pendingConflict) handleSave(pendingConflict.spec);
				}}
				oncancel={() => {
					pendingConflict = null;
				}}
			/>
		{/if}

		<!-- Compact Search + Filter Toolbar -->
		<box class="kb-toolbar" orientation="vertical" spacing={8} hexpand>
			<box spacing={8} valign="center">
				<searchentry
					class="m3-entry"
					hexpand
					placeholder-text="Search shortcuts…"
					aria-label="Search shortcuts"
					text={query}
					onsearch-changed={(w: any) => {
						const t = String(w?.get_text?.() ?? '');
						if (t !== query) query = t;
					}}
				/>
				<button
					class={findByKeyActive ? 'shell-btn primary' : 'shell-btn'}
					valign="center"
					focusable
					aria-label={findByKeyActive ? 'Cancel key lookup' : 'Find shortcut by key press'}
					tooltip="Press any key combination to find what it's bound to"
					onclick={() => {
						quickRebindKey = null;
						pendingConflict = null;
						findByKeyActive = !findByKeyActive;
					}}
				>
					<box spacing={5} valign="center">
						<MatIcon name="keyboard" size={14} />
						<label label={findByKeyActive ? 'Press key…' : 'Find Key'} />
					</box>
				</button>
				{#if payload.writable}
					<button
						class="shell-btn primary"
						valign="center"
						focusable
						aria-label="Create new keyboard shortcut"
						onclick={() => {
							quickRebindKey = null;
							pendingConflict = null;
							findByKeyActive = false;
							newPrefillKey = '';
							creatingNew = true;
						}}
					>
						<box spacing={4} valign="center">
							<MatIcon name="add" size={14} />
							<label label="New" />
						</box>
					</button>
				{/if}
			</box>

			{#if categories.length > 2}
				<box spacing={8} valign="center">
					<adw-wrapbox child-spacing={5} line-spacing={5} hexpand>
						{#each categories as cat (cat)}
							<button
								class={`m3-seg-btn${activeCategory === cat ? ' active' : ''}`}
								focusable
								aria-label={`Filter category ${cat}`}
								onclick={() => {
									activeCategory = cat;
								}}
							>
								<label label={cat === 'Conflicts' ? `Conflicts (${conflictCount})` : cat} />
							</button>
						{/each}
					</adw-wrapbox>
					<label
						label={`${filteredBinds.length}`}
						class="m3-source-pill"
						valign="center"
					/>
				</box>
			{/if}
		</box>

		<!-- Minimal Single-Line Shortcut Rows (click keycaps to rebind in 1 keystroke) -->
		{#if groupedBinds.length === 0}
			<box class="hero-metric-card" orientation="vertical" spacing={8} halign="fill" valign="center">
				<label
					class="hero-metric-title"
					halign="center"
					label={allBinds.length === 0 ? 'No Shortcuts Available' : 'No Matching Shortcuts'}
				/>
				<label
					class="hero-metric-sub"
					halign="center"
					label={allBinds.length === 0
						? 'Active compositor does not publish keyboard shortcuts.'
						: query.trim()
							? `No shortcuts match "${query.trim()}".`
							: `No shortcuts in ${activeCategory}.`}
				/>
				{#if query.trim() && payload.writable}
					<button
						class="shell-btn primary"
						halign="center"
						focusable
						aria-label={`Create shortcut bound to ${query.trim()}`}
						onclick={() => {
							newPrefillKey = query.trim();
							creatingNew = true;
						}}
					>
						<label label={`Bind "${query.trim()}"…`} />
					</button>
				{/if}
			</box>
		{:else}
			{#each groupedBinds as [category, binds] (category)}
				<box orientation="vertical" spacing={5} hexpand>
					<box class="kb-section-header" spacing={6} valign="center">
						<MatIcon name={categoryIcon(category)} size={14} class="shell-primary-icon" />
						<label class="kb-section-title" label={category.toUpperCase()} xalign={0} hexpand />
						<label class="m3-source-pill" label={String(binds.length)} />
					</box>

					<box class="kb-card-list" orientation="vertical" spacing={1} hexpand>
						{#each binds as bind, idx (`${bind.key}::${bind.action}::${idx}`)}
							{@const isRebinding = quickRebindKey === bind.key}
							<box
								class={`kb-clean-row${isRebinding ? ' recording' : ''}`}
								spacing={10}
								valign="center"
								hexpand
								tooltip={bind.action}
							>
								<label
									class="kb-row-title"
									label={humanizeAction(bind.action, bind.title)}
									xalign={0}
									hexpand
									ellipsize="end"
								/>

								{#if bind.isOverride}
									<label label="override" class="m3-iso-pill" valign="center" />
								{/if}

								{#if bind.hasConflict}
									<label label="conflict" class="m3-fault-pill" valign="center" />
								{/if}

								{#if payload.writable}
									<button
										class={`m3-keycap-btn${isRebinding ? ' recording' : ''}`}
										focusable
										valign="center"
										aria-label={`Rebind ${humanizeAction(bind.action, bind.title)} (${bind.key})`}
										tooltip="Click and press a new key combination to rebind"
										onclick={() => {
											findByKeyActive = false;
											pendingConflict = null;
											quickRebindKey = isRebinding ? null : bind.key;
										}}
									>
										{#if isRebinding}
											<label class="m3-keycap-prompt" label="Press keys… (Esc)" />
										{:else}
											<KeycapPills combo={bind.key} keyPrefix={bind.key} />
										{/if}
									</button>

									{#if bind.isOverride}
										<button
											class="m3-reset-btn"
											focusable
											valign="center"
											width-request={28}
											height-request={28}
											tooltip={`Reset override (${bind.key})`}
											aria-label={`Reset override for ${humanizeAction(bind.action, bind.title)}`}
											onclick={() => handleReset(bind.key)}
										>
											<MatIcon name="restart_alt" size={14} />
										</button>
									{/if}

									<button
										class="m3-reset-btn"
										focusable
										valign="center"
										width-request={28}
										height-request={28}
										tooltip={`Edit action (${bind.action})`}
										aria-label={`Edit ${humanizeAction(bind.action, bind.title)}`}
										onclick={() => {
											quickRebindKey = null;
											pendingConflict = null;
											findByKeyActive = false;
											editingBind = bind;
										}}
									>
										<MatIcon name="edit" size={14} />
									</button>
								{:else}
									<KeycapPills combo={bind.key} keyPrefix={bind.key} />
								{/if}
							</box>
						{/each}
					</box>
				</box>
			{/each}
		{/if}
	{/if}
</box>
