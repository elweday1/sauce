<script lang="ts">
	/**
	 * Spacious Dedicated Shortcut Studio (`src/modules/xdg/ShortcutEditor.svelte`).
	 *
	 * - Hero keycap capture stage with Wayland `inhibit_system_shortcuts` (captures Mod+Shift+..., Alt+Tab, etc.).
	 * - Full-width Action Builder with always-accessible live filterable picker for Shell, App, and Niri actions.
	 * - Clean Behavior & Details card + bottom action bar with override reset & delete confirmation.
	 */
	import { onMount } from 'svelte';
	import type { IpcActionDescriptor, ModuleContext } from '#host';
	import { ConfirmBanner, MatIcon } from '#ui';
	import { scaleDuration } from '#ui/motion';
	import { setup } from '#ui/surface';
	import KeycapPills from './KeycapPills.svelte';
	import {
		attachGlobalShortcutCapture,
		COMPOSITOR_PRESETS,
		extractBaseKey,
		humanizeAction,
		loadInstalledApps,
		normalizeCombo,
		parseModsFromCombo,
		rebuildComboWithMods,
		type CompositorKeybind,
		type InstalledAppOption,
		type ModKey,
		type ModState
	} from './keybind-helpers.ts';

	let {
		ctx,
		allBinds,
		originalBind = null,
		prefillKey = '',
		onCancel,
		onSaved,
		onDelete,
		onReset
	}: {
		ctx?: ModuleContext<any> | null;
		allBinds: readonly CompositorKeybind[];
		originalBind?: CompositorKeybind | null;
		prefillKey?: string;
		onCancel: () => void;
		onSaved: (payload: {
			key: string;
			action: string;
			replaceKey?: string;
			title?: string;
			allowWhenLocked?: boolean;
			repeat?: boolean;
		}) => void;
		onDelete?: (key: string) => void;
		onReset?: (key: string) => void;
	} = $props();

	function inferInitialState() {
		if (!originalBind) {
			return {
				key: prefillKey,
				title: '',
				command: '',
				mode: 'shell' as 'shell' | 'app' | 'compositor' | 'command',
				allowLocked: false,
				repeat: true,
				mods: prefillKey
					? parseModsFromCombo(prefillKey)
					: ({ Mod: true, Ctrl: false, Alt: false, Shift: false } as ModState)
			};
		}
		const act = originalBind.action.trim();
		let command = act;
		let mode: 'shell' | 'app' | 'compositor' | 'command' = 'compositor';
		if (act.startsWith('spawn-sh ')) {
			command = act.slice(9).replace(/^"|"$/g, '').replace(/\\"/g, '"');
			mode = command.startsWith('sauce call ') ? 'shell' : 'command';
		} else if (act.startsWith('spawn ')) {
			command = act.slice(6).replace(/"/g, '').trim();
			mode = command.startsWith('sauce call ') ? 'shell' : 'command';
		}
		return {
			key: originalBind.key,
			title: originalBind.title,
			command,
			mode,
			allowLocked: originalBind.allowWhenLocked,
			repeat: originalBind.repeat,
			mods: parseModsFromCombo(originalBind.key)
		};
	}

	const initial = inferInitialState();
	let draftKey = $state(initial.key);
	let draftTitle = $state(initial.title);
	let draftCommand = $state(initial.command);
	let draftMode = $state<'shell' | 'app' | 'compositor' | 'command'>(initial.mode);
	let draftAllowLocked = $state(initial.allowLocked);
	let draftRepeat = $state(initial.repeat);
	let latchedMods = $state<ModState>(initial.mods);

	let recordingActive = $state(false);
	let manualKeyMode = $state(false);
	let pickerFilter = $state('');
	let confirmDelete = $state(false);

	let installedApps = $state<InstalledAppOption[]>([]);
	let ipcActions = $state<readonly IpcActionDescriptor[]>([]);
	let hostBoxWidget: any = null;
	let captureFocusWidget: any = null;

	onMount(() => {
		ipcActions = ctx?.listIpcActions?.() ?? [];
		if (draftMode === 'app') {
			installedApps = loadInstalledApps();
		}
	});

	// Attach Wayland-inhibited shortcut capture strictly while `recordingActive === true`
	$effect(() => {
		if (!recordingActive || !hostBoxWidget) return;
		const focusTimer = setTimeout(() => captureFocusWidget?.grab_focus?.(), 10);
		const detach = attachGlobalShortcutCapture(hostBoxWidget, {
			onCapture: (combo, mods) => {
				latchedMods = mods;
				draftKey = combo;
				recordingActive = false;
			},
			onCancel: () => {
				recordingActive = false;
			},
			onModsChange: (mods) => {
				if (mods.Mod || mods.Ctrl || mods.Alt || mods.Shift) {
					latchedMods = mods;
				}
			}
		});
		return () => {
			clearTimeout(focusTimer);
			detach();
		};
	});

	const attachHostBox = setup((w: any) => {
		hostBoxWidget = w;
		return () => {
			if (hostBoxWidget === w) hostBoxWidget = null;
		};
	});

	const attachCaptureFocus = setup((w: any) => {
		captureFocusWidget = w;
		return () => {
			if (captureFocusWidget === w) captureFocusWidget = null;
		};
	});

	const hasValidBaseKey = $derived(Boolean(extractBaseKey(draftKey.trim())));
	const canSave = $derived(Boolean(hasValidBaseKey && draftCommand.trim()));

	const draftConflict = $derived.by(() => {
		const norm = normalizeCombo(draftKey);
		if (!norm || !hasValidBaseKey) return null;
		const hit = allBinds.find((b) => normalizeCombo(b.key) === norm);
		if (!hit) return null;
		if (originalBind && normalizeCombo(hit.key) === normalizeCombo(originalBind.key)) return null;
		return hit;
	});

	const filteredIpc = $derived.by(() => {
		const q = pickerFilter.trim().toLowerCase();
		return ipcActions
			.filter((a) => a.bindable)
			.filter((a) => !q || `${a.label} ${a.target} ${a.method} ${a.command} ${a.argsHint ?? ''}`.toLowerCase().includes(q));
	});

	const filteredApps = $derived.by(() => {
		const q = pickerFilter.trim().toLowerCase();
		return installedApps.filter((a) => !q || `${a.name} ${a.exec}`.toLowerCase().includes(q));
	});

	const filteredPresets = $derived.by(() => {
		const q = pickerFilter.trim().toLowerCase();
		return COMPOSITOR_PRESETS.filter(
			(p) => !q || `${p.label} ${p.action} ${p.group}`.toLowerCase().includes(q)
		);
	});

	const MODE_TABS = [
		{ id: 'shell', label: 'Shell', icon: 'dashboard' },
		{ id: 'app', label: 'App', icon: 'apps' },
		{ id: 'compositor', label: 'Compositor', icon: 'view_quilt' },
		{ id: 'command', label: 'Command', icon: 'terminal' }
	] as const;

	function setMode(mode: 'shell' | 'app' | 'compositor' | 'command'): void {
		draftMode = mode;
		pickerFilter = '';
		if (mode === 'shell') ipcActions = ctx?.listIpcActions?.() ?? [];
		if (mode === 'app' && installedApps.length === 0) installedApps = loadInstalledApps();
	}

	function toggleMod(mod: ModKey): void {
		latchedMods = { ...latchedMods, [mod]: !latchedMods[mod] };
		const base = extractBaseKey(draftKey);
		if (base) draftKey = rebuildComboWithMods(latchedMods, base);
		if (recordingActive) captureFocusWidget?.grab_focus?.();
	}

	function save(): void {
		const key = draftKey.trim();
		const cmd = draftCommand.trim();
		if (!extractBaseKey(key) || !cmd) return;
		const action =
			draftMode === 'compositor'
				? cmd
				: cmd.includes(' ')
					? `spawn-sh "${cmd.replace(/"/g, '\\"')}"`
					: `spawn "${cmd.replace(/"/g, '\\"')}"`;

		onSaved({
			key,
			action,
			...(originalBind && originalBind.key !== key ? { replaceKey: originalBind.key } : {}),
			...(draftTitle.trim() ? { title: draftTitle.trim() } : {}),
			...(draftAllowLocked ? { allowWhenLocked: true } : {}),
			...(draftRepeat === false ? { repeat: false } : {})
		});
	}
</script>

<box {@attach attachHostBox} class="m3-shortcut-editor" orientation="vertical" spacing={14} hexpand>
	<!-- Card 1: Hero Keycap Recorder Stage -->
	<box class="kb-studio-card" orientation="vertical" spacing={12} hexpand>
		<box spacing={8} valign="center" hexpand>
			<MatIcon name="keyboard" size={16} class="shell-primary-icon" />
			<label label="KEY COMBINATION" xalign={0} class="kb-section-title" hexpand />
			{#if originalBind?.isOverride}
				<label label="override" class="m3-iso-pill" valign="center" />
			{/if}
			<button
				class="shell-btn"
				focusable
				aria-label={manualKeyMode ? 'Use shortcut recorder' : 'Type shortcut manually'}
				onclick={() => {
					recordingActive = false;
					manualKeyMode = !manualKeyMode;
				}}
			>
				<label label={manualKeyMode ? 'Use Recorder' : 'Type Manually'} />
			</button>
		</box>

		{#if manualKeyMode}
			<entry
				class="m3-entry"
				text={draftKey}
				placeholder-text="e.g. Mod+Shift+T"
				aria-label="Key Combination"
				hexpand
				oninput={(val: unknown) => {
					const t = String(val ?? '');
					if (t !== draftKey) {
						draftKey = t;
						latchedMods = parseModsFromCombo(t);
					}
				}}
				onactivate={save}
			/>
		{:else}
			<button
				{@attach attachCaptureFocus}
				class={`kb-capture-stage${recordingActive ? ' recording' : ''}`}
				focusable
				hexpand
				aria-label={recordingActive ? 'Listening for key combination, press Escape to cancel' : 'Record key combination'}
				onclick={() => {
					recordingActive = !recordingActive;
				}}
			>
				<box orientation="vertical" spacing={6} halign="center" valign="center">
					{#if recordingActive}
						<label label="Listening… press any key combination" class="m3-keycap-prompt" />
						<label label="Esc to cancel · compositor shortcuts inhibited" class="hero-metric-sub" />
					{:else if draftKey}
						<KeycapPills combo={draftKey} keyPrefix="studio" />
						<label label="Click anywhere here to record a new shortcut" class="hero-metric-sub" />
					{:else}
						<label label="Click here & press your shortcut" class="m3-keycap-prompt" />
					{/if}
				</box>
			</button>

			<box spacing={6} valign="center" halign="center">
				{#each (['Mod', 'Ctrl', 'Alt', 'Shift'] as const) as mod (mod)}
					<button
						class={`m3-mod-chip${latchedMods[mod] ? ' active' : ''}`}
						focusable
						aria-label={`Toggle ${mod === 'Mod' ? 'Super' : mod} modifier`}
						onclick={() => toggleMod(mod)}
					>
						<label label={mod === 'Mod' ? 'Super' : mod} />
					</button>
				{/each}
			</box>
		{/if}

		{#if draftKey.trim() && !hasValidBaseKey}
			<label
				label="Add a non-modifier key (for example: Mod+T or Print)."
				xalign={0}
				class="m3-pref-desc"
				wrap
			/>
		{/if}

		<revealer
			reveal-child={Boolean(draftConflict)}
			transition-type="slide-down"
			transition-duration={scaleDuration(160)}
		>
			{#if draftConflict}
				<box class="m3-shortcut-conflict-banner" spacing={8} valign="center">
					<MatIcon name="warning" size={15} class="shell-warn-icon" />
					<label
						label={`Will replace "${humanizeAction(draftConflict.action, draftConflict.title)}" currently on ${draftKey}`}
						xalign={0}
						class="m3-pref-desc"
						hexpand
						wrap
					/>
				</box>
			{/if}
		</revealer>
	</box>

	<!-- Card 2: Action Builder + Live Picker -->
	<box class="kb-studio-card" orientation="vertical" spacing={12} hexpand>
		<box spacing={8} valign="center" hexpand>
			<MatIcon name="bolt" size={16} class="shell-primary-icon" />
			<label label="ACTION" xalign={0} class="kb-section-title" hexpand />
		</box>

		<box class="m3-segmented" spacing={4} homogeneous hexpand>
			{#each MODE_TABS as tab (tab.id)}
				<button
					class={`m3-seg-btn${draftMode === tab.id ? ' active' : ''}`}
					focusable
					hexpand
					aria-label={`Action type: ${tab.label}`}
					onclick={() => setMode(tab.id)}
				>
					<box spacing={6} halign="center" valign="center">
						<MatIcon name={tab.icon} size={14} />
						<label label={tab.label} />
					</box>
				</button>
			{/each}
		</box>

		<entry
			class="m3-entry"
			text={draftCommand}
			aria-label="Action Command"
			placeholder-text={draftMode === 'shell'
				? 'sauce call …'
				: draftMode === 'app'
					? 'App executable (e.g. firefox)'
					: draftMode === 'compositor'
						? 'close-window, toggle-overview…'
						: 'Shell command (e.g. kitty --title Float)'}
			hexpand
			oninput={(val: unknown) => {
				const t = String(val ?? '');
				if (t !== draftCommand) draftCommand = t;
			}}
			onactivate={save}
		/>

		{#if draftMode !== 'command'}
			<box orientation="vertical" spacing={6} hexpand>
				<searchentry
					class="m3-entry"
					hexpand
					aria-label="Filter actions"
					placeholder-text={draftMode === 'shell'
						? `Search ${ipcActions.filter((a) => a.bindable).length} shell actions…`
						: draftMode === 'app'
							? 'Search installed apps…'
							: 'Search compositor actions…'}
					text={pickerFilter}
					onsearch-changed={(w: any) => {
						const t = String(w?.get_text?.() ?? '');
						if (t !== pickerFilter) pickerFilter = t;
					}}
				/>
				<scrolledwindow
					class="kb-picker-scroll"
					hscrollbar-policy="never"
					vscrollbar-policy="automatic"
					max-content-height={200}
					propagate-natural-height={true}
				>
					<box orientation="vertical" spacing={2}>
						{#if draftMode === 'shell'}
							{#if filteredIpc.length === 0}
								<label label="No matching shell actions" class="m3-pref-desc" halign="center" margin-top={10} margin-bottom={10} />
							{:else}
								{#each filteredIpc as act (`${act.target}.${act.method}`)}
									{@const isSelected = draftCommand === act.command}
									<button
										class={`m3-shortcut-pick-item${isSelected ? ' selected' : ''}`}
										focusable
										aria-label={`Select shell action ${act.label}`}
										onclick={() => {
											draftCommand = act.command;
											if (!draftTitle.trim()) draftTitle = act.label;
										}}
									>
										<box spacing={8} valign="center" hexpand>
											<label label={act.label} xalign={0} class="m3-pref-title" hexpand ellipsize="end" />
											<label
												label={act.argsHint ? `${act.command} ${act.argsHint}` : act.command}
												class="kb-row-cmd"
												ellipsize="end"
											/>
											{#if isSelected}
												<MatIcon name="check" size={14} class="shell-primary-icon" />
											{/if}
										</box>
									</button>
								{/each}
							{/if}
						{:else if draftMode === 'app'}
							{#if filteredApps.length === 0}
								<label label="No matching applications" class="m3-pref-desc" halign="center" margin-top={10} margin-bottom={10} />
							{:else}
								{#each filteredApps as app (app.id)}
									{@const isSelected = draftCommand === app.exec}
									<button
										class={`m3-shortcut-pick-item${isSelected ? ' selected' : ''}`}
										focusable
										aria-label={`Select app ${app.name}`}
										onclick={() => {
											draftCommand = app.exec;
											if (!draftTitle.trim()) draftTitle = `Launch ${app.name}`;
										}}
									>
										<box spacing={8} valign="center" hexpand>
											<label label={app.name} xalign={0} class="m3-pref-title" hexpand ellipsize="end" />
											<label label={app.exec} class="kb-row-cmd" ellipsize="end" />
											{#if isSelected}
												<MatIcon name="check" size={14} class="shell-primary-icon" />
											{/if}
										</box>
									</button>
								{/each}
							{/if}
						{:else if filteredPresets.length === 0}
							<label label="No matching compositor actions" class="m3-pref-desc" halign="center" margin-top={10} margin-bottom={10} />
						{:else}
							{#each filteredPresets as preset (preset.action)}
								{@const isSelected = draftCommand === preset.action}
								<button
									class={`m3-shortcut-pick-item${isSelected ? ' selected' : ''}`}
									focusable
									aria-label={`Select compositor action ${preset.label}`}
									onclick={() => {
										draftCommand = preset.action;
										if (!draftTitle.trim()) draftTitle = preset.label;
									}}
								>
									<box spacing={8} valign="center" hexpand>
										<label label={preset.label} xalign={0} class="m3-pref-title" hexpand ellipsize="end" />
										<label label={preset.action} class="kb-row-cmd" ellipsize="end" />
										{#if isSelected}
											<MatIcon name="check" size={14} class="shell-primary-icon" />
										{/if}
									</box>
								</button>
							{/each}
						{/if}
					</box>
				</scrolledwindow>
			</box>
		{/if}
	</box>

	<!-- Card 3: Label & Behavior -->
	<box class="kb-studio-card" orientation="vertical" spacing={10} hexpand>
		<box spacing={8} valign="center" hexpand>
			<MatIcon name="tune" size={16} class="shell-primary-icon" />
			<label label="DETAILS & BEHAVIOR" xalign={0} class="kb-section-title" hexpand />
		</box>

		<entry
			class="m3-entry"
			text={draftTitle}
			aria-label="Shortcut Display Label"
			placeholder-text="Display label (optional, shown in hotkey overlay)"
			hexpand
			oninput={(val: unknown) => {
				const t = String(val ?? '');
				if (t !== draftTitle) draftTitle = t;
			}}
		/>

		<box spacing={16} valign="center" hexpand>
			<box spacing={8} valign="center" hexpand>
				<box orientation="vertical" spacing={1} hexpand>
					<label label="Allow on lock screen" xalign={0} class="kb-row-title" />
					<label label="Trigger even while locked (e.g. volume, brightness)" xalign={0} class="hero-metric-sub" />
				</box>
				<switch
					valign="center"
					active={draftAllowLocked}
					aria-label="Allow on lock screen"
					onstate-set={(_w: any, next: boolean) => {
						if (next !== draftAllowLocked) draftAllowLocked = next;
						return false;
					}}
				/>
			</box>

			<box spacing={8} valign="center" hexpand>
				<box orientation="vertical" spacing={1} hexpand>
					<label label="Repeat while held" xalign={0} class="kb-row-title" />
					<label label="Keep firing continuously when key is held down" xalign={0} class="hero-metric-sub" />
				</box>
				<switch
					valign="center"
					active={draftRepeat}
					aria-label="Repeat while held"
					onstate-set={(_w: any, next: boolean) => {
						if (next !== draftRepeat) draftRepeat = next;
						return false;
					}}
				/>
			</box>
		</box>
	</box>

	{#if confirmDelete && originalBind && onDelete}
		<ConfirmBanner
			tone="danger"
			title={`Delete shortcut "${originalBind.key}"?`}
			message={`Removes "${humanizeAction(originalBind.action, originalBind.title)}" from your compositor configuration.`}
			confirmLabel="Delete"
			cancelLabel="Cancel"
			onconfirm={() => {
				confirmDelete = false;
				onDelete?.(originalBind.key);
			}}
			oncancel={() => {
				confirmDelete = false;
			}}
		/>
	{/if}

	<!-- Footer Action Bar -->
	<box spacing={8} valign="center" hexpand>
		{#if originalBind && onDelete}
			<button
				class="m3-shortcut-delete-btn"
				focusable
				aria-label="Delete shortcut"
				onclick={() => {
					confirmDelete = !confirmDelete;
				}}
			>
				<box spacing={5} valign="center">
					<MatIcon name="delete" size={14} />
					<label label="Delete Shortcut" />
				</box>
			</button>
		{/if}
		{#if originalBind?.isOverride && onReset}
			<button
				class="shell-btn"
				focusable
				aria-label="Reset shortcut override"
				tooltip="Remove user override and restore the base compositor shortcut"
				onclick={() => onReset?.(originalBind.key)}
			>
				<box spacing={5} valign="center">
					<MatIcon name="restart_alt" size={14} />
					<label label="Reset Override" />
				</box>
			</button>
		{/if}
		<box hexpand />
		<button class="shell-btn" focusable aria-label="Cancel shortcut editing" onclick={onCancel}>
			<label label="Cancel" />
		</button>
		<button
			class="shell-btn primary"
			focusable
			aria-label={originalBind ? 'Save shortcut changes' : 'Create shortcut'}
			sensitive={canSave}
			onclick={save}
		>
			<box spacing={5} valign="center">
				<MatIcon name="check" size={14} />
				<label label={originalBind ? 'Save Changes' : 'Create Shortcut'} />
			</box>
		</button>
	</box>
</box>
