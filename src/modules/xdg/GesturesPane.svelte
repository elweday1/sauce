<script lang="ts">
	/**
	 * Compositor-Agnostic Gestures Settings (`src/modules/xdg/GesturesPane.svelte`).
	 *
	 * - Subscribes to retained `compositor:gestures` state and emits `compositor:gestures:patch`.
	 * - Streams live `compositor:gesture` progress events into the Live Gesture Tester at the top.
	 * - Allows full customization of sensitivity, deadzone, commit threshold, velocity threshold,
	 *   axis lock ratio, touchscreen edge zone, hot corners, touchpad swipes, and edge swipes.
	 */
	import { onDestroy } from 'svelte';
	import type { ModuleContext } from '#host';
	import { createRetainedValue, MatIcon, SelectBox, Slider, type SelectBoxOption } from '#ui';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';

	type GestureDevice = 'touchpad' | 'touchscreen' | 'any';
	type GestureKind = 'swipe' | 'edge_swipe';
	type GestureDirection = 'up' | 'down' | 'left' | 'right';
	type GestureEdge = 'top' | 'bottom' | 'left' | 'right';
	type BuiltInAction =
		| 'view_scroll'
		| 'workspace_switch'
		| 'overview_toggle'
		| 'close_window'
		| 'maximize_column'
		| 'toggle_floating'
		| 'switch_workspace_up'
		| 'switch_workspace_down'
		| 'focus_column_left'
		| 'focus_column_right';

	type GestureAction =
		| { type: 'built_in'; action: BuiltInAction }
		| { type: 'spawn'; command: string[] }
		| { type: 'stream'; id: string };

	interface GestureBindSpec {
		id: string;
		enabled: boolean;
		device: GestureDevice;
		kind: GestureKind;
		fingers: number;
		direction: GestureDirection;
		edge?: GestureEdge | null;
		action: GestureAction;
		invert: boolean;
		sensitivity?: number | null;
		threshold?: number | null;
	}

	interface GesturesConfig {
		enabled: boolean;
		natural_direction: boolean;
		sensitivity: number;
		deadzone_px: number;
		commit_threshold: number;
		velocity_threshold: number;
		axis_lock_ratio: number;
		edge_zone_px: number;
		bindings: GestureBindSpec[];
	}

	interface RetainedGesturesState {
		backend: string;
		writable: boolean;
		hotCornersOff: boolean;
		gestures: GesturesConfig | null;
	}

	interface LiveGestureEvent {
		id: string;
		device: string;
		kind: string;
		fingers: number;
		direction: string;
		phase: string;
		progress: number;
		delta: number;
		velocity: number;
		committed: boolean;
	}

	const DEFAULT_BINDINGS: GestureBindSpec[] = [
		{ id: 'tp-3f-left', enabled: true, device: 'touchpad', kind: 'swipe', fingers: 3, direction: 'left', action: { type: 'built_in', action: 'view_scroll' }, invert: false },
		{ id: 'tp-3f-right', enabled: true, device: 'touchpad', kind: 'swipe', fingers: 3, direction: 'right', action: { type: 'built_in', action: 'view_scroll' }, invert: false },
		{ id: 'tp-3f-up', enabled: true, device: 'touchpad', kind: 'swipe', fingers: 3, direction: 'up', action: { type: 'built_in', action: 'workspace_switch' }, invert: false },
		{ id: 'tp-3f-down', enabled: true, device: 'touchpad', kind: 'swipe', fingers: 3, direction: 'down', action: { type: 'built_in', action: 'workspace_switch' }, invert: false },
		{ id: 'tp-4f-up', enabled: true, device: 'touchpad', kind: 'swipe', fingers: 4, direction: 'up', action: { type: 'built_in', action: 'overview_toggle' }, invert: false },
		{ id: 'tp-4f-down', enabled: true, device: 'touchpad', kind: 'swipe', fingers: 4, direction: 'down', action: { type: 'stream', id: 'shell:control-center' }, invert: false },
		{ id: 'tp-4f-left', enabled: true, device: 'touchpad', kind: 'swipe', fingers: 4, direction: 'left', action: { type: 'stream', id: 'shell:notifications' }, invert: false },
		{ id: 'ts-edge-bottom', enabled: true, device: 'touchscreen', kind: 'edge_swipe', fingers: 1, direction: 'up', edge: 'bottom', action: { type: 'built_in', action: 'overview_toggle' }, invert: false },
		{ id: 'ts-edge-top', enabled: true, device: 'touchscreen', kind: 'edge_swipe', fingers: 1, direction: 'down', edge: 'top', action: { type: 'stream', id: 'shell:control-center' }, invert: false },
		{ id: 'ts-edge-right', enabled: true, device: 'touchscreen', kind: 'edge_swipe', fingers: 1, direction: 'left', edge: 'right', action: { type: 'stream', id: 'shell:notifications' }, invert: false }
	];

	const DEFAULT_GESTURES: GesturesConfig = {
		enabled: true,
		natural_direction: true,
		sensitivity: 1.0,
		deadzone_px: 16,
		commit_threshold: 0.38,
		velocity_threshold: 1.2,
		axis_lock_ratio: 1.25,
		edge_zone_px: 28,
		bindings: DEFAULT_BINDINGS
	};

	const INITIAL_FALLBACK: RetainedGesturesState = {
		backend: 'none',
		writable: false,
		hotCornersOff: false,
		gestures: DEFAULT_GESTURES
	};

	const ACTION_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'builtin:view_scroll', label: 'Column Scroll (1:1)' },
		{ value: 'builtin:workspace_switch', label: 'Workspace Switch (1:1)' },
		{ value: 'builtin:overview_toggle', label: 'Overview (1:1)' },
		{ value: 'stream:shell:control-center', label: 'Control Center (Live Drag)' },
		{ value: 'stream:shell:notifications', label: 'Notifications (Live Drag)' },
		{ value: 'stream:shell:launcher', label: 'Launcher (Live Drag)' },
		{ value: 'stream:shell:radial-menu', label: 'Radial Menu (Live Drag)' },
		{ value: 'builtin:close_window', label: 'Close Window' },
		{ value: 'builtin:maximize_column', label: 'Maximize Column' },
		{ value: 'builtin:toggle_floating', label: 'Toggle Floating' },
		{ value: 'builtin:switch_workspace_up', label: 'Switch Workspace Up' },
		{ value: 'builtin:switch_workspace_down', label: 'Switch Workspace Down' },
		{ value: 'builtin:focus_column_left', label: 'Focus Column Left' },
		{ value: 'builtin:focus_column_right', label: 'Focus Column Right' },
		{ value: 'spawn', label: 'Custom Command…' }
	];

	const EDGE_ACTION_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'none', label: 'Disabled' },
		...ACTION_OPTIONS
	];

	const FINGER_OPTIONS: readonly SelectBoxOption[] = [
		{ value: '3', label: '3 Fingers' },
		{ value: '4', label: '4 Fingers' }
	];

	const DIRECTION_OPTIONS: readonly SelectBoxOption[] = [
		{ value: 'up', label: 'Up' },
		{ value: 'down', label: 'Down' },
		{ value: 'left', label: 'Left' },
		{ value: 'right', label: 'Right' }
	];

	const EDGES: readonly { edge: GestureEdge; label: string; inward: GestureDirection; icon: string }[] = [
		{ edge: 'top', label: 'Top Edge (Swipe Down)', inward: 'down', icon: 'vertical_align_top' },
		{ edge: 'bottom', label: 'Bottom Edge (Swipe Up)', inward: 'up', icon: 'vertical_align_bottom' },
		{ edge: 'left', label: 'Left Edge (Swipe Right)', inward: 'right', icon: 'align_horizontal_left' },
		{ edge: 'right', label: 'Right Edge (Swipe Left)', inward: 'left', icon: 'align_horizontal_right' }
	];

	function actionToPreset(action: GestureAction): string {
		if (action.type === 'built_in') return `builtin:${action.action}`;
		if (action.type === 'stream') return `stream:${action.id}`;
		return 'spawn';
	}

	function presetToAction(preset: string, existingCmd = ''): GestureAction {
		if (preset.startsWith('builtin:')) {
			return { type: 'built_in', action: preset.slice('builtin:'.length) as BuiltInAction };
		}
		if (preset.startsWith('stream:')) {
			return { type: 'stream', id: preset.slice('stream:'.length) };
		}
		const parts = existingCmd.trim().split(/\s+/).filter(Boolean);
		return { type: 'spawn', command: parts.length > 0 ? parts : ['true'] };
	}

	function dirIcon(dir: GestureDirection): string {
		if (dir === 'up') return 'arrow_upward';
		if (dir === 'down') return 'arrow_downward';
		if (dir === 'left') return 'arrow_back';
		return 'arrow_forward';
	}

	function cap(s: string): string {
		return s ? s[0]!.toUpperCase() + s.slice(1) : '';
	}

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	const retained = $derived(
		createRetainedValue<RetainedGesturesState>(ctx ?? null, 'compositor:gestures', INITIAL_FALLBACK)
	);
	const state = $derived(retained.active ? retained.value : INITIAL_FALLBACK);
	const cfg = $derived<GesturesConfig>(state.gestures ?? DEFAULT_GESTURES);
	const writable = $derived(Boolean(state.writable));

	let status = $state<PaneStatus | null>(null);
	let liveEvent = $state<LiveGestureEvent | null>(null);
	let sliderPreview = $state<Partial<GesturesConfig>>({});
	let previewTimer: ReturnType<typeof setTimeout> | null = null;
	let newFingers = $state('4');
	let newDirection = $state<GestureDirection>('right');

	function clearPreviewSoon() {
		if (previewTimer) clearTimeout(previewTimer);
		previewTimer = setTimeout(() => {
			sliderPreview = {};
			previewTimer = null;
		}, 280);
	}

	onDestroy(() => {
		if (previewTimer) clearTimeout(previewTimer);
	});

	$effect(() => {
		if (!ctx?.on) return;
		return ctx.on<LiveGestureEvent>('compositor:gesture', (ev) => {
			if (ev && typeof ev === 'object') {
				liveEvent = ev;
			}
		});
	});

	function emitPatch(patch: Record<string, unknown>, isPreview = false): void {
		if (!ctx?.emit || !writable) return;
		ctx.emit('compositor:gestures:patch', patch);
		if (!isPreview) {
			status = { tone: 'ok', text: 'Gesture settings updated' };
		}
	}

	function updateBindings(next: GestureBindSpec[]): void {
		emitPatch({ bindings: next });
	}

	function patchBinding(id: string, updater: (b: GestureBindSpec) => GestureBindSpec): void {
		updateBindings(cfg.bindings.map((b) => (b.id === id ? updater(b) : b)));
	}

	function removeBinding(id: string): void {
		updateBindings(cfg.bindings.filter((b) => b.id !== id));
	}

	function addTouchpadBinding(): void {
		const fingers = Number(newFingers) === 3 ? 3 : 4;
		const direction = newDirection;
		const id = `tp-${fingers}f-${direction}-${Date.now().toString(36).slice(-4)}`;
		const next: GestureBindSpec = {
			id,
			enabled: true,
			device: 'touchpad',
			kind: 'swipe',
			fingers,
			direction,
			action: { type: 'stream', id: 'shell:launcher' },
			invert: false
		};
		updateBindings([...cfg.bindings, next]);
	}

	function resetDefaults(): void {
		emitPatch({
			enabled: DEFAULT_GESTURES.enabled,
			natural_direction: DEFAULT_GESTURES.natural_direction,
			sensitivity: DEFAULT_GESTURES.sensitivity,
			deadzone_px: DEFAULT_GESTURES.deadzone_px,
			commit_threshold: DEFAULT_GESTURES.commit_threshold,
			velocity_threshold: DEFAULT_GESTURES.velocity_threshold,
			axis_lock_ratio: DEFAULT_GESTURES.axis_lock_ratio,
			edge_zone_px: DEFAULT_GESTURES.edge_zone_px,
			bindings: DEFAULT_BINDINGS.map((b) => ({ ...b }))
		});
		status = { tone: 'ok', text: 'Gestures reset to defaults' };
	}

	function setEdgeAction(edge: GestureEdge, inward: GestureDirection, preset: string): void {
		const existing = cfg.bindings.find((b) => b.kind === 'edge_swipe' && b.edge === edge);
		if (preset === 'none') {
			if (existing) removeBinding(existing.id);
			return;
		}
		const action = presetToAction(preset);
		if (existing) {
			patchBinding(existing.id, (b) => ({ ...b, enabled: true, action }));
		} else {
			updateBindings([
				...cfg.bindings,
				{
					id: `ts-edge-${edge}`,
					enabled: true,
					device: 'touchscreen',
					kind: 'edge_swipe',
					fingers: 1,
					direction: inward,
					edge,
					action,
					invert: false
				}
			]);
		}
	}

	const touchpadBindings = $derived(
		cfg.bindings.filter((b) => b.kind === 'swipe')
	);

	const sensShown = $derived(sliderPreview.sensitivity ?? cfg.sensitivity);
	const deadzoneShown = $derived(sliderPreview.deadzone_px ?? cfg.deadzone_px);
	const commitShown = $derived(sliderPreview.commit_threshold ?? cfg.commit_threshold);
	const velocityShown = $derived(sliderPreview.velocity_threshold ?? cfg.velocity_threshold);
	const axisRatioShown = $derived(sliderPreview.axis_lock_ratio ?? cfg.axis_lock_ratio);
	const edgeZoneShown = $derived(sliderPreview.edge_zone_px ?? cfg.edge_zone_px);
</script>

<box orientation="vertical" spacing={18} hexpand={true}>
	{#if !writable}
		<StatusBanner
			status={{
				tone: 'warn',
				text: `Gesture engine unavailable (${state.backend})`,
				detail: 'Restart sauce-compositor after building to enable customizable live gestures and IPC streaming.'
			}}
		/>
	{/if}

	<StatusBanner {status} ondismiss={() => (status = null)} />

	<!-- Live Gesture Tester -->
	<adw-preferencesgroup
		title="Live Gesture Tester"
		description="Swipe with 3–4 fingers or drag from a touchscreen edge to preview normalized progress live"
	>
		<adw-actionrow
			title={liveEvent
				? `${cap(liveEvent.device)} · ${liveEvent.fingers}f ${cap(liveEvent.direction)} (${liveEvent.phase})`
				: 'Waiting for gesture…'}
			subtitle={liveEvent
				? `Target: ${liveEvent.id} · Velocity: ${liveEvent.velocity.toFixed(2)}/s${liveEvent.committed ? ' · Committed' : ''}`
				: 'Perform a swipe gesture to verify direction, deadzone, and commit threshold'}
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
				<MatIcon name="swipe" size={17} center />
			</box>
			<box type="suffix" spacing={10} valign="center" width-request={200}>
				<progressbar
					fraction={Math.max(0, Math.min(1, liveEvent?.progress ?? 0))}
					hexpand={true}
					valign="center"
				/>
				<label
					label={`${Math.round((liveEvent?.progress ?? 0) * 100)}%`}
					width-chars={4}
					xalign={1}
				/>
			</box>
		</adw-actionrow>
	</adw-preferencesgroup>

	<!-- Global Tuning -->
	<adw-preferencesgroup
		title="Global Tuning"
		description="Shared feel, thresholds, and edge capture geometry across touchpad and touchscreen"
	>
		<adw-switchrow
			title="Enable Gesture Engine"
			subtitle="Handle configured multi-finger swipes and touchscreen edge drags"
			active={cfg.enabled}
			sensitive={writable}
			onchange={(next: boolean) => {
				if (next !== cfg.enabled) emitPatch({ enabled: next });
			}}
		>
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="touch_app" size={17} center />
			</box>
		</adw-switchrow>

		<adw-switchrow
			title="Natural Direction"
			subtitle="Match built-in scroll and workspace gestures to physical finger direction"
			active={cfg.natural_direction}
			sensitive={writable}
			onchange={(next: boolean) => {
				if (next !== cfg.natural_direction) emitPatch({ natural_direction: next });
			}}
		>
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="swap_vert" size={17} center />
			</box>
		</adw-switchrow>

		<adw-actionrow title="Sensitivity" subtitle="Travel multiplier for drag distance and live panel progress">
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="speed" size={17} center />
			</box>
			<box type="suffix" valign="center" width-request={220}>
				<Slider
					value={sensShown}
					min={0.25}
					max={3}
					step={0.05}
					size="sm"
					disabled={!writable}
					label="Gesture Sensitivity"
					valueText={`${sensShown.toFixed(2)}×`}
					oninput={(v: number) => {
						sliderPreview = { ...sliderPreview, sensitivity: v };
					}}
					onchange={(v: number) => {
						sliderPreview = { ...sliderPreview, sensitivity: v };
						emitPatch({ sensitivity: Number(v.toFixed(2)) });
						clearPreviewSoon();
					}}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Deadzone" subtitle="Minimum travel before locking a gesture direction">
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="open_with" size={17} center />
			</box>
			<box type="suffix" valign="center" width-request={220}>
				<Slider
					value={deadzoneShown}
					min={4}
					max={64}
					step={1}
					size="sm"
					disabled={!writable}
					label="Gesture Deadzone"
					valueText={`${Math.round(deadzoneShown)} px`}
					oninput={(v: number) => {
						sliderPreview = { ...sliderPreview, deadzone_px: v };
					}}
					onchange={(v: number) => {
						sliderPreview = { ...sliderPreview, deadzone_px: v };
						emitPatch({ deadzone_px: Math.round(v) });
						clearPreviewSoon();
					}}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Commit Threshold" subtitle="Progress required to keep a panel open or trigger an action on release">
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="check_circle" size={17} center />
			</box>
			<box type="suffix" valign="center" width-request={220}>
				<Slider
					value={commitShown}
					min={0.15}
					max={0.85}
					step={0.01}
					size="sm"
					disabled={!writable}
					label="Commit Threshold"
					valueText={`${Math.round(commitShown * 100)}%`}
					oninput={(v: number) => {
						sliderPreview = { ...sliderPreview, commit_threshold: v };
					}}
					onchange={(v: number) => {
						sliderPreview = { ...sliderPreview, commit_threshold: v };
						emitPatch({ commit_threshold: Number(v.toFixed(2)) });
						clearPreviewSoon();
					}}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Flick Velocity Threshold" subtitle="Fast swipe speed (progress/sec) that commits even below threshold">
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="bolt" size={17} center />
			</box>
			<box type="suffix" valign="center" width-request={220}>
				<Slider
					value={velocityShown}
					min={0.2}
					max={5}
					step={0.1}
					size="sm"
					disabled={!writable}
					label="Flick Velocity Threshold"
					valueText={`${velocityShown.toFixed(1)}/s`}
					oninput={(v: number) => {
						sliderPreview = { ...sliderPreview, velocity_threshold: v };
					}}
					onchange={(v: number) => {
						sliderPreview = { ...sliderPreview, velocity_threshold: v };
						emitPatch({ velocity_threshold: Number(v.toFixed(1)) });
						clearPreviewSoon();
					}}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Axis Lock Ratio" subtitle="Prevents accidental diagonal misfires between horizontal and vertical swipes">
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="straighten" size={17} center />
			</box>
			<box type="suffix" valign="center" width-request={220}>
				<Slider
					value={axisRatioShown}
					min={1}
					max={2.5}
					step={0.05}
					size="sm"
					disabled={!writable}
					label="Axis Lock Ratio"
					valueText={`${axisRatioShown.toFixed(2)}×`}
					oninput={(v: number) => {
						sliderPreview = { ...sliderPreview, axis_lock_ratio: v };
					}}
					onchange={(v: number) => {
						sliderPreview = { ...sliderPreview, axis_lock_ratio: v };
						emitPatch({ axis_lock_ratio: Number(v.toFixed(2)) });
						clearPreviewSoon();
					}}
				/>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Touchscreen Edge Zone" subtitle="Capture thickness along all four screen edges">
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="border_outer" size={17} center />
			</box>
			<box type="suffix" valign="center" width-request={220}>
				<Slider
					value={edgeZoneShown}
					min={8}
					max={64}
					step={1}
					size="sm"
					disabled={!writable}
					label="Touchscreen Edge Zone"
					valueText={`${Math.round(edgeZoneShown)} px`}
					oninput={(v: number) => {
						sliderPreview = { ...sliderPreview, edge_zone_px: v };
					}}
					onchange={(v: number) => {
						sliderPreview = { ...sliderPreview, edge_zone_px: v };
						emitPatch({ edge_zone_px: Math.round(v) });
						clearPreviewSoon();
					}}
				/>
			</box>
		</adw-actionrow>
	</adw-preferencesgroup>

	<!-- Touchpad Swipes -->
	<adw-preferencesgroup
		title="Touchpad Swipes"
		description="Customize 3-finger and 4-finger swipe bindings, direction inversion, and live drag targets"
	>
		{#each touchpadBindings as bind (bind.id)}
			{@const preset = actionToPreset(bind.action)}
			<adw-actionrow
				title={`${bind.fingers}-finger ${cap(bind.direction)}`}
				subtitle={bind.action.type === 'spawn'
					? `Command: ${bind.action.command.join(' ')}`
					: bind.id}
			>
				<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
					<MatIcon name={dirIcon(bind.direction)} size={17} center />
				</box>
				<box type="suffix" spacing={8} valign="center">
					<SelectBox
						options={ACTION_OPTIONS}
						value={preset}
						disabled={!writable}
						ariaLabel={`Action for ${bind.fingers}-finger ${bind.direction}`}
						onchange={(next: string) => {
							const cmd = bind.action.type === 'spawn' ? bind.action.command.join(' ') : '';
							patchBinding(bind.id, (b) => ({ ...b, action: presetToAction(next, cmd) }));
						}}
					/>
					<button
						class={bind.invert ? 'flat suggested-action' : 'flat'}
						tooltip={bind.invert ? 'Direction inverted' : 'Invert direction'}
						aria-label={`Invert ${bind.id}`}
						sensitive={writable}
						onclick={() => patchBinding(bind.id, (b) => ({ ...b, invert: !b.invert }))}
					>
						<MatIcon name="swap_horiz" size={16} />
					</button>
					<switch
						active={bind.enabled}
						valign="center"
						sensitive={writable}
						aria-label={`Enable ${bind.id}`}
						onstate-set={(_w: any, next: boolean) => {
							patchBinding(bind.id, (b) => ({ ...b, enabled: next }));
							return false;
						}}
					/>
					<button
						class="flat destructive-action"
						tooltip="Remove binding"
						aria-label={`Delete ${bind.id}`}
						sensitive={writable}
						onclick={() => removeBinding(bind.id)}
					>
						<MatIcon name="delete" size={16} />
					</button>
				</box>
			</adw-actionrow>
			{#if bind.action.type === 'spawn'}
				<adw-actionrow title="Custom Command" subtitle="Executed when the gesture commits">
					<box type="suffix" spacing={8} valign="center" width-request={300}>
						<entry
							text={bind.action.command.join(' ')}
							placeholder-text="e.g. sauce call launcher toggle"
							hexpand={true}
							sensitive={writable}
							onactivate={(w: any) => {
								const raw = String(w?.get_text?.() ?? '').trim();
								const parts = raw.split(/\s+/).filter(Boolean);
								if (parts.length > 0) {
									patchBinding(bind.id, (b) => ({ ...b, action: { type: 'spawn', command: parts } }));
								}
							}}
						/>
					</box>
				</adw-actionrow>
			{/if}
		{/each}

		<adw-actionrow title="Add Touchpad Gesture" subtitle="Append a new multi-finger swipe binding">
			<box type="suffix" spacing={8} valign="center">
				<SelectBox
					options={FINGER_OPTIONS}
					value={newFingers}
					disabled={!writable}
					ariaLabel="Finger count"
					onchange={(v: string) => (newFingers = v)}
				/>
				<SelectBox
					options={DIRECTION_OPTIONS}
					value={newDirection}
					disabled={!writable}
					ariaLabel="Swipe direction"
					onchange={(v: string) => (newDirection = v as GestureDirection)}
				/>
				<button
					class="suggested-action"
					sensitive={writable}
					onclick={addTouchpadBinding}
				>
					<label label="Add" />
				</button>
			</box>
		</adw-actionrow>

		<adw-actionrow title="Reset to Defaults" subtitle="Restore default tuning values and 10 swipe/edge bindings">
			<box type="suffix" valign="center">
				<button
					class="flat"
					sensitive={writable}
					onclick={resetDefaults}
				>
					<label label="Reset Defaults" />
				</button>
			</box>
		</adw-actionrow>
	</adw-preferencesgroup>

	<!-- Touchscreen Edge Swipes & Hot Corners -->
	<adw-preferencesgroup
		title="Touchscreen Edges & Hot Corners"
		description="Configure inward edge-drag gestures on touchscreens and pointer hot corners"
	>
		{#each EDGES as item (item.edge)}
			{@const bind = cfg.bindings.find((b) => b.kind === 'edge_swipe' && b.edge === item.edge)}
			<adw-actionrow
				title={item.label}
				subtitle={bind ? (bind.enabled ? bind.id : 'Disabled') : 'Not assigned'}
			>
				<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
					<MatIcon name={item.icon} size={17} center />
				</box>
				<box type="suffix" spacing={8} valign="center">
					<SelectBox
						options={EDGE_ACTION_OPTIONS}
						value={bind && bind.enabled ? actionToPreset(bind.action) : 'none'}
						disabled={!writable}
						ariaLabel={`Action for ${item.label}`}
						onchange={(next: string) => setEdgeAction(item.edge, item.inward, next)}
					/>
				</box>
			</adw-actionrow>
		{/each}

		<adw-switchrow
			title="Disable Hot Corners"
			subtitle="Prevent pushing the pointer into screen corners from triggering overview"
			active={state.hotCornersOff}
			sensitive={writable}
			onchange={(next: boolean) => {
				if (next !== state.hotCornersOff) emitPatch({ hotCornersOff: next });
			}}
		>
			<box type="prefix" class="m3-pref-icon-well" hexpand={false} vexpand={false} width-request={34} height-request={34} valign="center" halign="center">
				<MatIcon name="highlight_off" size={17} center />
			</box>
		</adw-switchrow>
	</adw-preferencesgroup>
</box>
