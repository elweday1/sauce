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
	import type { CompositorContract, WindowInfo } from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import { icons } from '#sys/desktop';
	import {
		announce,
		collectFocusableChildren,
		focusTrap,
		rovingTabIndex,
		shortcut
	} from '#ui/a11y';
	import { MonitorQuery, ref, setup, SignalScope, watchModifiers, type ModifierKeyState } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import {
		contextMenuTrigger,
		createModalTransition,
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
		stepWindowSwitcher,
		subscribeWindowSwitcherState,
		windowThumbsService,
		type WindowSwitcherModuleConfig
	} from './index.ts';

	let {
		monitor = null,
		ctx,
		compositor: compositorProp,
		inputMode: inputModeProp
	}: {
		monitor?: any;
		ctx?: ModuleContext<WindowSwitcherModuleConfig>;
		compositor?: CompositorContract | null;
		inputMode?: InputModeContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWindowSwitcherContext());
	const wmBus = $derived(getSharedWmBusClient(resolvedCtx) ?? null);
	const compositor = $derived((compositorProp ?? wmBus) as unknown as CompositorContract | null);
	const inputMode = $derived(
		inputModeProp ?? resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? null
	);
	const isTablet = $derived(Boolean(inputMode?.tabletMode));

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
	let dialogWidget: any = null;
	let listScroller: any = null;
	let gridBoxWidget: any = null;
	let menuWindow = $state<WindowInfo | null>(null);
	const menuOpen = $derived(menuWindow !== null);
	const menuItems = $derived(menuWindow ? menuForWindow(menuWindow) : []);

	let lastCapturedOpenSeq = 0;
	let lastSyncedOpen: boolean | null = null;
	let lastScrollMs = 0;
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

	function clearCardCaches() {
		cardAttachments.clear();
		btnAttachments.clear();
		menuAttachments.clear();
	}

	onDestroy(() => {
		clearCardCaches();
		cardWrappers.clear();
		cardButtons.clear();
		iconNameCache.clear();
	});

	// Passively maintain MRU focus history for true Alt+Tab A <-> B toggling
	$effect(() => {
		const focusedId = compositor?.focusedWindow?.id;
		if (focusedId !== undefined && focusedId !== null) {
			recordWindowFocus(focusedId);
		}
	});

	const windows = $derived.by<WindowInfo[]>(() => {
		if (!isOpen || isCommitting) {
			return windowVisible ? closingSnapshot : [];
		}
		const live = compositor?.windows ?? [];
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

	const selectedIndex = $derived(
		windows.length > 0 ? Math.max(0, Math.min(windows.length - 1, selectedIndexState)) : 0
	);
	const workspaceById = $derived(new Map((compositor?.workspaces ?? []).map((ws) => [ws.id, ws])));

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

	function moveSelection(delta: number) {
		const next = stepWindowSwitcher(delta);
		announceSelected(next.selectedIndex);
		queueMicrotask(() => syncSelectedFocus(next.selectedIndex));
	}

	function handleCardHover(idx: number) {
		// Suppress synthetic pointer-enter events while mouse wheel scrolling to prevent jitter
		if (Date.now() - lastScrollMs < 140) return;
		if (idx === selectedIndexState) return;
		hoverDrivenSelection = true;
		setWindowSwitcherIndex(idx);
		hoverDrivenSelection = false;
	}

	function handleCapturedKeyPress(e: {
		key: string;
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

		if (e.altKey || e.metaKey) {
			sawCommitModDown = true;
		}

		if (e.key === 'Escape') {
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
			setWindowSwitcherIndex(0);
			announceSelected(0);
			queueMicrotask(() => syncSelectedFocus(0));
			return true;
		}
		if (e.key === 'End' && windows.length > 0) {
			const last = windows.length - 1;
			setWindowSwitcherIndex(last);
			announceSelected(last);
			queueMicrotask(() => syncSelectedFocus(last));
			return true;
		}
		if (e.key === 'Enter') {
			commitCurrentSelection();
			return true;
		}
		if (e.key === 'x' || e.key === 'X' || e.key === 'Delete') {
			void closeWin(windows[selectedIndex]);
			return true;
		}
		return false;
	}

	function handleCapturedKeyRelease(e: { key: string }): void {
		if (!isOpen || menuOpen) return;
		if (e.key !== 'Alt' && e.key !== 'Meta') return;
		commitCurrentSelection();
	}

	function handleCapturedModifiers(mods: ModifierKeyState): boolean {
		if (!isOpen || menuOpen) return false;
		const held = mods.alt || mods.super || mods.meta;
		if (held) {
			sawCommitModDown = true;
		} else if (sawCommitModDown) {
			commitCurrentSelection();
		}
		return false;
	}

	function menuForWindow(win: WindowInfo): ContextMenuItem[] {
		return [
			{ id: 'hdr', label: truncate(win.title || win.appId, 24), section: true },
			{
				id: 'focus',
				label: 'Focus Window',
				icon: 'open_in_new',
				action: () => void focusWin(win)
			},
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
			exitDurationMs: 65,
			blurFadeMs: 55,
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
								windowThumbsService.requestCaptureAll();
							}
						}, 120);
					} else {
						windowThumbsService.requestCaptureAll();
					}
				}
			} else {
				clearCaptureDelayTimer();
				menuWindow = null;
				sawCommitModDown = false;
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

	const attachMenuRoving = rovingTabIndex({ orientation: 'vertical', wrap: true });
	const attachContextMenu = setup((widget: any) => {
		queueMicrotask(() => {
			if (!menuWindow) return;
			const focusables = collectFocusableChildren(widget);
			focusables[0]?.grab_focus?.();
		});
	});

	function handleEscape(): boolean {
		if (menuWindow) {
			closeContextMenu(true);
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
					{@const iconName = resolveAppIcon(win.appId)}
					{@const wsLabel = workspaceBadge(win)}
					{@const thumbTex = windowThumbsService.getThumbTexture(win)}
					<overlay
						{@attach attachCardWrapper(idx)}
						{@attach attachCardMenu(idx)}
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
							aria-label={`${win.title || win.appId}, ${wsLabel}${win.floating ? ', floating' : ''}${win.fullscreen ? ', fullscreen' : ''}${win.focused ? ', currently focused' : ''}`}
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
											<image
												icon-name={iconName}
												pixel-size={18}
												halign="center"
												valign="center"
												accessible-role="presentation"
											/>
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
											{formatAppName(win.appId)}
										</label>
									</box>
									{#if win.focused}
										<box class="ws-focus-dot" valign="center" can-target={false} />
									{/if}
								</box>
							</box>
						</button>

						<button
							type="overlay"
							class="ws-close-pill"
							halign="end"
							valign="start"
							margin-top={11}
							margin-end={11}
							focusable
							aria-label={`Close ${win.title || win.appId}`}
							tooltip="Close window (X)"
							onclick={() => void closeWin(win)}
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

			<box type="overlay" halign="center" valign="center">
				<box
					{@attach attachDialog}
					{@attach attachDialogBlur}
					{@attach attachFocusTrap}
					class={['ws-dialog', { entered, closing }]}
					orientation="vertical"
					spacing={0}
					accessible-role="dialog"
					aria-modal={true}
					aria-label="Window Switcher"
				>
					{#if windows.length === 0}
						<box orientation="vertical" spacing={8} halign="center" margin={24} width-request={280}>
							<MatIcon name="desktop_windows" size={26} class="shell-muted" />
							<label class="shell-muted">No open windows</label>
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
				</box>
			</box>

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
								focusable
								hexpand
								accessible-role={item.checked !== undefined ? 'menu-item-checkbox' : 'menu-item'}
								aria-checked={item.checked}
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
