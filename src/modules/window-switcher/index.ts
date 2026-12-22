import type { CompositorContract, WindowInfo } from './deps.types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import { windowThumbsService } from './thumbs.svelte.ts';
import type { WindowThumbsContract } from './types.ts';

export { windowThumbsService } from './thumbs.svelte.ts';
export type {
	WindowThumbEntry,
	WindowThumbLookupTarget,
	WindowThumbsContract
} from './types.ts';

export interface WindowSwitcherModuleConfig {
	showAllWorkspaces?: boolean;
}

export interface WindowSwitcherState {
	open: boolean;
	selectedIndex: number;
	openSeq: number;
	/** True when opened via hold-and-step shortcut (`next`/`prev`) so releasing Alt/Super commits. */
	commitOnRelease: boolean;
}

let activeCtx: ModuleContext<WindowSwitcherModuleConfig> | null = null;
let state: WindowSwitcherState = {
	open: false,
	selectedIndex: 0,
	openSeq: 0,
	commitOnRelease: false
};
const listeners = new Set<(next: WindowSwitcherState) => void>();

// MRU focus order tracker (most recently focused window gets highest seq)
let mruCounter = 0;
const mruRankById = new Map<string, number>();

export function recordWindowFocus(id: number | string | null | undefined): void {
	if (id === null || id === undefined) return;
	const key = String(id);
	const cur = mruRankById.get(key);
	if (cur !== undefined && cur === mruCounter) return;
	mruRankById.delete(key);
	mruRankById.set(key, ++mruCounter);
	if (mruRankById.size > 256) {
		const oldest = mruRankById.keys().next().value;
		if (oldest !== undefined) mruRankById.delete(oldest);
	}
}

function notify(): void {
	const snap = { ...state };
	for (const cb of [...listeners]) {
		try {
			cb(snap);
		} catch {
			// isolate
		}
	}
	activeCtx?.emit('window-switcher:state', snap);
}

/** Returns the active module context while window-switcher is started. */
export function getWindowSwitcherContext(): ModuleContext<WindowSwitcherModuleConfig> | null {
	return activeCtx;
}

/** Returns the current window-switcher state snapshot. */
export function getWindowSwitcherState(): WindowSwitcherState {
	return { ...state };
}

/** Subscribes to window-switcher open/index state transitions. */
export function subscribeWindowSwitcherState(cb: (next: WindowSwitcherState) => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

/** Returns true if a window should appear in top-level switcher lists (excludes child/popup-like windows). */
export function isTopLevelSwitcherWindow(w: WindowInfo): boolean {
	return w.parentId == null && !w.isPopupLike;
}

/** Orders compositor windows consistently: focused first, then MRU focus order, then workspace & title. */
export function orderSwitcherWindows(compositor: CompositorContract | null): WindowInfo[] {
	if (!compositor) return [];
	const wsOrder = new Map(compositor.workspaces.map((ws) => [ws.id, ws.idx]));
	return compositor.windows.filter(isTopLevelSwitcherWindow).sort((a, b) => {
		if (a.focused !== b.focused) return a.focused ? -1 : 1;
		const ma = mruRankById.get(String(a.id)) ?? 0;
		const mb = mruRankById.get(String(b.id)) ?? 0;
		if (ma !== mb) return mb - ma;
		const wa = a.workspaceId !== null ? (wsOrder.get(a.workspaceId) ?? 999) : 999;
		const wb = b.workspaceId !== null ? (wsOrder.get(b.workspaceId) ?? 999) : 999;
		if (wa !== wb) return wa - wb;
		return (a.title || a.appId).localeCompare(b.title || b.appId);
	});
}

function getWindowCount(): number {
	const compositor = activeCtx?.useOptional<CompositorContract>('compositor') ?? null;
	return compositor?.windows.filter(isTopLevelSwitcherWindow).length ?? 0;
}

export function openWindowSwitcher(
	initialIndex?: number,
	opts?: { commitOnRelease?: boolean }
): WindowSwitcherState {
	const count = getWindowCount();
	const idx =
		initialIndex !== undefined
			? count > 0
				? ((initialIndex % count) + count) % count
				: 0
			: count > 1
				? 1
				: 0;
	state = {
		open: true,
		selectedIndex: idx,
		openSeq: state.openSeq + 1,
		commitOnRelease: Boolean(opts?.commitOnRelease)
	};
	notify();
	return { ...state };
}

export function stepWindowSwitcher(delta: number): WindowSwitcherState {
	const count = getWindowCount();
	if (!state.open) {
		const startIdx = delta >= 0 ? (count > 1 ? 1 : 0) : Math.max(0, count - 1);
		return openWindowSwitcher(startIdx, { commitOnRelease: true });
	}
	const nextIdx = count > 0 ? (((state.selectedIndex + delta) % count) + count) % count : 0;
	state = { ...state, selectedIndex: nextIdx };
	notify();
	return { ...state };
}

export function setWindowSwitcherIndex(idx: number): void {
	const count = getWindowCount();
	const clamped = count > 0 ? Math.max(0, Math.min(count - 1, idx)) : 0;
	if (state.selectedIndex === clamped) return;
	state = { ...state, selectedIndex: clamped };
	notify();
}

export function closeWindowSwitcher(): WindowSwitcherState {
	if (!state.open) return { ...state };
	state = { ...state, open: false, commitOnRelease: false };
	notify();
	return { ...state };
}

export function toggleWindowSwitcher(): WindowSwitcherState {
	return state.open ? closeWindowSwitcher() : openWindowSwitcher();
}

export const windowSwitcherModule: ModuleBehavior<WindowSwitcherModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		windowThumbsService.reset();
		ctx.provide<WindowThumbsContract>('window-thumbs', windowThumbsService);
		const offOpen = ctx.on('window-switcher:open', (payload) => {
			const idx =
				payload &&
				typeof payload === 'object' &&
				'initialIndex' in payload &&
				typeof (payload as { initialIndex?: unknown }).initialIndex === 'number'
					? (payload as { initialIndex: number }).initialIndex
					: undefined;
			openWindowSwitcher(idx);
		});
		const offClose = ctx.on('window-switcher:close', () => {
			closeWindowSwitcher();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			closeWindowSwitcher();
		});
		return () => {
			offOpen();
			offClose();
			offCloseAll();
			windowThumbsService.destroy();
			state = { open: false, selectedIndex: 0, openSeq: 0, commitOnRelease: false };
			mruRankById.clear();
			mruCounter = 0;
			listeners.clear();
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		overlay: () => import('./WindowSwitcherOverlay.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc() {
		return {
			open: () => openWindowSwitcher(),
			next: () => stepWindowSwitcher(1),
			prev: () => stepWindowSwitcher(-1),
			close: () => closeWindowSwitcher(),
			toggle: () => toggleWindowSwitcher()
		};
	}
};

export default windowSwitcherModule;
