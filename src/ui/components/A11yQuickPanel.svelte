<script module lang="ts">
	import { desktopStyle, execAsync, getGI } from '#gtk';
	import {
		applyA11yGlobally,
		applyA11yToWindow,
		applyPersistedA11yOnStartup,
		getA11yStore,
		getGioHighContrast,
		getGioReducedTransparency,
		getGioScreenReader,
		getGioTextScale,
		hasCustomA11yVisualOverrides,
		setA11yBaseFontSize
	} from '../lib/a11y-state.ts';
	import type { A11ySettingsState } from '../lib/types.ts';

	/** Structural interface for an optional mono-audio controller passed to `A11yQuickPanel`. */
	export interface MonoAudioControllerLike {
		readonly monoAudio: boolean;
		setMonoAudio?(enabled: boolean): Promise<void> | void;
	}

	const SIGTERM = 15;
	let lastNonZeroAnimSpeed = 1.0;
	let managedOrcaProc: any = null;

	function isGnomeDesktop(): boolean {
		const GLib = getGI('GLib', '2.0');
		const proc = (globalThis as Record<string, any>).process;
		const raw =
			GLib?.getenv?.('XDG_CURRENT_DESKTOP') ??
			GLib?.getenv?.('XDG_SESSION_DESKTOP') ??
			proc?.env?.XDG_CURRENT_DESKTOP ??
			proc?.env?.XDG_SESSION_DESKTOP ??
			'';
		return String(raw)
			.split(':')
			.some((token) => token.trim().toLowerCase() === 'gnome');
	}

	function findOrcaBinary(): { supported: boolean; path: string | null } {
		const GLib = getGI('GLib', '2.0');
		if (typeof GLib?.find_program_in_path !== 'function') {
			return { supported: false, path: null };
		}
		try {
			const found = GLib.find_program_in_path('orca');
			return {
				supported: true,
				path: typeof found === 'string' && found.trim() ? found.trim() : null
			};
		} catch {
			return { supported: true, path: null };
		}
	}

	function getCurrentUid(): number | null {
		const Gio = getGI('Gio', '2.0');
		try {
			const cred = Gio?.Credentials ? new Gio.Credentials() : null;
			const uid = cred?.get_unix_user?.();
			if (typeof uid === 'number' && uid >= 0) return uid;
		} catch {
			// fall through
		}
		const proc = (globalThis as Record<string, any>).process;
		if (typeof proc?.getuid === 'function') {
			return proc.getuid();
		}
		return null;
	}

	function spawnOrcaDetached(orcaBin: string): boolean {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.SubprocessLauncher) return false;
		try {
			if (
				managedOrcaProc &&
				!managedOrcaProc.get_if_exited?.() &&
				!managedOrcaProc.get_if_signaled?.()
			) {
				return true;
			}
			const flags =
				(Gio.SubprocessFlags?.STDOUT_SILENCE ?? 0) |
				(Gio.SubprocessFlags?.STDERR_SILENCE ?? 0);
			const launcher = new Gio.SubprocessLauncher({ flags });
			const curPreload = GLib?.getenv?.('LD_PRELOAD');
			if (
				typeof curPreload === 'string' &&
				(curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))
			) {
				const filtered = curPreload
					.split(/[:\s]+/)
					.filter(
						(entry) =>
							entry && !entry.includes('libwayland_blur') && !entry.includes('libgtk4-layer-shell')
					);
				if (filtered.length === 0) launcher.unsetenv('LD_PRELOAD');
				else launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
			}
			const proc = launcher.spawnv([orcaBin]);
			managedOrcaProc = proc;
			proc.wait_async?.(null, () => {
				if (managedOrcaProc === proc) managedOrcaProc = null;
			});
			return true;
		} catch {
			return false;
		}
	}

	function stopUserOrca(): void {
		const proc = managedOrcaProc;
		managedOrcaProc = null;
		if (proc) {
			try {
				proc.send_signal?.(SIGTERM);
			} catch {
				try {
					proc.force_exit?.();
				} catch {
					// ignore
				}
			}
		}
		const uid = getCurrentUid();
		if (uid !== null) {
			void execAsync(['pkill', '-u', String(uid), '-x', 'orca']).catch(() => {});
		}
	}

	export { applyA11yToWindow, applyPersistedA11yOnStartup, setA11yBaseFontSize };
</script>

<script lang="ts">
	/**
	 * Reusable macOS / GNOME-style Accessibility Quick Panel (`src/ui/A11yQuickPanel.svelte`).
	 *
	 * Drop-in accessible panel usable in Bar popovers, Control Center, LockScreen, AND Greeter:
	 * - Toggles: High Contrast (AAA `.high-contrast`), Reduce Transparency (`.reduce-transparency`),
	 *   Reduce Motion (`.reduce-motion`), Differentiate Without Color (`.diff-no-color`),
	 *   Mono Audio (when `audio` or `monoAudio`+`onToggleMonoAudio` is provided),
	 *   Screen Reader (Orca — GSettings + direct detached spawn/stop on non-GNOME compositors),
	 *   and On-Screen Keyboard (when `inputMode: OskControllerLike` is available).
	 * - Sliders: Text Size scale (`1.0x–2.0x`) and Animation Speed (`0.0x–2.0x`).
	 * - Announces every change immediately to Orca / AT-SPI2 via `announce(widget, ...)`.
	 */
	import { announce, setup } from '#gtk';
	import type { OskControllerLike } from '../lib/types.ts';
	import MatIcon from './MatIcon.svelte';
	import MaterialSlider from './MaterialSlider.svelte';
	import PopoverHeader from './PopoverHeader.svelte';

	let {
		inputMode = null,
		audio = null,
		monoAudio,
		onToggleMonoAudio,
		compact = false,
		showHeader = true,
		showBack = false,
		targetWindows,
		onback,
		onchange
	}: {
		inputMode?: OskControllerLike | null;
		audio?: MonoAudioControllerLike | null;
		monoAudio?: boolean;
		onToggleMonoAudio?: (next: boolean) => Promise<void> | void;
		compact?: boolean;
		showHeader?: boolean;
		showBack?: boolean;
		targetWindows?: readonly any[];
		onback?: () => void;
		onchange?: (state: A11ySettingsState) => void;
	} = $props();

	let panelWidget: any = null;
	let draftTextScale = $state<number | null>(null);
	let draftAnimSpeed = $state<number | null>(null);
	let orcaInstalled = $state(true);
	let sliderApplyTimer: ReturnType<typeof setTimeout> | null = null;
	let sliderAnnounceTimer: ReturnType<typeof setTimeout> | null = null;

	const a11yStore = getA11yStore();
	const current = $derived(a11yStore.current);
	const highContrast = $derived(current.highContrast || desktopStyle.highContrast);
	const reduceTransparency = $derived(current.reduceTransparency);
	const reduceMotion = $derived(
		draftAnimSpeed !== null
			? draftAnimSpeed <= 0
			: current.reduceMotion || current.animationSpeed <= 0
	);
	const diffNoColor = $derived(current.diffNoColor);
	const screenReader = $derived(current.screenReader || desktopStyle.screenReaderEnabled);
	const textScale = $derived(
		draftTextScale !== null ? draftTextScale : Math.max(1.0, Math.min(2.0, current.textScale))
	);
	const animationSpeed = $derived(
		draftAnimSpeed !== null
			? draftAnimSpeed
			: current.reduceMotion
				? 0.0
				: Math.max(0.0, Math.min(2.0, current.animationSpeed))
	);
	const hasOsk = $derived(Boolean(inputMode && inputMode.oskAvailable));
	const oskVisible = $derived(Boolean(inputMode?.oskVisible));
	const hasMonoAudio = $derived(
		Boolean((audio && typeof audio.setMonoAudio === 'function') || typeof onToggleMonoAudio === 'function')
	);
	const isMonoAudio = $derived(
		monoAudio !== undefined ? Boolean(monoAudio) : Boolean(audio?.monoAudio)
	);
	const hasAnyCustom = $derived(
		highContrast ||
			reduceTransparency ||
			reduceMotion ||
			diffNoColor ||
			Math.abs(textScale - 1.0) > 0.01 ||
			Math.abs(animationSpeed - 1.0) > 0.01
	);

	function clearSliderTimers(): void {
		if (sliderApplyTimer !== null) {
			clearTimeout(sliderApplyTimer);
			sliderApplyTimer = null;
		}
		if (sliderAnnounceTimer !== null) {
			clearTimeout(sliderAnnounceTimer);
			sliderAnnounceTimer = null;
		}
	}

	function commitState(patch: Partial<A11ySettingsState>, announcement?: string) {
		const next: A11ySettingsState = {
			...a11yStore.current,
			...patch
		};
		a11yStore.set(next);
		applyA11yGlobally(next, targetWindows);
		onchange?.(next);
		if (announcement) {
			announce(panelWidget, announcement, 'medium');
		}
	}

	function toggleHighContrast() {
		const next = !highContrast;
		getGioHighContrast().current = next;
		commitState({ highContrast: next }, `High contrast ${next ? 'enabled' : 'disabled'}`);
	}

	function toggleReduceTransparency() {
		const next = !reduceTransparency;
		getGioReducedTransparency().current = next;
		commitState(
			{ reduceTransparency: next },
			`Reduce transparency ${next ? 'enabled' : 'disabled'}`
		);
	}

	function toggleReduceMotion() {
		draftAnimSpeed = null;
		const next = !reduceMotion;
		if (next) {
			if (animationSpeed > 0) lastNonZeroAnimSpeed = animationSpeed;
			commitState(
				{ reduceMotion: true, animationSpeed: 0 },
				'Reduce motion enabled'
			);
		} else {
			const restored = lastNonZeroAnimSpeed > 0 ? lastNonZeroAnimSpeed : 1.0;
			commitState(
				{ reduceMotion: false, animationSpeed: restored },
				`Reduce motion disabled, animation speed ${restored.toFixed(1)} times`
			);
		}
	}

	function toggleDiffNoColor() {
		const next = !diffNoColor;
		commitState(
			{ diffNoColor: next },
			`Differentiate without color ${next ? 'enabled' : 'disabled'}`
		);
	}

	function toggleScreenReader() {
		const next = !screenReader;
		const desktopIsGnome = isGnomeDesktop();

		if (next && !desktopIsGnome) {
			const probe = findOrcaBinary();
			if (probe.supported) {
				orcaInstalled = Boolean(probe.path);
				if (!probe.path) {
					announce(panelWidget, 'Screen reader unavailable, orca not installed', 'high');
					return;
				}
				spawnOrcaDetached(probe.path);
			}
		} else if (!next && !desktopIsGnome) {
			stopUserOrca();
		}

		getGioScreenReader().current = next;
		commitState({ screenReader: next }, `Screen reader ${next ? 'enabled' : 'disabled'}`);
	}

	async function toggleMonoAudio() {
		if (!hasMonoAudio) return;
		const next = !isMonoAudio;
		try {
			if (onToggleMonoAudio) {
				await onToggleMonoAudio(next);
			} else if (audio?.setMonoAudio) {
				await audio.setMonoAudio(next);
			}
			announce(panelWidget, `Mono audio ${next ? 'enabled' : 'disabled'}`, 'medium');
		} catch {
			announce(panelWidget, 'Could not toggle mono audio', 'high');
		}
	}

	async function toggleOsk() {
		if (!inputMode) return;
		const willShow = !inputMode.oskVisible;
		try {
			await inputMode.toggleOsk?.();
			announce(
				panelWidget,
				`On-screen keyboard ${willShow ? 'shown' : 'hidden'}`,
				'medium'
			);
		} catch {
			announce(panelWidget, 'Could not toggle on-screen keyboard', 'high');
		}
	}

	function scheduleDebouncedSliderCommit(
		applyFn: () => void,
		announcement: string,
		immediate = false
	): void {
		clearSliderTimers();
		if (immediate) {
			applyFn();
			announce(panelWidget, announcement, 'medium');
			return;
		}
		sliderApplyTimer = setTimeout(() => {
			sliderApplyTimer = null;
			applyFn();
		}, 120);
		sliderAnnounceTimer = setTimeout(() => {
			sliderAnnounceTimer = null;
			announce(panelWidget, announcement, 'medium');
		}, 260);
	}

	function setTextScale(val: number, immediate = false) {
		const clamped = Number(Math.max(1.0, Math.min(2.0, val)).toFixed(1));
		draftTextScale = clamped;
		scheduleDebouncedSliderCommit(
			() => {
				draftTextScale = null;
				getGioTextScale().current = clamped;
				commitState({ textScale: clamped });
			},
			`Text size set to ${Math.round(clamped * 100)} percent`,
			immediate
		);
	}

	function setAnimationSpeed(val: number, immediate = false) {
		const clamped = Number(Math.max(0.0, Math.min(2.0, val)).toFixed(1));
		draftAnimSpeed = clamped;
		if (clamped > 0) lastNonZeroAnimSpeed = clamped;
		const isZero = clamped <= 0;
		scheduleDebouncedSliderCommit(
			() => {
				draftAnimSpeed = null;
				commitState({ animationSpeed: clamped, reduceMotion: isZero });
			},
			isZero
				? 'Animations disabled, reduce motion enabled'
				: `Animation speed set to ${clamped.toFixed(1)} times`,
			immediate
		);
	}

	function resetDefaults() {
		clearSliderTimers();
		draftTextScale = null;
		draftAnimSpeed = null;
		getGioHighContrast().current = false;
		getGioReducedTransparency().current = false;
		getGioTextScale().current = 1.0;
		lastNonZeroAnimSpeed = 1.0;
		commitState(
			{
				highContrast: false,
				reduceTransparency: false,
				reduceMotion: false,
				diffNoColor: false,
				textScale: 1.0,
				animationSpeed: 1.0
			},
			'Accessibility visual settings reset to defaults'
		);
	}

	const attachPanel = setup((widget: any) => {
		panelWidget = widget;
		const probe = findOrcaBinary();
		if (probe.supported) {
			orcaInstalled = Boolean(probe.path);
		}
		if (hasCustomA11yVisualOverrides(a11yStore.current)) {
			applyA11yGlobally(a11yStore.current, targetWindows);
		}
		return () => {
			clearSliderTimers();
			if (panelWidget === widget) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="a11y-quick-panel"
	class:compact
	orientation="vertical"
	spacing={compact ? 8 : 10}
	accessible-role="region"
	aria-label="Accessibility quick settings"
>
	{#if showHeader}
		<PopoverHeader
			title="Accessibility"
			subtitle="Vision, motion & assistive tools"
			icon="accessibility_new"
			{showBack}
			{onback}
		>
			{#snippet actions()}
				{#if hasAnyCustom}
					<button
						class="shell-chip sm"
						focusable
						aria-label="Reset accessibility settings to defaults"
						tooltip="Reset visual settings"
						onclick={resetDefaults}
					>
						Reset
					</button>
				{/if}
			{/snippet}
		</PopoverHeader>
	{/if}

	<!-- Toggle Controls -->
	<box class="shell-card compact" orientation="vertical" spacing={4}>
		<button
			class="shell-list-btn a11y-toggle-row"
			class:selected={highContrast}
			focusable
			aria-pressed={highContrast}
			aria-label={`High Contrast, WCAG AAA borders and colors, currently ${highContrast ? 'on' : 'off'}`}
			onclick={toggleHighContrast}
		>
			<box hexpand spacing={10} valign="center">
				<MatIcon name="contrast" size={17} class={highContrast ? 'shell-primary-icon' : 'shell-muted'} />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="a11y-row-title">High Contrast</label>
					{#if !compact}
						<label xalign={0} class="shell-pop-sub">AAA opaque surfaces & 2px borders</label>
					{/if}
				</box>
				<label class="shell-badge" class:accent={highContrast}>{highContrast ? 'ON' : 'OFF'}</label>
			</box>
		</button>

		<button
			class="shell-list-btn a11y-toggle-row"
			class:selected={reduceTransparency}
			focusable
			aria-pressed={reduceTransparency}
			aria-label={`Reduce Transparency, solid opaque surfaces, currently ${reduceTransparency ? 'on' : 'off'}`}
			onclick={toggleReduceTransparency}
		>
			<box hexpand spacing={10} valign="center">
				<MatIcon name="opacity" size={17} class={reduceTransparency ? 'shell-primary-icon' : 'shell-muted'} />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="a11y-row-title">Reduce Transparency</label>
					{#if !compact}
						<label xalign={0} class="shell-pop-sub">Solid backdrops instead of frosted glass</label>
					{/if}
				</box>
				<label class="shell-badge" class:accent={reduceTransparency}>{reduceTransparency ? 'ON' : 'OFF'}</label>
			</box>
		</button>

		<button
			class="shell-list-btn a11y-toggle-row"
			class:selected={reduceMotion}
			focusable
			aria-pressed={reduceMotion}
			aria-label={`Reduce Motion, disable springs and transitions, currently ${reduceMotion ? 'on' : 'off'}`}
			onclick={toggleReduceMotion}
		>
			<box hexpand spacing={10} valign="center">
				<MatIcon name="motion_photos_off" size={17} class={reduceMotion ? 'shell-primary-icon' : 'shell-muted'} />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="a11y-row-title">Reduce Motion</label>
					{#if !compact}
						<label xalign={0} class="shell-pop-sub">Disable spring physics & animated waves</label>
					{/if}
				</box>
				<label class="shell-badge" class:accent={reduceMotion}>{reduceMotion ? 'ON' : 'OFF'}</label>
			</box>
		</button>

		<button
			class="shell-list-btn a11y-toggle-row"
			class:selected={diffNoColor}
			focusable
			aria-pressed={diffNoColor}
			aria-label={`Differentiate Without Color, add shape and border cues, currently ${diffNoColor ? 'on' : 'off'}`}
			onclick={toggleDiffNoColor}
		>
			<box hexpand spacing={10} valign="center">
				<MatIcon name="shapes" size={17} class={diffNoColor ? 'shell-primary-icon' : 'shell-muted'} />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="a11y-row-title">Differentiate Without Color</label>
					{#if !compact}
						<label xalign={0} class="shell-pop-sub">Distinct borders & markers for status cues</label>
					{/if}
				</box>
				<label class="shell-badge" class:accent={diffNoColor}>{diffNoColor ? 'ON' : 'OFF'}</label>
			</box>
		</button>

		{#if hasMonoAudio}
			<button
				class="shell-list-btn a11y-toggle-row"
				class:selected={isMonoAudio}
				focusable
				aria-pressed={isMonoAudio}
				aria-label={`Mono Audio, combine stereo channels into one, currently ${isMonoAudio ? 'on' : 'off'}`}
				onclick={() => void toggleMonoAudio()}
			>
				<box hexpand spacing={10} valign="center">
					<MatIcon name="hearing" size={17} class={isMonoAudio ? 'shell-primary-icon' : 'shell-muted'} />
					<box orientation="vertical" spacing={1} hexpand valign="center">
						<label xalign={0} class="a11y-row-title">Mono Audio</label>
						{#if !compact}
							<label xalign={0} class="shell-pop-sub">Combine left &amp; right channels into mono</label>
						{/if}
					</box>
					<label class="shell-badge" class:accent={isMonoAudio}>{isMonoAudio ? 'ON' : 'OFF'}</label>
				</box>
			</button>
		{/if}

		<button
			class="shell-list-btn a11y-toggle-row"
			class:selected={screenReader}
			focusable
			aria-pressed={screenReader}
			aria-label={orcaInstalled
				? `Screen Reader Orca, currently ${screenReader ? 'on' : 'off'}`
				: 'Screen Reader Orca, orca not installed'}
			onclick={toggleScreenReader}
		>
			<box hexpand spacing={10} valign="center">
				<MatIcon name="record_voice_over" size={17} class={screenReader ? 'shell-primary-icon' : 'shell-muted'} />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="a11y-row-title">Screen Reader (Orca)</label>
					{#if !orcaInstalled}
						<label xalign={0} class="shell-pop-sub">orca not installed</label>
					{:else if !compact}
						<label xalign={0} class="shell-pop-sub">Spoken AT-SPI2 feedback & announcements</label>
					{/if}
				</box>
				<label class="shell-badge" class:accent={screenReader}>{screenReader ? 'ON' : 'OFF'}</label>
			</box>
		</button>

		{#if hasOsk}
			<button
				class="shell-list-btn a11y-toggle-row"
				class:selected={oskVisible}
				focusable
				aria-pressed={oskVisible}
				aria-label={`On-Screen Keyboard, currently ${oskVisible ? 'shown' : 'hidden'}`}
				onclick={() => void toggleOsk()}
			>
				<box hexpand spacing={10} valign="center">
					<MatIcon name="keyboard" size={17} class={oskVisible ? 'shell-primary-icon' : 'shell-muted'} />
					<box orientation="vertical" spacing={1} hexpand valign="center">
						<label xalign={0} class="a11y-row-title">On-Screen Keyboard</label>
						{#if !compact && inputMode?.oskBackend}
							<label xalign={0} class="shell-pop-sub">Backend: {inputMode.oskBackend}</label>
						{/if}
					</box>
					<label class="shell-badge" class:accent={oskVisible}>{oskVisible ? 'SHOWN' : 'HIDDEN'}</label>
				</box>
			</button>
		{/if}
	</box>

	<!-- Continuous Scale Sliders: Text Size (1.0x–2.0x) & Animation Speed (0.0x–2.0x) -->
	<box class="shell-card compact" orientation="vertical" spacing={10}>
		<box orientation="vertical" spacing={4}>
			<centerbox>
				<box type="start" spacing={6} valign="center">
					<MatIcon name="text_fields" size={15} class="shell-muted" />
					<label class="a11y-row-title">Text Size</label>
				</box>
				<label type="end" class="shell-pop-sub shell-num">{textScale.toFixed(1)}×</label>
			</centerbox>
			<MaterialSlider
				size="sm"
				label="Text size scale"
				valueText={`${textScale.toFixed(1)}x`}
				value={textScale}
				min={1.0}
				max={2.0}
				step={0.1}
				wheelStep={0.1}
				oninput={(v) => setTextScale(v, false)}
				onchange={(v) => setTextScale(v, true)}
			/>
		</box>

		<box orientation="vertical" spacing={4}>
			<centerbox>
				<box type="start" spacing={6} valign="center">
					<MatIcon name="speed" size={15} class="shell-muted" />
					<label class="a11y-row-title">Animation Speed</label>
				</box>
				<label type="end" class="shell-pop-sub shell-num">
					{animationSpeed <= 0 ? 'Off' : `${animationSpeed.toFixed(1)}×`}
				</label>
			</centerbox>
			<MaterialSlider
				size="sm"
				label="Animation speed scale"
				valueText={animationSpeed <= 0 ? 'Off' : `${animationSpeed.toFixed(1)}x`}
				value={animationSpeed}
				min={0.0}
				max={2.0}
				step={0.1}
				wheelStep={0.1}
				oninput={(v) => setAnimationSpeed(v, false)}
				onchange={(v) => setAnimationSpeed(v, true)}
			/>
		</box>
	</box>
</box>

<style>
	.a11y-quick-panel {
		min-width: 268px;
	}

	.a11y-quick-panel.compact {
		min-width: 236px;
	}

	.a11y-row-title {
		font-weight: 600;
		font-size: var(--shell-text-md);
		color: var(--shell-fg);
	}

	button.a11y-toggle-row {
		padding: 6px 8px;
	}
</style>
