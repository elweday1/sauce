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
	type RawSauceCast,
	type RawSauceOutput,
	type RawSauceWindow,
	type RawSauceWindowLayout,
	type RawSauceWorkspace,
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
	CompositorOriginRect,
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
	OutputTransform,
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
import {
	toTransformEnum,
	isInternalShellCaptureCast,
	toCastSessionInfo,
	rgbFloatsToHex,
	formatBindAction,
	columnsEqual,
	boolMapsEqual,
	stringArraysEqual,
	castsEqual,
	outputsEqual,
	computeColumns,
	computeOutputLayoutFlags,
	buildWindowInfos,
	buildWorkspaceInfos,
	buildOutputInfos,
	ownChildPidCache
} from './mapping.ts';
import {
	buildThemeStatePatch,
	applyOutputPatch,
	buildBindSpec,
	buildAnimationsPatch,
	buildInputPatch
} from './config-patch.ts';
import { createDbusClient, type DbusClient } from '#sys/dbus';
import { monitors } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import { SignalScope } from '#ui/surface';
import type { WmColumnInfo } from '#ui';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';

interface BrowserWindowIconProvider {
	readonly connected: boolean;
	readonly tabs: readonly unknown[];
	findTabForWindow(win: {
		id?: string | number | null;
		appId?: string | null;
		title?: string | null;
		pid?: number | null;
	}): { readonly iconPath?: string | null } | null;
}

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';
const INTERNAL_PANEL_RE = /^(eDP|LVDS|DSI)/i;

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
	#lastEmittedActiveMonitor: string | null = null;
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

	#ctx: ModuleContext;
	#ipc: SauceIpcClient;
	#layerRulesQueue: Promise<void> = Promise.resolve();
	#scope = new SignalScope();
	#started = false;
	#subscription: SauceEventSubscription | null = null;

	// Internal O(1) staging maps (coalesced every 16ms into Svelte $state arrays)
	#rawWorkspaces = new Map<number, RawSauceWorkspace>();
	#rawWindows = new Map<number, RawSauceWindow>();
	#rawOutputs = new Map<string, RawSauceOutput>();
	#rawCasts = new Map<number, RawSauceCast>();
	#windowInfoCache = new Map<number, WindowInfo>();
	#workspaceInfoCache = new Map<number, WorkspaceInfo>();
	#lastActiveWindowByColId = new Map<number, number>();
	#maximizedByOutput = $state<Record<string, boolean>>({});
	#maxOrTiledByOutput = $state<Record<string, boolean>>({});
	#dirtyWorkspaces = false;
	#dirtyWindows = false;
	#dirtyColumns = false;
	#dirtyOutputs = false;
	#dirtyCasts = false;
	#dirtyLayoutFlags = false;
	#cancelFlushTimer: (() => void) | null = null;
	#cancelOutputsRefreshTimer: (() => void) | null = null;

	// Clamshell lid state via UPower D-Bus
	#upowerClient: DbusClient | null = null;
	#lidIsClosed = false;
	#clamshellBlankedOutputs = new Set<string>();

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

		this.overview = {
			get isOpen(): boolean {
				return self.#overviewOpen;
			},
			async toggle(): Promise<void> {
				await self.#ipc.action({ ToggleOverview: {} });
			},
			async open(): Promise<void> {
				await self.#ipc.action({ OpenOverview: {} });
			},
			async close(): Promise<void> {
				await self.#ipc.action({ CloseOverview: {} });
			}
		};

		this.keyboardLayouts = {
			get names(): string[] {
				return self.#keyboardLayoutNames;
			},
			get currentIdx(): number {
				return self.#keyboardLayoutIdx;
			},
			get currentName(): string {
				return self.#keyboardLayoutNames[self.#keyboardLayoutIdx] ?? self.#keyboardLayoutNames[0] ?? '';
			},
			async switchNext(): Promise<void> {
				await self.#ipc.action({ SwitchLayout: { layout: 'Next' } });
			},
			async switchTo(idx: number): Promise<void> {
				await self.#ipc.action({
					SwitchLayout: { layout: { Index: Math.max(0, Math.round(idx)) } }
				});
			}
		};

		this.outputConfig = {
			async setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void> {
				await self.#sendOutputAction(output, {
					Mode: {
						mode: {
							Specific: {
								width: Math.round(width),
								height: Math.round(height),
								refresh: typeof refreshHz === 'number' && Number.isFinite(refreshHz) ? refreshHz : null
							}
						}
					}
				});
			},
			async setScale(output: string, scale: number): Promise<void> {
				const clamped = Math.max(0.25, Math.min(4.0, Number(scale)));
				await self.#sendOutputAction(output, { Scale: { scale: { Specific: clamped } } });
			},
			async setTransform(output: string, transform: OutputTransform): Promise<void> {
				await self.#sendOutputAction(output, {
					Transform: { transform: toTransformEnum(transform) }
				});
			},
			async setVrr(output: string, enabled: boolean, onDemand = false): Promise<void> {
				await self.#sendOutputAction(output, {
					Vrr: { vrr: { vrr: Boolean(enabled), on_demand: Boolean(enabled && onDemand) } }
				});
			},
			async setPosition(output: string, x: number, y: number): Promise<void> {
				await self.#sendOutputAction(output, {
					Position: { position: { Specific: { x: Math.round(x), y: Math.round(y) } } }
				});
			},
			async setEnabled(output: string, enabled: boolean): Promise<void> {
				await self.#sendOutputAction(output, enabled ? 'On' : 'Off');
			}
		};

		this.screencast = {
			get casts(): CastSessionInfo[] {
				return self.#casts;
			},
			async setDynamicCastWindow(id?: WindowId): Promise<void> {
				const numericId = id !== undefined ? Number(id) : null;
				await self.#ipc.action({
					SetDynamicCastWindow: {
						id: numericId !== null && Number.isFinite(numericId) ? numericId : null
					}
				});
			},
			async setDynamicCastOutput(name?: string): Promise<void> {
				await self.#ipc.action({
					SetDynamicCastMonitor: { output: name && name.trim() ? name.trim() : null }
				});
			},
			async clearDynamicCast(): Promise<void> {
				await self.#ipc.action({ ClearDynamicCastTarget: {} });
			},
			async stopCast(sessionId: number): Promise<void> {
				const numericId = Number(sessionId);
				if (!Number.isFinite(numericId)) return;
				await self.#ipc.action({ StopCast: { session_id: numericId } });
			}
		};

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
			async listVisibleWindowRects(output: string): Promise<VisibleWindowRect[]> {
				const targetOut = String(output ?? '').trim();
				const activeWsIds = new Set<number>();
				for (const ws of self.#rawWorkspaces.values()) {
					if (ws.is_active && (!targetOut || ws.output === targetOut)) {
						activeWsIds.add(ws.id);
					}
				}
				if (activeWsIds.size === 0) return [];

				const logical = targetOut ? self.#rawOutputs.get(targetOut)?.logical : null;
				const maxW = logical?.width && logical.width > 0 ? logical.width : 10000;
				const maxH = logical?.height && logical.height > 0 ? logical.height : 10000;

				let rawList: RawSauceWindow[] = [...self.#rawWindows.values()];
				try {
					const fetched = await self.#ipc.windows();
					if (fetched.length > 0) {
						rawList = fetched;
					}
				} catch {
					// fallback to cached EventStream map
				}

				const rects: Array<VisibleWindowRect & { _rank: number }> = [];
				for (const win of rawList) {
					if (win.workspace_id === null || !activeWsIds.has(win.workspace_id)) continue;
					const pos = win.layout?.tile_pos_in_workspace_view;
					const sz = win.layout?.window_size;
					if (!Array.isArray(pos) || pos.length < 2 || !Array.isArray(sz) || sz.length < 2) {
						continue;
					}
					const off = win.layout?.window_offset_in_tile;
					const x0 = Number(pos[0]) + (Array.isArray(off) ? Number(off[0]) || 0 : 0);
					const y0 = Number(pos[1]) + (Array.isArray(off) ? Number(off[1]) || 0 : 0);
					const w0 = Number(sz[0]);
					const h0 = Number(sz[1]);
					if (!Number.isFinite(x0) || !Number.isFinite(y0) || w0 <= 0 || h0 <= 0) continue;

					const left = Math.max(0, Math.round(x0));
					const top = Math.max(0, Math.round(y0));
					const right = Math.min(maxW, Math.round(x0 + w0));
					const bottom = Math.min(maxH, Math.round(y0 + h0));
					const w = right - left;
					const h = bottom - top;
					if (w < 16 || h < 16) continue;

					const rank = (win.is_floating ? 2 : 0) + (win.is_focused ? 1 : 0);
					rects.push({
						id: String(win.id),
						title: win.title?.trim() || '',
						appId: win.app_id?.trim() || '',
						x: left,
						y: top,
						w,
						h,
						floating: Boolean(win.is_floating),
						focused: Boolean(win.is_focused),
						_rank: rank
					});
				}
				rects.sort((a, b) => b._rank - a._rank);
				return rects.map(({ _rank: _discard, ...rest }) => rest);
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

		this.launchOrigins = {
			async registerLaunchOrigin(opts: {
				token?: string;
				appId?: string;
				output?: string;
				rect: CompositorOriginRect;
				ttlMs?: number;
			}): Promise<void> {
				try {
					await self.#ipc.request({
						RegisterLaunchOrigin: {
							token: opts.token ?? null,
							app_id: opts.appId ?? null,
							output: opts.output ?? null,
							rect: {
								x: opts.rect.x,
								y: opts.rect.y,
								width: Math.max(1, opts.rect.width),
								height: Math.max(1, opts.rect.height)
							},
							ttl_ms: opts.ttlMs ?? 5000
						}
					});
				} catch (err) {
					console.warn('[sauce-compositor] registerLaunchOrigin failed:', err);
				}
			},
			async setAppOrigin(appId: string, rect: CompositorOriginRect, output?: string): Promise<void> {
				if (!appId) return;
				try {
					await self.#ipc.request({
						SetAppOrigin: {
							app_id: appId,
							output: output ?? null,
							rect: {
								x: rect.x,
								y: rect.y,
								width: Math.max(1, rect.width),
								height: Math.max(1, rect.height)
							}
						}
					});
				} catch (err) {
					console.warn('[sauce-compositor] setAppOrigin failed:', appId, err);
				}
			},
			async clearAppOrigin(appId: string, output?: string): Promise<void> {
				if (!appId) return;
				try {
					await self.#ipc.request({
						ClearAppOrigin: {
							app_id: appId,
							output: output ?? null
						}
					});
				} catch (err) {
					console.warn('[sauce-compositor] registerLaunchOrigin failed:', err);
				}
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

	async getState(): Promise<CompositorState> {
		const state = await this.#ipc.getState();
		this.#liveState = state;
		this.#publishLiveStateTopics(state);
		return state;
	}

	async patchState(patch: StatePatch, opts?: { ephemeral?: boolean }): Promise<void> {
		await this.#ipc.patchState(patch, opts);
	}

	async applyState(state: CompositorState): Promise<void> {
		await this.#ipc.applyState(state);
		this.#liveState = state;
		this.#publishLiveStateTopics(state);
	}

	async saveState(): Promise<string> {
		return this.#ipc.saveState();
	}

	async revertState(): Promise<void> {
		await this.#ipc.revertState();
	}

	async addBind(spec: BindSpec): Promise<void> {
		await this.#ipc.addBind(spec);
	}

	async removeBind(key: string): Promise<void> {
		await this.#ipc.removeBind(key);
	}

	async addWindowRule(rule: WindowRule): Promise<void> {
		await this.#ipc.addWindowRule(rule);
	}

	async addLayerRule(rule: LayerRule): Promise<void> {
		await this.#ipc.addLayerRule(rule);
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

	async setWindowSticky(sticky: boolean, id?: WindowId): Promise<void> {
		const numId = id !== undefined ? Number(id) : null;
		await this.#ipc.setWindowSticky(
			Boolean(sticky),
			numId !== null && Number.isFinite(numId) ? numId : null
		);
	}

	async toggleWindowSticky(id?: WindowId): Promise<void> {
		const numId = id !== undefined ? Number(id) : null;
		await this.#ipc.toggleWindowSticky(numId !== null && Number.isFinite(numId) ? numId : null);
	}

	async toggleWindowAboveFullscreen(id?: WindowId): Promise<void> {
		const numId = id !== undefined ? Number(id) : null;
		await this.#ipc.toggleWindowAboveFullscreen(
			numId !== null && Number.isFinite(numId) ? numId : null
		);
	}

	async setWorkspaceLayout(mode: WorkspaceLayoutMode, reference?: WorkspaceId): Promise<void> {
		const refObj = reference !== undefined ? this.#resolveWorkspaceReference(reference) : null;
		await this.#ipc.setWorkspaceLayout(mode, refObj);
	}

	async cycleWorkspaceLayout(reference?: WorkspaceId): Promise<void> {
		const refObj = reference !== undefined ? this.#resolveWorkspaceReference(reference) : null;
		await this.#ipc.cycleWorkspaceLayout(refObj);
	}

	async toggleScratchpad(name: string): Promise<void> {
		await this.#ipc.toggleScratchpad(name);
	}

	async moveWindowToScratchpad(name: string, id?: WindowId): Promise<void> {
		const numId = id !== undefined ? Number(id) : null;
		await this.#ipc.moveWindowToScratchpad(
			name,
			numId !== null && Number.isFinite(numId) ? numId : null
		);
	}

	async listScratchpads(): Promise<ScratchpadInfo[]> {
		return this.#ipc.listScratchpads();
	}

	async minimizeWindow(id?: WindowId, targetRect?: LogicalRect): Promise<void> {
		const numId = id !== undefined ? Number(id) : null;
		await this.#ipc.minimizeWindow(
			numId !== null && Number.isFinite(numId) ? numId : null,
			targetRect ?? null
		);
	}

	async unminimizeWindow(id: WindowId, originRect?: LogicalRect): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#ipc.unminimizeWindow(numId, originRect ?? null);
	}

	async startTabDrag(id?: WindowId): Promise<void> {
		const numId = id !== undefined && id !== null ? Number(id) : null;
		await this.#ipc.startTabDrag(numId !== null && Number.isFinite(numId) ? numId : null);
	}

	async toggleDwt(): Promise<void> {
		await this.#ipc.toggleDwt();
	}

	async setDwt(enabled: boolean): Promise<void> {
		await this.#ipc.setDwt(Boolean(enabled));
	}

	async setGamingMode(enabled: boolean | null): Promise<void> {
		await this.#ipc.setGamingMode(enabled);
	}

	async getGamingMode(): Promise<GamingModeStatus> {
		const status = await this.#ipc.getGamingMode();
		this.#gamingMode = status.active;
		return status;
	}

	/* ---------- Phase 3: Programmable GLSL Shader Pipeline & Luminance Probes ---------- */

	async setShader(slot: ShaderSlot, spec: ShaderProgramSpec): Promise<void> {
		await this.#ipc.setShader(slot, spec);
	}

	async clearShader(slot: ShaderSlot): Promise<void> {
		await this.#ipc.clearShader(slot);
	}

	async listShaders(): Promise<ShaderSlotInfo[]> {
		return this.#ipc.listShaders();
	}

	async registerLuminanceProbe(id: string, rect: LogicalRect): Promise<void> {
		await this.#ipc.registerLuminanceProbe(id, rect);
	}

	async unregisterLuminanceProbe(id: string): Promise<void> {
		await this.#ipc.unregisterLuminanceProbe(id);
	}

	/* ---------- Lifecycle ---------- */

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		this.#scope.add(
			monitors.subscribe(() => {
				if (!this.#started) return;
				this.#scheduleOutputsRefresh(60);
			})
		);

		void this.#initClamshellWatcher();
		this.#initBrowserIconWatcher();
		this.#installEventBusBridge();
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
		this.#lastEmittedActiveMonitor = null;
		this.#clamshellBlankedOutputs.clear();
		this.#windowInfoCache.clear();
		this.#workspaceInfoCache.clear();
		ownChildPidCache.clear();
		this.#maximizedByOutput = {};
		this.#maxOrTiledByOutput = {};
		this.#focusedWindow = null;
		this.#isFullscreen = false;
		this.#liveState = null;
		this.#gamingMode = false;
		this.#dwtEnabled = false;
		this.#minimizedWindowIds = [];

		if (this.#upowerClient) {
			this.#upowerClient.dispose();
			this.#upowerClient = null;
		}
		if (this.#cancelFlushTimer) {
			this.#cancelFlushTimer();
			this.#cancelFlushTimer = null;
		}
		if (this.#cancelOutputsRefreshTimer) {
			this.#cancelOutputsRefreshTimer();
			this.#cancelOutputsRefreshTimer = null;
		}
		if (this.#subscription) {
			this.#subscription.close();
			this.#subscription = null;
		}
		this.#ipc.dispose();
		this.#scope.dispose();
	}

	/* ---------- Browser Icon & Clamshell Watchers ---------- */

	#initBrowserIconWatcher(): void {
		const ctx = this.#ctx;
		const unsubHost = ctx.on?.('host:started', () => {
			if (!this.#started) return;
			this.#browserCapRev += 1;
		});
		if (unsubHost) this.#scope.add(unsubHost);

		const stopEffect = $effect.root(() => {
			$effect(() => {
				void this.#browserCapRev;
				const browser = ctx.useOptional?.<BrowserWindowIconProvider>('browser');
				if (!browser?.connected) return;
				void browser.tabs;
				this.#dirtyWindows = true;
				this.#scheduleFlush();
			});
		});
		this.#scope.add(stopEffect);
	}

	#resolveBrowserWindowIcon(
		id: number,
		appId: string,
		title: string,
		pid: number | undefined
	): string | null {
		const browser = this.#ctx.useOptional?.<BrowserWindowIconProvider>('browser');
		if (!browser?.connected) return null;
		const iconPath = browser.findTabForWindow({ id, appId, title, pid })?.iconPath?.trim();
		return iconPath && existsSync(iconPath) ? iconPath : null;
	}

	async #initClamshellWatcher(): Promise<void> {
		if (!this.#started || this.#upowerClient) return;
		const client = createDbusClient({
			bus: 'system',
			name: UPOWER_BUS,
			path: UPOWER_PATH,
			iface: UPOWER_IFACE
		});
		this.#upowerClient = client;

		client.watchProps((changed) => {
			if (!this.#started || !('LidIsClosed' in changed)) return;
			const closed = Boolean(changed.LidIsClosed);
			if (closed !== this.#lidIsClosed) {
				this.#lidIsClosed = closed;
				void this.#applyClamshellPolicy();
			}
		});

		try {
			const props = await client.getAllProps();
			if (!this.#started || this.#upowerClient !== client) return;
			if (props && 'LidIsClosed' in props) {
				this.#lidIsClosed = Boolean(props.LidIsClosed);
				if (this.#lidIsClosed) {
					void this.#applyClamshellPolicy();
				}
			}
		} catch {
			// UPower unavailable
		}
	}

	async #applyClamshellPolicy(): Promise<void> {
		if (!this.#started || this.outputs.length === 0) return;

		const internalOutputs = this.outputs.filter((o) => INTERNAL_PANEL_RE.test(o.name));
		if (internalOutputs.length === 0) return;

		const externalConnected = this.outputs.some((o) => !INTERNAL_PANEL_RE.test(o.name));

		if (this.#lidIsClosed) {
			if (!externalConnected) return;
			for (const internal of internalOutputs) {
				if (internal.enabled && !this.#clamshellBlankedOutputs.has(internal.name)) {
					this.#clamshellBlankedOutputs.add(internal.name);
					try {
						await this.#sendOutputAction(internal.name, 'Off');
					} catch {
						this.#clamshellBlankedOutputs.delete(internal.name);
					}
				}
			}
		} else {
			if (this.#clamshellBlankedOutputs.size === 0) return;
			const toRestore = [...this.#clamshellBlankedOutputs];
			this.#clamshellBlankedOutputs.clear();
			for (const name of toRestore) {
				try {
					await this.#sendOutputAction(name, 'On');
				} catch {
					// ignore
				}
			}
		}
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

		const regInput = ctx.register?.<Record<string, unknown>>('compositor:input', {
			retain: true,
			singleton: true
		});
		const regGestures = ctx.register?.<Record<string, unknown>>('compositor:gestures', {
			retain: true,
			singleton: true
		});
		const regKeybinds = ctx.register?.<Record<string, unknown>>('compositor:keybinds', {
			retain: true,
			singleton: true
		});
		const regState = ctx.register?.<Record<string, unknown>>('compositor:state', {
			retain: true,
			singleton: true
		});
		const regBlurKernel = ctx.register?.<Record<string, unknown>>('compositor:blur-kernel', {
			retain: true,
			singleton: true
		});
		const regOptics = ctx.register?.<Record<string, unknown>>('compositor:optics', {
			retain: true,
			singleton: true
		});

		let activeBlurKernel = 'default';
		regBlurKernel?.(blurKernelPresetsPayload(activeBlurKernel));

		const readOptics = () => {
			const s = this.#liveState as Record<string, any> | null;
			const borderWidth =
				typeof s?.layout?.border_width === 'number' ? s.layout.border_width : 2;
			const rules: any[] = Array.isArray(s?.window_rules) ? s.window_rules : [];
			const mainRule = rules.find(
				(r) =>
					!r?.app_id &&
					!r?.title &&
					typeof r?.corner_radius === 'number' &&
					r?.surface_shader?.enabled
			);
			const cornerRadius =
				typeof mainRule?.corner_radius === 'number' ? mainRule.corner_radius : 16;
			const glossStrength =
				typeof mainRule?.surface_shader?.uniforms?.strength?.Float === 'number'
					? mainRule.surface_shader.uniforms.strength.Float
					: 0.24;
			return {
				borderWidth,
				cornerRadius,
				glossStrength,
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
			regInput?.dispose();
			regGestures?.dispose();
			regKeybinds?.dispose();
			regState?.dispose();
			regBlurKernel?.dispose();
			regOptics?.dispose();
			this.#emitInput = null;
			this.#emitGestures = null;
			this.#emitKeybinds = null;
			this.#emitLiveState = null;
		});

		this.#scope.add(
			ctx.on<{ borderWidth?: number; cornerRadius?: number; glossStrength?: number }>(
				'compositor:set-optics',
				(payload) => {
					if (!this.#started || !payload || typeof payload !== 'object') return;
					void (async () => {
						try {
							const state = (this.#liveState ?? (await this.getState())) as Record<
								string,
								any
							>;
							const patch: Record<string, any> = {};
							if (
								typeof payload.borderWidth === 'number' &&
								Number.isFinite(payload.borderWidth)
							) {
								patch.layout = {
									...(state.layout ?? {}),
									border_width: Math.max(0, Math.min(8, payload.borderWidth))
								};
							}
							if (
								typeof payload.cornerRadius === 'number' ||
								typeof payload.glossStrength === 'number'
							) {
								const rules: any[] = Array.isArray(state.window_rules)
									? state.window_rules.map((r: any) => ({ ...r }))
									: [];
								const idx = rules.findIndex(
									(r) =>
										!r?.app_id &&
										!r?.title &&
										typeof r?.corner_radius === 'number' &&
										r?.surface_shader?.enabled
								);
								if (idx >= 0) {
									const nextRule = { ...rules[idx] };
									if (
										typeof payload.cornerRadius === 'number' &&
										Number.isFinite(payload.cornerRadius)
									) {
										nextRule.corner_radius = Math.max(
											0,
											Math.min(32, payload.cornerRadius)
										);
									}
									if (
										typeof payload.glossStrength === 'number' &&
										Number.isFinite(payload.glossStrength) &&
										nextRule.surface_shader
									) {
										nextRule.surface_shader = {
											...nextRule.surface_shader,
											uniforms: {
												...(nextRule.surface_shader.uniforms ?? {}),
												strength: {
													Float: Math.max(
														0,
														Math.min(1, payload.glossStrength)
													)
												}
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
								...(typeof payload.borderWidth === 'number'
									? { borderWidth: Math.max(0, Math.min(8, payload.borderWidth)) }
									: {}),
								...(typeof payload.cornerRadius === 'number'
									? { cornerRadius: Math.max(0, Math.min(32, payload.cornerRadius)) }
									: {}),
								...(typeof payload.glossStrength === 'number'
									? { glossStrength: Math.max(0, Math.min(1, payload.glossStrength)) }
									: {})
							});
						} catch {
							// ignore transient IPC failures
						}
					})();
				}
			)
		);

		this.#scope.add(
			ctx.on<{ preset?: string }>('compositor:set-blur-kernel', (payload) => {
				if (!this.#started) return;
				const preset = findBlurKernelPreset(payload?.preset);
				if (!preset) return;
				activeBlurKernel = preset.id;
				regBlurKernel?.(blurKernelPresetsPayload(activeBlurKernel));
				if (preset.source === null) {
					void this.clearShader('blur-kernel').catch(() => {});
				} else {
					void this.setShader('blur-kernel', {
						source: preset.source,
						enabled: true
					}).catch(() => {});
				}
			})
		);

		// Direct JSON-RPC state patch / apply / save / revert intents
		this.#scope.add(
			ctx.on<{ patch?: StatePatch; ephemeral?: boolean } & StatePatch>(
				'compositor:patch-state',
				(payload) => {
					if (!this.#started || !payload || typeof payload !== 'object') return;
					const patch = payload.patch ?? payload;
					const ephemeral = payload.ephemeral ?? patch.ephemeral ?? false;
					void this.patchState(patch, { ephemeral: Boolean(ephemeral) }).catch(() => {});
				}
			)
		);
		this.#scope.add(
			ctx.on<{ state?: CompositorState }>('compositor:apply-state', (payload) => {
				if (!this.#started || !payload?.state) return;
				void this.applyState(payload.state).catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on('compositor:save-state', () => {
				if (!this.#started) return;
				void this.saveState().catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on('compositor:revert-state', () => {
				if (!this.#started) return;
				void this.revertState().catch(() => {});
			})
		);

		// Forward compositor:set-reactive-uniforms -> SetReactiveUniforms (throttled ~30 Hz for energy)
		let lastEnergySentAt = 0;
		this.#scope.add(
			ctx.on<{ accentRgb?: [number, number, number]; lightMode?: number; energy?: number }>(
				'compositor:set-reactive-uniforms',
				(payload) => {
					if (!this.#started || !payload || typeof payload !== 'object') return;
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
						light_mode:
							typeof payload.lightMode === 'number'
								? Math.max(0, Math.min(1, payload.lightMode))
								: null,
						energy:
							typeof payload.energy === 'number'
								? Math.max(0, Math.min(1, payload.energy))
								: null
					};
					void this.#ipc.request({ SetReactiveUniforms: req }).catch(() => {});
				}
			)
		);

		// Forward generic compositor:set-input -> PatchState({ input })
		this.#scope.add(
			ctx.on<Record<string, unknown>>('compositor:set-input', (patch) => {
				if (!this.#started || !patch || typeof patch !== 'object') return;
				const input = buildInputPatch(patch);
				if (Object.keys(input).length === 0) return;
				void this.patchState({ input }, { ephemeral: false })
					.then(() => this.saveState())
					.then(() => this.#refreshLiveState())
					.catch(() => {});
			})
		);

		// Forward generic compositor:gestures:patch -> PatchState({ input: { gestures, hot_corners_off } })
		this.#scope.add(
			ctx.on<Record<string, unknown>>('compositor:gestures:patch', (patch) => {
				if (!this.#started || !patch || typeof patch !== 'object') return;
				const { hotCornersOff, ...gestureFields } = patch as {
					hotCornersOff?: boolean;
					[key: string]: unknown;
				};
				const input: Record<string, unknown> = {};
				if (typeof hotCornersOff === 'boolean') {
					input.hot_corners_off = hotCornersOff;
				}
				if (Object.keys(gestureFields).length > 0) {
					input.gestures = gestureFields;
				}
				if (Object.keys(input).length === 0) return;
				void this.patchState({ input } as any, { ephemeral: false })
					.then(() => this.saveState())
					.then(() => this.#refreshLiveState())
					.catch(() => {});
			})
		);

		// Forward generic compositor:set-animations -> PatchState({ animations })
		this.#scope.add(
			ctx.on<{ off?: boolean; slowdown?: number }>('compositor:set-animations', (patch) => {
				if (!this.#started || !patch || typeof patch !== 'object') return;
				const animations = buildAnimationsPatch(patch);
				if (Object.keys(animations).length === 0) return;
				void this.patchState({ animations }, { ephemeral: false })
					.then(() => this.saveState())
					.catch(() => {});
			})
		);

		// Forward generic compositor:set-keybind / delete-keybind -> AddBind / RemoveBind
		this.#scope.add(
			ctx.on<{
				key?: string;
				action?: string | BindAction;
				replaceKey?: string;
				repeat?: boolean;
				allowWhenLocked?: boolean;
				cooldownMs?: number;
			}>('compositor:set-keybind', (spec) => {
				if (!this.#started || !spec?.key || !spec?.action) return;
				const bindSpec = buildBindSpec({ ...spec, key: spec.key, action: spec.action });
				void (async () => {
					if (spec.replaceKey && spec.replaceKey.trim() && spec.replaceKey.trim() !== bindSpec.key) {
						await this.removeBind(spec.replaceKey.trim());
					}
					await this.addBind(bindSpec);
					await this.saveState();
					await this.#refreshLiveState();
				})().catch(() => {});
			})
		);

		this.#scope.add(
			ctx.on<{ key?: string }>('compositor:delete-keybind', (payload) => {
				if (!this.#started) return;
				const key = String(payload?.key ?? '').trim();
				if (!key) return;
				void this.removeBind(key)
					.then(() => this.saveState())
					.then(() => this.#refreshLiveState())
					.catch(() => {});
			})
		);

		// Forward generic compositor:save-output -> PatchState({ outputs }) + SaveState
		this.#scope.add(
			ctx.on<{
				name?: string;
				enabled?: boolean;
				mode?: string;
				scale?: number;
				x?: number;
				y?: number;
				transform?: string;
				vrr?: 'off' | 'on' | 'on-demand';
			}>('compositor:save-output', (patch) => {
				if (!this.#started || !patch?.name) return;
				void (async () => {
					const state = this.#liveState ?? (await this.getState());
					const nextOutputs = applyOutputPatch(state.outputs ?? [], { ...patch, name: patch.name! });
					await this.patchState({ outputs: nextOutputs }, { ephemeral: false });
					await this.saveState();
				})().catch(() => {});
			})
		);

		// Forward Sauce theme changes directly via atomic PatchState (zero KDL!)
		this.#scope.add(
			ctx.on<Record<string, any>>('host:theme-changed', (ev) => {
				if (!this.#started || !ev || typeof ev !== 'object') return;
				const patch = buildThemeStatePatch(ev);

				if (Object.keys(patch).length > 0) {
					void this.patchState(patch, { ephemeral: false }).catch(() => {});
				}
			})
		);

		this.#scope.add(
			ctx.on('compositor:refresh-config', () => {
				if (!this.#started) return;
				void this.#refreshLiveState();
			})
		);
	}

	/* ---------- WM Event-Bus Bridge (100% Parity with Niri) ---------- */

	#installEventBusBridge(): void {
		const ctx = this.#ctx;
		if (!ctx.register || !ctx.on) return;

		const emitWorkspaces = ctx.register('wm:workspaces', {
			id: 'sauce-compositor-workspaces',
			retain: true,
			singleton: true
		});
		const emitWindows = ctx.register('wm:windows', {
			id: 'sauce-compositor-windows',
			retain: true,
			singleton: true
		});
		const emitColumns = ctx.register('wm:columns', {
			id: 'sauce-compositor-columns',
			retain: true,
			singleton: true
		});
		const emitOutputs = ctx.register('wm:outputs', {
			id: 'sauce-compositor-outputs',
			retain: true,
			singleton: true
		});
		const emitState = ctx.register('wm:state', {
			id: 'sauce-compositor-state',
			retain: true,
			singleton: true
		});

		const initWorkspaces = this.workspaces;
		const initActiveWsId =
			initWorkspaces.find((w) => w.focused)?.id ?? initWorkspaces.find((w) => w.active)?.id ?? null;
		const initWindows = this.windows;
		const initFocusedWin = this.focusedWindow;
		const initColumns = this.columns;
		const initOverview = this.#overviewOpen;
		const initOutputs = this.outputs;
		const initFocusedOut = this.focusedOutput;
		const initLayouts = this.keyboardLayouts.names;
		const initLayoutIdx = this.keyboardLayouts.currentIdx;
		const initCasts = this.screencast.casts;
		const initState = {
			backend: 'sauce-compositor' as const,
			isFullscreen: this.isFullscreen,
			overviewOpen: this.#overviewOpen,
			overviewSupported: true,
			containerChromeSupported: true,
			keyboardLayouts: initLayouts,
			keyboardLayoutIdx: initLayoutIdx,
			screencasting: Boolean(initCasts.some((c) => c.isActive)),
			screencastCasts: initCasts,
			maximizedByOutput: this.#maximizedByOutput,
			maxOrTiledByOutput: this.#maxOrTiledByOutput,
			gamingMode: this.#gamingMode
		};

		const wsHandle = emitWorkspaces({ workspaces: initWorkspaces, activeWorkspaceId: initActiveWsId });
		const winHandle = emitWindows({ windows: initWindows, focusedWindow: initFocusedWin });
		const colHandle = emitColumns({ columns: initColumns, overviewOpen: initOverview });
		const outHandle = emitOutputs({ outputs: initOutputs, focusedOutput: initFocusedOut });
		const stateHandle = emitState(initState);

		let lastWsList = initWorkspaces;
		let lastActiveWsId = initActiveWsId;
		let lastWindows = initWindows;
		let lastFocusedWin = initFocusedWin;
		let lastColumns = initColumns;
		let lastOverview = initOverview;
		let lastOutputs = initOutputs;
		let lastFocusedOut = initFocusedOut;
		let lastState = initState;

		const stopEffects = $effect.root(() => {
			$effect(() => {
				const list = this.workspaces;
				const active = list.find((w) => w.focused)?.id ?? list.find((w) => w.active)?.id ?? null;
				if (list === lastWsList && active === lastActiveWsId) return;
				lastWsList = list;
				lastActiveWsId = active;
				wsHandle.emit({ workspaces: list, activeWorkspaceId: active });
			});
			$effect(() => {
				const list = this.windows;
				const focused = this.focusedWindow;
				if (list === lastWindows && focused === lastFocusedWin) return;
				lastWindows = list;
				lastFocusedWin = focused;
				winHandle.emit({ windows: list, focusedWindow: focused });
			});
			$effect(() => {
				const cols = this.columns;
				const overview = this.#overviewOpen;
				if (cols === lastColumns && overview === lastOverview) return;
				lastColumns = cols;
				lastOverview = overview;
				colHandle.emit({ columns: cols, overviewOpen: overview });
			});
			$effect(() => {
				const outs = this.outputs;
				const focused = this.focusedOutput;
				if (outs === lastOutputs && focused === lastFocusedOut) return;
				lastOutputs = outs;
				lastFocusedOut = focused;
				outHandle.emit({ outputs: outs, focusedOutput: focused });
			});
			$effect(() => {
				const isFullscreen = this.isFullscreen;
				const overviewOpen = this.#overviewOpen;
				const keyboardLayouts = this.#keyboardLayoutNames;
				const keyboardLayoutIdx = this.#keyboardLayoutIdx;
				const screencastCasts = this.#casts;
				const screencasting = Boolean(screencastCasts.some((c) => c.isActive));
				const maximizedByOutput = this.#maximizedByOutput;
				const maxOrTiledByOutput = this.#maxOrTiledByOutput;
				const gamingMode = this.#gamingMode;

				if (
					isFullscreen === lastState.isFullscreen &&
					overviewOpen === lastState.overviewOpen &&
					keyboardLayoutIdx === lastState.keyboardLayoutIdx &&
					screencasting === lastState.screencasting &&
					gamingMode === lastState.gamingMode &&
					stringArraysEqual(keyboardLayouts, lastState.keyboardLayouts) &&
					castsEqual(screencastCasts, lastState.screencastCasts) &&
					boolMapsEqual(maximizedByOutput, lastState.maximizedByOutput) &&
					boolMapsEqual(maxOrTiledByOutput, lastState.maxOrTiledByOutput)
				) {
					return;
				}

				const nextState = {
					backend: 'sauce-compositor' as const,
					isFullscreen,
					overviewOpen,
					overviewSupported: true,
			containerChromeSupported: true,
					keyboardLayouts,
					keyboardLayoutIdx,
					screencasting,
					screencastCasts,
					maximizedByOutput,
					maxOrTiledByOutput,
					gamingMode
				};
				lastState = nextState;
				stateHandle.emit(nextState);
			});
		});

		this.#scope.add(() => {
			stopEffects();
			wsHandle.dispose('stopped');
			winHandle.dispose('stopped');
			colHandle.dispose('stopped');
			outHandle.dispose('stopped');
			stateHandle.dispose('stopped');
			emitWorkspaces.dispose();
			emitWindows.dispose();
			emitColumns.dispose();
			emitOutputs.dispose();
			emitState.dispose();
		});

		const sendWindowTargetedAction = async (
			action: Record<string, unknown>,
			windowId?: WindowId
		): Promise<void> => {
			if (windowId !== undefined && windowId !== null) {
				const numId = Number(windowId);
				if (Number.isFinite(numId) && Number(this.focusedWindow?.id) !== numId) {
					await this.focusWindow(numId);
				}
			}
			await this.#ipc.action(action);
		};

		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:toggle-column-tab-lock', (p) => {
				void sendWindowTargetedAction({ ToggleColumnTabLock: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:toggle-window-tab-pin', (p) => {
				void sendWindowTargetedAction({ ToggleWindowTabPin: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:close-other-tabs', (p) => {
				void sendWindowTargetedAction({ CloseOtherTabs: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:expel-window', (p) => {
				const numId = p?.windowId !== undefined && p?.windowId !== null ? Number(p.windowId) : NaN;
				void this.#ipc.action({
					ConsumeOrExpelWindowRight: { id: Number.isFinite(numId) ? numId : null }
				});
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:start-tab-drag', (p) => {
				void this.startTabDrag(p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:move-tab-left', (p) => {
				void sendWindowTargetedAction({ MoveTabLeft: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:move-tab-right', (p) => {
				void sendWindowTargetedAction({ MoveTabRight: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:consume-window-into-column', (p) => {
				void sendWindowTargetedAction({ ConsumeWindowIntoColumn: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:expel-all-tabs', (p) => {
				void sendWindowTargetedAction({ ExpelAllTabs: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:toggle-column-tabbed-display', (p) => {
				void sendWindowTargetedAction({ ToggleColumnTabbedDisplay: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:switch-preset-column-width', (p) => {
				void sendWindowTargetedAction({ SwitchPresetColumnWidth: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:maximize-column', (p) => {
				void sendWindowTargetedAction({ MaximizeColumn: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:move-column-left', (p) => {
				void sendWindowTargetedAction({ MoveColumnLeft: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId }>('wm:move-column-right', (p) => {
				void sendWindowTargetedAction({ MoveColumnRight: {} }, p?.windowId);
			})
		);
		this.#scope.add(
			ctx.on<{ id?: string | number }>('wm:focus-workspace', (p) => {
				if (p?.id !== undefined) void this.focusWorkspace(p.id);
			})
		);
		this.#scope.add(
			ctx.on<{ id?: string | number }>('wm:focus-window', (p) => {
				if (p?.id !== undefined) void this.focusWindow(p.id);
			})
		);
		this.#scope.add(
			ctx.on<{ id?: string | number }>('wm:close-window', (p) => {
				if (p?.id !== undefined) void this.closeWindow(p.id);
			})
		);
		this.#scope.add(
			ctx.on<{ open?: boolean }>('wm:toggle-overview', (p) => {
				if (p?.open === true) void this.overview.open();
				else if (p?.open === false) void this.overview.close();
				else void this.overview.toggle();
			})
		);
		this.#scope.add(
			ctx.on<{ index?: number }>('wm:switch-keyboard', (p) => {
				if (typeof p?.index === 'number') void this.keyboardLayouts.switchTo(p.index);
				else void this.keyboardLayouts.switchNext();
			})
		);
		this.#scope.add(
			ctx.on<{ on?: boolean }>('wm:outputs-power', (p) => {
				if (typeof p?.on === 'boolean') void this.setOutputsPower(p.on);
			})
		);
		this.#scope.add(
			ctx.on('wm:quit', () => {
				void this.session.quit();
			})
		);
		this.#scope.add(
			ctx.on<{
				token?: string;
				appId?: string;
				output?: string;
				rect?: CompositorOriginRect;
				ttlMs?: number;
			}>('wm:register-launch-origin', (p) => {
				if (!p?.rect) return;
				void this.launchOrigins.registerLaunchOrigin({
					token: p.token,
					appId: p.appId,
					output: p.output,
					rect: p.rect,
					ttlMs: p.ttlMs
				});
			})
		);
		this.#scope.add(
			ctx.on<{ appId?: string; rect?: CompositorOriginRect; output?: string }>(
				'wm:set-app-origin',
				(p) => {
					if (!p?.appId || !p?.rect) return;
					void this.launchOrigins.setAppOrigin(p.appId, p.rect, p.output);
				}
			)
		);
		this.#scope.add(
			ctx.on<{ appId?: string; output?: string }>('wm:clear-app-origin', (p) => {
				if (!p?.appId) return;
				void this.launchOrigins.clearAppOrigin(p.appId, p.output);
			})
		);
		this.#scope.add(
			ctx.on<{
				output?: string;
				scale?: number;
				mode?: { width: number; height: number; refreshHz?: number };
				position?: { x: number; y: number };
				transform?: OutputTransform;
				vrr?: boolean;
				vrrOnDemand?: boolean;
				enabled?: boolean;
			}>('wm:configure-output', (p) => {
				if (!p?.output) return;
				if (typeof p.scale === 'number') void this.outputConfig.setScale(p.output, p.scale);
				if (p.mode) {
					void this.outputConfig.setMode(p.output, p.mode.width, p.mode.height, p.mode.refreshHz);
				}
				if (p.position && typeof p.position.x === 'number' && typeof p.position.y === 'number') {
					void this.outputConfig.setPosition(
						p.output,
						Math.round(p.position.x),
						Math.round(p.position.y)
					);
				}
				if (p.transform) void this.outputConfig.setTransform(p.output, p.transform);
				if (typeof p.vrr === 'boolean') {
					void this.outputConfig.setVrr(p.output, p.vrr, Boolean(p.vrrOnDemand));
				}
				if (typeof p.enabled === 'boolean') void this.outputConfig.setEnabled(p.output, p.enabled);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId; workspaceId?: WorkspaceId }>(
				'wm:move-window-to-workspace',
				(p) => {
					if (p?.windowId !== undefined && p?.workspaceId !== undefined) {
						void this.moveWindowToWorkspace(p.windowId, p.workspaceId);
					}
				}
			)
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId }>('wm:toggle-floating', (p) => {
				void this.toggleWindowFloating(p?.id);
			})
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId }>('wm:toggle-fullscreen', (p) => {
				void this.toggleWindowFullscreen(p?.id);
			})
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId; sticky?: boolean }>('wm:set-window-sticky', (p) => {
				if (typeof p?.sticky === 'boolean') {
					void this.setWindowSticky(p.sticky, p.id);
				}
			})
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId }>('wm:toggle-window-above-fullscreen', (p) => {
				void this.toggleWindowAboveFullscreen(p?.id);
			})
		);
		this.#scope.add(
			ctx.on<{ sessionId?: number; clearDynamic?: boolean }>('wm:stop-cast', (p) => {
				if (p?.clearDynamic) void this.screencast.clearDynamicCast();
				else if (typeof p?.sessionId === 'number') void this.screencast.stopCast?.(p.sessionId);
			})
		);
	}

	/* ---------- Outputs Sync ---------- */

	#scheduleOutputsRefresh(delayMs = 60): void {
		if (!this.#started) return;
		if (this.#cancelOutputsRefreshTimer) {
			this.#cancelOutputsRefreshTimer();
			this.#cancelOutputsRefreshTimer = null;
		}
		this.#cancelOutputsRefreshTimer = this.#scope.timeout(delayMs, () => {
			this.#cancelOutputsRefreshTimer = null;
			if (this.#started) void this.#fetchOutputsOnce();
			return false;
		});
	}

	async #sendOutputAction(output: string, action: unknown): Promise<void> {
		await this.#ipc.outputAction(output, action);
		this.#scheduleOutputsRefresh(80);
	}

	async #fetchOutputsOnce(): Promise<void> {
		if (!this.#started) return;
		try {
			const map = await this.#ipc.outputs();
			if (!this.#started) return;
			this.#rawOutputs.clear();
			for (const [key, val] of Object.entries(map)) {
				if (val && typeof val === 'object') {
					this.#rawOutputs.set(val.name || key, val);
				}
			}
			this.#dirtyOutputs = true;
			this.#dirtyWindows = true;
			this.#scheduleFlush();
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
				const existing = this.#rawWorkspaces.get(workspaceId);
				if (existing) {
					this.#rawWorkspaces.set(workspaceId, { ...existing, layout_mode: layoutMode });
					this.#dirtyWorkspaces = true;
					this.#scheduleFlush();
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

		if (Array.isArray(ev.WorkspacesChanged?.workspaces)) {
			this.#rawWorkspaces.clear();
			const wsOutputs = new Set<string>();
			let hasUnknownOutput = false;
			for (const ws of ev.WorkspacesChanged.workspaces as RawSauceWorkspace[]) {
				if (ws && typeof ws.id === 'number') {
					this.#rawWorkspaces.set(ws.id, ws);
					if (ws.output) {
						wsOutputs.add(ws.output);
						if (this.#rawOutputs.size > 0 && !this.#rawOutputs.has(ws.output)) {
							hasUnknownOutput = true;
						}
					}
				}
			}
			let missingKnownOutput = false;
			if (!hasUnknownOutput && this.#rawOutputs.size > 0 && wsOutputs.size > 0) {
				for (const [outName, rawOut] of this.#rawOutputs) {
					const wasEnabled = rawOut.logical != null && rawOut.current_mode != null;
					if (wasEnabled && !wsOutputs.has(outName)) {
						missingKnownOutput = true;
						break;
					}
				}
			}
			if (hasUnknownOutput || missingKnownOutput) {
				this.#scheduleOutputsRefresh(40);
			}
			this.#dirtyWorkspaces = true;
			this.#dirtyOutputs = true;
			this.#dirtyWindows = true;
			this.#scheduleFlush();
			return;
		}

		if (ev.WorkspaceActivated) {
			const { id, focused } = ev.WorkspaceActivated as { id: number; focused: boolean };
			const target = this.#rawWorkspaces.get(id);
			for (const [wsId, ws] of this.#rawWorkspaces) {
				const sameOut = target && ws.output === target.output;
				const nextActive = wsId === id ? true : sameOut ? false : ws.is_active;
				const nextFocused = focused ? wsId === id : ws.is_focused;
				if (ws.is_active !== nextActive || ws.is_focused !== nextFocused) {
					this.#rawWorkspaces.set(wsId, {
						...ws,
						is_active: nextActive,
						is_focused: nextFocused
					});
				}
			}
			this.#dirtyWorkspaces = true;
			this.#dirtyOutputs = true;
			this.#dirtyWindows = true;
			this.#scheduleFlush();
			return;
		}

		if (ev.WorkspaceActiveWindowChanged) {
			const { workspace_id, active_window_id } = ev.WorkspaceActiveWindowChanged as {
				workspace_id: number;
				active_window_id: number | null;
			};
			const ws = this.#rawWorkspaces.get(workspace_id);
			if (ws && ws.active_window_id !== active_window_id) {
				this.#rawWorkspaces.set(workspace_id, { ...ws, active_window_id });
				this.#dirtyLayoutFlags = true;
				this.#dirtyColumns = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.WorkspaceUrgencyChanged) {
			const { id, urgent } = ev.WorkspaceUrgencyChanged as { id: number; urgent: boolean };
			const ws = this.#rawWorkspaces.get(id);
			if (ws) {
				this.#rawWorkspaces.set(id, { ...ws, is_urgent: Boolean(urgent) });
				this.#dirtyWorkspaces = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (Array.isArray(ev.WindowsChanged?.windows)) {
			this.#rawWindows.clear();
			for (const w of ev.WindowsChanged.windows as RawSauceWindow[]) {
				if (w && typeof w.id === 'number') {
					this.#rawWindows.set(w.id, w);
				}
			}
			this.#dirtyWindows = true;
			this.#dirtyWorkspaces = true;
			this.#scheduleFlush();
			return;
		}

		if (ev.WindowOpenedOrChanged?.window) {
			const win = ev.WindowOpenedOrChanged.window as RawSauceWindow;
			if (win.is_focused) {
				for (const [id, existing] of this.#rawWindows) {
					if (id !== win.id && existing.is_focused) {
						this.#rawWindows.set(id, { ...existing, is_focused: false });
					}
				}
			}
			this.#rawWindows.set(win.id, win);
			this.#dirtyWindows = true;
			this.#dirtyWorkspaces = true;
			this.#scheduleFlush();
			return;
		}

		if (ev.WindowClosed) {
			const { id } = ev.WindowClosed as { id: number };
			if (this.#rawWindows.delete(id)) {
				this.#dirtyWindows = true;
				this.#dirtyWorkspaces = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.WindowFocusChanged) {
			const { id } = ev.WindowFocusChanged as { id: number | null };
			let changed = false;
			for (const [winId, win] of this.#rawWindows) {
				const shouldFocus = id !== null && winId === id;
				if (win.is_focused !== shouldFocus) {
					this.#rawWindows.set(winId, { ...win, is_focused: shouldFocus });
					changed = true;
				}
			}
			if (changed) {
				this.#dirtyWindows = true;
				this.#dirtyLayoutFlags = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.WindowUrgencyChanged) {
			const { id, urgent } = ev.WindowUrgencyChanged as { id: number; urgent: boolean };
			const win = this.#rawWindows.get(id);
			if (win && win.is_urgent !== Boolean(urgent)) {
				this.#rawWindows.set(id, { ...win, is_urgent: Boolean(urgent) });
				this.#dirtyWindows = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.SystemBell) {
			const rawId = (ev.SystemBell as { window_id?: number | null }).window_id;
			const windowId = typeof rawId === 'number' && Number.isFinite(rawId) ? rawId : null;
			this.#ctx?.emit?.('wm:system-bell', { windowId });
			return;
		}

		if (Array.isArray(ev.WindowLayoutsChanged?.changes)) {
			let sizeChanged = false;
			let columnChanged = false;
			const samePair = (a?: [number, number], b?: [number, number]): boolean => {
				if (!a && !b) return true;
				if (!a || !b) return false;
				return Math.abs(Number(a[0]) - Number(b[0])) < 0.5 && Math.abs(Number(a[1]) - Number(b[1])) < 0.5;
			};
			const samePos = (a?: [number, number] | null, b?: [number, number] | null): boolean => {
				if (!a && !b) return true;
				if (!a || !b) return false;
				return Number(a[0]) === Number(b[0]) && Number(a[1]) === Number(b[1]);
			};
			for (const pair of ev.WindowLayoutsChanged.changes as Array<[number, RawSauceWindowLayout]>) {
				if (!Array.isArray(pair) || pair.length < 2) continue;
				const winId = Number(pair[0]);
				const existing = this.#rawWindows.get(winId);
				if (existing) {
					const prevLayout = existing.layout;
					const nextLayout = pair[1];
					const winSizeChanged =
						!samePair(prevLayout?.tile_size, nextLayout?.tile_size) ||
						!samePair(prevLayout?.window_size, nextLayout?.window_size);
					const winColChanged =
						!samePos(prevLayout?.pos_in_scrolling_layout, nextLayout?.pos_in_scrolling_layout) ||
						(prevLayout?.column_id ?? null) !== (nextLayout?.column_id ?? null) ||
						Boolean(prevLayout?.is_tabbed) !== Boolean(nextLayout?.is_tabbed) ||
						(prevLayout?.tab_count ?? 1) !== (nextLayout?.tab_count ?? 1) ||
						Boolean(prevLayout?.is_tab_pinned) !== Boolean(nextLayout?.is_tab_pinned) ||
						Boolean(prevLayout?.is_column_tab_locked) !== Boolean(nextLayout?.is_column_tab_locked) ||
						(prevLayout?.tab_group ?? null) !== (nextLayout?.tab_group ?? null);
					if (winSizeChanged) sizeChanged = true;
					if (winColChanged) columnChanged = true;
					if (winSizeChanged || winColChanged) {
						this.#rawWindows.set(winId, { ...existing, layout: nextLayout });
					} else {
						existing.layout = nextLayout;
					}
				}
			}
			if (sizeChanged) {
				this.#dirtyWindows = true;
				this.#dirtyLayoutFlags = true;
			}
			if (sizeChanged || columnChanged) {
				this.#dirtyColumns = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.OverviewOpenedOrClosed) {
			this.#overviewOpen = Boolean(ev.OverviewOpenedOrClosed.is_open);
			return;
		}

		if (ev.TouchpadToggled && typeof ev.TouchpadToggled.on === 'boolean') {
			this.#touchpadEnabled = ev.TouchpadToggled.on;
			return;
		}

		if (ev.Gesture) {
			this.#ctx?.emit?.('compositor:gesture', ev.Gesture);
			return;
		}

		if (ev.KeyboardLayoutsChanged?.keyboard_layouts) {
			const kl = ev.KeyboardLayoutsChanged.keyboard_layouts;
			if (Array.isArray(kl.names)) {
				this.#keyboardLayoutNames = kl.names.map(String);
			}
			if (typeof kl.current_idx === 'number') {
				this.#keyboardLayoutIdx = kl.current_idx;
			}
			return;
		}

		if (ev.KeyboardLayoutSwitched) {
			const idx = Number(ev.KeyboardLayoutSwitched.idx ?? 0);
			if (Number.isFinite(idx)) {
				this.#keyboardLayoutIdx = idx;
				const layoutName = this.#keyboardLayoutNames[idx] ?? '';
				this.#ctx.emit('compositor:keyboard-layout-switched', {
					idx,
					name: layoutName
				});
				if (layoutName) {
					this.#ctx.emit('toast', {
						id: 'keyboard-layout',
						kind: 'info',
						icon: 'language',
						title: 'Keyboard Layout',
						displayText: layoutName,
						durationMs: 1400
					});
				}
			}
			return;
		}

		if (Array.isArray(ev.CastsChanged?.casts)) {
			this.#rawCasts.clear();
			for (const cast of ev.CastsChanged.casts as RawSauceCast[]) {
				if (cast && typeof cast.stream_id === 'number') {
					this.#rawCasts.set(cast.stream_id, cast);
				}
			}
			this.#dirtyCasts = true;
			this.#scheduleFlush();
			return;
		}

		if (ev.CastStartedOrChanged?.cast) {
			const cast = ev.CastStartedOrChanged.cast as RawSauceCast;
			if (typeof cast.stream_id === 'number') {
				this.#rawCasts.set(cast.stream_id, cast);
				this.#dirtyCasts = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.CastStopped) {
			const streamId = Number(ev.CastStopped.stream_id);
			const prev = this.#rawCasts.get(streamId);
			if (this.#rawCasts.delete(streamId)) {
				if (typeof prev?.pid === 'number') ownChildPidCache.delete(prev.pid);
				this.#dirtyCasts = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.ConfigLoaded) {
			void this.#fetchOutputsOnce();
			void this.#refreshLiveState();
			this.#ctx.emit('compositor:refresh-config', {});
		}
	}

	/* ---------- 16ms Frame Coalescing ---------- */

	#scheduleFlush(): void {
		if (this.#cancelFlushTimer || !this.#started) return;
		this.#cancelFlushTimer = this.#scope.timeout(16, () => {
			this.#cancelFlushTimer = null;
			this.#flushDirtyState();
			return false;
		});
	}

	#flushDirtyState(): void {
		const wsOutputById = new Map<number, string | null>();
		const winCounts = new Map<number, number>();
		let activeFocusedOut = this.#focusedOutputName;

		for (const ws of this.#rawWorkspaces.values()) {
			wsOutputById.set(ws.id, ws.output ?? null);
			if (ws.is_focused && ws.output) {
				activeFocusedOut = ws.output;
			}
		}
		if (!activeFocusedOut) {
			for (const ws of this.#rawWorkspaces.values()) {
				if (ws.is_active && ws.output) {
					activeFocusedOut = ws.output;
					break;
				}
			}
		}
		if (activeFocusedOut !== this.#focusedOutputName) {
			this.#focusedOutputName = activeFocusedOut;
			this.#dirtyOutputs = true;
		}

		if (this.#dirtyWorkspaces || this.#dirtyWindows) {
			for (const w of this.#rawWindows.values()) {
				if (typeof w.workspace_id === 'number') {
					winCounts.set(w.workspace_id, (winCounts.get(w.workspace_id) ?? 0) + 1);
				}
			}
		}

		const outputsDirty = this.#dirtyOutputs;
		if (outputsDirty) {
			this.#dirtyOutputs = false;
			const nextOutputs = buildOutputInfos(this.#rawOutputs, activeFocusedOut);
			if (!outputsEqual(this.outputs, nextOutputs)) {
				this.outputs = nextOutputs;
			}
			if (this.#lidIsClosed && this.#clamshellBlankedOutputs.size === 0) {
				void this.#applyClamshellPolicy();
			}
		}

		const shouldRecomputeLayoutFlags =
			this.#dirtyLayoutFlags || outputsDirty || this.#dirtyWorkspaces || this.#dirtyWindows;
		const shouldRecomputeColumns =
			this.#dirtyColumns || outputsDirty || this.#dirtyWorkspaces || this.#dirtyWindows;
		this.#dirtyLayoutFlags = false;
		this.#dirtyColumns = false;

		if (this.#dirtyWorkspaces) {
			this.#dirtyWorkspaces = false;
			const nextWs = buildWorkspaceInfos(this.#rawWorkspaces, winCounts, this.#workspaceInfoCache);
			const prevWsList = this.workspaces;
			let wsChanged = prevWsList.length !== nextWs.length;
			if (!wsChanged) {
				for (let i = 0; i < nextWs.length; i++) {
					if (prevWsList[i] !== nextWs[i]) {
						wsChanged = true;
						break;
					}
				}
			}
			if (wsChanged) {
				this.workspaces = nextWs;
			}
		}

		if (this.#dirtyWindows) {
			this.#dirtyWindows = false;
			const { windows: nextWindows, focused: nextFocusedWindow } = buildWindowInfos(
				this.#rawWindows,
				wsOutputById,
				this.#rawOutputs,
				this.#windowInfoCache,
				(id, appId, title, pid) => this.#resolveBrowserWindowIcon(id, appId, title, pid)
			);
			const prevWinList = this.windows;
			let winChanged = prevWinList.length !== nextWindows.length;
			if (!winChanged) {
				for (let i = 0; i < nextWindows.length; i++) {
					if (prevWinList[i] !== nextWindows[i]) {
						winChanged = true;
						break;
					}
				}
			}
			if (winChanged) {
				this.windows = nextWindows;
				if (this.#focusedWindow !== nextFocusedWindow) {
					this.#focusedWindow = nextFocusedWindow;
				}
				const nextFullscreen = Boolean(nextFocusedWindow?.fullscreen);
				if (this.#isFullscreen !== nextFullscreen) {
					this.#isFullscreen = nextFullscreen;
				}
			}
		}

		if (shouldRecomputeColumns) {
			this.#recomputeColumns();
		}

		if (shouldRecomputeLayoutFlags) {
			this.#recomputeOutputLayoutFlags();
		}

		if (this.#dirtyCasts) {
			this.#dirtyCasts = false;
			const nextCasts = [...this.#rawCasts.values()]
				.filter((c) => !isInternalShellCaptureCast(c))
				.map(toCastSessionInfo);
			if (!castsEqual(this.#casts, nextCasts)) {
				this.#casts = nextCasts;
			}
		}

		const nextConnector = this.focusedOutput?.name ?? null;
		if (nextConnector !== this.#lastEmittedActiveMonitor) {
			this.#lastEmittedActiveMonitor = nextConnector;
			this.#ctx.emit('host:active-monitor', { connector: nextConnector });
		}
	}

	#recomputeOutputLayoutFlags(): void {
		const { nextMax, nextMaxOrTiled } = computeOutputLayoutFlags(
			this.#rawWorkspaces,
			this.#rawWindows,
			this.#rawOutputs
		);

		if (!boolMapsEqual(this.#maximizedByOutput, nextMax)) {
			this.#maximizedByOutput = nextMax;
		}
		if (!boolMapsEqual(this.#maxOrTiledByOutput, nextMaxOrTiled)) {
			this.#maxOrTiledByOutput = nextMaxOrTiled;
		}
	}

	#recomputeColumns(): void {
		const nextCols = computeColumns(
			this.#rawWorkspaces,
			this.#rawWindows,
			this.windows,
			this.#lastActiveWindowByColId
		);

		if (!columnsEqual(this.columns, nextCols)) {
			this.columns = nextCols;
		}
	}

	/* ---------- Core Compositor Actions ---------- */

	#resolveWorkspaceReference(idOrIdx: WorkspaceId): Record<string, unknown> {
		if (typeof idOrIdx === 'string') {
			const trimmed = idOrIdx.trim();
			const byName = [...this.#rawWorkspaces.values()].find((w) => w.name === trimmed);
			if (byName) return { Name: trimmed };
			if (/^\d+$/.test(trimmed)) {
				const num = Number(trimmed);
				if (this.#rawWorkspaces.has(num)) return { Id: num };
				return { Index: num };
			}
			return { Name: trimmed };
		}
		if (this.#rawWorkspaces.has(idOrIdx)) {
			return { Id: idOrIdx };
		}
		return { Index: idOrIdx };
	}

	async focusWorkspace(idOrIdx: WorkspaceId): Promise<void> {
		await this.#ipc.action({
			FocusWorkspace: { reference: this.#resolveWorkspaceReference(idOrIdx) }
		});
	}

	async focusWindow(id: WindowId): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#ipc.action({ FocusWindow: { id: numId } });
	}

	async closeWindow(id: WindowId): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#ipc.action({ CloseWindow: { id: numId } });
	}

	async moveWindowToWorkspace(windowId: WindowId, workspaceIdOrIdx: WorkspaceId): Promise<void> {
		const numId = Number(windowId);
		if (!Number.isFinite(numId)) return;
		await this.#ipc.action({
			MoveWindowToWorkspace: {
				window_id: numId,
				reference: this.#resolveWorkspaceReference(workspaceIdOrIdx),
				focus: false
			}
		});
	}

	async toggleWindowFloating(id?: WindowId): Promise<void> {
		if (id !== undefined) {
			const numId = Number(id);
			if (!Number.isFinite(numId)) return;
			await this.#ipc.action({ ToggleWindowFloating: { id: numId } });
			return;
		}
		await this.#ipc.action({ ToggleWindowFloating: { id: null } });
	}

	async setWindowFloating(id: WindowId, floating: boolean): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#ipc.action(
			floating ? { MoveWindowToFloating: { id: numId } } : { MoveWindowToTiling: { id: numId } }
		);
	}

	async moveFloatingWindow(id: WindowId, x: number, y: number): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#ipc.action({
			MoveFloatingWindow: {
				id: numId,
				x: { SetFixed: Math.round(x) },
				y: { SetFixed: Math.round(y) }
			}
		});
	}

	async setWindowSize(id: WindowId, width?: number, height?: number): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		if (typeof width === 'number' && Number.isFinite(width)) {
			await this.#ipc.action({
				SetWindowWidth: { id: numId, change: { SetFixed: Math.round(width) } }
			});
		}
		if (typeof height === 'number' && Number.isFinite(height)) {
			await this.#ipc.action({
				SetWindowHeight: { id: numId, change: { SetFixed: Math.round(height) } }
			});
		}
	}

	async toggleWindowFullscreen(id?: WindowId): Promise<void> {
		if (id !== undefined) {
			const numId = Number(id);
			if (!Number.isFinite(numId)) return;
			await this.#ipc.action({ FullscreenWindow: { id: numId } });
			return;
		}
		await this.#ipc.action({ FullscreenWindow: { id: null } });
	}

	async setOutputsPower(on: boolean): Promise<void> {
		await this.#ipc.action(on ? { PowerOnMonitors: {} } : { PowerOffMonitors: {} });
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
