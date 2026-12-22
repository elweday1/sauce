<script lang="ts">
	/**
	 * M3 Expressive Live-Preview Window Switcher (`src/modules/window-switcher/WindowSwitcherOverlay.svelte`).
	 *
	 * - Clean chromeless floating card strip (1-4 windows) or 4-column grid (5+ windows).
	 * - Locked-size GPU supersampled live previews via `#ui`'s `LiveThumbFrame` (zero re-render flicker).
	 * - Frozen MRU card order while open + pixel-locked geometry (zero hover/scroll jitter).
	 * - Full 2D keyboard navigation (`Tab`/`Shift+Tab`, `Arrows`, `Home`/`End`, `Enter`, `X`/`Del`, `Esc`)
	 *   and rock-solid `Alt`/`Super` modifier-release commit (including fast taps).
	 */
	import { onDestroy, untrack } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import type {
		AudioContract,
		AudioStreamInfo,
		BrowserContract,
		BrowserTabInfo,
		CompositorContract,
		InputModeContract,
		WindowInfo
	} from './deps.types.ts';
	import { clipboard, icons } from '#sys/desktop';
	import { exists } from '#sys/fs';
	import {
		announce,
		collectFocusableChildren,
		focusTrap,
		rovingTabIndex,
		shortcut
	} from '#ui/a11y';
	import { listenCapturePress } from '#ui/gestures';
	import { MonitorQuery, ref, setup, SignalScope, watchModifiers, type ModifierKeyState } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import {
		contextMenuTrigger,
		createModalTransition,
		getA11yStore,
		getSharedWmBusClient,
		LiveThumbFrame,
		MatIcon,
		truncate,
		type ContextMenuItem
	} from '#ui';
	import {
		closeWindowSwitcher,
		getWindowSwitcherContext,
		getWindowSwitcherState,
		orderSwitcherWindows,
		recordWindowFocus,
		setWindowSwitcherIndex,
		subscribeWindowSwitcherState,
		windowThumbsService,
		type WindowSwitcherModuleConfig
	} from './index.ts';

	let {
		monitor = null,
		ctx,
		compositor: compositorProp,
		inputMode: _inputMode = null
	}: {
		monitor?: any;
		ctx?: ModuleContext<WindowSwitcherModuleConfig>;
		compositor?: CompositorContract | null;
		inputMode?: InputModeContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWindowSwitcherContext());
	const wmBus = $derived(getSharedWmBusClient(resolvedCtx) ?? null);
	const compositor = $derived((compositorProp ?? wmBus) as unknown as CompositorContract | null);
	let capRevision = $state(0);

	$effect(() => {
		const c = resolvedCtx;
		if (!c?.on) return;
		const bump = () => {
			capRevision += 1;
		};
		const offEn = c.on('host:module-enabled', bump);
		const offDis = c.on('host:module-disabled', bump);
		const offRel = c.on('host:module-reloaded', bump);
		const offStart = c.on('host:started', bump);
		return () => {
			offEn();
			offDis();
			offRel();
			offStart();
		};
	});

	const audio = $derived.by(() => {
		void capRevision;
		return resolvedCtx?.useOptional<AudioContract>('audio') ?? null;
	});
	const browser = $derived.by(() => {
		void capRevision;
		return resolvedCtx?.useOptional<BrowserContract>('browser') ?? null;
	});
	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));

	const monitorQuery = new MonitorQuery();
	const activeMonitorTarget = $derived.by(() => {
		const snaps = monitorQuery.current;
		if (snaps.length === 0) {
			return { monitor, key: 'default', width: 1920, height: 1080 };
		}
		const focusedName = compositor?.focusedOutput?.name;
		const matched = focusedName ? snaps.find((s) => s.connector === focusedName) : undefined;
		const propMatch = !matched && monitor ? snaps.find((s) => s.monitor === monitor) : undefined;
		const chosen = matched ?? propMatch ?? snaps[0];
		return {
			monitor: chosen.monitor ?? monitor,
			key: chosen.connector || chosen.edidKey || 'primary',
			width: chosen.width > 0 ? chosen.width : 1920,
			height: chosen.height > 0 ? chosen.height : 1080
		};
	});
	// Lock monitor & geometry when opened so focusing a window on another monitor never moves a closing switcher.
	let lockedMonitorTarget = $state<{
		monitor: any;
		key: string;
		width: number;
		height: number;
	} | null>(null);
	const effectiveMonitorTarget = $derived(lockedMonitorTarget ?? activeMonitorTarget);

	// Split switcher state into independent reactive primitives so changing `selectedIndex`
	// on hover/step NEVER triggers open/capture/transition effects.
	const initialSnap = getWindowSwitcherState();
	let isOpen = $state(initialSnap.open);
	let openSeq = $state(initialSnap.openSeq);
	let selectedIndexState = $state(initialSnap.selectedIndex);
	let commitOnRelease = $state(initialSnap.commitOnRelease);

	// Frozen card order & snapshot while visible so closing/focusing NEVER shuffles or re-renders cards.
	let frozenWindowIds = $state<Array<number | string>>([]);
	let closingSnapshot: WindowInfo[] = [];

	let windowVisible = $state(false);
	let entered = $state(false);
	let closing = $state(false);
	let isCommitting = $state(false);
	let peeking = $state(false);
	let searchOpen = $state(false);
	let searchQuery = $state('');
	let workspaceFilter = $state<number | string | null>(null);
	let sameAppFilter = $state<string | null>(null);
	let pinnedOpen = $state(false);
	let dialogWidget: any = null;
	let listScroller: any = null;
	let gridBoxWidget: any = null;
	let menuWindow = $state<WindowInfo | null>(null);
	const menuOpen = $derived(menuWindow !== null);
	const menuItems = $derived(menuWindow ? menuForWindow(menuWindow) : []);

	let lastCapturedOpenSeq = 0;
	let lastSyncedOpen: boolean | null = null;
	let lastScrollMs = 0;
	let lastScrubMs = 0;
	let hoverDrivenSelection = false;
	let sawCommitModDown = false;
	let captureDelayTimer: ReturnType<typeof setTimeout> | null = null;

	const iconNameCache = new Map<string, string | null>();
	const attachDialogBlur = blurTarget('modal');
	const cardButtons = new Map<number, any>();
	const cardWrappers = new Map<number, any>();
	const cardAttachments = new Map<number, ReturnType<typeof setup>>();
	const btnAttachments = new Map<number, ReturnType<typeof setup>>();
	const menuAttachments = new Map<number, ReturnType<typeof setup>>();
	const middleAttachments = new Map<number, ReturnType<typeof setup>>();

	function clearCardCaches() {
		cardAttachments.clear();
		btnAttachments.clear();
		menuAttachments.clear();
		middleAttachments.clear();
	}

	onDestroy(() => {
		clearCardCaches();
		cardWrappers.clear();
		cardButtons.clear();
		iconNameCache.clear();
	});

	// Passively maintain MRU focus history
	$effect(() => {
		const focusedId = compositor?.focusedWindow?.id ?? null;
		if (focusedId === null || focusedId === undefined) return;
		recordWindowFocus(focusedId);
	});

	const allWindows = $derived.by<WindowInfo[]>(() => {
		if (!isOpen || isCommitting) {
			return windowVisible ? closingSnapshot : [];
		}
		const live = (compositor?.windows ?? []).filter((w) => w.parentId == null && !w.isPopupLike);
		if (frozenWindowIds.length === 0) {
			const ordered = orderSwitcherWindows(compositor);
			closingSnapshot = ordered;
			return ordered;
		}
		const byId = new Map<string, WindowInfo>(live.map((w) => [String(w.id), w]));
		const out: WindowInfo[] = [];
		const seen = new Set<string>();
		for (const id of frozenWindowIds) {
			const key = String(id);
			const w = byId.get(key);
			if (w) {
				out.push(w);
				seen.add(key);
			}
		}
		for (const w of live) {
			const key = String(w.id);
			if (!seen.has(key)) out.push(w);
		}
		closingSnapshot = out;
		return out;
	});

	const workspaceById = $derived(new Map((compositor?.workspaces ?? []).map((ws) => [ws.id, ws])));

	const browserTabByWinId = $derived.by(() => {
		const map = new Map<string, BrowserTabInfo | null>();
		if (!browser) return map;
		for (const w of allWindows) {
			map.set(
				String(w.id),
				browser.findTabForWindow({ id: w.id, title: w.title, appId: w.appId }) ?? null
			);
		}
		return map;
	});

	const browserTabIconExists = new SvelteMap<string, boolean>();
	$effect(() => {
		const pathsToCheck: string[] = [];
		for (const tab of browserTabByWinId.values()) {
			const p = tab?.iconPath?.trim() || '';
			if (p && !browserTabIconExists.has(p) && !pathsToCheck.includes(p)) {
				pathsToCheck.push(p);
			}
		}
		if (pathsToCheck.length === 0) return;
		let cancelled = false;
		void Promise.all(
			pathsToCheck.map(async (path) => [path, await exists(path)] as const)
		).then((results) => {
			if (cancelled) return;
			for (const [path, ok] of results) {
				browserTabIconExists.set(path, ok);
			}
		});
		return () => {
			cancelled = true;
		};
	});

	function findBrowserTabForWindow(win: WindowInfo): BrowserTabInfo | null {
		const cached = browserTabByWinId.get(String(win.id));
		if (cached !== undefined) return cached;
		return browser?.findTabForWindow({ id: win.id, title: win.title, appId: win.appId }) ?? null;
	}

	const workspaceTabs = $derived.by(() => {
		const present = new Map<number | string, number>();
		for (const w of allWindows) {
			if (w.workspaceId === null || w.workspaceId === undefined) continue;
			present.set(w.workspaceId, (present.get(w.workspaceId) ?? 0) + 1);
		}
		const ordered = (compositor?.workspaces ?? [])
			.filter((ws) => present.has(ws.id))
			.sort((a, b) => a.idx - b.idx)
			.map((ws) => ({
				id: ws.id,
				label: ws.name ? ws.name : `WS ${ws.idx}`,
				active: Boolean(ws.focused || ws.active),
				count: present.get(ws.id) ?? 0
			}));
		return ordered;
	});

	const windows = $derived.by<WindowInfo[]>(() => {
		let list = allWindows;
		if (workspaceFilter !== null) {
			list = list.filter((w) => w.workspaceId === workspaceFilter);
		}
		if (sameAppFilter) {
			const targetApp = sameAppFilter.toLowerCase();
			list = list.filter((w) => (w.appId || '').toLowerCase() === targetApp);
		}
		const q = searchQuery.trim().toLowerCase();
		if (q) {
			list = list.filter((w) => {
				const title = (w.title || '').toLowerCase();
				const app = (w.appId || '').toLowerCase();
				const pretty = formatAppName(w.appId).toLowerCase();
				const ws = workspaceBadge(w).toLowerCase();
				const bt = findBrowserTabForWindow(w);
				const url = (bt?.url || '').toLowerCase();
				const host = (bt?.hostname || '').toLowerCase();
				const site = (bt?.siteName || '').toLowerCase();
				return (
					title.includes(q) ||
					app.includes(q) ||
					pretty.includes(q) ||
					ws.includes(q) ||
					url.includes(q) ||
					host.includes(q) ||
					site.includes(q)
				);
			});
		}
		return list;
	});

	const isFiltered = $derived(
		workspaceFilter !== null || sameAppFilter !== null || searchQuery.trim().length > 0
	);

	const selectedIndex = $derived(
		windows.length > 0 ? Math.max(0, Math.min(windows.length - 1, selectedIndexState)) : 0
	);
	const selectedWin = $derived(windows[selectedIndex] ?? null);

	// Pixel-locked responsive card strip/grid geometry (1-4 columns centered)
	const CARD_GAP = 10;
	const maxColsForMonitor = $derived.by(() => {
		const usable = Math.max(320, effectiveMonitorTarget.width - 72);
		return Math.max(1, Math.min(4, Math.floor((usable + CARD_GAP) / 242)));
	});
	const colCount = $derived(Math.max(1, Math.min(maxColsForMonitor, Math.max(1, windows.length))));
	const thumbWidth = $derived(colCount >= 4 ? 216 : colCount === 3 ? 228 : 244);
	const thumbHeight = $derived(Math.round(thumbWidth * 0.6));
	const cardWidth = $derived(thumbWidth + 12);
	const gridColsWidth = $derived(colCount * cardWidth + Math.max(0, colCount - 1) * CARD_GAP);
	const rows = $derived.by(() => {
		const out: Array<Array<{ win: WindowInfo; idx: number }>> = [];
		const cols = colCount;
		for (let i = 0; i < windows.length; i += cols) {
			const chunk: Array<{ win: WindowInfo; idx: number }> = [];
			for (let j = i; j < Math.min(windows.length, i + cols); j++) {
				chunk.push({ win: windows[j], idx: j });
			}
			out.push(chunk);
		}
		return out;
	});
	const rowCount = $derived(Math.max(1, rows.length));
	const needsScroll = $derived(rowCount > 2);
	const scrollerHeight = $derived.by(() => {
		const rowPx = thumbHeight + 56;
		const total = rowCount * rowPx + Math.max(0, rowCount - 1) * CARD_GAP;
		const maxH = Math.max(220, Math.min(560, effectiveMonitorTarget.height - 160));
		return Math.min(maxH, Math.max(176, total));
	});

	function workspaceBadge(win: WindowInfo): string {
		if (win.workspaceId === null) return 'Sticky';
		const ws = workspaceById.get(win.workspaceId);
		if (!ws) return `WS ${win.workspaceId}`;
		return ws.name ? ws.name : `WS ${ws.idx}`;
	}

	function resolveAppIcon(appId: string): string | null {
		if (!appId) return null;
		if (iconNameCache.has(appId)) return iconNameCache.get(appId) ?? null;
		let resolved: string | null = null;
		try {
			const lower = appId.toLowerCase();
			const last = lower.split('.').pop() ?? lower;
			for (const cand of [appId, lower, last]) {
				if (cand && icons.exists(cand)) {
					resolved = cand;
					break;
				}
			}
		} catch {
			// ignore headless
		}
		if (iconNameCache.size > 128) iconNameCache.clear();
		iconNameCache.set(appId, resolved);
		return resolved;
	}

	function formatAppName(appId: string): string {
		const clean = (appId || '').trim();
		if (!clean) return 'Application';
		const last = clean.split('.').pop() ?? clean;
		return last.charAt(0).toUpperCase() + last.slice(1);
	}

	function announceSelected(idx: number) {
		const win = windows[idx];
		if (!win || !dialogWidget) return;
		announce(
			dialogWidget,
			`${win.title || win.appId}, ${workspaceBadge(win)}, ${idx + 1} of ${windows.length}`,
			'medium'
		);
	}

	function scrollCardIntoView(idx: number) {
		if (!listScroller) return;
		try {
			const adj = listScroller.get_vadjustment?.();
			if (!adj) return;
			const pageSize = Number(adj.get_page_size?.() ?? 0);
			const upper = Number(adj.get_upper?.() ?? 0);
			const lower = Number(adj.get_lower?.() ?? 0);
			const currentVal = Number(adj.get_value?.() ?? 0);
			if (pageSize <= 0 || upper <= pageSize) return;

			const rowIdx = Math.floor(idx / Math.max(1, colCount));
			let top = rowIdx * (thumbHeight + 66);
			let height = thumbHeight + 56;
			const card = cardWrappers.get(idx);
			if (card && gridBoxWidget && typeof card.compute_bounds === 'function') {
				const res = card.compute_bounds(gridBoxWidget);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const bounds = Array.isArray(res) ? res[1] : null;
				if (ok && bounds) {
					const y = Number(bounds.origin?.y ?? bounds.get_y?.() ?? top);
					const h = Number(bounds.size?.height ?? bounds.get_height?.() ?? height);
					if (Number.isFinite(y) && Number.isFinite(h) && h > 0) {
						top = y;
						height = h;
					}
				}
			}

			const bottom = top + height;
			if (top < currentVal) {
				adj.set_value(Math.max(lower, top - 6));
			} else if (bottom > currentVal + pageSize) {
				adj.set_value(Math.min(upper - pageSize, bottom - pageSize + 6));
			}
		} catch {
			// ignore headless
		}
	}

	function syncSelectedFocus(idx: number) {
		const btn = cardButtons.get(idx);
		if (btn && typeof btn.grab_focus === 'function') {
			try {
				btn.grab_focus();
			} catch {
				// ignore
			}
		}
		scrollCardIntoView(idx);
	}

	function clearCaptureDelayTimer() {
		if (captureDelayTimer !== null) {
			clearTimeout(captureDelayTimer);
			captureDelayTimer = null;
		}
	}

	function openContextMenu(win: WindowInfo | undefined) {
		if (!win || !isOpen) return;
		menuWindow = win;
	}

	function closeContextMenu(restoreFocus = false) {
		if (!menuWindow) return;
		menuWindow = null;
		if (restoreFocus && isOpen) {
			queueMicrotask(() => syncSelectedFocus(selectedIndex));
		}
	}

	function dismissImmediately() {
		clearCaptureDelayTimer();
		modalTransition.dispose();
		try {
			dialogWidget?.set_opacity?.(0);
		} catch {
			// ignore
		}
		lastSyncedOpen = false;
		entered = false;
		closing = false;
		peeking = false;
		searchOpen = false;
		searchQuery = '';
		workspaceFilter = null;
		sameAppFilter = null;
		pinnedOpen = false;
		windowVisible = false;
		menuWindow = null;
		sawCommitModDown = false;
		frozenWindowIds = [];
		closingSnapshot = [];
		lockedMonitorTarget = null;
		clearCardCaches();
		closeWindowSwitcher();
	}

	async function focusWin(win: WindowInfo | undefined) {
		if (isCommitting) return;
		clearCaptureDelayTimer();
		if (!win || !compositor) {
			closeWindowSwitcher();
			return;
		}
		const commitSeq = openSeq;
		isCommitting = true;
		recordWindowFocus(win.id);
		// Focus the target window FIRST while keymode is still exclusive so Niri switches
		// directly to the target without bouncing keyboard focus back to the previous window,
		// then unmount cleanly in the same frame so zero glass-blur ghost or GTK animation
		// competes with Niri's horizontal view-movement spring.
		try {
			await compositor.focusWindow(win.id);
		} catch {
			// ignore
		}
		if (openSeq === commitSeq) {
			dismissImmediately();
		}
		isCommitting = false;
	}

	function commitCurrentSelection() {
		if (!isOpen || menuOpen || isCommitting) return;
		const target = windows[selectedIndex];
		if (target) {
			void focusWin(target);
		} else {
			closeWindowSwitcher();
		}
	}

	async function closeWin(win: WindowInfo | undefined) {
		if (!win || !compositor) return;
		if (menuWindow && menuWindow.id === win.id) {
			closeContextMenu();
		}
		try {
			await compositor.closeWindow(win.id);
			if (dialogWidget) {
				announce(dialogWidget, `Closed ${win.title || win.appId}`, 'medium');
			}
		} catch {
			// ignore
		}
	}

	function pinSwitcherOpen() {
		pinnedOpen = true;
		sawCommitModDown = false;
	}

	function setLocalSelectedIndex(nextIdx: number) {
		const len = windows.length;
		const clamped = len > 0 ? Math.max(0, Math.min(len - 1, nextIdx)) : 0;
		selectedIndexState = clamped;
		if (!isFiltered) {
			setWindowSwitcherIndex(clamped);
		}
	}

	function normAudioToken(raw: string | undefined): string {
		const clean = (raw || '').trim().toLowerCase();
		if (!clean) return '';
		const last = clean.split('.').pop() ?? clean;
		return last.replace(/[-_](desktop|bin|wrapper)$/g, '');
	}

	function findAudioStreamForWindow(win: WindowInfo): AudioStreamInfo | null {
		const streams = audio?.streams;
		if (!streams || streams.length === 0) return null;
		const winTok = normAudioToken(win.appId);
		const winAlnum = winTok.replace(/[^a-z0-9]/g, '');
		const winTitleLower = (win.title || '').toLowerCase();

		let fallback: AudioStreamInfo | null = null;
		for (const st of streams) {
			const stAppTok = normAudioToken(st.appId);
			const stNameTok = normAudioToken(st.name);
			const stNameAlnum = stNameTok.replace(/[^a-z0-9]/g, '');
			const mediaLower = (st.mediaName || '').trim().toLowerCase();

			const appMatch =
				Boolean(winTok) &&
				(winTok === stAppTok ||
					winTok === stNameTok ||
					(winAlnum.length >= 3 &&
						stNameAlnum.length >= 3 &&
						(stNameAlnum.includes(winAlnum) || winAlnum.includes(stNameAlnum))));

			const mediaMatch =
				mediaLower.length >= 4 &&
				winTitleLower.length >= 4 &&
				(winTitleLower.includes(mediaLower) || mediaLower.includes(winTitleLower));

			if (appMatch || mediaMatch) {
				if (st.active && !st.muted) return st;
				if (!fallback) fallback = st;
			}
		}
		return fallback;
	}

	type WindowAudioState =
		| {
				readonly source: 'browser';
				readonly tabId: number;
				readonly muted: boolean;
				readonly active: boolean;
		  }
		| {
				readonly source: 'audio';
				readonly stream: AudioStreamInfo;
				readonly muted: boolean;
				readonly active: boolean;
		  };

	function resolveWindowAudioState(win: WindowInfo): WindowAudioState | null {
		const bt = findBrowserTabForWindow(win);
		if (bt) {
			if (!bt.audible && !bt.muted) return null;
			return {
				source: 'browser',
				tabId: bt.id,
				muted: Boolean(bt.muted),
				active: Boolean(bt.audible)
			};
		}
		const st = findAudioStreamForWindow(win);
		if (!st) return null;
		return {
			source: 'audio',
			stream: st,
			muted: Boolean(st.muted),
			active: Boolean(st.active)
		};
	}

	async function toggleWindowAudioMute(win: WindowInfo | undefined) {
		if (!win) return;
		const audioState = resolveWindowAudioState(win);
		if (!audioState) return;
		pinSwitcherOpen();
		try {
			if (audioState.source === 'browser') {
				if (!browser) return;
				await browser.tabAction(audioState.tabId, 'mute_toggle');
			} else {
				if (!audio) return;
				await audio.toggleStreamMute(audioState.stream.id);
			}
		} catch {
			// ignore
		}
	}

	async function pullToCurrentWorkspace(win: WindowInfo | undefined) {
		if (!win || !compositor) return;
		const activeWs = compositor.workspaces.find((w) => w.focused || w.active) ?? null;
		if (!activeWs || win.workspaceId === activeWs.id) return;
		pinSwitcherOpen();
		try {
			await compositor.moveWindowToWorkspace(win.id, activeWs.id);
			if (dialogWidget) {
				announce(
					dialogWidget,
					`Moved ${win.title || win.appId} to ${activeWs.name || `workspace ${activeWs.idx}`}`,
					'medium'
				);
			}
		} catch {
			// ignore
		}
	}

	function toggleSameAppFilter(win: WindowInfo | undefined) {
		pinSwitcherOpen();
		const target = (win?.appId || '').trim();
		if (!target || sameAppFilter?.toLowerCase() === target.toLowerCase()) {
			sameAppFilter = null;
		} else {
			sameAppFilter = target;
		}
		setLocalSelectedIndex(0);
		queueMicrotask(() => syncSelectedFocus(0));
	}

	function setWorkspaceFilter(wsId: number | string | null) {
		pinSwitcherOpen();
		workspaceFilter = workspaceFilter === wsId ? null : wsId;
		setLocalSelectedIndex(0);
		queueMicrotask(() => syncSelectedFocus(0));
	}

	function cycleWorkspaceFilter(dir: 1 | -1) {
		if (workspaceTabs.length === 0) return;
		pinSwitcherOpen();
		const opts: Array<number | string | null> = [null, ...workspaceTabs.map((w) => w.id)];
		const curIdx = Math.max(0, opts.indexOf(workspaceFilter));
		const nextIdx = (((curIdx + dir) % opts.length) + opts.length) % opts.length;
		workspaceFilter = opts[nextIdx];
		setLocalSelectedIndex(0);
		queueMicrotask(() => syncSelectedFocus(0));
	}

	function moveSelection(delta: number) {
		const len = windows.length;
		if (len <= 0) return;
		const nextIdx = (((selectedIndex + delta) % len) + len) % len;
		setLocalSelectedIndex(nextIdx);
		announceSelected(nextIdx);
		queueMicrotask(() => syncSelectedFocus(nextIdx));
	}

	function handleCardHover(idx: number) {
		// Suppress synthetic pointer-enter events while mouse wheel scrolling to prevent jitter
		if (Date.now() - lastScrollMs < 140) return;
		if (idx === selectedIndex) return;
		hoverDrivenSelection = true;
		setLocalSelectedIndex(idx);
		hoverDrivenSelection = false;
	}

	function handleDialogScroll(ev: { deltaX?: number; deltaY?: number; dx?: number; dy?: number }): boolean | void {
		if (!isOpen || menuOpen || windows.length <= 1) return;
		const dx = Number(ev.deltaX ?? ev.dx ?? 0);
		const dy = Number(ev.deltaY ?? ev.dy ?? 0);
		const useHoriz = Math.abs(dx) > Math.abs(dy);
		if (needsScroll && !useHoriz) return;
		const primary = useHoriz ? dx : dy;
		if (Math.abs(primary) < 0.05) return;
		const now = Date.now();
		if (now - lastScrubMs < 110) return true;
		lastScrubMs = now;
		lastScrollMs = now;
		moveSelection(primary > 0 ? 1 : -1);
		return true;
	}

	function handleCapturedKeyPress(e: {
		key: string;
		ctrlKey?: boolean;
		shiftKey?: boolean;
		altKey?: boolean;
		metaKey?: boolean;
	}): boolean {
		if (!isOpen) return false;
		if (menuOpen) {
			if (e.key === 'Escape') {
				closeContextMenu(true);
				return true;
			}
			return false;
		}

		if ((e.altKey || e.metaKey) && !searchOpen && !pinnedOpen) {
			sawCommitModDown = true;
		}

		if (e.key === 'Escape') {
			peeking = false;
			if (searchOpen) {
				searchOpen = false;
				searchQuery = '';
				setLocalSelectedIndex(0);
				queueMicrotask(() => syncSelectedFocus(0));
				return true;
			}
			closeWindowSwitcher();
			return true;
		}
		if (e.key === 'Tab' && e.shiftKey) {
			moveSelection(-1);
			return true;
		}
		if (e.key === 'Tab' || e.key === 'ArrowRight') {
			moveSelection(1);
			return true;
		}
		if (e.key === 'ArrowLeft') {
			moveSelection(-1);
			return true;
		}
		if (e.key === 'ArrowDown') {
			moveSelection(colCount);
			return true;
		}
		if (e.key === 'ArrowUp') {
			moveSelection(-colCount);
			return true;
		}
		if (e.key === 'Home' && windows.length > 0) {
			setLocalSelectedIndex(0);
			announceSelected(0);
			queueMicrotask(() => syncSelectedFocus(0));
			return true;
		}
		if (e.key === 'End' && windows.length > 0) {
			const last = windows.length - 1;
			setLocalSelectedIndex(last);
			announceSelected(last);
			queueMicrotask(() => syncSelectedFocus(last));
			return true;
		}
		if (e.key === 'Enter') {
			commitCurrentSelection();
			return true;
		}

		if (searchOpen) {
			if (e.key === 'Backspace') {
				if (searchQuery.length > 0) {
					searchQuery = searchQuery.slice(0, -1);
				} else {
					searchOpen = false;
				}
				setLocalSelectedIndex(0);
				return true;
			}
			if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
				searchQuery = `${searchQuery}${e.key}`;
				setLocalSelectedIndex(0);
				return true;
			}
			return false;
		}

		if (e.key === '/') {
			searchOpen = true;
			pinSwitcherOpen();
			return true;
		}
		if (e.key === ' ') {
			peeking = true;
			return true;
		}
		if (e.key >= '1' && e.key <= '9' && !e.ctrlKey) {
			const cardIdx = Number(e.key) - 1;
			if (cardIdx < windows.length) {
				void focusWin(windows[cardIdx]);
				return true;
			}
		}
		if (e.key === '[') {
			cycleWorkspaceFilter(-1);
			return true;
		}
		if (e.key === ']') {
			cycleWorkspaceFilter(1);
			return true;
		}
		if (e.key === '`' || e.key === '~') {
			toggleSameAppFilter(selectedWin ?? undefined);
			return true;
		}
		if (e.key === 'm' || e.key === 'M') {
			void pullToCurrentWorkspace(selectedWin ?? undefined);
			return true;
		}
		if (e.key === 'f' || e.key === 'F') {
			if (selectedWin && compositor) {
				pinSwitcherOpen();
				void compositor.toggleWindowFloating(selectedWin.id);
			}
			return true;
		}
		if (e.key === 'u' || e.key === 'U') {
			void toggleWindowAudioMute(selectedWin ?? undefined);
			return true;
		}
		if (e.key === 'x' || e.key === 'X' || e.key === 'Delete') {
			pinSwitcherOpen();
			void closeWin(selectedWin ?? undefined);
			return true;
		}
		if (e.key === 'Backspace' && isFiltered) {
			workspaceFilter = null;
			sameAppFilter = null;
			searchQuery = '';
			setLocalSelectedIndex(0);
			return true;
		}
		return false;
	}

	function handleCapturedKeyRelease(e: { key: string }): void {
		if (!isOpen) return;
		if (e.key === ' ') {
			peeking = false;
			return;
		}
		if (menuOpen || searchOpen || pinnedOpen) return;
		if (e.key !== 'Alt' && e.key !== 'Meta') return;
		commitCurrentSelection();
	}

	function handleCapturedModifiers(mods: ModifierKeyState): boolean {
		if (!isOpen || menuOpen || searchOpen || pinnedOpen) return false;
		const held = mods.alt || mods.super || mods.meta;
		if (held) {
			sawCommitModDown = true;
		} else if (sawCommitModDown) {
			commitCurrentSelection();
		}
		return false;
	}

	function menuForWindow(win: WindowInfo): ContextMenuItem[] {
		const activeWs = compositor?.workspaces.find((w) => w.focused || w.active) ?? null;
		const browserTab = findBrowserTabForWindow(win);
		const audioState = resolveWindowAudioState(win);
		return [
			{ id: 'hdr', label: truncate(win.title || win.appId, 24), section: true },
			{
				id: 'focus',
				label: 'Focus Window',
				icon: 'open_in_new',
				action: () => void focusWin(win)
			},
			...(activeWs && win.workspaceId !== activeWs.id
				? [
						{
							id: 'move-here',
							label: 'Move to Current Workspace',
							icon: 'drive_file_move',
							action: () => void pullToCurrentWorkspace(win)
						}
					]
				: []),
			...(audioState
				? [
						{
							id: 'mute-audio',
							label: audioState.muted
								? audioState.source === 'browser'
									? 'Unmute Tab'
									: 'Unmute App Audio'
								: audioState.source === 'browser'
									? 'Mute Tab'
									: 'Mute App Audio',
							icon: audioState.muted ? 'volume_up' : 'volume_off',
							checked: audioState.muted,
							action: () => void toggleWindowAudioMute(win)
						}
					]
				: []),
			...(browser && browserTab
				? [
						{
							id: 'web-reload',
							label: 'Reload',
							icon: 'refresh',
							action: () => void browser.tabAction(browserTab.id, 'reload')
						},
						{
							id: 'web-copy-url',
							label: 'Copy URL',
							icon: 'content_copy',
							disabled: !browserTab.url,
							action: () => {
								if (browserTab.url) clipboard.writeText(browserTab.url);
							}
						},
						{
							id: 'web-bookmark',
							label: 'Bookmark Page',
							icon: 'bookmark',
							action: () => void browser.tabAction(browserTab.id, 'bookmark')
						},
						{
							id: 'web-duplicate',
							label: 'Duplicate Window',
							icon: 'open_in_new',
							action: () => void browser.tabAction(browserTab.id, 'duplicate')
						}
					]
				: []),
			{
				id: 'float',
				label: win.floating ? 'Tile Window' : 'Toggle Floating',
				icon: 'picture_in_picture_alt',
				checked: win.floating,
				action: () => void compositor?.toggleWindowFloating(win.id)
			},
			{
				id: 'fs',
				label: win.fullscreen ? 'Exit Fullscreen' : 'Toggle Fullscreen',
				icon: 'fullscreen',
				checked: win.fullscreen,
				action: () => void compositor?.toggleWindowFullscreen(win.id)
			},
			{ id: 'sep', label: '', separator: true },
			{
				id: 'close',
				label: 'Close Window',
				icon: 'close',
				danger: true,
				action: () => void closeWin(win)
			}
		];
	}

	const modalTransition = createModalTransition(
		{
			getOpen: () => isOpen,
			setWindowVisible: (v) => {
				windowVisible = v;
			},
			getWindowVisible: () => windowVisible,
			setEntered: (v) => {
				entered = v;
			},
			setClosing: (v) => {
				closing = v;
			},
			getClosing: () => closing
		},
		{
			enterDurationMs: 150,
			exitDurationMs: 115,
			blurFadeMs: 85,
			spring: {
				fromY: 14,
				exitY: 10,
				enterDurationSec: 0.24,
				enterBounce: 0.18,
				exitDurationSec: 0.12
			},
			onEntered: () => {
				if (windows.length === 0) {
					announce(dialogWidget, 'Window switcher opened, no open windows', 'medium');
				} else {
					syncSelectedFocus(selectedIndex);
					announceSelected(selectedIndex);
				}
			},
			onHidden: () => {
				// Clear frozen card snapshot & monitor ONLY after the window has unmounted (zero mid-exit shuffle!)
				peeking = false;
				searchOpen = false;
				searchQuery = '';
				workspaceFilter = null;
				sameAppFilter = null;
				pinnedOpen = false;
				frozenWindowIds = [];
				closingSnapshot = [];
				lockedMonitorTarget = null;
				menuWindow = null;
				clearCardCaches();
			}
		}
	);

	$effect(() => {
		const unsub = subscribeWindowSwitcherState((next) => {
			if (next.open !== isOpen) isOpen = next.open;
			if (next.openSeq !== openSeq) openSeq = next.openSeq;
			if (next.selectedIndex !== selectedIndexState) selectedIndexState = next.selectedIndex;
			if (next.commitOnRelease !== commitOnRelease) commitOnRelease = next.commitOnRelease;
		});
		return () => {
			unsub();
			clearCaptureDelayTimer();
			modalTransition.dispose();
		};
	});

	// Open/close lifecycle ONLY — strictly decoupled from selectedIndex hover/step updates!
	$effect(() => {
		const open = isOpen;
		const seq = openSeq;
		untrack(() => {
			if (open) {
				if (seq !== lastCapturedOpenSeq) {
					lastCapturedOpenSeq = seq;
					sawCommitModDown = false;
					isCommitting = false;
					peeking = false;
					searchOpen = false;
					searchQuery = '';
					workspaceFilter = null;
					sameAppFilter = null;
					pinnedOpen = false;
					clearCaptureDelayTimer();
					lockedMonitorTarget = activeMonitorTarget;
					const ordered = orderSwitcherWindows(compositor);
					closingSnapshot = ordered;
					frozenWindowIds = ordered.map((w) => w.id);
					// For hold-and-release Alt+Tab with warm thumbnails, defer background capture by
					// 120ms so quick window swaps incur zero GPU copy-capture stalls.
					if (commitOnRelease && windowThumbsService.version > 0) {
						captureDelayTimer = setTimeout(() => {
							captureDelayTimer = null;
							if (isOpen && openSeq === seq) {
								windowThumbsService.startStreamAll();
							}
						}, 120);
					} else {
						windowThumbsService.startStreamAll();
					}
				}
			} else {
				clearCaptureDelayTimer();
				windowThumbsService.stopStream();
				menuWindow = null;
				sawCommitModDown = false;
				peeking = false;
			}
			if (lastSyncedOpen !== open) {
				lastSyncedOpen = open;
				modalTransition.syncOpen(open);
			}
		});
	});

	// Keep keyboard/IPC stepping scrolled into view without stealing focus on mouse hover
	$effect(() => {
		const idx = selectedIndexState;
		const open = isOpen;
		if (!open || hoverDrivenSelection) return;
		untrack(() => {
			scrollCardIntoView(idx);
		});
	});

	const attachWindow = setup((win: any) => {
		const disposeTrans = modalTransition.attachWindow(win);
		const scope = new SignalScope();

		// Capture-phase modifier controller ensures Alt/Super release commits even when
		// XKB layout toggles (e.g. grp:alt_shift_toggle) translate Alt keysyms.
		scope.add(watchModifiers(win, handleCapturedModifiers));

		return () => {
			scope.dispose();
			if (typeof disposeTrans === 'function') disposeTrans();
		};
	});

	const attachDialog = setup((w: any) => {
		dialogWidget = w;
		const disposeTrans = modalTransition.attachDialog(w);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			if (dialogWidget === w) dialogWidget = null;
		};
	});

	const attachListScroller = ref((w: any) => {
		listScroller = w;
	});

	const attachGridBox = setup((w: any) => {
		gridBoxWidget = w;
		return () => {
			if (gridBoxWidget === w) gridBoxWidget = null;
		};
	});

	function attachCardWrapper(idx: number) {
		let fn = cardAttachments.get(idx);
		if (!fn) {
			fn = setup((w: any) => {
				cardWrappers.set(idx, w);
				return () => {
					if (cardWrappers.get(idx) === w) cardWrappers.delete(idx);
				};
			});
			cardAttachments.set(idx, fn);
		}
		return fn;
	}

	function attachCardButton(idx: number) {
		let fn = btnAttachments.get(idx);
		if (!fn) {
			fn = setup((w: any) => {
				cardButtons.set(idx, w);
				return () => {
					if (cardButtons.get(idx) === w) cardButtons.delete(idx);
				};
			});
			btnAttachments.set(idx, fn);
		}
		return fn;
	}

	function attachCardMenu(idx: number) {
		let fn = menuAttachments.get(idx);
		if (!fn) {
			fn = contextMenuTrigger(() => ({
				open: () => openContextMenu(windows[idx]),
				close: () => closeContextMenu(true),
				isOpen: () => menuWindow !== null && windows[idx]?.id === menuWindow.id
			}));
			menuAttachments.set(idx, fn);
		}
		return fn;
	}

	function attachCardMiddleClick(idx: number) {
		let fn = middleAttachments.get(idx);
		if (!fn) {
			fn = setup((w: any) =>
				listenCapturePress(
					w,
					() => {
						const target = windows[idx];
						if (target) {
							pinSwitcherOpen();
							void closeWin(target);
						}
					},
					{ button: 2 }
				)
			);
			middleAttachments.set(idx, fn);
		}
		return fn;
	}

	const attachMenuRoving = rovingTabIndex({ orientation: 'vertical', wrap: true });
	const attachContextMenu = setup((widget: any) => {
		queueMicrotask(() => {
			if (!menuWindow) return;
			const focusables = collectFocusableChildren(widget);
			focusables[0]?.grab_focus?.();
		});
	});

	function handleEscape(): boolean {
		peeking = false;
		if (menuWindow) {
			closeContextMenu(true);
			return true;
		}
		if (searchOpen) {
			searchOpen = false;
			searchQuery = '';
			setLocalSelectedIndex(0);
			queueMicrotask(() => syncSelectedFocus(0));
			return true;
		}
		if (!isOpen) return false;
		closeWindowSwitcher();
		return true;
	}

	const attachEscape = shortcut('Escape', () => handleEscape());
	const attachFocusTrap = focusTrap({
		autoFocus: false,
		active: () => isOpen,
		onEscape: () => {
			handleEscape();
		}
	});
</script>

{#snippet renderCardGrid()}
	<box
		{@attach attachGridBox}
		class="ws-grid"
		orientation="vertical"
		spacing={CARD_GAP}
		halign="center"
		width-request={gridColsWidth}
		accessible-role="list-box"
		aria-label="Open windows"
	>
		{#each rows as row, rIdx (rIdx)}
			<box class="ws-grid-row" orientation="horizontal" spacing={CARD_GAP} halign="center">
				{#each row as item (item.win.id)}
					{@const win = item.win}
					{@const idx = item.idx}
					{@const selected = idx === selectedIndex}
					{@const browserTab = findBrowserTabForWindow(win)}
					{@const btIconPath = browserTab?.iconPath?.trim() || null}
					{@const iconName =
						(win as { iconName?: string | null }).iconName ||
						(btIconPath && browserTabIconExists.get(btIconPath) ? btIconPath : null) ||
						resolveAppIcon(win.appId)}
					{@const wsLabel = workspaceBadge(win)}
					{@const audioState = resolveWindowAudioState(win)}
					{@const cardSubtitle = browserTab?.hostname || formatAppName(win.appId)}
					{@const thumbTex = windowThumbsService.getThumbTexture(win)}
					<overlay
						{@attach attachCardWrapper(idx)}
						{@attach attachCardMenu(idx)}
						{@attach attachCardMiddleClick(idx)}
						class="ws-card"
						class:selected
						class:focused={win.focused}
						width-request={cardWidth}
					>
						<button
							{@attach attachCardButton(idx)}
							class="ws-card-btn"
							class:selected
							width-request={cardWidth}
							focusable
							hexpand
							vexpand
							role="option"
							aria-selected={selected}
							aria-label={`${win.title || win.appId}, ${wsLabel}${browserTab?.hostname ? `, ${browserTab.hostname}` : ''}${browserTab?.loading ? ', loading' : ''}${win.floating ? ', floating' : ''}${win.fullscreen ? ', fullscreen' : ''}${win.focused ? ', currently focused' : ''}`}
							onclick={() => void focusWin(win)}
							onpointerenter={() => handleCardHover(idx)}
						>
							<box orientation="vertical" spacing={6} hexpand>
								<overlay class="ws-preview-wrap" overflow="hidden">
									<LiveThumbFrame
										class="ws-thumb-frame"
										texture={thumbTex}
										width={thumbWidth}
										height={thumbHeight}
										{iconName}
										fallbackIconSize={36}
									/>

									<box
										type="overlay"
										class="ws-preview-badges"
										halign="start"
										valign="start"
										spacing={4}
										margin-top={6}
										margin-start={6}
										can-target={false}
									>
										<label class="ws-pill-badge shell-num">{wsLabel}</label>
										{#if win.floating}
											<label class="ws-pill-badge info">Float</label>
										{/if}
										{#if win.fullscreen}
											<label class="ws-pill-badge accent">FS</label>
										{/if}
										{#if win.urgent}
											<label class="ws-pill-badge warn">Urgent</label>
										{/if}
									</box>

									{#if !searchOpen && windows.length > 1 && idx < 9}
										<label
											type="overlay"
											class="ws-pill-badge key shell-num"
											halign="end"
											valign="end"
											margin-bottom={6}
											margin-end={6}
											can-target={false}
										>
											{idx + 1}
										</label>
									{/if}
								</overlay>

								<box class="ws-card-meta" spacing={8} valign="center" hexpand>
									<box
										class="ws-card-icon"
										width-request={22}
										height-request={22}
										halign="center"
										valign="center"
										can-target={false}
									>
										{#if iconName}
											{#if iconName.startsWith('/') || iconName.startsWith('file://')}
												<image
													file={iconName.startsWith('file://') ? iconName.slice(7) : iconName}
													pixel-size={18}
													halign="center"
													valign="center"
													accessible-role="presentation"
												/>
											{:else}
												<image
													icon-name={iconName}
													pixel-size={18}
													halign="center"
													valign="center"
													accessible-role="presentation"
												/>
											{/if}
										{:else}
											<MatIcon
												name="web_asset"
												size={16}
												center
												class={selected ? 'shell-primary-icon' : 'shell-muted'}
											/>
										{/if}
									</box>
									<box orientation="vertical" spacing={1} hexpand valign="center">
										<label
											xalign={0}
											class="ws-win-title"
											ellipsize="end"
											width-chars={1}
											max-width-chars={24}
										>
											{win.title || formatAppName(win.appId)}
										</label>
										<label
											xalign={0}
											class="ws-win-app"
											ellipsize="end"
											width-chars={1}
											max-width-chars={24}
										>
											{cardSubtitle}
										</label>
									</box>
									{#if browserTab?.loading}
										<MatIcon name="progress_activity" size={13} class="shell-primary-icon shell-spin" />
									{/if}
									{#if win.focused}
										<box class="ws-focus-dot" valign="center" can-target={false} />
									{/if}
								</box>
							</box>
						</button>

						{#if audioState}
							<button
								type="overlay"
								class={['ws-audio-badge', { muted: audioState.muted, active: audioState.active }]}
								halign="end"
								valign="start"
								margin-top={11}
								margin-end={37}
								focusable
								aria-pressed={audioState.muted}
								aria-label={audioState.muted
									? `Unmute ${win.title || win.appId}`
									: `Mute ${win.title || win.appId}`}
								tooltip={audioState.muted ? 'Audio muted · Click or press U to unmute' : 'Playing audio · Click or press U to mute'}
								onclick={() => void toggleWindowAudioMute(win)}
							>
								<MatIcon name={audioState.muted ? 'volume_off' : 'volume_up'} size={12} center />
							</button>
						{/if}

						<button
							type="overlay"
							class="ws-close-pill"
							halign="end"
							valign="start"
							margin-top={11}
							margin-end={11}
							focusable
							aria-label={`Close ${win.title || win.appId}`}
							tooltip="Close window (X or Middle-click)"
							onclick={() => {
								pinSwitcherOpen();
								void closeWin(win);
							}}
						>
							<MatIcon name="close" size={12} center />
						</button>
					</overlay>
				{/each}
			</box>
		{/each}
	</box>
{/snippet}

{#if windowVisible}
	<window
		{@attach attachWindow}
		{@attach attachEscape}
		class={['ws-window', { 'tablet-mode': isTablet }]}
		namespace="shell-window-switcher"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode={isOpen ? 'exclusive' : 'none'}
		monitor={effectiveMonitorTarget.monitor}
		decorated={false}
		onkeydowncapture={handleCapturedKeyPress}
		onkeyupcapture={handleCapturedKeyRelease}
	>
		<overlay hexpand vexpand>
			<button
				class="ws-dismiss-layer"
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				focusable={false}
				aria-label="Dismiss window switcher"
				onclick={() => closeWindowSwitcher()}
			/>

			<fixed type="overlay" overflow="visible" halign="center" valign="center" {@attach modalTransition.attachStage}>
				<box
					{@attach attachDialog}
					{@attach attachDialogBlur}
					{@attach attachFocusTrap}
					class={['shell-surface-popover', 'ws-dialog', { entered, closing, peeking }]}
					orientation="vertical"
					spacing={8}
					accessible-role="dialog"
					aria-modal={true}
					aria-label="Window Switcher"
					onscroll={handleDialogScroll}
				>
					{#if workspaceTabs.length > 1 || searchOpen || sameAppFilter || searchQuery}
						<centerbox class="ws-header">
							<box type="start" spacing={5} valign="center">
								{#if workspaceTabs.length > 1}
									<button
										class="ws-filter-pill"
										class:active={workspaceFilter === null}
										focusable
										aria-pressed={workspaceFilter === null}
										aria-label="Show windows from all workspaces"
										onclick={() => setWorkspaceFilter(null)}
									>
										<label class="shell-num">All ({allWindows.length})</label>
									</button>
									{#each workspaceTabs as tab (tab.id)}
										<button
											class={['ws-filter-pill', { active: workspaceFilter === tab.id, current: tab.active }]}
											focusable
											aria-pressed={workspaceFilter === tab.id}
											aria-label={`Filter to ${tab.label}`}
											onclick={() => setWorkspaceFilter(tab.id)}
										>
											<label class="shell-num">{tab.label}</label>
										</button>
									{/each}
								{/if}
								{#if sameAppFilter}
									<button
										class="ws-filter-pill active"
										focusable
										aria-label="Clear same-app filter"
										tooltip="Show all applications (`)"
										onclick={() => toggleSameAppFilter(undefined)}
									>
										<box spacing={4} valign="center">
											<MatIcon name="filter_list" size={12} />
											<label>{formatAppName(sameAppFilter)}</label>
											<MatIcon name="close" size={12} />
										</box>
									</button>
								{/if}
							</box>
							{#if searchOpen || searchQuery}
								<button
									type="end"
									class="ws-search-pill active"
									focusable
									aria-label="Clear filter search"
									tooltip="Type to filter · Backspace or Esc to clear"
									onclick={() => {
										searchOpen = false;
										searchQuery = '';
										setLocalSelectedIndex(0);
									}}
								>
									<box spacing={5} valign="center">
										<MatIcon name="search" size={13} />
										<label>{searchQuery || 'Type to filter…'}</label>
										<MatIcon name="close" size={12} />
									</box>
								</button>
							{:else}
								<button
									type="end"
									class="ws-search-pill"
									focusable
									aria-label="Filter windows by typing"
									tooltip="Filter windows (/)"
									onclick={() => {
										searchOpen = true;
										pinSwitcherOpen();
									}}
								>
									<box spacing={4} valign="center">
										<MatIcon name="search" size={13} />
										<label class="shell-num">/</label>
									</box>
								</button>
							{/if}
						</centerbox>
					{/if}

					{#if windows.length === 0}
						<box orientation="vertical" spacing={8} halign="center" margin={24} width-request={280}>
							<MatIcon name={isFiltered ? 'filter_alt_off' : 'desktop_windows'} size={26} class="shell-muted" />
							<label class="shell-muted">
								{isFiltered ? 'No matching windows' : 'No open windows'}
							</label>
							{#if isFiltered}
								<button
									class="ws-filter-pill active"
									focusable
									onclick={() => {
										workspaceFilter = null;
										sameAppFilter = null;
										searchQuery = '';
										searchOpen = false;
										setLocalSelectedIndex(0);
									}}
								>
									<label>Clear Filters</label>
								</button>
							{/if}
						</box>
					{:else if needsScroll}
						<scrolledwindow
							{@attach attachListScroller}
							width-request={gridColsWidth}
							height-request={scrollerHeight}
							vscrollbar-policy="automatic"
							hscrollbar-policy="never"
							overlay-scrolling={true}
							propagate-natural-width={false}
							propagate-natural-height={false}
							onscrollcapture={() => {
								lastScrollMs = Date.now();
								return false;
							}}
						>
							{@render renderCardGrid()}
						</scrolledwindow>
					{:else}
						{@render renderCardGrid()}
					{/if}

					{#if selectedWin}
						<box
							class="ws-footer"
							orientation={colCount >= 3 ? 'horizontal' : 'vertical'}
							spacing={colCount >= 3 ? 12 : 2}
							width-request={gridColsWidth}
						>
							<label
								class="ws-footer-title"
								xalign={0}
								hexpand={colCount >= 3}
								ellipsize="end"
								max-width-chars={colCount >= 3 ? 42 : colCount === 2 ? 52 : 26}
							>
								{selectedWin.title || formatAppName(selectedWin.appId)}
							</label>
							<label
								class="ws-footer-hints shell-num"
								xalign={colCount >= 3 ? 1 : 0}
								ellipsize="end"
								max-width-chars={colCount >= 3 ? 64 : colCount === 2 ? 60 : 32}
							>
								{colCount >= 2
									? 'Enter Focus · M Pull · F Float · ` App · Space Peek · / Filter · X Close'
									: 'Enter Focus · M Pull · Space Peek · / Filter'}
							</label>
						</box>
					{/if}
				</box>
			</fixed>

			{#if menuWindow}
				<button
					type="overlay"
					class="ws-ctx-backdrop"
					hexpand
					vexpand
					halign="fill"
					valign="fill"
					focusable={false}
					aria-label="Close window actions menu"
					onclick={() => closeContextMenu(true)}
				/>
				<box
					type="overlay"
					{@attach attachContextMenu}
					{@attach attachMenuRoving}
					class="ws-ctx-menu"
					orientation="vertical"
					spacing={2}
					halign="center"
					valign="center"
					width-request={220}
					accessible-role="menu"
					aria-label={`Window actions for ${menuWindow.title || menuWindow.appId}`}
				>
					{#each menuItems as item (item.id)}
						{#if item.separator}
							<box class="ws-ctx-sep" hexpand />
						{:else if item.section}
							<label class="ws-ctx-hdr" xalign={0} ellipsize="end" max-width-chars={26}>
								{item.label}
							</label>
						{:else}
							<button
								class={['ws-ctx-item', { danger: Boolean(item.danger) }]}
								disabled={Boolean(item.disabled)}
								focusable
								hexpand
								role={item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
								aria-checked={item.checked}
								aria-disabled={item.disabled || undefined}
								onclick={() => {
									const fn = item.action;
									closeContextMenu();
									fn?.();
								}}
							>
								<box spacing={8} valign="center" hexpand>
									{#if item.icon}
										<MatIcon name={item.icon} size={15} />
									{/if}
									<label xalign={0} hexpand>{item.label}</label>
									{#if item.checked}
										<MatIcon name="check" size={14} />
									{/if}
								</box>
							</button>
						{/if}
					{/each}
				</box>
			{/if}
		</overlay>
	</window>
{/if}
