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
	import MatIcon from './Icon.svelte';
	import Slider from './Slider.svelte';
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
	const largeTargets = $derived(Boolean(current.largeTargets));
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
			largeTargets ||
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

	function setHighContrast(next: boolean) {
		if (next === highContrast) return;
		getGioHighContrast().current = next;
		commitState({ highContrast: next }, `High contrast ${next ? 'enabled' : 'disabled'}`);
	}

	function setReduceTransparency(next: boolean) {
		if (next === reduceTransparency) return;
		getGioReducedTransparency().current = next;
		commitState(
			{ reduceTransparency: next },
			`Reduce transparency ${next ? 'enabled' : 'disabled'}`
		);
	}

	function setReduceMotion(next: boolean) {
		if (next === reduceMotion) return;
		draftAnimSpeed = null;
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

	function setDiffNoColor(next: boolean) {
		if (next === diffNoColor) return;
		commitState(
			{ diffNoColor: next },
			`Differentiate without color ${next ? 'enabled' : 'disabled'}`
		);
	}

	function setLargeTargets(next: boolean) {
		if (next === largeTargets) return;
		commitState(
			{ largeTargets: next },
			`Large touch targets ${next ? 'enabled' : 'disabled'}`
		);
	}

	function setScreenReader(next: boolean, switchWidget?: any) {
		if (next === screenReader) return;
		const desktopIsGnome = isGnomeDesktop();

		if (next && !desktopIsGnome) {
			const probe = findOrcaBinary();
			if (probe.supported) {
				orcaInstalled = Boolean(probe.path);
				if (!probe.path) {
					queueMicrotask(() => switchWidget?.set_active?.(screenReader));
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

	async function setMonoAudio(next: boolean, switchWidget?: any) {
		if (!hasMonoAudio || next === isMonoAudio) return;
		try {
			if (onToggleMonoAudio) {
				await onToggleMonoAudio(next);
			} else if (audio?.setMonoAudio) {
				await audio.setMonoAudio(next);
			}
			announce(panelWidget, `Mono audio ${next ? 'enabled' : 'disabled'}`, 'medium');
		} catch {
			queueMicrotask(() => switchWidget?.set_active?.(isMonoAudio));
			announce(panelWidget, 'Could not toggle mono audio', 'high');
		}
	}

	async function setOsk(next: boolean, switchWidget?: any) {
		if (!inputMode || next === oskVisible) return;
		try {
			if (typeof inputMode.setOskVisible === 'function') {
				await inputMode.setOskVisible(next);
			} else {
				await inputMode.toggleOsk?.();
			}
			announce(
				panelWidget,
				`On-screen keyboard ${next ? 'shown' : 'hidden'}`,
				'medium'
			);
		} catch {
			queueMicrotask(() => switchWidget?.set_active?.(oskVisible));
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
				largeTargets: false,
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

{#snippet resetAction()}
	<button
		class="shell-chip sm"
		focusable
		aria-label="Reset accessibility settings to defaults"
		tooltip="Reset visual settings"
		onclick={resetDefaults}
	>
		Reset
	</button>
{/snippet}

{#snippet a11ySwitchRow(
	icon: string,
	title: string,
	subtitle: string,
	active: boolean,
	ariaLabel: string,
	onSet: (next: boolean, switchWidget: any) => void
)}
	<box class="shell-row a11y-toggle-row" spacing={10} valign="center" hexpand>
		<MatIcon name={icon} size={17} class={active ? 'shell-primary-icon' : 'shell-muted'} />
		<box orientation="vertical" spacing={1} hexpand valign="center">
			<label xalign={0} class="a11y-row-title">{title}</label>
			{#if subtitle}
				<label xalign={0} class="shell-pop-sub" wrap>{subtitle}</label>
			{/if}
		</box>
		<switch
			{active}
			focusable
			valign="center"
			aria-label={ariaLabel}
			onstate-set={(w: any, next: boolean) => {
				if (next !== active) onSet(next, w);
				return false;
			}}
		/>
	</box>
{/snippet}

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
			actions={hasAnyCustom ? resetAction : undefined}
		/>
	{/if}

	<!-- Toggle Controls -->
	<box class="shell-card compact" orientation="vertical" spacing={compact ? 2 : 4}>
		{@render a11ySwitchRow(
			'contrast',
			'High Contrast',
			compact ? '' : 'AAA opaque surfaces & 2px borders',
			highContrast,
			'High Contrast, AAA opaque surfaces and 2px borders',
			(next) => setHighContrast(next)
		)}

		{@render a11ySwitchRow(
			'opacity',
			'Reduce Transparency',
			compact ? '' : 'Solid backdrops instead of frosted glass',
			reduceTransparency,
			'Reduce Transparency, solid backdrops instead of frosted glass',
			(next) => setReduceTransparency(next)
		)}

		{@render a11ySwitchRow(
			'motion_photos_off',
			'Reduce Motion',
			compact ? '' : 'Disable spring physics & animated waves',
			reduceMotion,
			'Reduce Motion, disable spring physics and animated waves',
			(next) => setReduceMotion(next)
		)}

		{@render a11ySwitchRow(
			'shapes',
			'Differentiate Without Color',
			compact ? '' : 'Distinct borders & markers for status cues',
			diffNoColor,
			'Differentiate Without Color, distinct borders and markers for status cues',
			(next) => setDiffNoColor(next)
		)}

		{@render a11ySwitchRow(
			'touch_app',
			'Large Touch Targets',
			compact ? '' : 'Bigger buttons, pills & touch spacing (tablet mode)',
			largeTargets,
			'Large Touch Targets, bigger buttons, pills, and touch spacing',
			(next) => setLargeTargets(next)
		)}

		{#if hasMonoAudio}
			{@render a11ySwitchRow(
				'hearing',
				'Mono Audio',
				compact ? '' : 'Combine left & right channels into mono',
				isMonoAudio,
				'Mono Audio, combine left and right channels into mono',
				(next, w) => void setMonoAudio(next, w)
			)}
		{/if}

		{@render a11ySwitchRow(
			'record_voice_over',
			'Screen Reader (Orca)',
			!orcaInstalled
				? 'orca not installed'
				: compact
					? ''
					: 'Spoken AT-SPI2 feedback & announcements',
			screenReader,
			orcaInstalled
				? 'Screen Reader (Orca), spoken AT-SPI2 feedback and announcements'
				: 'Screen Reader (Orca), orca not installed',
			(next, w) => setScreenReader(next, w)
		)}

		{#if hasOsk}
			{@render a11ySwitchRow(
				'keyboard',
				'On-Screen Keyboard',
				!compact && inputMode?.oskBackend ? `Backend: ${inputMode.oskBackend}` : '',
				oskVisible,
				inputMode?.oskBackend
					? `On-Screen Keyboard, backend ${inputMode.oskBackend}`
					: 'On-Screen Keyboard',
				(next, w) => void setOsk(next, w)
			)}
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
			<Slider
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
			<Slider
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

	.a11y-toggle-row {
		padding: 5px 8px;
	}
</style>
