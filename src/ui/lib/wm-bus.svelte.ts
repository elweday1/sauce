/**
 * Pure Event-Bus Reactive WM / Compositor Client (`src/ui/lib/wm-bus.svelte.ts`).
 *
 * Zero `CapabilityRegistry` or `ctx.use('compositor')` coupling:
 * - Reads retained `wm:workspaces`, `wm:windows`, `wm:outputs`, and `wm:state` handles
 *   published by whichever compositor module is active (`niri`, future `hyprland`, etc.).
 * - Dispatches `wm:*` intent events (`wm:focus-workspace`, `wm:focus-window`, `wm:close-window`,
 *   `wm:toggle-overview`, `wm:switch-keyboard`, `wm:configure-output`, `wm:outputs-power`, `wm:quit`).
 */

import type { ModuleContext } from '#host';
import { createRetainedValue } from './bus-state.svelte.ts';

export interface WmBusClient {
	readonly id: string;
	readonly active: boolean;
	readonly outputs: any[];
	readonly workspaces: any[];
	readonly windows: any[];
	readonly focusedOutput: any | null;
	readonly focusedWindow: any | null;
	readonly isFullscreen: boolean;
	readonly overview: {
		readonly isOpen: boolean;
		readonly open: boolean;
		toggle(): Promise<void>;
		openOverview(): Promise<void>;
		close(): Promise<void>;
	};
	readonly keyboardLayouts: {
		readonly names: string[];
		readonly currentIdx: number;
		readonly currentName: string;
		switchNext(): Promise<void>;
		switchTo(idx: number): Promise<void>;
	};
	readonly outputConfig: {
		setScale(output: string, scale: number): Promise<void>;
		setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void>;
		setPosition(output: string, x: number, y: number): Promise<void>;
		setVrr(output: string, enabled: boolean, onDemand?: boolean): Promise<void>;
		setTransform(output: string, transform: string): Promise<void>;
		setEnabled(output: string, enabled: boolean): Promise<void>;
	};
	readonly screencast: {
		readonly casts: any[];
		stopCast(sessionId: number): Promise<void>;
		clearDynamicCast(): Promise<void>;
	};
	readonly session: {
		quit(): Promise<void>;
	};
	hasMaximizedOn(output: string): boolean;
	hasMaximizedOrTiledOn(output: string): boolean;
	focusWorkspace(idOrIdx: string | number): Promise<void>;
	focusWindow(id: string | number): Promise<void>;
	closeWindow(id: string | number): Promise<void>;
	moveWindowToWorkspace(windowId: string | number, workspaceIdOrIdx: string | number): Promise<void>;
	toggleWindowFloating(id?: string | number): Promise<void>;
	toggleWindowFullscreen(id?: string | number): Promise<void>;
	setOutputsPower(on: boolean): Promise<void>;
	dispose(): void;
}

export function createWmBusClient(
	ctx: Pick<ModuleContext, 'on' | 'emit'> | null | undefined
): WmBusClient {
	const wsStore = createRetainedValue<{ workspaces?: any[]; activeWorkspaceId?: any }>(
		ctx,
		'wm:workspaces',
		{ workspaces: [], activeWorkspaceId: null }
	);
	const winStore = createRetainedValue<{ windows?: any[]; focusedWindow?: any | null }>(
		ctx,
		'wm:windows',
		{ windows: [], focusedWindow: null }
	);
	const outStore = createRetainedValue<{ outputs?: any[]; focusedOutput?: any | null }>(
		ctx,
		'wm:outputs',
		{ outputs: [], focusedOutput: null }
	);
	const stateStore = createRetainedValue<{
		backend?: string;
		isFullscreen?: boolean;
		overviewOpen?: boolean;
		keyboardLayouts?: string[];
		keyboardLayoutIdx?: number;
		screencasting?: boolean;
		screencastCasts?: any[];
		maximizedByOutput?: Record<string, boolean>;
		maxOrTiledByOutput?: Record<string, boolean>;
	}>(ctx, 'wm:state', {
		backend: '',
		isFullscreen: false,
		overviewOpen: false,
		keyboardLayouts: [],
		keyboardLayoutIdx: 0,
		screencasting: false,
		screencastCasts: [],
		maximizedByOutput: {},
		maxOrTiledByOutput: {}
	});

	return {
		get id() {
			return stateStore.value.backend || 'wm';
		},
		get active() {
			return stateStore.active || wsStore.active || winStore.active;
		},
		get outputs() {
			return outStore.value.outputs ?? [];
		},
		get workspaces() {
			return wsStore.value.workspaces ?? [];
		},
		get windows() {
			return winStore.value.windows ?? [];
		},
		get focusedOutput() {
			return outStore.value.focusedOutput ?? null;
		},
		get focusedWindow() {
			return winStore.value.focusedWindow ?? null;
		},
		get isFullscreen() {
			return Boolean(stateStore.value.isFullscreen);
		},
		get overview() {
			const isOpen = Boolean(stateStore.value.overviewOpen);
			return {
				isOpen,
				open: isOpen,
				async toggle() {
					ctx?.emit('wm:toggle-overview', {});
				},
				async openOverview() {
					ctx?.emit('wm:toggle-overview', { open: true });
				},
				async close() {
					ctx?.emit('wm:toggle-overview', { open: false });
				}
			};
		},
		get keyboardLayouts() {
			const names = stateStore.value.keyboardLayouts ?? [];
			const currentIdx = stateStore.value.keyboardLayoutIdx ?? 0;
			return {
				names,
				currentIdx,
				currentName: names[currentIdx] ?? '',
				async switchNext() {
					ctx?.emit('wm:switch-keyboard', {});
				},
				async switchTo(idx: number) {
					ctx?.emit('wm:switch-keyboard', { index: idx });
				}
			};
		},
		get outputConfig() {
			return {
				async setScale(output: string, scale: number) {
					ctx?.emit('wm:configure-output', { output, scale });
				},
				async setMode(output: string, width: number, height: number, refreshHz?: number) {
					ctx?.emit('wm:configure-output', { output, mode: { width, height, refreshHz } });
				},
				async setPosition(output: string, x: number, y: number) {
					ctx?.emit('wm:configure-output', { output, position: { x: Math.round(x), y: Math.round(y) } });
				},
				async setVrr(output: string, enabled: boolean, onDemand = false) {
					ctx?.emit('wm:configure-output', { output, vrr: enabled, vrrOnDemand: onDemand });
				},
				async setTransform(output: string, transform: string) {
					ctx?.emit('wm:configure-output', { output, transform });
				},
				async setEnabled(output: string, enabled: boolean) {
					ctx?.emit('wm:configure-output', { output, enabled });
				}
			};
		},
		get screencast() {
			return {
				casts: stateStore.value.screencastCasts ?? [],
				async stopCast(sessionId: number) {
					ctx?.emit('wm:stop-cast', { sessionId });
				},
				async clearDynamicCast() {
					ctx?.emit('wm:stop-cast', { clearDynamic: true });
				}
			};
		},
		get session() {
			return {
				async quit() {
					ctx?.emit('wm:quit', {});
				}
			};
		},
		hasMaximizedOn(output: string) {
			if (!output || stateStore.value.overviewOpen) return false;
			return Boolean(stateStore.value.maximizedByOutput?.[output]);
		},
		hasMaximizedOrTiledOn(output: string) {
			if (!output) return false;
			return Boolean(stateStore.value.maxOrTiledByOutput?.[output]);
		},
		async focusWorkspace(idOrIdx: string | number) {
			ctx?.emit('wm:focus-workspace', { id: idOrIdx });
		},
		async focusWindow(id: string | number) {
			ctx?.emit('wm:focus-window', { id });
		},
		async closeWindow(id: string | number) {
			ctx?.emit('wm:close-window', { id });
		},
		async moveWindowToWorkspace(windowId: string | number, workspaceIdOrIdx: string | number) {
			ctx?.emit('wm:move-window-to-workspace', { windowId, workspaceId: workspaceIdOrIdx });
		},
		async toggleWindowFloating(id?: string | number) {
			ctx?.emit('wm:toggle-floating', { id });
		},
		async toggleWindowFullscreen(id?: string | number) {
			ctx?.emit('wm:toggle-fullscreen', { id });
		},
		async setOutputsPower(on: boolean) {
			ctx?.emit('wm:outputs-power', { on });
		},
		dispose() {
			wsStore.dispose();
			winStore.dispose();
			outStore.dispose();
			stateStore.dispose();
		}
	};
}

const sharedWmClients = new WeakMap<object, WmBusClient>();

/** Returns a single shared reactive `WmBusClient` per `ModuleContext`, auto-disposed on module stop. */
export function getSharedWmBusClient(
	ctx: Pick<ModuleContext, 'on' | 'emit' | 'scope'> | null | undefined
): WmBusClient | undefined {
	if (!ctx) return undefined;
	let client = sharedWmClients.get(ctx);
	if (!client) {
		client = createWmBusClient(ctx);
		sharedWmClients.set(ctx, client);
		ctx.scope?.add?.(() => {
			sharedWmClients.delete(ctx);
			client?.dispose();
		});
	}
	return client;
}
