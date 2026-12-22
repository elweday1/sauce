/**
 * Asynchronous Unix Socket JSON-RPC & NDJSON EventStream Client (`src/modules/sauce-compositor/ipc.ts`).
 *
 * Connects to `$SAUCE_COMPOSITOR_SOCKET` (falling back to `$XDG_RUNTIME_DIR/sauce-compositor.sock`
 * when requested) strictly over `#sys/socket` — zero direct GTK/GI or blocking I/O.
 */

import { existsSync } from '#sys/fs';
import { connectUnix, type UnixSocket } from '#sys/socket';
import { getEnv, getUserRuntimeDir } from '#host/env';
import { computeBackoffMs } from '#host/native';
import { SignalScope } from '#ui/surface';
import type {
	BindSpec,
	CompositorState,
	GamingModeStatus,
	LayerRule,
	LogicalRect,
	ScratchpadInfo,
	ShaderProgramSpec,
	ShaderSlot,
	ShaderSlotInfo,
	ShaderSlotWire,
	StatePatch,
	WindowRule,
	WorkspaceLayoutMode,
	WorkspaceLayoutModeWire
} from './types.ts';

export function normalizeWorkspaceLayoutMode(mode: WorkspaceLayoutMode): WorkspaceLayoutModeWire {
	const key = String(mode).trim().toLowerCase().replace(/_/g, '-');
	switch (key) {
		case 'scroll-vertical':
		case 'scrollvertical':
		case 'vertical':
		case 'biri':
			return 'ScrollVertical';
		default:
			return 'ScrollHorizontal';
	}
}

export function normalizeShaderSlot(slot: ShaderSlot): ShaderSlotWire {
	const key = String(slot).trim().toLowerCase().replace(/_/g, '-');
	switch (key) {
		case 'backdrop':
			return 'Backdrop';
		case 'clip-mask':
		case 'clipmask':
			return 'ClipMask';
		case 'window':
			return 'Window';
		case 'unfocused-window':
		case 'unfocusedwindow':
			return 'UnfocusedWindow';
		case 'focus-ring':
		case 'focusring':
			return 'FocusRing';
		case 'post-process':
		case 'postprocess':
			return 'PostProcess';
		case 'blur-kernel':
		case 'blurkernel':
			return 'BlurKernel';
		default:
			throw new Error(`Unknown shader slot "${slot}"`);
	}
}

export const SAUCE_SOCKET_ENV = 'SAUCE_COMPOSITOR_SOCKET';
export const DEFAULT_SAUCE_SOCKET_NAME = 'sauce-compositor.sock';

export interface RawSauceWorkspace {
	id: number;
	idx: number;
	name: string | null;
	output: string | null;
	is_urgent: boolean;
	is_active: boolean;
	is_focused: boolean;
	active_window_id: number | null;
	hidden?: boolean;
	layout_mode?: WorkspaceLayoutModeWire;
}

export interface RawSauceWindowLayout {
	pos_in_scrolling_layout?: [number, number] | null;
	tile_size?: [number, number];
	window_size?: [number, number];
	tile_pos_in_workspace_view?: [number, number] | null;
	window_offset_in_tile?: [number, number];
	column_id?: number | null;
	is_tabbed?: boolean;
	tab_count?: number;
	is_tab_pinned?: boolean;
	is_column_tab_locked?: boolean;
	tab_group?: string | null;
}

export interface RawSauceWindow {
	id: number;
	title: string | null;
	app_id: string | null;
	pid?: number | null;
	workspace_id: number | null;
	is_focused: boolean;
	is_floating: boolean;
	is_urgent: boolean;
	is_fullscreen?: boolean;
	sticky?: boolean;
	above_fullscreen?: boolean;
	minimized?: boolean;
	parent_id?: number | null;
	is_modal?: boolean;
	is_popup_like?: boolean;
	icon_name?: string | null;
	layout?: RawSauceWindowLayout;
}

export interface RawSauceMode {
	width: number;
	height: number;
	refresh_rate: number;
	is_preferred?: boolean;
}

export interface RawSauceOutputLogical {
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
	transform: string;
}

export interface RawSauceOutput {
	name: string;
	make?: string | null;
	model?: string | null;
	serial?: string | null;
	modes?: RawSauceMode[];
	current_mode?: number | null;
	vrr_supported?: boolean;
	vrr_enabled?: boolean;
	logical?: RawSauceOutputLogical | null;
}

export interface RawSauceCast {
	stream_id: number;
	session_id?: number;
	kind?: string;
	target?:
		| 'Nothing'
		| { Window?: { id: number }; Output?: { name: string }; Nothing?: Record<string, never> }
		| Record<string, unknown>;
	is_dynamic_target?: boolean;
	is_active?: boolean;
	pid?: number | null;
}

export type SauceEventPayload = string | Record<string, unknown>;

export interface SubscribeOptions {
	/** Optional external AbortSignal to stop streaming and reconnects. */
	signal?: AbortSignal;
	/** Called after a stream connection completes its initial EventStream handshake. */
	onConnect?: () => void;
	/** Called when the stream disconnects before scheduling a reconnect. */
	onDisconnect?: (err?: unknown) => void;
	/** Base reconnect backoff in milliseconds (default 500). */
	baseBackoffMs?: number;
	/** Max reconnect backoff in milliseconds (default 8000). */
	maxBackoffMs?: number;
}

export interface SauceEventSubscription {
	close(): void;
}

/**
 * Returns the explicit `$SAUCE_COMPOSITOR_SOCKET` env var if set and non-empty.
 */
export function getExplicitSauceSocketPath(): string | null {
	const raw = getEnv(SAUCE_SOCKET_ENV);
	return raw && raw.trim().length > 0 ? raw.trim() : null;
}

/**
 * Resolves the `sauce-compositor` Unix socket path:
 * 1. `$SAUCE_COMPOSITOR_SOCKET` when set
 * 2. `$XDG_RUNTIME_DIR/sauce-compositor.sock` when `allowRuntimeFallback` is true
 */
export function resolveSauceSocketPath(allowRuntimeFallback = true): string | null {
	const explicit = getExplicitSauceSocketPath();
	if (explicit) return explicit;
	if (!allowRuntimeFallback) return null;
	const runtimeDir = getUserRuntimeDir();
	if (runtimeDir && runtimeDir.trim().length > 0) {
		return `${runtimeDir.replace(/\/+$/, '')}/${DEFAULT_SAUCE_SOCKET_NAME}`;
	}
	return null;
}

/**
 * Returns `true` only when `$SAUCE_COMPOSITOR_SOCKET` is explicitly set and exists on disk,
 * guaranteeing clean dormancy on stock Niri / Hyprland sessions.
 */
export function isSauceCompositorAvailable(): boolean {
	const explicit = getExplicitSauceSocketPath();
	if (!explicit) return false;
	return existsSync(explicit);
}

export const DEFAULT_SAUCE_REQUEST_TIMEOUT_MS = 5000;

export interface SauceIpcClientOptions {
	/** Override socket path resolver (primarily for tests). */
	resolvePath?: () => string | null;
	/** Default per-request total deadline timeout in ms (defaults to 5000; 0 disables). */
	timeoutMs?: number;
}

/**
 * Clean async JSON-RPC + NDJSON EventStream client for `sauce-compositor`.
 */
export class SauceIpcClient {
	#resolvePath: () => string | null;
	#timeoutMs: number | undefined;
	#activeRequests = new Set<AbortController>();
	#subscriptions = new Set<SauceEventSubscription>();
	#disposed = false;

	constructor(opts: SauceIpcClientOptions = {}) {
		this.#resolvePath = opts.resolvePath ?? (() => resolveSauceSocketPath(true));
		this.#timeoutMs = opts.timeoutMs;
	}

	get socketPath(): string | null {
		return this.#resolvePath();
	}

	/**
	 * Sends a single JSON-RPC `Request` line and parses the single-line `Reply` (`Ok` | `Err`).
	 */
	async request<T = Record<string, unknown>>(payload: unknown, signal?: AbortSignal): Promise<T> {
		if (this.#disposed) {
			throw new Error('SauceIpcClient is disposed');
		}
		const sockPath = this.#resolvePath();
		if (!sockPath) {
			throw new Error(`${SAUCE_SOCKET_ENV} unavailable`);
		}

		const ac = new AbortController();
		const deadlineMs =
			this.#timeoutMs === undefined ? DEFAULT_SAUCE_REQUEST_TIMEOUT_MS : this.#timeoutMs;
		let timedOut = false;
		let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
		let sock: UnixSocket | null = null;

		const abortWithSocketClose = (reason?: unknown) => {
			if (!ac.signal.aborted) {
				ac.abort(reason);
			}
			try {
				sock?.close();
			} catch {
				// ignore
			}
		};
		const onExternalAbort = () => abortWithSocketClose(signal?.reason);
		if (signal) {
			if (signal.aborted) {
				abortWithSocketClose(signal.reason);
			} else {
				signal.addEventListener('abort', onExternalAbort, { once: true });
			}
		}

		if (deadlineMs > 0 && !ac.signal.aborted) {
			deadlineTimer = setTimeout(() => {
				deadlineTimer = null;
				timedOut = true;
				abortWithSocketClose(new Error(`sauce-compositor IPC request timed out after ${deadlineMs}ms`));
			}, deadlineMs);
		}

		this.#activeRequests.add(ac);
		try {
			sock = await connectUnix(sockPath, {
				signal: ac.signal,
				timeoutMs: deadlineMs > 0 ? deadlineMs : undefined
			});
			if (ac.signal.aborted) {
				throw timedOut
					? new Error(`sauce-compositor IPC request timed out after ${deadlineMs}ms`)
					: new Error('sauce-compositor IPC request aborted');
			}
			await (sock.writeLine as (line: string, sig?: AbortSignal) => Promise<void>)(
				JSON.stringify(payload),
				ac.signal
			);
			for await (const line of sock.lines(ac.signal)) {
				if (!line) {
					throw new Error('Empty sauce-compositor IPC reply');
				}
				const parsed = JSON.parse(line) as { Ok?: unknown; Err?: unknown } & Record<string, unknown>;
				if (parsed && typeof parsed === 'object' && 'Err' in parsed && parsed.Err !== undefined) {
					throw new Error(String(parsed.Err));
				}
				return (('Ok' in parsed ? parsed.Ok : parsed) as T);
			}
			if (timedOut) {
				throw new Error(`sauce-compositor IPC request timed out after ${deadlineMs}ms`);
			}
			throw new Error('Empty sauce-compositor IPC reply');
		} catch (err) {
			if (timedOut) {
				throw new Error(`sauce-compositor IPC request timed out after ${deadlineMs}ms`, {
					cause: err
				});
			}
			throw err;
		} finally {
			if (deadlineTimer !== null) {
				clearTimeout(deadlineTimer);
			}
			if (signal) {
				signal.removeEventListener('abort', onExternalAbort);
			}
			this.#activeRequests.delete(ac);
			try {
				sock?.close();
			} catch {
				// ignore
			}
		}
	}

	/* ---------- Typed Request/Response Commands ---------- */

	async version(): Promise<string> {
		const res = await this.request<{ Version?: string } | string>('Version');
		if (typeof res === 'string') return res;
		return String(res?.Version ?? '');
	}

	async getState(): Promise<CompositorState> {
		const res = await this.request<{ State?: CompositorState }>('GetState');
		if (!res || typeof res !== 'object' || !res.State) {
			throw new Error('Malformed GetState reply from sauce-compositor');
		}
		return res.State;
	}

	async patchState(patch: StatePatch, opts?: { ephemeral?: boolean }): Promise<void> {
		const ephemeral = opts?.ephemeral !== undefined ? Boolean(opts.ephemeral) : Boolean(patch.ephemeral);
		await this.request({
			PatchState: {
				patch: {
					...patch,
					ephemeral
				}
			}
		});
	}

	async applyState(state: CompositorState): Promise<void> {
		await this.request({ ApplyState: { state } });
	}

	async saveState(): Promise<string> {
		const res = await this.request<{ StateSaved?: { path?: string } }>('SaveState');
		return String(res?.StateSaved?.path ?? '');
	}

	async revertState(): Promise<void> {
		await this.request('RevertState');
	}

	async addBind(spec: BindSpec): Promise<void> {
		await this.request({ AddBind: spec });
	}

	async removeBind(key: string): Promise<void> {
		await this.request({ RemoveBind: { key } });
	}

	async addWindowRule(rule: WindowRule): Promise<void> {
		await this.request({ AddWindowRule: rule });
	}

	async addLayerRule(rule: LayerRule): Promise<void> {
		await this.request({ AddLayerRule: rule });
	}

	async action(actionPayload: Record<string, unknown>): Promise<void> {
		await this.request({ Action: actionPayload });
	}

	async outputAction(output: string, actionPayload: unknown): Promise<unknown> {
		return this.request({ Output: { output, action: actionPayload } });
	}

	async windows(): Promise<RawSauceWindow[]> {
		const res = await this.request<{ Windows?: RawSauceWindow[] }>('Windows');
		return Array.isArray(res?.Windows) ? res.Windows : [];
	}

	async workspaces(): Promise<RawSauceWorkspace[]> {
		const res = await this.request<{ Workspaces?: RawSauceWorkspace[] }>('Workspaces');
		return Array.isArray(res?.Workspaces) ? res.Workspaces : [];
	}

	async outputs(): Promise<Record<string, RawSauceOutput>> {
		const res = await this.request<{ Outputs?: Record<string, RawSauceOutput> }>('Outputs');
		return res?.Outputs && typeof res.Outputs === 'object' ? res.Outputs : {};
	}

	async casts(): Promise<RawSauceCast[]> {
		const res = await this.request<{ Casts?: RawSauceCast[] }>('Casts');
		return Array.isArray(res?.Casts) ? res.Casts : [];
	}

	async pickWindow(): Promise<RawSauceWindow | null> {
		const res = await this.request<{ PickedWindow?: RawSauceWindow | null }>('PickWindow');
		return res?.PickedWindow ?? null;
	}

	async pickColor(): Promise<[number, number, number] | null> {
		const res = await this.request<{ PickedColor?: { rgb?: number[] } | null }>('PickColor');
		const rgb = res?.PickedColor?.rgb;
		if (Array.isArray(rgb) && rgb.length >= 3) {
			return [Number(rgb[0]), Number(rgb[1]), Number(rgb[2])];
		}
		return null;
	}

	/* ---------- Phase 2: Hybrid Layouts, Scratchpads, Sticky, Minimize, DWT, Gaming Mode ---------- */

	async setWindowSticky(sticky: boolean, id?: number | null): Promise<void> {
		await this.action({ SetWindowSticky: { id: id ?? null, sticky: Boolean(sticky) } });
	}

	async toggleWindowSticky(id?: number | null): Promise<void> {
		await this.action({ ToggleWindowSticky: { id: id ?? null } });
	}

	async toggleWindowAboveFullscreen(id?: number | null): Promise<void> {
		await this.action({ ToggleWindowAboveFullscreen: { id: id ?? null } });
	}

	async setWorkspaceLayout(
		mode: WorkspaceLayoutMode,
		reference?: Record<string, unknown> | null
	): Promise<void> {
		await this.action({
			SetWorkspaceLayout: {
				mode: normalizeWorkspaceLayoutMode(mode),
				reference: reference ?? null
			}
		});
	}

	async cycleWorkspaceLayout(reference?: Record<string, unknown> | null): Promise<void> {
		await this.action({
			CycleWorkspaceLayout: { reference: reference ?? null }
		});
	}

	async toggleScratchpad(name: string): Promise<void> {
		await this.action({ ToggleScratchpad: { name } });
	}

	async moveWindowToScratchpad(name: string, id?: number | null): Promise<void> {
		await this.action({ MoveWindowToScratchpad: { id: id ?? null, name } });
	}

	async listScratchpads(): Promise<ScratchpadInfo[]> {
		const res = await this.request<{ Scratchpads?: ScratchpadInfo[] }>('ListScratchpads');
		return Array.isArray(res?.Scratchpads) ? res.Scratchpads : [];
	}

	async minimizeWindow(id?: number | null, targetRect?: LogicalRect | null): Promise<void> {
		await this.action({
			MinimizeWindow: {
				id: id ?? null,
				target_rect: targetRect ?? null
			}
		});
	}

	async unminimizeWindow(id: number, originRect?: LogicalRect | null): Promise<void> {
		await this.action({
			UnminimizeWindow: {
				id,
				origin_rect: originRect ?? null
			}
		});
	}

	async startTabDrag(id?: number | null): Promise<void> {
		await this.action({ StartTabDrag: { id: id ?? null } });
	}

	async toggleDwt(): Promise<void> {
		await this.action({ ToggleDwt: {} });
	}

	async setDwt(enabled: boolean): Promise<void> {
		await this.action({ SetDwt: { enabled: Boolean(enabled) } });
	}

	async setGamingMode(enabled: boolean | null): Promise<void> {
		await this.action({ SetGamingMode: { enabled } });
	}

	async getGamingMode(): Promise<GamingModeStatus> {
		const res = await this.request<{ GamingMode?: GamingModeStatus }>('GamingModeState');
		const gm = res?.GamingMode;
		return {
			active: Boolean(gm?.active),
			window_id: typeof gm?.window_id === 'number' ? gm.window_id : null,
			manual_override: typeof gm?.manual_override === 'boolean' ? gm.manual_override : null
		};
	}

	/* ---------- Phase 3: Programmable GLSL Shaders & Luminance Probes ---------- */

	async setShader(slot: ShaderSlot, spec: ShaderProgramSpec): Promise<void> {
		const wireSlot = normalizeShaderSlot(slot);
		await this.request({
			SetShader: {
				slot: wireSlot,
				spec: {
					source: spec.source ?? null,
					path: spec.path ?? null,
					enabled: spec.enabled ?? true,
					uniforms: spec.uniforms ?? {}
				}
			}
		});
	}

	async clearShader(slot: ShaderSlot): Promise<void> {
		await this.request({
			ClearShader: {
				slot: normalizeShaderSlot(slot)
			}
		});
	}

	async listShaders(): Promise<ShaderSlotInfo[]> {
		const res = await this.request<{ Shaders?: ShaderSlotInfo[] }>('ListShaders');
		return Array.isArray(res?.Shaders) ? res.Shaders : [];
	}

	async registerLuminanceProbe(id: string, rect: LogicalRect): Promise<void> {
		await this.request({
			RegisterLuminanceProbe: {
				id,
				rect
			}
		});
	}

	async unregisterLuminanceProbe(id: string): Promise<void> {
		await this.request({
			UnregisterLuminanceProbe: {
				id
			}
		});
	}

	/* ---------- NDJSON EventStream Subscription with Reconnect ---------- */

	subscribe(
		onEvent: (event: SauceEventPayload) => void,
		opts: SubscribeOptions = {}
	): SauceEventSubscription {
		const scope = new SignalScope();
		const baseBackoff = opts.baseBackoffMs ?? 500;
		const maxBackoff = opts.maxBackoffMs ?? 8000;

		let closed = false;
		let reconnectAttempt = 0;
		let activeSock: UnixSocket | null = null;
		let activeAbort: AbortController | null = null;
		let cancelReconnect: (() => void) | null = null;

		const closeActiveStream = () => {
			if (cancelReconnect) {
				cancelReconnect();
				cancelReconnect = null;
			}
			if (activeAbort) {
				try {
					activeAbort.abort();
				} catch {
					// ignore
				}
				activeAbort = null;
			}
			if (activeSock) {
				try {
					activeSock.close();
				} catch {
					// ignore
				}
				activeSock = null;
			}
		};

		const scheduleReconnect = (err?: unknown) => {
			if (closed || this.#disposed || cancelReconnect) return;
			closeActiveStream();
			opts.onDisconnect?.(err);
			const delay = computeBackoffMs(reconnectAttempt, baseBackoff, maxBackoff);
			reconnectAttempt += 1;
			cancelReconnect = scope.timeout(delay, () => {
				cancelReconnect = null;
				if (!closed && !this.#disposed) {
					connectStream();
				}
				return false;
			});
		};

		const connectStream = () => {
			if (closed || this.#disposed) return;
			const sockPath = this.#resolvePath();
			if (!sockPath) return;

			closeActiveStream();
			const ac = new AbortController();
			activeAbort = ac;

			void (async () => {
				let sock: UnixSocket | null = null;
				try {
					sock = await connectUnix(sockPath, { signal: ac.signal });
					if (closed || this.#disposed || ac.signal.aborted || activeAbort !== ac) {
						sock.close();
						return;
					}
					activeSock = sock;

					await sock.writeLine('"EventStream"');
					if (closed || this.#disposed || ac.signal.aborted || activeAbort !== ac) return;

					let gotHandshake = false;
					for await (const line of sock.lines(ac.signal)) {
						if (closed || this.#disposed || ac.signal.aborted || activeAbort !== ac) return;
						if (!line) continue;
						if (!gotHandshake) {
							gotHandshake = true;
							reconnectAttempt = 0;
							opts.onConnect?.();
							if (line.includes('"Handled"')) {
								continue;
							}
						}
						let parsed: SauceEventPayload;
						try {
							parsed = JSON.parse(line) as SauceEventPayload;
						} catch {
							continue;
						}
						onEvent(parsed);
					}

					if (!closed && !this.#disposed && !ac.signal.aborted && activeAbort === ac) {
						scheduleReconnect();
					}
				} catch (err) {
					if (!closed && !this.#disposed && !ac.signal.aborted && activeAbort === ac) {
						scheduleReconnect(err);
					}
				} finally {
					if (sock && activeSock !== sock) {
						try {
							sock.close();
						} catch {
							// ignore
						}
					}
				}
			})();
		};

		const handle: SauceEventSubscription = {
			close: () => {
				if (closed) return;
				closed = true;
				this.#subscriptions.delete(handle);
				opts.signal?.removeEventListener('abort', onExternalAbort);
				closeActiveStream();
				scope.dispose();
			}
		};

		const onExternalAbort = () => handle.close();
		if (opts.signal) {
			if (opts.signal.aborted) {
				closed = true;
				scope.dispose();
				return handle;
			}
			opts.signal.addEventListener('abort', onExternalAbort, { once: true });
		}

		this.#subscriptions.add(handle);
		connectStream();
		return handle;
	}

	/**
	 * Aborts all in-flight requests and closes all active event subscriptions.
	 */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		for (const sub of [...this.#subscriptions]) {
			sub.close();
		}
		this.#subscriptions.clear();
		for (const ac of [...this.#activeRequests]) {
			try {
				ac.abort();
			} catch {
				// ignore
			}
		}
		this.#activeRequests.clear();
	}
}
