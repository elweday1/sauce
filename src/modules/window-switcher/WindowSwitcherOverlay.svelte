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
	import { untrack } from 'svelte';
	import type { CompositorContract, WindowInfo } from '#modules/niri/types';
	import type { InputModeContract } from '#modules/tablet-sensors/types';
	import {
		announce,
		blurTarget,
		focusTrap,
		getGI,
		MonitorQuery,
		setup,
		shortcut,
		SignalScope
	} from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		createModalTransition,
		LiveThumbFrame,
		MatIcon,
		truncate,
		type ContextMenuApi,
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
	const compositor = $derived(
		compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);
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
	let menuOpen = $state(false);

	let lastCapturedOpenSeq = 0;
	let lastSyncedOpen: boolean | null = null;
	let lastScrollMs = 0;
	let hoverDrivenSelection = false;
	let sawCommitModDown = false;
	let captureDelayTimer: ReturnType<typeof setTimeout> | null = null;

	const iconNameCache = new Map<string, string | null>();
	const attachDialogBlur = blurTarget('modal');
	const rowMenus = new Map<string, ContextMenuApi>();
	const cardButtons = new Map<number, any>();
	const cardWrappers = new Map<number, any>();
	const cardAttachments = new Map<number, ReturnType<typeof setup>>();
	const btnAttachments = new Map<number, ReturnType<typeof setup>>();
	const menuAttachments = new Map<string, ReturnType<typeof setup>>();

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
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gtk || !Gdk) return null;
		let resolved: string | null = null;
		try {
			const display = Gdk.Display.get_default();
			const theme = display ? Gtk.IconTheme.get_for_display(display) : null;
			if (theme) {
				const lower = appId.toLowerCase();
				const last = lower.split('.').pop() ?? lower;
				for (const cand of [appId, lower, last]) {
					if (cand && theme.has_icon(cand)) {
						resolved = cand;
						break;
					}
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

	function getCommitModMask(Gdk: any): number {
		const mt = Gdk?.ModifierType;
		return (
			(mt?.ALT_MASK ?? 8) |
			(mt?.SUPER_MASK ?? 1 << 26) |
			(mt?.META_MASK ?? 1 << 28)
		);
	}

	function isCommitModifierKeyval(Gdk: any, keyval: number): boolean {
		return (
			keyval === Gdk.KEY_Alt_L ||
			keyval === Gdk.KEY_Alt_R ||
			keyval === Gdk.KEY_Super_L ||
			keyval === Gdk.KEY_Super_R ||
			keyval === Gdk.KEY_Meta_L ||
			keyval === Gdk.KEY_Meta_R
		);
	}

	function isFocusInsidePopover(widget: any): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.Popover || !widget) return false;
		try {
			let cur = widget.get_root?.()?.get_focus?.() ?? null;
			while (cur) {
				if (cur instanceof Gtk.Popover) return true;
				cur = cur.get_parent?.();
			}
		} catch {
			// ignore
		}
		return false;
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
		menuOpen = false;
		sawCommitModDown = false;
		frozenWindowIds = [];
		closingSnapshot = [];
		lockedMonitorTarget = null;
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
		try {
			await compositor.closeWindow(win.id);
			announce(dialogWidget, `Closed ${win.title || win.appId}`, 'medium');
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

	function handleCapturedKeyPress(win: any, keyval: number, state: number): boolean {
		const Gdk = getGI('Gdk', '4.0');
		if (!Gdk || !isOpen) return false;
		if (menuOpen || isFocusInsidePopover(win)) return false;

		const commitMask = getCommitModMask(Gdk);
		if ((state & commitMask) !== 0) {
			sawCommitModDown = true;
		}

		if (keyval === Gdk.KEY_Escape) {
			closeWindowSwitcher();
			return true;
		}
		const shiftHeld = Boolean(state & (Gdk.ModifierType?.SHIFT_MASK ?? 1));
		if (keyval === Gdk.KEY_ISO_Left_Tab || (keyval === Gdk.KEY_Tab && shiftHeld)) {
			moveSelection(-1);
			return true;
		}
		if (keyval === Gdk.KEY_Tab || keyval === Gdk.KEY_Right) {
			moveSelection(1);
			return true;
		}
		if (keyval === Gdk.KEY_Left) {
			moveSelection(-1);
			return true;
		}
		if (keyval === Gdk.KEY_Down) {
			moveSelection(colCount);
			return true;
		}
		if (keyval === Gdk.KEY_Up) {
			moveSelection(-colCount);
			return true;
		}
		if (keyval === Gdk.KEY_Home && windows.length > 0) {
			setWindowSwitcherIndex(0);
			announceSelected(0);
			queueMicrotask(() => syncSelectedFocus(0));
			return true;
		}
		if (keyval === Gdk.KEY_End && windows.length > 0) {
			const last = windows.length - 1;
			setWindowSwitcherIndex(last);
			announceSelected(last);
			queueMicrotask(() => syncSelectedFocus(last));
			return true;
		}
		if (keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter) {
			commitCurrentSelection();
			return true;
		}
		if (keyval === Gdk.KEY_x || keyval === Gdk.KEY_X || keyval === Gdk.KEY_Delete) {
			void closeWin(windows[selectedIndex]);
			return true;
		}
		return false;
	}

	function handleCapturedKeyRelease(win: any, keyval: number): void {
		const Gdk = getGI('Gdk', '4.0');
		if (!Gdk || !isOpen) return;
		if (menuOpen || isFocusInsidePopover(win)) return;
		if (!isCommitModifierKeyval(Gdk, keyval)) return;
		commitCurrentSelection();
	}

	function handleCapturedModifiers(win: any, state: number): boolean {
		const Gdk = getGI('Gdk', '4.0');
		if (!Gdk || !isOpen) return false;
		if (menuOpen || isFocusInsidePopover(win)) return false;

		const commitMask = getCommitModMask(Gdk);
		const held = (state & commitMask) !== 0;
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
				menuOpen = false;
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
		const Gtk = getGI('Gtk', '4.0');
		const scope = new SignalScope();

		// Capture-phase key + modifier controller ensures Alt/Super release commits even when
		// XKB layout toggles (e.g. grp:alt_shift_toggle) translate Alt keysyms.
		if (Gtk?.EventControllerKey && win?.add_controller) {
			const keyCtrl = new Gtk.EventControllerKey();
			keyCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number, _kc: number, state: number) =>
				handleCapturedKeyPress(win, keyval, state)
			);
			scope.connect(keyCtrl, 'key-released', (_c: any, keyval: number) => {
				handleCapturedKeyRelease(win, keyval);
			});
			scope.connect(keyCtrl, 'modifiers', (_c: any, state: number) =>
				handleCapturedModifiers(win, state)
			);
			win.add_controller(keyCtrl);
			scope.add(() => win.remove_controller?.(keyCtrl));
		}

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

	const attachListScroller = setup((w: any) => {
		listScroller = w;
		const Gtk = getGI('Gtk', '4.0');
		const scope = new SignalScope();
		if (Gtk?.EventControllerScroll && w?.add_controller) {
			const scrollCtrl = new Gtk.EventControllerScroll({
				flags: Gtk.EventControllerScrollFlags?.VERTICAL ?? 1
			});
			scrollCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(scrollCtrl, 'scroll', () => {
				lastScrollMs = Date.now();
				return false;
			});
			w.add_controller(scrollCtrl);
			scope.add(() => w.remove_controller?.(scrollCtrl));
		}
		return () => {
			scope.dispose();
			if (listScroller === w) listScroller = null;
		};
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

	function attachCardMenu(rowKey: string) {
		let fn = menuAttachments.get(rowKey);
		if (!fn) {
			fn = contextMenuTrigger(() => {
				menuOpen = true;
				return rowMenus.get(rowKey) ?? null;
			});
			menuAttachments.set(rowKey, fn);
		}
		return fn;
	}

	const attachEscape = shortcut('Escape', () => {
		if (!isOpen) return false;
		closeWindowSwitcher();
		return true;
	});
	const attachFocusTrap = focusTrap({
		autoFocus: false,
		active: () => isOpen,
		onEscape: () => closeWindowSwitcher()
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
					{@const rowKey = String(win.id)}
					{@const thumbTex = windowThumbsService.getThumbTexture(win)}
					<overlay
						{@attach attachCardWrapper(idx)}
						{@attach attachCardMenu(rowKey)}
						class="ws-card"
						class:selected
						class:focused={win.focused}
						width-request={cardWidth}
					>
						<ContextMenu
							items={() => menuForWindow(win)}
							label={`Window actions for ${win.title || win.appId}`}
							onbind={(api) => rowMenus.set(rowKey, api)}
							onclose={() => {
								menuOpen = false;
							}}
						/>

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
							tooltip="Close window"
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
						>
							{@render renderCardGrid()}
						</scrolledwindow>
					{:else}
						{@render renderCardGrid()}
					{/if}
				</box>
			</box>
		</overlay>
	</window>
{/if}
