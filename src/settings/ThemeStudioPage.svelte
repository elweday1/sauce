<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import type { ShellHost, ThemeManifest, ThemeMode, ThemeSnapshot, ThemeStyleInfo } from '#host';
	import { paths, settings as desktopSettings } from '#sys/desktop';
	import { existsSync, listDirSync, readTextSync } from '#sys/fs';
	import { exec, which } from '#sys/process';
	import { listSystemFontFamilies } from '#ui/canvas-text';
	import {
		ConfirmBanner,
		createRetainedValue,
		Icon,
		SettingExpanderRow,
		SettingGroup,
		SettingRow,
		SettingSelectRow,
		SettingSwitchRow,
		Slider,
		type SelectBoxOption
	} from '#ui';

	let { host }: { host: ShellHost } = $props();

	let snapshot = $state<ThemeSnapshot | null>(null);
	let busy = $state(false);
	let statusMsg = $state<string | null>(null);
	let hasUnsavedChanges = $state(false);
	let pendingSwitchId = $state<string | null>(null);
	let confirmDelete = $state(false);
	let showSaveAs = $state(false);
	let newThemeName = $state('');

	// System-discovered fonts, XDG icon themes & cursor themes
	let systemSansFonts = $state<SelectBoxOption[]>([]);
	let systemMonoFonts = $state<SelectBoxOption[]>([]);
	let systemIconThemes = $state<SelectBoxOption[]>([]);
	let systemCursorThemes = $state<SelectBoxOption[]>([]);
	let gsettingsIconTheme = $state('');
	let gsettingsCursorTheme = $state('');
	let gsettingsCursorSize = $state(24);

	interface PopupAnimationState {
		backend?: string;
		writable?: boolean;
		preset?: string;
		presets?: ReadonlyArray<{ id: string; label: string; description?: string }>;
	}

	const popupAnimStore = createRetainedValue<PopupAnimationState>(
		untrack(() => host),
		'compositor:popup-animation',
		{}
	);
	const popupAnim = $derived(popupAnimStore.value);
	const popupAnimOptions = $derived<SelectBoxOption[]>(
		(popupAnim?.presets ?? []).map((p) => ({ value: p.id, label: p.label }))
	);

	async function refreshSnapshot(): Promise<void> {
		try {
			const res = await host.ipc.dispatch({ target: 'theme', method: 'status', args: [] });
			if (res.ok && res.result && typeof res.result === 'object') {
				snapshot = res.result as ThemeSnapshot;
			}
		} catch {
			// Ignore if theme IPC not yet registered
		}
	}

	const MONO_FONT_RE =
		/(mono|code|console|terminal|fixed|courier|hack|inconsolata|iosevka|fantasque|terminus|cascadia|victor|menlo|consolas)/i;

	function discoverSystemFonts(): void {
		const families = listSystemFontFamilies();
		const sans: SelectBoxOption[] = families.map((name) => ({
			value: name,
			label: name,
			previewFont: name
		}));
		const mono: SelectBoxOption[] = families
			.filter((name) => MONO_FONT_RE.test(name))
			.map((name) => ({ value: name, label: name, previewFont: name }));

		if (sans.length === 0) {
			for (const f of ['Adwaita Sans', 'Inter', 'Space Grotesk', 'IBM Plex Sans', 'Cantarell']) {
				sans.push({ value: f, label: f, previewFont: f });
			}
		}
		if (mono.length === 0) {
			for (const f of ['Adwaita Mono', 'JetBrains Mono', 'IBM Plex Mono', 'Fira Code']) {
				mono.push({ value: f, label: f, previewFont: f });
			}
		}
		systemSansFonts = sans;
		systemMonoFonts = mono;
	}

	async function refineMonoFonts(isActive: () => boolean): Promise<void> {
		const fcList = which('fc-list');
		if (!fcList) return;
		try {
			const res = await exec([fcList, ':mono', '--format=%{family[0]}\n']);
			if (!isActive() || !res.ok || !res.stdout) return;
			const known = new Set(systemSansFonts.map((f) => f.value));
			const seen = new Set<string>();
			const mono: SelectBoxOption[] = [];
			for (const line of res.stdout.split('\n')) {
				const name = line.trim();
				if (!name || seen.has(name)) continue;
				if (known.size > 0 && !known.has(name)) continue;
				seen.add(name);
				mono.push({ value: name, label: name, previewFont: name });
			}
			if (mono.length > 0) {
				mono.sort((a, b) => a.label.localeCompare(b.label));
				systemMonoFonts = mono;
			}
		} catch {
			// keep initial monospace list
		}
	}

	function discoverSystemIconsAndCursors(): void {
		try {
			gsettingsIconTheme = String(desktopSettings.get<string>('org.gnome.desktop.interface', 'icon-theme') ?? '');
			gsettingsCursorTheme = String(desktopSettings.get<string>('org.gnome.desktop.interface', 'cursor-theme') ?? '');
			gsettingsCursorSize = Number(desktopSettings.get<number>('org.gnome.desktop.interface', 'cursor-size') ?? 24) || 24;

			const home = paths.home();
			const dirs = [
				...new Set([
					paths.data('icons'),
					paths.join(home, '.local/share/icons'),
					paths.join(home, '.icons'),
					'/usr/share/icons'
				])
			];
			const iconSeen = new Map<string, string>();
			const cursorSeen = new Map<string, string>();

			for (const base of dirs) {
				try {
					if (!existsSync(base)) continue;
					for (const entry of listDirSync(base)) {
						const id = entry.name;
						if (!id || id === 'default' || id === 'hicolor' || id === 'locolor') continue;
						const sub = paths.join(base, id);
						const idxPath = paths.join(sub, 'index.theme');
						const curDir = paths.join(sub, 'cursors');
						if (existsSync(curDir) && !cursorSeen.has(id)) {
							cursorSeen.set(id, id);
						}
						if (existsSync(idxPath) && !iconSeen.has(id)) {
							let label = id;
							try {
								const text = readTextSync(idxPath);
								const m = text.match(/^Name=(.+)$/m);
								if (m?.[1]?.trim()) label = m[1].trim();
							} catch {
								// ignore
							}
							iconSeen.set(id, label);
						}
					}
				} catch {
					// ignore missing dir
				}
			}
			systemIconThemes = [...iconSeen.entries()]
				.map(([value, label]) => ({ value, label }))
				.sort((a, b) => a.label.localeCompare(b.label));
			systemCursorThemes = [...cursorSeen.entries()]
				.map(([value, label]) => ({ value, label }))
				.sort((a, b) => a.label.localeCompare(b.label));
		} catch {
			// Headless fallback
		}
	}

	onMount(() => {
		let active = true;
		void refreshSnapshot();
		discoverSystemFonts();
		void refineMonoFonts(() => active);
		discoverSystemIconsAndCursors();
		const unsubEv = host.on('host:theme-changed', () => {
			void refreshSnapshot();
		});
		return () => {
			active = false;
			unsubEv();
			popupAnimStore.dispose();
		};
	});

	const availableThemes = $derived.by((): readonly ThemeStyleInfo[] => snapshot?.available ?? []);
	const activeMode = $derived<ThemeMode>(snapshot?.mode ?? (snapshot?.isLight ? 'light' : 'dark'));
	const activeModes = $derived<readonly ThemeMode[]>(snapshot?.modes ?? ['dark']);
	const supportsBothModes = $derived(activeModes.includes('dark') && activeModes.includes('light'));

	const activeThemeInfo = $derived.by(
		(): ThemeStyleInfo | null =>
			(snapshot?.available ?? []).find((t) => t.id === snapshot?.style) ?? null
	);

	const activeManifest = $derived<ThemeManifest | null>(
		snapshot?.manifest ?? activeThemeInfo?.manifest ?? null
	);

	const presetOptions = $derived<SelectBoxOption[]>(
		availableThemes.map((t) => ({ value: t.id, label: t.label }))
	);

	const pendingTargetLabel = $derived(
		availableThemes.find((t) => t.id === pendingSwitchId)?.label ?? pendingSwitchId ?? ''
	);

	// Live resolved axis values
	const matFinish = $derived(activeManifest?.material?.finish ?? 'glass');
	const matOpacity = $derived(Math.round((activeManifest?.material?.opacity ?? 0.65) * 100));
	const matBlur = $derived(activeManifest?.material?.blur?.enabled ?? matFinish === 'glass');
	const shapeCorner = $derived(activeManifest?.shape?.corner ?? 'rounded');
	const shapeRadius = $derived(activeManifest?.shape?.radius ?? 12);
	const strokeWidth = $derived(activeManifest?.stroke?.width ?? 1);
	const indForm = $derived(activeManifest?.indicator?.form ?? 'continuous');
	const indHandle = $derived(activeManifest?.indicator?.handle ?? 'knob');
	const empActive = $derived(activeManifest?.emphasis?.active ?? 'fill');
	const empContentTint = $derived(activeManifest?.emphasis?.contentTint ?? true);
	const empChromaticBadges = $derived(activeManifest?.emphasis?.chromaticBadges ?? false);
	const denScale = $derived(activeManifest?.density?.scale ?? 'comfortable');
	const motFeel = $derived(activeManifest?.motion?.feel ?? 'smooth');
	const motScale = $derived(Math.round((activeManifest?.motion?.scale ?? 1.0) * 100));
	const typSans = $derived(activeManifest?.typography?.sans ?? 'Adwaita Sans');
	const typMono = $derived(activeManifest?.typography?.mono ?? 'Adwaita Mono');
	const typSize = $derived(activeManifest?.typography?.size ?? 13);
	const iconFamily = $derived(activeManifest?.icons?.family ?? 'rounded');
	const iconWeight = $derived(String(activeManifest?.icons?.weight ?? 400));
	const iconFill = $derived(activeManifest?.icons?.fill ?? 'auto');
	const activeGtkIconTheme = $derived(activeManifest?.icons?.gtkTheme || gsettingsIconTheme);
	const activeCursorTheme = $derived(activeManifest?.icons?.cursorTheme || gsettingsCursorTheme);
	const activeCursorSize = $derived(String(activeManifest?.icons?.cursorSize ?? gsettingsCursorSize));
	const chromeElevation = $derived(activeManifest?.chrome?.elevation ?? 'glass-rim');
	const wpDynamic = $derived(activeManifest?.wallpaper?.dynamic ?? false);
	const wpScheme = $derived(activeManifest?.wallpaper?.scheme ?? 'tonal-spot');
	const activePrimary = $derived(snapshot?.primary ?? '#3584e4');

	const ACCENT_SWATCHES = [
		'#3584e4',
		'#78aeed',
		'#a8c7fa',
		'#c084fc',
		'#ff4d00',
		'#e06c75',
		'#2ec27e',
		'#33d17a',
		'#f5c211',
		'#e4e4e7'
	] as const;

	function ensureOptionPresent(list: readonly SelectBoxOption[], val: string, previewFont?: boolean): SelectBoxOption[] {
		if (!val || list.some((o) => o.value === val)) return [...list];
		return [{ value: val, label: val, ...(previewFont ? { previewFont: val } : {}) }, ...list];
	}

	const sansFontOptions = $derived(ensureOptionPresent(systemSansFonts, typSans, true));
	const monoFontOptions = $derived(ensureOptionPresent(systemMonoFonts, typMono, true));
	const iconThemeOptions = $derived(ensureOptionPresent(systemIconThemes, activeGtkIconTheme));
	const cursorThemeOptions = $derived(ensureOptionPresent(systemCursorThemes, activeCursorTheme));

	function requestThemeSwitch(id: string): void {
		if (busy || !id || id === snapshot?.style) return;
		if (hasUnsavedChanges) {
			pendingSwitchId = id;
			return;
		}
		void executeThemeSwitch(id);
	}

	async function executeThemeSwitch(id: string): Promise<void> {
		if (busy) return;
		busy = true;
		statusMsg = null;
		pendingSwitchId = null;
		confirmDelete = false;
		try {
			await host.ipc.dispatch({ target: 'theme', method: 'style', args: [id] });
			hasUnsavedChanges = false;
			showSaveAs = false;
			await refreshSnapshot();
		} catch (err) {
			statusMsg = err instanceof Error ? err.message : String(err);
		} finally {
			busy = false;
		}
	}

	async function saveAndSwitch(): Promise<void> {
		const target = pendingSwitchId;
		if (!target) return;
		await saveActiveTheme();
		await executeThemeSwitch(target);
	}

	async function setPolarity(mode: string): Promise<void> {
		if (busy || (mode !== 'dark' && mode !== 'light')) return;
		busy = true;
		statusMsg = null;
		try {
			await host.ipc.dispatch({
				target: 'theme',
				method: mode === 'light' ? 'light' : 'dark',
				args: []
			});
			await refreshSnapshot();
		} catch (err) {
			statusMsg = err instanceof Error ? err.message : String(err);
		} finally {
			busy = false;
		}
	}

	async function applyPatch(patch: Partial<ThemeManifest>): Promise<void> {
		try {
			await host.ipc.dispatch({
				target: 'theme',
				method: 'patch',
				args: [JSON.stringify(patch)]
			});
			hasUnsavedChanges = true;
			await refreshSnapshot();
		} catch (err) {
			statusMsg = err instanceof Error ? err.message : String(err);
		}
	}

	async function saveActiveTheme(): Promise<void> {
		if (busy || !snapshot?.style) return;
		busy = true;
		statusMsg = null;
		try {
			await host.ipc.dispatch({ target: 'theme', method: 'save', args: [snapshot.style] });
			hasUnsavedChanges = false;
			showSaveAs = false;
			await refreshSnapshot();
			statusMsg = `Saved "${snapshot.label}"`;
		} catch (err) {
			statusMsg = err instanceof Error ? err.message : String(err);
		} finally {
			busy = false;
		}
	}

	async function createNewTheme(): Promise<void> {
		const name = newThemeName.trim();
		if (busy || !name) return;
		busy = true;
		statusMsg = null;
		try {
			const res = await host.ipc.dispatch({ target: 'theme', method: 'create', args: [name] });
			hasUnsavedChanges = false;
			showSaveAs = false;
			newThemeName = '';
			await refreshSnapshot();
			const createdId = (res.result as any)?.id ?? name;
			statusMsg = `Saved new preset "${createdId}"`;
		} catch (err) {
			statusMsg = err instanceof Error ? err.message : String(err);
		} finally {
			busy = false;
		}
	}

	async function revertChanges(): Promise<void> {
		if (busy) return;
		busy = true;
		statusMsg = null;
		pendingSwitchId = null;
		try {
			await host.ipc.dispatch({ target: 'theme', method: 'reload', args: [] });
			hasUnsavedChanges = false;
			showSaveAs = false;
			await refreshSnapshot();
		} catch (err) {
			statusMsg = err instanceof Error ? err.message : String(err);
		} finally {
			busy = false;
		}
	}

	async function executeDeleteTheme(): Promise<void> {
		if (busy || !snapshot?.style || availableThemes.length <= 1) return;
		const target = snapshot.style;
		busy = true;
		confirmDelete = false;
		statusMsg = null;
		try {
			await host.ipc.dispatch({ target: 'theme', method: 'delete', args: [target] });
			hasUnsavedChanges = false;
			await refreshSnapshot();
			statusMsg = `Deleted preset "${target}"`;
		} catch (err) {
			statusMsg = err instanceof Error ? err.message : String(err);
		} finally {
			busy = false;
		}
	}

	async function openThemesFolder(): Promise<void> {
		const dir = snapshot?.themesDir;
		if (!dir) return;
		try {
			await exec(['xdg-open', dir]);
		} catch {
			// ignore
		}
	}

	const MODE_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'dark', label: 'Dark' },
		{ value: 'light', label: 'Light' }
	];

	const FINISH_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'glass', label: 'Glass' },
		{ value: 'matte', label: 'Matte' },
		{ value: 'tonal', label: 'Tonal' },
		{ value: 'flat', label: 'Flat' }
	];

	const ELEVATION_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'glass-rim', label: 'Glass Rim' },
		{ value: 'shadow', label: 'Shadow' },
		{ value: 'tonal', label: 'Tonal' },
		{ value: 'bordered', label: 'Bordered' }
	];

	const SCHEME_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'tonal-spot', label: 'Tonal Spot' },
		{ value: 'vibrant', label: 'Vibrant' },
		{ value: 'fidelity', label: 'Fidelity' },
		{ value: 'monochrome', label: 'Monochrome' }
	];

	const CORNER_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'sharp', label: 'Sharp' },
		{ value: 'crisp', label: 'Crisp' },
		{ value: 'rounded', label: 'Rounded' },
		{ value: 'stadium', label: 'Stadium' },
		{ value: 'pill', label: 'Pill' }
	];

	const INDICATOR_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'capsule', label: 'Capsule' },
		{ value: 'continuous', label: 'Continuous' },
		{ value: 'segmented', label: 'Segmented' },
		{ value: 'expressive', label: 'Expressive' },
		{ value: 'wavy', label: 'Wavy' },
		{ value: 'hairline', label: 'Hairline' }
	];

	const HANDLE_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'knob', label: 'Knob' },
		{ value: 'bar', label: 'Bar' },
		{ value: 'fader', label: 'Fader' },
		{ value: 'tick', label: 'Tick' },
		{ value: 'none', label: 'None' }
	];

	const EMPHASIS_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'fill', label: 'Fill' },
		{ value: 'tonal', label: 'Tonal' },
		{ value: 'underline', label: 'Underline' },
		{ value: 'left-bar', label: 'Left Bar' },
		{ value: 'border', label: 'Border' }
	];

	const ICON_FAMILY_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'rounded', label: 'Rounded' },
		{ value: 'outlined', label: 'Outlined' },
		{ value: 'sharp', label: 'Sharp' }
	];

	const ICON_WEIGHT_OPTIONS: readonly SelectBoxOption[] = [
		{ value: '300', label: 'Light (300)' },
		{ value: '400', label: 'Regular (400)' },
		{ value: '500', label: 'Medium (500)' },
		{ value: '600', label: 'Bold (600)' }
	];

	const ICON_FILL_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'auto', label: 'Auto' },
		{ value: 'filled', label: 'Always Filled' },
		{ value: 'outlined', label: 'Always Outlined' }
	];

	const CURSOR_SIZE_OPTIONS: readonly SelectBoxOption[] = [
		{ value: '18', label: '18 px (Small)' },
		{ value: '24', label: '24 px (Standard)' },
		{ value: '32', label: '32 px (Medium)' },
		{ value: '44', label: '44 px (Large)' },
		{ value: '48', label: '48 px (Extra Large)' }
	];

	const MOTION_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'instant', label: 'Instant' },
		{ value: 'snappy', label: 'Snappy' },
		{ value: 'smooth', label: 'Smooth' },
		{ value: 'bouncy', label: 'Bouncy' }
	];

	const DENSITY_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'compact', label: 'Compact' },
		{ value: 'comfortable', label: 'Comfortable' },
		{ value: 'spacious', label: 'Spacious' }
	];
</script>

<box class="theme-studio" orientation="vertical" spacing={16} hexpand>
	<!-- Confirmation: Switching away from unsaved customizations -->
	{#if pendingSwitchId && snapshot}
		<ConfirmBanner
			tone="warn"
			title={`Unsaved changes to "${snapshot.label}"`}
			message={`Switching to "${pendingTargetLabel}" will replace your current customizations.`}
			confirmLabel="Save & Switch"
			secondaryLabel="Discard & Switch"
			cancelLabel="Cancel"
			{busy}
			onconfirm={() => void saveAndSwitch()}
			onsecondary={() => void executeThemeSwitch(pendingSwitchId!)}
			oncancel={() => (pendingSwitchId = null)}
		/>
	{/if}

	<!-- Confirmation: Deleting active theme preset -->
	{#if confirmDelete && snapshot}
		<ConfirmBanner
			tone="danger"
			title={`Delete preset "${snapshot.label}"?`}
			message="This permanently removes its theme folder from ~/.config/sauce/style/themes."
			confirmLabel="Delete"
			cancelLabel="Cancel"
			{busy}
			onconfirm={() => void executeDeleteTheme()}
			oncancel={() => (confirmDelete = false)}
		/>
	{/if}

	<!-- Unsaved Divergence Bar -->
	{#if hasUnsavedChanges && snapshot && !pendingSwitchId}
		<box class="shell-confirm-banner tone-info" spacing={8} valign="center" hexpand>
			<Icon name="edit" size={15} />
			<label
				class="shell-confirm-title"
				label={`Modified from "${snapshot.label}"`}
				xalign={0}
				hexpand
			/>
			<button class="shell-confirm-btn" focusable disabled={busy} onclick={() => void revertChanges()}>
				<label label="Revert" />
			</button>
			<button
				class="shell-confirm-btn"
				focusable
				disabled={busy}
				onclick={() => (showSaveAs = !showSaveAs)}
			>
				<label label="Save As…" />
			</button>
			<button
				class="shell-confirm-btn primary"
				focusable
				disabled={busy}
				onclick={() => void saveActiveTheme()}
			>
				<label label="Save" />
			</button>
		</box>
	{/if}

	<!-- Inline Save As New Preset row -->
	{#if showSaveAs}
		<box class="shell-confirm-banner" spacing={8} valign="center" hexpand>
			<entry
				class="m3-entry"
				hexpand
				placeholder-text="New preset name (e.g. obsidian)…"
				text={newThemeName}
				onchanged={(w: any) => {
					newThemeName = String(w?.get_text?.() ?? '');
				}}
				onactivate={() => void createNewTheme()}
			/>
			<button
				class="shell-confirm-btn primary"
				focusable
				disabled={busy || !newThemeName.trim()}
				onclick={() => void createNewTheme()}
			>
				<label label="Create" />
			</button>
			<button class="shell-confirm-btn" focusable onclick={() => (showSaveAs = false)}>
				<label label="Cancel" />
			</button>
		</box>
	{/if}

	{#if statusMsg}
		<label class="theme-studio-status" label={statusMsg} xalign={0} wrap />
	{/if}

	<!-- 1. Theme Preset -->
	<SettingGroup
		title="Theme Preset"
		description="Presets configure surface, geometry, typography, icons, cursors, and motion together."
	>
		{#snippet headerAction()}
			<button
				class="theme-action-btn"
				focusable
				tooltip="Save current settings as a new preset"
				onclick={() => (showSaveAs = !showSaveAs)}
			>
				<Icon name="add" size={14} />
			</button>
			<button
				class="theme-action-btn"
				focusable
				tooltip="Open ~/.config/sauce/style/themes"
				onclick={() => void openThemesFolder()}
			>
				<Icon name="folder_open" size={14} />
			</button>
			{#if availableThemes.length > 1}
				<button
					class="theme-action-btn"
					focusable
					disabled={busy}
					tooltip="Delete active preset"
					onclick={() => (confirmDelete = true)}
				>
					<Icon name="delete" size={14} />
				</button>
			{/if}
		{/snippet}

		<SettingSelectRow
			title="Preset"
			description={activeThemeInfo?.description ?? 'Choose a saved theme preset'}
			icon="palette"
			options={presetOptions}
			value={snapshot?.style ?? ''}
			disabled={busy || presetOptions.length === 0}
			onchange={(val) => requestThemeSwitch(val)}
		/>

		<SettingSelectRow
			title="Color Mode"
			description={supportsBothModes ? 'Switch between Dark and Light palette' : `This preset supports ${activeMode} mode only`}
			icon={activeMode === 'light' ? 'light_mode' : 'dark_mode'}
			options={MODE_OPTIONS}
			value={activeMode}
			disabled={busy || !supportsBothModes}
			onchange={(val) => void setPolarity(val)}
		/>
	</SettingGroup>

	{#if snapshot}
		<!-- 2. Appearance (Everyday surface controls) -->
		<SettingGroup title="Appearance">
			<SettingSelectRow
				title="Surface Finish"
				description="Material treatment for panels, bars, and popovers"
				icon="layers"
				options={FINISH_OPTIONS}
				value={matFinish}
				onchange={(val) => void applyPatch({ material: { finish: val as any } })}
			/>

			<SettingSwitchRow
				title="Background Blur"
				description="Frosted compositor backdrop blur behind translucent surfaces"
				icon="blur_on"
				active={matBlur}
				onchange={(next) => void applyPatch({ material: { blur: { enabled: next } } })}
			/>

			<SettingRow title="Surface Opacity" description={`${matOpacity}%`} icon="opacity">
				<box width-request={170}>
					<Slider
						value={matOpacity}
						min={35}
						max={100}
						step={5}
						size="sm"
						label="Surface opacity"
						onchange={(v) => void applyPatch({ material: { opacity: Math.round(v) / 100 } })}
					/>
				</box>
			</SettingRow>

			<SettingSwitchRow
				title="Dynamic Wallpaper Colors"
				description="Extract OKLCH accents and tonal tints automatically from your wallpaper"
				icon="auto_awesome"
				active={wpDynamic}
				onchange={(next) => void applyPatch({ wallpaper: { dynamic: next } })}
			/>

			{#if !wpDynamic}
				<SettingRow
					title="Accent Color"
					description={`Static primary accent (${activePrimary})`}
					icon="colorize"
				>
					<box spacing={5} valign="center">
						{#each ACCENT_SWATCHES as hex (hex)}
							<button
								class={`m3-swatch-btn ${activePrimary.toLowerCase() === hex.toLowerCase() ? 'active' : ''}`}
								focusable
								tooltip={hex}
								style={`background-color: ${hex};`}
								onclick={() =>
									void applyPatch({
										palette: {
											[activeMode]: { primary: hex, secondary: hex }
										}
									})}
							/>
						{/each}
					</box>
				</SettingRow>
			{/if}
		</SettingGroup>

		<!-- 3. Typography -->
		<SettingGroup title="Typography">
			<SettingSelectRow
				title="Interface Font"
				description="Primary proportional UI typeface across all shell surfaces"
				icon="font_download"
				options={sansFontOptions}
				value={typSans}
				onchange={(val) => void applyPatch({ typography: { sans: val } })}
			/>

			<SettingSelectRow
				title="Monospace Font"
				description="Fixed-width typeface for code, logs, and numeric readouts"
				icon="code"
				options={monoFontOptions}
				value={typMono}
				onchange={(val) => void applyPatch({ typography: { mono: val } })}
			/>

			<SettingRow title="Base Font Size" description={`${typSize}px`} icon="format_size">
				<box width-request={170}>
					<Slider
						value={typSize}
						min={11}
						max={16}
						step={1}
						size="sm"
						label="Base font size"
						onchange={(v) => void applyPatch({ typography: { size: Math.round(v) } })}
					/>
				</box>
			</SettingRow>
		</SettingGroup>

		<!-- 4. Icons & Cursors -->
		<SettingGroup title="Icons & Cursors">
			{#if iconThemeOptions.length > 0}
				<SettingSelectRow
					title="Icon Theme"
					description="System XDG icon pack for apps, panels, and folders"
					icon="apps"
					options={iconThemeOptions}
					value={activeGtkIconTheme}
					onchange={(val) => void applyPatch({ icons: { gtkTheme: val } })}
				/>
			{/if}

			{#if cursorThemeOptions.length > 0}
				<SettingSelectRow
					title="Cursor Theme"
					description="Pointer theme across compositor, GTK, and Wayland apps"
					icon="arrow_selector_tool"
					options={cursorThemeOptions}
					value={activeCursorTheme}
					onchange={(val) => void applyPatch({ icons: { cursorTheme: val } })}
				/>
			{/if}

			<SettingSelectRow
				title="Cursor Size"
				description="Pointer size in logical pixels"
				icon="open_in_full"
				options={CURSOR_SIZE_OPTIONS}
				value={activeCursorSize}
				onchange={(val) => void applyPatch({ icons: { cursorSize: Number(val) } })}
			/>
		</SettingGroup>

		<!-- 5. Fine-Grained Preset Customization (Collapsed by Default) -->
		<SettingGroup
			title="Customize Preset Details"
			description="Expand to fine-tune geometry, controls, icon glyph style, and motion physics."
		>
			<SettingExpanderRow
				title="Geometry & Controls"
				description="Corners, borders, elevation, sliders, meters, tabs, and density"
				icon="rounded_corner"
			>
				<SettingSelectRow
					title="Corner Style"
					description="Global corner geometry for windows, cards, and media art"
					icon="rounded_corner"
					options={CORNER_OPTIONS}
					value={shapeCorner}
					onchange={(val) =>
						void applyPatch({
							shape: {
								corner: val as any,
								radius:
									val === 'sharp'
										? 0
										: val === 'crisp'
											? 4
											: val === 'rounded'
												? 12
												: val === 'stadium'
													? 18
													: 24
							}
						})}
				/>

				<SettingRow title="Corner Radius" description={`${shapeRadius}px`} icon="crop_square">
					<box width-request={170}>
						<Slider
							value={shapeRadius}
							min={0}
							max={28}
							step={2}
							size="sm"
							label="Corner radius"
							onchange={(v) => void applyPatch({ shape: { radius: Math.round(v) } })}
						/>
					</box>
				</SettingRow>

				<SettingRow title="Border Width" description={`${strokeWidth}px`} icon="border_outer">
					<box width-request={170}>
						<Slider
							value={strokeWidth}
							min={0}
							max={3}
							step={0.5}
							size="sm"
							label="Border width"
							onchange={(v) => void applyPatch({ stroke: { width: v } })}
						/>
					</box>
				</SettingRow>

				<SettingSelectRow
					title="Elevation Style"
					description="How floating surfaces separate from the background"
					icon="view_agenda"
					options={ELEVATION_OPTIONS}
					value={chromeElevation}
					onchange={(val) => void applyPatch({ chrome: { elevation: val as any } })}
				/>

				<SettingSelectRow
					title="Control & Meter Style"
					description="Visual form for sliders, meters, seekbars, and visualizers"
					icon="tune"
					options={INDICATOR_OPTIONS}
					value={indForm}
					onchange={(val) => void applyPatch({ indicator: { form: val as any } })}
				/>

				<SettingSelectRow
					title="Slider Handle"
					description="Thumb geometry on sliders and seekbars"
					icon="linear_scale"
					options={HANDLE_OPTIONS}
					value={indHandle}
					onchange={(val) => void applyPatch({ indicator: { handle: val as any } })}
				/>

				<SettingSelectRow
					title="Active Tab Emphasis"
					description="How active tabs and workspace pills are highlighted"
					icon="tab"
					options={EMPHASIS_OPTIONS}
					value={empActive}
					onchange={(val) => void applyPatch({ emphasis: { active: val as any } })}
				/>

				<SettingSelectRow
					title="Layout Density"
					description="Spacing and padding rhythm across panels"
					icon="density_medium"
					options={DENSITY_OPTIONS}
					value={denScale}
					onchange={(val) => void applyPatch({ density: { scale: val as any } })}
				/>
			</SettingExpanderRow>

			<SettingExpanderRow
				title="Icon Style, Color & Motion"
				description="Shell glyph weight/fill, palette scheme, spring feel, and animation speed"
				icon="animation"
			>
				<SettingSelectRow
					title="Shell Icon Family"
					description="Glyph geometry used across the desktop shell"
					icon="interests"
					options={ICON_FAMILY_OPTIONS}
					value={iconFamily}
					onchange={(val) => void applyPatch({ icons: { family: val as any } })}
				/>

				<SettingSelectRow
					title="Icon Weight"
					description="Stroke thickness of shell interface icons"
					icon="line_weight"
					options={ICON_WEIGHT_OPTIONS}
					value={iconWeight}
					onchange={(val) => void applyPatch({ icons: { weight: Number(val) as any } })}
				/>

				<SettingSelectRow
					title="Icon Fill"
					description="Filled vs outlined glyph style"
					icon="format_color_fill"
					options={ICON_FILL_OPTIONS}
					value={iconFill}
					onchange={(val) => void applyPatch({ icons: { fill: val as any } })}
				/>

				<SettingSwitchRow
					title="Colored Category Icons"
					description="Multi-color category badges in Settings"
					icon="category"
					active={empChromaticBadges}
					onchange={(next) => void applyPatch({ emphasis: { chromaticBadges: next } })}
				/>

				<SettingSelectRow
					title="Palette Scheme"
					description="Color harmony algorithm for dynamic wallpaper palettes"
					icon="color_lens"
					options={SCHEME_OPTIONS}
					value={wpScheme}
					disabled={!wpDynamic}
					onchange={(val) => void applyPatch({ wallpaper: { scheme: val } })}
				/>

				<SettingSelectRow
					title="Motion Feel"
					description="Spring and transition physics across tabs and popovers"
					icon="animation"
					options={MOTION_OPTIONS}
					value={motFeel}
					onchange={(val) => void applyPatch({ motion: { feel: val as any } })}
				/>

				<SettingRow title="Animation Speed" description={`${(motScale / 100).toFixed(2)}×`} icon="speed">
					<box width-request={170}>
						<Slider
							value={motScale}
							min={0}
							max={160}
							step={10}
							size="sm"
							label="Animation speed"
							onchange={(v) => void applyPatch({ motion: { scale: Math.round(v) / 100 } })}
						/>
					</box>
				</SettingRow>

				{#if popupAnim?.writable && popupAnimOptions.length > 0}
					<SettingSelectRow
						title="Popup Shader Animation"
						description="Compositor GLSL shader for native xdg_popup open and close transitions"
						icon="auto_awesome"
						options={popupAnimOptions}
						value={popupAnim.preset ?? 'theme'}
						onchange={(val) => host.emit('compositor:set-popup-animation', { preset: val })}
					/>
				{/if}

				<SettingSwitchRow
					title="Media Art Tinting"
					description="Tint media controls and visualizer from album artwork"
					icon="music_note"
					active={empContentTint}
					onchange={(next) => void applyPatch({ emphasis: { contentTint: next } })}
				/>
			</SettingExpanderRow>
		</SettingGroup>
	{/if}
</box>
