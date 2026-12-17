/**
 * Headless compositor capability provider for Strata (`src/modules/strata/index.svelte.ts`).
 *
 * Implements the compositor contract and generic `wm:*` / `compositor:*` event-bus
 * topics over Strata's async NDJSON IPC (`$STRATA_SOCKET`), leaving shell panels and
 * surfaces 100% compositor-agnostic.
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import { computeBackoffMs } from '#host/native';
import { existsSync } from '#sys/fs';
import { connectUnix, type UnixSocket } from '#sys/socket';
import {
	formatStrataBinds,
	normalizeStrataTransform,
	parseKeyboardLayouts,
	parseStrataActionText,
	resolveStrataSocketPath,
	sendStrataRequest
} from './ipc.ts';
import type {
	BusKeybindEntry,
	CompositorContract,
	CompositorKeyboardLayoutsFacet,
	CompositorKeybindsFacet,
	CompositorOutputConfigFacet,
	CompositorOverviewFacet,
	CompositorSessionFacet,
	KeybindEntry,
	OutputInfo,
	OutputTransform,
	StrataActionWire,
	StrataIpcResponse,
	StrataOutputWire,
	StrataStateWire,
	StrataWindowWire,
	StrataWorkspaceWire,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from './types.ts';

function boolMapsEqual(a: Record<string, boolean>, b: Record<string, boolean>): boolean {
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	for (const k of aKeys) {
		if (a[k] !== b[k]) return false;
	}
	return true;
}

function isRotatedTransform(transform: OutputTransform): boolean {
	return (
		transform === '90' ||
		transform === '270' ||
		transform === 'flipped-90' ||
		transform === 'flipped-270'
	);
}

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

class StrataCompositorProvider implements CompositorContract {
	readonly id = 'strata';
	readonly #ctx: ModuleContext;

	#outputs = $state<OutputInfo[]>([]);
	#workspaces = $state<WorkspaceInfo[]>([]);
	#windows = $state<WindowInfo[]>([]);
	#focusedOutputName = $state<string | null>(null);
	#focusedWindowId = $state<WindowId | null>(null);
	#activeWorkspaceId = $state<WorkspaceId>(1);
	#overviewOpen = $state(false);
	#keyboardNames = $state<string[]>(['us']);
	#keyboardIdx = $state(0);
	#maximizedByOutput = $state<Record<string, boolean>>({});
	#maxOrTiledByOutput = $state<Record<string, boolean>>({});
	#rawState = $state<StrataStateWire>({});

	#started = false;
	#generation = 0;
	#watchAbort: AbortController | null = null;
	#watchSock: UnixSocket | null = null;
	#activeRequests = new Set<AbortController>();
	#reconnectAttempt = 0;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;
	#refreshInFlight = false;
	#refreshQueued = false;
	#pendingIncludeState = false;
	#queuedIncludeState = false;
	#lastEmittedMonitor: string | null = null;
	#unsubs: Array<() => void> = [];

	#emitWorkspaces?: (v: Record<string, unknown>) => void;
	#emitWindows?: (v: Record<string, unknown>) => void;
	#emitOutputs?: (v: Record<string, unknown>) => void;
	#emitState?: (v: Record<string, unknown>) => void;
	#emitInput?: (v: Record<string, unknown>) => void;
	#emitCursor?: (v: Record<string, unknown>) => void;
	#emitKeybinds?: (v: Record<string, unknown>) => void;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	get outputs(): OutputInfo[] {
		return this.#outputs;
	}

	get workspaces(): WorkspaceInfo[] {
		return this.#workspaces;
	}

	get windows(): WindowInfo[] {
		return this.#windows;
	}

	get focusedOutput(): OutputInfo | null {
		if (!this.#focusedOutputName) return this.#outputs[0] ?? null;
		return this.#outputs.find((o) => o.name === this.#focusedOutputName) ?? this.#outputs[0] ?? null;
	}

	get focusedWindow(): WindowInfo | null {
		if (this.#focusedWindowId !== null) {
			return this.#windows.find((w) => w.id === this.#focusedWindowId) ?? null;
		}
		return this.#windows.find((w) => w.focused) ?? null;
	}

	get isFullscreen(): boolean {
		return this.focusedWindow?.fullscreen ?? false;
	}

	get touchpadEnabled(): boolean {
		return this.#rawState.input?.touchpad?.tap ?? true;
	}

	hasMaximizedOn(output: string): boolean {
		return Boolean(this.#maximizedByOutput[output]);
	}

	hasMaximizedOrTiledOn(output: string): boolean {
		return Boolean(this.#maxOrTiledByOutput[output]);
	}

	readonly overview: CompositorOverviewFacet = (() => {
		const self = this;
		return {
			get isOpen(): boolean {
				return self.#overviewOpen;
			},
			toggle: async (): Promise<void> => {
				await self.#sendAction({ type: 'toggle-overview' });
				self.#overviewOpen = !self.#overviewOpen;
				self.#publishWmState();
			},
			open: async (): Promise<void> => {
				if (!self.#overviewOpen) await self.overview.toggle();
			},
			close: async (): Promise<void> => {
				if (self.#overviewOpen) await self.overview.toggle();
			}
		};
	})();

	readonly keyboardLayouts: CompositorKeyboardLayoutsFacet = (() => {
		const self = this;
		return {
			get names(): string[] {
				return self.#keyboardNames;
			},
			get currentIdx(): number {
				return self.#keyboardIdx;
			},
			get currentName(): string {
				return self.#keyboardNames[self.#keyboardIdx] ?? self.#keyboardNames[0] ?? 'us';
			},
			async switchNext(): Promise<void> {
				const count = self.#keyboardNames.length;
				if (count === 0) return;
				await this.switchTo((self.#keyboardIdx + 1) % count);
			},
			async switchTo(idx: number): Promise<void> {
				const count = self.#keyboardNames.length;
				if (count === 0 || !Number.isFinite(idx)) return;
				const next = ((Math.trunc(idx) % count) + count) % count;
				await self.#sendAction({ type: 'switch-keyboard-layout', index: next });
				self.#keyboardIdx = next;
				self.#publishWmState();
				self.#ctx.emit('compositor:keyboard-layout-switched', {
					idx: next,
					name: self.#keyboardNames[next] ?? 'us'
				});
			}
		};
	})();

	readonly outputConfig: CompositorOutputConfigFacet = {
		setMode: async (output: string, _w: number, _h: number, refreshHz?: number): Promise<void> => {
			if (refreshHz !== undefined && Number.isFinite(refreshHz) && refreshHz > 0) {
				await this.#sendSet(`outputs.${output}.refresh_hz`, refreshHz, false);
				this.#scheduleRefresh(16);
			}
		},
		setScale: async (output: string, scale: number): Promise<void> => {
			if (!Number.isFinite(scale) || scale <= 0) return;
			await this.#sendSet(`outputs.${output}.scale`, scale, false);
			this.#scheduleRefresh(16);
		},
		setTransform: async (output: string, transform: OutputTransform): Promise<void> => {
			await this.#sendSet(`outputs.${output}.transform`, transform, false);
			this.#scheduleRefresh(16);
		},
		setVrr: async (output: string, enabled: boolean, onDemand = false): Promise<void> => {
			const mode = enabled ? (onDemand ? 'on-demand' : 'on') : 'off';
			await this.#sendSet(`outputs.${output}.vrr`, mode, false);
			this.#scheduleRefresh(16);
		},
		setPosition: async (_output: string, _x: number, _y: number): Promise<void> => {},
		setEnabled: async (output: string, enabled: boolean): Promise<void> => {
			await this.#sendSet(`outputs.${output}.enabled`, enabled, false);
			this.#scheduleRefresh(16);
		}
	};

	readonly keybinds: CompositorKeybindsFacet = {
		listKeybinds: async (): Promise<KeybindEntry[]> => {
			const state = await this.#fetchState();
			return formatStrataBinds(state?.binds).map((b) => ({
				combo: b.key,
				action: b.action,
				description: b.title || undefined,
				category: b.category,
				allowWhenLocked: b.allowWhenLocked
			}));
		}
	};

	readonly session: CompositorSessionFacet = {
		quit: async (): Promise<void> => {
			await this.#request({ op: 'quit' });
		}
	};

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const gen = ++this.#generation;

		const regWorkspaces = this.#ctx.register?.<Record<string, unknown>>('wm:workspaces', {
			retain: true,
			singleton: true
		});
		const regWindows = this.#ctx.register?.<Record<string, unknown>>('wm:windows', {
			retain: true,
			singleton: true
		});
		const regOutputs = this.#ctx.register?.<Record<string, unknown>>('wm:outputs', {
			retain: true,
			singleton: true
		});
		const regState = this.#ctx.register?.<Record<string, unknown>>('wm:state', {
			retain: true,
			singleton: true
		});
		const regInput = this.#ctx.register?.<Record<string, unknown>>('compositor:input', {
			retain: true,
			singleton: true
		});
		const regCursor = this.#ctx.register?.<Record<string, unknown>>('compositor:cursor', {
			retain: true,
			singleton: true
		});
		const regKeybinds = this.#ctx.register?.<Record<string, unknown>>('compositor:keybinds', {
			retain: true,
			singleton: true
		});

		this.#emitWorkspaces = (v) => regWorkspaces?.(v);
		this.#emitWindows = (v) => regWindows?.(v);
		this.#emitOutputs = (v) => regOutputs?.(v);
		this.#emitState = (v) => regState?.(v);
		this.#emitInput = (v) => regInput?.(v);
		this.#emitCursor = (v) => regCursor?.(v);
		this.#emitKeybinds = (v) => regKeybinds?.(v);

		this.#unsubs.push(
			() => regWorkspaces?.dispose(),
			() => regWindows?.dispose(),
			() => regOutputs?.dispose(),
			() => regState?.dispose(),
			() => regInput?.dispose(),
			() => regCursor?.dispose(),
			() => regKeybinds?.dispose()
		);

		this.#bindWmListeners();
		this.#bindConfigListeners();

		await this.#refreshState(true);
		if (!this.#started || gen !== this.#generation) return;

		void this.#connectWatchStream();
	}

	stop(): void {
		this.#started = false;
		this.#generation++;
		if (this.#reconnectTimer) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
		if (this.#refreshTimer) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}
		this.#watchAbort?.abort();
		this.#watchAbort = null;
		try {
			this.#watchSock?.close();
		} catch {
			// ignore
		}
		this.#watchSock = null;
		for (const ac of this.#activeRequests) ac.abort();
		this.#activeRequests.clear();
		for (const u of this.#unsubs) {
			try {
				u();
			} catch {
				// ignore
			}
		}
		this.#unsubs = [];
	}

	async focusWorkspace(idOrIdx: WorkspaceId): Promise<void> {
		const idx = Math.max(1, Number(idOrIdx) || 1);
		this.#activeWorkspaceId = idx;
		await this.#sendAction({ type: 'focus-workspace', index: idx });
		this.#scheduleRefresh(16);
	}

	async focusWindow(id: WindowId): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#sendAction({ type: 'focus-window', id: numId });
		this.#scheduleRefresh(16);
	}

	async closeWindow(id: WindowId): Promise<void> {
		const numId = Number(id);
		if (!Number.isFinite(numId)) return;
		await this.#sendAction({ type: 'close-window-by-id', id: numId });
		this.#scheduleRefresh(16);
	}

	async moveWindowToWorkspace(_windowId: WindowId, workspaceIdOrIdx: WorkspaceId): Promise<void> {
		const idx = Math.max(1, Number(workspaceIdOrIdx) || 1);
		await this.#sendAction({ type: 'move-to-workspace', index: idx });
		this.#scheduleRefresh(16);
	}

	async toggleWindowFloating(id?: WindowId): Promise<void> {
		if (id !== undefined) {
			const numId = Number(id);
			if (!Number.isFinite(numId)) return;
			await this.#sendAction({ type: 'toggle-floating-window', id: numId });
		} else {
			await this.#sendAction({ type: 'toggle-floating' });
		}
		this.#scheduleRefresh(16);
	}

	async toggleWindowFullscreen(id?: WindowId): Promise<void> {
		if (id !== undefined) {
			const numId = Number(id);
			if (!Number.isFinite(numId)) return;
			await this.#sendAction({ type: 'toggle-fullscreen-window', id: numId });
		} else {
			await this.#sendAction({ type: 'toggle-fullscreen' });
		}
		this.#scheduleRefresh(16);
	}

	async setOutputsPower(on: boolean): Promise<void> {
		const outputsPatch: Record<string, Record<string, unknown>> = {};
		for (const out of this.#outputs) {
			if (out.name) outputsPatch[out.name] = { enabled: on };
		}
		if (Object.keys(outputsPatch).length === 0) return;
		await this.#sendPatch({ outputs: outputsPatch }, false);
		this.#scheduleRefresh(16);
	}

	/* ---------- IPC Requests & Watch Stream ---------- */

	async #request<T = unknown>(payload: Record<string, unknown>): Promise<T | null> {
		const sockPath = resolveStrataSocketPath();
		if (!sockPath) return null;
		try {
			return await sendStrataRequest<T>(sockPath, payload, this.#activeRequests);
		} catch {
			return null;
		}
	}

	async #sendAction(action: StrataActionWire): Promise<void> {
		await this.#request({ op: 'action', action });
	}

	async #sendSet(path: string, value: unknown, persist: boolean): Promise<void> {
		await this.#request({ op: 'set', path, value, persist });
	}

	async #sendPatch(patch: Record<string, unknown>, persist: boolean): Promise<void> {
		await this.#request({ op: 'patch', patch, persist });
	}

	async #fetchState(): Promise<StrataStateWire | null> {
		return this.#request<StrataStateWire>({ op: 'get' });
	}

	async #connectWatchStream(): Promise<void> {
		if (!this.#started) return;
		const sockPath = resolveStrataSocketPath();
		if (!sockPath) {
			this.#scheduleReconnect();
			return;
		}

		const gen = this.#generation;
		const ac = new AbortController();
		this.#watchAbort?.abort();
		this.#watchAbort = ac;
		let sock: UnixSocket | null = null;

		try {
			sock = await connectUnix(sockPath, { signal: ac.signal });
			if (!this.#started || ac.signal.aborted || gen !== this.#generation) {
				sock.close();
				return;
			}
			this.#watchSock = sock;
			await sock.writeLine(JSON.stringify({ op: 'watch' }));

			for await (const line of sock.lines(ac.signal)) {
				if (!this.#started || ac.signal.aborted || gen !== this.#generation) return;
				const trimmed = line.trim();
				if (!trimmed) continue;
				let msg: StrataIpcResponse | null = null;
				try {
					msg = JSON.parse(trimmed) as StrataIpcResponse;
				} catch {
					continue;
				}
				if (msg.status === 'ok') {
					this.#reconnectAttempt = 0;
					continue;
				}
				if (msg.status === 'event' && msg.event) {
					const evType = msg.event.event ?? '';
					if (evType === 'state-changed') {
						this.#scheduleRefresh(16, true);
					} else {
						this.#scheduleRefresh(16, false);
					}
				}
			}

			if (this.#started && !ac.signal.aborted && gen === this.#generation) {
				this.#scheduleReconnect();
			}
		} catch {
			if (this.#started && !ac.signal.aborted && gen === this.#generation) {
				this.#scheduleReconnect();
			}
		} finally {
			if (this.#watchSock === sock) {
				this.#watchSock = null;
			}
			try {
				sock?.close();
			} catch {
				// ignore
			}
		}
	}

	#scheduleReconnect(): void {
		if (!this.#started || this.#reconnectTimer) return;
		const delay = computeBackoffMs(this.#reconnectAttempt++);
		const gen = this.#generation;
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			if (!this.#started || gen !== this.#generation) return;
			void this.#refreshState(true).then(() => this.#connectWatchStream());
		}, delay);
	}

	#scheduleRefresh(delayMs = 16, includeState = false): void {
		if (!this.#started) return;
		if (includeState) this.#pendingIncludeState = true;
		if (this.#refreshTimer) return;
		const gen = this.#generation;
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = null;
			const wantState = this.#pendingIncludeState;
			this.#pendingIncludeState = false;
			if (!this.#started || gen !== this.#generation) return;
			void this.#refreshState(wantState);
		}, delayMs);
	}

	async #refreshState(includeConfigState = false): Promise<void> {
		if (!this.#started) return;
		const effectiveIncludeState = includeConfigState || this.#pendingIncludeState;
		this.#pendingIncludeState = false;
		if (this.#refreshInFlight) {
			this.#refreshQueued = true;
			if (effectiveIncludeState) this.#queuedIncludeState = true;
			return;
		}
		this.#refreshInFlight = true;
		const gen = this.#generation;

		try {
			const [rawOutputs, rawWorkspaces, rawWindows, rawState] = await Promise.all([
				this.#request<StrataOutputWire[]>({ op: 'outputs' }),
				this.#request<StrataWorkspaceWire[]>({ op: 'workspaces' }),
				this.#request<StrataWindowWire[]>({ op: 'windows' }),
				effectiveIncludeState || Object.keys(this.#rawState).length === 0
					? this.#fetchState()
					: Promise.resolve(this.#rawState)
			]);

			if (!this.#started || gen !== this.#generation) return;

			if (rawState) {
				this.#rawState = rawState;
				this.#keyboardNames = parseKeyboardLayouts(rawState.input?.keyboard?.layout);
				if (this.#keyboardIdx >= this.#keyboardNames.length) {
					this.#keyboardIdx = 0;
				}
			}

			if (Array.isArray(rawOutputs)) {
				const cfgOutputs = this.#rawState.outputs ?? {};
				this.#outputs = rawOutputs.map((o, idx) => {
					const cfg = cfgOutputs[o.name];
					const scale = Number(cfg?.scale ?? o.scale ?? 1) > 0 ? Number(cfg?.scale ?? o.scale ?? 1) : 1;
					const transform = normalizeStrataTransform(cfg?.transform);
					const rawW = Number(o.width ?? 1920);
					const rawH = Number(o.height ?? 1080);
					const refreshHz = +(Number(o.refresh_mhz ?? 60000) / 1000).toFixed(2);
					const rotated = isRotatedTransform(transform);
					const logicalW = Math.round((rotated ? rawH : rawW) / scale);
					const logicalH = Math.round((rotated ? rawW : rawH) / scale);
					return {
						name: o.name,
						make: '',
						model: '',
						serial: '',
						edidKey: o.name,
						x: 0,
						y: 0,
						width: logicalW,
						height: logicalH,
						scale,
						refreshHz,
						transform,
						vrrSupported: true,
						vrrEnabled: cfg?.vrr !== undefined && cfg.vrr !== 'off',
						focused: idx === 0,
						enabled: cfg?.enabled ?? true,
						modes:
							rawW > 0 && rawH > 0
								? [{ width: rawW, height: rawH, refreshHz, preferred: true, current: true }]
								: []
					};
				});
				if (!this.#focusedOutputName || !this.#outputs.some((o) => o.name === this.#focusedOutputName)) {
					this.#focusedOutputName = this.#outputs[0]?.name ?? null;
				}
			}

			if (Array.isArray(rawWorkspaces) && rawWorkspaces.length > 0) {
				const activeWs = rawWorkspaces.find((ws) => ws.active) ?? rawWorkspaces[0]!;
				this.#activeWorkspaceId = Number(activeWs.id) || 1;
			}

			const primaryOutput = this.#focusedOutputName ?? this.#outputs[0]?.name ?? '';
			if (Array.isArray(rawWindows)) {
				this.#windows = rawWindows.map((w) => ({
					id: w.id,
					title: String(w.title ?? ''),
					appId: String(w.app_id ?? ''),
					workspaceId: Number(w.workspace_id ?? this.#activeWorkspaceId),
					output: primaryOutput,
					focused: Boolean(w.focused),
					floating: Boolean(w.floating),
					fullscreen: Boolean(w.fullscreen),
					urgent: false
				}));
				this.#focusedWindowId = this.#windows.find((w) => w.focused)?.id ?? null;
			}

			if (Array.isArray(rawWorkspaces) && rawWorkspaces.length > 0) {
				this.#workspaces = rawWorkspaces
					.filter((ws) => ws.active || ws.window_count > 0 || ws.id === 1)
					.map((ws) => ({
						id: ws.id,
						idx: ws.idx,
						name: ws.name || String(ws.idx),
						output: ws.output || primaryOutput || null,
						active: Boolean(ws.active),
						focused: Boolean(ws.focused),
						urgent: false,
						windowCount: Number(ws.window_count ?? 0)
					}))
					.sort((a, b) => a.idx - b.idx);
			} else {
				const wsId = this.#activeWorkspaceId;
				const wsNum = Number(wsId) || 1;
				this.#workspaces = [
					{
						id: wsId,
						idx: wsNum,
						name: String(wsNum),
						output: primaryOutput || null,
						active: true,
						focused: true,
						urgent: false,
						windowCount: this.#windows.length
					}
				];
			}

			this.#recomputeLayoutFlags();
			this.#publishWmBus();
			if (effectiveIncludeState || rawState) {
				this.#publishConfigTopics();
			}
		} finally {
			this.#refreshInFlight = false;
			if (this.#refreshQueued && this.#started) {
				const queuedInclude = this.#queuedIncludeState;
				this.#refreshQueued = false;
				this.#queuedIncludeState = false;
				this.#scheduleRefresh(16, queuedInclude);
			}
		}
	}

	#recomputeLayoutFlags(): void {
		const nextMax: Record<string, boolean> = {};
		const nextMaxOrTiled: Record<string, boolean> = {};
		for (const out of this.#outputs) {
			if (!out.name) continue;
			for (const w of this.#windows) {
				if (w.output && w.output !== out.name) continue;
				if (w.fullscreen) {
					nextMax[out.name] = true;
					nextMaxOrTiled[out.name] = true;
					break;
				}
				if (!w.floating) {
					nextMaxOrTiled[out.name] = true;
				}
			}
		}
		if (!boolMapsEqual(this.#maximizedByOutput, nextMax)) {
			this.#maximizedByOutput = nextMax;
		}
		if (!boolMapsEqual(this.#maxOrTiledByOutput, nextMaxOrTiled)) {
			this.#maxOrTiledByOutput = nextMaxOrTiled;
		}
	}

	#publishWmBus(): void {
		this.#emitWorkspaces?.({
			workspaces: this.#workspaces,
			activeWorkspaceId: this.#activeWorkspaceId
		});
		this.#emitWindows?.({
			windows: this.#windows,
			focusedWindow: this.focusedWindow
		});
		this.#emitOutputs?.({
			outputs: this.#outputs,
			focusedOutput: this.focusedOutput
		});
		this.#publishWmState();

		const connector = this.#focusedOutputName;
		if (connector && connector !== this.#lastEmittedMonitor) {
			this.#lastEmittedMonitor = connector;
			this.#ctx.emit('host:active-monitor', { connector });
		}
	}

	#publishWmState(): void {
		this.#emitState?.({
			backend: 'strata',
			isFullscreen: this.isFullscreen,
			overviewOpen: this.#overviewOpen,
			overviewSupported: true,
			keyboardLayouts: this.#keyboardNames,
			keyboardLayoutIdx: this.#keyboardIdx,
			screencasting: false,
			screencastCasts: [],
			maximizedByOutput: { ...this.#maximizedByOutput },
			maxOrTiledByOutput: { ...this.#maxOrTiledByOutput }
		});
	}

	#buildInputPayload(): Record<string, unknown> & CompositorInputState {
		const tp = this.#rawState.input?.touchpad;
		const kb = this.#rawState.input?.keyboard;
		return {
			backend: 'strata',
			writable: true,
			tapToClick: tp?.tap ?? true,
			touchpadNaturalScroll: tp?.natural_scroll ?? true,
			disableWhileTyping: tp?.dwt ?? true,
			touchpadLeftHanded: false,
			touchpadSpeed: Number(tp?.accel_speed ?? 0),
			touchpadAccelProfile: 'adaptive',
			mouseNaturalScroll: false,
			mouseLeftHanded: false,
			mouseSpeed: 0,
			mouseAccelProfile: 'adaptive',
			repeatDelay: Number(kb?.repeat_delay_ms ?? 250),
			repeatRate: Number(kb?.repeat_rate ?? 45),
			numlock: false,
			xkbLayout: kb?.layout ?? 'us',
			xkbVariant: kb?.variant ?? '',
			xkbOptions: kb?.options ?? ''
		};
	}

	#publishConfigTopics(): void {
		this.#emitInput?.(this.#buildInputPayload());
		this.#emitCursor?.({
			backend: 'strata',
			writable: false,
			theme: '',
			size: 24,
			hideWhenTyping: false
		});
		const binds: BusKeybindEntry[] = formatStrataBinds(this.#rawState.binds);
		this.#emitKeybinds?.({
			backend: 'strata',
			writable: true,
			binds
		});
	}

	#bindWmListeners(): void {
		this.#unsubs.push(
			this.#ctx.on<{ idOrIdx?: WorkspaceId }>('wm:focus-workspace', (p) => {
				if (p?.idOrIdx !== undefined) void this.focusWorkspace(p.idOrIdx);
			}),
			this.#ctx.on<{ id?: WindowId }>('wm:focus-window', (p) => {
				if (p?.id !== undefined) void this.focusWindow(p.id);
			}),
			this.#ctx.on<{ id?: WindowId }>('wm:close-window', (p) => {
				if (p?.id !== undefined) void this.closeWindow(p.id);
			}),
			this.#ctx.on<{ windowId?: WindowId; workspaceIdOrIdx?: WorkspaceId }>(
				'wm:move-window-to-workspace',
				(p) => {
					if (p?.windowId !== undefined && p?.workspaceIdOrIdx !== undefined) {
						void this.moveWindowToWorkspace(p.windowId, p.workspaceIdOrIdx);
					}
				}
			),
			this.#ctx.on<{ id?: WindowId }>('wm:toggle-floating', (p) => {
				void this.toggleWindowFloating(p?.id);
			}),
			this.#ctx.on<{ id?: WindowId }>('wm:toggle-fullscreen', (p) => {
				void this.toggleWindowFullscreen(p?.id);
			}),
			this.#ctx.on('wm:toggle-overview', () => {
				void this.overview.toggle();
			}),
			this.#ctx.on<{ idx?: number }>('wm:switch-keyboard', (p) => {
				if (typeof p?.idx === 'number') void this.keyboardLayouts.switchTo(p.idx);
				else void this.keyboardLayouts.switchNext();
			}),
			this.#ctx.on<{
				output?: string;
				mode?: { width: number; height: number; refreshHz?: number };
				scale?: number;
				transform?: OutputTransform;
				vrr?: { enabled: boolean; onDemand?: boolean };
				enabled?: boolean;
			}>('wm:configure-output', (p) => {
				if (!p?.output) return;
				if (p.mode) {
					void this.outputConfig.setMode(p.output, p.mode.width, p.mode.height, p.mode.refreshHz);
				}
				if (typeof p.scale === 'number') void this.outputConfig.setScale(p.output, p.scale);
				if (p.transform) void this.outputConfig.setTransform(p.output, p.transform);
				if (p.vrr) void this.outputConfig.setVrr(p.output, p.vrr.enabled, p.vrr.onDemand);
				if (typeof p.enabled === 'boolean') void this.outputConfig.setEnabled(p.output, p.enabled);
			}),
			this.#ctx.on<{ on?: boolean }>('wm:outputs-power', (p) => {
				if (typeof p?.on === 'boolean') void this.setOutputsPower(p.on);
			}),
			this.#ctx.on('wm:quit', () => {
				void this.session.quit();
			})
		);
	}

	#bindConfigListeners(): void {
		this.#unsubs.push(
			this.#ctx.on<Partial<CompositorInputState>>('compositor:set-input', (patch) => {
				if (!patch || typeof patch !== 'object') return;
				const touchpad: Record<string, unknown> = {};
				const keyboard: Record<string, unknown> = {};
				if (patch.tapToClick !== undefined) touchpad.tap = Boolean(patch.tapToClick);
				if (patch.touchpadNaturalScroll !== undefined) {
					touchpad.natural_scroll = Boolean(patch.touchpadNaturalScroll);
				}
				if (patch.disableWhileTyping !== undefined) touchpad.dwt = Boolean(patch.disableWhileTyping);
				if (typeof patch.touchpadSpeed === 'number') touchpad.accel_speed = patch.touchpadSpeed;
				if (typeof patch.xkbLayout === 'string') keyboard.layout = patch.xkbLayout;
				if (typeof patch.xkbVariant === 'string') keyboard.variant = patch.xkbVariant;
				if (typeof patch.xkbOptions === 'string') keyboard.options = patch.xkbOptions;
				if (typeof patch.repeatDelay === 'number') {
					keyboard.repeat_delay_ms = Math.round(patch.repeatDelay);
				}
				if (typeof patch.repeatRate === 'number') keyboard.repeat_rate = Math.round(patch.repeatRate);

				const inputPatch: Record<string, unknown> = {};
				if (Object.keys(touchpad).length > 0) inputPatch.touchpad = touchpad;
				if (Object.keys(keyboard).length > 0) inputPatch.keyboard = keyboard;
				if (Object.keys(inputPatch).length === 0) return;
				void this.#sendPatch({ input: inputPatch }, true).then(() => this.#refreshState(true));
			}),
			this.#ctx.on<{
				key: string;
				action: string;
				replaceKey?: string;
			}>('compositor:set-keybind', (spec) => {
				if (!spec?.key || !spec?.action) return;
				const nextBinds: Record<string, StrataActionWire> = { ...(this.#rawState.binds ?? {}) };
				if (spec.replaceKey && spec.replaceKey !== spec.key) {
					delete nextBinds[spec.replaceKey];
				}
				nextBinds[spec.key] = parseStrataActionText(spec.action);
				void this.#sendSet('binds', nextBinds, true).then(() => this.#refreshState(true));
			}),
			this.#ctx.on<{ key?: string }>('compositor:delete-keybind', (payload) => {
				if (!payload?.key) return;
				const nextBinds: Record<string, StrataActionWire> = { ...(this.#rawState.binds ?? {}) };
				delete nextBinds[payload.key];
				void this.#sendSet('binds', nextBinds, true).then(() => this.#refreshState(true));
			}),
			this.#ctx.on<{
				name?: string;
				mode?: string;
				scale?: number;
				transform?: string;
				vrr?: 'off' | 'on' | 'on-demand';
				enabled?: boolean;
			}>('compositor:save-output', (patch) => {
				if (!patch?.name) return;
				const outPatch: Record<string, unknown> = {};
				if (typeof patch.scale === 'number' && patch.scale > 0) outPatch.scale = patch.scale;
				if (patch.transform) outPatch.transform = patch.transform;
				if (patch.vrr) outPatch.vrr = patch.vrr;
				if (typeof patch.enabled === 'boolean') outPatch.enabled = patch.enabled;
				if (patch.mode) {
					const hzMatch = patch.mode.match(/@([\d.]+)/);
					if (hzMatch) {
						const hz = Number.parseFloat(hzMatch[1]!);
						if (Number.isFinite(hz) && hz > 0) outPatch.refresh_hz = hz;
					}
				}
				if (Object.keys(outPatch).length === 0) return;
				void this.#sendPatch({ outputs: { [patch.name]: outPatch } }, true).then(() =>
					this.#refreshState(true)
				);
			}),
			this.#ctx.on<{ off?: boolean; slowdown?: number }>('compositor:set-animations', (patch) => {
				if (!patch || typeof patch !== 'object') return;
				if (typeof patch.slowdown === 'number' && Number.isFinite(patch.slowdown) && patch.slowdown > 0) {
					const stiffness = Math.max(120, Math.round(800 / patch.slowdown));
					void this.#sendSet('layout.spring_stiffness', stiffness, true);
				}
			}),
			this.#ctx.on('compositor:refresh-config', () => {
				void this.#refreshState(true);
			})
		);
	}
}

/** Headless module for Strata Wayland compositor (`provides: 'compositor'`). */
export const strataModule: ModuleBehavior = {
	probe(): boolean {
		const sock = resolveStrataSocketPath();
		return Boolean(sock && existsSync(sock));
	},

	check() {
		const sock = resolveStrataSocketPath();
		const active = Boolean(sock && existsSync(sock));
		return [
			{
				id: 'module.compositor.strata',
				category: 'modules',
				name: 'Compositor (Strata)',
				status: active ? 'ok' : 'warn',
				message: active
					? `Strata IPC socket active (${sock})`
					: sock
						? `Strata IPC socket not found (${sock})`
						: 'STRATA_SOCKET is not set'
			}
		];
	},

	async start(ctx: ModuleContext) {
		const instance = new StrataCompositorProvider(ctx);
		await instance.start();
		ctx.provide<CompositorContract>('compositor', instance);
		return () => instance.stop();
	}
};

export default strataModule;
