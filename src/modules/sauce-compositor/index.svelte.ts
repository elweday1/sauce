/**
 * Sauce Wayland Compositor Capability Provider (`src/modules/sauce-compositor/index.svelte.ts`).
 *
 * Tier-1 `compositor` provider speaking native JSON-RPC + NDJSON `EventStream` over
 * `$SAUCE_COMPOSITOR_SOCKET` (`#sys/socket`):
 * - Pure `#sys/*`, `#host`, and `#ui` imports (no direct GTK/GI bindings).
 * - ZERO KDL file parsing or rewriting — all config reads/writes go through atomic
 *   `GetState`, `PatchState` (`ephemeral: true` for 60fps preview, `false` to commit),
 *   `ApplyState`, `SaveState`, `RevertState`, `AddBind`, `RemoveBind`, `AddWindowRule`,
 *   and `AddLayerRule`.
 * - Event-driven IPC hooks for `HotkeyOverlayRequested`, `ExitRequested`,
 *   `ScreenshotRequested`, `CustomBindTriggered`, `GamingModeChanged`, `StateChanged`,
 *   and `CompositorError`.
 * - Clean dormancy via `probe()` when `SAUCE_COMPOSITOR_SOCKET` is absent so stock Niri
 *   and Hyprland providers remain completely untouched.
 */

import {
	getExplicitSauceSocketPath,
	isSauceCompositorAvailable,
	SauceIpcClient,
	type SauceEventPayload,
	type SauceEventSubscription
} from './ipc.ts';
import {
	blurKernelPresetsPayload,
	findBlurKernelPreset
} from './blur-presets.ts';
import type {
	BindAction,
	BindSpec,
	CastSessionInfo,
	CompositorColorPickerFacet,
	CompositorContract,
	CompositorKeybindsFacet,
	CompositorKeyboardLayoutsFacet,
	CompositorLaunchOriginsFacet,
	CompositorOutputConfigFacet,
	CompositorOverviewFacet,
	CompositorScreencastFacet,
	CompositorSessionFacet,
	CompositorState,
	CompositorWindowCaptureFacet,
	GamingModeStatus,
	KeybindEntry,
	LayerRule,
	LogicalRect,
	OutputInfo,
	ScratchpadInfo,
	ShaderProgramSpec,
	ShaderSlot,
	ShaderSlotInfo,
	StatePatch,
	VisibleWindowRect,
	WindowId,
	WindowInfo,
	WindowRule,
	WorkspaceId,
	WorkspaceInfo,
	WorkspaceLayoutMode,
	WorkspaceLayoutModeWire
} from './types.ts';
import { formatBindAction } from './mapping.ts';
import {
	buildThemeStatePatch,
	applyOutputPatch,
	buildBindSpec,
	buildAnimationsPatch,
	buildInputPatch
} from './config-patch.ts';
import { monitors } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import { rgbFloatsToHex } from '#sys/util';
import { SignalScope } from '#ui/surface';
import type { WmColumnInfo } from '#ui';
import {
	createBrowserIconResolver,
	createClamshellWatcher,
	createNiriActionDispatchers,
	createNiriCoreFacets,
	createNiriProtocolStore,
	installWmEventBusBridge,
	type BrowserIconResolver,
	type ClamshellWatcher,
	type NiriActionDispatchers,
	type NiriProtocolStateSink,
	type NiriProtocolStore,
	type ReactiveEffectRunner,
	type WindowIconProvider
} from '#ui/lib/compositor-base.ts';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';

const runReactiveEffects: ReactiveEffectRunner = (setup) =>
	$effect.root(() => {
		setup((fn) => {
			$effect(fn);
		});
	});

/* ---------- Sauce Compositor Provider Implementation ---------- */

export class SauceCompositorProvider implements CompositorContract {
	readonly id = 'sauce-compositor';
	readonly apiVersion = HOST_API_VERSION;

	outputs = $state.raw<OutputInfo[]>([]);
	workspaces = $state.raw<WorkspaceInfo[]>([]);
	windows = $state.raw<WindowInfo[]>([]);
	columns = $state.raw<WmColumnInfo[]>([]);
	#focusedOutputName = $state<string>('');
	#focusedWindow = $state.raw<WindowInfo | null>(null);
	#isFullscreen = $state<boolean>(false);
	#overviewOpen = $state<boolean>(false);
	#touchpadEnabled = $state<boolean | undefined>(undefined);
	#keyboardLayoutNames = $state.raw<string[]>([]);
	#keyboardLayoutIdx = $state<number>(0);
	#casts = $state.raw<CastSessionInfo[]>([]);
	#liveState = $state.raw<CompositorState | null>(null);
	#gamingMode = $state<boolean>(false);
	#dwtEnabled = $state<boolean>(false);
	#minimizedWindowIds = $state.raw<number[]>([]);
	#browserCapRev = $state(0);
	#maximizedByOutput = $state<Record<string, boolean>>({});
	#maxOrTiledByOutput = $state<Record<string, boolean>>({});

	#ctx: ModuleContext;
	#ipc: SauceIpcClient;
	#layerRulesQueue: Promise<void> = Promise.resolve();
	#scope = new SignalScope();
	#started = false;
	#subscription: SauceEventSubscription | null = null;

	#clamshell: ClamshellWatcher;
	#browserIcons: BrowserIconResolver;
	#store: NiriProtocolStore<WorkspaceLayoutModeWire>;
	#actions: NiriActionDispatchers;

	// Retained state emitters for config bridge
	#emitInput: ((v: Record<string, unknown>) => unknown) | null = null;
	#emitGestures: ((v: Record<string, unknown>) => unknown) | null = null;
	#emitKeybinds: ((v: Record<string, unknown>) => unknown) | null = null;
	#emitLiveState: ((v: Record<string, unknown>) => unknown) | null = null;

	readonly overview: CompositorOverviewFacet;
	readonly keyboardLayouts: CompositorKeyboardLayoutsFacet;
	readonly outputConfig: CompositorOutputConfigFacet;
	readonly screencast: CompositorScreencastFacet;
	readonly colorPicker: CompositorColorPickerFacet;
	readonly windowCapture: CompositorWindowCaptureFacet;
	readonly keybinds: CompositorKeybindsFacet;
	readonly launchOrigins: CompositorLaunchOriginsFacet;
	readonly session: CompositorSessionFacet;

	constructor(ctx: ModuleContext, ipc?: SauceIpcClient) {
		this.#ctx = ctx;
		this.#ipc = ipc ?? new SauceIpcClient();

		const self = this;

		this.#clamshell = createClamshellWatcher({
			isStarted: () => this.#started,
			getOutputs: () => this.outputs,
			setOutputEnabled: (name, enabled) => this.#sendOutputAction(name, enabled ? 'On' : 'Off')
		});

		this.#browserIcons = createBrowserIconResolver({
			ctx,
			isStarted: () => this.#started,
			getProvider: () => this.#ctx.useOptional?.<WindowIconProvider>('browser'),
			getRevision: () => this.#browserCapRev,
			bumpRevision: () => {
				this.#browserCapRev += 1;
			},
			runEffects: runReactiveEffects
		});

		const sink: NiriProtocolStateSink<WorkspaceLayoutModeWire> = {
			get outputs() { return self.outputs; },
			set outputs(v) { self.outputs = v; },
			get workspaces() { return self.workspaces as any; },
			set workspaces(v) { self.workspaces = v; },
			get windows() { return self.windows; },
			set windows(v) { self.windows = v; },
			get columns() { return self.columns; },
			set columns(v) { self.columns = v; },
			get focusedOutputName() { return self.#focusedOutputName; },
			set focusedOutputName(v) { self.#focusedOutputName = v; },
			get focusedOutput() { return self.focusedOutput; },
			get focusedWindow() { return self.#focusedWindow; },
			set focusedWindow(v) { self.#focusedWindow = v; },
			get isFullscreen() { return self.#isFullscreen; },
			set isFullscreen(v) { self.#isFullscreen = v; },
			get overviewOpen() { return self.#overviewOpen; },
			set overviewOpen(v) { self.#overviewOpen = v; },
			get touchpadEnabled() { return self.#touchpadEnabled; },
			set touchpadEnabled(v) { self.#touchpadEnabled = v; },
			get keyboardLayoutNames() { return self.#keyboardLayoutNames; },
			set keyboardLayoutNames(v) { self.#keyboardLayoutNames = v; },
			get keyboardLayoutIdx() { return self.#keyboardLayoutIdx; },
			set keyboardLayoutIdx(v) { self.#keyboardLayoutIdx = v; },
			get casts() { return self.#casts; },
			set casts(v) { self.#casts = v; },
			get maximizedByOutput() { return self.#maximizedByOutput; },
			set maximizedByOutput(v) { self.#maximizedByOutput = v; },
			get maxOrTiledByOutput() { return self.#maxOrTiledByOutput; },
			set maxOrTiledByOutput(v) { self.#maxOrTiledByOutput = v; }
		};

		this.#store = createNiriProtocolStore<WorkspaceLayoutModeWire>({
			ctx,
			isStarted: () => this.#started,
			scheduleTimeout: (ms, fn) => this.#scope.timeout(ms, fn),
			sink,
			resolveWindowIcon: (id, appId, title, pid) =>
				this.#browserIcons.resolve(id, appId, title, pid),
			onOutputsUpdated: () => this.#clamshell.onOutputsUpdated(),
			fetchOutputs: () => this.#fetchOutputsOnce(),
			onConfigLoaded: () => {
				void this.#fetchOutputsOnce();
				void this.#refreshLiveState();
			}
		});

		this.#actions = createNiriActionDispatchers(
			(action) => this.#ipc.action(action),
			(idOrIdx) => this.#store.resolveWorkspaceReference(idOrIdx)
		);

		const coreFacets = createNiriCoreFacets({
			sendAction: (action) => this.#ipc.action(action),
			sendOutputAction: (output, action) => this.#sendOutputAction(output, action),
			sendRequest: (payload) => this.#ipc.request(payload),
			sink,
			onLaunchOriginError: (op, err, appId) => {
				if (op === 'setAppOrigin') {
					console.warn('[sauce-compositor] setAppOrigin failed:', appId, err);
				} else {
					console.warn(`[sauce-compositor] ${op} failed:`, err);
				}
			}
		});

		this.overview = coreFacets.overview;
		this.keyboardLayouts = coreFacets.keyboardLayouts;
		this.outputConfig = coreFacets.outputConfig;
		this.screencast = coreFacets.screencast;
		this.launchOrigins = coreFacets.launchOrigins;

		this.colorPicker = {
			async pickColor(): Promise<string | null> {
				try {
					const rgb = await self.#ipc.pickColor();
					return rgb ? rgbFloatsToHex(rgb) : null;
				} catch {
					return null;
				}
			}
		};

		this.windowCapture = {
			async pickWindow(): Promise<string | null> {
				try {
					const win = await self.#ipc.pickWindow();
					return win && typeof win.id === 'number' ? String(win.id) : null;
				} catch {
					return null;
				}
			},
			async screenshotWindow(windowId: string, path: string): Promise<boolean> {
				const cleanId = String(windowId ?? '').trim();
				const cleanPath = String(path ?? '').trim();
				const numId = Number(cleanId);
				if (!cleanPath || !Number.isFinite(numId)) return false;
				try {
					await self.#ipc.action({
						ScreenshotWindow: {
							id: Math.round(numId),
							write_to_disk: true,
							show_pointer: false,
							path: cleanPath
						}
					});
					return true;
				} catch {
					return false;
				}
			},
			listVisibleWindowRects(output: string): Promise<VisibleWindowRect[]> {
				return self.#store.listVisibleWindowRects(output, () => self.#ipc.windows());
			}
		};

		this.keybinds = {
			async listKeybinds(): Promise<KeybindEntry[]> {
				let state = self.#liveState;
				if (!state) {
					try {
						state = await self.getState();
					} catch {
						return [];
					}
				}
				return (state.keybinds ?? []).map((b) => {
					const fmt = formatBindAction(b.action);
					return {
						combo: b.key,
						action: fmt.label,
						category: fmt.category,
						allowWhenLocked: Boolean(b.allow_when_locked) || undefined
					};
				});
			}
		};

		this.session = {
			async quit(): Promise<void> {
				try {
					await self.#ipc.action({ Quit: { skip_confirmation: true } });
				} catch {
					// Compositor may close the IPC socket immediately on quit before sending a reply.
				}
			}
		};
	}

	/* ---------- Reactive Getters ---------- */

	get focusedOutput(): OutputInfo | null {
		if (this.outputs.length === 0) return null;
		const byName = this.#focusedOutputName
			? this.outputs.find((o) => o.name === this.#focusedOutputName)
			: undefined;
		return byName ?? this.outputs.find((o) => o.focused) ?? this.outputs[0] ?? null;
	}

	get focusedWindow(): WindowInfo | null {
		return this.#focusedWindow;
	}

	get isFullscreen(): boolean {
		return this.#isFullscreen;
	}

	get touchpadEnabled(): boolean | undefined {
		return this.#touchpadEnabled;
	}

	get liveState(): CompositorState | null {
		return this.#liveState;
	}

	get gamingMode(): boolean {
		return this.#gamingMode;
	}

	get gamingModeActive(): boolean {
		return this.#gamingMode;
	}

	get dwtEnabled(): boolean {
		return this.#dwtEnabled;
	}

	get minimizedWindowIds(): readonly number[] {
		return this.#minimizedWindowIds;
	}

	hasMaximizedOn(output: string): boolean {
		if (!output || this.#overviewOpen) return false;
		return Boolean(this.#maximizedByOutput[output]);
	}

	hasMaximizedOrTiledOn(output: string): boolean {
		if (!output) return false;
		return Boolean(this.#maxOrTiledByOutput[output]);
	}

	/* ---------- Tier-1 Live Atomic State API (Zero KDL) ---------- */

	#optNumId(id?: WindowId): number | null {
		if (id === undefined || id === null) return null;
		const n = Number(id);
		return Number.isFinite(n) ? n : null;
	}

	async getState(): Promise<CompositorState> {
		const state = await this.#ipc.getState();
		this.#liveState = state;
		this.#publishLiveStateTopics(state);
		return state;
	}

	patchState(patch: StatePatch, opts?: { ephemeral?: boolean }): Promise<void> {
		return this.#ipc.patchState(patch, opts);
	}

	async applyState(state: CompositorState): Promise<void> {
		await this.#ipc.applyState(state);
		this.#liveState = state;
		this.#publishLiveStateTopics(state);
	}

	saveState(): Promise<string> {
		return this.#ipc.saveState();
	}

	revertState(): Promise<void> {
		return this.#ipc.revertState();
	}

	addBind(spec: BindSpec): Promise<void> {
		return this.#ipc.addBind(spec);
	}

	removeBind(key: string): Promise<void> {
		return this.#ipc.removeBind(key);
	}

	addWindowRule(rule: WindowRule): Promise<void> {
		return this.#ipc.addWindowRule(rule);
	}

	addLayerRule(rule: LayerRule): Promise<void> {
		return this.#ipc.addLayerRule(rule);
	}

	async updateLayerRules(
		updater: (current: Array<Record<string, any>>) => Array<Record<string, any>> | null | undefined,
		opts?: { ephemeral?: boolean; save?: boolean }
	): Promise<boolean> {
		const run = async (): Promise<boolean> => {
			const live = await this.getState();
			const current = Array.isArray(live?.layer_rules)
				? (live.layer_rules as Array<Record<string, any>>)
				: [];
			const next = updater(current);
			if (!next) return false;
			const ephemeral = Boolean(opts?.ephemeral);
			await this.patchState({ layer_rules: next as LayerRule[] }, { ephemeral });
			if (!ephemeral && opts?.save !== false) {
				await this.saveState();
			}
			return true;
		};
		const task = this.#layerRulesQueue.then(run, run);
		this.#layerRulesQueue = task.then(
			() => undefined,
			() => undefined
		);
		return task;
	}

	/* ---------- Phase 2: Hybrid Layouts, Sticky, Scratchpads, Minimize, DWT, Gaming Mode ---------- */

	setWindowSticky(sticky: boolean, id?: WindowId): Promise<void> {
		return this.#ipc.setWindowSticky(Boolean(sticky), this.#optNumId(id));
	}

	toggleWindowSticky(id?: WindowId): Promise<void> {
		return this.#ipc.toggleWindowSticky(this.#optNumId(id));
	}

	toggleWindowAboveFullscreen(id?: WindowId): Promise<void> {
		return this.#ipc.toggleWindowAboveFullscreen(this.#optNumId(id));
	}

	setWorkspaceLayout(mode: WorkspaceLayoutMode, reference?: WorkspaceId): Promise<void> {
		return this.#ipc.setWorkspaceLayout(
			mode,
			reference !== undefined ? this.#store.resolveWorkspaceReference(reference) : null
		);
	}

	cycleWorkspaceLayout(reference?: WorkspaceId): Promise<void> {
		return this.#ipc.cycleWorkspaceLayout(
			reference !== undefined ? this.#store.resolveWorkspaceReference(reference) : null
		);
	}

	toggleScratchpad(name: string): Promise<void> {
		return this.#ipc.toggleScratchpad(name);
	}

	moveWindowToScratchpad(name: string, id?: WindowId): Promise<void> {
		return this.#ipc.moveWindowToScratchpad(name, this.#optNumId(id));
	}

	listScratchpads(): Promise<ScratchpadInfo[]> {
		return this.#ipc.listScratchpads();
	}

	minimizeWindow(id?: WindowId, targetRect?: LogicalRect): Promise<void> {
		return this.#ipc.minimizeWindow(this.#optNumId(id), targetRect ?? null);
	}

	async unminimizeWindow(id: WindowId, originRect?: LogicalRect): Promise<void> {
		const numId = this.#optNumId(id);
		if (numId === null) return;
		await this.#ipc.unminimizeWindow(numId, originRect ?? null);
	}

	startTabDrag(id?: WindowId): Promise<void> {
		return this.#ipc.startTabDrag(this.#optNumId(id));
	}

	toggleDwt(): Promise<void> {
		return this.#ipc.toggleDwt();
	}

	setDwt(enabled: boolean): Promise<void> {
		return this.#ipc.setDwt(Boolean(enabled));
	}

	setGamingMode(enabled: boolean | null): Promise<void> {
		return this.#ipc.setGamingMode(enabled);
	}

	async getGamingMode(): Promise<GamingModeStatus> {
		const status = await this.#ipc.getGamingMode();
		this.#gamingMode = status.active;
		return status;
	}

	/* ---------- Phase 3: Programmable GLSL Shader Pipeline & Luminance Probes ---------- */

	setShader(slot: ShaderSlot, spec: ShaderProgramSpec): Promise<void> {
		return this.#ipc.setShader(slot, spec);
	}

	clearShader(slot: ShaderSlot): Promise<void> {
		return this.#ipc.clearShader(slot);
	}

	listShaders(): Promise<ShaderSlotInfo[]> {
		return this.#ipc.listShaders();
	}

	registerLuminanceProbe(id: string, rect: LogicalRect): Promise<void> {
		return this.#ipc.registerLuminanceProbe(id, rect);
	}

	unregisterLuminanceProbe(id: string): Promise<void> {
		return this.#ipc.unregisterLuminanceProbe(id);
	}

	/* ---------- Lifecycle ---------- */

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		this.#scope.add(
			monitors.subscribe(() => {
				if (!this.#started) return;
				this.#store.scheduleOutputsRefresh(60);
			})
		);

		void this.#clamshell.start();
		this.#browserIcons.watch(this.#scope, () => this.#store.markWindowsDirty());
		installWmEventBusBridge({
			ctx: this.#ctx,
			scope: this.#scope,
			backend: 'sauce-compositor',
			overviewSupported: true,
			containerChromeSupported: true,
			runEffects: runReactiveEffects,
			getWorkspaces: () => this.workspaces,
			getWindows: () => this.windows,
			getFocusedWindow: () => this.focusedWindow,
			getOutputs: () => this.outputs,
			getFocusedOutput: () => this.focusedOutput,
			getColumns: () => this.columns,
			getIsFullscreen: () => this.isFullscreen,
			getOverviewOpen: () => this.#overviewOpen,
			getKeyboardLayouts: () => this.#keyboardLayoutNames,
			getKeyboardLayoutIdx: () => this.#keyboardLayoutIdx,
			getScreencastCasts: () => this.#casts,
			getMaximizedByOutput: () => this.#maximizedByOutput,
			getMaxOrTiledByOutput: () => this.#maxOrTiledByOutput,
			getGamingMode: () => this.#gamingMode,
			focusWorkspace: (id) => this.focusWorkspace(id),
			focusWindow: (id) => this.focusWindow(id),
			closeWindow: (id) => this.closeWindow(id),
			moveWindowToWorkspace: (winId, wsId) => this.moveWindowToWorkspace(winId, wsId),
			toggleWindowFloating: (id) => this.toggleWindowFloating(id),
			toggleWindowFullscreen: (id) => this.toggleWindowFullscreen(id),
			setOutputsPower: (on) => this.setOutputsPower(on),
			overview: this.overview,
			keyboardLayouts: this.keyboardLayouts,
			outputConfig: this.outputConfig,
			screencast: this.screencast,
			launchOrigins: this.launchOrigins,
			session: this.session,
			sendNiriAction: (action) => this.#ipc.action(action),
			startTabDrag: (id) => this.startTabDrag(id),
			setWindowSticky: (sticky, id) => this.setWindowSticky(sticky, id),
			toggleWindowAboveFullscreen: (id) => this.toggleWindowAboveFullscreen(id),
			minimizeWindow: (id, targetRect) => this.minimizeWindow(id, targetRect),
			unminimizeWindow: (id, originRect) => this.unminimizeWindow(id, originRect)
		});
		this.#installConfigStateBridge();

		this.#subscription = this.#ipc.subscribe((ev) => this.#ingestEvent(ev), {
			onConnect: () => {
				if (!this.#started) return;
				void this.#fetchOutputsOnce();
				void this.#refreshLiveState();
			}
		});
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#clamshell.dispose();
		this.#store.reset();
		this.#maximizedByOutput = {};
		this.#maxOrTiledByOutput = {};
		this.#focusedWindow = null;
		this.#isFullscreen = false;
		this.#liveState = null;
		this.#gamingMode = false;
		this.#dwtEnabled = false;
		this.#minimizedWindowIds = [];

		if (this.#subscription) {
			this.#subscription.close();
			this.#subscription = null;
		}
		this.#ipc.dispose();
		this.#scope.dispose();
	}

	/* ---------- Live State & Zero-KDL Config Event-Bus Bridge ---------- */

	async #refreshLiveState(): Promise<void> {
		if (!this.#started) return;
		try {
			const state = await this.#ipc.getState();
			if (!this.#started) return;
			this.#liveState = state;
			this.#publishLiveStateTopics(state);
		} catch {
			// Transient error on initial connect — retried on StateChanged or next request
		}
	}

	#publishLiveStateTopics(state: CompositorState): void {
		this.#emitLiveState?.({ backend: 'sauce-compositor', state });
		if (state.input) {
			this.#emitInput?.({
				backend: 'sauce-compositor',
				writable: true,
				xkbLayout: state.input.xkb_layout,
				xkbVariant: state.input.xkb_variant,
				xkbOptions: state.input.xkb_options ?? '',
				repeatDelay: state.input.repeat_delay,
				repeatRate: state.input.repeat_rate,
				focusFollowsMouse: state.input.focus_follows_mouse,
				warpMouseToFocus: state.input.warp_mouse_to_focus,
				touchpadTap: state.input.touchpad_tap,
				touchpadNaturalScroll: state.input.touchpad_natural_scroll,
				touchpadDwt: state.input.touchpad_dwt,
				mouseAccelSpeed: state.input.mouse_accel_speed,
				mouseNaturalScroll: state.input.mouse_natural_scroll
			});
			this.#emitGestures?.({
				backend: 'sauce-compositor',
				writable: true,
				hotCornersOff: Boolean(state.input.hot_corners_off),
				gestures: state.input.gestures ?? null
			});
		}
		if (Array.isArray(state.keybinds)) {
			this.#emitKeybinds?.({
				backend: 'sauce-compositor',
				writable: true,
				binds: state.keybinds.map((b) => {
					const fmt = formatBindAction(b.action);
					return {
						key: b.key,
						action: fmt.label,
						category: fmt.category,
						allowWhenLocked: Boolean(b.allow_when_locked)
					};
				})
			});
		}
	}

	#installConfigStateBridge(): void {
		const ctx = this.#ctx;
		if (!ctx.on) return;

		const reg = (topic: string) =>
			ctx.register?.<Record<string, unknown>>(topic, { retain: true, singleton: true });
		const regInput = reg('compositor:input');
		const regGestures = reg('compositor:gestures');
		const regKeybinds = reg('compositor:keybinds');
		const regState = reg('compositor:state');
		const regBlurKernel = reg('compositor:blur-kernel');
		const regOptics = reg('compositor:optics');

		const onLive = <T>(topic: string, fn: (payload: T) => void) => {
			this.#scope.add(
				ctx.on<T>(topic, (payload) => {
					if (this.#started) fn(payload);
				})
			);
		};
		const persistAndRefresh = (patch: StatePatch) => {
			void this.patchState(patch, { ephemeral: false })
				.then(() => this.saveState())
				.then(() => this.#refreshLiveState())
				.catch(() => {});
		};
		const isMainOpticsRule = (r: any) =>
			!r?.app_id && !r?.title && typeof r?.corner_radius === 'number' && r?.surface_shader?.enabled;

		let activeBlurKernel = 'default';
		regBlurKernel?.(blurKernelPresetsPayload(activeBlurKernel));

		const readOptics = () => {
			const s = this.#liveState as Record<string, any> | null;
			const rules: any[] = Array.isArray(s?.window_rules) ? s.window_rules : [];
			const mainRule = rules.find(isMainOpticsRule);
			return {
				borderWidth: typeof s?.layout?.border_width === 'number' ? s.layout.border_width : 2,
				cornerRadius: typeof mainRule?.corner_radius === 'number' ? mainRule.corner_radius : 16,
				glossStrength:
					typeof mainRule?.surface_shader?.uniforms?.strength?.Float === 'number'
						? mainRule.surface_shader.uniforms.strength.Float
						: 0.24,
				hasSurfaceShader: Boolean(mainRule?.surface_shader)
			};
		};
		regOptics?.(readOptics());

		this.#emitInput = regInput ? (v) => regInput(v) : null;
		this.#emitGestures = regGestures ? (v) => regGestures(v) : null;
		this.#emitKeybinds = regKeybinds ? (v) => regKeybinds(v) : null;
		this.#emitLiveState = regState
			? (v) => {
					regState(v);
					regOptics?.(readOptics());
				}
			: null;

		this.#scope.add(() => {
			for (const r of [regInput, regGestures, regKeybinds, regState, regBlurKernel, regOptics]) {
				r?.dispose();
			}
			this.#emitInput = null;
			this.#emitGestures = null;
			this.#emitKeybinds = null;
			this.#emitLiveState = null;
		});

		const clampNum = (v: unknown, min: number, max: number): number | undefined =>
			typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : undefined;

		onLive<{ borderWidth?: number; cornerRadius?: number; glossStrength?: number }>(
			'compositor:set-optics',
			(payload) => {
				if (!payload || typeof payload !== 'object') return;
				void (async () => {
					try {
						const state = (this.#liveState ?? (await this.getState())) as Record<string, any>;
						const patch: Record<string, any> = {};
						const bw = clampNum(payload.borderWidth, 0, 8);
						const cr = clampNum(payload.cornerRadius, 0, 32);
						const gs = clampNum(payload.glossStrength, 0, 1);
						if (bw !== undefined) patch.layout = { ...(state.layout ?? {}), border_width: bw };
						if (cr !== undefined || gs !== undefined) {
							const rules: any[] = Array.isArray(state.window_rules)
								? state.window_rules.map((r: any) => ({ ...r }))
								: [];
							const idx = rules.findIndex(isMainOpticsRule);
							if (idx >= 0) {
								const nextRule = { ...rules[idx] };
								if (cr !== undefined) nextRule.corner_radius = cr;
								if (gs !== undefined && nextRule.surface_shader) {
									nextRule.surface_shader = {
										...nextRule.surface_shader,
										uniforms: {
											...(nextRule.surface_shader.uniforms ?? {}),
											strength: { Float: gs }
										}
									};
								}
								rules[idx] = nextRule;
								patch.window_rules = rules;
							}
						}
						if (Object.keys(patch).length === 0) return;
						await this.patchState(patch as StatePatch, { ephemeral: false });
						await this.saveState();
						regOptics?.({
							...readOptics(),
							...(bw !== undefined ? { borderWidth: bw } : {}),
							...(cr !== undefined ? { cornerRadius: cr } : {}),
							...(gs !== undefined ? { glossStrength: gs } : {})
						});
					} catch {
						// ignore transient IPC failures
					}
				})();
			}
		);

		onLive<{ preset?: string }>('compositor:set-blur-kernel', (payload) => {
			const preset = findBlurKernelPreset(payload?.preset);
			if (!preset) return;
			activeBlurKernel = preset.id;
			regBlurKernel?.(blurKernelPresetsPayload(activeBlurKernel));
			const task =
				preset.source === null
					? this.clearShader('blur-kernel')
					: this.setShader('blur-kernel', { source: preset.source, enabled: true });
			void task.catch(() => {});
		});

		// Automatic generic theme -> compositor shader sync (zero hardcoded theme names).
		onLive<{
			program?: string | null;
			enabled?: boolean;
			uniforms?: Record<string, { Float?: number; Vec4?: [number, number, number, number] }>;
			layout?: Record<string, string>;
		}>('compositor:sync-theme-shader', (payload) => {
			if (!payload || typeof payload !== 'object') return;
			const nextProgram = typeof payload.program === 'string' ? payload.program.trim() : '';
			const enabled = payload.enabled !== false && Boolean(nextProgram);
			const nextUniforms = payload.uniforms ?? {};
			void (async () => {
				try {
					const st = (await this.#ipc.getState()) as CompositorState | null;
					if (!st) return;
					const patchRuleShader = (spec: any) => {
						if (!spec || typeof spec !== 'object' || typeof spec.path !== 'string') return false;
						if (spec.path.includes('radial-donut')) return false;
						if (enabled) {
							spec.path = nextProgram;
							spec.enabled = true;
							// Replace uniforms cleanly so stale params from previous themes never leak.
							spec.uniforms = { ...nextUniforms };
						} else {
							spec.enabled = false;
						}
						return true;
					};
					let changed = 0;
					const layer_rules = Array.isArray(st.layer_rules)
						? st.layer_rules.map((r: any) => {
								const copy = { ...r };
								if (copy.backdrop_shader) {
									const bs = { ...copy.backdrop_shader };
									if (patchRuleShader(bs)) {
										copy.backdrop_shader = bs;
										changed += 1;
									}
								}
								if (copy.popup_backdrop_shader) {
									const pbs = { ...copy.popup_backdrop_shader };
									if (patchRuleShader(pbs)) {
										copy.popup_backdrop_shader = pbs;
										changed += 1;
									}
								}
								return copy;
							})
						: undefined;
					const window_rules = Array.isArray(st.window_rules)
						? st.window_rules.map((r: any) => {
								const copy = { ...r };
								if (copy.backdrop_shader) {
									const bs = { ...copy.backdrop_shader };
									if (patchRuleShader(bs)) {
										copy.backdrop_shader = bs;
										changed += 1;
									}
								}
								if (copy.popup_backdrop_shader) {
									const pbs = { ...copy.popup_backdrop_shader };
									if (patchRuleShader(pbs)) {
										copy.popup_backdrop_shader = pbs;
										changed += 1;
									}
								}
								if (!enabled && copy.surface_shader && typeof copy.surface_shader === 'object') {
									const ss = { ...copy.surface_shader };
									if (typeof ss.path === 'string' && !ss.path.includes('radial-donut') && ss.enabled !== false) {
										ss.enabled = false;
										copy.surface_shader = ss;
										changed += 1;
									}
								}
								return copy;
							})
						: undefined;
					const layout =
						payload.layout && typeof payload.layout === 'object'
							? { ...(st.layout ?? {}), ...payload.layout }
							: undefined;
					if (changed > 0 || layout) {
						await this.patchState(
							{
								...(layer_rules ? { layer_rules: layer_rules as LayerRule[] } : {}),
								...(window_rules ? { window_rules } : {}),
								...(layout ? { layout } : {})
							},
							{ ephemeral: false }
						);
						await this.saveState();
					}
				} catch (err) {
					console.warn('[sauce-compositor] theme shader sync failed:', err);
				}
			})();
		});

		// Direct JSON-RPC state patch / apply / save / revert intents
		onLive<{ patch?: StatePatch; ephemeral?: boolean } & StatePatch>(
			'compositor:patch-state',
			(payload) => {
				if (!payload || typeof payload !== 'object') return;
				const patch = payload.patch ?? payload;
				const ephemeral = payload.ephemeral ?? patch.ephemeral ?? false;
				void this.patchState(patch, { ephemeral: Boolean(ephemeral) }).catch(() => {});
			}
		);
		onLive<{ state?: CompositorState }>('compositor:apply-state', (payload) => {
			if (payload?.state) void this.applyState(payload.state).catch(() => {});
		});
		onLive('compositor:save-state', () => void this.saveState().catch(() => {}));
		onLive('compositor:revert-state', () => void this.revertState().catch(() => {}));

		// Forward compositor:set-reactive-uniforms -> SetReactiveUniforms (throttled ~30 Hz for energy)
		let lastEnergySentAt = 0;
		onLive<{ accentRgb?: [number, number, number]; lightMode?: number; energy?: number }>(
			'compositor:set-reactive-uniforms',
			(payload) => {
				if (!payload || typeof payload !== 'object') return;
				const hasStatic =
					Array.isArray(payload.accentRgb) || typeof payload.lightMode === 'number';
				if (!hasStatic && typeof payload.energy === 'number') {
					const now = Date.now();
					if (now - lastEnergySentAt < 33) return;
					lastEnergySentAt = now;
				}
				const req: Record<string, unknown> = {
					accent_rgb:
						Array.isArray(payload.accentRgb) && payload.accentRgb.length === 3
							? payload.accentRgb.map((c) => Math.max(0, Math.min(1, Number(c) || 0)))
							: null,
					light_mode: clampNum(payload.lightMode, 0, 1) ?? null,
					energy: clampNum(payload.energy, 0, 1) ?? null
				};
				void this.#ipc.request({ SetReactiveUniforms: req }).catch(() => {});
			}
		);

		onLive<Record<string, unknown>>('compositor:set-input', (patch) => {
			if (!patch || typeof patch !== 'object') return;
			const input = buildInputPatch(patch);
			if (Object.keys(input).length > 0) persistAndRefresh({ input });
		});

		onLive<Record<string, unknown>>('compositor:gestures:patch', (patch) => {
			if (!patch || typeof patch !== 'object') return;
			const { hotCornersOff, ...gestureFields } = patch as {
				hotCornersOff?: boolean;
				[key: string]: unknown;
			};
			const input: Record<string, unknown> = {};
			if (typeof hotCornersOff === 'boolean') input.hot_corners_off = hotCornersOff;
			if (Object.keys(gestureFields).length > 0) input.gestures = gestureFields;
			if (Object.keys(input).length > 0) persistAndRefresh({ input } as any);
		});

		onLive<{ off?: boolean; slowdown?: number }>('compositor:set-animations', (patch) => {
			if (!patch || typeof patch !== 'object') return;
			const animations = buildAnimationsPatch(patch);
			if (Object.keys(animations).length === 0) return;
			void this.patchState({ animations }, { ephemeral: false })
				.then(() => this.saveState())
				.catch(() => {});
		});

		onLive<{
			key?: string;
			action?: string | BindAction;
			replaceKey?: string;
			repeat?: boolean;
			allowWhenLocked?: boolean;
			cooldownMs?: number;
		}>('compositor:set-keybind', (spec) => {
			if (!spec?.key || !spec?.action) return;
			const bindSpec = buildBindSpec({ ...spec, key: spec.key, action: spec.action });
			void (async () => {
				const replace = spec.replaceKey?.trim();
				if (replace && replace !== bindSpec.key) await this.removeBind(replace);
				await this.addBind(bindSpec);
				await this.saveState();
				await this.#refreshLiveState();
			})().catch(() => {});
		});

		onLive<{ key?: string }>('compositor:delete-keybind', (payload) => {
			const key = String(payload?.key ?? '').trim();
			if (!key) return;
			void this.removeBind(key)
				.then(() => this.saveState())
				.then(() => this.#refreshLiveState())
				.catch(() => {});
		});

		onLive<{
			name?: string;
			enabled?: boolean;
			mode?: string;
			scale?: number;
			x?: number;
			y?: number;
			transform?: string;
			vrr?: 'off' | 'on' | 'on-demand';
		}>('compositor:save-output', (patch) => {
			if (!patch?.name) return;
			void (async () => {
				const state = this.#liveState ?? (await this.getState());
				const nextOutputs = applyOutputPatch(state.outputs ?? [], { ...patch, name: patch.name! });
				await this.patchState({ outputs: nextOutputs }, { ephemeral: false });
				await this.saveState();
			})().catch(() => {});
		});

		onLive<Record<string, any>>('host:theme-changed', (ev) => {
			if (!ev || typeof ev !== 'object') return;
			const patch = buildThemeStatePatch(ev);
			if (Object.keys(patch).length > 0) {
				void this.patchState(patch, { ephemeral: false }).catch(() => {});
			}
		});

		onLive('compositor:refresh-config', () => void this.#refreshLiveState());
	}

	/* ---------- Outputs Sync ---------- */

	async #sendOutputAction(output: string, action: unknown): Promise<void> {
		await this.#ipc.outputAction(output, action);
		this.#store.scheduleOutputsRefresh(80);
	}

	async #fetchOutputsOnce(): Promise<void> {
		if (!this.#started) return;
		try {
			const map = await this.#ipc.outputs();
			if (!this.#started) return;
			this.#store.setRawOutputs(map);
		} catch {
			// transient error — retried on reconnect
		}
	}

	/* ---------- EventStream Ingestion & Event-Driven Shell Hooks ---------- */

	#ingestEvent(rawEv: SauceEventPayload): void {
		// Unit enum variants serialized by serde_json as bare strings
		if (typeof rawEv === 'string') {
			if (rawEv === 'HotkeyOverlayRequested') {
				this.#ctx.emit('keybinds-hud:open', {});
				return;
			}
			if (rawEv === 'ExitRequested') {
				this.#ctx.emit('powermenu:open', {});
				return;
			}
			return;
		}

		if (!rawEv || typeof rawEv !== 'object') return;
		const ev = rawEv as Record<string, any>;

		// Event-driven IPC hooks (also handle object-wrapped unit variants defensively)
		if ('HotkeyOverlayRequested' in ev) {
			this.#ctx.emit('keybinds-hud:open', {});
			return;
		}
		if ('ExitRequested' in ev) {
			this.#ctx.emit('powermenu:open', {});
			return;
		}
		if (ev.ScreenshotRequested && typeof ev.ScreenshotRequested === 'object') {
			this.#ctx.emit('capture:open', {
				showPointer: Boolean(ev.ScreenshotRequested.show_pointer)
			});
			return;
		}
		if (ev.CustomBindTriggered && typeof ev.CustomBindTriggered === 'object') {
			const topic = String(ev.CustomBindTriggered.topic ?? '').trim();
			if (topic) {
				this.#ctx.emit(topic, {});
			}
			return;
		}
		if ('GamingModeChanged' in ev) {
			const payload = ev.GamingModeChanged;
			const active =
				typeof payload === 'boolean'
					? payload
					: Boolean(payload?.active ?? payload?.enabled ?? payload?.on ?? false);
			const windowId =
				payload && typeof payload === 'object' && typeof payload.window_id === 'number'
					? payload.window_id
					: null;
			this.#gamingMode = active;
			this.#ctx.emit('compositor:gaming-mode', {
				active,
				enabled: active,
				windowId,
				...(payload && typeof payload === 'object' ? payload : {})
			});
			return;
		}
		if (ev.MinimizedWindowsChanged && typeof ev.MinimizedWindowsChanged === 'object') {
			const ids = Array.isArray(ev.MinimizedWindowsChanged.window_ids)
				? (ev.MinimizedWindowsChanged.window_ids as unknown[])
						.map((x) => Number(x))
						.filter((x) => Number.isFinite(x))
				: [];
			this.#minimizedWindowIds = ids;
			this.#ctx.emit('compositor:minimized', { windowIds: ids });
			return;
		}
		if (ev.ScratchpadToggled && typeof ev.ScratchpadToggled === 'object') {
			const name = String(ev.ScratchpadToggled.name ?? '');
			const visible = Boolean(ev.ScratchpadToggled.visible);
			const windowId =
				typeof ev.ScratchpadToggled.window_id === 'number' ? ev.ScratchpadToggled.window_id : null;
			this.#ctx.emit('compositor:scratchpad', { name, visible, windowId });
			return;
		}
		if (ev.WorkspaceLayoutChanged && typeof ev.WorkspaceLayoutChanged === 'object') {
			const workspaceId = Number(ev.WorkspaceLayoutChanged.workspace_id);
			const layoutMode = String(
				ev.WorkspaceLayoutChanged.layout_mode ?? 'ScrollHorizontal'
			) as WorkspaceLayoutModeWire;
			if (Number.isFinite(workspaceId)) {
				const existing = this.#store.rawWorkspaces.get(workspaceId);
				if (existing) {
					this.#store.rawWorkspaces.set(workspaceId, { ...existing, layout_mode: layoutMode });
					this.#store.markWorkspacesDirty();
				}
			}
			this.#ctx.emit('compositor:workspace-layout', { workspaceId, layoutMode });
			return;
		}
		if (ev.DwtToggled && typeof ev.DwtToggled === 'object') {
			const enabled = Boolean(ev.DwtToggled.enabled);
			this.#dwtEnabled = enabled;
			this.#ctx.emit('compositor:dwt', { enabled });
			return;
		}
		if (ev.ShaderUpdated && typeof ev.ShaderUpdated === 'object') {
			const slot = String(ev.ShaderUpdated.slot ?? '');
			const enabled = Boolean(ev.ShaderUpdated.enabled);
			const revision = Number(ev.ShaderUpdated.revision ?? 0);
			this.#ctx.emit('compositor:shader-updated', { slot, enabled, revision });
			return;
		}
		if (ev.BackdropLuminanceChanged && typeof ev.BackdropLuminanceChanged === 'object') {
			const id = String(ev.BackdropLuminanceChanged.id ?? '');
			const luminance = Number(ev.BackdropLuminanceChanged.luminance ?? 0);
			const isLight = Boolean(ev.BackdropLuminanceChanged.is_light);
			this.#ctx.emit('compositor:backdrop-luminance', { id, luminance, isLight });
			return;
		}
		if (ev.GestureScrub && typeof ev.GestureScrub === 'object') {
			const g = ev.GestureScrub;
			this.#ctx.emit('compositor:gesture-scrub', {
				target: String(g.target ?? ''),
				phase: String(g.phase ?? 'End'),
				fingers: Number(g.fingers ?? 0),
				axis: String(g.axis ?? 'vertical'),
				deltaX: Number(g.delta_x ?? 0),
				deltaY: Number(g.delta_y ?? 0),
				progress: Number(g.progress ?? 0),
				velocity: Number(g.velocity ?? 0)
			});
			return;
		}
		if (ev.StateChanged && typeof ev.StateChanged === 'object') {
			const ephemeral = Boolean(ev.StateChanged.ephemeral);
			this.#ctx.emit('compositor:state-changed', { ephemeral });
			if (!ephemeral) {
				void this.#refreshLiveState();
			}
			return;
		}
		if (ev.CompositorError && typeof ev.CompositorError === 'object') {
			const message = String(ev.CompositorError.message ?? 'Compositor error');
			const code = String(ev.CompositorError.code ?? 'error');
			this.#ctx.emit('compositor:error', { message, code });
			this.#ctx.emit('toast', {
				id: `sauce-compositor-error-${code}`,
				kind: 'feedback',
				level: 'error',
				icon: 'error',
				title: 'Compositor Error',
				body: message,
				durationMs: 3600
			});
			return;
		}
		if (ev.Gesture) {
			this.#ctx?.emit?.('compositor:gesture', ev.Gesture);
			return;
		}

		this.#store.ingestEvent(ev);
	}

	/* ---------- Core Compositor Actions ---------- */

	focusWorkspace(idOrIdx: WorkspaceId): Promise<void> {
		return this.#actions.focusWorkspace(idOrIdx);
	}

	focusWindow(id: WindowId): Promise<void> {
		return this.#actions.focusWindow(id);
	}

	closeWindow(id: WindowId): Promise<void> {
		return this.#actions.closeWindow(id);
	}

	moveWindowToWorkspace(windowId: WindowId, workspaceIdOrIdx: WorkspaceId): Promise<void> {
		return this.#actions.moveWindowToWorkspace(windowId, workspaceIdOrIdx);
	}

	toggleWindowFloating(id?: WindowId): Promise<void> {
		return this.#actions.toggleWindowFloating(id);
	}

	setWindowFloating(id: WindowId, floating: boolean): Promise<void> {
		return this.#actions.setWindowFloating(id, floating);
	}

	moveFloatingWindow(id: WindowId, x: number, y: number): Promise<void> {
		return this.#actions.moveFloatingWindow(id, x, y);
	}

	setWindowSize(id: WindowId, width?: number, height?: number): Promise<void> {
		return this.#actions.setWindowSize(id, width, height);
	}

	toggleWindowFullscreen(id?: WindowId): Promise<void> {
		return this.#actions.toggleWindowFullscreen(id);
	}

	setOutputsPower(on: boolean): Promise<void> {
		return this.#actions.setOutputsPower(on);
	}
}

/** Tier-1 Sauce Compositor capability provider (`provides: ['compositor']`, priority 110). */
export const sauceCompositorModule: ModuleBehavior = {
	probe(): boolean {
		return isSauceCompositorAvailable();
	},

	check() {
		const sock = getExplicitSauceSocketPath();
		const active = Boolean(sock && existsSync(sock));
		return [
			{
				id: 'module.compositor.sauce-compositor',
				category: 'modules',
				name: 'Compositor (Sauce Compositor)',
				status: active ? 'ok' : 'warn',
				message: active
					? `Sauce Compositor IPC socket active (${sock})`
					: 'SAUCE_COMPOSITOR_SOCKET is not set (dormant; fallback compositor active)'
			}
		];
	},

	async start(ctx: ModuleContext) {
		const instance = new SauceCompositorProvider(ctx);
		await instance.start();
		ctx.provide<CompositorContract>('compositor', instance);
		return () => instance.stop();
	}
};

export default sauceCompositorModule;
export * from './ipc.ts';
export * from './types.ts';
