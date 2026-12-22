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
		return String(raw).split(':').some((t) => t.trim().toLowerCase() === 'gnome');
	}

	function findOrcaBinary(): { supported: boolean; path: string | null } {
		const GLib = getGI('GLib', '2.0');
		if (typeof GLib?.find_program_in_path !== 'function') return { supported: false, path: null };
		try {
			const found = GLib.find_program_in_path('orca');
			return { supported: true, path: typeof found === 'string' && found.trim() ? found.trim() : null };
		} catch {
			return { supported: true, path: null };
		}
	}

	function getCurrentUid(): number | null {
		const Gio = getGI('Gio', '2.0');
		try {
			const uid = Gio?.Credentials ? new Gio.Credentials().get_unix_user?.() : null;
			if (typeof uid === 'number' && uid >= 0) return uid;
		} catch { /* fall through */ }
		const proc = (globalThis as Record<string, any>).process;
		return typeof proc?.getuid === 'function' ? proc.getuid() : null;
	}

	function spawnOrcaDetached(orcaBin: string): boolean {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.SubprocessLauncher) return false;
		try {
			if (managedOrcaProc && !managedOrcaProc.get_if_exited?.() && !managedOrcaProc.get_if_signaled?.()) {
				return true;
			}
			const flags = (Gio.SubprocessFlags?.STDOUT_SILENCE ?? 0) | (Gio.SubprocessFlags?.STDERR_SILENCE ?? 0);
			const launcher = new Gio.SubprocessLauncher({ flags });
			const curPreload = GLib?.getenv?.('LD_PRELOAD');
			if (typeof curPreload === 'string' && (curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))) {
				const filtered = curPreload.split(/[:\s]+/).filter((e) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell'));
				if (filtered.length === 0) launcher.unsetenv('LD_PRELOAD');
				else launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
			}
			const proc = launcher.spawnv([orcaBin]);
			managedOrcaProc = proc;
			proc.wait_async?.(null, () => { if (managedOrcaProc === proc) managedOrcaProc = null; });
			return true;
		} catch {
			return false;
		}
	}

	function stopUserOrca(): void {
		const proc = managedOrcaProc;
		managedOrcaProc = null;
		if (proc) {
			try { proc.send_signal?.(SIGTERM); } catch { try { proc.force_exit?.(); } catch { /* ignore */ } }
		}
		const uid = getCurrentUid();
		if (uid !== null) void execAsync(['pkill', '-u', String(uid), '-x', 'orca']).catch(() => {});
	}

	export { applyA11yToWindow, applyPersistedA11yOnStartup, setA11yBaseFontSize };
</script>

<script lang="ts">
	/**
	 * Reusable macOS / GNOME-style Accessibility Quick Panel (`src/ui/components/A11yQuickPanel.svelte`).
	 */
	import { announce, setup } from '#gtk';
	import type { OskControllerLike } from '../lib/types.ts';
	import MatIcon from './Icon.svelte';
	import PopoverHeader from './PopoverHeader.svelte';
	import Slider from './Slider.svelte';

	interface ToggleRow {
		readonly id: string;
		readonly icon: string;
		readonly title: string;
		readonly subtitle: string;
		readonly active: boolean;
		readonly ariaLabel: string;
		readonly onSet: (next: boolean, w: any) => void;
	}

	interface SliderRow {
		readonly id: string;
		readonly icon: string;
		readonly title: string;
		readonly ariaLabel: string;
		readonly value: number;
		readonly displayValue: string;
		readonly valueText: string;
		readonly min: number;
		readonly max: number;
		readonly onSet: (val: number, immediate: boolean) => void;
	}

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
		draftAnimSpeed !== null ? draftAnimSpeed <= 0 : current.reduceMotion || current.animationSpeed <= 0
	);
	const diffNoColor = $derived(current.diffNoColor);
	const largeTargets = $derived(Boolean(current.largeTargets));
	const screenReader = $derived(current.screenReader || desktopStyle.screenReaderEnabled);
	const textScale = $derived(draftTextScale ?? Math.max(1.0, Math.min(2.0, current.textScale)));
	const animationSpeed = $derived(
		draftAnimSpeed ?? (current.reduceMotion ? 0.0 : Math.max(0.0, Math.min(2.0, current.animationSpeed)))
	);
	const hasOsk = $derived(Boolean(inputMode?.oskAvailable));
	const oskVisible = $derived(Boolean(inputMode?.oskVisible));
	const hasMonoAudio = $derived(
		Boolean((audio && typeof audio.setMonoAudio === 'function') || typeof onToggleMonoAudio === 'function')
	);
	const isMonoAudio = $derived(monoAudio !== undefined ? Boolean(monoAudio) : Boolean(audio?.monoAudio));
	const hasAnyCustom = $derived(
		highContrast || reduceTransparency || reduceMotion || diffNoColor || largeTargets ||
			Math.abs(textScale - 1.0) > 0.01 || Math.abs(animationSpeed - 1.0) > 0.01
	);

	function clearSliderTimers(): void {
		if (sliderApplyTimer !== null) { clearTimeout(sliderApplyTimer); sliderApplyTimer = null; }
		if (sliderAnnounceTimer !== null) { clearTimeout(sliderAnnounceTimer); sliderAnnounceTimer = null; }
	}

	function commitState(patch: Partial<A11ySettingsState>, announcement?: string): void {
		const next: A11ySettingsState = { ...a11yStore.current, ...patch };
		a11yStore.set(next);
		applyA11yGlobally(next, targetWindows);
		onchange?.(next);
		if (announcement) announce(panelWidget, announcement, 'medium');
	}

	function toggleSetting(
		key: 'highContrast' | 'reduceTransparency' | 'diffNoColor' | 'largeTargets',
		prev: boolean,
		next: boolean,
		label: string,
		syncGio?: () => void
	): void {
		if (next === prev) return;
		syncGio?.();
		commitState({ [key]: next }, `${label} ${next ? 'enabled' : 'disabled'}`);
	}

	function setReduceMotion(next: boolean): void {
		if (next === reduceMotion) return;
		draftAnimSpeed = null;
		if (next) {
			if (animationSpeed > 0) lastNonZeroAnimSpeed = animationSpeed;
			commitState({ reduceMotion: true, animationSpeed: 0 }, 'Reduce motion enabled');
		} else {
			const restored = lastNonZeroAnimSpeed > 0 ? lastNonZeroAnimSpeed : 1.0;
			commitState({ reduceMotion: false, animationSpeed: restored }, `Reduce motion disabled, animation speed ${restored.toFixed(1)} times`);
		}
	}

	function setScreenReader(next: boolean, switchWidget?: any): void {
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

	async function runAsyncToggle(
		prev: boolean,
		next: boolean,
		w: any,
		fn: () => Promise<void> | void,
		ok: string,
		err: string
	): Promise<void> {
		if (next === prev) return;
		try {
			await fn();
			announce(panelWidget, ok, 'medium');
		} catch {
			queueMicrotask(() => w?.set_active?.(prev));
			announce(panelWidget, err, 'high');
		}
	}

	function scheduleSliderCommit(applyFn: () => void, announcement: string, immediate: boolean): void {
		clearSliderTimers();
		if (immediate) {
			applyFn();
			announce(panelWidget, announcement, 'medium');
			return;
		}
		sliderApplyTimer = setTimeout(() => { sliderApplyTimer = null; applyFn(); }, 120);
		sliderAnnounceTimer = setTimeout(() => { sliderAnnounceTimer = null; announce(panelWidget, announcement, 'medium'); }, 260);
	}

	function setTextScale(val: number, immediate = false): void {
		const clamped = Number(Math.max(1.0, Math.min(2.0, val)).toFixed(1));
		draftTextScale = clamped;
		scheduleSliderCommit(() => {
			draftTextScale = null;
			getGioTextScale().current = clamped;
			commitState({ textScale: clamped });
		}, `Text size set to ${Math.round(clamped * 100)} percent`, immediate);
	}

	function setAnimationSpeed(val: number, immediate = false): void {
		const clamped = Number(Math.max(0.0, Math.min(2.0, val)).toFixed(1));
		draftAnimSpeed = clamped;
		if (clamped > 0) lastNonZeroAnimSpeed = clamped;
		const isZero = clamped <= 0;
		scheduleSliderCommit(
			() => { draftAnimSpeed = null; commitState({ animationSpeed: clamped, reduceMotion: isZero }); },
			isZero ? 'Animations disabled, reduce motion enabled' : `Animation speed set to ${clamped.toFixed(1)} times`,
			immediate
		);
	}

	function resetDefaults(): void {
		clearSliderTimers();
		draftTextScale = null;
		draftAnimSpeed = null;
		getGioHighContrast().current = false;
		getGioReducedTransparency().current = false;
		getGioTextScale().current = 1.0;
		lastNonZeroAnimSpeed = 1.0;
		commitState(
			{ highContrast: false, reduceTransparency: false, reduceMotion: false, diffNoColor: false, largeTargets: false, textScale: 1.0, animationSpeed: 1.0 },
			'Accessibility visual settings reset to defaults'
		);
	}

	const toggleRows = $derived.by<ToggleRow[]>(() => {
		const sub = (full: string) => (compact ? '' : full);
		const rows: ToggleRow[] = [
			{ id: 'hc', icon: 'contrast', title: 'High Contrast', subtitle: sub('AAA opaque surfaces & 2px borders'), active: highContrast, ariaLabel: 'High Contrast, AAA opaque surfaces and 2px borders', onSet: (n) => toggleSetting('highContrast', highContrast, n, 'High contrast', () => { getGioHighContrast().current = n; }) },
			{ id: 'rt', icon: 'opacity', title: 'Reduce Transparency', subtitle: sub('Solid backdrops instead of frosted glass'), active: reduceTransparency, ariaLabel: 'Reduce Transparency, solid backdrops instead of frosted glass', onSet: (n) => toggleSetting('reduceTransparency', reduceTransparency, n, 'Reduce transparency', () => { getGioReducedTransparency().current = n; }) },
			{ id: 'rm', icon: 'motion_photos_off', title: 'Reduce Motion', subtitle: sub('Disable spring physics & animated waves'), active: reduceMotion, ariaLabel: 'Reduce Motion, disable spring physics and animated waves', onSet: (n) => setReduceMotion(n) },
			{ id: 'dnc', icon: 'shapes', title: 'Differentiate Without Color', subtitle: sub('Distinct borders & markers for status cues'), active: diffNoColor, ariaLabel: 'Differentiate Without Color, distinct borders and markers for status cues', onSet: (n) => toggleSetting('diffNoColor', diffNoColor, n, 'Differentiate without color') },
			{ id: 'lt', icon: 'touch_app', title: 'Large Touch Targets', subtitle: sub('Bigger buttons, pills & touch spacing (tablet mode)'), active: largeTargets, ariaLabel: 'Large Touch Targets, bigger buttons, pills, and touch spacing', onSet: (n) => toggleSetting('largeTargets', largeTargets, n, 'Large touch targets') }
		];
		if (hasMonoAudio) {
			rows.push({
				id: 'mono', icon: 'hearing', title: 'Mono Audio', subtitle: sub('Combine left & right channels into mono'),
				active: isMonoAudio, ariaLabel: 'Mono Audio, combine left and right channels into mono',
				onSet: (n, w) => void runAsyncToggle(isMonoAudio, n, w, () => (onToggleMonoAudio ? onToggleMonoAudio(n) : audio?.setMonoAudio?.(n)), `Mono audio ${n ? 'enabled' : 'disabled'}`, 'Could not toggle mono audio')
			});
		}
		rows.push({
			id: 'sr', icon: 'record_voice_over', title: 'Screen Reader (Orca)',
			subtitle: !orcaInstalled ? 'orca not installed' : sub('Spoken AT-SPI2 feedback & announcements'),
			active: screenReader,
			ariaLabel: orcaInstalled ? 'Screen Reader (Orca), spoken AT-SPI2 feedback and announcements' : 'Screen Reader (Orca), orca not installed',
			onSet: (n, w) => setScreenReader(n, w)
		});
		if (hasOsk) {
			rows.push({
				id: 'osk', icon: 'keyboard', title: 'On-Screen Keyboard',
				subtitle: !compact && inputMode?.oskBackend ? `Backend: ${inputMode.oskBackend}` : '',
				active: oskVisible,
				ariaLabel: inputMode?.oskBackend ? `On-Screen Keyboard, backend ${inputMode.oskBackend}` : 'On-Screen Keyboard',
				onSet: (n, w) => void runAsyncToggle(oskVisible, n, w, () => (typeof inputMode?.setOskVisible === 'function' ? inputMode.setOskVisible(n) : inputMode?.toggleOsk?.()), `On-screen keyboard ${n ? 'shown' : 'hidden'}`, 'Could not toggle on-screen keyboard')
			});
		}
		return rows;
	});

	const sliderRows = $derived<SliderRow[]>([
		{ id: 'text', icon: 'text_fields', title: 'Text Size', ariaLabel: 'Text size scale', value: textScale, displayValue: `${textScale.toFixed(1)}×`, valueText: `${textScale.toFixed(1)}x`, min: 1.0, max: 2.0, onSet: setTextScale },
		{ id: 'anim', icon: 'speed', title: 'Animation Speed', ariaLabel: 'Animation speed scale', value: animationSpeed, displayValue: animationSpeed <= 0 ? 'Off' : `${animationSpeed.toFixed(1)}×`, valueText: animationSpeed <= 0 ? 'Off' : `${animationSpeed.toFixed(1)}x`, min: 0.0, max: 2.0, onSet: setAnimationSpeed }
	]);

	const attachPanel = setup((widget: any) => {
		panelWidget = widget;
		const probe = findOrcaBinary();
		if (probe.supported) orcaInstalled = Boolean(probe.path);
		if (hasCustomA11yVisualOverrides(a11yStore.current)) applyA11yGlobally(a11yStore.current, targetWindows);
		return () => {
			clearSliderTimers();
			if (panelWidget === widget) panelWidget = null;
		};
	});
</script>

{#snippet resetAction()}
	<button class="shell-chip sm" focusable aria-label="Reset accessibility settings to defaults" tooltip="Reset visual settings" onclick={resetDefaults}>
		Reset
	</button>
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

	<box class="shell-card compact" orientation="vertical" spacing={compact ? 2 : 4}>
		{#each toggleRows as row (row.id)}
			<box class="shell-row a11y-toggle-row" spacing={10} valign="center" hexpand>
				<MatIcon name={row.icon} size={17} class={row.active ? 'shell-primary-icon' : 'shell-muted'} />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="a11y-row-title">{row.title}</label>
					{#if row.subtitle}
						<label xalign={0} class="shell-pop-sub" wrap>{row.subtitle}</label>
					{/if}
				</box>
				<switch
					active={row.active}
					focusable
					valign="center"
					aria-label={row.ariaLabel}
					onstate-set={(w: any, next: boolean) => {
						if (next !== row.active) row.onSet(next, w);
						return false;
					}}
				/>
			</box>
		{/each}
	</box>

	<box class="shell-card compact" orientation="vertical" spacing={10}>
		{#each sliderRows as s (s.id)}
			<box orientation="vertical" spacing={4}>
				<centerbox>
					<box type="start" spacing={6} valign="center">
						<MatIcon name={s.icon} size={15} class="shell-muted" />
						<label class="a11y-row-title">{s.title}</label>
					</box>
					<label type="end" class="shell-pop-sub shell-num">{s.displayValue}</label>
				</centerbox>
				<Slider
					size="sm"
					label={s.ariaLabel}
					valueText={s.valueText}
					value={s.value}
					min={s.min}
					max={s.max}
					step={0.1}
					wheelStep={0.1}
					oninput={(v) => s.onSet(v, false)}
					onchange={(v) => s.onSet(v, true)}
				/>
			</box>
		{/each}
	</box>
</box>

<style>
	.a11y-quick-panel { min-width: 268px; }
	.a11y-quick-panel.compact { min-width: 236px; }
	.a11y-row-title { font-weight: 600; font-size: var(--shell-text-md); color: var(--shell-fg); }
	.a11y-toggle-row { padding: 5px 8px; }
</style>
