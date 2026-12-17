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
	import { isReducedMotion, scaleDuration } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import { createModalTransition, getA11yStore, MatIcon } from '#ui';
	import { resolveIRColor } from './icons.ts';
	import {
		flattenActionPanel,
		formatShortcutLabel,
		type IRAction,
		type IRActionPanel,
		type IRDropdown,
		type IRDropdownOption,
		type IRGridItem,
		type IRListItem,
		type IRListSection,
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
		subscribeLauncherState,
		type LauncherModuleConfig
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
	const screenPosition = $derived<'center' | 'top'>(
		liveCfg.position === 'center' ? 'center' : 'top'
	);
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
	let loading = $state(false);
	let actionPanelOpen = $state(false);
	let dropdownOpen = $state(false);
	let formValues = $state<Record<string, unknown>>({});
	let pendingArgsItem = $state<SearchResult | null>(null);
	let pendingArgs = $state<Record<string, string>>({});
	let dropdownValue = $state('');
	let queryGen = 0;

	let dialogWidget: any = null;
	let searchWidget: any = null;
	let activeScroller: any = null;
	let actionPopoverRef = $state<any>(null);
	let syncingEntryText = false;
	let initialSelectionEligible = false;
	let lastFrameId = 'root';
	let lastNotifiedSelectionKey = '';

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

	const activeAssetDir = $derived(activeFrame?.assetDir);

	// Build Vicinae-style Root Search Sections: Favorites, Results/Suggestions, Fallbacks
	const rootSections = $derived.by<RootSection[]>(() => {
		if (activeFrame || isCompacted) return [];
		const q = query.trim();
		const allowed = controller
			? results.filter((r) => controller.isResultAllowedBySettings(r))
			: results;

		const sections: RootSection[] = [];

		if (!q) {
			const favs = (controller?.getFavoriteItems() ?? []) as LauncherSearchResult[];
			const favIds = new Set(favs.map((f) => f.id));
			if (favs.length > 0) {
				sections.push({ id: 'sec-favorites', title: 'Favorites', items: favs });
			}
			const suggestions = allowed.filter((r) => !favIds.has(r.id)).slice(0, 14);
			if (suggestions.length > 0) {
				sections.push({ id: 'sec-suggestions', title: 'Suggestions', items: suggestions });
			}
			return sections;
		}

		if (allowed.length > 0) {
			sections.push({ id: 'sec-results', title: 'Results', items: allowed });
		}

		const fallbacks = (controller?.getFallbackItems(q) ?? []) as LauncherSearchResult[];
		if (fallbacks.length > 0) {
			sections.push({ id: 'sec-fallbacks', title: 'Fallbacks', items: fallbacks });
		}

		return sections;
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
	const showRootDetail = $derived(!activeFrame && !isCompacted && Boolean(selectedRootItem?.detail));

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
			return { title: selectedRootItem.title, items };
		}
		return undefined;
	});

	const flatActions = $derived(flattenActionPanel(currentActionPanel));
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
			spring: {
				fromY: 16,
				exitY: 10,
				enterDurationSec: 0.30,
				enterBounce: 0.20,
				exitDurationSec: 0.16
			},
			onEntered: () => {
				searchWidget?.grab_focus?.();
				if (
					initialSelectionEligible &&
					!activeFrame &&
					query &&
					query === (overlayState.initialQuery ?? '')
				) {
					searchWidget?.select_region?.(0, -1);
				}
				if (dialogWidget) announce(dialogWidget, 'Launcher opened', 'medium');
			},
			onHidden: () => {
				results = [];
				expandedFromCompact = false;
				initialSelectionEligible = false;
			}
		}
	);

	$effect(() => {
		const open = isOpen;
		const seq = overlayState.openSeq;
		void seq;
		untrack(() => {
			if (open) {
				const initialQuery = overlayState.initialQuery ?? '';
				query = initialQuery;
				viewSearchText = '';
				expandedFromCompact = Boolean(initialQuery);
				initialSelectionEligible = Boolean(overlayState.selectAll && initialQuery);
				selectedIndex = 0;
				actionPanelOpen = false;
				dropdownOpen = false;
				pendingArgsItem = null;
				pendingArgs = {};
				syncSearchEntry(initialQuery);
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
				if (throttleTimer) {
					clearTimeout(throttleTimer);
					throttleTimer = null;
				}
				actionPanelOpen = false;
				dropdownOpen = false;
				pendingArgsItem = null;
				if (!windowVisible) {
					results = [];
					expandedFromCompact = false;
				}
				modalTransition.syncOpen(false);
			}
		});
	});

	$effect(() => {
		return () => {
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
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
				searchWidget?.grab_focus?.();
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

	// Reset state ONLY when the active frame ID actually changes — NEVER on extension re-renders!
	$effect(() => {
		const frameId = activeFrame?.id ?? 'root';
		if (frameId === lastFrameId) return;
		lastFrameId = frameId;
		untrack(() => {
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
			selectedIndex = 0;
			actionPanelOpen = false;
			dropdownOpen = false;
			dropdownValue = '';
			lastNotifiedSelectionKey = '';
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
					searchWidget?.grab_focus?.();
				});
			} else {
				lastDispatchedSearchText = '';
				queueMicrotask(() => {
					syncSearchEntry(query);
					searchWidget?.grab_focus?.();
				});
			}
		});
	});

	$effect(() => {
		if (!isOpen || activeFrame) return;
		if (isCompacted) {
			results = [];
			return;
		}
		const currentQuery = query;
		// When opening directly in expanded (non-compact) mode with an empty query, yield 1 idle tick
		// so the modal entrance glide paints Frame 1 smoothly before running the full provider query.
		if (!entered && currentQuery.trim().length === 0 && !isReducedMotion()) {
			let cancelled = false;
			const cancelIdle = scheduleIdle(() => {
				if (cancelled || !isOpen || activeFrame || isCompacted) return;
				void runRootSearch(currentQuery);
			});
			return () => {
				cancelled = true;
				cancelIdle();
			};
		}
		void runRootSearch(currentQuery);
	});

	// Notify extension host of selection changes ONLY when the selected item ID actually changes
	$effect(() => {
		const sid = activeFrame?.sessionId;
		if (!sid || !activeView) return;
		let handlerId: string | undefined;
		let itemId: string | null = null;
		if (activeView.type === 'list' && activeView.onSelectionChangeHandlerId) {
			handlerId = activeView.onSelectionChangeHandlerId;
			itemId = selectedListItem?.id ?? null;
		} else if (activeView.type === 'grid' && activeView.onSelectionChangeHandlerId) {
			handlerId = activeView.onSelectionChangeHandlerId;
			itemId = selectedGridItem?.id ?? null;
		}
		if (!handlerId) return;
		const key = `${sid}:${itemId ?? ''}`;
		if (key === lastNotifiedSelectionKey) return;
		lastNotifiedSelectionKey = key;
		untrack(() => {
			controller?.extensionRuntime.sendEvent(sid, handlerId, [itemId]);
		});
	});

	async function runRootSearch(q: string) {
		if (!launcher || !isOpen) {
			results = [];
			return;
		}
		const gen = ++queryGen;
		loading = true;
		let hasLocal = false;

		const applyBatch = (list: SearchResult[], isFinal: boolean) => {
			if (gen !== queryGen || !isOpen) return;
			const sliced = list.slice(0, maxResults) as LauncherSearchResult[];
			const prevId = hasLocal ? results[selectedIndex]?.id : undefined;
			results = sliced;
			if (prevId) {
				const kept = sliced.findIndex((r) => r.id === prevId);
				selectedIndex = kept >= 0 ? kept : Math.min(selectedIndex, Math.max(0, sliced.length - 1));
			} else {
				selectedIndex = 0;
			}
			hasLocal = true;
			if (isFinal) loading = false;
		};

		try {
			const list = await launcher.query(q, undefined, (batch, complete) => {
				applyBatch(batch, complete);
			});
			applyBatch(list, true);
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
			const estTop = idx * 40 + 26;
			const estBottom = estTop + 40;
			if (estTop < cur) {
				adj.set_value(Math.max(lower, estTop - 8));
			} else if (estBottom > cur + pageSize) {
				adj.set_value(Math.min(upper - pageSize, estBottom - pageSize + 8));
			}
		} catch {
			// ignore headless
		}
	}

	function moveSelection(delta: number) {
		const count = getItemCount();
		if (count === 0) return;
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
			activeView.pagination?.hasMore &&
			activeView.pagination.onLoadMoreHandlerId &&
			idx >= count - 3
		) {
			controller?.extensionRuntime.sendEvent(
				activeFrame.sessionId,
				activeView.pagination.onLoadMoreHandlerId,
				[]
			);
		}
	}

	async function activateRootItem(item: SearchResult | null | undefined) {
		if (!item || !controller) return;
		if (item.arguments && item.arguments.length > 0 && pendingArgsItem?.id !== item.id) {
			const requiredMissing = item.arguments.some((a) => a.required !== false);
			if (requiredMissing) {
				pendingArgsItem = item;
				pendingArgs = {};
				return;
			}
		}
		const argsToPass = pendingArgsItem?.id === item.id ? { ...pendingArgs } : undefined;
		pendingArgsItem = null;
		pendingArgs = {};
		await controller.openResult(item, argsToPass);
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
			selectedIndex = 0;
			return;
		}
		if (val.length > 0) lastNonEmptyInputAt = Date.now();
		viewSearchText = val;
		lastDispatchedSearchText = val;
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

	function matchActionShortcut(action: IRAction, e: LauncherKeyEvent): boolean {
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
			return key === 'Enter' || key === 'Return' || key === 'KP_Enter';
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

	function handleKeyDownCapture(e: LauncherKeyEvent) {
		if (!isOpen) return false;

		if (activeAlert) {
			if (e.key === 'Escape') {
				controller?.resolveAlert(false);
				e.preventDefault();
				return true;
			}
			if (e.key === 'Enter') {
				controller?.resolveAlert(true);
				e.preventDefault();
				return true;
			}
			return false;
		}

		if (actionPanelOpen) {
			return Boolean(actionPopoverRef?.handleExternalKey?.(e));
		}

		const isCtrl = e.ctrlKey;
		const lowerKey = e.key.toLowerCase();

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
				queueMicrotask(() => searchWidget?.grab_focus?.());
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
				const cols = activeView.columns ?? 5;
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
					moveSelection(cols);
					e.preventDefault();
					return true;
				}
				if (e.key === 'ArrowUp' || (isCtrl && lowerKey === 'p')) {
					moveSelection(-cols);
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

		// Match custom IRAction.shortcut bindings directly (e.g. Ctrl+C, Ctrl+Shift+C, Ctrl+X, Ctrl+R)
		if (flatActions.length > 0 && controller) {
			for (const act of flatActions) {
				if (matchActionShortcut(act, e)) {
					void runPanelAction(act);
					e.preventDefault();
					return true;
				}
			}
		}

		if (isCtrl && e.key === 'Enter') {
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

		if (e.key === 'Enter' && activeView?.type !== 'form') {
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

	function getRootFlatIdx(sectionIdx: number, itemIdx: number): number {
		let offset = 0;
		for (let i = 0; i < sectionIdx; i++) {
			offset += rootSections[i].items.length;
		}
		return offset + itemIdx;
	}

	function getListFlatIdx(sectionIdx: number, itemIdx: number): number {
		let offset = 0;
		for (let i = 0; i < sectionIdx; i++) {
			offset += filteredListSections[i].items.length;
		}
		return offset + itemIdx;
	}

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
<window
	class="lnch-window"
	layer="overlay"
	anchor={['top', 'bottom', 'left', 'right']}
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

		<fixed
			type="overlay"
			overflow="visible"
			halign="center"
			valign={screenPosition === 'center' ? 'center' : 'start'}
			margin-top={screenPosition === 'center' ? 0 : isTablet ? 40 : 120}
			{@attach modalTransition.attachStage}
		>
		<box
			class="shell-surface-popover lnch-dialog"
			class:entered={entered}
			class:compacted={isCompacted}
			class:closing={closing}
			class:tablet-mode={isTablet}
			orientation="vertical"
			spacing={0}
			width-request={dialogWidth}
			{@attach modalTransition.attachDialog}
			{@attach setup((w) => {
				dialogWidget = w;
				return () => {
					dialogWidget = null;
				};
			})}
			{@attach blurTarget('modal')}
			{@attach focusTrap({ active: () => isOpen })}
		>
			<!-- Vicinae 60px Flush Search Bar -->
			<box
				class="lnch-search-row"
				orientation="horizontal"
				spacing={10}
				height-request={60}
				valign="center"
			>
				{#if activeFrame}
					<button
						class="lnch-icon-btn"
						tooltip="Back"
						aria-label="Back"
						valign="center"
						halign="center"
						width-request={28}
						height-request={28}
						onclick={() => {
							if (activeFrame.source === 'extension' && activeFrame.sessionId) {
								controller?.extensionRuntime.popSession(activeFrame.sessionId);
							} else {
								controller?.popFrame();
							}
						}}
					>
						<MatIcon name="arrow_back" size={18} />
					</button>
				{/if}

				{#if showSearchBar}
					<entry
						class="lnch-input"
						aria-label={searchPlaceholder}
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
							dropdownOpen = !dropdownOpen;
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
			</box>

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

			<revealer
				transition-type="slide-down"
				transition-duration={scaleDuration(130)}
				reveal-child={!isCompacted}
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
						{@const rootListWidth = Math.min(330, Math.round(dialogWidth * 0.43))}
						<box orientation="horizontal" spacing={0} hexpand={true} vexpand={true}>
							<scrolledwindow
								class="lnch-results-scroll"
								hexpand={!showRootDetail}
								width-request={showRootDetail ? rootListWidth : -1}
								vexpand={true}
								hscrollbar-policy="never"
								vscrollbar-policy="automatic"
								{@attach setup((w) => {
									activeScroller = w;
									return () => {
										if (activeScroller === w) activeScroller = null;
									};
								})}
							>
								<box class="lnch-results-list" orientation="vertical" spacing={2} hexpand={true}>
									{#if flatRootItems.length === 0 && !loading}
										<box
											class="lnch-empty-state"
											orientation="vertical"
											spacing={6}
											halign="center"
											valign="center"
											vexpand={true}
										>
											<MatIcon name="search_off" size={28} />
											<label class="lnch-empty-title" label="No results found" />
										</box>
									{:else}
										{#each rootSections as sec, sIdx (`rsec-${sec.id}`)}
											<label class="lnch-section-header" label={sec.title} xalign={0} />
											{#each sec.items as item, iIdx (`root-${sec.id}-${item.id}-${iIdx}`)}
												{@const flatIdx = getRootFlatIdx(sIdx, iIdx)}
												<button
													class="lnch-result-btn"
													class:selected={flatIdx === selectedIndex}
													aria-label={item.title}
													hexpand={true}
													onclick={() => {
														selectedIndex = flatIdx;
														void activateRootItem(item);
													}}
													onpointerenter={() => {
														selectedIndex = flatIdx;
													}}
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
																				style={tagCol ? `color: ${tagCol}; border-color: ${tagCol};` : undefined}
																			/>
																		{/if}
																		{#if acc.text}
																			{@const txtStr = typeof acc.text === 'string' ? acc.text : acc.text.value}
																			<label class="lnch-accessory-text" label={txtStr} />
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

							{#if showRootDetail && selectedRootItem?.detail}
								<separator orientation="vertical" />
								<box class="lnch-split-detail" hexpand={true} vexpand={true}>
									<DetailView
										markdown={selectedRootItem.detail.markdown ?? ''}
										metadata={selectedRootItem.detail.metadata ?? []}
										isLoading={Boolean(selectedRootItem.detail.isLoading)}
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
								{@attach setup((w) => {
									activeScroller = w;
									return () => {
										if (activeScroller === w) activeScroller = null;
									};
								})}
							>
								<box class="lnch-results-list" orientation="vertical" spacing={2} hexpand={true}>
									{#if flatListItems.length === 0 && !activeView.isLoading}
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
										</box>
									{:else}
										{#each filteredListSections as sec, sIdx (`ls-${sec.id}-${sIdx}`)}
											{#if sec.title}
												<box orientation="horizontal" spacing={6} valign="center">
													<label class="lnch-section-header" label={sec.title} xalign={0} />
													{#if sec.subtitle}
														<label class="caption muted" label={sec.subtitle} xalign={0} />
													{/if}
												</box>
											{/if}
											{#each sec.items as item, iIdx (`li-${item.id}-${iIdx}`)}
												{@const flatIdx = getListFlatIdx(sIdx, iIdx)}
												<button
													class="lnch-result-btn"
													class:selected={flatIdx === selectedIndex}
													aria-label={item.title}
													hexpand={true}
													onclick={() => {
														selectedIndex = flatIdx;
														const act = flattenActionPanel(item.actions ?? activeView.actions)[0];
														if (act && controller) {
															void controller.executeAction(act, {
																sessionId: activeFrame.sessionId
															});
														}
													}}
													onpointerenter={() => {
														selectedIndex = flatIdx;
													}}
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
																			style={tagCol ? `color: ${tagCol}; border-color: ${tagCol};` : undefined}
																		/>
																	{/if}
																	{#if acc.date}
																		<label class="lnch-accessory-text" label={formatAccessoryDate(acc.date)} />
																	{/if}
																	{#if acc.text}
																		{@const txtVal = typeof acc.text === 'string' ? acc.text : acc.text.value}
																		<label class="lnch-accessory-text" label={txtVal} />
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
							assetDir={activeAssetDir}
							onSelectIndex={(idx) => {
								selectedIndex = idx;
							}}
							onActivateItem={(item) => {
								const act = flattenActionPanel(item.actions ?? activeView.actions)[0];
								if (act && controller) {
									void controller.executeAction(act, { sessionId: activeFrame.sessionId });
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
							onSubmit={() => void triggerPrimaryAction()}
						/>
					{/if}
				</box>

				<!-- Vicinae 40px Flush Footer Status Bar (toggleable via settings; always shown for active Toast) -->
				{#if showFooter || activeToast}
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
						margin-bottom={showFooter || activeToast ? 46 : 10}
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
								queueMicrotask(() => searchWidget?.grab_focus?.());
							}}
						/>
					</revealer>
				</overlay>
			</revealer>
		</box>
		</fixed>

		<!-- ConfirmAlert Modal Overlay -->
		{#if activeAlert}
			<box type="overlay" class="lnch-alert-backdrop" halign="center" valign="center">
				<box class="lnch-alert-card" orientation="vertical" spacing={10} width-request={360}>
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
				halign="center"
				valign={screenPosition === 'center' ? 'center' : 'start'}
				margin-top={screenPosition === 'center' ? 0 : isTablet ? 40 : 120}
				width-request={dialogWidth}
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
							{#each flatDropdownOptions as opt (`ddopt-${opt.value}`)}
								{@const isSel =
									(dropdownValue ||
										searchBarAccessory.value ||
										searchBarAccessory.defaultValue ||
										flatDropdownOptions[0]?.value) === opt.value}
								<button
									class="lnch-action-row"
									class:selected={isSel}
									hexpand={true}
									onclick={() => {
										handleDropdownSelect(opt.value);
										dropdownOpen = false;
										queueMicrotask(() => searchWidget?.grab_focus?.());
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
