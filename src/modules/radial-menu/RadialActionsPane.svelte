<script lang="ts">
	/**
	 * Radial Wheel Slices & Icons Settings Pane (`src/modules/radial-menu/RadialActionsPane.svelte`).
	 *
	 * Lets users customize both the `full` (360° stylus/center donut) and `half` (right-edge
	 * side-button semicircle) wheels: reorder, add, remove, pick built-in actions, desktop apps
	 * (with full-color theme icons), or custom shell commands, rename labels, and pick icons.
	 */
	import { apps } from '#sys/desktop';
	import { MatIcon, SegmentedControl, SelectBox, type SelectBoxOption } from '#ui';
	import {
		BUILTIN_RADIAL_PRESETS,
		QUICK_MATERIAL_ICONS,
		radialActionsStore,
		type RadialActionItem,
		type RadialActionKind,
		type RadialIconKind,
		type RadialWheelMode
	} from './actions-store.svelte.ts';
	import { openRadialMenu } from './index.ts';

	interface InstalledAppEntry {
		id: string;
		name: string;
		icon: string;
	}

	let activeMode = $state<RadialWheelMode>('full');
	let editingId = $state<string | null>(null);
	let appListCache = $state<InstalledAppEntry[] | null>(null);

	const items = $derived(radialActionsStore.getItems(activeMode));
	const maxSlices = $derived(activeMode === 'half' ? 8 : 12);
	const canAdd = $derived(items.length < maxSlices);
	const canRemove = $derived(items.length > 2);

	const modeOptions = [
		{ id: 'full', label: 'Full Wheel (360°)', icon: 'donut_large' },
		{ id: 'half', label: 'Half Wheel (Side Button)', icon: 'tonality' }
	];

	const kindOptions = [
		{ id: 'builtin', label: 'Built-in', icon: 'widgets' },
		{ id: 'app', label: 'App', icon: 'apps' },
		{ id: 'command', label: 'Command', icon: 'terminal' }
	];

	const iconKindOptions = [
		{ id: 'material', label: 'Material Symbol' },
		{ id: 'desktop', label: 'Theme / App Icon' }
	];

	const builtinOptions = $derived<SelectBoxOption[]>(
		BUILTIN_RADIAL_PRESETS.map((p) => ({
			value: p.id,
			label: `${p.label} — ${p.description}`
		}))
	);

	function ensureAppsLoaded(): InstalledAppEntry[] {
		if (appListCache) return appListCache;
		const seen = new Set<string>();
		const out: InstalledAppEntry[] = [];
		try {
			for (const a of apps.list() ?? []) {
				const id = String(a?.id ?? '').trim();
				const name = String(a?.name ?? '').trim();
				if (!id || !name || seen.has(id)) continue;
				seen.add(id);
				out.push({
					id,
					name,
					icon: String(a.iconPath || a.icon || 'application-x-executable')
				});
			}
		} catch {
			// ignore app scan failures
		}
		out.sort((a, b) => a.name.localeCompare(b.name));
		appListCache = out;
		return out;
	}

	const appOptions = $derived.by<SelectBoxOption[]>(() => {
		const list = appListCache ?? ensureAppsLoaded();
		return list.map((a) => ({ value: a.id, label: a.name }));
	});

	const iconRows = $derived.by(() => {
		const rows: string[][] = [];
		const perRow = 10;
		for (let i = 0; i < QUICK_MATERIAL_ICONS.length; i += perRow) {
			rows.push(QUICK_MATERIAL_ICONS.slice(i, i + perRow));
		}
		return rows;
	});

	function subtitleFor(item: RadialActionItem): string {
		if (item.kind === 'builtin') {
			const preset = BUILTIN_RADIAL_PRESETS.find((p) => p.id === item.action);
			return `Built-in · ${preset?.label ?? item.action}`;
		}
		if (item.kind === 'app') {
			return `App · ${item.action}`;
		}
		return `Command · ${item.action}`;
	}

	function handleModeSwitch(next: string) {
		activeMode = next === 'half' ? 'half' : 'full';
		editingId = null;
	}

	function toggleEdit(id: string) {
		editingId = editingId === id ? null : id;
	}

	function handleAddSlice() {
		if (!canAdd) return;
		const used = new Set(items.filter((i) => i.kind === 'builtin').map((i) => i.action));
		const nextPreset =
			BUILTIN_RADIAL_PRESETS.find((p) => !used.has(p.id)) ?? BUILTIN_RADIAL_PRESETS[0];
		const created = radialActionsStore.addItem(activeMode, {
			kind: 'builtin',
			action: nextPreset.id,
			label: activeMode === 'half' ? nextPreset.shortLabel : nextPreset.label,
			icon: nextPreset.icon,
			iconKind: 'material'
		});
		editingId = created.id;
	}

	function handleKindChange(item: RadialActionItem, nextKindRaw: string) {
		const nextKind: RadialActionKind =
			nextKindRaw === 'app' || nextKindRaw === 'command' ? nextKindRaw : 'builtin';
		if (nextKind === item.kind) return;
		if (nextKind === 'builtin') {
			const p = BUILTIN_RADIAL_PRESETS[0];
			radialActionsStore.updateItem(activeMode, item.id, {
				kind: 'builtin',
				action: p.id,
				label: activeMode === 'half' ? p.shortLabel : p.label,
				icon: p.icon,
				iconKind: 'material'
			});
		} else if (nextKind === 'app') {
			const list = ensureAppsLoaded();
			const first = list[0];
			radialActionsStore.updateItem(activeMode, item.id, {
				kind: 'app',
				action: first?.id ?? 'foot.desktop',
				label: first?.name ?? 'Application',
				icon: first?.icon ?? 'application-x-executable',
				iconKind: 'desktop'
			});
		} else {
			radialActionsStore.updateItem(activeMode, item.id, {
				kind: 'command',
				action: item.kind === 'command' ? item.action : 'foot',
				icon: item.iconKind === 'desktop' ? 'terminal' : item.icon || 'terminal',
				iconKind: 'material'
			});
		}
	}

	function handleBuiltinPick(item: RadialActionItem, presetId: string) {
		const preset = BUILTIN_RADIAL_PRESETS.find((p) => p.id === presetId);
		if (!preset) return;
		radialActionsStore.updateItem(activeMode, item.id, {
			kind: 'builtin',
			action: preset.id,
			label: activeMode === 'half' ? preset.shortLabel : preset.label,
			icon: preset.icon,
			iconKind: 'material'
		});
	}

	function handleAppPick(item: RadialActionItem, appId: string) {
		const app = ensureAppsLoaded().find((a) => a.id === appId);
		if (!app) {
			radialActionsStore.updateItem(activeMode, item.id, { kind: 'app', action: appId });
			return;
		}
		radialActionsStore.updateItem(activeMode, item.id, {
			kind: 'app',
			action: app.id,
			label: app.name,
			icon: app.icon,
			iconKind: 'desktop'
		});
	}

	function handleIconKindChange(item: RadialActionItem, nextKind: string) {
		const iconKind: RadialIconKind = nextKind === 'desktop' ? 'desktop' : 'material';
		radialActionsStore.updateItem(activeMode, item.id, {
			iconKind,
			icon:
				iconKind === 'desktop' && !item.icon.includes('-') && !item.icon.startsWith('/')
					? 'application-x-executable'
					: item.icon || (iconKind === 'desktop' ? 'application-x-executable' : 'apps')
		});
	}
</script>

<box class="radial-pane-root" orientation="vertical" spacing={12}>
	<box class="radial-pane-header" orientation="horizontal" spacing={10} valign="center">
		<box hexpand={true}>
			<SegmentedControl
				options={modeOptions}
				value={activeMode}
				label="Wheel mode"
				onchange={handleModeSwitch}
			/>
		</box>

		<button
			class="radial-pane-btn"
			tooltip="Preview this wheel live"
			onclick={() => openRadialMenu(activeMode)}
		>
			<box orientation="horizontal" spacing={6} valign="center">
				<MatIcon name="visibility" size={16} />
				<label label="Test" />
			</box>
		</button>

		<button
			class="radial-pane-btn"
			tooltip="Restore default slices for this wheel"
			onclick={() => {
				editingId = null;
				radialActionsStore.reset(activeMode);
			}}
		>
			<box orientation="horizontal" spacing={6} valign="center">
				<MatIcon name="restart_alt" size={16} />
				<label label="Reset" />
			</box>
		</button>
	</box>

	<label
		class="radial-pane-hint"
		xalign={0}
		wrap={true}
		label={activeMode === 'half'
			? `Slices ordered top → bottom along the right edge (${items.length}/${maxSlices}).`
			: `Slices ordered clockwise starting at 12:00 (${items.length}/${maxSlices}).`}
	/>

	<box class="radial-slice-list" orientation="vertical" spacing={6}>
		{#each items as item, idx (item.id)}
			{@const isEditing = editingId === item.id}
			<box class="radial-slice-card" class:editing={isEditing} orientation="vertical" spacing={8}>
				<box class="radial-slice-row" orientation="horizontal" spacing={10} valign="center">
					<box class="radial-slice-preview" halign="center" valign="center" width-request={34} height-request={34}>
						{#if item.iconKind === 'desktop'}
							<image
								file={item.icon.startsWith('/') ? item.icon : undefined}
								icon-name={!item.icon.startsWith('/') ? item.icon : undefined}
								pixel-size={20}
							/>
						{:else}
							<MatIcon name={item.icon} size={20} />
						{/if}
					</box>

					<box orientation="vertical" spacing={1} hexpand={true} valign="center">
						<label class="radial-slice-title" label={item.label} xalign={0} ellipsize="end" />
						<label class="radial-slice-sub" label={subtitleFor(item)} xalign={0} ellipsize="end" />
					</box>

					<button
						class="radial-row-icon-btn"
						sensitive={idx > 0}
						tooltip="Move earlier"
						onclick={() => radialActionsStore.moveItem(activeMode, idx, -1)}
					>
						<MatIcon name="arrow_upward" size={16} />
					</button>
					<button
						class="radial-row-icon-btn"
						sensitive={idx < items.length - 1}
						tooltip="Move later"
						onclick={() => radialActionsStore.moveItem(activeMode, idx, 1)}
					>
						<MatIcon name="arrow_downward" size={16} />
					</button>
					<button
						class="radial-row-icon-btn"
						class:active={isEditing}
						tooltip={isEditing ? 'Close editor' : 'Edit slice'}
						onclick={() => toggleEdit(item.id)}
					>
						<MatIcon name={isEditing ? 'expand_less' : 'edit'} size={16} />
					</button>
					<button
						class="radial-row-icon-btn danger"
						sensitive={canRemove}
						tooltip={canRemove ? 'Remove slice' : 'Wheel needs at least 2 slices'}
						onclick={() => {
							if (editingId === item.id) editingId = null;
							radialActionsStore.removeItem(activeMode, item.id);
						}}
					>
						<MatIcon name="delete" size={16} />
					</button>
				</box>

				{#if isEditing}
					<box class="radial-editor-card" orientation="vertical" spacing={10}>
						<box orientation="horizontal" spacing={10} valign="center">
							<label class="radial-field-label" label="Label" width-request={72} xalign={0} />
							<entry
								class="shell-entry radial-field-entry"
								hexpand={true}
								value={item.label}
								placeholder-text="Slice label…"
								aria-label="Slice label"
								oninput={(v: string) =>
									radialActionsStore.updateItem(activeMode, item.id, { label: v ?? '' })}
							/>
						</box>

						<box orientation="horizontal" spacing={10} valign="center">
							<label class="radial-field-label" label="Action" width-request={72} xalign={0} />
							<box hexpand={true}>
								<SegmentedControl
									options={kindOptions}
									value={item.kind}
									label="Action type"
									onchange={(k) => handleKindChange(item, String(k))}
								/>
							</box>
						</box>

						<box orientation="horizontal" spacing={10} valign="center">
							<label
								class="radial-field-label"
								label={item.kind === 'builtin' ? 'Preset' : item.kind === 'app' ? 'App' : 'Cmd'}
								width-request={72}
								xalign={0}
							/>
							{#if item.kind === 'builtin'}
								<box hexpand={true}>
									<SelectBox
										options={builtinOptions}
										value={item.action}
										ariaLabel="Built-in action"
										searchable={true}
										onchange={(val) => handleBuiltinPick(item, val)}
									/>
								</box>
							{:else if item.kind === 'app'}
								<box hexpand={true}>
									<SelectBox
										options={appOptions}
										value={item.action}
										ariaLabel="Desktop application"
										searchable={true}
										onchange={(val) => handleAppPick(item, val)}
									/>
								</box>
							{:else}
								<entry
									class="shell-entry radial-field-entry"
									hexpand={true}
									value={item.action}
									placeholder-text="e.g. foot -e btop"
									aria-label="Shell command"
									oninput={(v: string) =>
										radialActionsStore.updateItem(activeMode, item.id, { action: v ?? '' })}
								/>
							{/if}
						</box>

						<box orientation="horizontal" spacing={10} valign="center">
							<label class="radial-field-label" label="Icon Type" width-request={72} xalign={0} />
							<box hexpand={true}>
								<SegmentedControl
									options={iconKindOptions}
									value={item.iconKind === 'desktop' ? 'desktop' : 'material'}
									label="Icon type"
									onchange={(k) => handleIconKindChange(item, String(k))}
								/>
							</box>
						</box>

						<box orientation="horizontal" spacing={10} valign="center">
							<label class="radial-field-label" label="Icon" width-request={72} xalign={0} />
							<entry
								class="shell-entry radial-field-entry"
								hexpand={true}
								value={item.icon}
								placeholder-text={item.iconKind === 'desktop'
									? 'Icon theme name or /path/to/icon.png'
									: 'Material Symbol name (e.g. rocket_launch)'}
								aria-label="Icon name or path"
								oninput={(v: string) =>
									radialActionsStore.updateItem(activeMode, item.id, { icon: v ?? '' })}
							/>
						</box>

						{#if item.iconKind !== 'desktop'}
							<box class="radial-icon-grid" orientation="vertical" spacing={4}>
								{#each iconRows as row, rowIdx (rowIdx)}
									<box orientation="horizontal" spacing={4}>
										{#each row as iconName (iconName)}
											<button
												class="radial-icon-pick-btn"
												class:selected={item.icon === iconName}
												tooltip={iconName}
												aria-label={`Use icon ${iconName}`}
												onclick={() =>
													radialActionsStore.updateItem(activeMode, item.id, {
														icon: iconName,
														iconKind: 'material'
													})}
											>
												<MatIcon name={iconName} size={17} />
											</button>
										{/each}
									</box>
								{/each}
							</box>
						{/if}
					</box>
				{/if}
			</box>
		{/each}
	</box>

	<box orientation="horizontal" spacing={8}>
		<button
			class="radial-pane-btn primary"
			sensitive={canAdd}
			tooltip={canAdd ? 'Add a new slice to this wheel' : `Maximum ${maxSlices} slices reached`}
			onclick={handleAddSlice}
		>
			<box orientation="horizontal" spacing={6} valign="center">
				<MatIcon name="add" size={16} />
				<label label="Add Slice" />
			</box>
		</button>
	</box>
</box>
