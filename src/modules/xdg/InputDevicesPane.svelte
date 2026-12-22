<script lang="ts">
	/**
	 * Compositor-Agnostic Mouse, Touchpad & Keyboard Settings (`src/modules/xdg/InputDevicesPane.svelte`).
	 *
	 * ZERO compositor-specific knowledge:
	 * - Subscribes to retained `compositor:input` on the event bus (supplied by whichever compositor
	 *   module is active — Niri, Hyprland, etc.).
	 * - Emits `compositor:set-input` patches and mirrors to `org.gnome.desktop.peripherals.*` GSettings.
	 * - Falls back seamlessly to live GSettings read/write when no compositor input bridge is active.
	 */
	import { onDestroy } from 'svelte';
	import type { ModuleContext } from '#host';
	import { settings } from '#sys/desktop';
	import { createRetainedValue, MatIcon, SegmentedControl, Slider } from '#ui';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';

	const TP_SCHEMA = 'org.gnome.desktop.peripherals.touchpad';
	const MS_SCHEMA = 'org.gnome.desktop.peripherals.mouse';
	const KB_SCHEMA = 'org.gnome.desktop.peripherals.keyboard';

	interface CompositorInputState {
		backend: string;
		writable: boolean;
		tapToClick: boolean;
		touchpadNaturalScroll: boolean;
		disableWhileTyping: boolean;
		touchpadLeftHanded: boolean;
		touchpadSpeed: number;
		touchpadAccelProfile: 'adaptive' | 'flat';
		mouseNaturalScroll: boolean;
		mouseLeftHanded: boolean;
		mouseSpeed: number;
		mouseAccelProfile: 'adaptive' | 'flat';
		repeatDelay: number;
		repeatRate: number;
		numlock: boolean;
		xkbLayout: string;
		xkbVariant: string;
		xkbOptions: string;
	}

	type BoolKey =
		| 'tapToClick'
		| 'touchpadNaturalScroll'
		| 'disableWhileTyping'
		| 'touchpadLeftHanded'
		| 'mouseNaturalScroll'
		| 'mouseLeftHanded'
		| 'numlock';
	type NumKey = 'touchpadSpeed' | 'mouseSpeed' | 'repeatDelay' | 'repeatRate';

	interface ToggleSpec {
		readonly key: BoolKey;
		readonly title: string;
		readonly subtitle: string;
		readonly icon: string;
	}

	interface SliderSpec {
		readonly key: NumKey;
		readonly title: string;
		readonly subtitle: string;
		readonly icon: string;
		readonly label: string;
		readonly min: number;
		readonly max: number;
		readonly step: number;
		readonly wheelStep: number;
		readonly round?: boolean;
		readonly format: (v: number) => string;
	}

	const formatSpeed = (v: number): string => `${Math.round(((Number.isFinite(v) ? v : 0) + 1) * 50)}%`;
	const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

	const TOUCHPAD_TOGGLES: readonly ToggleSpec[] = [
		{ key: 'tapToClick', title: 'Tap to Click', subtitle: 'Single tap registers as a primary click', icon: 'touch_app' },
		{ key: 'touchpadNaturalScroll', title: 'Natural Scrolling', subtitle: 'Scroll content in the direction of finger movement', icon: 'swap_vert' },
		{ key: 'disableWhileTyping', title: 'Disable While Typing', subtitle: 'Prevent accidental cursor jumps while typing', icon: 'keyboard_hide' },
		{ key: 'touchpadLeftHanded', title: 'Left-Handed Mode', subtitle: 'Swap primary and secondary touchpad buttons', icon: 'pan_tool' }
	];

	const MOUSE_TOGGLES: readonly ToggleSpec[] = [
		{ key: 'mouseNaturalScroll', title: 'Natural Scrolling', subtitle: 'Invert mouse wheel scroll direction', icon: 'mouse' },
		{ key: 'mouseLeftHanded', title: 'Left-Handed Mode', subtitle: 'Swap primary and secondary mouse buttons', icon: 'pan_tool' }
	];

	const NUMLOCK_TOGGLE: ToggleSpec = {
		key: 'numlock',
		title: 'Enable NumLock on Startup',
		subtitle: 'Activate the numeric keypad automatically when starting the session',
		icon: 'pin'
	};

	const TOUCHPAD_SLIDER: SliderSpec = {
		key: 'touchpadSpeed',
		title: 'Pointer Speed',
		subtitle: 'Touchpad tracking sensitivity',
		icon: 'speed',
		label: 'Touchpad Pointer Speed',
		min: -1,
		max: 1,
		step: 0.05,
		wheelStep: 0.1,
		format: formatSpeed
	};

	const MOUSE_SLIDER: SliderSpec = {
		key: 'mouseSpeed',
		title: 'Pointer Speed',
		subtitle: 'External mouse tracking sensitivity',
		icon: 'speed',
		label: 'Mouse Pointer Speed',
		min: -1,
		max: 1,
		step: 0.05,
		wheelStep: 0.1,
		format: formatSpeed
	};

	const KEYBOARD_SLIDERS: readonly SliderSpec[] = [
		{
			key: 'repeatDelay',
			title: 'Repeat Delay',
			subtitle: 'Milliseconds before holding a key starts repeating',
			icon: 'hourglass_top',
			label: 'Keyboard Repeat Delay',
			min: 150,
			max: 1000,
			step: 25,
			wheelStep: 50,
			round: true,
			format: (v) => `${Math.round(v)} ms`
		},
		{
			key: 'repeatRate',
			title: 'Repeat Rate',
			subtitle: 'Characters repeated per second while held',
			icon: 'fast_forward',
			label: 'Keyboard Repeat Rate',
			min: 10,
			max: 100,
			step: 5,
			wheelStep: 5,
			round: true,
			format: (v) => `${Math.round(v)} /s`
		}
	];

	function readGSettingsInput(): CompositorInputState {
		const tpTap = settings.get<boolean>(TP_SCHEMA, 'tap-to-click');
		const tpNat = settings.get<boolean>(TP_SCHEMA, 'natural-scroll');
		const tpDwt = settings.get<boolean>(TP_SCHEMA, 'disable-while-typing');
		const tpLeft = settings.get<string>(TP_SCHEMA, 'left-handed');
		const tpAccel = settings.get<string>(TP_SCHEMA, 'accel-profile');
		const tpSpeed = settings.get<number>(TP_SCHEMA, 'speed');

		const msNat = settings.get<boolean>(MS_SCHEMA, 'natural-scroll');
		const msLeft = settings.get<boolean>(MS_SCHEMA, 'left-handed');
		const msAccel = settings.get<string>(MS_SCHEMA, 'accel-profile');
		const msSpeed = settings.get<number>(MS_SCHEMA, 'speed');

		const kbDelay = settings.get<number>(KB_SCHEMA, 'delay');
		const kbInterval = settings.get<number>(KB_SCHEMA, 'repeat-interval');
		const kbNumlock = settings.get<boolean>(KB_SCHEMA, 'numlock-state');

		return {
			backend: 'gsettings',
			writable: true,
			tapToClick: tpTap !== undefined ? Boolean(tpTap) : true,
			touchpadNaturalScroll: tpNat !== undefined ? Boolean(tpNat) : true,
			disableWhileTyping: tpDwt !== undefined ? Boolean(tpDwt) : true,
			touchpadLeftHanded: tpLeft === 'left',
			touchpadSpeed: typeof tpSpeed === 'number' && Number.isFinite(tpSpeed) ? clamp(tpSpeed, -1, 1) : 0,
			touchpadAccelProfile: tpAccel === 'flat' ? 'flat' : 'adaptive',
			mouseNaturalScroll: msNat !== undefined ? Boolean(msNat) : false,
			mouseLeftHanded: msLeft !== undefined ? Boolean(msLeft) : false,
			mouseSpeed: typeof msSpeed === 'number' && Number.isFinite(msSpeed) ? clamp(msSpeed, -1, 1) : 0,
			mouseAccelProfile: msAccel === 'flat' ? 'flat' : 'adaptive',
			repeatDelay: typeof kbDelay === 'number' && Number.isFinite(kbDelay) ? clamp(Math.round(kbDelay), 150, 1000) : 250,
			repeatRate:
				typeof kbInterval === 'number' && Number.isFinite(kbInterval) && kbInterval > 0
					? clamp(Math.round(1000 / kbInterval), 10, 100)
					: 50,
			numlock: kbNumlock !== undefined ? Boolean(kbNumlock) : false,
			xkbLayout: 'us',
			xkbVariant: '',
			xkbOptions: ''
		};
	}

	const INITIAL_FALLBACK = readGSettingsInput();

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	const inputStore = $derived(
		createRetainedValue<CompositorInputState>(ctx ?? null, 'compositor:input', INITIAL_FALLBACK)
	);
	let gsettingsState = $state<CompositorInputState>(INITIAL_FALLBACK);
	const cfg = $derived(inputStore.active ? inputStore.value : gsettingsState);

	let layoutDraft = $state(INITIAL_FALLBACK.xkbLayout);
	let variantDraft = $state(INITIAL_FALLBACK.xkbVariant);
	let optionsDraft = $state(INITIAL_FALLBACK.xkbOptions);
	let sliderPreview = $state<Partial<Record<NumKey, number>>>({});
	let status = $state<PaneStatus | null>(null);

	let lastSyncedCfg: CompositorInputState | null = null;
	let saveTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingPatch: Partial<CompositorInputState> = {};

	$effect(() => {
		const store = inputStore;
		return () => store.dispose();
	});

	$effect(() => {
		const cur = cfg;
		if (cur !== lastSyncedCfg) {
			lastSyncedCfg = cur;
			layoutDraft = cur.xkbLayout ?? 'us';
			variantDraft = cur.xkbVariant ?? '';
			optionsDraft = cur.xkbOptions ?? '';
			sliderPreview = {};
		}
	});

	onDestroy(() => {
		if (saveTimer) {
			clearTimeout(saveTimer);
			saveTimer = null;
			flushPending();
		}
		pendingPatch = {};
	});

	function mirrorGSettings(patch: Partial<CompositorInputState>): void {
		try {
			const pairs: ReadonlyArray<[boolean, string, string, boolean | number | string]> = [
				[patch.tapToClick !== undefined, TP_SCHEMA, 'tap-to-click', Boolean(patch.tapToClick)],
				[patch.touchpadNaturalScroll !== undefined, TP_SCHEMA, 'natural-scroll', Boolean(patch.touchpadNaturalScroll)],
				[patch.disableWhileTyping !== undefined, TP_SCHEMA, 'disable-while-typing', Boolean(patch.disableWhileTyping)],
				[patch.touchpadLeftHanded !== undefined, TP_SCHEMA, 'left-handed', patch.touchpadLeftHanded ? 'left' : 'right'],
				[patch.touchpadAccelProfile !== undefined, TP_SCHEMA, 'accel-profile', patch.touchpadAccelProfile === 'flat' ? 'flat' : 'default'],
				[patch.touchpadSpeed !== undefined, TP_SCHEMA, 'speed', clamp(patch.touchpadSpeed ?? 0, -1, 1)],
				[patch.mouseNaturalScroll !== undefined, MS_SCHEMA, 'natural-scroll', Boolean(patch.mouseNaturalScroll)],
				[patch.mouseLeftHanded !== undefined, MS_SCHEMA, 'left-handed', Boolean(patch.mouseLeftHanded)],
				[patch.mouseAccelProfile !== undefined, MS_SCHEMA, 'accel-profile', patch.mouseAccelProfile === 'flat' ? 'flat' : 'default'],
				[patch.mouseSpeed !== undefined, MS_SCHEMA, 'speed', clamp(patch.mouseSpeed ?? 0, -1, 1)],
				[patch.repeatDelay !== undefined, KB_SCHEMA, 'delay', clamp(Math.round(patch.repeatDelay ?? 250), 150, 1000)],
				[patch.repeatRate !== undefined, KB_SCHEMA, 'repeat-interval', clamp(Math.round(1000 / Math.max(10, patch.repeatRate ?? 50)), 15, 100)],
				[patch.numlock !== undefined, KB_SCHEMA, 'numlock-state', Boolean(patch.numlock)]
			];
			for (const [present, schema, key, value] of pairs) {
				if (present) settings.set(schema, key, value);
			}
		} catch {
			// GSettings optional
		}
	}

	function flushPending(): void {
		const patch = pendingPatch;
		pendingPatch = {};
		if (Object.keys(patch).length === 0) return;
		if (inputStore.active) ctx?.emit('compositor:set-input', patch);
		else gsettingsState = { ...gsettingsState, ...patch };
		mirrorGSettings(patch);
	}

	function apply(patch: Partial<CompositorInputState>, debounce = false): void {
		if (!cfg.writable) return;
		pendingPatch = { ...pendingPatch, ...patch };
		if (saveTimer) {
			clearTimeout(saveTimer);
			saveTimer = null;
		}
		if (debounce) {
			saveTimer = setTimeout(() => {
				saveTimer = null;
				flushPending();
			}, 140);
		} else {
			flushPending();
		}
	}

	function commitXkb(): void {
		if (!cfg.writable) return;
		const nextLayout = layoutDraft.trim() || 'us';
		const nextVariant = variantDraft.trim();
		const nextOpts = optionsDraft.trim();
		layoutDraft = nextLayout;
		variantDraft = nextVariant;
		optionsDraft = nextOpts;
		if (
			nextLayout !== (cfg.xkbLayout ?? 'us') ||
			nextVariant !== (cfg.xkbVariant ?? '') ||
			nextOpts !== (cfg.xkbOptions ?? '')
		) {
			apply({ xkbLayout: nextLayout, xkbVariant: nextVariant, xkbOptions: nextOpts });
			status = {
				tone: 'success',
				text: `Applied keyboard layout "${nextLayout}"${nextVariant ? ` (${nextVariant})` : ''}`,
				detail: inputStore.active
					? `Persisted via ${cfg.backend} input config.`
					: 'Note: XKB layout changes require an active compositor input bridge.'
			};
		}
	}

	const layoutDirty = $derived((layoutDraft.trim() || 'us') !== (cfg.xkbLayout ?? 'us'));
	const variantDirty = $derived(variantDraft.trim() !== (cfg.xkbVariant ?? ''));
	const optionsDirty = $derived(optionsDraft.trim() !== (cfg.xkbOptions ?? ''));
	const anyXkbDirty = $derived(layoutDirty || variantDirty || optionsDirty);
</script>

{#snippet iconWell(name: string)}
	<box
		type="prefix"
		class="m3-pref-icon-well"
		hexpand={false}
		vexpand={false}
		width-request={34}
		height-request={34}
		valign="center"
		halign="center"
	>
		<MatIcon {name} size={17} center />
	</box>
{/snippet}

{#snippet toggleRow(spec: ToggleSpec)}
	<adw-switchrow
		title={spec.title}
		subtitle={spec.subtitle}
		active={cfg[spec.key]}
		sensitive={cfg.writable}
		onchange={(next: boolean) => {
			if (next !== cfg[spec.key]) apply({ [spec.key]: next });
		}}
	>
		{@render iconWell(spec.icon)}
	</adw-switchrow>
{/snippet}

{#snippet accelRow(label: string, key: 'touchpadAccelProfile' | 'mouseAccelProfile')}
	<adw-actionrow title="Acceleration Profile" subtitle="Adaptive curve or raw 1:1 tracking">
		{@render iconWell('timeline')}
		<box type="suffix" valign="center">
			<SegmentedControl
				{label}
				options={[
					{ id: 'adaptive', label: 'Adaptive', disabled: !cfg.writable },
					{ id: 'flat', label: 'Flat', disabled: !cfg.writable }
				]}
				value={cfg[key]}
				onchange={(id: string) => {
					if (!cfg.writable) return;
					const next = id === 'flat' ? 'flat' : 'adaptive';
					if (next !== cfg[key]) apply({ [key]: next });
				}}
			/>
		</box>
	</adw-actionrow>
{/snippet}

{#snippet sliderRow(spec: SliderSpec)}
	{@const shown = sliderPreview[spec.key] ?? cfg[spec.key]}
	{@const text = spec.format(shown)}
	<adw-actionrow title={spec.title} subtitle={spec.subtitle}>
		{@render iconWell(spec.icon)}
		<box type="suffix" spacing={10} valign="center" width-request={220}>
			<box hexpand valign="center">
				<Slider
					value={shown}
					min={spec.min}
					max={spec.max}
					step={spec.step}
					wheelStep={spec.wheelStep}
					size="sm"
					disabled={!cfg.writable}
					label={spec.label}
					valueText={text}
					oninput={(v: number) => {
						const val = spec.round ? Math.round(v) : v;
						sliderPreview = { ...sliderPreview, [spec.key]: val };
						apply({ [spec.key]: val }, true);
					}}
					onchange={(v: number) => {
						const val = spec.round ? Math.round(v) : v;
						sliderPreview = { ...sliderPreview, [spec.key]: val };
						apply({ [spec.key]: val });
					}}
				/>
			</box>
			<label label={text} class="m3-pref-value" hexpand={false} valign="center" xalign={0.5} />
		</box>
	</adw-actionrow>
{/snippet}

{#snippet xkbRow(
	title: string,
	subtitle: string,
	icon: string,
	placeholder: string,
	widthChars: number,
	value: string,
	dirty: boolean,
	applyAria: string,
	onInput: (next: string) => void
)}
	<adw-actionrow {title} {subtitle}>
		{@render iconWell(icon)}
		<box type="suffix" spacing={6} valign="center">
			<entry
				class="m3-entry"
				text={value}
				placeholder-text={placeholder}
				width-chars={widthChars}
				sensitive={cfg.writable}
				aria-label={title}
				oninput={(val: unknown) => {
					const t = String(val ?? '');
					if (t !== value) onInput(t);
				}}
				onactivate={commitXkb}
			/>
			<button
				class={dirty ? 'shell-btn primary' : 'shell-btn'}
				focusable
				aria-label={applyAria}
				sensitive={cfg.writable && anyXkbDirty}
				onclick={commitXkb}
			>
				<label label="Apply" />
			</button>
		</box>
	</adw-actionrow>
{/snippet}

<box orientation="vertical" spacing={18} hexpand={true}>
	{#if !cfg.writable}
		<StatusBanner
			status={{
				tone: 'warn',
				text: `Input settings are read-only (${cfg.backend})`,
				detail: 'Your active compositor backend does not currently expose writable input configuration.'
			}}
		/>
	{:else if !inputStore.active}
		<StatusBanner
			status={{
				tone: 'info',
				text: 'Using GNOME GSettings input fallback',
				detail: 'No compositor input bridge (e.g. Niri) is active — pointer & repeat settings sync to GTK/GNOME schemas.'
			}}
		/>
	{/if}

	<StatusBanner {status} ondismiss={() => (status = null)} />

	<adw-preferencesgroup
		title="Touchpad"
		description={`Managed via active compositor backend (${cfg.backend})`}
	>
		{#each TOUCHPAD_TOGGLES as spec (spec.key)}
			{@render toggleRow(spec)}
		{/each}
		{@render accelRow('Touchpad Acceleration Profile', 'touchpadAccelProfile')}
		{@render sliderRow(TOUCHPAD_SLIDER)}
	</adw-preferencesgroup>

	<adw-preferencesgroup
		title="Mouse"
		description="External mouse scroll direction, speed, and acceleration"
	>
		{#each MOUSE_TOGGLES as spec (spec.key)}
			{@render toggleRow(spec)}
		{/each}
		{@render accelRow('Mouse Acceleration Profile', 'mouseAccelProfile')}
		{@render sliderRow(MOUSE_SLIDER)}
	</adw-preferencesgroup>

	<adw-preferencesgroup
		title="Keyboard & Layouts"
		description="XKB input layouts, variant, numlock, repeat delay, and repeat rate"
	>
		{@render xkbRow('Keyboard Layouts (XKB)', 'Comma-separated layout codes (e.g. us,eg or us,de,fr)', 'language', 'us,eg', 14, layoutDraft, layoutDirty, 'Apply keyboard layouts', (t) => (layoutDraft = t))}
		{@render xkbRow('Layout Variant', 'Optional XKB variant per layout (e.g. colemak, dvorak, nodeadkeys)', 'keyboard_alt', 'Optional', 14, variantDraft, variantDirty, 'Apply layout variant', (t) => (variantDraft = t))}
		{@render xkbRow('XKB Options', 'Layout toggle & modifier options (e.g. grp:alt_shift_toggle)', 'tune', 'grp:alt_shift_toggle', 18, optionsDraft, optionsDirty, 'Apply XKB options', (t) => (optionsDraft = t))}
		{@render toggleRow(NUMLOCK_TOGGLE)}
		{#each KEYBOARD_SLIDERS as spec (spec.key)}
			{@render sliderRow(spec)}
		{/each}
	</adw-preferencesgroup>
</box>
