<script lang="ts">
	/**
	 * Compositor-Agnostic Mouse, Touchpad & Keyboard Settings (`src/modules/xdg/InputDevicesPane.svelte`).
	 *
	 * ZERO compositor-specific knowledge:
	 * - Subscribes to retained `compositor:input` on the event bus (supplied by whichever compositor
	 *   module is active — Niri, Hyprland, Strata, etc.).
	 * - Emits `compositor:set-input` patches and mirrors to `org.gnome.desktop.peripherals.*` GSettings.
	 * - Falls back seamlessly to live GSettings read/write when no compositor input bridge is active.
	 */
	import { onDestroy } from 'svelte';
	import type { ModuleContext } from '#host';
	import { settings } from '#sys/desktop';
	import { createRetainedValue, MatIcon, Slider, SegmentedControl } from '#ui';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';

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

	function readGSettingsInput(): CompositorInputState {
		const tpTap = settings.get<boolean>('org.gnome.desktop.peripherals.touchpad', 'tap-to-click');
		const tpNat = settings.get<boolean>('org.gnome.desktop.peripherals.touchpad', 'natural-scroll');
		const tpDwt = settings.get<boolean>('org.gnome.desktop.peripherals.touchpad', 'disable-while-typing');
		const tpLeft = settings.get<string>('org.gnome.desktop.peripherals.touchpad', 'left-handed');
		const tpAccel = settings.get<string>('org.gnome.desktop.peripherals.touchpad', 'accel-profile');
		const tpSpeed = settings.get<number>('org.gnome.desktop.peripherals.touchpad', 'speed');

		const msNat = settings.get<boolean>('org.gnome.desktop.peripherals.mouse', 'natural-scroll');
		const msLeft = settings.get<boolean>('org.gnome.desktop.peripherals.mouse', 'left-handed');
		const msAccel = settings.get<string>('org.gnome.desktop.peripherals.mouse', 'accel-profile');
		const msSpeed = settings.get<number>('org.gnome.desktop.peripherals.mouse', 'speed');

		const kbDelay = settings.get<number>('org.gnome.desktop.peripherals.keyboard', 'delay');
		const kbInterval = settings.get<number>('org.gnome.desktop.peripherals.keyboard', 'repeat-interval');
		const kbNumlock = settings.get<boolean>('org.gnome.desktop.peripherals.keyboard', 'numlock-state');

		const delay =
			typeof kbDelay === 'number' && Number.isFinite(kbDelay)
				? Math.max(150, Math.min(1000, Math.round(kbDelay)))
				: 250;
		const rate =
			typeof kbInterval === 'number' && Number.isFinite(kbInterval) && kbInterval > 0
				? Math.max(10, Math.min(100, Math.round(1000 / kbInterval)))
				: 50;

		return {
			backend: 'gsettings',
			writable: true,
			tapToClick: tpTap !== undefined ? Boolean(tpTap) : true,
			touchpadNaturalScroll: tpNat !== undefined ? Boolean(tpNat) : true,
			disableWhileTyping: tpDwt !== undefined ? Boolean(tpDwt) : true,
			touchpadLeftHanded: tpLeft === 'left',
			touchpadSpeed:
				typeof tpSpeed === 'number' && Number.isFinite(tpSpeed)
					? Math.max(-1, Math.min(1, tpSpeed))
					: 0,
			touchpadAccelProfile: tpAccel === 'flat' ? 'flat' : 'adaptive',
			mouseNaturalScroll: msNat !== undefined ? Boolean(msNat) : false,
			mouseLeftHanded: msLeft !== undefined ? Boolean(msLeft) : false,
			mouseSpeed:
				typeof msSpeed === 'number' && Number.isFinite(msSpeed)
					? Math.max(-1, Math.min(1, msSpeed))
					: 0,
			mouseAccelProfile: msAccel === 'flat' ? 'flat' : 'adaptive',
			repeatDelay: delay,
			repeatRate: rate,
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
	let sliderPreview = $state<{
		touchpadSpeed?: number;
		mouseSpeed?: number;
		repeatDelay?: number;
		repeatRate?: number;
	}>({});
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
			if (patch.tapToClick !== undefined) {
				settings.set('org.gnome.desktop.peripherals.touchpad', 'tap-to-click', patch.tapToClick);
			}
			if (patch.touchpadNaturalScroll !== undefined) {
				settings.set('org.gnome.desktop.peripherals.touchpad', 'natural-scroll', patch.touchpadNaturalScroll);
			}
			if (patch.disableWhileTyping !== undefined) {
				settings.set('org.gnome.desktop.peripherals.touchpad', 'disable-while-typing', patch.disableWhileTyping);
			}
			if (patch.touchpadLeftHanded !== undefined) {
				settings.set(
					'org.gnome.desktop.peripherals.touchpad',
					'left-handed',
					patch.touchpadLeftHanded ? 'left' : 'right'
				);
			}
			if (patch.touchpadAccelProfile !== undefined) {
				settings.set(
					'org.gnome.desktop.peripherals.touchpad',
					'accel-profile',
					patch.touchpadAccelProfile === 'flat' ? 'flat' : 'default'
				);
			}
			if (patch.mouseNaturalScroll !== undefined) {
				settings.set('org.gnome.desktop.peripherals.mouse', 'natural-scroll', patch.mouseNaturalScroll);
			}
			if (patch.mouseLeftHanded !== undefined) {
				settings.set('org.gnome.desktop.peripherals.mouse', 'left-handed', patch.mouseLeftHanded);
			}
			if (patch.mouseAccelProfile !== undefined) {
				settings.set(
					'org.gnome.desktop.peripherals.mouse',
					'accel-profile',
					patch.mouseAccelProfile === 'flat' ? 'flat' : 'default'
				);
			}
			if (patch.touchpadSpeed !== undefined) {
				settings.set(
					'org.gnome.desktop.peripherals.touchpad',
					'speed',
					Math.max(-1, Math.min(1, patch.touchpadSpeed))
				);
			}
			if (patch.mouseSpeed !== undefined) {
				settings.set(
					'org.gnome.desktop.peripherals.mouse',
					'speed',
					Math.max(-1, Math.min(1, patch.mouseSpeed))
				);
			}
			if (patch.repeatDelay !== undefined) {
				settings.set(
					'org.gnome.desktop.peripherals.keyboard',
					'delay',
					Math.max(150, Math.min(1000, Math.round(patch.repeatDelay)))
				);
			}
			if (patch.repeatRate !== undefined) {
				const intervalMs = Math.max(
					15,
					Math.min(100, Math.round(1000 / Math.max(10, patch.repeatRate)))
				);
				settings.set('org.gnome.desktop.peripherals.keyboard', 'repeat-interval', intervalMs);
			}
			if (patch.numlock !== undefined) {
				settings.set('org.gnome.desktop.peripherals.keyboard', 'numlock-state', patch.numlock);
			}
		} catch {
			// GSettings optional
		}
	}

	function flushPending(): void {
		const patch = pendingPatch;
		pendingPatch = {};
		if (Object.keys(patch).length === 0) return;
		if (inputStore.active) {
			ctx?.emit('compositor:set-input', patch);
		} else {
			gsettingsState = { ...gsettingsState, ...patch };
		}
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

	function formatSpeed(v: number): string {
		const safe = Number.isFinite(v) ? v : 0;
		const pct = Math.round(((safe + 1) / 2) * 100);
		return `${pct}%`;
	}

	const tpSpeedShown = $derived(sliderPreview.touchpadSpeed ?? cfg.touchpadSpeed);
	const msSpeedShown = $derived(sliderPreview.mouseSpeed ?? cfg.mouseSpeed);
	const delayShown = $derived(sliderPreview.repeatDelay ?? cfg.repeatDelay);
	const rateShown = $derived(sliderPreview.repeatRate ?? cfg.repeatRate);

	const layoutDirty = $derived((layoutDraft.trim() || 'us') !== (cfg.xkbLayout ?? 'us'));
	const variantDirty = $derived(variantDraft.trim() !== (cfg.xkbVariant ?? ''));
	const optionsDirty = $derived(optionsDraft.trim() !== (cfg.xkbOptions ?? ''));
</script>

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
		<adw-switchrow
			title="Tap to Click"
			subtitle="Single tap registers as a primary click"
			active={cfg.tapToClick}
			sensitive={cfg.writable}
			onchange={(next: boolean) => {
				if (next !== cfg.tapToClick) apply({ tapToClick: next });
			}}
		>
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
				<MatIcon name="touch_app" size={17} center />
			</box>
		</adw-switchrow>

		<adw-switchrow
			title="Natural Scrolling"
			subtitle="Scroll content in the direction of finger movement"
			active={cfg.touchpadNaturalScroll}
			sensitive={cfg.writable}
			onchange={(next: boolean) => {
				if (next !== cfg.touchpadNaturalScroll) apply({ touchpadNaturalScroll: next });
			}}
		>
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
				<MatIcon name="swap_vert" size={17} center />
			</box>
		</adw-switchrow>

		<adw-switchrow
			title="Disable While Typing"
			subtitle="Prevent accidental cursor jumps while typing"
			active={cfg.disableWhileTyping}
			sensitive={cfg.writable}
			onchange={(next: boolean) => {
				if (next !== cfg.disableWhileTyping) apply({ disableWhileTyping: next });
			}}
		>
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
				<MatIcon name="keyboard_hide" size={17} center />
			</box>
		</adw-switchrow>

		<adw-switchrow
			title="Left-Handed Mode"
			subtitle="Swap primary and secondary touchpad buttons"
			active={cfg.touchpadLeftHanded}
			sensitive={cfg.writable}
			onchange={(next: boolean) => {
				if (next !== cfg.touchpadLeftHanded) apply({ touchpadLeftHanded: next });
			}}
		>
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
				<MatIcon name="pan_tool" size={17} center />
			</box>
		</adw-switchrow>

		<adw-actionrow title="Acceleration Profile" subtitle="Adaptive curve or raw 1:1 tracking">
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
				<MatIcon name="timeline" size={17} center />
			</box>
			<box type="suffix" valign="center">
				<SegmentedControl
					label="Touchpad Acceleration Profile"
					options={[
						{ id: 'adaptive', label: 'Adaptive', disabled: !cfg.writable },
						{ id: 'flat', label: 'Flat', disabled: !cfg.writable }
					]}
					value={cfg.touchpadAccelProfile}
					onchange={(id: string) => {
						if (!cfg.writable) return;
						const next = id === 'flat' ? 'flat' : 'adaptive';
						if (next !== cfg.touchpadAccelProfile) apply({ touchpadAccelProfile: next });
					}}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Pointer Speed" subtitle="Touchpad tracking sensitivity">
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
				<MatIcon name="speed" size={17} center />
			</box>
			<box type="suffix" spacing={10} valign="center" width-request={220}>
				<box hexpand valign="center">
					<Slider
						value={tpSpeedShown}
						min={-1}
						max={1}
						step={0.05}
						wheelStep={0.1}
						size="sm"
						disabled={!cfg.writable}
						label="Touchpad Pointer Speed"
						valueText={formatSpeed(tpSpeedShown)}
						oninput={(v: number) => {
							sliderPreview = { ...sliderPreview, touchpadSpeed: v };
							apply({ touchpadSpeed: v }, true);
						}}
						onchange={(v: number) => {
							sliderPreview = { ...sliderPreview, touchpadSpeed: v };
							apply({ touchpadSpeed: v });
						}}
					/>
				</box>
				<label
					label={formatSpeed(tpSpeedShown)}
					class="m3-pref-value"
					hexpand={false}
					valign="center"
					xalign={0.5}
				/>
			</box>
		</adw-actionrow>
	</adw-preferencesgroup>

	<adw-preferencesgroup
		title="Mouse"
		description="External mouse scroll direction, speed, and acceleration"
	>
		<adw-switchrow
			title="Natural Scrolling"
			subtitle="Invert mouse wheel scroll direction"
			active={cfg.mouseNaturalScroll}
			sensitive={cfg.writable}
			onchange={(next: boolean) => {
				if (next !== cfg.mouseNaturalScroll) apply({ mouseNaturalScroll: next });
			}}
		>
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
				<MatIcon name="mouse" size={17} center />
			</box>
		</adw-switchrow>

		<adw-switchrow
			title="Left-Handed Mode"
			subtitle="Swap primary and secondary mouse buttons"
			active={cfg.mouseLeftHanded}
			sensitive={cfg.writable}
			onchange={(next: boolean) => {
				if (next !== cfg.mouseLeftHanded) apply({ mouseLeftHanded: next });
			}}
		>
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
				<MatIcon name="pan_tool" size={17} center />
			</box>
		</adw-switchrow>

		<adw-actionrow title="Acceleration Profile" subtitle="Adaptive curve or raw 1:1 tracking">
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
				<MatIcon name="timeline" size={17} center />
			</box>
			<box type="suffix" valign="center">
				<SegmentedControl
					label="Mouse Acceleration Profile"
					options={[
						{ id: 'adaptive', label: 'Adaptive', disabled: !cfg.writable },
						{ id: 'flat', label: 'Flat', disabled: !cfg.writable }
					]}
					value={cfg.mouseAccelProfile}
					onchange={(id: string) => {
						if (!cfg.writable) return;
						const next = id === 'flat' ? 'flat' : 'adaptive';
						if (next !== cfg.mouseAccelProfile) apply({ mouseAccelProfile: next });
					}}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Pointer Speed" subtitle="External mouse tracking sensitivity">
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
				<MatIcon name="speed" size={17} center />
			</box>
			<box type="suffix" spacing={10} valign="center" width-request={220}>
				<box hexpand valign="center">
					<Slider
						value={msSpeedShown}
						min={-1}
						max={1}
						step={0.05}
						wheelStep={0.1}
						size="sm"
						disabled={!cfg.writable}
						label="Mouse Pointer Speed"
						valueText={formatSpeed(msSpeedShown)}
						oninput={(v: number) => {
							sliderPreview = { ...sliderPreview, mouseSpeed: v };
							apply({ mouseSpeed: v }, true);
						}}
						onchange={(v: number) => {
							sliderPreview = { ...sliderPreview, mouseSpeed: v };
							apply({ mouseSpeed: v });
						}}
					/>
				</box>
				<label
					label={formatSpeed(msSpeedShown)}
					class="m3-pref-value"
					hexpand={false}
					valign="center"
					xalign={0.5}
				/>
			</box>
		</adw-actionrow>
	</adw-preferencesgroup>

	<adw-preferencesgroup
		title="Keyboard & Layouts"
		description="XKB input layouts, variant, numlock, repeat delay, and repeat rate"
	>
		<adw-actionrow
			title="Keyboard Layouts (XKB)"
			subtitle="Comma-separated layout codes (e.g. us,eg or us,de,fr)"
		>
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
				<MatIcon name="language" size={17} center />
			</box>
			<box type="suffix" spacing={6} valign="center">
				<entry
					class="m3-entry"
					text={layoutDraft}
					placeholder-text="us,eg"
					width-chars={14}
					sensitive={cfg.writable}
					aria-label="Keyboard Layouts (XKB)"
					oninput={(val: unknown) => {
						const t = String(val ?? '');
						if (t !== layoutDraft) layoutDraft = t;
					}}
					onactivate={commitXkb}
				/>
				<button
					class={layoutDirty ? 'shell-btn primary' : 'shell-btn'}
					focusable
					aria-label="Apply keyboard layouts"
					sensitive={cfg.writable && (layoutDirty || variantDirty || optionsDirty)}
					onclick={commitXkb}
				>
					<label label="Apply" />
				</button>
			</box>
		</adw-actionrow>

		<adw-actionrow
			title="Layout Variant"
			subtitle="Optional XKB variant per layout (e.g. colemak, dvorak, nodeadkeys)"
		>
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
				<MatIcon name="keyboard_alt" size={17} center />
			</box>
			<box type="suffix" spacing={6} valign="center">
				<entry
					class="m3-entry"
					text={variantDraft}
					placeholder-text="Optional"
					width-chars={14}
					sensitive={cfg.writable}
					aria-label="Layout Variant"
					oninput={(val: unknown) => {
						const t = String(val ?? '');
						if (t !== variantDraft) variantDraft = t;
					}}
					onactivate={commitXkb}
				/>
				<button
					class={variantDirty ? 'shell-btn primary' : 'shell-btn'}
					focusable
					aria-label="Apply layout variant"
					sensitive={cfg.writable && (layoutDirty || variantDirty || optionsDirty)}
					onclick={commitXkb}
				>
					<label label="Apply" />
				</button>
			</box>
		</adw-actionrow>

		<adw-actionrow
			title="XKB Options"
			subtitle="Layout toggle & modifier options (e.g. grp:alt_shift_toggle)"
		>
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
				<MatIcon name="tune" size={17} center />
			</box>
			<box type="suffix" spacing={6} valign="center">
				<entry
					class="m3-entry"
					text={optionsDraft}
					placeholder-text="grp:alt_shift_toggle"
					width-chars={18}
					sensitive={cfg.writable}
					aria-label="XKB Options"
					oninput={(val: unknown) => {
						const t = String(val ?? '');
						if (t !== optionsDraft) optionsDraft = t;
					}}
					onactivate={commitXkb}
				/>
				<button
					class={optionsDirty ? 'shell-btn primary' : 'shell-btn'}
					focusable
					aria-label="Apply XKB options"
					sensitive={cfg.writable && (layoutDirty || variantDirty || optionsDirty)}
					onclick={commitXkb}
				>
					<label label="Apply" />
				</button>
			</box>
		</adw-actionrow>

		<adw-switchrow
			title="Enable NumLock on Startup"
			subtitle="Activate the numeric keypad automatically when starting the session"
			active={cfg.numlock}
			sensitive={cfg.writable}
			onchange={(next: boolean) => {
				if (next !== cfg.numlock) apply({ numlock: next });
			}}
		>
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
				<MatIcon name="pin" size={17} center />
			</box>
		</adw-switchrow>

		<adw-actionrow title="Repeat Delay" subtitle="Milliseconds before holding a key starts repeating">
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
				<MatIcon name="hourglass_top" size={17} center />
			</box>
			<box type="suffix" spacing={10} valign="center" width-request={220}>
				<box hexpand valign="center">
					<Slider
						value={delayShown}
						min={150}
						max={1000}
						step={25}
						wheelStep={50}
						size="sm"
						disabled={!cfg.writable}
						label="Keyboard Repeat Delay"
						valueText={`${Math.round(delayShown)} ms`}
						oninput={(v: number) => {
							const rounded = Math.round(v);
							sliderPreview = { ...sliderPreview, repeatDelay: rounded };
							apply({ repeatDelay: rounded }, true);
						}}
						onchange={(v: number) => {
							const rounded = Math.round(v);
							sliderPreview = { ...sliderPreview, repeatDelay: rounded };
							apply({ repeatDelay: rounded });
						}}
					/>
				</box>
				<label
					label={`${Math.round(delayShown)} ms`}
					class="m3-pref-value"
					hexpand={false}
					valign="center"
					xalign={0.5}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Repeat Rate" subtitle="Characters repeated per second while held">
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
				<MatIcon name="fast_forward" size={17} center />
			</box>
			<box type="suffix" spacing={10} valign="center" width-request={220}>
				<box hexpand valign="center">
					<Slider
						value={rateShown}
						min={10}
						max={100}
						step={5}
						wheelStep={5}
						size="sm"
						disabled={!cfg.writable}
						label="Keyboard Repeat Rate"
						valueText={`${Math.round(rateShown)} /s`}
						oninput={(v: number) => {
							const rounded = Math.round(v);
							sliderPreview = { ...sliderPreview, repeatRate: rounded };
							apply({ repeatRate: rounded }, true);
						}}
						onchange={(v: number) => {
							const rounded = Math.round(v);
							sliderPreview = { ...sliderPreview, repeatRate: rounded };
							apply({ repeatRate: rounded });
						}}
					/>
				</box>
				<label
					label={`${Math.round(rateShown)} /s`}
					class="m3-pref-value"
					hexpand={false}
					valign="center"
					xalign={0.5}
				/>
			</box>
		</adw-actionrow>
	</adw-preferencesgroup>
</box>
