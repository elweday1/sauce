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
	import { clipboard, scheduleIdle } from '#sys/desktop';
	import { announce, focusTrap } from '#ui/a11y';
	import { isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import { ref, setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import {
		createDismissPolicy,
		createModalTransition,
		dismissTopmostSurface,
		getA11yStore,
		getLayerOverride,
		LayerSurface,
		MatIcon,
		measureBounds,
		registerLayer,
		resolveLayer,
		useMonitorMetrics,
		type LayerEdge
	} from '#ui';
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
		type IRIcon,
		type IRListAccessory,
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
					dispatchViewSearch(v, '');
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
	const launcherLayerOv = $derived(getLayerOverride('launcher.overlay'));
	const launcherLayerSpec = $derived(resolveLayer('launcher.overlay'));

	function anchorToPosition(anchor: readonly LayerEdge[]): 'center' | 'top' | 'top-left' | 'bottom-left' {
		const s = new Set(anchor);
		if (s.has('top') && s.has('left') && !s.has('right') && !s.has('bottom')) return 'top-left';
		if (s.has('bottom') && s.has('left') && !s.has('right') && !s.has('top')) return 'bottom-left';
		if (s.has('top') && !s.has('bottom')) return 'top';
		return 'center';
	}

	const defaultAnchor = $derived<readonly LayerEdge[]>(
		liveCfg.position === 'center'
			? []
			: liveCfg.position === 'bottom-left'
				? ['bottom', 'left']
				: ['top']
	);

	let overlayState = $state(getLauncherState());

	const screenPosition = $derived<'center' | 'top' | 'top-left' | 'bottom-left'>(
		overlayState.positionOverride ??
			(launcherLayerOv?.anchor !== undefined
				? anchorToPosition(launcherLayerOv.anchor)
				: liveCfg.position === 'center'
					? 'center'
					: liveCfg.position === 'bottom-left'
						? 'bottom-left'
						: 'top')
	);
	const isTopStart = $derived(screenPosition === 'top-left');
	const isStartMenu = $derived(screenPosition === 'bottom-left' || isTopStart);
	const searchBarBottom = $derived(
		liveCfg.searchPosition === 'bottom'
			? true
			: liveCfg.searchPosition === 'top'
				? false
				: screenPosition === 'bottom-left'
	);

	// Caller-supplied pure geometry (launcher knows nothing about bars or panels).
	const startBtnSize = $derived(Number(overlayState.anchorOverride?.size ?? 46));
	const startInnerSize = $derived(Math.max(28, startBtnSize - 2));
	const startMarginLeft = $derived(Number(overlayState.anchorOverride?.marginSide ?? 12));
	const startMarginEdge = $derived(Number(overlayState.anchorOverride?.marginEdge ?? 8));

	// Native 2-stage GTK4 Revealer choreography for bottom-left start menu:
	// 1. Search bar slides purely rightward from the 46x46 button.
	// 2. Results body slides upward at full width (and collapses cleanly before shrinking on close).
	let startBarRevealed = $state(false);
	let startBodyMounted = $state(false);
	let startBodyRevealed = $state(false);
	let closingFromExpanded = $state(false);
	let startRevealFrameCancel: (() => void) | null = null;
	type TimerKey = 'choreo' | 'refresh' | 'rootSearch' | 'throttle';
	const timers: Partial<Record<TimerKey, ReturnType<typeof setTimeout>>> = {};

	function clearTimer(key: TimerKey) {
		const id = timers[key];
		if (id !== undefined) {
			clearTimeout(id);
			delete timers[key];
		}
	}

	function setTimer(key: TimerKey, ms: number, fn: () => void) {
		clearTimer(key);
		timers[key] = setTimeout(() => {
			delete timers[key];
			fn();
		}, ms);
	}

	function clearStartChoreo() {
		if (startRevealFrameCancel) {
			startRevealFrameCancel();
			startRevealFrameCancel = null;
		}
		clearTimer('choreo');
	}

	function clearAllTimers() {
		clearStartChoreo();
		clearTimer('refresh');
		clearTimer('rootSearch');
		clearTimer('throttle');
	}

	function resetStartMenuState() {
		startBarRevealed = false;
		startBodyRevealed = false;
		startBodyMounted = false;
	}

	function closeDropdown() {
		dropdownOpen = false;
		queueMicrotask(() => focusSearchWithoutSelecting());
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

	const monMetrics = useMonitorMetrics({ getMonitor: () => monitor });
	const fallbackDialogW = $derived.by(() => {
		const cfgW = Number(liveCfg.width);
		return Number.isFinite(cfgW) && cfgW >= 400 ? Math.round(cfgW) : (vicinaeCfg?.launcher_window.width ?? 770);
	});
	const fallbackDialogH = $derived.by(() => {
		const cfgH = Number(liveCfg.height);
		return Number.isFinite(cfgH) && cfgH >= 280 ? Math.round(cfgH) : (vicinaeCfg?.launcher_window.height ?? 480);
	});
	const dialogWidth = $derived.by(() => {
		const layerW = launcherLayerSpec.width;
		const targetW = typeof layerW === 'number' && Number.isFinite(layerW) && layerW >= 400 ? Math.round(layerW) : fallbackDialogW;
		return monMetrics.dialogWidth(targetW, 320, 32);
	});
	const startDialogWidth = $derived(Math.max(360, Math.round(dialogWidth * 0.8)));
	const activeDialogWidth = $derived(isStartMenu ? startDialogWidth : dialogWidth);

	const expandedHeight = $derived.by(() => {
		const layerH = launcherLayerSpec.height;
		return typeof layerH === 'number' && Number.isFinite(layerH) && layerH >= 280
			? Math.round(layerH)
			: fallbackDialogH;
	});

	let windowVisible = $state(false);
	const launcherDismissPolicy = createDismissPolicy({
		id: 'launcher-overlay',
		onDismiss: () => closeLauncher()
	});
	$effect(() => {
		if (windowVisible) launcherDismissPolicy.activate();
		else launcherDismissPolicy.deactivate();
		return () => launcherDismissPolicy.dispose();
	});
	let entered = $state(false);
	let closing = $state(false);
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
		setTimer('rootSearch', q.trim().length > 0 ? 24 : 0, () => {
			void runRootSearch(q, tabId);
		});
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
				if (timers.choreo && !startBodyMounted) return;
				clearStartChoreo();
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
				if (startBodyMounted && !timers.choreo) {
					setTimer('choreo', scaleDuration(130), () => {
						if (isCompacted) startBodyMounted = false;
					});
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
			const pushSection = (id: string, title: string, raw: LauncherSearchResult[], limit?: number) => {
				const filtered = raw.filter((r) => matchesActiveTab(r) && !seen.has(r.id));
				const items = limit !== undefined ? filtered.slice(0, limit) : filtered;
				for (const item of items) seen.add(item.id);
				if (items.length > 0) sections.push({ id, title, items });
			};
			pushSection('sec-pinned', 'Pinned', (launcher?.getPinnedItems?.() ?? []) as LauncherSearchResult[], 8);
			pushSection(
				'sec-recent',
				'Recently Used',
				((launcher?.getRecentResults?.() ?? []) as LauncherSearchResult[]).filter(
					(r) => !controller || controller.isResultAllowedBySettings(r)
				),
				8
			);
			pushSection('sec-favorites', 'Favorites', (controller?.getFavoriteItems() ?? []) as LauncherSearchResult[]);
			pushSection('sec-suggestions', 'Suggestions', allowed, 14);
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

	function filterSectionsByQuery<
		T extends { readonly title?: string; readonly subtitle?: string; readonly keywords?: readonly string[] },
		S extends { readonly items: readonly T[] }
	>(sections: readonly S[], filtering: boolean | { keepSectionOrder: boolean } | undefined, q: string): S[] {
		if (filtering === false || !q) return [...sections];
		const out: S[] = [];
		for (const sec of sections) {
			const matched = sec.items.filter((item) => {
				const hay = `${item.title ?? ''} ${item.subtitle ?? ''} ${(item.keywords ?? []).join(' ')}`;
				return fuzzyScore(q, hay) > 0;
			});
			if (matched.length > 0) out.push({ ...sec, items: matched });
		}
		return out;
	}

	const flatRootItems = $derived.by<LauncherSearchResult[]>(() =>
		rootSections.flatMap((s) => s.items)
	);

	// Filter IRListView sections locally when `filtering !== false`
	const filteredListSections = $derived.by<IRListSection[]>(() =>
		activeView?.type === 'list'
			? filterSectionsByQuery(activeView.sections, activeView.filtering, viewSearchText.trim())
			: []
	);

	const flatListItems = $derived.by<IRListItem[]>(() =>
		filteredListSections.flatMap((s) => [...s.items])
	);

	const filteredGridView = $derived.by(() => {
		if (!activeView || activeView.type !== 'grid') return null;
		const q = viewSearchText.trim();
		if (activeView.filtering === false || !q) return activeView;
		return {
			...activeView,
			sections: filterSectionsByQuery(activeView.sections, activeView.filtering, q)
		};
	});

	const flatGridItems = $derived.by<IRGridItem[]>(() =>
		filteredGridView ? filteredGridView.sections.flatMap((s) => [...s.items]) : []
	);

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

	function sendFrameEvent(handlerId: string | undefined, args: unknown[] = []) {
		const sid = activeFrame?.sessionId;
		if (handlerId && sid) {
			controller?.extensionRuntime.sendEvent(sid, handlerId, args);
		}
	}

	function dispatchViewSearch(view: IRViewNode | null, val: string) {
		if (!view || (view.type !== 'list' && view.type !== 'grid')) return;
		if (view.onSearchTextChange) {
			view.onSearchTextChange(val);
		} else {
			sendFrameEvent(view.onSearchTextChangeHandlerId, [val]);
		}
	}

	function popActiveFrame() {
		if (activeFrame?.source === 'extension' && activeFrame.sessionId) {
			controller?.extensionRuntime.popSession(activeFrame.sessionId);
		} else {
			controller?.popFrame();
		}
	}

	function runFrameAction(act: IRAction | undefined) {
		if (!act || !controller) return;
		void controller.executeAction(act, { sessionId: activeFrame?.sessionId });
	}

	function handleTagAction(handlerId?: string, onAction?: () => void) {
		if (onAction) onAction();
		else sendFrameEvent(handlerId);
	}

	function toggleActionPanel() {
		dropdownOpen = false;
		actionPanelOpen = !actionPanelOpen;
	}

	function focusOrSelectSearchEntry(widget = searchWidget) {
		if (!widget) return;
		if (
			initialSelectionEligible &&
			!activeFrame &&
			query &&
			query === (overlayState.initialQuery ?? '')
		) {
			widget.grab_focus?.();
			widget.select_region?.(0, -1);
		} else {
			focusSearchWithoutSelecting();
		}
	}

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
		if (activeView?.type === 'list') return selectedListItem?.actions ?? activeView.actions;
		if (activeView?.type === 'grid') return selectedGridItem?.actions ?? activeView.actions;
		if (activeView?.type === 'detail' || activeView?.type === 'form') return activeView.actions;
		if (!selectedRootItem) return undefined;
		if (selectedRootItem.actionPanel) return selectedRootItem.actionPanel;
		const root = selectedRootItem;
		const act = (
			id: string,
			title: string,
			icon: string,
			onAction: () => void,
			shortcut?: IRAction['shortcut']
		): IRAction => ({ kind: 'action', id, title, icon, ...(shortcut ? { shortcut } : {}), onAction });
		const items: IRAction[] = [
			act(
				'primary-open',
				root.category === 'app' ? 'Open Application' : root.category === 'extension' ? 'Open Command' : 'Open',
				'Play',
				() => void activateRootItem(root)
			),
			...(root.actions ?? []).map((da) =>
				act(`desktop-${da.id}`, da.label, 'ArrowRight', () => {
					closeLauncher();
					void da.activate();
				})
			)
		];
		if (root.copyValue || root.title) {
			items.push(
				act(
					'copy-title',
					root.copyValue ? 'Copy Value' : 'Copy Title',
					'CopyClipboard',
					() => {
						clipboard.writeText(root.copyValue ?? root.title);
						controller?.showHud('Copied to Clipboard');
					},
					{ modifiers: ['ctrl'], key: 'c' }
				)
			);
		}
		if (launcher?.togglePin) {
			const pinned = launcher.isPinned?.(root.id) ?? false;
			items.push(
				act(
					'toggle-pin',
					pinned ? 'Unpin Result' : 'Pin Result',
					pinned ? 'PinOff' : 'Pin',
					() => {
						launcher?.togglePin?.(root.id);
						pinRev += 1;
						controller?.showHud(pinned ? 'Unpinned Result' : 'Pinned Result');
					},
					{ modifiers: ['ctrl', 'shift'], key: 'p' }
				)
			);
		}
		return { title: root.title, items };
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

	const activeDropdownValue = $derived(
		dropdownValue ||
			searchBarAccessory?.value ||
			searchBarAccessory?.defaultValue ||
			flatDropdownOptions[0]?.value
	);
	const activeDropdownOption = $derived(
		flatDropdownOptions.find((o) => o.value === activeDropdownValue) ?? flatDropdownOptions[0]
	);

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
						if (!isCompacted) {
							startBodyMounted = true;
							startBodyRevealed = true;
						}
					} else {
						if (startRevealFrameCancel) {
							startRevealFrameCancel();
							startRevealFrameCancel = null;
						}
						// Prime 3 swapchain frames while sitting pixel-identical over the launcher button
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
							clearStartChoreo();
							if (!isCompacted) {
								setTimer('choreo', scaleDuration(110), () => {
									if (isOpen && !isCompacted) {
										startBodyMounted = true;
										queueMicrotask(() => {
											if (isOpen && !isCompacted) startBodyRevealed = true;
										});
									}
								});
							}
							return false;
						});
					}
				}
				focusOrSelectSearchEntry();
				if (dialogWidget) {
					scheduleIdle(() => {
						if (isOpen && dialogWidget) announce(dialogWidget, 'Launcher opened', 'medium');
					});
				}
			},
			onHidden: () => {
				clearAllTimers();
				resolvedCtx?.emit('launcher:surface', { visible: false });
				resetStartMenuState();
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
				setTimer('refresh', isStartMenu ? scaleDuration(260) : scaleDuration(200), () => {
					if (isOpen) {
						scheduleIdle(() => {
							if (isOpen) controller?.refreshAll();
						});
					}
				});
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
				clearStartChoreo();
				closingFromExpanded = false;
				if (isStartMenu && !windowVisible) resetStartMenuState();
				modalTransition.syncOpen(true);
				// Focus search entry immediately so keystrokes typed during the entrance glide are never lost
				queueMicrotask(() => {
					syncSearchEntry(query);
					focusOrSelectSearchEntry();
				});
			} else {
				queryGen++;
				initialSelectionEligible = false;
				clearAllTimers();
				actionPanelOpen = false;
				dropdownOpen = false;
				pendingArgsItem = null;
				resetPointerGuard();
				if (!windowVisible) {
					results = [];
					expandedFromCompact = false;
				}
				if (isStartMenu && windowVisible) {
					const wasExpanded = startBodyMounted || startBodyRevealed || !isCompacted;
					closingFromExpanded = wasExpanded;
					if (wasExpanded) {
						startBodyRevealed = false;
						setTimer('choreo', scaleDuration(105), () => {
							startBodyMounted = false;
							startBarRevealed = false;
						});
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
			clearAllTimers();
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
			clearTimer('throttle');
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
		return () => clearTimer('rootSearch');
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
		if (!activeView || (activeView.type !== 'list' && activeView.type !== 'grid')) return;
		const sid = activeFrame?.sessionId;
		const handlerId = activeView.onSelectionChangeHandlerId;
		const localCb = activeView.onSelectionChange;
		const itemId = (activeView.type === 'list' ? selectedListItem?.id : selectedGridItem?.id) ?? null;
		if (((!handlerId || !sid) && !localCb) || itemId === null) return;
		const key = `${sid ?? 'local'}:${itemId}`;
		if (key === lastNotifiedSelectionKey) return;
		lastNotifiedSelectionKey = key;
		untrack(() => {
			if (localCb) localCb(itemId);
			else sendFrameEvent(handlerId, [itemId]);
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
			if (rowWidget && activeScrollContent) {
				const bounds = measureBounds(rowWidget, activeScrollContent);
				if (bounds) {
					top = bounds.y;
					bottom = top + bounds.height;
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
			if (activeView.throttle) {
				setTimer('throttle', 180, () => dispatchViewSearch(activeView, val));
			} else {
				clearTimer('throttle');
				dispatchViewSearch(activeView, val);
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

	const SHORTCUT_KEY_ALIASES: Record<string, readonly string[]> = {
		space: [' ', 'space', 'Space'],
		' ': [' ', 'space', 'Space'],
		deleteforward: ['Delete', 'KP_Delete'],
		delete: ['Delete', 'KP_Delete'],
		arrowup: ['ArrowUp'],
		up: ['ArrowUp'],
		arrowdown: ['ArrowDown'],
		down: ['ArrowDown'],
		arrowleft: ['ArrowLeft'],
		left: ['ArrowLeft'],
		arrowright: ['ArrowRight'],
		right: ['ArrowRight'],
		period: ['.', '>', 'period', 'greater'],
		'.': ['.', '>', 'period', 'greater'],
		comma: [',', '<', 'comma', 'less'],
		',': [',', '<', 'comma', 'less']
	};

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
		const target = sc.key.toLowerCase();
		const shiftOnlyAllowed =
			wantShift &&
			(target === 'return' || target === 'enter' || target === 'tab' || target.startsWith('arrow'));
		if (!wantCtrl && !wantAlt && !wantSuper && !shiftOnlyAllowed) return false;
		if (target === 'return' || target === 'enter') return isEnterKey(e.key);
		const aliases = SHORTCUT_KEY_ALIASES[target];
		if (aliases) return aliases.includes(e.key);
		return e.key.toLowerCase() === target;
	}

	function handleDropdownSelect(val: string) {
		dropdownValue = val;
		if (searchBarAccessory?.onChange) {
			searchBarAccessory.onChange(val);
		} else {
			sendFrameEvent(searchBarAccessory?.handlerId, [val]);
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

	function consumeKey(e: LauncherKeyEvent): true {
		e.preventDefault();
		return true;
	}

	function handleKeyDownCapture(e: LauncherKeyEvent) {
		if (!isOpen) return false;

		if (activeAlert) {
			if (e.key === 'Escape') {
				controller?.resolveAlert(false);
				return consumeKey(e);
			}
			if (isEnterKey(e.key)) {
				controller?.resolveAlert(true);
				return consumeKey(e);
			}
			return e.key === 'Tab' ? false : consumeKey(e);
		}

		if (actionPanelOpen) return Boolean(actionPopoverRef?.handleExternalKey?.(e));

		const isCtrl = e.ctrlKey;
		const lowerKey = e.key.toLowerCase();
		const isNext = e.key === 'ArrowDown' || (isCtrl && lowerKey === 'n');
		const isPrev = e.key === 'ArrowUp' || (isCtrl && lowerKey === 'p');

		if (dropdownOpen && searchBarAccessory && flatDropdownOptions.length > 0) {
			const ddLen = flatDropdownOptions.length;
			if (e.key === 'Escape' || e.key === 'Tab' || e.key === 'Backspace') {
				closeDropdown();
				return consumeKey(e);
			}
			if (isNext || isPrev) {
				dropdownIndex = (dropdownIndex + (isNext ? 1 : -1) + ddLen) % ddLen;
				return consumeKey(e);
			}
			if (isEnterKey(e.key)) {
				const opt = flatDropdownOptions[dropdownIndex];
				if (opt) handleDropdownSelect(opt.value);
				closeDropdown();
				return consumeKey(e);
			}
		}

		if (initialSelectionEligible && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End')) {
			initialSelectionEligible = false;
		}

		if (e.key === 'Escape') {
			if (dropdownOpen) closeDropdown();
			else if (pendingArgsItem) pendingArgsItem = null;
			else if (activeFrame && escapeBehavior !== 'close_window') popActiveFrame();
			else if (!dismissTopmostSurface()) closeLauncher();
			return consumeKey(e);
		}

		if (isCtrl && !e.altKey && !e.shiftKey && !activeFrame && /^[1-5]$/.test(e.key)) {
			const tab = LAUNCHER_TABS[Number(e.key) - 1];
			if (tab) {
				switchLauncherTab(tab.id);
				return consumeKey(e);
			}
		}

		if (isCtrl && lowerKey === 'k') {
			if (isCompacted) expandedFromCompact = true;
			if (currentActionPanel && flatActions.length > 0) toggleActionPanel();
			return consumeKey(e);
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
				return consumeKey(e);
			}
			if (currentActionPanel && flatActions.length > 0) {
				dropdownOpen = false;
				actionPanelOpen = true;
				return consumeKey(e);
			}
		}

		if (!dropdownOpen && !pendingArgsItem && activeView?.type !== 'form' && activeView?.type !== 'detail') {
			// Pressing Down in compact mode expands root search (Favorites + Suggestions)
			if (isCompacted && isNext) {
				expandedFromCompact = true;
				return consumeKey(e);
			}

			if (activeView?.type === 'grid') {
				if (e.key === 'Tab') {
					moveSelection(e.shiftKey ? -1 : 1);
					return consumeKey(e);
				}
				// Only hijack Left/Right for grid selection when the search bar is empty or Alt is held
				if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && (viewSearchText.length === 0 || e.altKey)) {
					moveSelection(e.key === 'ArrowRight' ? 1 : -1);
					return consumeKey(e);
				}
				if (isNext || isPrev) {
					moveGridVertical(isNext ? 1 : -1);
					return consumeKey(e);
				}
			} else {
				if (isNext || isPrev) {
					moveSelection(isNext ? 1 : -1);
					return consumeKey(e);
				}
				if (e.key === 'PageDown' || e.key === 'PageUp') {
					moveSelection(e.key === 'PageDown' ? 6 : -6);
					return consumeKey(e);
				}
				const curSearchLen = (activeFrame ? viewSearchText : query).length;
				if ((e.key === 'Home' || e.key === 'End') && (isCtrl || curSearchLen === 0)) {
					moveSelection(e.key === 'Home' ? -selectedIndex : getItemCount() - 1 - selectedIndex);
					return consumeKey(e);
				}
			}
		}

		return false;
	}

	function handleKeyDown(e: LauncherKeyEvent) {
		if (!isOpen || activeAlert || actionPanelOpen) return false;

		// Backspace on empty search inside a pushed view pops back (Vicinae behavior),
		// with a 300ms grace period after clearing text so holding Backspace doesn't eject you.
		if (
			e.key === 'Backspace' &&
			activeFrame &&
			viewSearchText.length === 0 &&
			Date.now() - lastNonEmptyInputAt > 300 &&
			activeView?.type !== 'form'
		) {
			popActiveFrame();
			return consumeKey(e);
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
					return consumeKey(e);
				}
			}
		}

		if (e.ctrlKey && isEnterKey(e.key)) {
			if (activeView?.type === 'form') {
				void triggerPrimaryAction();
				return consumeKey(e);
			}
			if (flatActions[1] && controller) {
				void runPanelAction(flatActions[1]);
				return consumeKey(e);
			}
		}

		if (isEnterKey(e.key) && activeView?.type !== 'form') {
			void triggerPrimaryAction();
			return consumeKey(e);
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

	const CATEGORY_ACCESSORY_LABELS: Record<string, string> = {
		app: 'Application', extension: 'Extension', clipboard: 'Clipboard', window: 'Window',
		calc: 'Calculator', emoji: 'Emoji', action: 'System', file: 'File',
		krunner: 'KRunner', script: 'Script', rofi: 'Rofi', web: 'Web'
	};
	const dialogHalign = $derived(isStartMenu ? 'start' : 'center');
	const dialogValign = $derived(screenPosition === 'center' ? 'center' : screenPosition === 'bottom-left' ? 'end' : 'start');
	const dialogMarginTop = $derived(screenPosition === 'center' || isStartMenu ? 0 : isTablet ? 40 : 120);
	const rootListWidth = $derived(Math.min(330, Math.round(activeDialogWidth * 0.43)));

	interface UnifiedListRow {
		readonly key: string;
		readonly flatIdx: number;
		readonly title: string;
		readonly subtitle?: string;
		readonly subtitleColor?: string;
		readonly icon?: IRIcon;
		readonly showIconSlot: boolean;
		readonly iconSlotSize: number;
		readonly iconSize: number;
		readonly iconFallback?: string;
		readonly accessories?: ReadonlyArray<IRListAccessory>;
		readonly fallbackAccessory?: string;
		readonly onActivate: () => void;
	}

	interface UnifiedListModel {
		readonly isRoot: boolean;
		readonly sections: ReadonlyArray<{
			readonly key: string;
			readonly title?: string;
			readonly subtitle?: string;
			readonly items: readonly UnifiedListRow[];
		}>;
		readonly itemCount: number;
		readonly isLoading: boolean;
		readonly loadingLabel: string;
		readonly splitActive: boolean;
		readonly renderDetail: boolean;
		readonly listWidth: number;
		readonly assetDir?: string;
		readonly detail?: IRListItemDetail | null;
	}

	const activeList = $derived.by<UnifiedListModel | null>(() => {
		const isRoot = !activeFrame;
		if (!isRoot && activeView?.type !== 'list') return null;

		const seenSec = new Map<string, number>();
		const seenItem = new Map<string, number>();
		let flatIdx = 0;

		if (isRoot) {
			const sections = rootSections.map((sec) => {
				const secKey = dedupeKey(seenSec, sec.id);
				return {
					key: `rsec-${secKey}`,
					title: sec.title,
					items: sec.items.map((item): UnifiedListRow => ({
						key: `root-${secKey}-${dedupeKey(seenItem, `${secKey}:${item.id}`)}`,
						flatIdx: flatIdx++,
						title: item.title,
						subtitle: item.subtitle,
						icon: item.irIcon ?? item.icon,
						showIconSlot: true,
						iconSlotSize: 24,
						iconSize: 22,
						iconFallback: 'apps',
						accessories: item.accessories,
						fallbackAccessory: CATEGORY_ACCESSORY_LABELS[item.category] ?? item.category,
						onActivate: () => void activateRootItem(item)
					}))
				};
			});
			return {
				isRoot: true,
				sections,
				itemCount: flatRootItems.length,
				isLoading: loading,
				loadingLabel: 'Searching…',
				splitActive: showRootDetail,
				renderDetail: Boolean(showRootDetail && activeRootDetail),
				listWidth: rootListWidth,
				detail: activeRootDetail
			};
		}

		const listView = activeView!;
		const isShowingDetail = listView.type === 'list' && Boolean(listView.isShowingDetail);
		const sections = filteredListSections.map((sec) => {
			const secKey = dedupeKey(seenSec, sec.id);
			return {
				key: `ls-${secKey}`,
				title: sec.title,
				subtitle: sec.subtitle,
				items: sec.items.map((item): UnifiedListRow => ({
					key: `li-${dedupeKey(seenItem, `${secKey}:${item.id}`)}`,
					flatIdx: flatIdx++,
					title: item.title,
					subtitle: item.subtitle,
					subtitleColor: item.subtitleColor,
					icon: item.icon,
					showIconSlot: Boolean(item.icon),
					iconSlotSize: 22,
					iconSize: 20,
					accessories: item.accessories,
					onActivate: () => runFrameAction(flattenActionPanel(item.actions ?? listView.actions)[0])
				}))
			};
		});
		return {
			isRoot: false,
			sections,
			itemCount: flatListItems.length,
			isLoading: Boolean(listView.isLoading),
			loadingLabel: 'Loading…',
			splitActive: isShowingDetail,
			renderDetail: isShowingDetail,
			listWidth: 300,
			assetDir: activeAssetDir,
			detail: selectedListItem?.detail ?? null
		};
	});
	let launcherWinCleanup: (() => void) | null = null;
	function handleLauncherWinBind(w: any | null): void {
		launcherWinCleanup?.();
		launcherWinCleanup = null;
		if (!w) return;
		const ret = modalTransition.attachWindow({ widget: w } as any);
		if (typeof ret === 'function') launcherWinCleanup = ret;
	}

	$effect(() => {
		const initW = fallbackDialogW;
		const initH = fallbackDialogH;
		const initAnchor = defaultAnchor;
		return registerLayer('launcher.overlay', {
			label: 'Launcher',
			description: 'Command palette and expandable start-menu launcher overlay',
			icon: 'search',
			group: 'Overlays',
			ownerModuleId: 'launcher',
			relatedPage: 'workspace/launcher',
			supportsWidth: true,
			supportsHeight: true,
			widthRange: { min: 520, max: 1100, step: 10 },
			heightRange: { min: 320, max: 760, step: 20 },
			defaults: {
				layer: 'overlay',
				anchor: initAnchor,
				margin: { top: 0, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'exclusive',
				inputMode: 'full',
				transition: 'auto',
				durationMs: 185,
				width: initW,
				height: initH
			}
		});
	});
</script>

{#snippet scrimButton()}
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
{/snippet}

{#if windowVisible}
<LayerSurface
	id="launcher.overlay"
	namespace="shell-launcher"
	title="Launcher"
	windowClass="lnch-window"
	anchorOverride={['top', 'bottom', 'left', 'right']}
	keymodeOverride={isOpen ? 'exclusive' : 'none'}
	defaults={{
		layer: 'overlay',
		anchor: ['top', 'bottom', 'left', 'right'],
		margin: { top: 0, right: 0, bottom: 0, left: 0 },
		exclusivity: 'ignore',
		keymode: 'exclusive',
		inputMode: 'full'
	}}
	{monitor}
	onWindowBind={handleLauncherWinBind}
	onkeydowncapture={handleKeyDownCapture}
	onkeydown={handleKeyDown}
>
	<overlay hexpand={true} vexpand={true}>
		{@render scrimButton()}

		<fixed
			type="overlay"
			overflow="visible"
			halign={dialogHalign}
			valign={dialogValign}
			margin-top={isTopStart ? startMarginEdge : dialogMarginTop}
			margin-start={isStartMenu ? startMarginLeft : 0}
			margin-bottom={isStartMenu && !isTopStart ? startMarginEdge : 0}
			{@attach modalTransition.attachStage}
		>
		<box
			class="shell-surface-popover lnch-dialog"
			class:entered={entered}
			class:compacted={isCompacted}
			class:closing={closing}
			class:tablet-mode={isTablet}
			class:start-menu={isStartMenu}
			class:expanded={isStartMenu && startBodyMounted}
			class:compact-anchor={isStartMenu && startBtnSize <= 36}
			class:mid-anchor={isStartMenu && startBtnSize > 36 && startBtnSize <= 44}
			overflow={isStartMenu ? 'hidden' : 'visible'}
			orientation="vertical"
			spacing={0}
			width-request={isStartMenu ? -1 : dialogWidth}
			onpointermovecapture={handleDialogPointerMove}
			{@attach modalTransition.attachDialog}
			{@attach ref((w) => (dialogWidget = w))}
			{@attach blurTarget(isStartMenu ? (startBodyMounted ? 'card' : 'pill') : 'modal')}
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
					onclick={popActiveFrame}
				>
					<MatIcon name="arrow_back" size={18} />
				</button>
			{/snippet}

			{#snippet searchFields()}
				{#if showSearchBar}
					<entry
						class="lnch-input shell-input-bare"
						aria-label={searchPlaceholder}
						width-chars={isStartMenu ? 1 : -1}
						{@attach setup((w) => {
							searchWidget = w;
							syncSearchEntry(activeFrame ? viewSearchText : query);
							if (isOpen) focusOrSelectSearchEntry(w);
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
					<button
						class="lnch-dd-trigger"
						class:active={dropdownOpen}
						tooltip={searchBarAccessory.tooltip}
						aria-label={searchBarAccessory.tooltip ?? activeDropdownOption?.title ?? 'Filter'}
						aria-expanded={dropdownOpen}
						valign="center"
						height-request={28}
						onclick={() => {
							actionPanelOpen = false;
							const nextOpen = !dropdownOpen;
							if (nextOpen) {
								const curIdx = flatDropdownOptions.findIndex((o) => o.value === activeDropdownValue);
								dropdownIndex = curIdx >= 0 ? curIdx : 0;
							}
							dropdownOpen = nextOpen;
						}}
					>
						<box orientation="horizontal" spacing={6} valign="center">
							{#if activeDropdownOption?.icon}
								<LauncherIcon icon={activeDropdownOption.icon} size={14} assetDir={activeAssetDir} />
							{/if}
							<label class="lnch-dd-label" label={activeDropdownOption?.title ?? 'Filter'} ellipsize="end" />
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
						onclick={toggleActionPanel}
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
									<MatIcon name="search" size={startBtnSize <= 36 ? 16 : startBtnSize <= 44 ? 18 : 19} />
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
					{#if activeList}
						<!-- Unified Root Search & Universal IR List View (with optional Split-Pane Detail) -->
						<box orientation="horizontal" spacing={0} hexpand={true} vexpand={true}>
							<scrolledwindow
								class="lnch-results-scroll"
								hexpand={!activeList.splitActive}
								width-request={activeList.splitActive ? activeList.listWidth : -1}
								vexpand={true}
								hscrollbar-policy="never"
								vscrollbar-policy="automatic"
								onwheelcapture={() => {
									pointerHoverAllowed = false;
								}}
								{@attach ref((w) => (activeScroller = w))}
							>
								<box
									class="lnch-results-list"
									orientation="vertical"
									spacing={2}
									hexpand={true}
									{@attach ref((w) => (activeScrollContent = w))}
								>
									{#if activeList.itemCount === 0}
										<box
											class="lnch-empty-state"
											orientation="vertical"
											spacing={6}
											halign="center"
											valign="center"
											vexpand={true}
										>
											{#if activeList.isLoading}
												<spinner spinning={true} />
												<label class="lnch-empty-title" label={activeList.loadingLabel} />
											{:else if activeList.isRoot}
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
											{:else if activeView?.type === 'list'}
												{@const emptyActions = flattenActionPanel(activeView.emptyView?.actions)}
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
														onclick={() => runFrameAction(emptyActions[0])}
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
											{/if}
										</box>
									{:else}
										{#each activeList.sections as sec (sec.key)}
											{#if sec.title}
												{#if sec.subtitle}
													<box orientation="horizontal" spacing={6} valign="center">
														<label class="lnch-section-header" label={sec.title} xalign={0} />
														<label class="caption muted" label={sec.subtitle} xalign={0} />
													</box>
												{:else}
													<label class="lnch-section-header" label={sec.title} xalign={0} />
												{/if}
											{/if}
											{#each sec.items as row (row.key)}
												<button
													class="lnch-result-btn"
													class:selected={row.flatIdx === selectedIndex}
													aria-label={row.title}
													hexpand={true}
													{@attach setup((w) => {
														rowWidgets.set(row.flatIdx, w);
														return () => {
															if (rowWidgets.get(row.flatIdx) === w) rowWidgets.delete(row.flatIdx);
														};
													})}
													onclick={() => {
														selectionSource = 'keyboard';
														selectedIndex = row.flatIdx;
														row.onActivate();
													}}
													onpointerenter={(e: any) => handleRowPointerEnter(row.flatIdx, e)}
												>
													<!-- Exact 38px single-line Vicinae ListItemDelegate -->
													<box orientation="horizontal" spacing={10} hexpand={true} valign="center">
														{#if row.showIconSlot}
															<box
																class="lnch-row-icon-slot"
																width-request={row.iconSlotSize}
																height-request={row.iconSlotSize}
																halign="center"
																valign="center"
															>
																<LauncherIcon
																	icon={row.icon}
																	size={row.iconSize}
																	assetDir={activeList.assetDir}
																	fallback={row.iconFallback}
																	radius={5}
																/>
															</box>
														{/if}
														<box orientation="horizontal" spacing={6} hexpand={true} valign="center">
															<label class="lnch-result-title" label={row.title} xalign={0} ellipsize="end" />
															{#if row.subtitle}
																<label
																	class="lnch-result-subtitle"
																	label={row.subtitle}
																	xalign={0}
																	ellipsize="end"
																	hexpand={true}
																	style={row.subtitleColor
																		? `color: ${resolveIRColor(row.subtitleColor)};`
																		: undefined}
																/>
															{/if}
														</box>
														{#if !activeList.splitActive && ((row.accessories && row.accessories.length > 0) || row.fallbackAccessory)}
															<box orientation="horizontal" spacing={6} valign="center">
																{#if row.accessories && row.accessories.length > 0}
																	{#each row.accessories as acc, aIdx (`acc-${aIdx}`)}
																		{#if acc.icon}
																			<LauncherIcon icon={acc.icon} size={14} assetDir={activeList.assetDir} />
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
																{:else if row.fallbackAccessory}
																	<label class="lnch-accessory-text" label={row.fallbackAccessory} />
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

							{#if activeList.renderDetail}
								<separator orientation="vertical" />
								<box class="lnch-split-detail" hexpand={true} vexpand={true}>
									<DetailView
										markdown={activeList.detail?.markdown ?? ''}
										metadata={activeList.detail?.metadata ?? []}
										isLoading={Boolean(activeList.detail?.isLoading)}
										compact={true}
										assetDir={activeList.assetDir}
										maxImageWidth={activeList.isRoot ? Math.max(200, dialogWidth - rootListWidth - 56) : undefined}
										primaryActionLabel={activeList.isRoot ? primaryAction?.title : undefined}
										primaryActionShortcut={activeList.isRoot ? formatShortcutLabel(primaryAction?.shortcut) || '↵' : undefined}
										onPrimaryAction={activeList.isRoot ? () => void triggerPrimaryAction() : undefined}
										onTagAction={activeList.isRoot ? undefined : handleTagAction}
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
							onActivateItem={(item) => runFrameAction(flattenActionPanel(item.actions ?? activeView.actions)[0])}
							onRunAction={(action) => runFrameAction(action)}
						/>
					{:else if activeView?.type === 'detail'}
						<DetailView
							markdown={activeView.markdown ?? ''}
							metadata={activeView.metadata ?? []}
							isLoading={Boolean(activeView.isLoading)}
							assetDir={activeAssetDir}
							onTagAction={handleTagAction}
						/>
					{:else if activeView?.type === 'form'}
						<FormView
							view={activeView}
							values={formValues}
							onValuesChange={(next) => {
								formValues = next;
							}}
							onFieldChange={(field, val) => sendFrameEvent(field.onChangeHandlerId, [val])}
							onFieldBlur={(field) => sendFrameEvent(field.onBlurHandlerId, [formValues[field.id]])}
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
							{#each [
								{ act: activeToast.secondaryAction, primary: false },
								{ act: activeToast.primaryAction, primary: true }
							] as item (item.primary ? 'primary' : 'secondary')}
								{#if item.act}
									<button
										class="lnch-footer-btn"
										class:primary={item.primary}
										valign="center"
										height-request={28}
										aria-label={item.act.title}
										onclick={() => runToastAction(item.act)}
									>
										<label class="lnch-footer-btn-label" label={item.act.title} />
									</button>
								{/if}
							{/each}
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
								onclick={toggleActionPanel}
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
				halign={dialogHalign}
				valign={dialogValign}
				margin-top={isTopStart ? startMarginEdge : dialogMarginTop}
				margin-start={isStartMenu ? startMarginLeft : 0}
				margin-bottom={isStartMenu && !isTopStart ? startMarginEdge : 0}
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
								{@const isSel = activeDropdownValue === opt.value}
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
										closeDropdown();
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
</LayerSurface>
{/if}
