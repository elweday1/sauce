<script lang="ts">
	/**
	 * 1-to-1 Vicinae / Raycast-Compatible GTK 4 Launcher Overlay
	 * (`src/modules/launcher/LauncherOverlay.svelte`).
	 *
	 * Matches Vicinae's exact QML layout, proportions, and interaction model:
	 * - Compact / Mini Mode by default (`compact_mode.enabled = true`):
	 *   shows ONLY the sleek 60px floating search bar when at root with empty query;
	 *   expands to 770x480 as soon as you type, press Down, or open a view.
	 * - Zero clutter: no category tab bar, flush 60px SearchBar, 1px HorizontalLoadingBar,
	 *   38px single-line ListItemDelegate rows (26px frameless icon + inline title & subtitle
	 *   + clean right-aligned accessory text), and 40px flush Footer status bar.
	 * - Full Universal View IR navigation stack (`List` + split-pane `Detail`, `Grid`,
	 *   `Detail`, `Form`), `Ctrl+K` Action Panel Drawer, inline Toast, HUD, and ConfirmAlert.
	 */
	import { untrack } from 'svelte';
	import type { InputModeContract } from './deps.types.ts';
	import { clipboard, monitors, scheduleIdle } from '#sys/desktop';
	import { announce, focusTrap } from '#ui/a11y';
	import { isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import { createModalTransition, getA11yStore, MatIcon } from '#ui';
	import { resolveIRColor } from './icons.ts';
	import {
		buildGridRowRanges,
		collectActionPanelShortcuts,
		flattenActionPanel,
		formatShortcutLabel,
		type IRAction,
		type IRActionPanel,
		type IRActionSubmenu,
		type IRDropdown,
		type IRDropdownOption,
		type IRGridItem,
		type IRListItem,
		type IRListItemDetail,
		type IRListSection,
		type IRToast,
		type IRViewNode
	} from './ir.ts';
	import type { LauncherContract, SearchResult } from './types.ts';
	import { fuzzyScore, type LauncherSearchResult } from './unified.svelte.ts';
	import {
		closeLauncher,
		getLauncherContext,
		getLauncherController,
		getLauncherService,
		getLauncherState,
		LAUNCHER_TABS,
		setLauncherTab,
		subscribeLauncherState,
		type LauncherModuleConfig,
		type LauncherTabId
	} from './index.ts';
	import ActionPanelPopover from './views/ActionPanelPopover.svelte';
	import DetailView from './views/DetailView.svelte';
	import FormView from './views/FormView.svelte';
	import GridView from './views/GridView.svelte';
	import LauncherIcon from './views/LauncherIcon.svelte';

	interface RootSection {
		readonly id: string;
		readonly title: string;
		readonly items: LauncherSearchResult[];
	}

	let {
		monitor = null,
		ctx,
		config,
		launcher: launcherProp,
		inputMode: _inputMode = null
	}: {
		monitor?: any;
		ctx?: ModuleContext<LauncherModuleConfig>;
		config?: LauncherModuleConfig;
		launcher?: LauncherContract | null;
		inputMode?: InputModeContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getLauncherContext());
	const launcher = $derived(
		launcherProp ?? resolvedCtx?.useOptional<LauncherContract>('launcher') ?? getLauncherService() ?? null
	);
	const controller = $derived(getLauncherController());
	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));

	const vicinaeCfg = $derived(controller?.vicinaeSettings);
	let settingsRev = $state(0);

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		const off1 = c.on('host:setting-changed', () => {
			settingsRev++;
		});
		const off2 = c.on('host:config-applied', () => {
			settingsRev++;
		});
		const off3 = c.on('launcher:clear-search', () => {
			if (activeFrame) {
				viewSearchText = '';
				lastDispatchedSearchText = '';
				const v = activeView;
				if (v && (v.type === 'list' || v.type === 'grid') && v.filtering === false) {
					if (v.onSearchTextChange) {
						v.onSearchTextChange('');
					} else if (activeFrame.sessionId && v.onSearchTextChangeHandlerId) {
						controller?.extensionRuntime.sendEvent(
							activeFrame.sessionId,
							v.onSearchTextChangeHandlerId,
							['']
						);
					}
				}
			} else {
				query = '';
			}
			syncSearchEntry('');
		});
		return () => {
			off1();
			off2();
			off3();
		};
	});

	const liveCfg = $derived.by(() => {
		void settingsRev;
		return {
			...((resolvedCtx?.config as Record<string, unknown> | undefined) ?? {}),
			...((config as Record<string, unknown> | undefined) ?? {})
		};
	});

	const compactModeEnabled = $derived(
		typeof liveCfg.compactMode === 'boolean'
			? liveCfg.compactMode
			: vicinaeCfg?.launcher_window.compact_mode.enabled !== false
	);
	const showFooter = $derived(typeof liveCfg.showFooter === 'boolean' ? liveCfg.showFooter : false);
	const screenPosition = $derived<'center' | 'top' | 'bottom-left'>(
		overlayState.positionOverride ??
			(liveCfg.position === 'center'
				? 'center'
				: liveCfg.position === 'bottom-left'
					? 'bottom-left'
					: 'top')
	);
	const isStartMenu = $derived(screenPosition === 'bottom-left');
	const searchBarBottom = $derived(
		liveCfg.searchPosition === 'bottom'
			? true
			: liveCfg.searchPosition === 'top'
				? false
				: isStartMenu
	);

	const cornerDeckCfg = $derived.by(() => {
		void settingsRev;
		return resolvedCtx?.getActiveModules?.().find((m) => m.id === 'corner-deck')?.config as
			| { height?: number; marginBottom?: number; marginSide?: number }
			| undefined;
	});
	const startBtnSize = $derived(Number(cornerDeckCfg?.height ?? 46));
	const startInnerSize = $derived(Math.max(36, startBtnSize - 2));
	const startMarginLeft = $derived(Number(cornerDeckCfg?.marginSide ?? 16));
	const startMarginBottom = $derived(Number(cornerDeckCfg?.marginBottom ?? 0));

	// Native 2-stage GTK4 Revealer choreography for bottom-left start menu:
	// 1. Search bar slides purely rightward from the 46x46 button.
	// 2. Results body slides upward at full width (and collapses cleanly before shrinking on close).
	let startBarRevealed = $state(false);
	let startBodyMounted = $state(false);
	let startBodyRevealed = $state(false);
	let startScrimReady = $state(false);
	let closingFromExpanded = $state(false);
	let startChoreoTimer: ReturnType<typeof setTimeout> | null = null;
	let startScrimTimer: ReturnType<typeof setTimeout> | null = null;
	let startRevealFrameCancel: (() => void) | null = null;
	let deferredRefreshTimer: ReturnType<typeof setTimeout> | null = null;

	function clearStartScrimTimer() {
		if (startScrimTimer) {
			clearTimeout(startScrimTimer);
			startScrimTimer = null;
		}
	}

	function clearDeferredRefreshTimer() {
		if (deferredRefreshTimer) {
			clearTimeout(deferredRefreshTimer);
			deferredRefreshTimer = null;
		}
	}

	function clearStartChoreoTimer() {
		if (startRevealFrameCancel) {
			startRevealFrameCancel();
			startRevealFrameCancel = null;
		}
		if (startChoreoTimer) {
			clearTimeout(startChoreoTimer);
			startChoreoTimer = null;
		}
		clearStartScrimTimer();
	}
	const escapeBehavior = $derived<'close_window' | 'navigate_back'>(
		liveCfg.escapeBehavior === 'navigate_back'
			? 'navigate_back'
			: liveCfg.escapeBehavior === 'close_window'
				? 'close_window'
				: (vicinaeCfg?.escape_key_behavior ?? 'close_window')
	);
	const wrapNavigation = $derived(
		typeof liveCfg.wrapNavigation === 'boolean'
			? liveCfg.wrapNavigation
			: vicinaeCfg?.wrap_navigation !== false
	);

	const maxResults = $derived.by(() => {
		const raw = liveCfg.maxResults ?? liveCfg['max-results'];
		const n = Number(raw);
		return Number.isFinite(n) && n >= 1 ? Math.max(8, Math.round(n)) : 32;
	});

	const dialogWidth = $derived.by(() => {
		const cfgW = Number(liveCfg.width);
		const targetW =
			Number.isFinite(cfgW) && cfgW >= 400 ? Math.round(cfgW) : (vicinaeCfg?.launcher_window.width ?? 770);
		let monWidth = 1920;
		try {
			const geom = monitor?.get_geometry?.() ?? monitor?.geometry ?? monitors.primary?.geometry;
			if (geom && Number(geom.width) > 0) {
				monWidth = Number(geom.width);
			}
		} catch {
			// Fallback to desktop default
		}
		return Math.max(320, Math.min(targetW, monWidth - 32));
	});
	const startDialogWidth = $derived(Math.max(360, Math.round(dialogWidth * 0.8)));
	const activeDialogWidth = $derived(isStartMenu ? startDialogWidth : dialogWidth);

	const expandedHeight = $derived.by(() => {
		const cfgH = Number(liveCfg.height);
		return Number.isFinite(cfgH) && cfgH >= 280
			? Math.round(cfgH)
			: (vicinaeCfg?.launcher_window.height ?? 480);
	});

	let overlayState = $state(getLauncherState());
	let windowVisible = $state(false);
	let entered = $state(false);
	let closing = $state(false);
	let throttleTimer: ReturnType<typeof setTimeout> | null = null;
	let query = $state('');
	let viewSearchText = $state('');
	let expandedFromCompact = $state(false);
	let results = $state<LauncherSearchResult[]>([]);
	let selectedIndex = $state(0);
	let selectionSource = $state<'keyboard' | 'pointer'>('keyboard');
	let rootDetailVisible = $state(false);
	let stickyRootDetail = $state<IRListItemDetail | null>(null);
	let loading = $state(false);
	let actionPanelOpen = $state(false);
	let dropdownOpen = $state(false);
	let dropdownIndex = $state(0);
	let formValues = $state<Record<string, unknown>>({});
	let pendingArgsItem = $state<SearchResult | null>(null);
	let pendingArgs = $state<Record<string, string>>({});
	let dropdownValue = $state('');
	let queryGen = 0;
	let lastLoadMoreKey = '';

	let dialogWidget: any = null;
	let searchWidget: any = null;
	let activeScroller: any = null;
	let activeScrollContent: any = null;
	const rowWidgets = new Map<number, any>();

	function focusSearchWithoutSelecting() {
		if (!searchWidget) return;
		if (typeof searchWidget.grab_focus_without_selecting === 'function') {
			searchWidget.grab_focus_without_selecting();
			return;
		}
		searchWidget.grab_focus?.();
		searchWidget.set_position?.(-1);
	}
	let actionPopoverRef = $state<any>(null);
	let syncingEntryText = false;
	let initialSelectionEligible = false;
	let lastFrameId = 'root';
	let lastNotifiedSelectionKey = '';
	let lastPointerX: number | null = null;
	let lastPointerY: number | null = null;
	let keyboardNavActive = false;
	let pointerHoverAllowed = false;
	let rootSearchTimer: ReturnType<typeof setTimeout> | null = null;
	let pinRev = $state(0);
	const tabMemory = new Map<
		LauncherTabId,
		{ query: string; viewSearchText: string; selectedIndex: number }
	>();

	function switchLauncherTab(tabId: LauncherTabId): void {
		if (activeTab === tabId) return;
		tabMemory.set(activeTab, { query, viewSearchText, selectedIndex });
		setLauncherTab(tabId);
		const saved = tabMemory.get(tabId);
		untrack(() => {
			query = saved?.query ?? '';
			viewSearchText = saved?.viewSearchText ?? '';
			selectedIndex = saved?.selectedIndex ?? 0;
			expandedFromCompact = query.trim().length > 0;
			lastDispatchedSearchText = viewSearchText;
			syncSearchEntry(query);
		});
		selectionSource = 'keyboard';
		queueMicrotask(() => focusSearchWithoutSelecting());
	}

	function scheduleRootSearch(q: string, tabId: LauncherTabId = overlayState.tab): void {
		if (rootSearchTimer) {
			clearTimeout(rootSearchTimer);
			rootSearchTimer = null;
		}
		const delay = q.trim().length > 0 ? 24 : 0;
		rootSearchTimer = setTimeout(() => {
			rootSearchTimer = null;
			void runRootSearch(q, tabId);
		}, delay);
	}

	function dedupeKey(seen: Map<string, number>, raw: string): string {
		const count = seen.get(raw) ?? 0;
		seen.set(raw, count + 1);
		return count === 0 ? raw : `${raw}~${count}`;
	}

	function resetPointerGuard() {
		lastPointerX = null;
		lastPointerY = null;
		keyboardNavActive = false;
		pointerHoverAllowed = false;
	}

	function handleDialogPointerMove(e: { clientX?: number; clientY?: number }) {
		const x = Number(e?.clientX);
		const y = Number(e?.clientY);
		if (!Number.isFinite(x) || !Number.isFinite(y)) return;
		if (lastPointerX === null || lastPointerY === null) {
			lastPointerX = x;
			lastPointerY = y;
			return;
		}
		if (Math.hypot(x - lastPointerX, y - lastPointerY) > 2) {
			lastPointerX = x;
			lastPointerY = y;
			keyboardNavActive = false;
			pointerHoverAllowed = true;
		}
	}

	function handleRowPointerEnter(flatIdx: number, e: { clientX?: number; clientY?: number }) {
		handleDialogPointerMove(e);
		if (keyboardNavActive || !pointerHoverAllowed) return;
		selectionSource = 'pointer';
		selectedIndex = flatIdx;
	}

	function syncSearchEntry(nextText: string) {
		if (!searchWidget || typeof searchWidget.set_text !== 'function') return;
		const cur = typeof searchWidget.get_text === 'function' ? String(searchWidget.get_text() ?? '') : '';
		if (cur === nextText) return;
		syncingEntryText = true;
		try {
			searchWidget.set_text(nextText);
			searchWidget.set_position?.(-1);
		} finally {
			syncingEntryText = false;
		}
	}

	const isOpen = $derived(overlayState.open);
	const activeFrame = $derived(controller?.activeFrame ?? null);
	const activeView = $derived<IRViewNode | null>(activeFrame?.view ?? null);
	const activeTab = $derived<LauncherTabId>(overlayState.tab);
	const activeTabCategory = $derived(
		LAUNCHER_TABS.find((t) => t.id === activeTab)?.category
	);
	const activeToast = $derived(controller?.activeToast ?? null);
	const activeHud = $derived(controller?.activeHud ?? null);
	const activeAlert = $derived(controller?.activeAlert ?? null);

	/** Vicinae Compact / Mini Mode: at root with empty query and not manually expanded. */
	const isCompacted = $derived(
		compactModeEnabled &&
			!activeFrame &&
			query.trim().length === 0 &&
			!expandedFromCompact &&
			!pendingArgsItem &&
			!activeToast
	);
	const showExpandedBody = $derived(isStartMenu ? startBodyRevealed : !isCompacted);

	$effect(() => {
		if (!isStartMenu || !isOpen || !startBarRevealed) return;
		const compacted = isCompacted;
		untrack(() => {
			if (!compacted) {
				if (startChoreoTimer && !startBodyMounted) return;
				clearStartChoreoTimer();
				if (!startBodyMounted) {
					startBodyMounted = true;
					queueMicrotask(() => {
						if (isOpen && !isCompacted) startBodyRevealed = true;
					});
				} else {
					startBodyRevealed = true;
				}
			} else {
				startBodyRevealed = false;
				if (startBodyMounted && !startChoreoTimer) {
					startChoreoTimer = setTimeout(() => {
						startChoreoTimer = null;
						if (isCompacted) startBodyMounted = false;
					}, scaleDuration(130));
				}
			}
		});
	});

	const activeAssetDir = $derived(activeFrame?.assetDir);

	const matchesActiveTab = (item: LauncherSearchResult): boolean =>
		!activeTabCategory || item.category === activeTabCategory;

	// Build Vicinae-style Root Search Sections: Pinned/Recent/Favorites/Suggestions
	const rootSections = $derived.by<RootSection[]>(() => {
		void pinRev;
		if (activeFrame || isCompacted) return [];
		const q = query.trim();
		const allowed = (controller
			? results.filter((r) => controller.isResultAllowedBySettings(r))
			: results
		).filter(matchesActiveTab);

		const sections: RootSection[] = [];

		if (!q) {
			const seen = new Set<string>();
			const pinnedRaw = (launcher?.getPinnedItems?.() ?? []) as LauncherSearchResult[];
			const pinned = pinnedRaw
				.filter((r) => matchesActiveTab(r) && !seen.has(r.id))
				.slice(0, 8);
			for (const p of pinned) seen.add(p.id);
			if (pinned.length > 0) {
				sections.push({ id: 'sec-pinned', title: 'Pinned', items: pinned });
			}

			const recentRaw = (launcher?.getRecentResults?.() ?? []) as LauncherSearchResult[];
			const recent = recentRaw
				.filter(
					(r) =>
						matchesActiveTab(r) &&
						!seen.has(r.id) &&
						(!controller || controller.isResultAllowedBySettings(r))
				)
				.slice(0, 8);
			for (const r of recent) seen.add(r.id);
			if (recent.length > 0) {
				sections.push({ id: 'sec-recent', title: 'Recently Used', items: recent });
			}

			const favs = ((controller?.getFavoriteItems() ?? []) as LauncherSearchResult[]).filter(
				(r) => matchesActiveTab(r) && !seen.has(r.id)
			);
			for (const f of favs) seen.add(f.id);
			if (favs.length > 0) {
				sections.push({ id: 'sec-favorites', title: 'Favorites', items: favs });
			}
			const suggestions = allowed.filter((r) => !seen.has(r.id)).slice(0, 14);
			if (suggestions.length > 0) {
				sections.push({ id: 'sec-suggestions', title: 'Suggestions', items: suggestions });
			}
			return sections;
		}

		if (allowed.length > 0) {
			const sectionTitle =
				activeTab === 'all'
					? 'Results'
					: LAUNCHER_TABS.find((t) => t.id === activeTab)?.label ?? 'Results';
			sections.push({ id: 'sec-results', title: sectionTitle, items: allowed });
		}

		const fallbacks = ((controller?.getFallbackItems(q) ?? []) as LauncherSearchResult[]).filter(
			matchesActiveTab
		);
		if (fallbacks.length > 0) {
			sections.push({ id: 'sec-fallbacks', title: 'Fallbacks', items: fallbacks });
		}

		return sections;
	});

	const keyedRootSections = $derived.by(() => {
		const seenSec = new Map<string, number>();
		const seenItem = new Map<string, number>();
		const out: Array<{
			key: string;
			title: string;
			items: Array<{ key: string; item: LauncherSearchResult; flatIdx: number }>;
		}> = [];
		let flatIdx = 0;
		for (const sec of rootSections) {
			const secKey = dedupeKey(seenSec, sec.id);
			const items: Array<{ key: string; item: LauncherSearchResult; flatIdx: number }> = [];
			for (const item of sec.items) {
				items.push({
					key: dedupeKey(seenItem, `${secKey}:${item.id}`),
					item,
					flatIdx: flatIdx++
				});
			}
			out.push({ key: secKey, title: sec.title, items });
		}
		return out;
	});

	const flatRootItems = $derived.by<LauncherSearchResult[]>(() =>
		rootSections.flatMap((s) => s.items)
	);

	// Filter IRListView sections locally when `filtering !== false`
	const filteredListSections = $derived.by<IRListSection[]>(() => {
		if (!activeView || activeView.type !== 'list') return [];
		const q = viewSearchText.trim();
		const shouldFilter = activeView.filtering !== false && q.length > 0;
		if (!shouldFilter) return [...activeView.sections];

		const out: IRListSection[] = [];
		for (const sec of activeView.sections) {
			const matched = sec.items.filter((item) => {
				const hay = `${item.title} ${item.subtitle ?? ''} ${(item.keywords ?? []).join(' ')}`;
				return fuzzyScore(q, hay) > 0;
			});
			if (matched.length > 0) {
				out.push({ ...sec, items: matched });
			}
		}
		return out;
	});

	const keyedListSections = $derived.by(() => {
		const seenSec = new Map<string, number>();
		const seenItem = new Map<string, number>();
		const out: Array<{
			key: string;
			title?: string;
			subtitle?: string;
			items: Array<{ key: string; item: IRListItem; flatIdx: number }>;
		}> = [];
		let flatIdx = 0;
		for (const sec of filteredListSections) {
			const secKey = dedupeKey(seenSec, sec.id);
			const items: Array<{ key: string; item: IRListItem; flatIdx: number }> = [];
			for (const item of sec.items) {
				items.push({
					key: dedupeKey(seenItem, `${secKey}:${item.id}`),
					item,
					flatIdx: flatIdx++
				});
			}
			out.push({ key: secKey, title: sec.title, subtitle: sec.subtitle, items });
		}
		return out;
	});

	const flatListItems = $derived.by<IRListItem[]>(() =>
		filteredListSections.flatMap((s) => [...s.items])
	);

	const flatGridItems = $derived.by<IRGridItem[]>(() => {
		if (!activeView || activeView.type !== 'grid') return [];
		const q = viewSearchText.trim();
		const shouldFilter = activeView.filtering !== false && q.length > 0;
		const all = activeView.sections.flatMap((s) => [...s.items]);
		if (!shouldFilter) return all;
		return all.filter((it) => {
			const hay = `${it.title ?? ''} ${it.subtitle ?? ''} ${(it.keywords ?? []).join(' ')}`;
			return fuzzyScore(q, hay) > 0;
		});
	});

	const filteredGridView = $derived.by(() => {
		if (!activeView || activeView.type !== 'grid') return null;
		const q = viewSearchText.trim();
		if (activeView.filtering === false || !q) return activeView;
		return {
			...activeView,
			sections: activeView.sections
				.map((s) => ({
					...s,
					items: s.items.filter((it) => {
						const hay = `${it.title ?? ''} ${it.subtitle ?? ''} ${(it.keywords ?? []).join(' ')}`;
						return fuzzyScore(q, hay) > 0;
					})
				}))
				.filter((s) => s.items.length > 0)
		};
	});

	const selectedListItem = $derived<IRListItem | null>(
		activeView?.type === 'list' ? (flatListItems[selectedIndex] ?? null) : null
	);

	const selectedGridItem = $derived<IRGridItem | null>(
		activeView?.type === 'grid' ? (flatGridItems[selectedIndex] ?? null) : null
	);

	const selectedRootItem = $derived<LauncherSearchResult | null>(
		!activeFrame ? (flatRootItems[selectedIndex] ?? null) : null
	);
	$effect(() => {
		if (activeFrame || isCompacted) {
			rootDetailVisible = false;
			stickyRootDetail = null;
			return;
		}
		if (selectionSource === 'pointer') return;
		const det = selectedRootItem?.detail ?? null;
		rootDetailVisible = Boolean(det);
		stickyRootDetail = det;
	});
	const showRootDetail = $derived(!activeFrame && !isCompacted && rootDetailVisible);
	const activeRootDetail = $derived(
		selectionSource === 'pointer'
			? (stickyRootDetail ?? selectedRootItem?.detail ?? null)
			: (selectedRootItem?.detail ?? null)
	);

	async function runPanelAction(act: IRAction) {
		if (!controller) return;
		await controller.executeAction(act, {
			formValues,
			sessionId: activeFrame?.sessionId
		});
		if (isOpen && !activeFrame && !isCompacted) {
			void runRootSearch(query);
		}
	}

	function runToastAction(action: IRToast['primaryAction'] | undefined) {
		if (!action) return;
		const sid = activeToast?.sessionId ?? activeFrame?.sessionId;
		if (action.handlerId && sid) {
			controller?.extensionRuntime.sendEvent(sid, action.handlerId, []);
		} else if (typeof action.onAction === 'function') {
			try {
				void action.onAction();
			} catch {
				// ignore toast action errors
			}
		}
		controller?.dismissToast();
	}

	const currentActionPanel = $derived.by<IRActionPanel | undefined>(() => {
		if (activeView?.type === 'list') {
			return selectedListItem?.actions ?? activeView.actions;
		}
		if (activeView?.type === 'grid') {
			return selectedGridItem?.actions ?? activeView.actions;
		}
		if (activeView?.type === 'detail' || activeView?.type === 'form') {
			return activeView.actions;
		}
		if (selectedRootItem) {
			if (selectedRootItem.actionPanel) return selectedRootItem.actionPanel;
			const items: IRAction[] = [
				{
					kind: 'action',
					id: 'primary-open',
					title:
						selectedRootItem.category === 'app'
							? 'Open Application'
							: selectedRootItem.category === 'extension'
								? 'Open Command'
								: 'Open',
					icon: 'Play',
					onAction: () => {
						void activateRootItem(selectedRootItem);
					}
				}
			];
			if (selectedRootItem.actions) {
				for (const da of selectedRootItem.actions) {
					items.push({
						kind: 'action',
						id: `desktop-${da.id}`,
						title: da.label,
						icon: 'ArrowRight',
						onAction: () => {
							closeLauncher();
							void da.activate();
						}
					});
				}
			}
			if (selectedRootItem.copyValue || selectedRootItem.title) {
				items.push({
					kind: 'action',
					id: 'copy-title',
					title: selectedRootItem.copyValue ? 'Copy Value' : 'Copy Title',
					icon: 'CopyClipboard',
					shortcut: { modifiers: ['ctrl'], key: 'c' },
					onAction: () => {
						clipboard.writeText(selectedRootItem.copyValue ?? selectedRootItem.title);
						controller?.showHud('Copied to Clipboard');
					}
				});
			}
			if (launcher?.togglePin) {
				const pinned = launcher.isPinned?.(selectedRootItem.id) ?? false;
				items.push({
					kind: 'action',
					id: 'toggle-pin',
					title: pinned ? 'Unpin Result' : 'Pin Result',
					icon: pinned ? 'PinOff' : 'Pin',
					shortcut: { modifiers: ['ctrl', 'shift'], key: 'p' },
					onAction: () => {
						launcher?.togglePin?.(selectedRootItem.id);
						pinRev += 1;
						controller?.showHud(pinned ? 'Unpinned Result' : 'Pinned Result');
					}
				});
			}
			return { title: selectedRootItem.title, items };
		}
		return undefined;
	});

	const flatActions = $derived(flattenActionPanel(currentActionPanel));
	const shortcutEntries = $derived(collectActionPanelShortcuts(currentActionPanel));
	const primaryAction = $derived<IRAction | null>(flatActions[0] ?? null);
	const hasMultipleActions = $derived(flatActions.length > 1);

	const searchBarAccessory = $derived<IRDropdown | undefined>(
		activeView && (activeView.type === 'list' || activeView.type === 'grid')
			? activeView.searchBarAccessory
			: undefined
	);

	const flatDropdownOptions = $derived.by<IRDropdownOption[]>(() => {
		if (!searchBarAccessory) return [];
		const out: IRDropdownOption[] = [];
		for (const item of searchBarAccessory.items) {
			if ('items' in item) out.push(...item.items);
			else out.push(item);
		}
		return out;
	});

	$effect(() => {
		const unsub = subscribeLauncherState((next) => {
			overlayState = next;
		});
		return unsub;
	});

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
			enterDurationMs: 185,
			exitDurationMs: 165,
			blurFadeMs: 125,
			getSkipAlphaFade: () => isStartMenu,
			getExitDurationMs: () => (isStartMenu ? (closingFromExpanded ? 290 : 185) : 165),
			spring: {
				fromY: 16,
				exitY: 10,
				// In bottom-left start-menu mode, disable vertical slide/scale so native slide-right owns the motion cleanly.
				getMorphFrom: () => (isStartMenu ? { scaleX: 1, scaleY: 1, originX: 0, originY: 0 } : null),
				enterDurationSec: 0.24,
				enterBounce: 0.14,
				exitDurationSec: 0.15
			},
			onEntered: () => {
				if (isStartMenu) {
					resolvedCtx?.emit('launcher:surface', { visible: true });
					if (isReducedMotion()) {
						startBarRevealed = true;
						startScrimReady = true;
						if (!isCompacted) {
							startBodyMounted = true;
							startBodyRevealed = true;
						}
					} else {
						if (startRevealFrameCancel) {
							startRevealFrameCancel();
							startRevealFrameCancel = null;
						}
						// Prime 3 swapchain frames while sitting pixel-identical over the 46x46 button
						// so Mesa buffers are warm before the rightward GtkRevealer clock begins.
						let primed = 0;
						startRevealFrameCancel = onFrame(dialogWidget ?? null, () => {
							if (!isOpen) {
								startRevealFrameCancel = null;
								return false;
							}
							primed += 1;
							if (primed < 3) {
								dialogWidget?.queue_draw?.();
								return true;
							}
							startRevealFrameCancel = null;
							startBarRevealed = true;
							clearStartChoreoTimer();
							startScrimTimer = setTimeout(() => {
								startScrimTimer = null;
								if (isOpen && isStartMenu) startScrimReady = true;
							}, scaleDuration(240));
							if (!isCompacted) {
								startChoreoTimer = setTimeout(() => {
									startChoreoTimer = null;
									if (isOpen && !isCompacted) {
										startBodyMounted = true;
										queueMicrotask(() => {
											if (isOpen && !isCompacted) startBodyRevealed = true;
										});
									}
								}, scaleDuration(110));
							}
							return false;
						});
					}
				}
				searchWidget?.grab_focus?.();
				if (
					initialSelectionEligible &&
					!activeFrame &&
					query &&
					query === (overlayState.initialQuery ?? '')
				) {
					searchWidget?.select_region?.(0, -1);
				}
				if (dialogWidget) {
					scheduleIdle(() => {
						if (isOpen && dialogWidget) announce(dialogWidget, 'Launcher opened', 'medium');
					});
				}
			},
			onHidden: () => {
				clearStartChoreoTimer();
				clearStartScrimTimer();
				clearDeferredRefreshTimer();
				resolvedCtx?.emit('launcher:surface', { visible: false });
				startBarRevealed = false;
				startBodyRevealed = false;
				startBodyMounted = false;
				startScrimReady = false;
				closingFromExpanded = false;
				results = [];
				expandedFromCompact = false;
				initialSelectionEligible = false;
			}
		}
	);

	let lastOpenSeq = -1;
	let lastOpenState = false;
	$effect(() => {
		const open = isOpen;
		const seq = overlayState.openSeq;
		if (open) {
			if (seq === lastOpenSeq && lastOpenState) return;
			lastOpenSeq = seq;
			lastOpenState = true;
		} else {
			if (!lastOpenState) return;
			lastOpenState = false;
		}
		untrack(() => {
			if (open) {
				tabMemory.clear();
				clearDeferredRefreshTimer();
				deferredRefreshTimer = setTimeout(() => {
					deferredRefreshTimer = null;
					if (isOpen) {
						scheduleIdle(() => {
							if (isOpen) controller?.refreshAll();
						});
					}
				}, isStartMenu ? scaleDuration(260) : scaleDuration(200));
				const initialQuery = overlayState.initialQuery ?? '';
				query = initialQuery;
				viewSearchText = '';
				expandedFromCompact = Boolean(initialQuery);
				initialSelectionEligible = Boolean(overlayState.selectAll && initialQuery);
				selectionSource = 'keyboard';
				selectedIndex = 0;
				resetPointerGuard();
				actionPanelOpen = false;
				dropdownOpen = false;
				pendingArgsItem = null;
				pendingArgs = {};
				syncSearchEntry(initialQuery);
				clearStartChoreoTimer();
				closingFromExpanded = false;
				if (isStartMenu && !windowVisible) {
					startBarRevealed = false;
					startBodyRevealed = false;
					startBodyMounted = false;
					startScrimReady = false;
				}
				modalTransition.syncOpen(true);
				// Focus search entry immediately so keystrokes typed during the entrance glide are never lost
				queueMicrotask(() => {
					syncSearchEntry(query);
					searchWidget?.grab_focus?.();
					if (
						initialSelectionEligible &&
						!activeFrame &&
						query &&
						query === (overlayState.initialQuery ?? '')
					) {
						searchWidget?.select_region?.(0, -1);
					}
				});
			} else {
				queryGen++;
				initialSelectionEligible = false;
				if (rootSearchTimer) {
					clearTimeout(rootSearchTimer);
					rootSearchTimer = null;
				}
				if (throttleTimer) {
					clearTimeout(throttleTimer);
					throttleTimer = null;
				}
				actionPanelOpen = false;
				dropdownOpen = false;
				pendingArgsItem = null;
				resetPointerGuard();
				if (!windowVisible) {
					results = [];
					expandedFromCompact = false;
				}
				clearStartChoreoTimer();
				clearStartScrimTimer();
				clearDeferredRefreshTimer();
				startScrimReady = false;
				if (isStartMenu && windowVisible) {
					const wasExpanded = startBodyMounted || startBodyRevealed || !isCompacted;
					closingFromExpanded = wasExpanded;
					if (wasExpanded) {
						startBodyRevealed = false;
						startChoreoTimer = setTimeout(() => {
							startChoreoTimer = null;
							startBodyMounted = false;
							startBarRevealed = false;
						}, scaleDuration(105));
					} else {
						startBodyMounted = false;
						startBarRevealed = false;
					}
				}
				modalTransition.syncOpen(false);
			}
		});
	});

	$effect(() => {
		return () => {
			if (rootSearchTimer) {
				clearTimeout(rootSearchTimer);
				rootSearchTimer = null;
			}
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
			clearStartChoreoTimer();
			clearStartScrimTimer();
			clearDeferredRefreshTimer();
			resolvedCtx?.emit('launcher:surface', { visible: false });
			modalTransition.dispose();
		};
	});

	let lastDispatchedSearchText = '';
	let lastNonEmptyInputAt = 0;

	// Sync programmatic searchText updates from extensions (e.g. clicking a !bang suggestion
	// or async URL prefill) without echoing back text the user just typed.
	$effect(() => {
		if (!activeFrame || !activeView) return;
		if (activeView.type !== 'list' && activeView.type !== 'grid') return;
		const extText = activeView.searchText;
		if (extText === undefined) return;
		if (extText === lastDispatchedSearchText || extText === viewSearchText) return;
		untrack(() => {
			viewSearchText = extText;
			lastDispatchedSearchText = extText;
			queueMicrotask(() => {
				syncSearchEntry(extText);
				focusSearchWithoutSelecting();
			});
		});
	});

	// Always keep selectedIndex clamped when result count shrinks (e.g. while filtering or switching List <-> Grid).
	$effect(() => {
		const count = getItemCount();
		if (count === 0) {
			if (selectedIndex !== 0) selectedIndex = 0;
		} else if (selectedIndex >= count) {
			selectedIndex = count - 1;
		} else if (selectedIndex < 0) {
			selectedIndex = 0;
		}
	});

	// Reset state when the active frame ID OR extension subview depth changes — NEVER on same-depth re-renders!
	$effect(() => {
		const frameId = activeFrame ? `${activeFrame.id}:${activeFrame.depth ?? 0}` : 'root';
		if (frameId === lastFrameId) return;
		lastFrameId = frameId;
		untrack(() => {
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
			selectionSource = 'keyboard';
			selectedIndex = 0;
			lastNonEmptyInputAt = Date.now();
			resetPointerGuard();
			actionPanelOpen = false;
			dropdownOpen = false;
			dropdownIndex = 0;
			dropdownValue = '';
			lastNotifiedSelectionKey = '';
			lastLoadMoreKey = '';
			if (activeFrame) {
				const initialSearch =
					activeView && (activeView.type === 'list' || activeView.type === 'grid')
						? (activeView.searchText ?? '')
						: '';
				viewSearchText = initialSearch;
				lastDispatchedSearchText = initialSearch;
				formValues = {};
				queueMicrotask(() => {
					syncSearchEntry(initialSearch);
					focusSearchWithoutSelecting();
				});
			} else {
				lastDispatchedSearchText = '';
				queueMicrotask(() => {
					syncSearchEntry(query);
					focusSearchWithoutSelecting();
				});
			}
		});
	});

	// Close orphaned popovers when a view switches type in-place (e.g. List <-> Grid on "!yt cats").
	let lastActiveViewType = '';
	$effect(() => {
		const curType = activeView?.type ?? 'root';
		if (curType === lastActiveViewType) return;
		const hadPrev = lastActiveViewType !== '';
		lastActiveViewType = curType;
		if (!hadPrev) return;
		untrack(() => {
			actionPanelOpen = false;
			dropdownOpen = false;
			selectedIndex = 0;
		});
	});

	$effect(() => {
		if (!isOpen || activeFrame) return;
		if (isCompacted) {
			results = [];
			return;
		}
		const currentQuery = query;
		const tab = activeTab;
		// When opening directly in expanded (non-compact) mode with an empty query, yield 1 idle tick
		// so the modal entrance glide paints Frame 1 smoothly before running the full provider query.
		if (!entered && currentQuery.trim().length === 0 && !isReducedMotion()) {
			let cancelled = false;
			const cancelIdle = scheduleIdle(() => {
				if (cancelled || !isOpen || activeFrame || isCompacted) return;
				scheduleRootSearch(currentQuery, tab);
			});
			return () => {
				cancelled = true;
				cancelIdle();
			};
		}
		scheduleRootSearch(currentQuery, tab);
		return () => {
			if (rootSearchTimer) {
				clearTimeout(rootSearchTimer);
				rootSearchTimer = null;
			}
		};
	});

	// Re-query root results immediately when the extension catalog changes while launcher is open
	$effect(() => {
		const rev = controller?.extensionsRevision ?? 0;
		if (!rev || !isOpen || activeFrame || isCompacted) return;
		untrack(() => {
			scheduleRootSearch(query, activeTab);
		});
	});

	// Announce result count / empty state for assistive technologies
	let lastAnnouncedResultKey = '';
	$effect(() => {
		if (!isOpen) return;
		const count = activeFrame ? getItemCount() : flatRootItems.length;
		const viewKey = activeFrame
			? `frame:${activeFrame.id}:${count}`
			: `root:${activeTab}:${count}:${loading ? 'loading' : 'ready'}`;
		if (viewKey === lastAnnouncedResultKey) return;
		lastAnnouncedResultKey = viewKey;
		if (!dialogWidget || activeFrame && loading) return;
		const target = dialogWidget;
		const label = activeFrame ? activeFrame.title : activeTab === 'all' ? 'launcher' : activeTab;
		const message = count === 0 ? `No ${label} results` : `${count} ${label} results`;
		queueMicrotask(() => {
			if (dialogWidget === target) announce(target, message, 'medium');
		});
	});

	let lastAnnouncedSelectionKey = '';
	$effect(() => {
		if (!isOpen || selectionSource !== 'keyboard') return;
		const item =
			activeView?.type === 'list'
				? selectedListItem
				: activeView?.type === 'grid'
					? selectedGridItem
					: !activeFrame
						? selectedRootItem
						: null;
		if (!item) return;
		const key = `${activeFrame?.id ?? 'root'}:${item.id}`;
		if (key === lastAnnouncedSelectionKey) return;
		lastAnnouncedSelectionKey = key;
		const target = dialogWidget;
		if (!target) return;
		queueMicrotask(() => {
			if (dialogWidget === target) announce(target, String(item.title ?? 'Selected'), 'medium');
		});
	});

	// Notify extension host of selection changes ONLY when the selected item ID actually changes
	// and is non-null (matching @vicinae/api contract: do not fire when transitioning to no selection).
	$effect(() => {
		const sid = activeFrame?.sessionId;
		if (!activeView) return;
		let handlerId: string | undefined;
		let localCb: ((id: string | null) => void) | undefined;
		let itemId: string | null = null;
		if (activeView.type === 'list') {
			handlerId = activeView.onSelectionChangeHandlerId;
			localCb = activeView.onSelectionChange;
			itemId = selectedListItem?.id ?? null;
		} else if (activeView.type === 'grid') {
			handlerId = activeView.onSelectionChangeHandlerId;
			localCb = activeView.onSelectionChange;
			itemId = selectedGridItem?.id ?? null;
		}
		if ((!handlerId || !sid) && !localCb) return;
		if (itemId === null) return;
		const key = `${sid ?? 'local'}:${itemId}`;
		if (key === lastNotifiedSelectionKey) return;
		lastNotifiedSelectionKey = key;
		untrack(() => {
			if (localCb) localCb(itemId);
			else if (sid && handlerId) {
				controller?.extensionRuntime.sendEvent(sid, handlerId, [itemId]);
			}
		});
	});

	async function runRootSearch(q: string, tabId: LauncherTabId = overlayState.tab) {
		if (!launcher || !isOpen) {
			results = [];
			return;
		}
		const gen = ++queryGen;
		const category = LAUNCHER_TABS.find((t) => t.id === tabId)?.category;
		loading = true;
		let hasLocal = false;

		const applyBatch = (list: SearchResult[], isFinal: boolean) => {
			if (gen !== queryGen || !isOpen) return;
			const sliced = list.slice(0, maxResults) as LauncherSearchResult[];
			const prevId = hasLocal ? flatRootItems[selectedIndex]?.id : undefined;
			results = sliced;
			if (prevId) {
				const kept = flatRootItems.findIndex((r) => r.id === prevId);
				selectedIndex = kept >= 0 ? kept : Math.min(selectedIndex, Math.max(0, flatRootItems.length - 1));
			} else {
				selectedIndex = 0;
			}
			hasLocal = true;
			if (isFinal) loading = false;
		};

		try {
			let sawFinal = false;
			const list = await launcher.query(q, category, (batch, complete) => {
				if (complete) sawFinal = true;
				applyBatch(batch, complete);
			});
			if (!sawFinal) applyBatch(list, true);
		} catch {
			if (gen === queryGen && !hasLocal) results = [];
		} finally {
			if (gen === queryGen) loading = false;
		}
	}

	function getItemCount(): number {
		if (!activeFrame) return flatRootItems.length;
		if (activeView?.type === 'list') return flatListItems.length;
		if (activeView?.type === 'grid') return flatGridItems.length;
		return 0;
	}

	function scrollSelectedIntoView(idx: number) {
		if (!activeScroller) return;
		try {
			const adj = activeScroller.get_vadjustment?.();
			if (!adj) return;
			const pageSize = Number(adj.get_page_size?.() ?? 0);
			const upper = Number(adj.get_upper?.() ?? 0);
			const lower = Number(adj.get_lower?.() ?? 0);
			const cur = Number(adj.get_value?.() ?? 0);
			if (pageSize <= 0 || upper <= pageSize) return;
			if (idx <= 0) {
				adj.set_value(lower);
				return;
			}
			const count = getItemCount();
			if (idx >= count - 1) {
				adj.set_value(Math.max(lower, upper - pageSize));
				return;
			}

			let top: number | null = null;
			let bottom: number | null = null;
			const rowWidget = rowWidgets.get(idx);
			if (rowWidget && activeScrollContent && typeof rowWidget.compute_bounds === 'function') {
				const res = rowWidget.compute_bounds(activeScrollContent);
				const ok = Array.isArray(res) ? res[0] : Boolean(res);
				const bounds = Array.isArray(res) ? res[1] : null;
				if (ok && bounds && typeof bounds.get_y === 'function' && typeof bounds.get_height === 'function') {
					top = Number(bounds.get_y());
					bottom = top + Number(bounds.get_height());
				}
			}

			if (top === null || bottom === null || !Number.isFinite(top) || !Number.isFinite(bottom)) {
				const ratio = idx / Math.max(1, count - 1);
				top = lower + ratio * Math.max(0, upper - 44);
				bottom = top + 44;
			}

			const pad = 12;
			if (top - pad < cur) {
				adj.set_value(Math.max(lower, top - pad));
			} else if (bottom + pad > cur + pageSize) {
				adj.set_value(Math.min(upper - pageSize, bottom + pad - pageSize));
			}
		} catch {
			// ignore headless
		}
	}

	function moveSelection(delta: number) {
		const count = getItemCount();
		if (count === 0) return;
		selectionSource = 'keyboard';
		keyboardNavActive = true;
		pointerHoverAllowed = false;
		if (wrapNavigation) {
			selectedIndex = (selectedIndex + delta + count) % count;
		} else {
			selectedIndex = Math.max(0, Math.min(count - 1, selectedIndex + delta));
		}
		const idx = selectedIndex;
		queueMicrotask(() => scrollSelectedIntoView(idx));

		// Trigger Raycast List/Grid pagination when nearing the bottom
		if (
			activeFrame?.sessionId &&
			activeView &&
			(activeView.type === 'list' || activeView.type === 'grid') &&
			!activeView.isLoading &&
			activeView.pagination?.hasMore &&
			activeView.pagination.onLoadMoreHandlerId &&
			idx >= count - 3
		) {
			const loadMoreKey = `${activeFrame.sessionId}:${count}`;
			if (loadMoreKey !== lastLoadMoreKey) {
				lastLoadMoreKey = loadMoreKey;
				controller?.extensionRuntime.sendEvent(
					activeFrame.sessionId,
					activeView.pagination.onLoadMoreHandlerId,
					[]
				);
			}
		}
	}

	let lastActivationAt = 0;

	async function activateRootItem(item: SearchResult | null | undefined) {
		if (!item || !controller) return;
		const now = Date.now();
		if (now - lastActivationAt < 180) return;
		lastActivationAt = now;
		if (item.arguments && item.arguments.length > 0 && pendingArgsItem?.id !== item.id) {
			const requiredMissing = item.arguments.some((a) => a.required !== false);
			if (requiredMissing) {
				lastActivationAt = 0;
				pendingArgsItem = item;
				pendingArgs = {};
				return;
			}
		}
		const argsToPass = pendingArgsItem?.id === item.id ? { ...pendingArgs } : undefined;
		pendingArgsItem = null;
		pendingArgs = {};
		try {
			await controller.openResult(item, argsToPass);
		} catch (err) {
			lastActivationAt = 0;
			controller.showToast({
				id: `launch-err-${Date.now()}`,
				style: 'failure',
				title: `Could not open ${item.title}`,
				message: err instanceof Error ? err.message : String(err)
			});
		}
	}

	async function triggerPrimaryAction() {
		if (pendingArgsItem) {
			await activateRootItem(pendingArgsItem);
			return;
		}
		if (!activeFrame) {
			if (isCompacted) {
				expandedFromCompact = true;
				return;
			}
			await activateRootItem(selectedRootItem);
			return;
		}
		if (primaryAction && controller) {
			await controller.executeAction(primaryAction, {
				formValues,
				sessionId: activeFrame.sessionId
			});
		}
	}

	function handleSearchInput(val: string) {
		if (syncingEntryText) return;
		if (!activeFrame) {
			initialSelectionEligible = false;
			query = val;
			if (val.trim().length === 0) {
				expandedFromCompact = false;
			}
			selectionSource = 'keyboard';
			pointerHoverAllowed = false;
			selectedIndex = 0;
			return;
		}
		if (val.length > 0) lastNonEmptyInputAt = Date.now();
		viewSearchText = val;
		lastDispatchedSearchText = val;
		selectionSource = 'keyboard';
		pointerHoverAllowed = false;
		selectedIndex = 0;
		if (activeView && (activeView.type === 'list' || activeView.type === 'grid')) {
			const dispatchSearch = () => {
				if (activeView.onSearchTextChange) {
					activeView.onSearchTextChange(val);
				} else if (activeFrame.sessionId && activeView.onSearchTextChangeHandlerId) {
					controller?.extensionRuntime.sendEvent(
						activeFrame.sessionId,
						activeView.onSearchTextChangeHandlerId,
						[val]
					);
				}
			};
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
			if (activeView.throttle) {
				throttleTimer = setTimeout(() => {
					throttleTimer = null;
					dispatchSearch();
				}, 180);
			} else {
				dispatchSearch();
			}
		}
	}

	function formatAccessoryDate(d: string | Date): string {
		const ts = d instanceof Date ? d.getTime() : Date.parse(String(d));
		if (!Number.isFinite(ts)) return String(d);
		const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
		if (diffSec < 60) return 'now';
		if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
		if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
		return `${Math.floor(diffSec / 86400)}d`;
	}

	interface LauncherKeyEvent {
		readonly key: string;
		readonly ctrlKey: boolean;
		readonly shiftKey: boolean;
		readonly altKey: boolean;
		readonly metaKey: boolean;
		preventDefault(): void;
	}

	function isEnterKey(key: string): boolean {
		return key === 'Enter' || key === 'Return' || key === 'KP_Enter';
	}

	function matchActionShortcut(action: IRAction | IRActionSubmenu, e: LauncherKeyEvent): boolean {
		const sc = action.shortcut;
		if (!sc || !sc.key) return false;

		const mods = sc.modifiers ?? [];
		const wantCtrl = mods.includes('ctrl') || mods.includes('cmd');
		const wantShift = mods.includes('shift');
		const wantAlt = mods.includes('alt') || mods.includes('opt');
		const wantSuper = mods.includes('super');

		if (
			e.ctrlKey !== wantCtrl ||
			e.shiftKey !== wantShift ||
			e.altKey !== wantAlt ||
			e.metaKey !== wantSuper
		) {
			return false;
		}
		const key = e.key;
		const target = sc.key.toLowerCase();
		const shiftOnlyAllowed =
			wantShift &&
			(target === 'return' || target === 'enter' || target === 'tab' || target.startsWith('arrow'));
		if (!wantCtrl && !wantAlt && !wantSuper && !shiftOnlyAllowed) return false;
		if (target === 'return' || target === 'enter') {
			return isEnterKey(key);
		}
		if (target === 'space' || target === ' ') {
			return key === ' ' || key === 'space' || key === 'Space';
		}
		if (target === 'deleteforward' || target === 'delete') {
			return key === 'Delete' || key === 'KP_Delete';
		}
		if (target === 'arrowup' || target === 'up') return key === 'ArrowUp';
		if (target === 'arrowdown' || target === 'down') return key === 'ArrowDown';
		if (target === 'arrowleft' || target === 'left') return key === 'ArrowLeft';
		if (target === 'arrowright' || target === 'right') return key === 'ArrowRight';
		if (target === 'period' || target === '.') {
			return key === '.' || key === '>' || key === 'period' || key === 'greater';
		}
		if (target === 'comma' || target === ',') {
			return key === ',' || key === '<' || key === 'comma' || key === 'less';
		}
		return key.toLowerCase() === target;
	}

	function handleDropdownSelect(val: string) {
		dropdownValue = val;
		if (searchBarAccessory?.onChange) {
			searchBarAccessory.onChange(val);
		} else if (searchBarAccessory?.handlerId && activeFrame?.sessionId) {
			controller?.extensionRuntime.sendEvent(
				activeFrame.sessionId,
				searchBarAccessory.handlerId,
				[val]
			);
		}
	}

	function moveGridVertical(direction: 1 | -1) {
		const view = filteredGridView;
		if (!view) return;
		const rows = buildGridRowRanges(view);
		if (rows.length === 0) return;
		const curRowIdx = rows.findIndex(
			(r) => selectedIndex >= r.start && selectedIndex < r.start + r.count
		);
		if (curRowIdx < 0) return;
		const curRow = rows[curRowIdx];
		const col = selectedIndex - curRow.start;
		let nextRowIdx = curRowIdx + direction;
		if (nextRowIdx < 0) {
			nextRowIdx = wrapNavigation ? rows.length - 1 : 0;
		} else if (nextRowIdx >= rows.length) {
			nextRowIdx = wrapNavigation ? 0 : rows.length - 1;
		}
		if (nextRowIdx === curRowIdx && !wrapNavigation) return;
		const targetRow = rows[nextRowIdx];
		const targetIdx = targetRow.start + Math.min(col, targetRow.count - 1);
		moveSelection(targetIdx - selectedIndex);
	}

	function handleKeyDownCapture(e: LauncherKeyEvent) {
		if (!isOpen) return false;

		if (activeAlert) {
			if (e.key === 'Escape') {
				controller?.resolveAlert(false);
				e.preventDefault();
				return true;
			}
			if (isEnterKey(e.key)) {
				controller?.resolveAlert(true);
				e.preventDefault();
				return true;
			}
			if (e.key === 'Tab') {
				return false;
			}
			e.preventDefault();
			return true;
		}

		if (actionPanelOpen) {
			return Boolean(actionPopoverRef?.handleExternalKey?.(e));
		}

		const isCtrl = e.ctrlKey;
		const lowerKey = e.key.toLowerCase();

		if (dropdownOpen && searchBarAccessory && flatDropdownOptions.length > 0) {
			const ddLen = flatDropdownOptions.length;
			if (e.key === 'Escape' || e.key === 'Tab' || e.key === 'Backspace') {
				dropdownOpen = false;
				queueMicrotask(() => focusSearchWithoutSelecting());
				e.preventDefault();
				return true;
			}
			if (e.key === 'ArrowDown' || (isCtrl && lowerKey === 'n')) {
				dropdownIndex = (dropdownIndex + 1) % ddLen;
				e.preventDefault();
				return true;
			}
			if (e.key === 'ArrowUp' || (isCtrl && lowerKey === 'p')) {
				dropdownIndex = (dropdownIndex - 1 + ddLen) % ddLen;
				e.preventDefault();
				return true;
			}
			if (isEnterKey(e.key)) {
				const opt = flatDropdownOptions[dropdownIndex];
				if (opt) handleDropdownSelect(opt.value);
				dropdownOpen = false;
				queueMicrotask(() => focusSearchWithoutSelecting());
				e.preventDefault();
				return true;
			}
		}

		if (
			initialSelectionEligible &&
			(e.key === 'ArrowLeft' ||
				e.key === 'ArrowRight' ||
				e.key === 'Home' ||
				e.key === 'End')
		) {
			initialSelectionEligible = false;
		}

		if (e.key === 'Escape') {
			if (dropdownOpen) {
				dropdownOpen = false;
				queueMicrotask(() => focusSearchWithoutSelecting());
				e.preventDefault();
				return true;
			}
			if (pendingArgsItem) {
				pendingArgsItem = null;
				e.preventDefault();
				return true;
			}
			if (activeFrame) {
				if (escapeBehavior === 'close_window') {
					closeLauncher();
				} else if (activeFrame.source === 'extension' && activeFrame.sessionId) {
					controller?.extensionRuntime.popSession(activeFrame.sessionId);
				} else {
					controller?.popFrame();
				}
				e.preventDefault();
				return true;
			}
			closeLauncher();
			e.preventDefault();
			return true;
		}

		if (
			isCtrl &&
			!e.altKey &&
			!e.shiftKey &&
			!activeFrame &&
			/^[1-5]$/.test(e.key)
		) {
			const tab = LAUNCHER_TABS[Number(e.key) - 1];
			if (tab) {
				switchLauncherTab(tab.id);
				e.preventDefault();
				return true;
			}
		}

		if (isCtrl && lowerKey === 'k') {
			if (isCompacted) {
				expandedFromCompact = true;
			}
			if (currentActionPanel && flatActions.length > 0) {
				dropdownOpen = false;
				actionPanelOpen = !actionPanelOpen;
			}
			e.preventDefault();
			return true;
		}

		if (
			e.key === 'Tab' &&
			!e.shiftKey &&
			!isCtrl &&
			!e.altKey &&
			!e.metaKey &&
			!pendingArgsItem &&
			activeView?.type !== 'form' &&
			activeView?.type !== 'grid'
		) {
			if (isCompacted) {
				expandedFromCompact = true;
				e.preventDefault();
				return true;
			}
			if (currentActionPanel && flatActions.length > 0) {
				dropdownOpen = false;
				actionPanelOpen = true;
				e.preventDefault();
				return true;
			}
		}

		if (
			!dropdownOpen &&
			!pendingArgsItem &&
			activeView?.type !== 'form' &&
			activeView?.type !== 'detail'
		) {
			// Pressing Down in compact mode expands root search (Favorites + Suggestions)
			if (isCompacted && (e.key === 'ArrowDown' || (isCtrl && lowerKey === 'n'))) {
				expandedFromCompact = true;
				e.preventDefault();
				return true;
			}

			if (activeView?.type === 'grid') {
				if (e.key === 'Tab') {
					moveSelection(e.shiftKey ? -1 : 1);
					e.preventDefault();
					return true;
				}
				// Only hijack Left/Right for grid selection when the search bar is empty or Alt is held,
				// so editing your query (e.g. "!yt ...") keeps normal text cursor movement.
				if (e.key === 'ArrowRight' && (viewSearchText.length === 0 || e.altKey)) {
					moveSelection(1);
					e.preventDefault();
					return true;
				}
				if (e.key === 'ArrowLeft' && (viewSearchText.length === 0 || e.altKey)) {
					moveSelection(-1);
					e.preventDefault();
					return true;
				}
				if (e.key === 'ArrowDown' || (isCtrl && lowerKey === 'n')) {
					moveGridVertical(1);
					e.preventDefault();
					return true;
				}
				if (e.key === 'ArrowUp' || (isCtrl && lowerKey === 'p')) {
					moveGridVertical(-1);
					e.preventDefault();
					return true;
				}
			} else {
				if (e.key === 'ArrowDown' || (isCtrl && lowerKey === 'n')) {
					moveSelection(1);
					e.preventDefault();
					return true;
				}
				if (e.key === 'ArrowUp' || (isCtrl && lowerKey === 'p')) {
					moveSelection(-1);
					e.preventDefault();
					return true;
				}
				if (e.key === 'PageDown') {
					moveSelection(6);
					e.preventDefault();
					return true;
				}
				if (e.key === 'PageUp') {
					moveSelection(-6);
					e.preventDefault();
					return true;
				}
				if (e.key === 'Home' && (isCtrl || (activeFrame ? viewSearchText : query).length === 0)) {
					moveSelection(-selectedIndex);
					e.preventDefault();
					return true;
				}
				if (e.key === 'End' && (isCtrl || (activeFrame ? viewSearchText : query).length === 0)) {
					moveSelection(getItemCount() - 1 - selectedIndex);
					e.preventDefault();
					return true;
				}
			}
		}

		return false;
	}

	function handleKeyDown(e: LauncherKeyEvent) {
		if (!isOpen || activeAlert || actionPanelOpen) return false;

		const isCtrl = e.ctrlKey;

		// Backspace on empty search inside a pushed view pops back (Vicinae behavior),
		// with a 300ms grace period after clearing text so holding Backspace doesn't eject you.
		if (
			e.key === 'Backspace' &&
			activeFrame &&
			viewSearchText.length === 0 &&
			Date.now() - lastNonEmptyInputAt > 300 &&
			activeView?.type !== 'form'
		) {
			if (activeFrame.source === 'extension' && activeFrame.sessionId) {
				controller?.extensionRuntime.popSession(activeFrame.sessionId);
			} else {
				controller?.popFrame();
			}
			e.preventDefault();
			return true;
		}

		// Match custom IRAction / IRActionSubmenu shortcut bindings directly (including nested submenu actions)
		if (shortcutEntries.length > 0 && controller) {
			for (const entry of shortcutEntries) {
				if (matchActionShortcut(entry, e)) {
					if (entry.kind === 'action') {
						void runPanelAction(entry);
					} else {
						dropdownOpen = false;
						actionPopoverRef?.openSubmenuById?.(entry.id);
						actionPanelOpen = true;
					}
					e.preventDefault();
					return true;
				}
			}
		}

		if (isCtrl && isEnterKey(e.key)) {
			if (activeView?.type === 'form') {
				void triggerPrimaryAction();
				e.preventDefault();
				return true;
			}
			if (flatActions[1] && controller) {
				void runPanelAction(flatActions[1]);
				e.preventDefault();
				return true;
			}
		}

		if (isEnterKey(e.key) && activeView?.type !== 'form') {
			void triggerPrimaryAction();
			e.preventDefault();
			return true;
		}

		return false;
	}

	const searchPlaceholder = $derived.by(() => {
		if (!activeFrame) return 'Search for anything...';
		if (activeView && (activeView.type === 'list' || activeView.type === 'grid')) {
			return activeView.searchBarPlaceholder || `Search ${activeFrame.title}…`;
		}
		return activeFrame.title;
	});

	const showSearchBar = $derived(
		!activeFrame || activeView?.type === 'list' || activeView?.type === 'grid'
	);

	const isViewLoading = $derived(!activeFrame ? loading : Boolean(activeView?.isLoading));

	function categoryAccessoryLabel(cat: string): string {
		switch (cat) {
			case 'app':
				return 'Application';
			case 'extension':
				return 'Extension';
			case 'clipboard':
				return 'Clipboard';
			case 'window':
				return 'Window';
			case 'calc':
				return 'Calculator';
			case 'emoji':
				return 'Emoji';
			case 'action':
				return 'System';
			case 'file':
				return 'File';
			case 'krunner':
				return 'KRunner';
			case 'script':
				return 'Script';
			case 'rofi':
				return 'Rofi';
			case 'web':
				return 'Web';
			default:
				return cat;
		}
	}
</script>

{#if windowVisible}
{#if isStartMenu && startScrimReady}
<window
	class="lnch-window lnch-scrim-window no-blur"
	layer="top"
	anchor={['top', 'bottom', 'left', 'right']}
	exclusivity="ignore"
	keymode="none"
	namespace="shell-launcher-scrim"
	{monitor}
	visible={true}
	title="Launcher Scrim"
>
	<button
		class="lnch-scrim"
		hexpand={true}
		vexpand={true}
		focusable={false}
		aria-label="Dismiss launcher"
		onclick={() => closeLauncher()}
	>
		<box hexpand={true} vexpand={true} />
	</button>
</window>
{/if}
<window
	class="lnch-window"
	layer="overlay"
	anchor={isStartMenu ? ['bottom', 'left'] : ['top', 'bottom', 'left', 'right']}
	layer-margin-left={isStartMenu ? startMarginLeft : 0}
	layer-margin-bottom={isStartMenu ? startMarginBottom : 0}
	exclusivity="ignore"
	keymode={isOpen ? 'exclusive' : 'none'}
	namespace="shell-launcher"
	{monitor}
	visible={true}
	title="Launcher"
	{@attach modalTransition.attachWindow}
	onkeydowncapture={handleKeyDownCapture}
	onkeydown={handleKeyDown}
>
	<overlay hexpand={true} vexpand={true}>
		{#if isStartMenu}
			<box
				width-request={startDialogWidth}
				height-request={startBodyMounted ? expandedHeight : startBtnSize}
			/>
		{:else}
			<button
				class="lnch-scrim"
				hexpand={true}
				vexpand={true}
				focusable={false}
				aria-label="Dismiss launcher"
				onclick={() => closeLauncher()}
			>
				<box hexpand={true} vexpand={true} />
			</button>
		{/if}

		<fixed
			type="overlay"
			overflow="visible"
			halign={isStartMenu ? 'start' : 'center'}
			valign={screenPosition === 'center' ? 'center' : isStartMenu ? 'end' : 'start'}
			margin-top={screenPosition === 'center' || isStartMenu ? 0 : isTablet ? 40 : 120}
			margin-start={0}
			margin-bottom={0}
			{@attach modalTransition.attachStage}
		>
		<box
			class="shell-surface-popover lnch-dialog"
			class:entered={entered}
			class:compacted={isCompacted}
			class:closing={closing}
			class:tablet-mode={isTablet}
			class:start-menu={isStartMenu}
			overflow={isStartMenu ? 'hidden' : 'visible'}
			orientation="vertical"
			spacing={0}
			width-request={isStartMenu ? -1 : dialogWidth}
			onpointermovecapture={handleDialogPointerMove}
			{@attach modalTransition.attachDialog}
			{@attach setup((w) => {
				dialogWidget = w;
				return () => {
					dialogWidget = null;
				};
			})}
			{@attach blurTarget(isStartMenu ? 'bar' : 'modal')}
			{@attach focusTrap({ active: () => isOpen })}
		>
			<!-- Vicinae 60px Flush Search Bar (Top or Bottom, configurable) -->
			{#snippet searchBackButton()}
				<button
					class="lnch-icon-btn"
					tooltip="Back"
					aria-label="Back"
					valign="center"
					halign="center"
					width-request={28}
					height-request={28}
					onclick={() => {
						if (activeFrame?.source === 'extension' && activeFrame.sessionId) {
							controller?.extensionRuntime.popSession(activeFrame.sessionId);
						} else {
							controller?.popFrame();
						}
					}}
				>
					<MatIcon name="arrow_back" size={18} />
				</button>
			{/snippet}

			{#snippet searchFields()}
				{#if showSearchBar}
					<entry
						class="lnch-input"
						aria-label={searchPlaceholder}
						width-chars={isStartMenu ? 1 : -1}
						{@attach setup((w) => {
							searchWidget = w;
							syncSearchEntry(activeFrame ? viewSearchText : query);
							if (
								initialSelectionEligible &&
								!activeFrame &&
								isOpen &&
								query &&
								query === (overlayState.initialQuery ?? '')
							) {
								w.grab_focus?.();
								w.select_region?.(0, -1);
							} else if (isOpen) {
								focusSearchWithoutSelecting();
							}
							return () => {
								searchWidget = null;
							};
						})}
						placeholder-text={searchPlaceholder}
						hexpand={true}
						oninput={handleSearchInput}
						onactivate={() => void triggerPrimaryAction()}
					/>
				{:else}
					<label
						class="lnch-nav-title"
						label={activeFrame?.title ?? ''}
						xalign={0}
						hexpand={true}
						ellipsize="end"
					/>
				{/if}

				{#if searchBarAccessory && flatDropdownOptions.length > 0}
					{@const activeDdVal =
						dropdownValue ||
						searchBarAccessory.value ||
						searchBarAccessory.defaultValue ||
						flatDropdownOptions[0]?.value}
					{@const activeDdOpt =
						flatDropdownOptions.find((o) => o.value === activeDdVal) ?? flatDropdownOptions[0]}
					<button
						class="lnch-dd-trigger"
						class:active={dropdownOpen}
						tooltip={searchBarAccessory.tooltip}
						aria-label={searchBarAccessory.tooltip ?? activeDdOpt?.title ?? 'Filter'}
						aria-expanded={dropdownOpen}
						valign="center"
						height-request={28}
						onclick={() => {
							actionPanelOpen = false;
							const nextOpen = !dropdownOpen;
							if (nextOpen) {
								const curIdx = flatDropdownOptions.findIndex((o) => o.value === activeDdVal);
								dropdownIndex = curIdx >= 0 ? curIdx : 0;
							}
							dropdownOpen = nextOpen;
						}}
					>
						<box orientation="horizontal" spacing={6} valign="center">
							{#if activeDdOpt?.icon}
								<LauncherIcon icon={activeDdOpt.icon} size={14} assetDir={activeAssetDir} />
							{/if}
							<label class="lnch-dd-label" label={activeDdOpt?.title ?? 'Filter'} ellipsize="end" />
							<MatIcon name="expand_more" size={16} />
						</box>
					</button>
				{/if}

				{#if !isCompacted && currentActionPanel && flatActions.length > 0 && activeView?.type !== 'form'}
					<button
						class="lnch-actions-trigger"
						class:active={actionPanelOpen}
						tooltip="Actions (Tab or Ctrl+K)"
						aria-label="Open actions menu"
						aria-expanded={actionPanelOpen}
						valign="center"
						height-request={28}
						onclick={() => {
							dropdownOpen = false;
							actionPanelOpen = !actionPanelOpen;
						}}
					>
						<box orientation="horizontal" spacing={5} valign="center">
							<label class="lnch-actions-trigger-label" label="Actions" />
							<label class="lnch-kbd-badge" label="Tab" />
						</box>
					</button>
				{/if}
			{/snippet}

			{#snippet searchBarRow()}
				{#if isStartMenu}
					<overlay
						class="lnch-search-row lnch-search-morph"
						height-request={startInnerSize}
						overflow="hidden"
					>
						<!-- Base sizing child: fixed lead + native C GtkRevealer wrapping an EMPTY spacer box (0 widgets to map on reveal!) -->
						<box orientation="horizontal" spacing={0} height-request={startInnerSize} valign="center">
							<box width-request={startInnerSize} height-request={startInnerSize} />
							<revealer
								transition-type="slide-left"
								transition-duration={scaleDuration(isOpen ? 200 : 165)}
								reveal-child={startBarRevealed}
								valign="center"
							>
								<box
									width-request={Math.max(160, startDialogWidth - startBtnSize)}
									height-request={startInnerSize}
								/>
							</revealer>
						</box>

						<!-- Overlay 1: stationary search/back icon -->
						<box
							type="overlay"
							class="lnch-morph-lead"
							width-request={startInnerSize}
							height-request={startInnerSize}
							halign="start"
							valign="center"
						>
							{#if activeFrame}
								<box hexpand={true} vexpand={true} halign="center" valign="center">
									{@render searchBackButton()}
								</box>
							{:else}
								<box hexpand={true} vexpand={true} halign="center" valign="center">
									<MatIcon name="search" size={19} />
								</box>
							{/if}
						</box>

						<!-- Overlay 2: already-mapped, already-focused, already-shaped search fields clipped cleanly by overflow="hidden" -->
						<box
							type="overlay"
							class="lnch-morph-fields"
							class:revealed={startBarRevealed}
							orientation="horizontal"
							spacing={10}
							halign="start"
							valign="center"
							width-request={Math.max(160, startDialogWidth - startBtnSize)}
							margin-start={startInnerSize}
							can-target={startBarRevealed}
						>
							{@render searchFields()}
						</box>
					</overlay>
				{:else}
					<box
						class="lnch-search-row"
						orientation="horizontal"
						spacing={10}
						height-request={searchBarBottom ? 46 : 60}
						valign="center"
					>
						{#if activeFrame}
							{@render searchBackButton()}
						{/if}
						{@render searchFields()}
					</box>
				{/if}
			{/snippet}

			{#if !searchBarBottom}
				{@render searchBarRow()}
			{/if}

			<!-- Inline Command Arguments Bar (Vicinae ArgCompleter) -->
			{#if pendingArgsItem?.arguments}
				<box class="lnch-args-row" orientation="horizontal" spacing={8} valign="center">
					<label class="caption muted" label={`${pendingArgsItem.title}:`} />
					{#each pendingArgsItem.arguments as argDef (`arg-${argDef.name}`)}
						<entry
							class="lnch-arg-input"
							visibility={argDef.type !== 'password'}
							placeholder-text={argDef.placeholder}
							text={pendingArgs[argDef.name] ?? ''}
							hexpand={true}
							oninput={(v: string) => {
								pendingArgs = { ...pendingArgs, [argDef.name]: v };
							}}
							onactivate={() => void activateRootItem(pendingArgsItem)}
						/>
					{/each}
					<button
						class="lnch-tab-btn on"
						aria-label={`Run ${pendingArgsItem.title}`}
						onclick={() => void activateRootItem(pendingArgsItem)}
					>
						<label class="lnch-tab-label" label="Run ↵" />
					</button>
				</box>
			{/if}

			{#if !isStartMenu || startBodyMounted}
			<revealer
				transition-type={searchBarBottom ? 'slide-up' : 'slide-down'}
				transition-duration={scaleDuration(isOpen ? 160 : 100)}
				reveal-child={showExpandedBody}
				hexpand={true}
			>
				<overlay hexpand={true} overflow="hidden">
				<box
					class="lnch-body-wrap"
					orientation="vertical"
					spacing={0}
					height-request={expandedHeight - 60}
					hexpand={true}
				>
				<!-- Vicinae 1px HorizontalLoadingBar Divider -->
				<box class="lnch-loading-bar" class:loading={isViewLoading} height-request={1} hexpand={true} />

				<!-- Main Content Surface -->
				<box class="lnch-content" orientation="horizontal" spacing={0} hexpand={true} vexpand={true}>
					{#if !activeFrame}
						<!-- VICINAE ROOT SEARCH LIST (with optional Split-Pane IR Detail Preview) -->
						{@const rootListWidth = Math.min(330, Math.round(activeDialogWidth * 0.43))}
						<box orientation="horizontal" spacing={0} hexpand={true} vexpand={true}>
							<scrolledwindow
								class="lnch-results-scroll"
								hexpand={!showRootDetail}
								width-request={showRootDetail ? rootListWidth : -1}
								vexpand={true}
								hscrollbar-policy="never"
								vscrollbar-policy="automatic"
								onwheelcapture={() => {
									pointerHoverAllowed = false;
								}}
								{@attach setup((w) => {
									activeScroller = w;
									return () => {
										if (activeScroller === w) activeScroller = null;
									};
								})}
							>
								<box
									class="lnch-results-list"
									orientation="vertical"
									spacing={2}
									hexpand={true}
									{@attach setup((w) => {
										activeScrollContent = w;
										return () => {
											if (activeScrollContent === w) activeScrollContent = null;
										};
									})}
								>
									{#if flatRootItems.length === 0 && loading}
										<box
											class="lnch-empty-state"
											orientation="vertical"
											spacing={6}
											halign="center"
											valign="center"
											vexpand={true}
										>
											<spinner spinning={true} />
											<label class="lnch-empty-title" label="Searching…" />
										</box>
									{:else if flatRootItems.length === 0 && !loading}
										<box
											class="lnch-empty-state"
											orientation="vertical"
											spacing={6}
											halign="center"
											valign="center"
											vexpand={true}
										>
											<MatIcon name="search_off" size={28} />
											<label
												class="lnch-empty-title"
												label={query.trim() ? `No results for "${query.trim()}"` : 'No results found'}
											/>
											<label
												class="caption muted"
												label="Try prefixes: ext: app: cb: emoji: file: web: — or switch tabs with Ctrl+1…5"
												wrap={true}
											/>
										</box>
									{:else}
										{#each keyedRootSections as sec (`rsec-${sec.key}`)}
											<label class="lnch-section-header" label={sec.title} xalign={0} />
											{#each sec.items as entry (`root-${sec.key}-${entry.key}`)}
												{@const item = entry.item}
												{@const flatIdx = entry.flatIdx}
												<button
													class="lnch-result-btn"
													class:selected={flatIdx === selectedIndex}
													aria-label={item.title}
													hexpand={true}
													{@attach setup((w) => {
														rowWidgets.set(flatIdx, w);
														return () => {
															if (rowWidgets.get(flatIdx) === w) rowWidgets.delete(flatIdx);
														};
													})}
													onclick={() => {
														selectionSource = 'keyboard';
														selectedIndex = flatIdx;
														void activateRootItem(item);
													}}
													onpointerenter={(e: any) => handleRowPointerEnter(flatIdx, e)}
												>
													<!-- Exact 38px single-line Vicinae ListItemDelegate -->
													<box orientation="horizontal" spacing={10} hexpand={true} valign="center">
														<box
															class="lnch-row-icon-slot"
															width-request={24}
															height-request={24}
															halign="center"
															valign="center"
														>
															<LauncherIcon
																icon={item.irIcon ?? item.icon}
																size={22}
																fallback="apps"
																radius={5}
															/>
														</box>
														<box orientation="horizontal" spacing={6} hexpand={true} valign="center">
															<label
																class="lnch-result-title"
																label={item.title}
																xalign={0}
																ellipsize="end"
															/>
															{#if item.subtitle}
																<label
																	class="lnch-result-subtitle"
																	label={item.subtitle}
																	xalign={0}
																	ellipsize="end"
																	hexpand={true}
																/>
															{/if}
														</box>
														{#if !showRootDetail}
															<box orientation="horizontal" spacing={6} valign="center">
																{#if item.accessories && item.accessories.length > 0}
																	{#each item.accessories as acc, aIdx (`acc-${aIdx}`)}
																		{#if acc.icon}
																			<LauncherIcon icon={acc.icon} size={14} />
																		{/if}
																		{#if acc.tag}
																			{@const tagStr = typeof acc.tag === 'string' ? acc.tag : String(acc.tag.value)}
																			{@const tagCol = typeof acc.tag === 'object' ? resolveIRColor(acc.tag.color) : undefined}
																			<label
																				class="lnch-accessory-pill"
																				label={tagStr}
																				tooltip={acc.tooltip}
																				style={tagCol ? `color: ${tagCol}; border-color: ${tagCol};` : undefined}
																			/>
																		{/if}
																		{#if acc.date}
																			<label class="lnch-accessory-text" label={formatAccessoryDate(acc.date)} />
																		{/if}
																		{#if acc.text}
																			{@const txtStr = typeof acc.text === 'string' ? acc.text : acc.text.value}
																			{@const txtCol = typeof acc.text === 'object' ? resolveIRColor(acc.text.color) : undefined}
																			<label
																				class="lnch-accessory-text"
																				label={txtStr}
																				tooltip={acc.tooltip}
																				style={txtCol ? `color: ${txtCol};` : undefined}
																			/>
																		{/if}
																	{/each}
																{:else}
																	<label
																		class="lnch-accessory-text"
																		label={categoryAccessoryLabel(item.category)}
																	/>
																{/if}
															</box>
														{/if}
													</box>
												</button>
											{/each}
										{/each}
									{/if}
								</box>
							</scrolledwindow>

							{#if showRootDetail && activeRootDetail}
								<separator orientation="vertical" />
								<box class="lnch-split-detail" hexpand={true} vexpand={true}>
									<DetailView
										markdown={activeRootDetail.markdown ?? ''}
										metadata={activeRootDetail.metadata ?? []}
										isLoading={Boolean(activeRootDetail.isLoading)}
										compact={true}
										maxImageWidth={Math.max(200, dialogWidth - rootListWidth - 56)}
										primaryActionLabel={primaryAction?.title}
										primaryActionShortcut={formatShortcutLabel(primaryAction?.shortcut) || '↵'}
										onPrimaryAction={() => void triggerPrimaryAction()}
									/>
								</box>
							{/if}
						</box>
					{:else if activeView?.type === 'list'}
						<!-- UNIVERSAL IR LIST VIEW (with optional Split-Pane Detail) -->
						<box orientation="horizontal" spacing={0} hexpand={true} vexpand={true}>
							<scrolledwindow
								class="lnch-results-scroll"
								hexpand={!activeView.isShowingDetail}
								width-request={activeView.isShowingDetail ? 300 : -1}
								vexpand={true}
								hscrollbar-policy="never"
								vscrollbar-policy="automatic"
								onwheelcapture={() => {
									pointerHoverAllowed = false;
								}}
								{@attach setup((w) => {
									activeScroller = w;
									return () => {
										if (activeScroller === w) activeScroller = null;
									};
								})}
							>
								<box
									class="lnch-results-list"
									orientation="vertical"
									spacing={2}
									hexpand={true}
									{@attach setup((w) => {
										activeScrollContent = w;
										return () => {
											if (activeScrollContent === w) activeScrollContent = null;
										};
									})}
								>
									{#if flatListItems.length === 0 && activeView.isLoading}
										<box
											class="lnch-empty-state"
											orientation="vertical"
											spacing={6}
											halign="center"
											valign="center"
											vexpand={true}
										>
											<spinner spinning={true} />
											<label class="lnch-empty-title" label="Loading…" />
										</box>
									{:else if flatListItems.length === 0 && !activeView.isLoading}
										{@const emptyActions = flattenActionPanel(activeView.emptyView?.actions)}
										<box
											class="lnch-empty-state"
											orientation="vertical"
											spacing={6}
											halign="center"
											valign="center"
											vexpand={true}
										>
											<LauncherIcon
												icon={activeView.emptyView?.icon}
												size={30}
												assetDir={activeAssetDir}
												fallback="search"
											/>
											<label class="lnch-empty-title" label={activeView.emptyView?.title ?? 'No results'} />
											{#if activeView.emptyView?.description}
												<label class="muted" label={activeView.emptyView.description} wrap={true} />
											{/if}
											{#if emptyActions.length > 0 && controller}
												<button
													class="shell-chip sm on"
													focusable
													aria-label={emptyActions[0].title}
													onclick={() => {
														if (controller) {
															void controller.executeAction(emptyActions[0], {
																sessionId: activeFrame.sessionId
															});
														}
													}}
												>
													{#if emptyActions[0].icon}
														<LauncherIcon
															icon={emptyActions[0].icon}
															size={14}
															assetDir={activeAssetDir}
															fallback="refresh"
														/>
													{/if}
													<label label={emptyActions[0].title} />
												</button>
											{/if}
										</box>
									{:else}
										{#each keyedListSections as sec (`ls-${sec.key}`)}
											{#if sec.title}
												<box orientation="horizontal" spacing={6} valign="center">
													<label class="lnch-section-header" label={sec.title} xalign={0} />
													{#if sec.subtitle}
														<label class="caption muted" label={sec.subtitle} xalign={0} />
													{/if}
												</box>
											{/if}
											{#each sec.items as entry (`li-${entry.key}`)}
												{@const item = entry.item}
												{@const flatIdx = entry.flatIdx}
												<button
													class="lnch-result-btn"
													class:selected={flatIdx === selectedIndex}
													aria-label={item.title}
													hexpand={true}
													{@attach setup((w) => {
														rowWidgets.set(flatIdx, w);
														return () => {
															if (rowWidgets.get(flatIdx) === w) rowWidgets.delete(flatIdx);
														};
													})}
													onclick={() => {
														selectionSource = 'keyboard';
														selectedIndex = flatIdx;
														const act = flattenActionPanel(item.actions ?? activeView.actions)[0];
														if (act && controller) {
															void controller.executeAction(act, {
																sessionId: activeFrame.sessionId
															});
														}
													}}
													onpointerenter={(e: any) => handleRowPointerEnter(flatIdx, e)}
												>
													<box orientation="horizontal" spacing={10} hexpand={true} valign="center">
														{#if item.icon}
															<box
																class="lnch-row-icon-slot"
																width-request={22}
																height-request={22}
																halign="center"
																valign="center"
															>
																<LauncherIcon
																	icon={item.icon}
																	size={20}
																	assetDir={activeAssetDir}
																	radius={5}
																/>
															</box>
														{/if}
														<box orientation="horizontal" spacing={6} hexpand={true} valign="center">
															<label
																class="lnch-result-title"
																label={item.title}
																xalign={0}
																ellipsize="end"
															/>
															{#if item.subtitle}
																<label
																	class="lnch-result-subtitle"
																	label={item.subtitle}
																	xalign={0}
																	ellipsize="end"
																	hexpand={true}
																	style={item.subtitleColor
																		? `color: ${resolveIRColor(item.subtitleColor)};`
																		: undefined}
																/>
															{/if}
														</box>
														{#if !activeView.isShowingDetail && item.accessories}
															<box orientation="horizontal" spacing={6} valign="center">
																{#each item.accessories as acc, aIdx (`la-${aIdx}`)}
																	{#if acc.icon}
																		<LauncherIcon icon={acc.icon} size={14} assetDir={activeAssetDir} />
																	{/if}
																	{#if acc.tag}
																		{@const tagVal = typeof acc.tag === 'string' ? acc.tag : String(acc.tag.value)}
																		{@const tagCol = typeof acc.tag === 'object' ? resolveIRColor(acc.tag.color) : undefined}
																		<label
																			class="lnch-accessory-pill"
																			label={tagVal}
																			tooltip={acc.tooltip}
																			style={tagCol ? `color: ${tagCol}; border-color: ${tagCol};` : undefined}
																		/>
																	{/if}
																	{#if acc.date}
																		<label class="lnch-accessory-text" label={formatAccessoryDate(acc.date)} />
																	{/if}
																	{#if acc.text}
																		{@const txtVal = typeof acc.text === 'string' ? acc.text : acc.text.value}
																		{@const txtCol = typeof acc.text === 'object' ? resolveIRColor(acc.text.color) : undefined}
																		<label
																			class="lnch-accessory-text"
																			label={txtVal}
																			tooltip={acc.tooltip}
																			style={txtCol ? `color: ${txtCol};` : undefined}
																		/>
																	{/if}
																{/each}
															</box>
														{/if}
													</box>
												</button>
											{/each}
										{/each}
									{/if}
								</box>
							</scrolledwindow>

							{#if activeView.isShowingDetail}
								<separator orientation="vertical" />
								<box class="lnch-split-detail" hexpand={true} vexpand={true}>
									<DetailView
										markdown={selectedListItem?.detail?.markdown ?? ''}
										metadata={selectedListItem?.detail?.metadata ?? []}
										isLoading={Boolean(selectedListItem?.detail?.isLoading)}
										compact={true}
										assetDir={activeAssetDir}
										onTagAction={(handlerId, onAction) => {
											if (onAction) onAction();
											else if (handlerId && activeFrame.sessionId) {
												controller?.extensionRuntime.sendEvent(activeFrame.sessionId, handlerId, []);
											}
										}}
									/>
								</box>
							{/if}
						</box>
					{:else if activeView?.type === 'grid' && filteredGridView}
						<GridView
							view={filteredGridView}
							{selectedIndex}
							{selectionSource}
							assetDir={activeAssetDir}
							onSelectIndex={(idx, source = 'pointer') => {
								selectionSource = source;
								selectedIndex = idx;
							}}
							onActivateItem={(item) => {
								const act = flattenActionPanel(item.actions ?? activeView.actions)[0];
								if (act && controller) {
									void controller.executeAction(act, { sessionId: activeFrame.sessionId });
								}
							}}
							onRunAction={(action) => {
								if (controller) {
									void controller.executeAction(action, {
										sessionId: activeFrame.sessionId
									});
								}
							}}
						/>
					{:else if activeView?.type === 'detail'}
						<DetailView
							markdown={activeView.markdown ?? ''}
							metadata={activeView.metadata ?? []}
							isLoading={Boolean(activeView.isLoading)}
							assetDir={activeAssetDir}
							onTagAction={(handlerId, onAction) => {
								if (onAction) onAction();
								else if (handlerId && activeFrame.sessionId) {
									controller?.extensionRuntime.sendEvent(activeFrame.sessionId, handlerId, []);
								}
							}}
						/>
					{:else if activeView?.type === 'form'}
						<FormView
							view={activeView}
							values={formValues}
							onValuesChange={(next) => {
								formValues = next;
							}}
							onFieldChange={(field, val) => {
								if (field.onChangeHandlerId && activeFrame.sessionId) {
									controller?.extensionRuntime.sendEvent(
										activeFrame.sessionId,
										field.onChangeHandlerId,
										[val]
									);
								}
							}}
							onFieldBlur={(field) => {
								if (field.onBlurHandlerId && activeFrame.sessionId) {
									controller?.extensionRuntime.sendEvent(
										activeFrame.sessionId,
										field.onBlurHandlerId,
										[formValues[field.id]]
									);
								}
							}}
							onSubmit={() => void triggerPrimaryAction()}
						/>
					{/if}
				</box>

				<!-- Vicinae 40px Flush Footer Status Bar (toggleable via settings; always shown for active Toast or Form) -->
				{#if showFooter || activeToast || activeView?.type === 'form'}
				<box
					class="lnch-footer"
					orientation="horizontal"
					spacing={6}
					height-request={40}
					valign="center"
					hexpand={true}
				>
					{#if activeToast}
						<box
							class="lnch-toast-inline"
							class:toast-success={activeToast.style === 'success'}
							class:toast-failure={activeToast.style === 'failure'}
							orientation="horizontal"
							spacing={6}
							hexpand={true}
							valign="center"
						>
							{#if activeToast.style === 'animated'}
								<spinner spinning={true} />
							{:else if activeToast.style === 'failure'}
								<MatIcon name="error" size={16} />
							{:else}
								<MatIcon name="check_circle" size={16} />
							{/if}
							<label class="lnch-toast-title" label={activeToast.title} ellipsize="end" />
							{#if activeToast.message}
								<label
									class="caption muted"
									label={activeToast.message}
									ellipsize="end"
									hexpand={true}
									xalign={0}
								/>
							{/if}
							{#if activeToast.secondaryAction}
								<button
									class="lnch-footer-btn"
									valign="center"
									height-request={28}
									aria-label={activeToast.secondaryAction.title}
									onclick={() => runToastAction(activeToast.secondaryAction)}
								>
									<label
										class="lnch-footer-btn-label"
										label={activeToast.secondaryAction.title}
									/>
								</button>
							{/if}
							{#if activeToast.primaryAction}
								<button
									class="lnch-footer-btn primary"
									valign="center"
									height-request={28}
									aria-label={activeToast.primaryAction.title}
									onclick={() => runToastAction(activeToast.primaryAction)}
								>
									<label
										class="lnch-footer-btn-label"
										label={activeToast.primaryAction.title}
									/>
								</button>
							{/if}
						</box>
					{:else}
						<box orientation="horizontal" spacing={8} hexpand={true} valign="center">
							<LauncherIcon
								icon={activeFrame?.icon ?? 'search'}
								size={16}
								assetDir={activeAssetDir}
								fallback="search"
							/>
							<label
								class="lnch-footer-status"
								label={activeFrame ? activeFrame.title : 'Launcher'}
								ellipsize="end"
							/>
						</box>
					{/if}

					<box orientation="horizontal" spacing={6} valign="center">
						{#if primaryAction}
							<button
								class="lnch-footer-btn primary"
								valign="center"
								height-request={28}
								aria-label={primaryAction.title}
								onclick={() => void triggerPrimaryAction()}
							>
								<box orientation="horizontal" spacing={6} valign="center">
									<label class="lnch-footer-btn-label" label={primaryAction.title} />
									<label class="lnch-kbd-badge" label="↵" valign="center" />
								</box>
							</button>
						{/if}
						{#if primaryAction && hasMultipleActions}
							<box class="lnch-footer-sep" width-request={1} height-request={14} valign="center" />
						{/if}
						{#if hasMultipleActions}
							<button
								class="lnch-footer-btn"
								class:active={actionPanelOpen}
								valign="center"
								height-request={28}
								tooltip="Actions (Tab or Ctrl+K)"
								aria-label="Open actions menu"
								aria-expanded={actionPanelOpen}
								onclick={() => {
									dropdownOpen = false;
									actionPanelOpen = !actionPanelOpen;
								}}
							>
								<box orientation="horizontal" spacing={5} valign="center">
									<label class="lnch-footer-btn-label" label="Actions" />
									<label class="lnch-kbd-badge" label="Ctrl" valign="center" />
									<label class="lnch-kbd-badge" label="K" valign="center" />
								</box>
							</button>
						{/if}
					</box>
				</box>
				{/if}
				</box>

					<!-- Action Panel Drawer Overlay (Tab / Ctrl+K) -->
					<revealer
						type="overlay"
						transition-type="slide-up"
						transition-duration={scaleDuration(150)}
						reveal-child={actionPanelOpen && !isCompacted}
						halign="end"
						valign="end"
						margin-end={10}
						margin-bottom={showFooter || activeToast || activeView?.type === 'form' ? 46 : 10}
						can-target={actionPanelOpen && !isCompacted}
					>
						<ActionPanelPopover
							bind:this={actionPopoverRef}
							open={actionPanelOpen && !isCompacted}
							panel={currentActionPanel}
							assetDir={activeAssetDir}
							onSelectAction={(act) => {
								void runPanelAction(act);
							}}
							onClose={() => {
								actionPanelOpen = false;
								queueMicrotask(() => focusSearchWithoutSelecting());
							}}
						/>
					</revealer>
				</overlay>
			</revealer>
			{/if}

			{#if searchBarBottom}
				{@render searchBarRow()}
			{/if}
		</box>
		</fixed>

		<!-- ConfirmAlert Modal Overlay -->
		{#if activeAlert}
			<box type="overlay" class="lnch-alert-backdrop" halign="center" valign="center">
				<box class="lnch-alert-card" orientation="vertical" spacing={10} width-request={360}>
					{#if activeAlert.options.icon}
						<LauncherIcon icon={activeAlert.options.icon} size={24} assetDir={activeAssetDir} />
					{/if}
					<label class="lnch-alert-title" label={activeAlert.options.title} xalign={0} wrap={true} />
					{#if activeAlert.options.message}
						<label class="muted" label={activeAlert.options.message} xalign={0} wrap={true} />
					{/if}
					<box orientation="horizontal" spacing={8} halign="end">
						<button
							class="lnch-tab-btn"
							aria-label={activeAlert.options.dismissAction?.title ?? 'Cancel'}
							onclick={() => controller?.resolveAlert(false)}
						>
							<label
								class="lnch-tab-label"
								label={activeAlert.options.dismissAction?.title ?? 'Cancel'}
							/>
						</button>
						<button
							class="lnch-tab-btn on"
							class:destructive={activeAlert.options.primaryAction?.style === 'destructive'}
							aria-label={activeAlert.options.primaryAction?.title ?? 'Confirm'}
							onclick={() => controller?.resolveAlert(true)}
						>
							<label
								class="lnch-tab-label"
								label={activeAlert.options.primaryAction?.title ?? 'Confirm'}
							/>
						</button>
					</box>
				</box>
			</box>
		{/if}

		<!-- SearchBar Dropdown Overlay (Vicinae SearchableDropdown) -->
		{#if dropdownOpen && searchBarAccessory && flatDropdownOptions.length > 0 && !isCompacted}
			<box
				type="overlay"
				halign={isStartMenu ? 'start' : 'center'}
				valign={screenPosition === 'center' ? 'center' : isStartMenu ? 'end' : 'start'}
				margin-top={screenPosition === 'center' || isStartMenu ? 0 : isTablet ? 40 : 120}
				margin-start={0}
				margin-bottom={0}
				width-request={activeDialogWidth}
				height-request={expandedHeight}
			>
				<box
					class="lnch-dd-popover"
					orientation="vertical"
					spacing={2}
					halign="end"
					valign="start"
					margin-top={54}
					margin-end={14}
					width-request={230}
				>
					<scrolledwindow
						hscrollbar-policy="never"
						vscrollbar-policy="automatic"
						max-content-height={240}
						propagate-natural-height={true}
					>
						<box class="lnch-action-list" orientation="vertical" spacing={2}>
							{#each flatDropdownOptions as opt, idx (`ddopt-${opt.value}`)}
								{@const isSel =
									(dropdownValue ||
										searchBarAccessory.value ||
										searchBarAccessory.defaultValue ||
										flatDropdownOptions[0]?.value) === opt.value}
								<button
									class="lnch-action-row"
									class:selected={idx === dropdownIndex}
									hexpand={true}
									onpointerenter={() => {
										dropdownIndex = idx;
									}}
									onclick={() => {
										dropdownIndex = idx;
										handleDropdownSelect(opt.value);
										dropdownOpen = false;
										queueMicrotask(() => focusSearchWithoutSelecting());
									}}
								>
									<box orientation="horizontal" spacing={8} hexpand={true} valign="center">
										{#if opt.icon}
											<LauncherIcon icon={opt.icon} size={15} assetDir={activeAssetDir} />
										{/if}
										<label
											class="lnch-action-row-title"
											label={opt.title}
											xalign={0}
											hexpand={true}
											ellipsize="end"
										/>
										{#if isSel}
											<MatIcon name="check" size={15} />
										{/if}
									</box>
								</button>
							{/each}
						</box>
					</scrolledwindow>
				</box>
			</box>
		{/if}

		<!-- HUD Pill Overlay -->
		{#if activeHud}
			<box type="overlay" class="lnch-hud-pill" halign="center" valign="end" margin-bottom={48}>
				<label class="lnch-hud-label" label={activeHud} />
			</box>
		{/if}
	</overlay>
</window>
{/if}
