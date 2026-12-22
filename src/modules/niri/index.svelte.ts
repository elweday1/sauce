/**
 * Niri Wayland Compositor Capability Provider (`src/modules/niri/index.svelte.ts`).
 *
 * Implements {@link CompositorContract} with ALL 7 optional capability facets over direct
 * asynchronous `$NIRI_SOCKET` Unix domain socket IPC:
 * - ZERO import-time or constructor side effects (everything opens in `start()` and closes in `stop()`).
 * - ZERO blocking socket writes on the GTK4 main loop (uses async `connectUnix` / `writeLine`).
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
	CompositorLaunchOriginsFacet,
	CompositorOutputConfigFacet,
	CompositorOverviewFacet,
	CompositorScreencastFacet,
	CompositorSessionFacet,
	CompositorWindowCaptureFacet,
	KeybindEntry,
	OutputInfo,
	VisibleWindowRect,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from './types.ts';
import { monitors } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import { execAsync } from '#sys/process';
import { connectUnix, type UnixSocket } from '#sys/socket';
import { rgbFloatsToHex } from '#sys/util';
import { SignalScope } from '#ui/surface';
import type { WmColumnInfo } from '#ui';
import {
	createBrowserIconResolver,
	createClamshellWatcher,
	createNiriActionDispatchers,
	createNiriCoreFacets,
	createNiriProtocolStore,
	createUnixLineStream,
	installWmEventBusBridge,
	isInternalShellCaptureCast,
	type BrowserIconResolver,
	type ClamshellWatcher,
	type NiriActionDispatchers,
	type NiriProtocolStateSink,
	type NiriProtocolStore,
	type NiriProtocolWindow,
	type ReactiveEffectRunner,
	type UnixLineStream,
	type WindowIconProvider
} from '#ui/lib/compositor-base.ts';
import { getEnv } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';

export { isInternalShellCaptureCast };

const runReactiveEffects: ReactiveEffectRunner = (setup) =>
	$effect.root(() => {
		setup((fn) => {
			$effect(fn);
		});
	});

function getNiriSocketPath(): string | null {
	const val = getEnv('NIRI_SOCKET');
	return val && val.trim().length > 0 ? val.trim() : null;
}

/* ---------- Niri Compositor Provider Implementation ---------- */

class NiriCompositorProvider implements CompositorContract {
	readonly id = 'niri';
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
	#browserCapRev = $state(0);
	#maximizedByOutput = $state<Record<string, boolean>>({});
	#maxOrTiledByOutput = $state<Record<string, boolean>>({});

	#ctx: ModuleContext;
	#scope = new SignalScope();
	#started = false;
	#activeRequests = new Set<AbortController>();

	#clamshell: ClamshellWatcher;
	#browserIcons: BrowserIconResolver;
	#store: NiriProtocolStore<never>;
	#actions: NiriActionDispatchers;
	#stream: UnixLineStream;

	readonly overview: CompositorOverviewFacet;
	readonly keyboardLayouts: CompositorKeyboardLayoutsFacet;
	readonly outputConfig: CompositorOutputConfigFacet;
	readonly screencast: CompositorScreencastFacet;
	readonly colorPicker: CompositorColorPickerFacet;
	readonly windowCapture: CompositorWindowCaptureFacet;
	readonly keybinds: CompositorKeybindsFacet;
	readonly launchOrigins: CompositorLaunchOriginsFacet;
	readonly session: CompositorSessionFacet;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;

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

		const sink: NiriProtocolStateSink<never> = {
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

		this.#store = createNiriProtocolStore<never>({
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
			}
		});

		this.#actions = createNiriActionDispatchers(
			(action) => this.#sendAction(action),
			(idOrIdx) => this.#store.resolveWorkspaceReference(idOrIdx)
		);

		this.#stream = createUnixLineStream({
			isStarted: () => this.#started,
			resolveSocketPath: getNiriSocketPath,
			scope: this.#scope,
			handshakeLine: '"EventStream"',
			skipHandshakeReplySubstr: '"Handled"',
			onConnect: () => {
				// Single async Outputs fetch (EventStream already streams workspaces, windows, layouts, casts, overview)
				void this.#fetchOutputsOnce();
			},
			onLine: (line) => this.#ingestEventLine(line)
		});

		const coreFacets = createNiriCoreFacets({
			sendAction: (action) => this.#sendAction(action),
			sendOutputAction: (output, action) => this.#sendOutputAction(output, action),
			sendRequest: (payload) => this.#sendNiriRequestAsync(payload),
			sink
		});

		this.overview = coreFacets.overview;
		this.keyboardLayouts = coreFacets.keyboardLayouts;
		this.outputConfig = coreFacets.outputConfig;
		this.screencast = coreFacets.screencast;
		this.launchOrigins = coreFacets.launchOrigins;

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
			},
			listVisibleWindowRects(output: string): Promise<VisibleWindowRect[]> {
				return self.#store.listVisibleWindowRects(output, async () => {
					const res = await self.#sendNiriRequestAsync('Windows');
					return Array.isArray(res?.Windows) ? (res.Windows as NiriProtocolWindow[]) : null;
				});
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
		return this.#focusedWindow;
	}

	get isFullscreen(): boolean {
		return this.#isFullscreen;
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

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#ctx.scope.add(() => this.stop());

		// Watch monitor hotplug/unplug so Outputs refresh immediately
		// even when Niri does not emit a dedicated OutputsChanged event on EventStream.
		this.#scope.add(
			monitors.subscribe(() => {
				if (!this.#started) return;
				this.#store.scheduleOutputsRefresh(60);
			})
		);

		void this.#clamshell.start();
		this.#browserIcons.watch(this.#scope, () => this.#store.markWindowsDirty());
		this.#stream.connect();
		installWmEventBusBridge({
			ctx: this.#ctx,
			scope: this.#scope,
			backend: 'niri',
			overviewSupported: true,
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
			sendNiriAction: (action) => this.#sendAction(action)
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
		this.#stream.close();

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

	async #sendOutputAction(output: string, action: unknown): Promise<void> {
		await this.#sendNiriRequestAsync({ Output: { output, action } });
		// Schedule a single async Outputs sync so geometry/mode/scale state reflects the change
		this.#store.scheduleOutputsRefresh(80);
	}

	async #fetchOutputsOnce(): Promise<void> {
		if (!this.#started) return;
		try {
			const res = await this.#sendNiriRequestAsync('Outputs');
			if (!this.#started) return;
			const map = res?.Outputs;
			if (map && typeof map === 'object') {
				this.#store.setRawOutputs(map as Record<string, unknown>);
			}
		} catch {
			// transient socket error — retried on reconnect or ConfigLoaded
		}
	}

	/* ---------- EventStream Parsing ---------- */

	#ingestEventLine(line: string): void {
		if (!line) return;
		let ev: Record<string, any>;
		try {
			ev = JSON.parse(line);
		} catch {
			return;
		}
		if (!ev || typeof ev !== 'object') return;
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
