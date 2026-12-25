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
import { SignalScope } from '#gtk';
import { createRetainedValue } from './bus-state.svelte.ts';

export interface WmColumnTab {
	readonly id: number;
	readonly title: string;
	readonly appId: string;
	readonly iconName: string | null;
	readonly rowIndex: number;
	readonly focused: boolean;
	readonly urgent: boolean;
	readonly pinned: boolean;
	readonly fullscreen: boolean;
}

export interface WmColumnInfo {
	readonly columnId: number;
	readonly workspaceId: number | null;
	readonly output: string | null;
	readonly colIndex: number;
	readonly width?: number | null;
	readonly isTabbed: boolean;
	readonly tabCount: number;
	readonly isTabLocked: boolean;
	readonly tabGroup: string | null;
	readonly isActiveWorkspace: boolean;
	readonly isFocusedColumn: boolean;
	readonly isFullscreenColumn: boolean;
	readonly activeWindowId: number | null;
	readonly tabs: readonly WmColumnTab[];
}

export interface WmBusClient {
	readonly id: string;
	readonly active: boolean;
	readonly outputs: any[];
	readonly workspaces: any[];
	readonly windows: any[];
	readonly columns: WmColumnInfo[];
	readonly focusedOutput: any | null;
	readonly focusedWindow: any | null;
	readonly bellWindowIds: ReadonlySet<number>;
	readonly supportsContainerChrome: boolean;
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
	readonly launchOrigins?: {
		registerLaunchOrigin(opts: {
			token?: string;
			appId?: string;
			output?: string;
			rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
			ttlMs?: number;
		}): Promise<void>;
		setAppOrigin(
			appId: string,
			rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
			output?: string
		): Promise<void>;
		clearAppOrigin(appId: string, output?: string): Promise<void>;
	};
	hasMaximizedOn(output: string): boolean;
	hasMaximizedOrTiledOn(output: string): boolean;
	focusWorkspace(idOrIdx: string | number): Promise<void>;
	focusWindow(id: string | number): Promise<void>;
	closeWindow(id: string | number): Promise<void>;
	moveWindowToWorkspace(windowId: string | number, workspaceIdOrIdx: string | number): Promise<void>;
	toggleWindowFloating(id?: string | number): Promise<void>;
	toggleWindowFullscreen(id?: string | number): Promise<void>;
	setWindowSticky(sticky: boolean, id?: string | number): Promise<void>;
	toggleWindowAboveFullscreen(id?: string | number): Promise<void>;
	minimizeWindow(
		id?: string | number,
		targetRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	): Promise<void>;
	unminimizeWindow(
		id: string | number,
		originRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
	): Promise<void>;
	toggleColumnTabLock(windowId?: string | number): Promise<void>;
	toggleWindowTabPin(windowId?: string | number): Promise<void>;
	closeOtherTabs(windowId?: string | number): Promise<void>;
	expelWindow(windowId?: string | number): Promise<void>;
	startTabDrag?(windowId?: string | number): Promise<void>;
	moveTabLeft(windowId?: string | number): Promise<void>;
	moveTabRight(windowId?: string | number): Promise<void>;
	consumeWindowIntoColumn(windowId?: string | number): Promise<void>;
	expelAllTabs(windowId?: string | number): Promise<void>;
	toggleColumnTabbedDisplay(windowId?: string | number): Promise<void>;
	switchPresetColumnWidth(windowId?: string | number): Promise<void>;
	maximizeColumn(windowId?: string | number): Promise<void>;
	moveColumnLeft(windowId?: string | number): Promise<void>;
	moveColumnRight(windowId?: string | number): Promise<void>;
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
	const colStore = createRetainedValue<{ columns?: WmColumnInfo[]; overviewOpen?: boolean }>(
		ctx,
		'wm:columns',
		{ columns: [], overviewOpen: false }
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
		containerChromeSupported?: boolean;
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

	let bellIds = $state.raw<Set<number>>(new Set());
	const bellScope = new SignalScope();
	const bellTimers = new Map<number, () => void>();

	const clearBellForWindow = (id: number) => {
		const cancel = bellTimers.get(id);
		if (cancel !== undefined) {
			cancel();
			bellTimers.delete(id);
		}
		if (bellIds.has(id)) {
			const next = new Set(bellIds);
			next.delete(id);
			bellIds = next;
		}
	};

	const offBell =
		ctx?.on?.('wm:system-bell', (payload: unknown) => {
			const wid = (payload as { windowId?: unknown } | null)?.windowId;
			if (typeof wid !== 'number' || !Number.isFinite(wid) || wid <= 0) return;
			// Ignore bells for the currently focused window; highlight background windows only.
			if (winStore.value.focusedWindow?.id === wid) return;
			const prevCancel = bellTimers.get(wid);
			if (prevCancel !== undefined) prevCancel();
			if (!bellIds.has(wid)) {
				const next = new Set(bellIds);
				next.add(wid);
				bellIds = next;
			}
			bellTimers.set(
				wid,
				bellScope.timeout(12000, () => clearBellForWindow(wid))
			);
		}) ?? null;

	const offWinFocus =
		ctx?.on?.('wm:windows', (payload: unknown) => {
			const focusedId = (payload as { focusedWindow?: { id?: number } | null } | null)
				?.focusedWindow?.id;
			if (typeof focusedId === 'number' && bellIds.has(focusedId)) {
				clearBellForWindow(focusedId);
			}
		}) ?? null;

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
		get columns() {
			return colStore.value.columns ?? [];
		},
		get focusedOutput() {
			return outStore.value.focusedOutput ?? null;
		},
		get focusedWindow() {
			return winStore.value.focusedWindow ?? null;
		},
		get bellWindowIds() {
			return bellIds;
		},
		get supportsContainerChrome() {
			return Boolean(stateStore.value.containerChromeSupported);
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
		get launchOrigins() {
			return {
				async registerLaunchOrigin(opts: {
					token?: string;
					appId?: string;
					output?: string;
					rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
					ttlMs?: number;
				}) {
					ctx?.emit('wm:register-launch-origin', opts);
				},
				async setAppOrigin(
					appId: string,
					rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
					output?: string
				) {
					ctx?.emit('wm:set-app-origin', { appId, rect, output });
				},
				async clearAppOrigin(appId: string, output?: string) {
					ctx?.emit('wm:clear-app-origin', { appId, output });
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
		async setWindowSticky(sticky: boolean, id?: string | number) {
			ctx?.emit('wm:set-window-sticky', { id, sticky: Boolean(sticky) });
		},
		async toggleWindowAboveFullscreen(id?: string | number) {
			ctx?.emit('wm:toggle-window-above-fullscreen', { id });
		},
		async minimizeWindow(
			id?: string | number,
			targetRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
		) {
			ctx?.emit('wm:minimize-window', { id, targetRect });
		},
		async unminimizeWindow(
			id: string | number,
			originRect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
		) {
			ctx?.emit('wm:unminimize-window', { id, originRect });
		},
		async toggleColumnTabLock(windowId?: string | number) {
			ctx?.emit('wm:toggle-column-tab-lock', { windowId });
		},
		async toggleWindowTabPin(windowId?: string | number) {
			ctx?.emit('wm:toggle-window-tab-pin', { windowId });
		},
		async closeOtherTabs(windowId?: string | number) {
			ctx?.emit('wm:close-other-tabs', { windowId });
		},
		async expelWindow(windowId?: string | number) {
			ctx?.emit('wm:expel-window', { windowId });
		},
		async startTabDrag(windowId?: string | number) {
			ctx?.emit('wm:start-tab-drag', { windowId });
		},
		async moveTabLeft(windowId?: string | number) {
			ctx?.emit('wm:move-tab-left', { windowId });
		},
		async moveTabRight(windowId?: string | number) {
			ctx?.emit('wm:move-tab-right', { windowId });
		},
		async consumeWindowIntoColumn(windowId?: string | number) {
			ctx?.emit('wm:consume-window-into-column', { windowId });
		},
		async expelAllTabs(windowId?: string | number) {
			ctx?.emit('wm:expel-all-tabs', { windowId });
		},
		async toggleColumnTabbedDisplay(windowId?: string | number) {
			ctx?.emit('wm:toggle-column-tabbed-display', { windowId });
		},
		async switchPresetColumnWidth(windowId?: string | number) {
			ctx?.emit('wm:switch-preset-column-width', { windowId });
		},
		async maximizeColumn(windowId?: string | number) {
			ctx?.emit('wm:maximize-column', { windowId });
		},
		async moveColumnLeft(windowId?: string | number) {
			ctx?.emit('wm:move-column-left', { windowId });
		},
		async moveColumnRight(windowId?: string | number) {
			ctx?.emit('wm:move-column-right', { windowId });
		},
		async setOutputsPower(on: boolean) {
			ctx?.emit('wm:outputs-power', { on });
		},
		dispose() {
			offBell?.();
			offWinFocus?.();
			bellTimers.clear();
			bellScope.dispose();
			wsStore.dispose();
			winStore.dispose();
			colStore.dispose();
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
