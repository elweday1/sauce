<script lang="ts">
	import { POPOVER_WIDTH_WIDE, popoverMaxBodyHeight } from '#ui/lib/popover-metrics.ts';
	import { scaleDuration } from '#ui/motion';
	/**
	 * Flagship Displays, Brightness & Night Light Panel (`src/modules/displays/DisplaysPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'settings' | 'standalone'` + `active` deferral.
	 * - Integrated Brightness + Night Light hero card: per-display brightness sliders (with 500ms DDC/CI
	 *   debounce), Auto-Bright / Auto-Rotate quick chips, and collapsible Night Light Kelvin + schedule.
	 * - Visual Monitor Strip + Multi-Monitor Arrangement Canvas (`MonitorLayoutCanvas`): interactive
	 *   monitor cards with connector/model, active resolution · Hz · scale badge, and enable/disable switch.
	 * - Grouped Selected Monitor Controls: Resolution, Refresh Rate, Scale preset pills
	 *   (`100%`/`125%`/`150%`/`175%`/`200%`) + fine stepper, Rotation, Adaptive Sync (VRR), and HDR/Primary.
	 * - Preserves 15s revert safety confirmation and `compositor:save-output` (`niri-cfg outputs set`) persistence.
	 */
	import { onDestroy } from 'svelte';
	import { useConfigRev } from './config-rev.svelte.ts';
	import type { BrightnessContract, BrightnessDisplay } from './deps.types.ts';
	import type { CompositorContract, OutputInfo, OutputMode, OutputTransform } from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import type { NightLightContract, NightLightScheduleMode } from './deps.types.ts';
	import { hasBinary } from '#host';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		getSharedWmBusClient,
		MatIcon,
		Slider,
		PopoverHeader,
		SegmentedControl,
		type SegmentOption
	} from '#ui';
	import {
		brightnessIcon,
		formatTransformLabel,
		getDisplaysContext,
		type DisplaysConfig
	} from './index.ts';
	import MonitorLayoutCanvas from './MonitorLayoutCanvas.svelte';

	let {
		ctx,
		host,
		config,
		presentation = 'popover',
		monitorHeight = 1080,
		active = true,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<DisplaysConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<DisplaysConfig>;
		presentation?: PresentationMode;
		monitorHeight?: number;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDisplaysContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const mergedConfig = $derived.by<DisplaysConfig>(() => {
		void cfgRev.value;
		return {
			stepPercent: 5,
			ddcDebounceMs: 500,
			...(resolvedCtx?.config ?? {}),
			...(config ?? {})
		};
	});
	const wheelStep = $derived(Math.max(1, Math.min(20, Math.round(mergedConfig.stepPercent ?? 5))));
	const brightness = $derived<BrightnessContract | undefined>(
		resolvedCtx?.useOptional<BrightnessContract>('brightness') ??
			host?.registry?.useOptional<BrightnessContract>('brightness')
	);
	const compositor = $derived<CompositorContract | undefined>(
		getSharedWmBusClient(resolvedCtx) as unknown as CompositorContract | undefined
	);
	const nightLight = $derived<NightLightContract | undefined>(
		resolvedCtx?.useOptional<NightLightContract>('night-light') ??
			host?.registry?.useOptional<NightLightContract>('night-light')
	);
	const inputMode = $derived<InputModeContract | undefined>(
		resolvedCtx?.useOptional<InputModeContract>('input-mode') ??
			host?.registry?.useOptional<InputModeContract>('input-mode')
	);
	const handleBack = $derived(onBack ?? onback);
	const hasDdcutil = hasBinary('ddcutil');

	type VrrMode = 'off' | 'on-demand' | 'on';

	interface ResolutionGroup {
		readonly key: string;
		readonly width: number;
		readonly height: number;
		readonly rates: OutputMode[];
		readonly isCurrent: boolean;
		readonly hasPreferred: boolean;
	}

	let probingExternal = $state(false);
	let ddcPreview = $state<Record<string, number>>({});
	let draggingDisplayId = $state<string | null>(null);
	let kelvinDragging = $state(false);
	let selectedMonitorName = $state<string | null>(null);
	let selectedResolutionKey = $state<string | null>(null);
	let extraResolutionsOpen = $state(false);
	let vrrModeByOutput = $state<Record<string, VrrMode>>({});
	let controlsReady = $state(false);
	const ddcTimers = new Map<string, ReturnType<typeof setTimeout>>();

	// Defer heavy monitor layout canvas + mode grids by 1 frame on cold popover open so open animation never stutters
	$effect(() => {
		if (!active) {
			controlsReady = false;
			extraResolutionsOpen = false;
			draggingDisplayId = null;
			kelvinDragging = false;
			return;
		}
		if (presentation !== 'popover') {
			controlsReady = true;
			return;
		}
		const id = setTimeout(() => {
			controlsReady = true;
		}, 16);
		return () => clearTimeout(id);
	});

	interface PendingDisplayChange {
		readonly outputName: string;
		readonly modeWidth: number;
		readonly modeHeight: number;
		readonly refreshHz: number;
		readonly scale: number;
		readonly transform: OutputTransform;
	}

	let pendingConfirm = $state<PendingDisplayChange | null>(null);
	let confirmSecondsLeft = $state<number>(0);
	let confirmTickTimer: ReturnType<typeof setInterval> | null = null;

	function clearConfirmationTimer() {
		if (confirmTickTimer !== null) {
			clearInterval(confirmTickTimer);
			confirmTickTimer = null;
		}
	}

	function persistOutputToConfig(
		out: OutputInfo,
		extra?: { enabled?: boolean; vrr?: VrrMode; x?: number; y?: number }
	) {
		const curMode =
			out.modes.find((m) => isModeCurrentForOutput(m, out)) ??
			out.modes.find((m) => m.current);
		const hz = curMode?.refreshHz ?? out.refreshHz;
		const w = curMode?.width ?? out.width;
		const h = curMode?.height ?? out.height;
		const modeStr =
			w > 0 && h > 0 ? (hz > 0 ? `${w}x${h}@${hz.toFixed(3)}` : `${w}x${h}`) : undefined;
		resolvedCtx?.emit('compositor:save-output', {
			name: out.name,
			mode: modeStr,
			scale: out.scale,
			transform: out.transform,
			...extra
		});
	}

	function confirmDisplayChanges() {
		const targetName = pendingConfirm?.outputName;
		clearConfirmationTimer();
		pendingConfirm = null;
		confirmSecondsLeft = 0;
		if (targetName && compositor) {
			const liveOut = compositor.outputs.find((o) => o.name === targetName);
			if (liveOut) {
				persistOutputToConfig(liveOut);
				resolvedCtx?.emit('toast', {
					id: 'display-saved',
					kind: 'feedback',
					level: 'success',
					icon: 'monitor',
					title: 'Display Settings Saved',
					body: `${liveOut.name} settings saved`,
					durationMs: 2400
				});
			}
		}
	}

	async function revertDisplayChanges() {
		const snap = pendingConfirm;
		clearConfirmationTimer();
		pendingConfirm = null;
		confirmSecondsLeft = 0;
		if (!snap || !compositor?.outputConfig) return;
		const cfg = compositor.outputConfig;
		try {
			await cfg.setMode(snap.outputName, snap.modeWidth, snap.modeHeight, snap.refreshHz);
		} catch {
			// ignore
		}
		try {
			await cfg.setScale(snap.outputName, snap.scale);
		} catch {
			// ignore
		}
		try {
			await cfg.setTransform(snap.outputName, snap.transform);
		} catch {
			// ignore
		}
	}

	function armDisplayConfirmation(out: OutputInfo) {
		if (!pendingConfirm || pendingConfirm.outputName !== out.name) {
			const curMode =
				out.modes.find((m) => isModeCurrentForOutput(m, out)) ??
				out.modes.find((m) => m.current) ??
				out.modes.find((m) => m.preferred) ??
				out.modes[0];
			const scale = out.scale > 0 ? out.scale : 1;
			const rotated = isRotatedTransform(out.transform);
			const fallbackW = Math.round((rotated ? out.height : out.width) * scale);
			const fallbackH = Math.round((rotated ? out.width : out.height) * scale);
			pendingConfirm = {
				outputName: out.name,
				modeWidth: curMode?.width ?? fallbackW,
				modeHeight: curMode?.height ?? fallbackH,
				refreshHz: curMode?.refreshHz ?? out.refreshHz,
				scale: out.scale,
				transform: out.transform
			};
		}
		clearConfirmationTimer();
		confirmSecondsLeft = 15;
		confirmTickTimer = setInterval(() => {
			if (confirmSecondsLeft <= 1) {
				void revertDisplayChanges();
			} else {
				confirmSecondsLeft -= 1;
			}
		}, 1000);
	}

	function applyOutputModeWithConfirm(
		out: OutputInfo,
		width: number,
		height: number,
		refreshHz?: number
	) {
		if (!compositor?.outputConfig) return;
		armDisplayConfirmation(out);
		void compositor.outputConfig.setMode(out.name, width, height, refreshHz);
	}

	function applyOutputScaleWithConfirm(out: OutputInfo, nextScale: number) {
		if (!compositor?.outputConfig) return;
		if (Math.abs(out.scale - nextScale) < 0.005) return;
		armDisplayConfirmation(out);
		void compositor.outputConfig.setScale(out.name, nextScale);
	}

	function applyOutputTransformWithConfirm(out: OutputInfo, nextTransform: OutputTransform) {
		if (!compositor?.outputConfig) return;
		if (out.transform === nextTransform) return;
		armDisplayConfirmation(out);
		void compositor.outputConfig.setTransform(out.name, nextTransform);
	}

	function toggleOutputEnabled(out: OutputInfo, next: boolean) {
		if (!compositor?.outputConfig?.setEnabled) return;
		void compositor.outputConfig.setEnabled(out.name, next);
		resolvedCtx?.emit('compositor:save-output', { name: out.name, enabled: next });
	}

	// Keep selectedMonitorName synced with available outputs and reset resolution selection on switch
	let lastMonitorName: string | null = null;
	$effect(() => {
		if (!active) return;
		const outs = compositor?.outputs ?? [];
		if (outs.length === 0) {
			selectedMonitorName = null;
		} else if (!selectedMonitorName || !outs.some((o) => o.name === selectedMonitorName)) {
			selectedMonitorName = compositor?.focusedOutput?.name ?? outs[0]?.name ?? null;
		}
		if (selectedMonitorName !== lastMonitorName) {
			lastMonitorName = selectedMonitorName;
			selectedResolutionKey = null;
			extraResolutionsOpen = false;
		}
	});

	// Clear pending 500ms DDC debounce timers cleanly on unmount; if a 15s display change
	// confirmation was still pending when the popover closed/unmounted, revert safely!
	onDestroy(() => {
		for (const timer of ddcTimers.values()) clearTimeout(timer);
		ddcTimers.clear();
		if (pendingConfirm) {
			void revertDisplayChanges();
		} else {
			clearConfirmationTimer();
		}
	});

	const SCHEDULE_OPTIONS: Array<SegmentOption<NightLightScheduleMode>> = [
		{ id: 'manual', label: 'Manual', icon: 'tune' },
		{ id: 'sunset', label: 'Sunset', icon: 'wb_twilight' },
		{ id: 'custom', label: 'Custom', icon: 'schedule' }
	];

	const ROTATION_OPTIONS: Array<SegmentOption<OutputTransform>> = [
		{ id: 'normal', label: '0°' },
		{ id: '90', label: '90°' },
		{ id: '180', label: '180°' },
		{ id: '270', label: '270°' }
	];

	const VRR_OPTIONS: Array<SegmentOption<VrrMode>> = [
		{ id: 'off', label: 'Off' },
		{ id: 'on-demand', label: 'On Demand' },
		{ id: 'on', label: 'On' }
	];

	const SCALE_PRESETS = [1.0, 1.25, 1.5, 1.75, 2.0] as const;

	const outputs = $derived(compositor?.outputs ?? []);
	const selectedOutput = $derived<OutputInfo | null>(
		selectedMonitorName ? (outputs.find((o) => o.name === selectedMonitorName) ?? null) : null
	);
	const enabledOutputCount = $derived(outputs.filter((o) => o.enabled !== false).length);
	const useHorizontalStrip = $derived(
		outputs.length > 1 && presentation === 'settings' && outputs.length <= 3
	);

	function displaySliderValue(disp: BrightnessDisplay): number {
		if (disp.kind === 'ddc' && disp.id in ddcPreview) {
			return ddcPreview[disp.id];
		}
		return Math.round(disp.percent);
	}

	function clearDdcPreviewIfCurrent(id: string, expectedVal: number) {
		if (ddcTimers.has(id) || ddcPreview[id] !== expectedVal) return;
		const copy = { ...ddcPreview };
		delete copy[id];
		ddcPreview = copy;
	}

	function handleBrightnessInput(disp: BrightnessDisplay, nextVal: number) {
		if (!brightness) return;
		const minVal = disp.kind === 'internal' ? 1 : 0;
		const rounded = Math.max(minVal, Math.min(100, Math.round(nextVal)));
		if (disp.kind === 'internal') {
			void brightness.setDisplay(disp.id, rounded);
			return;
		}
		ddcPreview = { ...ddcPreview, [disp.id]: rounded };
		const prev = ddcTimers.get(disp.id);
		if (prev) clearTimeout(prev);
		const delay = mergedConfig.ddcDebounceMs ?? 500;
		const timer = setTimeout(() => {
			ddcTimers.delete(disp.id);
			const commitVal = ddcPreview[disp.id];
			if (commitVal !== undefined) {
				void brightness.setDisplay(disp.id, commitVal).finally(() => {
					clearDdcPreviewIfCurrent(disp.id, commitVal);
				});
			}
		}, delay);
		ddcTimers.set(disp.id, timer);
	}

	function handleBrightnessCommit(disp: BrightnessDisplay, finalVal: number) {
		if (!brightness || disp.kind !== 'ddc') return;
		const prev = ddcTimers.get(disp.id);
		if (prev) {
			clearTimeout(prev);
			ddcTimers.delete(disp.id);
		}
		const rounded = Math.max(0, Math.min(100, Math.round(finalVal)));
		ddcPreview = { ...ddcPreview, [disp.id]: rounded };
		void brightness.setDisplay(disp.id, rounded).finally(() => {
			clearDdcPreviewIfCurrent(disp.id, rounded);
		});
	}

	async function reprobeExternal() {
		if (!brightness || probingExternal) return;
		probingExternal = true;
		try {
			await brightness.reprobeExternal?.();
		} finally {
			probingExternal = false;
		}
	}

	function isRotatedTransform(transform: OutputTransform): boolean {
		return (
			transform === '90' ||
			transform === '270' ||
			transform === 'flipped-90' ||
			transform === 'flipped-270'
		);
	}

	function isModeCurrentForOutput(mode: OutputMode, out: OutputInfo): boolean {
		if (mode.current) return true;
		if (Math.abs(mode.refreshHz - out.refreshHz) >= 1) return false;
		const scale = out.scale > 0 ? out.scale : 1;
		const rotated = isRotatedTransform(out.transform);
		const physW = rotated ? mode.height : mode.width;
		const physH = rotated ? mode.width : mode.height;
		return (
			Math.abs(Math.round(physW / scale) - out.width) <= 2 &&
			Math.abs(Math.round(physH / scale) - out.height) <= 2
		);
	}

	function groupModesByResolution(out: OutputInfo): ResolutionGroup[] {
		const map = new Map<
			string,
			{ width: number; height: number; rates: OutputMode[]; isCurrent: boolean; hasPreferred: boolean }
		>();
		for (const m of out.modes) {
			if (m.width <= 0 || m.height <= 0) continue;
			const key = `${m.width}x${m.height}`;
			let grp = map.get(key);
			if (!grp) {
				grp = { width: m.width, height: m.height, rates: [], isCurrent: false, hasPreferred: false };
				map.set(key, grp);
			}
			const isCur = isModeCurrentForOutput(m, out);
			if (isCur) grp.isCurrent = true;
			if (m.preferred) grp.hasPreferred = true;
			const rateKey = Math.round(m.refreshHz * 100);
			const existingIdx = grp.rates.findIndex((r) => Math.round(r.refreshHz * 100) === rateKey);
			if (existingIdx < 0) {
				grp.rates.push(m);
			} else if (isCur && !grp.rates[existingIdx].current) {
				grp.rates[existingIdx] = m;
			}
		}

		const groups: ResolutionGroup[] = [];
		for (const [key, grp] of map.entries()) {
			grp.rates.sort((a, b) => b.refreshHz - a.refreshHz);
			groups.push({
				key,
				width: grp.width,
				height: grp.height,
				rates: grp.rates,
				isCurrent: grp.isCurrent,
				hasPreferred: grp.hasPreferred
			});
		}
		groups.sort((a, b) => b.width * b.height - a.width * a.height || b.width - a.width);
		return groups;
	}

	function gcd(a: number, b: number): number {
		let x = Math.abs(Math.round(a));
		let y = Math.abs(Math.round(b));
		while (y !== 0) {
			const t = y;
			y = x % y;
			x = t;
		}
		return x || 1;
	}

	function formatAspectRatio(w: number, h: number): string {
		if (w <= 0 || h <= 0) return '';
		const d = gcd(w, h);
		let rw = w / d;
		let rh = h / d;
		if (rw === 8 && rh === 5) {
			rw = 16;
			rh = 10;
		} else if (Math.abs(w / h - 16 / 9) < 0.015) {
			rw = 16;
			rh = 9;
		} else if (Math.abs(w / h - 21 / 9) < 0.03) {
			rw = 21;
			rh = 9;
		}
		return `${rw}:${rh}`;
	}

	function orientationDescription(transform: OutputTransform): string {
		switch (transform) {
			case 'normal':
				return 'Landscape';
			case '90':
			case '270':
				return 'Portrait';
			case '180':
				return 'Inverted';
			case 'flipped':
				return 'Landscape · Flipped';
			case 'flipped-90':
			case 'flipped-270':
				return 'Portrait · Flipped';
			case 'flipped-180':
				return 'Inverted · Flipped';
			default:
				return transform;
		}
	}

	function formatRefreshLabel(mode: OutputMode, groupRates: readonly OutputMode[]): string {
		const rounded = Math.round(mode.refreshHz);
		const duplicatesRounded = groupRates.filter((r) => Math.round(r.refreshHz) === rounded).length > 1;
		return duplicatesRounded ? `${mode.refreshHz.toFixed(2)} Hz` : `${rounded} Hz`;
	}

	function partitionResolutionGroups(
		groups: readonly ResolutionGroup[],
		activeGroup: ResolutionGroup | null
	): { primary: ResolutionGroup[]; extra: ResolutionGroup[] } {
		if (groups.length <= 4) {
			return { primary: [...groups], extra: [] };
		}
		let primary = groups.slice(0, 4);
		if (activeGroup && !primary.some((g) => g.key === activeGroup.key)) {
			primary = [...groups.slice(0, 3), activeGroup];
		}
		const primaryKeys = new Set(primary.map((g) => g.key));
		return {
			primary,
			extra: groups.filter((g) => !primaryKeys.has(g.key))
		};
	}

	function selectResolutionGroup(out: OutputInfo, grp: ResolutionGroup) {
		selectedResolutionKey = grp.key;
		const preferredRate =
			grp.rates.find((r) => Math.abs(r.refreshHz - out.refreshHz) < 1) ??
			grp.rates.find((r) => r.preferred) ??
			grp.rates[0];
		if (preferredRate) {
			applyOutputModeWithConfirm(
				out,
				preferredRate.width,
				preferredRate.height,
				preferredRate.refreshHz
			);
		}
	}

	function resolveVrrMode(out: OutputInfo): VrrMode {
		const tracked = vrrModeByOutput[out.name];
		if (tracked === 'on-demand') return 'on-demand';
		if (out.vrrEnabled) return 'on';
		return tracked ?? 'off';
	}

	function applyVrrMode(out: OutputInfo, mode: VrrMode) {
		if (!compositor?.outputConfig) return;
		vrrModeByOutput = { ...vrrModeByOutput, [out.name]: mode };
		if (mode === 'off') {
			void compositor.outputConfig.setVrr(out.name, false, false);
		} else if (mode === 'on-demand') {
			void compositor.outputConfig.setVrr(out.name, true, true);
		} else {
			void compositor.outputConfig.setVrr(out.name, true, false);
		}
		resolvedCtx?.emit('compositor:save-output', { name: out.name, vrr: mode });
		resolvedCtx?.emit('toast', {
			id: 'display-vrr',
			kind: 'feedback',
			level: 'info',
			icon: 'monitor',
			title: `Adaptive Sync (${out.name})`,
			body:
				mode === 'off'
					? 'Disabled'
					: mode === 'on-demand'
						? 'On-Demand (Fullscreen)'
						: 'Always On',
			durationMs: 2000
		});
	}

	function formatScalePercent(scale: number): string {
		return `${Math.round(scale * 100)}%`;
	}

	function scheduleLabel(mode: NightLightScheduleMode): string {
		if (mode === 'sunset') return 'Sunset';
		if (mode === 'custom') return 'Custom';
		return 'Manual';
	}

	const headerSubtitle = $derived.by(() => {
		const bits: string[] = [];
		if (outputs.length > 0) {
			bits.push(`${outputs.length} Display${outputs.length === 1 ? '' : 's'}`);
		}
		if (brightness) {
			bits.push(`${Math.round(brightness.primaryPercent)}%`);
		}
		if (nightLight?.enabled) {
			bits.push(`${nightLight.kelvin}K`);
		}
		return bits.length > 0 ? bits.join(' · ') : 'Unavailable';
	});
</script>

<box
	class="disp-panel disp-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? POPOVER_WIDTH_WIDE : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover' && presentation !== 'settings'}
	accessible-role="region"
	aria-label="Displays, Brightness, and Night Light"
>
	{#if presentation === 'settings'}
		{#if brightness && hasDdcutil}
			<box class="shell-card compact" hexpand valign="center">
				<centerbox hexpand>
					<box type="start" spacing={8} valign="center">
						<MatIcon name="monitor" size={15} class="shell-primary-icon" />
						<label xalign={0} class="shell-pop-sub shell-num">{headerSubtitle}</label>
					</box>
					<button
						type="end"
						class="shell-chip sm"
						disabled={probingExternal}
						focusable
						aria-label="Re-probe external DDC/CI displays"
						tooltip={probingExternal ? 'Probing external monitors…' : 'Re-probe external DDC/CI monitors'}
						onclick={() => void reprobeExternal()}
					>
						<box spacing={5} valign="center">
							<MatIcon name="refresh" size={14} class={probingExternal ? 'shell-spin' : ''} />
							<label>{probingExternal ? 'Probing…' : 'Re-probe Monitors'}</label>
						</box>
					</button>
				</centerbox>
			</box>
		{/if}
	{:else}
		<PopoverHeader
			title="Displays"
			subtitle={headerSubtitle}
			icon="monitor"
			showBack={Boolean(handleBack)}
			onback={handleBack}
		>
			{#snippet actions()}
				{#if brightness && hasDdcutil}
					<button
						class="shell-icon-btn sm"
						disabled={probingExternal}
						focusable
						aria-label="Re-probe external DDC/CI displays"
						tooltip={probingExternal ? 'Probing external monitors…' : 'Re-probe external DDC/CI monitors'}
						onclick={() => void reprobeExternal()}
					>
						<MatIcon name="refresh" size={15} class={probingExternal ? 'shell-spin' : ''} />
					</button>
				{/if}
			{/snippet}
		</PopoverHeader>
	{/if}

	{#if !brightness && !nightLight && outputs.length === 0 && !inputMode}
		<box
			class="shell-card disp-empty-state"
			orientation="vertical"
			spacing={8}
			halign="fill"
			valign={presentation === 'settings' ? 'start' : 'center'}
		>
			<box
				class="cc-device-avatar lg"
				width-request={40}
				height-request={40}
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="center"
			>
				<MatIcon name="desktop_access_disabled" size={20} center class="shell-muted" />
			</box>
			<label class="shell-pop-title" halign="center">No displays available</label>
			<label class="shell-pop-sub" halign="center" wrap>
				Connect a display or enable a brightness backend to adjust screen settings.
			</label>
		</box>
	{:else}
		{#snippet panelBody()}
			<box orientation="vertical" spacing={10} valign="start">
				<!-- 15s DISPLAY CHANGE SAFETY CONFIRMATION -->
				{#if pendingConfirm}
					<box
						class="shell-card accent compact disp-confirm-banner"
						orientation="vertical"
						spacing={8}
						accessible-role="alert-dialog"
						aria-label="Keep display settings confirmation"
					>
						<box spacing={8} valign="center">
							<MatIcon name="timer" size={17} class="shell-warn-icon" />
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="shell-pop-title">
									Keep settings for {pendingConfirm.outputName}?
								</label>
								<label xalign={0} class="shell-pop-sub shell-num">
									Reverting in {confirmSecondsLeft} s
								</label>
							</box>
						</box>
						<box spacing={6} halign="end">
							<button
								class="shell-chip sm"
								focusable
								aria-label="Revert display settings now"
								onclick={() => void revertDisplayChanges()}
							>
								Revert
							</button>
							<button
								class="shell-btn primary"
								focusable
								aria-label="Keep current display settings"
								onclick={confirmDisplayChanges}
							>
								Keep Changes
							</button>
						</box>
					</box>
				{/if}

				<!-- 1. INTEGRATED BRIGHTNESS + NIGHT LIGHT TEMPERATURE CARD -->
				{#if brightness || nightLight || inputMode}
					<box class="shell-card disp-hero-card" orientation="vertical" spacing={9}>
						{#if brightness}
							{#each brightness.displays as disp (disp.id)}
								{@const val = displaySliderValue(disp)}
								{@const isDragging = draggingDisplayId === disp.id}
								{@const isLit = val > (disp.kind === 'internal' ? 5 : 0)}
								<box orientation="vertical" spacing={5}>
									<centerbox>
										<box type="start" spacing={9} valign="center">
											<box
												class="cc-device-avatar"
												class:on={isLit}
												width-request={28}
												height-request={28}
												hexpand={false}
												vexpand={false}
												halign="center"
												valign="center"
											>
												<MatIcon
													name={disp.kind === 'internal' ? 'laptop_mac' : 'monitor'}
													size={15}
													center
													class={isLit ? '' : 'shell-muted'}
												/>
											</box>
											<box orientation="vertical" spacing={0} valign="center">
												<box spacing={5} valign="center">
													<label
														xalign={0}
														class="shell-pop-title"
														ellipsize="end"
														width-chars={1}
														max-width-chars={18}
													>
														{disp.name}
													</label>
													{#if disp.kind === 'ddc'}
														<label class="shell-badge">DDC/CI</label>
													{:else if disp.kind === 'gamma'}
														<label class="shell-badge">Gamma</label>
													{/if}
												</box>
												<label
													xalign={0}
													class="shell-pop-sub"
													ellipsize="end"
													width-chars={1}
													max-width-chars={24}
												>
													{disp.kind === 'internal'
														? 'Built-in Backlight'
														: disp.kind === 'ddc'
															? disp.bus !== undefined
																? `External DDC/CI · I²C-${disp.bus}`
																: 'External DDC/CI'
															: 'Software Gamma'}
												</label>
											</box>
										</box>
										<label
											type="end"
											xalign={0.5}
											valign="center"
											class="disp-pct-badge shell-num"
											class:dragging={isDragging}
										>
											{val}%
										</label>
									</centerbox>
									<box spacing={8} valign="center">
										<MatIcon
											name={brightnessIcon(val)}
											size={15}
											class={isDragging ? 'shell-primary-icon' : 'shell-muted'}
										/>
										<Slider
											size="md"
											label={`${disp.name} brightness`}
											valueText={`${val}%`}
											min={disp.kind === 'internal' ? 5 : 0}
											max={100}
											step={1}
											{wheelStep}
											value={val}
											ondragstate={(dragging: boolean) =>
												(draggingDisplayId = dragging
													? disp.id
													: draggingDisplayId === disp.id
														? null
														: draggingDisplayId)}
											oninput={(v: number) => handleBrightnessInput(disp, v)}
											onchange={(v: number) => handleBrightnessCommit(disp, v)}
										/>
									</box>
								</box>
							{/each}

							{#if brightness.displays.length === 0}
								<label class="shell-pop-sub" halign="center">No controllable backlights found</label>
							{/if}
						{/if}

						{#if brightness?.setAutoBrightness || inputMode?.setAutoRotate}
							<box class="disp-quick-strip" spacing={6} homogeneous>
								{#if brightness?.setAutoBrightness}
									<button
										class="shell-chip sm"
										class:on={brightness.autoBrightness}
										focusable
										aria-pressed={brightness.autoBrightness}
										aria-label="Toggle ALS automatic brightness"
										tooltip={inputMode?.ambientLux !== null && inputMode?.ambientLux !== undefined
											? `Ambient light: ${Math.round(inputMode.ambientLux)} lux`
											: 'Automatic brightness (ALS)'}
										onclick={() => void brightness.setAutoBrightness?.(!brightness.autoBrightness)}
									>
										<box spacing={5} halign="center" valign="center">
											<MatIcon name="brightness_auto" size={14} />
											<label>Auto-Bright</label>
										</box>
									</button>
								{/if}

								{#if inputMode?.setAutoRotate}
									<button
										class="shell-chip sm"
										class:on={inputMode.autoRotate}
										focusable
										aria-pressed={inputMode.autoRotate}
										aria-label="Toggle automatic screen rotation"
										tooltip={`Orientation: ${inputMode.orientation}`}
										onclick={() => void inputMode.setAutoRotate?.(!inputMode.autoRotate)}
									>
										<box spacing={5} halign="center" valign="center">
											<MatIcon
												name={inputMode.autoRotate ? 'screen_rotation' : 'screen_lock_rotation'}
												size={14}
											/>
											<label>Auto-Rotate</label>
										</box>
									</button>
								{/if}
							</box>
						{/if}

						{#if nightLight}
							{#if brightness || inputMode?.setAutoRotate}
								<box class="disp-card-divider" hexpand />
							{/if}

							<box orientation="vertical" spacing={0}>
								<centerbox>
									<box type="start" spacing={9} valign="center">
										<box
											class="cc-device-avatar"
											class:on={nightLight.enabled}
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										>
											<MatIcon
												name="nightlight"
												size={15}
												center
												class={nightLight.enabled ? '' : 'shell-muted'}
											/>
										</box>
										<box orientation="vertical" spacing={0} valign="center">
											<label xalign={0}>Night Light</label>
											<label xalign={0} class="shell-pop-sub shell-num">
												{nightLight.enabled
													? `${nightLight.kelvin}K · ${scheduleLabel(nightLight.scheduleMode)}`
													: 'Off'}
											</label>
										</box>
									</box>
									<switch
										type="end"
										active={nightLight.enabled}
										valign="center"
										aria-label={nightLight.enabled ? 'Disable Night Light' : 'Enable Night Light'}
										onstate-set={(_w: any, next: boolean) => {
											if (next !== nightLight.enabled) void nightLight.setEnabled(next);
											return false;
										}}
									/>
								</centerbox>

								<revealer
									reveal-child={nightLight.enabled}
									transition-type="slide-down"
									transition-duration={scaleDuration(180)}
								>
									<box class="disp-nl-reveal" orientation="vertical" spacing={8}>
										{#if nightLight.hdrConflict}
											<box
												class="disp-hdr-conflict"
												spacing={7}
												valign="center"
												accessible-role="status"
											>
												<MatIcon name="warning" size={14} class="shell-warn-icon" />
												<label xalign={0} hexpand wrap class="shell-pop-sub">
													HDR display active — gamma warmth may be limited.
												</label>
											</box>
										{/if}

										<box spacing={8} valign="center">
											<MatIcon
												name="wb_incandescent"
												size={15}
												class={kelvinDragging ? 'shell-primary-icon' : 'shell-warn-icon'}
											/>
											<Slider
												size="md"
												label="Night Light color temperature in Kelvin"
												valueText={`${nightLight.kelvin} Kelvin`}
												min={2500}
												max={6500}
												step={100}
												wheelStep={200}
												value={nightLight.kelvin}
												ondragstate={(dragging: boolean) => (kelvinDragging = dragging)}
												oninput={(k: number) => void nightLight.setKelvin(Math.round(k))}
											/>
											<label
												xalign={0.5}
												valign="center"
												class="disp-pct-badge warm shell-num"
												class:dragging={kelvinDragging}
											>
												{nightLight.kelvin}K
											</label>
										</box>

										<SegmentedControl
											label="Night Light schedule mode"
											options={SCHEDULE_OPTIONS}
											value={nightLight.scheduleMode}
											onchange={(mode: NightLightScheduleMode) =>
												void nightLight.setSchedule?.({
													mode,
													dayKelvin: nightLight.dayKelvin,
													nightKelvin: nightLight.nightKelvin
												})}
										/>
									</box>
								</revealer>
							</box>
						{/if}
					</box>
				{/if}

				<!-- 2. VISUAL MONITOR STRIP + ARRANGEMENT CANVAS + SELECTED MONITOR CONTROLS -->
				{#if controlsReady && compositor && outputs.length > 0}
					<box orientation="vertical" spacing={8}>
						{#if outputs.length > 1}
							<MonitorLayoutCanvas
								{outputs}
								focusedOutput={selectedMonitorName ?? compositor.focusedOutput?.name ?? null}
								onSelectOutput={(name) => (selectedMonitorName = name)}
								onApplyPositions={(positions) => {
									for (const [outputName, pos] of Object.entries(positions)) {
										void compositor.outputConfig?.setPosition?.(outputName, pos.x, pos.y);
										resolvedCtx?.emit('compositor:save-output', {
											name: outputName,
											x: Math.round(pos.x),
											y: Math.round(pos.y)
										});
									}
								}}
							/>
						{/if}

						<centerbox>
							<label type="start" xalign={0} class="shell-section-label">
								MONITORS ({outputs.length})
							</label>
							<label type="end" class="shell-pop-sub shell-num">
								{enabledOutputCount} active
							</label>
						</centerbox>

						<!-- Visual Monitor Strip (interactive monitor cards) -->
						<box
							orientation={useHorizontalStrip ? 'horizontal' : 'vertical'}
							spacing={6}
							homogeneous={useHorizontalStrip}
						>
							{#each outputs as out, outIdx (out.name)}
								{@const isEnabled = out.enabled !== false}
								{@const isSelected = selectedMonitorName === out.name}
								<box
									class="shell-card disp-mon-card"
									class:selected={isSelected}
									class:disabled={!isEnabled}
									orientation="vertical"
									spacing={0}
									hexpand
								>
									<centerbox>
										<button
											type="start"
											class="disp-mon-select-btn"
											hexpand
											focusable
											aria-pressed={isSelected}
											aria-label={`Select monitor ${outIdx + 1}: ${out.name}${out.model ? `, ${out.model}` : ''}, ${out.width} by ${out.height} at ${Math.round(out.refreshHz)} Hz, scale ${formatScalePercent(out.scale)}`}
											tooltip={out.model ? `${out.name} · ${out.model}` : out.name}
											onclick={() => (selectedMonitorName = out.name)}
										>
											<box spacing={8} valign="center">
												<box
													class="cc-device-avatar"
													width-request={28}
													height-request={28}
													hexpand={false}
													vexpand={false}
													halign="center"
													valign="center"
												>
													<MatIcon
														name={out.name.startsWith('eDP') ? 'laptop_mac' : 'monitor'}
														size={15}
														center
														class={isEnabled && isSelected ? 'shell-primary-icon' : isEnabled ? '' : 'shell-muted'}
													/>
												</box>
												<box orientation="vertical" spacing={0} valign="center" hexpand>
													<box spacing={5} valign="center">
														<label class="disp-mon-index shell-num" valign="center">
															{outIdx + 1}
														</label>
														<label
															xalign={0}
															class="shell-pop-title"
															ellipsize="end"
															width-chars={1}
															max-width-chars={useHorizontalStrip ? 12 : 16}
														>
															{out.name}
														</label>
														{#if out.focused && isEnabled}
															<label class="shell-badge">Primary</label>
														{/if}
														{#if isSelected && outputs.length > 1}
															<MatIcon name="check_circle" size={14} class="shell-primary-icon" />
														{/if}
													</box>
													<label
														xalign={0}
														class="shell-pop-sub"
														ellipsize="end"
														width-chars={1}
														max-width-chars={useHorizontalStrip ? 14 : 26}
													>
														{out.model || out.make || (out.name.startsWith('eDP') ? 'Built-in Display' : 'External Display')}
													</label>
												</box>
											</box>
										</button>

										{#if compositor.outputConfig?.setEnabled}
											<switch
												type="end"
												active={isEnabled}
												sensitive={!(isEnabled && enabledOutputCount <= 1)}
												valign="center"
												aria-label={isEnabled ? `Disable ${out.name}` : `Enable ${out.name}`}
												tooltip={isEnabled && enabledOutputCount <= 1
													? 'Cannot disable the only active display'
													: isEnabled
														? `Disable ${out.name}`
														: `Enable ${out.name}`}
												onstate-set={(_w: any, next: boolean) => {
													if (next !== isEnabled) toggleOutputEnabled(out, next);
													return false;
												}}
											/>
										{/if}
									</centerbox>

									<box class="disp-mon-meta-row" spacing={5} valign="center">
										<label
											xalign={0}
											hexpand
											class="disp-mon-spec-pill shell-num"
											ellipsize="end"
											width-chars={1}
										>
											{out.width}×{out.height} · {Math.round(out.refreshHz)}Hz · {formatScalePercent(out.scale)}
										</label>
										{#if out.vrrEnabled}
											<label class="shell-badge accent">VRR</label>
										{/if}
										{#if out.transform !== 'normal'}
											<label class="shell-badge shell-num">{formatTransformLabel(out.transform)}</label>
										{/if}
										{#if !isEnabled}
											<label class="shell-badge">Off</label>
										{/if}
									</box>
								</box>
							{/each}
						</box>

						<!-- 3. CLEAN GROUPED SELECTED MONITOR CONTROLS -->
						{#if selectedOutput && compositor.outputConfig}
							{@const out = selectedOutput}
							{@const isEnabled = out.enabled !== false}
							{@const resGroups = groupModesByResolution(out)}
							{@const activeResGroup =
								(selectedResolutionKey
									? resGroups.find((g) => g.key === selectedResolutionKey)
									: null) ??
								resGroups.find((g) => g.isCurrent) ??
								resGroups[0] ??
								null}
							{@const resPartition = partitionResolutionGroups(resGroups, activeResGroup)}
							{@const activeVrrMode = resolveVrrMode(out)}

							<box orientation="vertical" spacing={8}>
								<centerbox>
									<label type="start" xalign={0} class="shell-section-label">
										SELECTED MONITOR · {out.name}
									</label>
									{#if isEnabled}
										<label type="end" class="shell-pop-sub shell-num">
											{out.width}×{out.height} · {formatScalePercent(out.scale)}
										</label>
									{/if}
								</centerbox>

								{#if !isEnabled}
									<box class="shell-card disp-empty-state" orientation="vertical" spacing={8} halign="fill">
										<box
											class="cc-device-avatar lg"
											width-request={40}
											height-request={40}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										>
											<MatIcon name="desktop_access_disabled" size={20} center class="shell-muted" />
										</box>
										<label class="shell-pop-title" halign="center">{out.name} is disabled</label>
										<label class="shell-pop-sub" halign="center" wrap>
											Toggle the switch on the monitor card above to turn this display back on.
										</label>
									</box>
								{:else}
									<!-- GROUP A: RESOLUTION & REFRESH RATE -->
									{#if resGroups.length > 0 && activeResGroup}
										{@const aspectLabel = formatAspectRatio(activeResGroup.width, activeResGroup.height)}
										<box class="shell-card disp-ctrl-card" orientation="vertical" spacing={8}>
											{#if resGroups.length > 1}
												<box orientation="vertical" spacing={5}>
													<centerbox class="disp-ctrl-row-header">
														<box type="start" spacing={6} valign="center">
															<MatIcon name="aspect_ratio" size={14} class="shell-primary-icon" />
															<label class="shell-pop-sub">Resolution</label>
														</box>
														<box type="end" spacing={5} valign="center">
															{#if activeResGroup.hasPreferred}
																<label class="shell-badge accent">Native</label>
															{/if}
															<label class="shell-pop-sub shell-num">
																{activeResGroup.width}×{activeResGroup.height}{aspectLabel ? ` · ${aspectLabel}` : ''}
															</label>
														</box>
													</centerbox>
													<grid
														class="disp-mode-grid"
														column-homogeneous
														column-spacing={5}
														row-spacing={5}
													>
														{#each resPartition.primary as grp, idx (grp.key)}
															{@const isSel = activeResGroup.key === grp.key}
															<button
																col={idx % 2}
																row={Math.floor(idx / 2)}
																class="shell-chip sm disp-preset-chip"
																class:on={isSel}
																hexpand
																focusable
																aria-pressed={isSel}
																aria-label={`Select resolution ${grp.width} by ${grp.height}${grp.hasPreferred ? ', native' : ''}`}
																tooltip={`${grp.width}×${grp.height}${grp.hasPreferred ? ' · Native' : ''} (${grp.rates.length} refresh rate${grp.rates.length === 1 ? '' : 's'})`}
																onclick={() => selectResolutionGroup(out, grp)}
															>
																{grp.width}×{grp.height}
															</button>
														{/each}
													</grid>

													{#if resPartition.extra.length > 0}
														<button
															class="shell-chip sm"
															focusable
															halign="start"
															aria-expanded={extraResolutionsOpen}
															aria-label={extraResolutionsOpen
																? 'Hide additional resolutions'
																: `Show ${resPartition.extra.length} more resolutions`}
															onclick={() => (extraResolutionsOpen = !extraResolutionsOpen)}
														>
															<box spacing={5} valign="center">
																<MatIcon
																	name={extraResolutionsOpen ? 'expand_less' : 'expand_more'}
																	size={14}
																/>
																<label>
																	{extraResolutionsOpen
																		? 'Fewer resolutions'
																		: `${resPartition.extra.length} more resolution${resPartition.extra.length === 1 ? '' : 's'}`}
																</label>
															</box>
														</button>
														<revealer
															reveal-child={extraResolutionsOpen}
															transition-type="slide-down"
															transition-duration={scaleDuration(180)}
														>
															<box class="disp-extra-modes" orientation="vertical">
																<grid
																	class="disp-mode-grid"
																	column-homogeneous
																	column-spacing={5}
																	row-spacing={5}
																>
																	{#each resPartition.extra as grp, idx (grp.key)}
																		{@const isSel = activeResGroup.key === grp.key}
																		<button
																			col={idx % 2}
																			row={Math.floor(idx / 2)}
																			class="shell-chip sm disp-preset-chip"
																			class:on={isSel}
																			hexpand
																			focusable
																			aria-pressed={isSel}
																			aria-label={`Select resolution ${grp.width} by ${grp.height}${grp.hasPreferred ? ', native' : ''}`}
																			tooltip={`${grp.width}×${grp.height}${grp.hasPreferred ? ' · Native' : ''} (${grp.rates.length} refresh rate${grp.rates.length === 1 ? '' : 's'})`}
																			onclick={() => selectResolutionGroup(out, grp)}
																		>
																			{grp.width}×{grp.height}
																		</button>
																	{/each}
																</grid>
															</box>
														</revealer>
													{/if}
												</box>
												<box class="disp-card-divider" hexpand />
											{/if}

											<box orientation="vertical" spacing={5}>
												<centerbox class="disp-ctrl-row-header">
													<box type="start" spacing={6} valign="center">
														<MatIcon name="speed" size={14} class="shell-primary-icon" />
														<label class="shell-pop-sub">Refresh Rate</label>
													</box>
													<label type="end" class="shell-pop-sub shell-num">
														{Math.round(out.refreshHz)} Hz
													</label>
												</centerbox>
												<grid
													class="disp-mode-grid"
													column-homogeneous
													column-spacing={5}
													row-spacing={5}
												>
													{#each activeResGroup.rates as mode, idx (`${mode.width}x${mode.height}@${Math.round(mode.refreshHz * 100)}`)}
														{@const isCur = isModeCurrentForOutput(mode, out)}
														{@const cols = Math.min(3, Math.max(1, activeResGroup.rates.length))}
														<button
															col={idx % cols}
															row={Math.floor(idx / cols)}
															class="shell-chip sm disp-preset-chip"
															class:on={isCur}
															hexpand
															focusable
															aria-pressed={isCur}
															aria-label={`Set ${out.name} refresh rate to ${formatRefreshLabel(mode, activeResGroup.rates)} at ${mode.width} by ${mode.height}`}
															tooltip={`${mode.width}×${mode.height} @ ${mode.refreshHz}Hz`}
															onclick={() =>
																applyOutputModeWithConfirm(
																	out,
																	mode.width,
																	mode.height,
																	mode.refreshHz
																)}
														>
															{formatRefreshLabel(mode, activeResGroup.rates)}
														</button>
													{/each}
												</grid>
											</box>
										</box>
									{/if}

									<!-- GROUP B: SCALE PRESET PILLS (100% / 125% / 150% / 175% / 200%) + STEPPER -->
									<box class="shell-card disp-ctrl-card" orientation="vertical" spacing={8}>
										<centerbox>
											<box type="start" spacing={6} valign="center">
												<MatIcon name="zoom_in" size={14} class="shell-primary-icon" />
												<label class="shell-pop-sub">Display Scale</label>
											</box>
											<box type="end" spacing={5} valign="center">
												<button
													class="shell-icon-btn sm"
													focusable
													disabled={out.scale <= 0.5}
													aria-label={`Decrease scale of ${out.name}`}
													tooltip="Decrease scale by 5%"
													onclick={() =>
														applyOutputScaleWithConfirm(
															out,
															Math.max(0.5, Math.round((out.scale - 0.05) * 100) / 100)
														)}
												>
													<MatIcon name="remove" size={14} />
												</button>
												<label width-request={44} xalign={0.5} class="shell-num">
													{formatScalePercent(out.scale)}
												</label>
												<button
													class="shell-icon-btn sm"
													focusable
													disabled={out.scale >= 3.0}
													aria-label={`Increase scale of ${out.name}`}
													tooltip="Increase scale by 5%"
													onclick={() =>
														applyOutputScaleWithConfirm(
															out,
															Math.min(3.0, Math.round((out.scale + 0.05) * 100) / 100)
														)}
												>
													<MatIcon name="add" size={14} />
												</button>
											</box>
										</centerbox>

										<grid column-homogeneous column-spacing={4}>
											{#each SCALE_PRESETS as preset, idx (preset)}
												{@const isPreset = Math.abs(out.scale - preset) < 0.03}
												<button
													col={idx}
													row={0}
													class="shell-chip sm disp-scale-preset-btn"
													class:on={isPreset}
													hexpand
													focusable
													aria-pressed={isPreset}
													aria-label={`Set scale to ${formatScalePercent(preset)}`}
													onclick={() => applyOutputScaleWithConfirm(out, preset)}
												>
													{formatScalePercent(preset)}
												</button>
											{/each}
										</grid>
									</box>

									<!-- GROUP C: ROTATION, VRR & HDR / PRIMARY -->
									<box class="shell-card disp-ctrl-card" orientation="vertical" spacing={8}>
										<box orientation="vertical" spacing={5}>
											<centerbox class="disp-ctrl-row-header">
												<box type="start" spacing={6} valign="center">
													<MatIcon name="screen_rotation_alt" size={14} class="shell-primary-icon" />
													<label class="shell-pop-sub">Rotation</label>
												</box>
												<label type="end" class="shell-pop-sub shell-num">
													{orientationDescription(out.transform)} · {formatTransformLabel(out.transform)}
												</label>
											</centerbox>
											<SegmentedControl
												label={`Rotation for ${out.name}`}
												options={ROTATION_OPTIONS}
												value={out.transform}
												onchange={(rot: OutputTransform) =>
													applyOutputTransformWithConfirm(out, rot)}
											/>
										</box>

										{#if out.vrrSupported}
											<box class="disp-card-divider" hexpand />
											<box orientation="vertical" spacing={6}>
												<centerbox>
													<box type="start" spacing={6} valign="center">
														<MatIcon
															name="sync"
															size={14}
															class={activeVrrMode !== 'off' ? 'shell-primary-icon' : 'shell-muted'}
														/>
														<label class="shell-pop-sub">Adaptive Sync (VRR)</label>
													</box>
													<label type="end" class="shell-pop-sub">
														{activeVrrMode === 'on-demand'
															? 'Fullscreen'
															: activeVrrMode === 'on'
																? 'Always On'
																: 'Off'}
													</label>
												</centerbox>
												<SegmentedControl
													label={`Adaptive Sync mode for ${out.name}`}
													options={VRR_OPTIONS}
													value={activeVrrMode}
													onchange={(mode: VrrMode) => applyVrrMode(out, mode)}
												/>
											</box>
										{/if}

										<box class="disp-card-divider" hexpand />
										<box spacing={6} homogeneous>
											<box class="disp-cap-row" spacing={6} valign="center">
												<MatIcon
													name={out.focused ? 'star' : 'monitor'}
													size={14}
													class={out.focused ? 'shell-primary-icon' : 'shell-muted'}
												/>
												<box orientation="vertical" spacing={0}>
													<label xalign={0} class="shell-pop-sub">Primary</label>
													<label xalign={0} class="shell-num">
														{out.focused ? 'Active' : 'Secondary'}
													</label>
												</box>
											</box>
											<box class="disp-cap-row" spacing={6} valign="center">
												<MatIcon
													name={nightLight?.hdrConflict ? 'hdr_on' : 'hdr_off'}
													size={14}
													class={nightLight?.hdrConflict ? 'shell-warn-icon' : 'shell-muted'}
												/>
												<box orientation="vertical" spacing={0}>
													<label xalign={0} class="shell-pop-sub">Dynamic Range</label>
													<label xalign={0} class="shell-num">
														{nightLight?.hdrConflict ? 'HDR Active' : 'SDR'}
													</label>
												</box>
											</box>
										</box>
									</box>
								{/if}
							</box>
						{/if}
					</box>
				{/if}
			</box>
		{/snippet}

		{#if presentation === 'settings'}
			{@render panelBody()}
		{:else}
			<scrolledwindow
				vexpand={presentation !== 'popover'}
				min-content-height={presentation === 'subpage' ? 280 : undefined}
				max-content-height={presentation === 'subpage'
					? popoverMaxBodyHeight(monitorHeight, 460)
					: presentation === 'popover'
						? popoverMaxBodyHeight(monitorHeight, 460)
						: undefined}
				propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
				vscrollbar-policy="automatic"
				hscrollbar-policy="never"
			>
				<box orientation="vertical" margin-end={8} margin-bottom={4}>
					{@render panelBody()}
				</box>
			</scrolledwindow>
		{/if}
	{/if}
</box>
