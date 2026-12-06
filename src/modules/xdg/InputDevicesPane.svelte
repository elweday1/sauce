<script lang="ts">
	/**
	 * Compositor-Agnostic Mouse, Touchpad & Keyboard Settings (`src/modules/xdg/InputDevicesPane.svelte`).
	 *
	 * ZERO compositor-specific knowledge:
	 * - Subscribes to retained `compositor:input` on the event bus (supplied by whichever compositor
	 *   module is active — Niri, Hyprland, Sway, etc.).
	 * - Emits `compositor:set-input` patches and mirrors to `org.gnome.desktop.peripherals.*` GSettings.
	 */
	import { onDestroy } from 'svelte';
	import type { ModuleContext } from '#host';
	import { settings } from '#sys/desktop';
	import { createRetainedValue, MatIcon, Slider, SegmentedControl } from '#ui';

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

	const FALLBACK_INPUT: CompositorInputState = {
		backend: 'gsettings',
		writable: true,
		tapToClick: true,
		touchpadNaturalScroll: true,
		disableWhileTyping: true,
		touchpadLeftHanded: false,
		touchpadSpeed: 0,
		touchpadAccelProfile: 'adaptive',
		mouseNaturalScroll: false,
		mouseLeftHanded: false,
		mouseSpeed: 0,
		mouseAccelProfile: 'adaptive',
		repeatDelay: 250,
		repeatRate: 50,
		numlock: false,
		xkbLayout: 'us',
		xkbVariant: '',
		xkbOptions: ''
	};

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	const inputStore = $derived(
		createRetainedValue<CompositorInputState>(ctx ?? null, 'compositor:input', FALLBACK_INPUT)
	);
	const cfg = $derived(inputStore.value);
	const xkbLayout = $derived(cfg.xkbLayout ?? 'us');
	const xkbOptions = $derived(cfg.xkbOptions ?? '');

	let layoutDraft = $derived(xkbLayout);
	let optionsDraft = $derived(xkbOptions);
	let saveTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingPatch: Partial<CompositorInputState> = {};

	$effect(() => {
		const store = inputStore;
		return () => store.dispose();
	});

	onDestroy(() => {
		if (saveTimer) {
			clearTimeout(saveTimer);
			saveTimer = null;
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
			if (patch.mouseNaturalScroll !== undefined) {
				settings.set('org.gnome.desktop.peripherals.mouse', 'natural-scroll', patch.mouseNaturalScroll);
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
		} catch {
			// GSettings optional
		}
	}

	function flushPending(): void {
		const patch = pendingPatch;
		pendingPatch = {};
		if (Object.keys(patch).length === 0) return;
		ctx?.emit('compositor:set-input', patch);
		mirrorGSettings(patch);
	}

	function apply(patch: Partial<CompositorInputState>, debounce = false): void {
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
		const nextLayout = layoutDraft.trim() || 'us';
		const nextOpts = optionsDraft.trim();
		if (nextLayout !== cfg.xkbLayout || nextOpts !== cfg.xkbOptions) {
			apply({ xkbLayout: nextLayout, xkbOptions: nextOpts });
		}
	}

	function formatSpeed(v: number): string {
		const pct = Math.round(((v + 1) / 2) * 100);
		return `${pct}%`;
	}
</script>

<box orientation="vertical" spacing={18} hexpand={true}>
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
						value={cfg.touchpadSpeed}
						min={-1}
						max={1}
						step={0.05}
						wheelStep={0.1}
						size="sm"
						disabled={!cfg.writable}
						label="Touchpad Pointer Speed"
						valueText={formatSpeed(cfg.touchpadSpeed)}
						oninput={(v: number) => apply({ touchpadSpeed: v }, true)}
						onchange={(v: number) => apply({ touchpadSpeed: v })}
					/>
				</box>
				<label
					label={formatSpeed(cfg.touchpadSpeed)}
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
						value={cfg.mouseSpeed}
						min={-1}
						max={1}
						step={0.05}
						wheelStep={0.1}
						size="sm"
						disabled={!cfg.writable}
						label="Mouse Pointer Speed"
						valueText={formatSpeed(cfg.mouseSpeed)}
						oninput={(v: number) => apply({ mouseSpeed: v }, true)}
						onchange={(v: number) => apply({ mouseSpeed: v })}
					/>
				</box>
				<label
					label={formatSpeed(cfg.mouseSpeed)}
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
		description="XKB input layouts, repeat delay, and repeat rate"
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
					onchanged={(w: any) => {
						const t = String(w?.get_text?.() ?? w?.text ?? '');
						if (t !== layoutDraft) layoutDraft = t;
					}}
					onactivate={commitXkb}
				/>
				<button
					class="m3-seg-btn"
					focusable
					sensitive={cfg.writable && layoutDraft.trim() !== cfg.xkbLayout}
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
					onchanged={(w: any) => {
						const t = String(w?.get_text?.() ?? w?.text ?? '');
						if (t !== optionsDraft) optionsDraft = t;
					}}
					onactivate={commitXkb}
				/>
				<button
					class="m3-seg-btn"
					focusable
					sensitive={cfg.writable && optionsDraft.trim() !== cfg.xkbOptions}
					onclick={commitXkb}
				>
					<label label="Apply" />
				</button>
			</box>
		</adw-actionrow>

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
						value={cfg.repeatDelay}
						min={150}
						max={1000}
						step={25}
						wheelStep={50}
						size="sm"
						disabled={!cfg.writable}
						label="Keyboard Repeat Delay"
						valueText={`${cfg.repeatDelay} ms`}
						oninput={(v: number) => apply({ repeatDelay: Math.round(v) }, true)}
						onchange={(v: number) => apply({ repeatDelay: Math.round(v) })}
					/>
				</box>
				<label
					label={`${cfg.repeatDelay} ms`}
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
						value={cfg.repeatRate}
						min={10}
						max={100}
						step={5}
						wheelStep={5}
						size="sm"
						disabled={!cfg.writable}
						label="Keyboard Repeat Rate"
						valueText={`${cfg.repeatRate} /s`}
						oninput={(v: number) => apply({ repeatRate: Math.round(v) }, true)}
						onchange={(v: number) => apply({ repeatRate: Math.round(v) })}
					/>
				</box>
				<label
					label={`${cfg.repeatRate} /s`}
					class="m3-pref-value"
					hexpand={false}
					valign="center"
					xalign={0.5}
				/>
			</box>
		</adw-actionrow>
	</adw-preferencesgroup>
</box>
