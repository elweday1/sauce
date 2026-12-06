/**
 * Niri Wayland Compositor Capability Provider (`src/modules/niri/index.svelte.ts`).
 *
 * Implements {@link CompositorContract} with ALL 7 optional capability facets over direct
 * asynchronous `$NIRI_SOCKET` Unix domain socket IPC:
 * - ZERO import-time or constructor side effects (everything opens in `start()` and closes in `stop()`).
 * - ZERO blocking socket writes on the GTK4 main loop (uses `writeSocketLineAsync`).
 * - Single persistent `EventStream` connection (NO redundant 6-socket `refresh()` flood on startup —
 *   only 1 async `Outputs` fetch on connect / `ConfigLoaded` for output geometry, modes & EDID).
 * - 16 ms frame coalescing over internal O(1) staging maps for `WindowLayoutsChanged` /
 *   `WorkspaceActiveWindowChanged` storms.
 * - Exponential reconnect backoff (500ms -> 8s capped with jitter), cleanly cancelled in `stop()`.
 * - Stable `edidKey` (`make:model:serial||name`), accurate `hasMaximizedOrTiledOn(output)`,
 *   live screencasts, live output configuration, color picker, and KDL keybind parser (with `include`).
 */

import { attachNiriConfigBridges } from './config-bridges.ts';
import { NiriConfigStore } from './config-store.ts';
import type {
	CastSessionInfo,
	CompositorColorPickerFacet,
	CompositorContract,
	CompositorKeybindsFacet,
	CompositorKeyboardLayoutsFacet,
	CompositorOutputConfigFacet,
	CompositorOverviewFacet,
	CompositorScreencastFacet,
	CompositorSessionFacet,
	CompositorWindowCaptureFacet,
	KeybindEntry,
	OutputInfo,
	OutputMode,
	OutputTransform,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from './types.ts';
import { createDbusClient, type DbusClient } from '#sys/dbus';
import { monitors } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import { exec } from '#sys/process';
import { connectUnix, type UnixSocket } from '#sys/socket';
import { SignalScope } from '#ui/surface';
import { getEnv } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { computeBackoffMs } from '#host/native';

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';
const INTERNAL_PANEL_RE = /^(eDP|LVDS|DSI)/i;

interface RawNiriWorkspace {
	id: number;
	idx: number;
	name: string | null;
	output: string | null;
	is_urgent: boolean;
	is_active: boolean;
	is_focused: boolean;
	active_window_id: number | null;
}

interface RawNiriWindowLayout {
	pos_in_scrolling_layout?: [number, number] | null;
	tile_size?: [number, number];
	window_size?: [number, number];
	tile_pos_in_workspace_view?: [number, number] | null;
	window_offset_in_tile?: [number, number];
}

interface RawNiriWindow {
	id: number;
	title: string | null;
	app_id: string | null;
	pid?: number | null;
	workspace_id: number | null;
	is_focused: boolean;
	is_floating: boolean;
	is_urgent: boolean;
	layout?: RawNiriWindowLayout;
}

interface RawNiriMode {
	width: number;
	height: number;
	refresh_rate: number;
	is_preferred?: boolean;
}

interface RawNiriOutputLogical {
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
	transform: string;
}

interface RawNiriOutput {
	name: string;
	make?: string | null;
	model?: string | null;
	serial?: string | null;
	modes?: RawNiriMode[];
	current_mode?: number | null;
	vrr_supported?: boolean;
	vrr_enabled?: boolean;
	logical?: RawNiriOutputLogical | null;
}

interface RawNiriCast {
	stream_id: number;
	session_id?: number;
	kind?: string;
	target?:
		| 'Nothing'
		| { Window?: { id: number }; Output?: { name: string } }
		| Record<string, unknown>;
	is_dynamic_target?: boolean;
	is_active?: boolean;
	pid?: number | null;
}

function getNiriSocketPath(): string | null {
	const val = getEnv('NIRI_SOCKET');
	return val && val.trim().length > 0 ? val.trim() : null;
}

async function execAsync(argv: readonly string[]): Promise<string> {
	const res = await exec(argv);
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}

function normalizeNiriTransform(raw: string | undefined | null): OutputTransform {
	const t = String(raw ?? 'Normal').trim().toLowerCase().replace(/[_\s]+/g, '');
	switch (t) {
		case '90':
		case 'rotated90':
			return '90';
		case '180':
		case 'rotated180':
			return '180';
		case '270':
		case 'rotated270':
			return '270';
		case 'flipped':
			return 'flipped';
		case 'flipped90':
		case 'flipped-90':
			return 'flipped-90';
		case 'flipped180':
		case 'flipped-180':
			return 'flipped-180';
		case 'flipped270':
		case 'flipped-270':
			return 'flipped-270';
		default:
			return 'normal';
	}
}

function toNiriTransformEnum(transform: OutputTransform): string {
	switch (transform) {
		case 'normal':
			return 'Normal';
		case '90':
			return '90';
		case '180':
			return '180';
		case '270':
			return '270';
		case 'flipped':
			return 'Flipped';
		case 'flipped-90':
			return 'Flipped90';
		case 'flipped-180':
			return 'Flipped180';
		case 'flipped-270':
			return 'Flipped270';
	}
}

function toCastSessionInfo(raw: RawNiriCast): CastSessionInfo {
	let kind: CastSessionInfo['kind'] = 'nothing';
	let targetId: WindowId | null = null;
	let output: string | null = null;

	if (raw.target && typeof raw.target === 'object') {
		const target = raw.target as { Window?: { id?: unknown }; Output?: { name?: unknown } };
		if (target.Window && typeof target.Window.id === 'number') {
			kind = 'window';
			targetId = target.Window.id;
		} else if (target.Output && typeof target.Output.name === 'string') {
			kind = 'output';
			output = target.Output.name;
		}
	}

	return {
		streamId: raw.stream_id,
		sessionId: raw.session_id,
		kind,
		targetId,
		output,
		isActive: Boolean(raw.is_active),
		isDynamicTarget: Boolean(raw.is_dynamic_target),
		pid: typeof raw.pid === 'number' ? raw.pid : undefined
	};
}

function rgbFloatsToHex(rgb: readonly number[]): string | null {
	if (!Array.isArray(rgb) || rgb.length < 3) return null;
	const clampByte = (v: number): number => {
		if (!Number.isFinite(v)) return 0;
		const scaled = v <= 1.0 && rgb.every((c) => c >= 0 && c <= 1.0) ? Math.round(v * 255) : Math.round(v);
		return Math.max(0, Math.min(255, scaled));
	};
	const r = clampByte(Number(rgb[0]));
	const g = clampByte(Number(rgb[1]));
	const b = clampByte(Number(rgb[2]));
	return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

/* ---------- Niri Compositor Provider Implementation ---------- */

class NiriCompositorProvider implements CompositorContract {
	readonly id = 'niri';
	readonly apiVersion = HOST_API_VERSION;

	outputs = $state.raw<OutputInfo[]>([]);
	workspaces = $state.raw<WorkspaceInfo[]>([]);
	windows = $state.raw<WindowInfo[]>([]);
	#focusedOutputName = $state<string>('');
	#lastEmittedActiveMonitor: string | null = null;
	#overviewOpen = $state<boolean>(false);
	#touchpadEnabled = $state<boolean | undefined>(undefined);
	#keyboardLayoutNames = $state.raw<string[]>([]);
	#keyboardLayoutIdx = $state<number>(0);
	#casts = $state.raw<CastSessionInfo[]>([]);

	#ctx: ModuleContext;
	#scope = new SignalScope();
	#started = false;

	// Internal O(1) staging maps (coalesced every 16ms into Svelte $state arrays)
	#rawWorkspaces = new Map<number, RawNiriWorkspace>();
	#rawWindows = new Map<number, RawNiriWindow>();
	#rawOutputs = new Map<string, RawNiriOutput>();
	#rawCasts = new Map<number, RawNiriCast>();
	#windowInfoCache = new Map<number, WindowInfo>();
	#workspaceInfoCache = new Map<number, WorkspaceInfo>();
	#maximizedByOutput = $state<Record<string, boolean>>({});
	#maxOrTiledByOutput = $state<Record<string, boolean>>({});
	#dirtyWorkspaces = false;
	#dirtyWindows = false;
	#dirtyOutputs = false;
	#dirtyCasts = false;
	#dirtyLayoutFlags = false;
	#cancelFlushTimer: (() => void) | null = null;
	#cancelOutputsRefreshTimer: (() => void) | null = null;

	// Persistent EventStream socket state
	#streamSock: UnixSocket | null = null;
	#streamAbort: AbortController | null = null;
	#cancelReconnectTimer: (() => void) | null = null;
	#reconnectAttempt = 0;
	#activeRequests = new Set<AbortController>();

	// Clamshell lid state via UPower D-Bus (event-driven, 0 polling)
	#upowerClient: DbusClient | null = null;
	#lidIsClosed = false;
	#clamshellBlankedOutputs = new Set<string>();

	readonly overview: CompositorOverviewFacet;
	readonly keyboardLayouts: CompositorKeyboardLayoutsFacet;
	readonly outputConfig: CompositorOutputConfigFacet;
	readonly screencast: CompositorScreencastFacet;
	readonly colorPicker: CompositorColorPickerFacet;
	readonly windowCapture: CompositorWindowCaptureFacet;
	readonly keybinds: CompositorKeybindsFacet;
	readonly session: CompositorSessionFacet;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;

		const self = this;

		this.overview = {
			get isOpen(): boolean {
				return self.#overviewOpen;
			},
			async toggle(): Promise<void> {
				await self.#sendAction({ ToggleOverview: {} });
			},
			async open(): Promise<void> {
				await self.#sendAction({ OpenOverview: {} });
			},
			async close(): Promise<void> {
				await self.#sendAction({ CloseOverview: {} });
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
				await self.#sendAction({ SwitchLayout: { layout: 'Next' } });
			},
			async switchTo(idx: number): Promise<void> {
				await self.#sendAction({ SwitchLayout: { layout: { Index: Math.max(0, Math.round(idx)) } } });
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
					Transform: { transform: toNiriTransformEnum(transform) }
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
				await self.#sendAction({
					SetDynamicCastWindow: { id: numericId !== null && Number.isFinite(numericId) ? numericId : null }
				});
			},
			async setDynamicCastOutput(name?: string): Promise<void> {
				await self.#sendAction({
					SetDynamicCastMonitor: { output: name && name.trim() ? name.trim() : null }
				});
			},
			async clearDynamicCast(): Promise<void> {
				await self.#sendAction({ ClearDynamicCastTarget: {} });
			},
			async stopCast(sessionId: number): Promise<void> {
				const numericId = Number(sessionId);
				if (!Number.isFinite(numericId)) return;
				await self.#sendAction({ StopCast: { session_id: numericId } });
			}
		};

		this.colorPicker = {
			async pickColor(): Promise<string | null> {
				try {
					const raw = await execAsync(['niri', 'msg', '-j', 'pick-color']);
					if (!raw) return null;
					const parsed = JSON.parse(raw);
					const rgb = parsed?.rgb ?? parsed?.PickedColor?.rgb;
					if (Array.isArray(rgb)) return rgbFloatsToHex(rgb);
					return null;
				} catch {
					try {
						const res = await self.#sendNiriRequestAsync('PickColor');
						const rgb = res?.PickedColor?.rgb ?? res?.rgb;
						return Array.isArray(rgb) ? rgbFloatsToHex(rgb) : null;
					} catch {
						return null;
					}
				}
			}
		};

		this.windowCapture = {
			async pickWindow(): Promise<string | null> {
				try {
					const raw = await execAsync(['niri', 'msg', '--json', 'pick-window']);
					if (!raw) return null;
					const parsed = JSON.parse(raw);
					const win = parsed?.PickedWindow?.window ?? parsed?.PickedWindow ?? parsed;
					const id = win?.id;
					if (id !== undefined && id !== null) return String(id);
					return null;
				} catch {
					try {
						const res = await self.#sendNiriRequestAsync('PickWindow');
						const win = res?.PickedWindow?.window ?? res?.PickedWindow ?? res;
						const id = win?.id;
						return id !== undefined && id !== null ? String(id) : null;
					} catch {
						return null;
					}
				}
			},
			async screenshotWindow(windowId: string, path: string): Promise<boolean> {
				const cleanId = String(windowId ?? '').trim();
				const cleanPath = String(path ?? '').trim();
				if (!cleanId || !cleanPath) return false;
				try {
					await execAsync([
						'niri',
						'msg',
						'action',
						'screenshot-window',
						'--id',
						cleanId,
						'--path',
						cleanPath
					]);
					return true;
				} catch {
					try {
						const numId = Number(cleanId);
						if (!Number.isFinite(numId)) return false;
						await self.#sendAction({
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
				}
			}
		};

		const configStore = new NiriConfigStore();
		this.keybinds = {
			async listKeybinds(): Promise<KeybindEntry[]> {
				const binds = await configStore.listKeybindsAsync();
				return binds.map((b) => ({
					combo: b.key,
					action: b.action,
					description: b.title || undefined,
					category: b.category || 'System',
					allowWhenLocked: b.allowWhenLocked || undefined
				}));
			}
		};

		this.session = {
			async quit(): Promise<void> {
				await self.#sendAction({ Quit: { skip_confirmation: true } });
			}
		};
	}

	get focusedOutput(): OutputInfo | null {
		if (this.outputs.length === 0) return null;
		const byName = this.#focusedOutputName
			? this.outputs.find((o) => o.name === this.#focusedOutputName)
			: undefined;
		return byName ?? this.outputs.find((o) => o.focused) ?? this.outputs[0] ?? null;
	}

	get focusedWindow(): WindowInfo | null {
		return this.windows.find((w) => w.focused) ?? null;
	}

	get isFullscreen(): boolean {
		return Boolean(this.focusedWindow?.fullscreen);
	}

	get touchpadEnabled(): boolean | undefined {
		return this.#touchpadEnabled;
	}

	hasMaximizedOn(output: string): boolean {
		if (!output || this.#overviewOpen) return false;
		return Boolean(this.#maximizedByOutput[output]);
	}

	hasMaximizedOrTiledOn(output: string): boolean {
		if (!output) return false;
		return Boolean(this.#maxOrTiledByOutput[output]);
	}

	#recomputeOutputLayoutFlags(): void {
		const nextMax: Record<string, boolean> = {};
		const nextMaxOrTiled: Record<string, boolean> = {};

		for (const ws of this.#rawWorkspaces.values()) {
			if (!ws.is_active || !ws.output) continue;
			const outName = ws.output;
			const logical = this.#rawOutputs.get(outName)?.logical ?? null;
			const outW = logical?.width ?? 0;

			// 1. Edge-to-edge maximize (`maximize-window-to-edges`) or fullscreen on active window
			if (outW > 0 && typeof ws.active_window_id === 'number') {
				const activeRaw = this.#rawWindows.get(ws.active_window_id);
				if (activeRaw && activeRaw.workspace_id === ws.id) {
					const sz = activeRaw.layout?.tile_size ?? activeRaw.layout?.window_size;
					if (sz && sz.length >= 2 && Number(sz[0]) >= outW - 2) {
						nextMax[outName] = true;
					}
				}
			}

			// 2. Any tiled, fullscreen, or near-maximized window on this active workspace
			for (const raw of this.#rawWindows.values()) {
				if (raw.workspace_id !== ws.id) continue;
				if (!raw.is_floating) {
					nextMaxOrTiled[outName] = true;
					break;
				}
				if (logical) {
					const sz = raw.layout?.window_size ?? raw.layout?.tile_size;
					if (sz && sz.length >= 2 && sz[0] >= logical.width - 8 && sz[1] >= logical.height - 80) {
						nextMaxOrTiled[outName] = true;
						break;
					}
				}
			}
		}

		const boolMapsEqual = (a: Record<string, boolean>, b: Record<string, boolean>): boolean => {
			const keysA = Object.keys(a);
			const keysB = Object.keys(b);
			if (keysA.length !== keysB.length) return false;
			for (const k of keysA) {
				if (a[k] !== b[k]) return false;
			}
			return true;
		};

		if (!boolMapsEqual(this.#maximizedByOutput, nextMax)) {
			this.#maximizedByOutput = nextMax;
		}
		if (!boolMapsEqual(this.#maxOrTiledByOutput, nextMaxOrTiled)) {
			this.#maxOrTiledByOutput = nextMaxOrTiled;
		}
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		// Watch monitor hotplug/unplug so Outputs refresh immediately
		// even when Niri does not emit a dedicated OutputsChanged event on EventStream.
		this.#scope.add(
			monitors.subscribe(() => {
				if (!this.#started) return;
				this.#scheduleOutputsRefresh(60);
			})
		);

		void this.#initClamshellWatcher();
		this.#connectEventStream();
		this.#installEventBusBridge();
	}

	#installEventBusBridge(): void {
		const ctx = this.#ctx;
		if (!ctx.register || !ctx.on) return;

		const emitWorkspaces = ctx.register('wm:workspaces', {
			id: 'niri-workspaces',
			retain: true,
			singleton: true
		});
		const emitWindows = ctx.register('wm:windows', {
			id: 'niri-windows',
			retain: true,
			singleton: true
		});
		const emitOutputs = ctx.register('wm:outputs', {
			id: 'niri-outputs',
			retain: true,
			singleton: true
		});
		const emitState = ctx.register('wm:state', {
			id: 'niri-state',
			retain: true,
			singleton: true
		});

		const wsHandle = emitWorkspaces({ workspaces: this.workspaces, activeWorkspaceId: null });
		const winHandle = emitWindows({ windows: this.windows, focusedWindow: this.focusedWindow });
		const outHandle = emitOutputs({ outputs: this.outputs, focusedOutput: this.focusedOutput });
		const stateHandle = emitState({
			backend: 'niri',
			isFullscreen: this.isFullscreen,
			overviewOpen: Boolean(this.overview?.isOpen),
			keyboardLayouts: this.keyboardLayouts?.names ?? [],
			keyboardLayoutIdx: this.keyboardLayouts?.currentIdx ?? 0,
			screencasting: Boolean(this.screencast?.casts?.some((c) => c.isActive)),
			screencastCasts: this.screencast?.casts ?? [],
			maximizedByOutput: this.#maximizedByOutput,
			maxOrTiledByOutput: this.#maxOrTiledByOutput
		});

		const stopEffects = $effect.root(() => {
			$effect(() => {
				const list = this.workspaces;
				const active = list.find((w) => w.focused)?.id ?? list.find((w) => w.active)?.id ?? null;
				wsHandle.emit({ workspaces: list, activeWorkspaceId: active });
			});
			$effect(() => {
				winHandle.emit({ windows: this.windows, focusedWindow: this.focusedWindow });
			});
			$effect(() => {
				outHandle.emit({ outputs: this.outputs, focusedOutput: this.focusedOutput });
			});
			$effect(() => {
				stateHandle.emit({
					backend: 'niri',
					isFullscreen: this.isFullscreen,
					overviewOpen: Boolean(this.overview?.isOpen),
					keyboardLayouts: this.keyboardLayouts?.names ?? [],
					keyboardLayoutIdx: this.keyboardLayouts?.currentIdx ?? 0,
					screencasting: Boolean(this.screencast?.casts?.some((c) => c.isActive)),
					screencastCasts: this.screencast?.casts ?? [],
					maximizedByOutput: this.#maximizedByOutput,
					maxOrTiledByOutput: this.#maxOrTiledByOutput
				});
			});
		});

		this.#scope.add(() => {
			stopEffects();
			wsHandle.dispose('stopped');
			winHandle.dispose('stopped');
			outHandle.dispose('stopped');
			stateHandle.dispose('stopped');
			emitWorkspaces.dispose();
			emitWindows.dispose();
			emitOutputs.dispose();
			emitState.dispose();
		});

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
				if (p?.open === true) void this.overview?.open?.();
				else if (p?.open === false) void this.overview?.close?.();
				else void this.overview?.toggle?.();
			})
		);
		this.#scope.add(
			ctx.on<{ index?: number }>('wm:switch-keyboard', (p) => {
				if (typeof p?.index === 'number') void this.keyboardLayouts?.switchTo?.(p.index);
				else void this.keyboardLayouts?.switchNext?.();
			})
		);
		this.#scope.add(
			ctx.on<{ on?: boolean }>('wm:outputs-power', (p) => {
				if (typeof p?.on === 'boolean') void this.setOutputsPower(p.on);
			})
		);
		this.#scope.add(
			ctx.on('wm:quit', () => {
				void this.session?.quit?.();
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
				if (typeof p.scale === 'number') void this.outputConfig?.setScale?.(p.output, p.scale);
				if (p.mode) {
					void this.outputConfig?.setMode?.(p.output, p.mode.width, p.mode.height, p.mode.refreshHz);
				}
				if (p.position && typeof p.position.x === 'number' && typeof p.position.y === 'number') {
					void this.outputConfig?.setPosition?.(p.output, Math.round(p.position.x), Math.round(p.position.y));
				}
				if (p.transform) void this.outputConfig?.setTransform?.(p.output, p.transform);
				if (typeof p.vrr === 'boolean') {
					void this.outputConfig?.setVrr?.(p.output, p.vrr, Boolean(p.vrrOnDemand));
				}
				if (typeof p.enabled === 'boolean') void this.outputConfig?.setEnabled?.(p.output, p.enabled);
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId; workspaceId?: WorkspaceId }>('wm:move-window-to-workspace', (p) => {
				if (p?.windowId !== undefined && p?.workspaceId !== undefined) {
					void this.moveWindowToWorkspace(p.windowId, p.workspaceId);
				}
			})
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
			ctx.on<{ sessionId?: number; clearDynamic?: boolean }>('wm:stop-cast', (p) => {
				if (p?.clearDynamic) void this.screencast?.clearDynamicCast?.();
				else if (typeof p?.sessionId === 'number') void this.screencast?.stopCast?.(p.sessionId);
			})
		);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#lastEmittedActiveMonitor = null;
		this.#clamshellBlankedOutputs.clear();
		this.#windowInfoCache.clear();
		this.#workspaceInfoCache.clear();
		this.#maximizedByOutput = {};
		this.#maxOrTiledByOutput = {};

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
		this.#closeEventStream();

		for (const ac of [...this.#activeRequests]) {
			try {
				ac.abort();
			} catch {
				// ignore
			}
		}
		this.#activeRequests.clear();
		this.#scope.dispose();
	}

	/* ---------- Async Niri Socket IPC (Zero Blocking Writes) ---------- */

	async #sendNiriRequestAsync(payload: unknown): Promise<any> {
		const sockPath = getNiriSocketPath();
		if (!sockPath) {
			throw new Error('NIRI_SOCKET unavailable');
		}
		const ac = new AbortController();
		this.#activeRequests.add(ac);
		let sock: UnixSocket | null = null;
		try {
			sock = await connectUnix(sockPath, { signal: ac.signal });
			await sock.writeLine(JSON.stringify(payload));
			for await (const line of sock.lines(ac.signal)) {
				if (!line) {
					throw new Error('Empty Niri IPC reply');
				}
				const parsed = JSON.parse(line);
				if (parsed?.Err !== undefined) {
					throw new Error(String(parsed.Err));
				}
				return parsed?.Ok ?? parsed;
			}
			throw new Error('Empty Niri IPC reply');
		} finally {
			this.#activeRequests.delete(ac);
			try {
				sock?.close();
			} catch {
				// ignore
			}
		}
	}

	async #sendAction(actionPayload: Record<string, unknown>): Promise<void> {
		await this.#sendNiriRequestAsync({ Action: actionPayload });
	}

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
		await this.#sendNiriRequestAsync({ Output: { output, action } });
		// Schedule a single async Outputs sync so geometry/mode/scale state reflects the change
		this.#scheduleOutputsRefresh(80);
	}

	async #fetchOutputsOnce(): Promise<void> {
		if (!this.#started) return;
		try {
			const res = await this.#sendNiriRequestAsync('Outputs');
			if (!this.#started) return;
			const map = res?.Outputs;
			if (map && typeof map === 'object') {
				this.#rawOutputs.clear();
				for (const [key, val] of Object.entries(map)) {
					if (val && typeof val === 'object') {
						const out = val as RawNiriOutput;
						this.#rawOutputs.set(out.name || key, out);
					}
				}
				this.#dirtyOutputs = true;
				this.#dirtyWindows = true;
				this.#scheduleFlush();
			}
		} catch {
			// transient socket error — retried on reconnect or ConfigLoaded
		}
	}

	/* ---------- Clamshell Lid Watcher (UPower D-Bus + Niri Output Actions) ---------- */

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

	/* ---------- EventStream Connection & Exponential Reconnect ---------- */

	#closeEventStream(): void {
		if (this.#cancelReconnectTimer) {
			this.#cancelReconnectTimer();
			this.#cancelReconnectTimer = null;
		}
		if (this.#streamAbort) {
			try {
				this.#streamAbort.abort();
			} catch {
				// ignore
			}
			this.#streamAbort = null;
		}
		if (this.#streamSock) {
			try {
				this.#streamSock.close();
			} catch {
				// ignore
			}
			this.#streamSock = null;
		}
	}

	#scheduleReconnect(): void {
		if (!this.#started || this.#cancelReconnectTimer) return;
		this.#closeEventStream();
		const delay = computeBackoffMs(this.#reconnectAttempt, 500, 8000);
		this.#reconnectAttempt += 1;
		this.#cancelReconnectTimer = this.#scope.timeout(delay, () => {
			this.#cancelReconnectTimer = null;
			if (this.#started) {
				this.#connectEventStream();
			}
			return false;
		});
	}

	#connectEventStream(): void {
		if (!this.#started) return;
		const sockPath = getNiriSocketPath();
		if (!sockPath) return;

		this.#closeEventStream();
		const ac = new AbortController();
		this.#streamAbort = ac;

		void (async () => {
			let sock: UnixSocket | null = null;
			try {
				sock = await connectUnix(sockPath, { signal: ac.signal });
				if (!this.#started || ac.signal.aborted || this.#streamAbort !== ac) {
					sock.close();
					return;
				}
				this.#streamSock = sock;

				await sock.writeLine('"EventStream"');
				if (!this.#started || ac.signal.aborted || this.#streamAbort !== ac) return;

				let gotHandshake = false;
				for await (const line of sock.lines(ac.signal)) {
					if (!this.#started || ac.signal.aborted || this.#streamAbort !== ac) return;
					if (!gotHandshake) {
						gotHandshake = true;
						this.#reconnectAttempt = 0;
						// Single async Outputs fetch (EventStream already streams workspaces, windows, layouts, casts, overview)
						void this.#fetchOutputsOnce();
						if (line.includes('"Handled"')) {
							continue;
						}
					}
					this.#ingestEventLine(line);
				}

				if (this.#started && !ac.signal.aborted && this.#streamAbort === ac) {
					this.#scheduleReconnect();
				}
			} catch {
				if (this.#started && !ac.signal.aborted && this.#streamAbort === ac) {
					this.#scheduleReconnect();
				}
			} finally {
				if (sock && this.#streamSock !== sock) {
					try {
						sock.close();
					} catch {
						// ignore
					}
				}
			}
		})();
	}

	/* ---------- O(1) Event Ingestion & 16ms Frame Coalescing ---------- */

	#ingestEventLine(line: string): void {
		if (!line) return;
		let ev: Record<string, any>;
		try {
			ev = JSON.parse(line);
		} catch {
			return;
		}
		if (!ev || typeof ev !== 'object') return;

		if (Array.isArray(ev.WorkspacesChanged?.workspaces)) {
			this.#rawWorkspaces.clear();
			const wsOutputs = new Set<string>();
			let hasUnknownOutput = false;
			for (const ws of ev.WorkspacesChanged.workspaces as RawNiriWorkspace[]) {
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
			for (const w of ev.WindowsChanged.windows as RawNiriWindow[]) {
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
			const win = ev.WindowOpenedOrChanged.window as RawNiriWindow;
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

		if (Array.isArray(ev.WindowLayoutsChanged?.changes)) {
			let sizeChanged = false;
			const samePair = (a?: [number, number], b?: [number, number]): boolean => {
				if (!a && !b) return true;
				if (!a || !b) return false;
				return Math.abs(Number(a[0]) - Number(b[0])) < 0.5 && Math.abs(Number(a[1]) - Number(b[1])) < 0.5;
			};
			for (const pair of ev.WindowLayoutsChanged.changes as Array<[number, RawNiriWindowLayout]>) {
				if (!Array.isArray(pair) || pair.length < 2) continue;
				const winId = Number(pair[0]);
				const existing = this.#rawWindows.get(winId);
				if (existing) {
					const prevLayout = existing.layout;
					const nextLayout = pair[1];
					if (
						!samePair(prevLayout?.tile_size, nextLayout?.tile_size) ||
						!samePair(prevLayout?.window_size, nextLayout?.window_size)
					) {
						sizeChanged = true;
					}
					this.#rawWindows.set(winId, { ...existing, layout: nextLayout });
				}
			}
			// Ignore pure scroll-position updates (`tile_pos_in_workspace_view`) during workspace
			// animations so scrolling between columns never triggers a shell-wide windows broadcast!
			if (sizeChanged) {
				this.#dirtyWindows = true;
				this.#dirtyLayoutFlags = true;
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
			for (const cast of ev.CastsChanged.casts as RawNiriCast[]) {
				if (cast && typeof cast.stream_id === 'number') {
					this.#rawCasts.set(cast.stream_id, cast);
				}
			}
			this.#dirtyCasts = true;
			this.#scheduleFlush();
			return;
		}

		if (ev.CastStartedOrChanged?.cast) {
			const cast = ev.CastStartedOrChanged.cast as RawNiriCast;
			if (typeof cast.stream_id === 'number') {
				this.#rawCasts.set(cast.stream_id, cast);
				this.#dirtyCasts = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.CastStopped) {
			const streamId = Number(ev.CastStopped.stream_id);
			if (this.#rawCasts.delete(streamId)) {
				this.#dirtyCasts = true;
				this.#scheduleFlush();
			}
			return;
		}

		if (ev.ConfigLoaded) {
			void this.#fetchOutputsOnce();
			this.#ctx.emit('compositor:refresh-config', {});
		}
	}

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
			const nextOutputs: OutputInfo[] = [];
			for (const raw of this.#rawOutputs.values()) {
				const name = String(raw.name ?? '').trim();
				const make = String(raw.make ?? '').trim();
				const model = String(raw.model ?? '').trim();
				const serial = String(raw.serial ?? '').trim();
				const edidKey = `${make}:${model}:${serial || name}`;
				const rawModes = Array.isArray(raw.modes) ? raw.modes : [];
				const curIdx = typeof raw.current_mode === 'number' ? raw.current_mode : -1;
				const modes: OutputMode[] = rawModes.map((m, idx) => ({
					width: Number(m.width ?? 0),
					height: Number(m.height ?? 0),
					refreshHz: +(Number(m.refresh_rate ?? 60000) / 1000).toFixed(2),
					preferred: Boolean(m.is_preferred),
					current: idx === curIdx
				}));
				const activeMode = curIdx >= 0 ? modes[curIdx] : modes.find((m) => m.preferred) ?? modes[0];
				const logical = raw.logical ?? null;
				const enabled = logical !== null && raw.current_mode !== null && raw.current_mode !== undefined;

				nextOutputs.push({
					name,
					make,
					model,
					serial,
					edidKey,
					x: Number(logical?.x ?? 0),
					y: Number(logical?.y ?? 0),
					width: Number(logical?.width ?? activeMode?.width ?? 0),
					height: Number(logical?.height ?? activeMode?.height ?? 0),
					scale: Number(logical?.scale ?? 1),
					refreshHz: activeMode?.refreshHz ?? 60,
					transform: normalizeNiriTransform(logical?.transform),
					vrrSupported: Boolean(raw.vrr_supported),
					vrrEnabled: Boolean(raw.vrr_enabled),
					focused: Boolean(activeFocusedOut && name === activeFocusedOut),
					enabled,
					modes
				});
			}
			nextOutputs.sort((a, b) => a.x - b.x || a.y - b.y || a.name.localeCompare(b.name));
			this.outputs = nextOutputs;
			if (this.#lidIsClosed && this.#clamshellBlankedOutputs.size === 0) {
				void this.#applyClamshellPolicy();
			}
		}

		const shouldRecomputeLayoutFlags =
			this.#dirtyLayoutFlags || outputsDirty || this.#dirtyWorkspaces || this.#dirtyWindows;
		this.#dirtyLayoutFlags = false;

		if (this.#dirtyWorkspaces) {
			this.#dirtyWorkspaces = false;
			const nextWs: WorkspaceInfo[] = [];
			const seenWs = new Set<number>();
			for (const ws of this.#rawWorkspaces.values()) {
				seenWs.add(ws.id);
				const nextCount = winCounts.get(ws.id) ?? 0;
				const nextName = ws.name ?? null;
				const nextOut = ws.output ?? null;
				const nextActive = Boolean(ws.is_active);
				const nextFocused = Boolean(ws.is_focused);
				const nextUrgent = Boolean(ws.is_urgent);
				const prev = this.#workspaceInfoCache.get(ws.id);
				if (
					prev &&
					prev.idx === ws.idx &&
					prev.name === nextName &&
					prev.output === nextOut &&
					prev.active === nextActive &&
					prev.focused === nextFocused &&
					prev.urgent === nextUrgent &&
					prev.windowCount === nextCount
				) {
					nextWs.push(prev);
				} else {
					const created: WorkspaceInfo = {
						id: ws.id,
						idx: ws.idx,
						name: nextName,
						output: nextOut,
						active: nextActive,
						focused: nextFocused,
						urgent: nextUrgent,
						windowCount: nextCount
					};
					this.#workspaceInfoCache.set(ws.id, created);
					nextWs.push(created);
				}
			}
			for (const k of this.#workspaceInfoCache.keys()) {
				if (!seenWs.has(k)) this.#workspaceInfoCache.delete(k);
			}
			nextWs.sort(
				(a, b) =>
					String(a.output ?? '').localeCompare(String(b.output ?? '')) ||
					a.idx - b.idx ||
					Number(a.id) - Number(b.id)
			);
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
			const nextWindows: WindowInfo[] = [];
			const seenWin = new Set<number>();
			for (const w of this.#rawWindows.values()) {
				seenWin.add(w.id);
				const output =
					typeof w.workspace_id === 'number' ? (wsOutputById.get(w.workspace_id) ?? null) : null;
				const logical = output ? this.#rawOutputs.get(output)?.logical : null;
				const sz = w.layout?.window_size ?? w.layout?.tile_size;
				const fullscreen = Boolean(
					!w.is_floating &&
						logical &&
						sz &&
						sz.length >= 2 &&
						sz[0] >= logical.width - 2 &&
						sz[1] >= logical.height - 2
				);
				const title = String(w.title ?? '');
				const appId = String(w.app_id ?? '');
				const workspaceId = w.workspace_id ?? null;
				const focused = Boolean(w.is_focused);
				const floating = Boolean(w.is_floating);
				const urgent = Boolean(w.is_urgent);
				const pid = typeof w.pid === 'number' ? w.pid : undefined;
				const prev = this.#windowInfoCache.get(w.id);
				if (
					prev &&
					prev.title === title &&
					prev.appId === appId &&
					prev.workspaceId === workspaceId &&
					prev.output === output &&
					prev.focused === focused &&
					prev.floating === floating &&
					prev.fullscreen === fullscreen &&
					prev.urgent === urgent &&
					prev.pid === pid
				) {
					nextWindows.push(prev);
				} else {
					const created: WindowInfo = {
						id: w.id,
						title,
						appId,
						workspaceId,
						output,
						focused,
						floating,
						fullscreen,
						urgent,
						pid
					};
					this.#windowInfoCache.set(w.id, created);
					nextWindows.push(created);
				}
			}
			for (const k of this.#windowInfoCache.keys()) {
				if (!seenWin.has(k)) this.#windowInfoCache.delete(k);
			}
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
			}
		}

		if (shouldRecomputeLayoutFlags) {
			this.#recomputeOutputLayoutFlags();
		}

		if (this.#dirtyCasts) {
			this.#dirtyCasts = false;
			this.#casts = [...this.#rawCasts.values()].map(toCastSessionInfo);
		}

		const nextConnector = this.focusedOutput?.name ?? null;
		if (nextConnector !== this.#lastEmittedActiveMonitor) {
			this.#lastEmittedActiveMonitor = nextConnector;
			this.#ctx.emit('host:active-monitor', { connector: nextConnector });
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
		await this.#sendAction({
			FocusWorkspace: { reference: this.#resolveWorkspaceReference(idOrIdx) }
		});
	}

	async focusWindow(id: WindowId): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#sendAction({ FocusWindow: { id: numId } });
	}

	async closeWindow(id: WindowId): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#sendAction({ CloseWindow: { id: numId } });
	}

	async moveWindowToWorkspace(windowId: WindowId, workspaceIdOrIdx: WorkspaceId): Promise<void> {
		const numId = Number(windowId);
		if (!Number.isFinite(numId)) return;
		await this.#sendAction({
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
			await this.#sendAction({ ToggleWindowFloating: { id: numId } });
			return;
		}
		await this.#sendAction({ ToggleWindowFloating: { id: null } });
	}

	async toggleWindowFullscreen(id?: WindowId): Promise<void> {
		if (id !== undefined) {
			const numId = Number(id);
			if (!Number.isFinite(numId)) return;
			await this.#sendAction({ FullscreenWindow: { id: numId } });
			return;
		}
		await this.#sendAction({ FullscreenWindow: { id: null } });
	}

	async setOutputsPower(on: boolean): Promise<void> {
		await this.#sendAction(on ? { PowerOnMonitors: {} } : { PowerOffMonitors: {} });
	}
}

/** Headless module for Niri Wayland compositor (`provides: 'compositor'`). */
export const niriModule: ModuleBehavior = {
	probe(): boolean {
		const sock = getNiriSocketPath();
		if (!sock) return false;
		return existsSync(sock);
	},

	check() {
		const sock = getNiriSocketPath();
		return [
			{
				id: 'module.compositor.niri',
				category: 'modules',
				name: 'Compositor (Niri)',
				status: sock ? 'ok' : 'warn',
				message: sock ? `Niri IPC socket active (${sock})` : 'NIRI_SOCKET is not set'
			}
		];
	},

	async start(ctx: ModuleContext) {
		const instance = new NiriCompositorProvider(ctx);
		await instance.start();
		ctx.provide<CompositorContract>('compositor', instance);
		const configBridges = attachNiriConfigBridges(ctx);
		return () => {
			configBridges.dispose();
			return instance.stop();
		};
	}
};

export default niriModule;
