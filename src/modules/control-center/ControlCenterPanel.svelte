<script module lang="ts">
	import type { Component } from 'svelte';

	/** Module-level caches of lazy-loaded tile & subpage components so opening/navigating never flashes or stalls. */
	const subpageComponentCache = new Map<string, Component<any>>();
	const tileComponentCache = new Map<string, Component<any>>();
	/** Cached user avatar path (`undefined` = unresolved, `null` = none found) to avoid sync probes on remount. */
	let cachedUserAvatarPath: string | null | undefined = undefined;
	/** Brief page memory across quick close/reopen cycles. */
	let lastClosedAt = 0;
	const PAGE_MEMORY_MS = 15_000;
</script>

<script lang="ts">
	/* global AbortController, AbortSignal */
	/**
	 * Modular Control Center Panel (`src/modules/control-center/ControlCenterPanel.svelte`).
	 *
	 * - Responsive 8-column spring DnD grid via shared `createEditableGridDnd` & `<EditableGridStage>`.
	 * - True lazy subpage stack & inline quick-expand drawer via `useDelayedPresence` + `useLazySurfaceComponent`.
	 * - Keyboard & touch ergonomics: `Alt+Left`, `Backspace`, `Escape`, `Page_Up`/`Page_Down`/`Ctrl+Tab`, swipe-back.
	 */
	import { onDestroy, untrack } from 'svelte';
	import { call, getProp, t } from '#sys/dbus';
	import { env, paths } from '#sys/desktop';
	import { readText, stat } from '#sys/fs';
	import { announce, collectFocusableChildren } from '#ui/a11y';
	import { createSortableGrid, swipeToDismiss, swipeTracker } from '#ui/gestures';
	import { isReducedMotion, scaleDuration } from '#ui/motion';
	import { isFocusedEditable, isWidgetRtl, ref, setup } from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext, PresentationMode } from '#host';
	import type { CompositorContract, InputModeContract, NotificationsContract } from './deps.types.ts';
	import {
		A11yQuickPanel,
		buildEditableGridMenuItems,
		ControlTile,
		CoverImage,
		createEditableGridDnd,
		EditableGridHeader,
		EditableGridStage,
		formatUptime,
		getA11yStore,
		getSharedWmBusClient,
		MatIcon,
		measureBounds,
		PopoverHeader,
		PresentationScope,
		resolveActiveModuleHandle,
		resolveGlance,
		ShellBoundary,
		SurfaceFrame,
		useCapability,
		useDelayedPresence,
		useLazySurfaceComponent,
		type ContextMenuItem,
		hasSurface,
		resolveSurfaceLoader
	} from '#ui';
	import type { ViewHeader } from '#ui';
	import {
		ADD_SUBPAGE_ID,
		CC_GRID_COLS,
		ccGrid,
		computeResponsiveGridWidth,
		type CcTileRowSpan,
		type CcTileSpan
	} from './cc-grid.svelte.ts';

	const TILE_HEIGHT = 52;
	const ROW_GAP = 8;
	const VIRTUAL_META: Record<string, { label: string; icon: string; description: string }> = {
		dnd: { label: 'Do Not Disturb', icon: 'do_not_disturb_on', description: 'Silence notification alerts and popups' },
		'display-profiles': { label: 'Displays', icon: 'desktop_windows', description: 'Resolution, refresh rate, scaling, and VRR' },
		a11y: { label: 'Accessibility', icon: 'accessibility_new', description: 'Motion, contrast, text scaling, and assistive tools' }
	};

	function resolveCompositorName(comp: CompositorContract | null | undefined): string {
		const raw = String((comp as { name?: string } | null | undefined)?.name || comp?.id || '').trim();
		if (!raw) return 'wayland';
		const clean = raw.replace(/^compositor\./i, '');
		return clean === 'wayland-generic' ? 'wayland' : clean;
	}

	let {
		ctx = null,
		presentation = 'popover',
		active = true,
		subpage = null,
		monitorWidth = 1280,
		monitorHeight = 900,
		onClose,
		onclose,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
		presentation?: PresentationMode;
		active?: boolean;
		subpage?: string | null;
		monitorWidth?: number;
		monitorHeight?: number;
		onClose?: () => void;
		onclose?: () => void;
		onBack?: () => void;
		onback?: () => void;
	} = $props();

	const activeCtx = $derived(ctx ?? ccGrid.ctx);
	const compositor = $derived(
		(getSharedWmBusClient(activeCtx) as unknown as CompositorContract | undefined) ?? ccGrid.compositor
	);
	const compositorName = $derived(resolveCompositorName(compositor));
	const a11yStore = getA11yStore();
	const inputModeCap = useCapability<InputModeContract>(() => activeCtx, null, 'input-mode');
	const notifCap = useCapability<NotificationsContract>(() => activeCtx, null, 'notifications');
	const inputMode = $derived(inputModeCap.value ?? ccGrid.inputMode);
	const notifications = $derived(notifCap.value ?? ccGrid.notifications);
	const gridWidth = $derived(computeResponsiveGridWidth(monitorWidth, ccGrid.config.maxWidth));
	const gridMaxHeight = $derived(Math.max(240, Math.min(640, monitorHeight - 180)));

	const username = env.user || 'user';
	const hostname = env.host || 'wayland';
	const homeDir = paths.home();
	let uptimeMinutes = $state(0);
	let uptimeLoaded = $state(false);
	let userAvatarPath = $state<string | null>(cachedUserAvatarPath ?? null);
	const headerSubtitle = $derived(
		uptimeLoaded ? `${compositorName} · up ${formatUptime(uptimeMinutes)}` : compositorName
	);

	async function existingAvatarFile(filePath: string | null | undefined, signal?: AbortSignal): Promise<string | null> {
		const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
		if (!trimmed) return null;
		try {
			const info = await stat(trimmed, { signal });
			if (info?.kind === 'file') return trimmed;
		} catch { /* ignore */ }
		return null;
	}

	// Resolve user profile photo once per session when panel becomes active
	$effect(() => {
		if (!active) return;
		if (cachedUserAvatarPath !== undefined) {
			userAvatarPath = cachedUserAvatarPath;
			return;
		}
		let cancelled = false;
		const ac = new AbortController();
		void (async () => {
			for (const candidate of [
				homeDir ? `${homeDir}/.face` : '',
				homeDir ? `${homeDir}/.face.icon` : '',
				`/var/lib/AccountsService/icons/${username}`
			]) {
				if (cancelled) return;
				const found = await existingAvatarFile(candidate, ac.signal);
				if (cancelled) return;
				if (found) {
					cachedUserAvatarPath = found;
					userAvatarPath = found;
					return;
				}
			}
			cachedUserAvatarPath = null;
			try {
				const timeout = () => AbortSignal.any([ac.signal, AbortSignal.timeout(1200)]);
				const objPath = await call<string>(
					{ bus: 'system', name: 'org.freedesktop.Accounts', path: '/org/freedesktop/Accounts', iface: 'org.freedesktop.Accounts' },
					'FindUserByName',
					[username],
					[t.str],
					timeout()
				);
				if (cancelled || typeof objPath !== 'string' || !objPath.startsWith('/org/freedesktop/Accounts/')) return;
				const iconPath = await getProp<unknown>(
					{ bus: 'system', name: 'org.freedesktop.Accounts', path: objPath, iface: 'org.freedesktop.Accounts.User' },
					'IconFile',
					timeout()
				);
				if (cancelled) return;
				const valid = await existingAvatarFile(typeof iconPath === 'string' ? iconPath : '', ac.signal);
				if (!cancelled && valid) {
					cachedUserAvatarPath = valid;
					userAvatarPath = valid;
				}
			} catch { /* AccountsService unavailable */ }
		})();
		return () => { cancelled = true; ac.abort(); };
	});

	// Sync active state & initial subpage requested from IPC/caller
	$effect(() => {
		const isOpenNow = active;
		const requestedSub = subpage;
		untrack(() => {
			ccGrid.isOpen = isOpenNow;
			if (!isOpenNow) {
				lastClosedAt = Date.now();
				ccGrid.resetSubpages();
				ccGrid.toggleEditMode(false);
				return;
			}
			ccGrid.setPage(lastClosedAt > 0 && Date.now() - lastClosedAt > PAGE_MEMORY_MS ? 0 : ccGrid.activePage);
			if (requestedSub === 'edit') ccGrid.toggleEditMode(true);
			else if (requestedSub === 'add') ccGrid.openSubpage(ADD_SUBPAGE_ID);
			else if (requestedSub) ccGrid.openSubpage(requestedSub);
			else {
				ccGrid.resetSubpages();
				ccGrid.toggleEditMode(false);
			}
		});
		return () => {
			untrack(() => {
				ccGrid.isOpen = false;
				ccGrid.resetSubpages();
				ccGrid.toggleEditMode(false);
			});
		};
	});

	// Read /proc/uptime asynchronously whenever panel becomes active (zero idle polling)
	$effect(() => {
		if (!active) return;
		let cancelled = false;
		void readText('/proc/uptime')
			.then((txt) => {
				if (cancelled || !txt) return;
				const secs = parseFloat(txt.trim().split(/\s+/)[0] ?? '0');
				if (Number.isFinite(secs) && secs >= 0) {
					uptimeMinutes = Math.floor(secs / 60);
					uptimeLoaded = true;
				}
			})
			.catch(() => {});
		return () => { cancelled = true; };
	});

	// Seed from module-level tile cache + single-batch reactive update
	const initialTiles: Record<string, Component<any>> = {};
	for (const [k, v] of tileComponentCache) initialTiles[k] = v;
	let loadedTiles = $state.raw<Record<string, Component<any>>>(initialTiles);
	const tileLoading = new Set<string>();
	const tileFailed = new Set<string>();
	let reloadRev = $state(0);
	let destroyed = false;

	$effect(() => {
		const c = activeCtx;
		if (!c) return;
		return c.on('host:module-reloaded', (ev: any) => {
			const id = typeof ev?.id === 'string' ? ev.id : typeof ev?.moduleId === 'string' ? ev.moduleId : '';
			if (!id) return;
			subpageComponentCache.delete(id);
			tileComponentCache.delete(id);
			tileLoading.delete(id);
			tileFailed.delete(id);
			const cur = untrack(() => loadedTiles);
			if (id in cur) {
				const next = { ...cur };
				delete next[id];
				loadedTiles = next;
			}
			reloadRev += 1;
		});
	});

	let panelRoot: any = null;
	let rootBoxWidget: any = null;
	let subpageWrapWidget: any = null;
	let addPageBtnWidget: any = null;
	const tileWrapWidgets = new Map<string, any>();
	const pageTabWidgets = new Map<number, any>();
	let dragHoverPage = $state<number | 'new' | null>(null);
	let dragEdgeTarget = $state<'prev' | 'next' | null>(null);
	let overscrollBounce = $state<'left' | 'right' | null>(null);
	let bounceTimer: ReturnType<typeof setTimeout> | null = null;
	let inlineSwitchTimer: ReturnType<typeof setTimeout> | null = null;
	let subpageFocusTimer: ReturnType<typeof setTimeout> | null = null;

	onDestroy(() => {
		destroyed = true;
		if (bounceTimer !== null) clearTimeout(bounceTimer);
		if (inlineSwitchTimer !== null) clearTimeout(inlineSwitchTimer);
		if (subpageFocusTimer !== null) clearTimeout(subpageFocusTimer);
		pageTabWidgets.clear();
		tileWrapWidgets.clear();
		addPageBtnWidget = null;
	});

	const resolveHandle = (id: string): ActiveModuleHandle | undefined =>
		resolveActiveModuleHandle(activeCtx, id) ?? ccGrid.resolveModuleHandle(id);

	function getTileMeta(id: string): { label: string; icon: string; description: string } {
		const meta = resolveHandle(id)?.def.meta;
		if (meta) return { label: meta.label, icon: meta.icon ?? 'widgets', description: meta.description ?? '' };
		if (VIRTUAL_META[id]) return VIRTUAL_META[id];
		return {
			label: id.split('-').map((s) => (s ? s[0].toUpperCase() + s.slice(1) : '')).join(' '),
			icon: 'widgets',
			description: ''
		};
	}

	$effect(() => {
		void activeCtx;
		void reloadRev;
		const items = ccGrid.activeItems;
		const currentLoaded = untrack(() => loadedTiles);
		const missing: { id: string; loader: () => Promise<any> }[] = [];
		const cachedHits: Record<string, any> = {};
		let hasCachedHits = false;

		for (const item of items) {
			const id = item.id;
			if (currentLoaded[id] || tileLoading.has(id) || tileFailed.has(id)) continue;
			const cached = tileComponentCache.get(id);
			if (cached) {
				cachedHits[id] = cached;
				hasCachedHits = true;
				continue;
			}
			const loader = resolveSurfaceLoader(resolveHandle(id), 'card');
			if (!loader) continue;
			tileLoading.add(id);
			missing.push({ id, loader });
		}

		if (hasCachedHits) loadedTiles = { ...currentLoaded, ...cachedHits };
		if (missing.length === 0) return;

		void Promise.all(
			missing.map(({ id, loader }) =>
				Promise.resolve()
					.then(() => loader())
					.then((mod) => {
						tileLoading.delete(id);
						const comp = mod?.default ?? mod;
						if (comp) tileComponentCache.set(id, comp);
						return [id, comp] as const;
					})
					.catch((err) => {
						tileLoading.delete(id);
						tileFailed.add(id);
						console.error(`[shell:control-center] Failed loading tile "${id}":`, err);
						return [id, null] as const;
					})
			)
		).then((results) => {
			const batch: Record<string, any> = {};
			let any = false;
			for (const [id, comp] of results) {
				if (comp) { batch[id] = comp; any = true; }
			}
			if (any && !destroyed) loadedTiles = { ...untrack(() => loadedTiles), ...batch };
		});
	});

	// Subpage + Inline delayed presence & cached lazy loaders
	const reducedMotion = $derived(Boolean(a11yStore.current.reduceMotion) || isReducedMotion());
	const subpageTransitionMs = $derived(reducedMotion ? 0 : scaleDuration(180));
	const inlineTransitionMs = $derived(reducedMotion ? 0 : scaleDuration(190));

	const subpagePresence = useDelayedPresence(
		() => ccGrid.activeSubpage,
		() => subpageTransitionMs,
		(prev, next, transitionMs) => {
			if (subpageFocusTimer !== null) {
				clearTimeout(subpageFocusTimer);
				subpageFocusTimer = null;
			}
			subpageWrapWidget?.set_opacity?.(1);
			if (prev === next) return;
			subpageFocusTimer = setTimeout(() => {
				subpageFocusTimer = null;
				if (destroyed || !panelRoot) return;
				if (next !== null && subpageWrapWidget) {
					collectFocusableChildren(subpageWrapWidget)[0]?.grab_focus?.();
				} else if (next === null && rootBoxWidget) {
					const pref = ccGrid.editMode && ccGrid.selectedId ? tileWrapWidgets.get(ccGrid.selectedId) : null;
					((pref ? collectFocusableChildren(pref)[0] : null) ?? collectFocusableChildren(rootBoxWidget)[0])?.grab_focus?.();
				}
			}, next !== null ? 24 : Math.max(24, transitionMs + 10));
		}
	);
	const renderedSubpage = $derived(subpagePresence.renderedId);

	const subpageLoader = useLazySurfaceComponent({
		getId: () => renderedSubpage,
		getReloadRev: () => reloadRev,
		cache: subpageComponentCache,
		resolveLoader: (id) => resolveSurfaceLoader(resolveHandle(id), 'detail'),
		skipIds: [ADD_SUBPAGE_ID],
		builtinIds: ['a11y'],
		missingMessage: (id) => `Module "${id}" does not provide a subpage panel.`,
		timeoutMessage: (id) => `Timed out loading "${id}" subpage.`
	});

	const inlinePresence = useDelayedPresence(
		() => ccGrid.inlineExpandedId,
		() => inlineTransitionMs
	);
	const renderedInlineId = $derived(inlinePresence.renderedId);

	let inlineView = $state.raw<ViewHeader | null>(null);
	function handleInlineHeader(header: ViewHeader | null): void {
		inlineView = header;
	}
	const inlineLoader = useLazySurfaceComponent({
		getId: () => renderedInlineId,
		getReloadRev: () => reloadRev,
		cache: subpageComponentCache,
		resolveLoader: (id) => resolveSurfaceLoader(resolveHandle(id), 'detail'),
		builtinIds: ['a11y'],
		missingMessage: (id) => `Module "${id}" does not provide a detail panel.`,
		timeoutMessage: (id) => `Timed out loading "${id}" detail.`
	});

	let inlineSwitching = $state(false);
	let lastInlineId: string | null = null;
	$effect(() => {
		const id = renderedInlineId;
		const prev = lastInlineId;
		lastInlineId = id;
		if (inlineSwitchTimer !== null) { clearTimeout(inlineSwitchTimer); inlineSwitchTimer = null; }
		if (prev !== null && id !== null && prev !== id && !reducedMotion) {
			inlineSwitching = true;
			inlineSwitchTimer = setTimeout(() => { inlineSwitchTimer = null; inlineSwitching = false; }, 30);
		} else {
			inlineSwitching = false;
		}
	});

	function triggerOverscrollBounce(dir: 'left' | 'right'): void {
		if (reducedMotion) return;
		if (bounceTimer !== null) clearTimeout(bounceTimer);
		overscrollBounce = dir;
		bounceTimer = setTimeout(() => { bounceTimer = null; overscrollBounce = null; }, 160);
	}

	const attachPanelRoot = ref((w: any) => { panelRoot = w; });
	const attachRootBox = ref((w: any) => { rootBoxWidget = w; });
	const attachSubpageWrap = ref((w: any) => { subpageWrapWidget = w; });
	const attachAddPageBtn = ref((w: any) => { addPageBtnWidget = w; });

	const attachPageTabWidget = (p: number) =>
		setup((w: any) => {
			pageTabWidgets.set(p, w);
			return () => { if (pageTabWidgets.get(p) === w) pageTabWidgets.delete(p); };
		});

	const attachTileWidget = (id: string) =>
		setup((w: any) => {
			tileWrapWidgets.set(id, w);
			return () => { if (tileWrapWidgets.get(id) === w) tileWrapWidgets.delete(id); };
		});

	function hitTestBounds(widget: any, gridWidget: any, px: number, py: number, pad = 6): boolean {
		const rect = measureBounds(widget, gridWidget);
		if (!rect) return false;
		return (
			px >= rect.x - pad && px <= rect.x + rect.width + pad &&
			py >= rect.y - pad && py <= rect.y + rect.height + pad
		);
	}

	function hitTestPageTarget(px: number, py: number, gridWidget: any): number | 'new' | null {
		for (const [p, widget] of pageTabWidgets) {
			if (p !== ccGrid.activePage && hitTestBounds(widget, gridWidget, px, py, 10)) return p;
		}
		return hitTestBounds(addPageBtnWidget, gridWidget, px, py, 10) ? 'new' : null;
	}

	function hitTestEdgeTarget(px: number, py: number): 'prev' | 'next' | null {
		if (py < -12) return null;
		if (px <= 18 && ccGrid.activePage > 0) return 'prev';
		if (px >= gridWidth - 18) return 'next';
		return null;
	}

	const attachToastSwipe = swipeToDismiss({
		direction: 'both',
		threshold: 64,
		enabled: () => ccGrid.lastToast !== null,
		onDismiss: () => ccGrid.dismissToast()
	});

	$effect(() => {
		const toast = ccGrid.lastToast;
		if (toast && panelRoot) announce(panelRoot, toast.title, 'medium');
	});

	const attachSwipeBack = swipeTracker({
		orientation: 'horizontal',
		allowMouseDrag: false,
		rtlAware: true,
		snapPoints: [0, 1],
		enabled: () => ccGrid.activeSubpage !== null,
		getInitialProgress: () => 0,
		onUpdate: (progress) => {
			subpageWrapWidget?.set_opacity?.(Math.max(0.35, 1 - Math.max(0, Math.min(1, progress)) * 0.55));
		},
		onEnd: ({ to }) => {
			subpageWrapWidget?.set_opacity?.(1);
			if (to >= 0.5 && ccGrid.activeSubpage !== null) handleBack();
		}
	});

	let lastPageWheelAt = 0;
	function handlePageWheel(ev: { dx?: number; dy?: number; deltaX?: number; deltaY?: number; preventDefault?: () => void }): boolean {
		if (ccGrid.activeSubpage !== null || ccGrid.editMode || ccGrid.pageCount <= 1) return false;
		const dx = Number(ev?.dx ?? ev?.deltaX ?? 0);
		const dy = Number(ev?.dy ?? ev?.deltaY ?? 0);
		const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
		if (Math.abs(delta) < 0.05) return false;
		ev?.preventDefault?.();
		const now = Date.now();
		if (now - lastPageWheelAt < 220) return true;
		lastPageWheelAt = now;
		if (delta > 0) {
			if (ccGrid.activePage >= ccGrid.pageCount - 1) triggerOverscrollBounce('right');
			else ccGrid.nextPage();
		} else {
			if (ccGrid.activePage === 0) triggerOverscrollBounce('left');
			else ccGrid.prevPage();
		}
		return true;
	}

	const attachPageSwipe = swipeTracker({
		orientation: 'horizontal',
		allowMouseDrag: false,
		rtlAware: true,
		snapPoints: [-1, 0, 1],
		enabled: () => ccGrid.activeSubpage === null && !ccGrid.editMode && ccGrid.pageCount > 1,
		getInitialProgress: () => 0,
		onUpdate: () => {},
		onEnd: ({ to }) => {
			if (ccGrid.activeSubpage !== null || ccGrid.editMode) return;
			if (to >= 0.5) ccGrid.prevPage();
			else if (to <= -0.5) ccGrid.nextPage();
		}
	});

	function handleClose(): void {
		ccGrid.resetSubpages();
		ccGrid.toggleEditMode(false);
		const cb = onClose ?? onclose;
		if (cb) cb();
		else activeCtx?.emit('panel:close', { id: 'control-center' });
	}

	function handleBack(): void {
		if (ccGrid.popSubpage()) {
			announce(panelRoot, 'Returned to Control Center', 'medium');
			return;
		}
		(onBack ?? onback ?? handleClose)();
	}

	const dnd = createEditableGridDnd<string>({
		cols: CC_GRID_COLS,
		getWidth: () => gridWidth,
		rowHeight: TILE_HEIGHT,
		colGap: 8,
		rowGap: ROW_GAP,
		cssPrefix: 'cc',
		defaultPreviewSpan: 4,
		defaultPreviewRowSpan: 1,
		enabled: () => ccGrid.editMode && ccGrid.activeSubpage === null,
		getItems: () => ccGrid.activeItems,
		getAllowedSpans: (id) => ccGrid.getAllowedSpans(id),
		getAllowedRowSpans: (id) => ccGrid.getAllowedRowSpans(id),
		getSelectedId: () => ccGrid.selectedId,
		setSelectedId: (id) => { ccGrid.selectedId = id; },
		onDragStart: () => { dragHoverPage = null; dragEdgeTarget = null; },
		onDragMove: (_id, px, py, gridWidget) => {
			const tabHit = hitTestPageTarget(px, py, gridWidget);
			dragHoverPage = tabHit;
			dragEdgeTarget = tabHit === null ? hitTestEdgeTarget(px, py) : null;
		},
		onExternalDrop: (id, px, py, gridWidget) => {
			const tabHit = hitTestPageTarget(px, py, gridWidget);
			const edgeHit = tabHit === null ? hitTestEdgeTarget(px, py) : null;
			dragHoverPage = null;
			dragEdgeTarget = null;
			if (tabHit === 'new') return ccGrid.moveToPage(id, ccGrid.pageCount, true);
			if (typeof tabHit === 'number') return ccGrid.moveToPage(id, tabHit, true);
			if (edgeHit === 'prev' && ccGrid.activePage > 0) return ccGrid.moveToPage(id, ccGrid.activePage - 1, true);
			if (edgeHit === 'next') return ccGrid.moveToPage(id, ccGrid.activePage + 1, true);
			return false;
		},
		onMoveCommit: (id, targetIdx) => ccGrid.moveToIndex(id, targetIdx),
		onDragRelease: () => { dragHoverPage = null; dragEdgeTarget = null; },
		onDragEnd: () => { dragHoverPage = null; dragEdgeTarget = null; },
		onResizeCommit: (id, span) => ccGrid.setSpan(id, span as CcTileSpan),
		onResizeCommit2D: (id, span, rSpan) => ccGrid.setSpan2D(id, span as CcTileSpan, rSpan as CcTileRowSpan),
		onDelete: (id) => ccGrid.removeTile(id),
		onUndo: () => ccGrid.undo(),
		onExitEditMode: () => ccGrid.toggleEditMode(false)
	});

	function resetDragState(): void {
		dnd.reset();
		dragHoverPage = null;
		dragEdgeTarget = null;
	}

	const pageIndices = $derived(Array.from({ length: ccGrid.pageCount }, (_, i) => i));
	const staticPageGrids = $derived(
		pageIndices.map((p) =>
			createSortableGrid<string>({
				cols: CC_GRID_COLS,
				fixedWidth: gridWidth,
				rowHeight: TILE_HEIGHT,
				colGap: 8,
				rowGap: ROW_GAP,
				enabled: () => false,
				getItems: () => ccGrid.getPlacedForPage(p)
			})
		)
	);

	$effect(() => {
		void ccGrid.activeItems;
		void ccGrid.activePage;
		const editing = ccGrid.editMode;
		void ccGrid.activeSubpage;
		untrack(() => {
			dnd.controller.sync();
			if (!editing) {
				ccGrid.selectedId = null;
				dnd.controller.cancel();
			}
		});
	});

	$effect(() => {
		void ccGrid.allActiveItems;
		void gridWidth;
		const editing = ccGrid.editMode;
		const grids = staticPageGrids;
		if (editing) return;
		untrack(() => { for (const g of grids) g.sync(); });
	});

	function handleKeyDownCapture(e: { key: string; altKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }): boolean {
		if (e.key === 'Escape') {
			if (isFocusedEditable(panelRoot)) return false;
			if (ccGrid.activeSubpage !== null) { handleBack(); return true; }
			if (ccGrid.inlineExpandedId !== null) { ccGrid.closeInline(); return true; }
			if (ccGrid.editMode) {
				if (ccGrid.selectedId) { ccGrid.selectedId = null; return true; }
				ccGrid.toggleEditMode(false);
				resetDragState();
				return true;
			}
			handleClose();
			return true;
		}
		const backKey = isWidgetRtl(panelRoot) ? 'ArrowRight' : 'ArrowLeft';
		if (e.altKey && e.key === backKey && ccGrid.activeSubpage !== null) { handleBack(); return true; }
		if (e.key === 'Backspace' && ccGrid.activeSubpage !== null && !isFocusedEditable(panelRoot)) {
			handleBack();
			return true;
		}
		if (e.ctrlKey && (e.key === 'z' || e.key === 'Z') && ccGrid.editMode && ccGrid.undo()) {
			announce(panelRoot, 'Undid Control Center change', 'medium');
			return true;
		}
		if (ccGrid.activeSubpage === null && ccGrid.pageCount > 1 && !isFocusedEditable(panelRoot)) {
			if (e.key === 'Page_Down' || (e.ctrlKey && e.key === 'Tab' && !e.shiftKey)) { ccGrid.nextPage(); return true; }
			if (e.key === 'Page_Up' || (e.ctrlKey && (e.key === 'ISO_Left_Tab' || (e.key === 'Tab' && e.shiftKey)))) {
				ccGrid.prevPage();
				return true;
			}
		}
		return false;
	}

	function buildEditTileMenu(id: string, currentSpan: number, currentRowSpan = 1): ContextMenuItem[] {
		const allowed = ccGrid.getAllowedSpans(id);
		const allowedRows = ccGrid.getAllowedRowSpans(id);
		const pinned = ccGrid.isPinnedToBar(id);
		const presets: ContextMenuItem[] = [];
		if (allowedRows.includes(2) && allowed.includes(2) && (id === 'audio' || id === 'audio-input' || id === 'displays' || id === 'brightness')) {
			presets.push({
				id: 'preset-vert-2x2',
				label: 'Vertical Slider (2×2)',
				icon: 'height',
				checked: currentSpan === 2 && currentRowSpan === 2,
				action: () => ccGrid.setSpan2D(id, 2, 2)
			});
		}
		if (id === 'media' && allowedRows.includes(2) && allowed.includes(4)) {
			presets.push({
				id: 'preset-media-4x2',
				label: 'Square Player (4×2)',
				icon: 'crop_square',
				checked: currentSpan === 4 && currentRowSpan === 2,
				action: () => ccGrid.setSpan2D(id, 4, 2)
			});
		}
		return buildEditableGridMenuItems({
			cols: CC_GRID_COLS,
			currentSpan,
			currentRowSpan,
			allowedSpans: allowed,
			allowedRowSpans: allowedRows,
			onSetSpan: (sp) => ccGrid.setSpan(id, sp),
			onSetSpan2D: (sp, rs) => ccGrid.setSpan2D(id, sp, rs),
			presets,
			extraItems: [
				{
					id: 'pin-bar',
					label: pinned ? 'Unpin from Bar' : 'Pin to Bar',
					icon: 'push_pin',
					checked: pinned,
					action: () => ccGrid.togglePinToBar(id)
				}
			],
			remove: { label: 'Remove Tile', action: () => ccGrid.removeTile(id) }
		});
	}

	const editSubtitle = $derived.by(() => {
		if (!ccGrid.selectedId) return 'Drag tiles · Pull edge or corner to resize';
		const sel = ccGrid.activeItems.find((i) => i.id === ccGrid.selectedId);
		return `${getTileMeta(ccGrid.selectedId).label}${sel ? ` · ${sel.span}×${sel.rowSpan ?? 1}` : ''} · Drag or pull edge`;
	});
</script>

{#snippet renderTileBody(id: string, span: number, rowSpan = 1)}
	{@const handle = resolveHandle(id)}
	{@const meta = getTileMeta(id)}
	{@const TileComp = loadedTiles[id] ?? null}
	{@const hasPanel =
		hasSurface(handle, 'detail') || id === 'a11y' || id === 'display-profiles' || id === 'dnd'}

	<ShellBoundary name={meta.label} variant="card" onerror={(err) => handle?.ctx?.reportFault?.(err, 'render')}>
		{#if ccGrid.editMode}
			<ControlTile {span} {rowSpan} icon={meta.icon} iconFilled={false} title={meta.label} shortTitle={meta.label} subtitle="" active={false} expanded={false} slider={null} />
		{:else if id === 'dnd'}
			{@const dndOn = Boolean(notifications?.dnd)}
			<ControlTile
				{span}
				{rowSpan}
				icon="do_not_disturb_on"
				tone="danger"
				iconFilled={dndOn}
				title="Do Not Disturb"
				shortTitle="DND"
				subtitle={notifications ? (dndOn ? 'On' : 'Off') : 'Unavailable'}
				active={dndOn}
				expanded={ccGrid.inlineExpandedId === 'notifications' || ccGrid.activeSubpage === 'notifications'}
				tooltip={dndOn ? 'Do Not Disturb: On · Click to disable' : 'Enable Do Not Disturb'}
				actionTooltip={dndOn ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
				onAction={notifications ? () => void notifications.setDnd(!dndOn) : undefined}
				onExpand={() => ccGrid.toggleInline('notifications')}
			/>
		{:else if id === 'display-profiles'}
			{@const focusedOut = compositor?.focusedOutput ?? null}
			<ControlTile
				{span}
				{rowSpan}
				icon="desktop_windows"
				title="Displays"
				shortTitle="Displays"
				subtitle={focusedOut ? `${focusedOut.width}×${focusedOut.height} · ${Math.round(focusedOut.refreshHz)} Hz` : 'Resolution · Scale · VRR'}
				active={false}
				expanded={ccGrid.inlineExpandedId === 'displays' || ccGrid.activeSubpage === 'displays'}
				tooltip={focusedOut ? `${focusedOut.name}: ${focusedOut.width}×${focusedOut.height} @ ${Math.round(focusedOut.refreshHz)} Hz` : 'Display Resolution, Scale & VRR'}
				actionTooltip="Display Settings"
				onAction={() => ccGrid.toggleInline('displays')}
				onExpand={() => ccGrid.toggleInline('displays')}
			/>
		{:else if TileComp}
			<TileComp
				ctx={activeCtx}
				config={handle?.config ?? {}}
				host={{
					hostId: 'control-center',
					orientation: 'vertical',
					density: a11yStore.current.largeTargets ? 'touch' : 'normal',
					editing: ccGrid.editMode,
					openDetail: (target?: string) => ccGrid.toggleInline(target || id),
					close: handleClose
				}}
				{span}
				{rowSpan}
				expanded={ccGrid.inlineExpandedId === id || ccGrid.activeSubpage === id}
				editing={ccGrid.editMode}
				onOpenSubpage={(target?: string) => ccGrid.toggleInline(target || id)}
				onOpenPanel={(target?: string) => { if (target || hasPanel) ccGrid.toggleInline(target || id); }}
				onExpand={() => { if (hasPanel) ccGrid.toggleInline(id); }}
				onClose={handleClose}
				onclose={handleClose}
			/>
		{:else if resolveGlance(id)}
			{@const glance = resolveGlance(id)!}
			<ControlTile
				{span}
				{rowSpan}
				icon={glance.icon ?? meta.icon}
				iconFilled={Boolean(glance.active)}
				title={meta.label}
				shortTitle={glance.label ?? meta.label}
				subtitle={[glance.label, glance.sublabel].filter(Boolean).join(' · ')}
				tone={glance.tone === 'info' || glance.tone === 'secondary' || glance.tone === 'success' || glance.tone === 'warning' || glance.tone === 'danger' ? glance.tone : undefined}
				active={Boolean(glance.active)}
				tooltip={glance.tooltip ?? ''}
				expanded={ccGrid.inlineExpandedId === id || ccGrid.activeSubpage === id}
				onAction={glance.primary}
				onExpand={hasPanel ? () => ccGrid.toggleInline(id) : undefined}
			/>
		{:else}
			<ControlTile
				{span}
				{rowSpan}
				icon={meta.icon}
				title={meta.label}
				shortTitle={meta.label}
				subtitle={hasPanel ? 'Settings' : ''}
				expanded={ccGrid.inlineExpandedId === id || ccGrid.activeSubpage === id}
				onExpand={hasPanel ? () => ccGrid.toggleInline(id) : undefined}
			/>
		{/if}
	</ShellBoundary>
{/snippet}

{#snippet renderDetailSurface(
	id: string,
	loader: { readonly component: Component<any> | null; readonly loading: boolean; readonly error: string | null },
	onExit: () => void,
	isInline: boolean
)}
	{@const handle = resolveHandle(id)}
	{@const meta = getTileMeta(id)}
	{#if loader.loading}
		{#if !isInline}
			<PopoverHeader title={meta.label} showBack={true} onback={onExit} />
		{/if}
		<box spacing={8} halign="center" valign="center" height-request={isInline ? 88 : 120}>
			<spinner spinning={true} />
			<label class="shell-pop-sub">Loading {meta.label}…</label>
		</box>
	{:else if loader.component}
		<ShellBoundary
			name={meta.label}
			variant="card"
			onBack={onExit}
			onerror={(err) => { try { handle?.ctx?.reportFault?.(err, 'render'); } catch { /* ignore */ } }}
		>
			{@const DetailComp = loader.component}
			<DetailComp
				ctx={activeCtx}
				config={handle?.config ?? {}}
				presentation="subpage"
				onBack={onExit}
				onback={onExit}
				onClose={handleClose}
				onclose={handleClose}
			/>
		</ShellBoundary>
	{:else if id === 'a11y'}
		<ShellBoundary name="Accessibility" variant="card">
			<A11yQuickPanel showHeader={!isInline} showBack={!isInline} {inputMode} onback={onExit} />
		</ShellBoundary>
	{:else if isInline}
		<label xalign={0} class="shell-pop-sub" wrap max-width-chars={44}>
			{loader.error ?? `${meta.label} detail is unavailable.`}
		</label>
	{:else}
		<PopoverHeader title={meta.label} showBack={true} onback={onExit} />
		<box class="shell-card compact" orientation="vertical" spacing={8}>
			<label xalign={0} class="shell-pop-sub" wrap max-width-chars={44}>
				{loader.error ?? `${meta.label} subpage is unavailable.`}
			</label>
			<button class="shell-btn ghost" halign="end" focusable onclick={onExit}>Back</button>
		</box>
	{/if}
{/snippet}

<box
	{@attach attachPanelRoot}
	{@attach attachSwipeBack}
	{@attach dnd.controller.keyboard}
	onkeydowncapture={handleKeyDownCapture}
	class="cc-panel-root"
	class:standalone={presentation === 'standalone'}
	class:editing={ccGrid.editMode}
	orientation="vertical"
	spacing={0}
	width-request={gridWidth}
	accessible-role="region"
	aria-label="Control Center"
>
	<stack
		class="cc-subpage-stack"
		transition-type={reducedMotion ? 'none' : 'slide-left-right'}
		transition-duration={subpageTransitionMs}
		vhomogeneous={false}
		hhomogeneous={true}
		interpolate-size={!reducedMotion}
		overflow={ccGrid.activeSubpage !== null || renderedSubpage !== null ? 'hidden' : 'visible'}
		visible-child-name={ccGrid.activeSubpage === null ? 'root' : 'subpage'}
	>
		<!-- ==================== ROOT CONTROL CENTER GRID ==================== -->
		<box {@attach attachRootBox} {@attach attachPageSwipe} stack-name="root" orientation="vertical" spacing={10}>
			{#if ccGrid.editMode}
				<EditableGridHeader
					title="Customize Layout"
					subtitle={editSubtitle}
					headerClass="cc-header-bar editing"
					badgeClass="cc-user-avatar editing"
					badgeSize={40}
					badgeIconSize={20}
					badgeIconClass="cc-avatar-icon"
					titleClass="shell-pop-title"
					subtitleClass="shell-pop-sub shell-num"
					spacing={10}
					actionsSpacing={6}
					buttonClass="shell-icon-btn sm"
					doneButtonClass="shell-icon-btn sm on cc-edit-done"
					buttonSize={34}
					iconSize={16}
					canUndo={ccGrid.canUndo}
					canAdd={ccGrid.availableToAdd.length > 0}
					undoAriaLabel="Undo layout change"
					addAriaLabel="Add tile"
					addTooltip="Add Tile"
					resetAriaLabel="Reset Control Center layout"
					resetTooltip="Reset Default Layout"
					doneAriaLabel="Done customizing Control Center"
					onUndo={() => ccGrid.undo()}
					onAdd={() => ccGrid.openSubpage(ADD_SUBPAGE_ID)}
					onReset={() => ccGrid.reset()}
					onDone={() => { ccGrid.toggleEditMode(false); resetDragState(); }}
				/>
			{:else}
				<box class="cc-header-bar" hexpand spacing={10} valign="center" onscroll={handlePageWheel}>
					{#if userAvatarPath}
						<box class="cc-user-avatar photo" width-request={40} height-request={40} overflow="hidden" hexpand={false} vexpand={false} halign="center" valign="center">
							<CoverImage file={userAvatarPath} width={38} height={38} radius={0} label={`${username} profile photo`} />
						</box>
					{:else}
						<box class="cc-user-avatar fallback" width-request={40} height-request={40} hexpand={false} vexpand={false} halign="center" valign="center">
							<MatIcon name="account_circle" size={24} filled center class="cc-avatar-icon" />
						</box>
					{/if}
					<box orientation="vertical" spacing={1} hexpand valign="center">
						<label xalign={0} class="shell-pop-title" hexpand ellipsize="end" width-chars={1}>{username}@{hostname}</label>
						<label xalign={0} class="shell-pop-sub shell-num" hexpand ellipsize="end" width-chars={1}>{headerSubtitle}</label>
					</box>
					<box spacing={6} valign="center" hexpand={false}>
						<SurfaceFrame class="cc-hdr-btn-frame" hexpand={false} vexpand={false} valign="center">
							<button
								type="child"
								class="shell-icon-btn sm"
								valign="center"
								halign="center"
								width-request={34}
								height-request={34}
								focusable
								aria-label="Open Settings"
								tooltip="Settings (Mod+,)"
								onclick={() => { handleClose(); activeCtx?.emit('host:settings-open', {}); }}
							>
								<MatIcon name="settings" size={16} center />
							</button>
						</SurfaceFrame>
						<SurfaceFrame class="cc-hdr-btn-frame" hexpand={false} vexpand={false} valign="center">
							<button
								type="child"
								class="shell-icon-btn sm"
								valign="center"
								halign="center"
								width-request={34}
								height-request={34}
								focusable
								aria-label="Customize Control Center tiles"
								tooltip="Customize Tiles"
								onclick={() => ccGrid.toggleEditMode(true)}
							>
								<MatIcon name="edit" size={15} center />
							</button>
						</SurfaceFrame>
						<SurfaceFrame class="cc-hdr-btn-frame" hexpand={false} vexpand={false} valign="center">
							<button
								type="child"
								class="shell-icon-btn sm danger cc-power-btn"
								valign="center"
								halign="center"
								width-request={34}
								height-request={34}
								focusable
								aria-label="Open Power Menu"
								tooltip="Power Menu"
								onclick={() => {
									const c = activeCtx;
									handleClose();
									setTimeout(() => c?.emit('powermenu:open'), 16);
								}}
							>
								<MatIcon name="power_settings_new" size={16} center />
							</button>
						</SurfaceFrame>
					</box>
				</box>
			{/if}

			{#if ccGrid.lastToast}
				{@const toast = ccGrid.lastToast}
				<box {@attach attachToastSwipe} class="shell-card compact cc-toast-banner" spacing={8} valign="center" hexpand accessible-role="status">
					<MatIcon name="info" size={16} class="cc-avatar-icon" center />
					<label xalign={0} class="cc-toast-label" hexpand ellipsize="end" width-chars={1}>{toast.title}</label>
					{#if toast.canUndo && ccGrid.canUndo}
						<button class="shell-chip sm cc-toast-undo" valign="center" focusable aria-label={`Undo ${toast.title}`} onclick={() => ccGrid.undo()}>
							Undo
						</button>
					{/if}
					<button class="shell-icon-btn sm cc-toast-dismiss" width-request={26} height-request={26} valign="center" focusable aria-label="Dismiss notice" tooltip="Dismiss" onclick={() => ccGrid.dismissToast()}>
						<MatIcon name="close" size={13} center />
					</button>
				</box>
			{/if}

			<!-- Responsive 8-Column Grid (native slide-left-right stack in view mode, spring DnD in edit mode) -->
			{#if ccGrid.editMode}
				<scrolledwindow
					class="cc-grid-scroll"
					hscrollbar-policy="never"
					vscrollbar-policy="automatic"
					propagate-natural-height={true}
					max-content-height={gridMaxHeight}
					kinetic-scrolling={false}
					vexpand
				>
					<EditableGridStage
						gridKey={`${gridWidth}:${ccGrid.activePage}`}
						cssPrefix="cc"
						{dnd}
						items={ccGrid.placed}
						editMode={ccGrid.editMode}
						selectedId={ccGrid.selectedId}
						canRemove={ccGrid.allActiveItems.length > 1}
						getItemMeta={getTileMeta}
						getAllowedSpans={(id) => ccGrid.getAllowedSpans(id)}
						getAllowedRowSpans={(id) => ccGrid.getAllowedRowSpans(id)}
						buildContextMenu={buildEditTileMenu}
						onRemove={(id) => ccGrid.removeTile(id)}
						itemKindLabel="tile"
						compactMaxSpan={1}
						minSizeBadgeSpan={2}
						minBottomGripSpan={2}
						minGhostLabelSpan={2}
						ghostIconClass="cc-avatar-icon"
						rowHeight={TILE_HEIGHT}
						rowGap={ROW_GAP}
						removeIconSize={11}
						centerCompactCapsule={true}
						getCapsulePinned={(id) => ccGrid.isPinnedToBar(id)}
						getTileExtraClass={(id) => ({ 'inline-active': ccGrid.inlineExpandedId === id && !ccGrid.editMode })}
						{attachTileWidget}
					>
						{#snippet renderTile(item, rSpan)}
							<box class="cc-tile-content" orientation="vertical" vexpand valign="fill" hexpand can-target={!ccGrid.editMode}>
								{@render renderTileBody(item.id, item.span, rSpan)}
							</box>
						{/snippet}

						{#snippet capsuleExtra(item, meta)}
							{@const isPinned = ccGrid.isPinnedToBar(item.id)}
							<button
								class="cc-edit-pin"
								class:pinned={isPinned}
								focusable
								aria-pressed={isPinned}
								aria-label={isPinned ? `Unpin ${meta.label} from bar` : `Pin ${meta.label} to bar`}
								tooltip={isPinned ? 'Unpin from Bar' : 'Pin to Bar'}
								onclick={() => {
									const nowPinned = ccGrid.togglePinToBar(item.id);
									announce(panelRoot, `${meta.label} ${nowPinned ? 'pinned to' : 'unpinned from'} bar`, 'medium');
								}}
							>
								<MatIcon name="push_pin" size={11} filled={isPinned} center />
							</button>
						{/snippet}

						{#snippet renderFloatingTile(id, span, rSpan)}
							{@render renderTileBody(id, span, rSpan)}
						{/snippet}

						{#snippet extraOverlays()}
							{#if dnd.draggingId !== null && dragEdgeTarget === 'prev'}
								<box type="overlay" class="cc-edge-drop-hint left" orientation="vertical" spacing={4} halign="start" valign="fill" can-target={false}>
									<box orientation="vertical" spacing={2} valign="center" vexpand halign="center">
										<MatIcon name="chevron_left" size={18} center />
										<label class="cc-edge-drop-label shell-num">Page {ccGrid.activePage}</label>
									</box>
								</box>
							{:else if dnd.draggingId !== null && dragEdgeTarget === 'next'}
								<box type="overlay" class="cc-edge-drop-hint right" orientation="vertical" spacing={4} halign="end" valign="fill" can-target={false}>
									<box orientation="vertical" spacing={2} valign="center" vexpand halign="center">
										<MatIcon name="chevron_right" size={18} center />
										<label class="cc-edge-drop-label shell-num">
											{ccGrid.activePage + 1 < ccGrid.pageCount ? `Page ${ccGrid.activePage + 2}` : 'New Page'}
										</label>
									</box>
								</box>
							{/if}
							{#if ccGrid.placed.length === 0}
								<box type="overlay" class="cc-empty-page-zone" orientation="vertical" spacing={6} halign="fill" valign="fill" height-request={112} can-target={false}>
									<box orientation="vertical" spacing={4} valign="center" vexpand halign="center">
										<MatIcon name="add_box" size={22} class="cc-avatar-icon" center />
										<label class="shell-pop-title">Empty Page</label>
										<label class="shell-pop-sub">Drag a tile onto Page {ccGrid.activePage + 1} or click + to add</label>
									</box>
								</box>
							{/if}
						{/snippet}
					</EditableGridStage>
				</scrolledwindow>
			{:else}
				<stack
					class="cc-page-stack"
					class:bounce-left={overscrollBounce === 'left'}
					class:bounce-right={overscrollBounce === 'right'}
					transition-type={reducedMotion ? 'none' : 'slide-left-right'}
					transition-duration={reducedMotion ? 0 : scaleDuration(220)}
					vhomogeneous={false}
					hhomogeneous={true}
					interpolate-size={!reducedMotion}
					visible-child-name={`page-${ccGrid.activePage}`}
					onscroll={handlePageWheel}
				>
					{#each pageIndices as pageIdx (pageIdx)}
						{@const pagePlaced = ccGrid.getPlacedForPage(pageIdx)}
						{@const pageGrid = staticPageGrids[pageIdx]}
						<box stack-name={`page-${pageIdx}`} orientation="vertical" valign="start" halign="start" width-request={gridWidth}>
							{#key `${gridWidth}:${pageIdx}`}
								<box {@attach pageGrid.grid} class="cc-spring-grid" valign="start" halign="start">
									{#each pagePlaced as item (item.id)}
										{@const rSpan = item.rowspan ?? item.rowSpan ?? 1}
										<box
											{@attach pageGrid.item(item.id)}
											height-request={rSpan * TILE_HEIGHT + (rSpan - 1) * ROW_GAP}
											class="cc-tile-wrap"
											class:compact={item.span === 1}
											class:inline-active={ccGrid.inlineExpandedId === item.id}
											orientation="vertical"
											spacing={0}
										>
											{@render renderTileBody(item.id, item.span, rSpan)}
										</box>
									{/each}
								</box>
							{/key}
						</box>
					{/each}
				</stack>
			{/if}

			<!-- Inline Quick-Expand Drawer -->
			<revealer
				class="cc-inline-revealer"
				transition-type="slide-down"
				transition-duration={inlineTransitionMs}
				reveal-child={ccGrid.inlineExpandedId !== null && !ccGrid.editMode}
				visible={ccGrid.inlineExpandedId !== null || renderedInlineId !== null}
				hexpand
			>
				{#if renderedInlineId !== null}
					{@const inlineMeta = getTileMeta(renderedInlineId)}
					<box class="shell-card compact cc-inline-drawer" orientation="vertical" spacing={8} hexpand>
						<PopoverHeader
							title={inlineView?.title ?? inlineMeta.label}
							subtitle={inlineView?.subtitle}
							icon={inlineView?.icon ?? inlineMeta.icon}
							compact={true}
							actionItems={inlineView?.actions ?? []}
							toggle={inlineView?.toggle}
						>
							{#snippet actions()}
								<SurfaceFrame class="cc-hdr-btn-frame" hexpand={false} vexpand={false} valign="center">
									<button type="child" class="shell-icon-btn sm cc-inline-btn" width-request={26} height-request={26} hexpand={false} vexpand={false} halign="center" valign="center" focusable aria-label={`Open full ${inlineMeta.label} view`} tooltip="Full View" onclick={() => ccGrid.promoteInlineToSubpage()}>
										<MatIcon name="open_in_full" size={13} center />
									</button>
								</SurfaceFrame>
								<SurfaceFrame class="cc-hdr-btn-frame" hexpand={false} vexpand={false} valign="center">
									<button type="child" class="shell-icon-btn sm cc-inline-btn" width-request={26} height-request={26} hexpand={false} vexpand={false} halign="center" valign="center" focusable aria-label={`Collapse ${inlineMeta.label}`} tooltip="Collapse" onclick={() => ccGrid.closeInline()}>
										<MatIcon name="close" size={14} center />
									</button>
								</SurfaceFrame>
							{/snippet}
						</PopoverHeader>

						<scrolledwindow
							class="cc-inline-scroll"
							class:switching={inlineSwitching}
							hscrollbar-policy="never"
							vscrollbar-policy="automatic"
							propagate-natural-height={true}
							max-content-height={Math.min(340, Math.round(gridMaxHeight * 0.58))}
						>
							<PresentationScope mode="subpage" chromeless={true} headerSink={handleInlineHeader}>
								{@render renderDetailSurface(renderedInlineId, inlineLoader, () => ccGrid.closeInline(), true)}
							</PresentationScope>
						</scrolledwindow>
					</box>
				{/if}
			</revealer>

			<!-- Unified Page Dots -->
			{#if ccGrid.pageCount > 1 || ccGrid.editMode}
				<box class="cc-page-dots" orientation="horizontal" spacing={4} halign="center" valign="center" onscroll={handlePageWheel}>
					{#each pageIndices as p (p)}
						{@const isCur = p === ccGrid.activePage}
						<button
							{@attach attachPageTabWidget(p)}
							class="cc-page-dot shell-page-dot"
							class:active={isCur}
							class:drop-target={ccGrid.editMode && dnd.draggingId !== null && dragHoverPage === p}
							focusable
							aria-pressed={isCur}
							aria-label={`Page ${p + 1} of ${ccGrid.pageCount}`}
							tooltip={ccGrid.editMode ? `Page ${p + 1} (drop tile to move)` : `Page ${p + 1} of ${ccGrid.pageCount}`}
							onclick={() => ccGrid.setPage(p)}
						>
							<box class="cc-page-dot-pill" halign="center" valign="center" />
						</button>
					{/each}
					{#if ccGrid.editMode}
						<button
							{@attach attachAddPageBtn}
							class="cc-page-dot cc-page-dot-add shell-page-dot"
							class:drop-target={dnd.draggingId !== null && dragHoverPage === 'new'}
							focusable
							aria-label="Add page"
							tooltip="Add Page (or drop tile here)"
							onclick={() => ccGrid.addPage()}
						>
							<MatIcon name="add" size={12} center />
						</button>
					{/if}
				</box>
			{/if}
		</box>

		<!-- ==================== LAZY SUBPAGE STACK SLOT ==================== -->
		<box stack-name="subpage" {@attach attachSubpageWrap} class="cc-subpage-wrap" width-request={gridWidth} orientation="vertical" spacing={10} vexpand>
			{#if renderedSubpage === ADD_SUBPAGE_ID}
				<PopoverHeader title="Add Tile" subtitle="Choose an active module to restore to your grid" showBack={true} onback={handleBack} />
				{#if ccGrid.availableToAdd.length === 0}
					<box class="shell-card compact cc-add-empty" orientation="vertical" spacing={8} halign="fill" valign="center" height-request={128}>
						<MatIcon name="check_circle" size={26} class="cc-avatar-icon" center />
						<label class="shell-pop-sub">All configured tiles are already on your grid.</label>
						<button class="shell-btn ghost sm" halign="center" focusable onclick={handleBack}>Back to Layout</button>
					</box>
				{:else}
					<scrolledwindow hscrollbar-policy="never" vscrollbar-policy="automatic" propagate-natural-height={true} max-content-height={Math.min(380, gridMaxHeight)}>
						<box class="shell-card compact cc-add-list" orientation="vertical" spacing={4}>
							{#each ccGrid.availableToAdd as availId (availId)}
								{@const aMeta = getTileMeta(availId)}
								<button
									class="shell-list-btn cc-add-row"
									focusable
									aria-label={`Add ${aMeta.label} tile`}
									onclick={() => { ccGrid.addTile(availId); handleBack(); }}
								>
									<box hexpand spacing={10} valign="center">
										<box class="cc-icon-badge" width-request={34} height-request={34} hexpand={false} vexpand={false} valign="center" halign="center">
											<MatIcon name={aMeta.icon} size={18} center class="cc-badge-icon" />
										</box>
										<box orientation="vertical" spacing={1} hexpand valign="center">
											<label xalign={0} class="shell-list-label" hexpand ellipsize="end" width-chars={1}>{aMeta.label}</label>
											{#if aMeta.description}
												<label xalign={0} class="shell-list-sub" hexpand ellipsize="end" width-chars={1}>{aMeta.description}</label>
											{/if}
										</box>
										<label class="shell-badge shell-num cc-add-span-badge">
											{ccGrid.getDefaultSpan(availId)}×{ccGrid.getDefaultRowSpan(availId)}
										</label>
										<MatIcon name="add_circle" size={18} class="cc-badge-icon" center />
									</box>
								</button>
							{/each}
						</box>
					</scrolledwindow>
				{/if}
			{:else if renderedSubpage !== null}
				{@render renderDetailSurface(renderedSubpage, subpageLoader, handleBack, false)}
			{/if}
		</box>
	</stack>
</box>
