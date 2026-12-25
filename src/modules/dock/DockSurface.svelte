<script lang="ts">
	/**
	 * Smooth Wayland App Dock (`src/modules/dock/DockSurface.svelte`).
	 *
	 * - Auto-hide, dodge-windows, edge-dwell hotspot, and `<revealer>` lifecycle powered by shared
	 *   `createEdgeRevealController` (`#ui`).
	 * - Fixed-height transparent viewport + GTK4 native `<revealer>` + 1:1 pixel-locked Wayland frosted blur.
	 * - Keeps `<button.dock-item>` hitboxes 100% stationary while animating inner `.dock-icon-visual`.
	 */
	import { untrack } from 'svelte';
	import { paths } from '#sys/desktop';
	import { listDir, mkdir, watch } from '#sys/fs';
	import { exec } from '#sys/process';
	import { announce, focusTrap, rovingTabIndex } from '#ui/a11y';
	import { nativeDropTarget } from '#ui/gestures';
	import {
		computeSlotShiftPx as computeDockSlotShiftPx,
		createDockDndController,
		DOCK_DEFAULT_GAP_PX,
		type DockDndController,
		type DockDndSnapshot
	} from './dock-dnd.ts';
	import { animatePopover, isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import {
		MonitorQuery,
		setFixedChildTransform,
		setup,
		SignalScope,
		type UiAttachment
	} from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		applyA11yToWindow,
		applyEmptyInputRegion,
		applyRectsInputRegion,
		registerInputRegionProvider,
		clearInputRegion,
		clearTimerMap,
		collectWindowMenuItems,
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		createEdgeRevealController,
		createMonitorFocusController,
		createScopeMap,
		dismissPopover,
		getA11yStore,
		getEdgeRevealTransition,
		measureBounds,
		isOutputFullscreen,
		LayerSurface,
		LiveThumbFrame,
		MatIcon,
		memoAttach,
		openUriInAppScope,
		pruneKeyedMaps,
		pruneMonitorRecord,
		registerLayer,
		registerSlot,
		resolveTargetMonitorKey,
		splitCompositeKey,
		getEdgeStripGeometry,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		dockStore,
		parseFolderSlotKey,
		type DockAppEntry,
		type DockFolderAppItem,
		type DockPinnedSlot
	} from './dock-store.svelte.ts';
	import type { CompositorOriginRect } from './deps.types.ts';
	import {
		collectOriginAppIds,
		computeFloatingLabelPosition,
		computeOriginRectFromBounds,
		computePopoverMagOffset,
		computePreviewDimensions,
		estimateDockItemOutputRect,
		extractDropTargets,
		formatDockItemAriaLabel,
		formatOriginRectSig,
		getFolderStackLabel,
		isPointerDraggedOutsideDock,
		parseBoundsResult
	} from './dock-geometry.ts';
	import DockAppFolderItem from './DockAppFolderItem.svelte';
	import DockAppFolderWindow from './DockAppFolderWindow.svelte';
	import DockFolderStack from './DockFolderStack.svelte';
	import DockFolderStackWindow from './DockFolderStackWindow.svelte';
	import { dispatchTrashDrop } from './dock-drop-actions.ts';
	import { MagneticDockWave } from './magnetic-wave.ts';

	interface DockMonitorTarget {
		monitor: any;
		key: string;
		connector: string | null;
	}
	interface PopupAnchorSpec {
		anchor: string;
		marginLeft: number;
		marginRight: number;
		marginTop: number;
		marginBottom: number;
		exclusivity?: 'ignore' | 'normal';
	}
	interface ShelvedPreviewItem {
		id: string;
		title: string;
		detail: string;
		statusNote: string;
		icon: string;
		progress: number;
		actions: ReadonlyArray<{ id: string; label: string; icon?: string; onActivate: () => void | Promise<void> }>;
	}
	type DockWinItem = DockAppEntry['windows'][number];

	let { ctx = null }: { ctx?: ModuleContext<Record<string, unknown>> | null } = $props();

	const cfg = $derived(dockStore.config);
	const compositor = $derived(dockStore.compositor);
	const a11yStore = getA11yStore();
	const thumbs = $derived(dockStore.resolvedThumbs);
	const isVertical = $derived(dockStore.isVertical);
	const hostedStrip = $derived(
		cfg.position === 'bottom'
			? getEdgeStripGeometry('panels-top') ?? getEdgeStripGeometry('panels')
			: null
	);
	const hostedHeight = $derived(hostedStrip?.height);
	const isTopHosted = $derived(hostedStrip?.edge === 'top');
	const effectiveIconSize = $derived(
		hostedHeight ? Math.min(cfg.iconSize, Math.max(20, Math.round(hostedHeight * 0.6))) : cfg.iconSize
	);
	const isTabletMode = $derived(Boolean(a11yStore.current.largeTargets));
	const revealTransitionType = $derived(getEdgeRevealTransition(cfg.position));

	const monitorQuery = new MonitorQuery();
	const monitorTargets = $derived.by<DockMonitorTarget[]>(() => {
		const snaps = monitorQuery.current;
		if (snaps.length === 0) return [{ monitor: null, key: 'default', connector: null }];
		if (cfg.multiMonitor) {
			return snaps.map((s, idx) => ({
				monitor: s.monitor,
				key: s.connector || s.edidKey || `dock-${idx}`,
				connector: s.connector || null
			}));
		}
		const focusedName = compositor?.focusedOutput?.name;
		const chosen = (focusedName ? snaps.find((s) => s.connector === focusedName) : undefined) ?? snaps[0];
		return [{ monitor: chosen.monitor, key: chosen.connector || chosen.edidKey || 'dock-primary', connector: chosen.connector || null }];
	});

	const primaryTarget = $derived<DockMonitorTarget>(
		monitorTargets[0] ?? { monitor: null, key: 'default', connector: null }
	);

	$effect(() => {
		const isHosted = Boolean(hostedStrip);
		const topHosted = isTopHosted;
		const h = hostedHeight ?? Math.max(40, cfg.iconSize + 12);
		const offDock = isHosted
			? null
			: registerLayer('dock.shelf', {
					label: 'App Dock',
					description: 'Pinned & running app dock surface (standalone mode when not hosted inside a panel)',
					icon: 'dock_to_bottom',
					group: 'Dock',
					ownerModuleId: 'dock',
					relatedPage: 'workspace/dock',
					defaults: {
						layer: 'top',
						anchor: [cfg.position],
						margin: { top: 0, right: 0, bottom: 0, left: 0 },
						exclusivity: cfg.visibility === 'always' ? Math.max(40, cfg.iconSize + 12) + cfg.margin : 'normal',
						keymode: 'on-demand',
						inputMode: 'full',
						transition: 'slide',
						durationMs: 180
					}
				});
		const offPopup = registerLayer('dock.popup', {
			label: 'Dock Popup',
			description: 'Recents stack, Trash, and App Folder popups anchored to the dock',
			icon: 'folder_open',
			group: 'Dock',
			ownerModuleId: 'dock',
			relatedPage: 'workspace/dock',
			defaults: {
				layer: 'overlay',
				anchor: topHosted ? ['top', 'left'] : ['bottom', 'left'],
				margin: topHosted
					? { top: h + 8, right: 0, bottom: 0, left: 24 }
					: { top: 0, right: 0, bottom: 76, left: 24 },
				exclusivity: topHosted && hostedStrip?.reserveSpace ? 'normal' : 'ignore',
				keymode: 'on-demand',
				inputMode: 'full',
				transition: 'slide',
				durationMs: 180
			}
		});
		return () => {
			offDock?.();
			offPopup();
		};
	});

	$effect(() => {
		if (cfg.position !== 'bottom') return;
		const offSlot = untrack(() => registerSlot('panel-item', dockHost, { id: 'dock', order: 0 }));
		return () => offSlot();
	});

	$effect(() => {
		if (cfg.position !== 'bottom') return;
		const scope = isTopHosted ? 'panels-top' : 'panels';
		const offInput = untrack(() =>
			registerInputRegionProvider(scope, () => {
				const shelf = shelfWidgets.get(primaryTarget.key);
				return shelf ? [shelf] : [];
			})
		);
		return () => offInput();
	});

	const connectorByMonKey = $derived(new Map(monitorTargets.map((t) => [t.key, t.connector])));

	const cachedOriginRects = new Map<string, CompositorOriginRect>();
	const lastReportedOriginSig = new Map<string, string>();
	const latestEntriesRef = { entries: [] as DockAppEntry[] };

	let menuOpenByMonitor = $state<Record<string, boolean>>({});
	let stackOpenByMonitor = $state<Record<string, string | null>>({});
	let stackAnchorByMonitor = $state<Record<string, PopupAnchorSpec | null>>({});
	let openFolderByMonitor = $state<Record<string, string | null>>({});
	let folderAnchorByMonitor = $state<Record<string, PopupAnchorSpec | null>>({});
	let folderOpenOptsByMonitor = $state<
		Record<string, { focusRename?: boolean; openPicker?: boolean; seq: number } | null>
	>({});
	let folderOpenSeq = 0;
	let shelvedPreviews = $state<ShelvedPreviewItem[]>([]);
	let externalDragByMonitor = $state<Record<string, boolean>>({});
	let draggingKeyByMonitor = $state<Record<string, string | null>>({});
	let dragOffByMonitor = $state<Record<string, boolean>>({});
	let hoveredIndexByMonitor = $state<Record<string, number>>({});
	let hoveredEntryKeyByMonitor = $state<Record<string, string | null>>({});
	let previewKeyByMonitor = $state<Record<string, string | null>>({});
	let launchingKeys = $state<Record<string, boolean>>({});
	let dndSnapshotByMonitor = $state<Record<string, DockDndSnapshot>>({});
	let trashCount = $state(0);

	$effect(() => {
		const modCtx = ctx;
		if (!modCtx?.on) return;
		const off = modCtx.on<{ items?: ShelvedPreviewItem[] }>('preview:shelved', (data) => {
			shelvedPreviews = Array.isArray(data?.items) ? data.items : [];
		});
		modCtx.emit?.('preview:shelved-request', {});
		return () => off();
	});

	const PREVIEW_SHOW_DELAY_MS = 260;
	const PREVIEW_HIDE_DELAY_MS = 220;
	const SPRING_LOAD_DELAY_MS = 450;

	const previewShowTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const previewHideTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const animTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const springLoadTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const externalDragLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const pendingLaunchKeys = new Set<string>();
	const lastScrollMsByEntry = new Map<string, number>();
	const scrollAccumByEntry = new Map<string, number>();

	const windowWidgets = new Map<string, any>();
	const surfaceWidgets = new Map<string, any>();
	const shelfWidgets = new Map<string, any>();
	const inputRegionFrameStops = new Map<string, () => void>();
	const labelFrameStops = new Map<string, () => void>();
	const labelFixedWidgets = new Map<string, any>();
	const labelPillWidgets = new Map<string, any>();
	const magneticWaves = createScopeMap<MagneticDockWave>((_monKey, scope) => {
		const wave = new MagneticDockWave();
		scope.track(() => {
			try { wave.dispose(); } catch { /* ignore */ }
		});
		return wave;
	});
	const dockDndControllers = createScopeMap<DockDndController>((monKey, scope) => {
		const ctrl = createDockDndController({
			isVertical: () => isVertical,
			getItemStride: () => pinItemSize + DOCK_DEFAULT_GAP_PX,
			getUnpinThreshold: () => Math.max(48, Math.round(cfg.iconSize * 1.4)),
			getPinnedCount: () => dockStore.pinnedSlots.length,
			isFolderKey: (key) => parseFolderSlotKey(key) !== null,
			getFolderIndices: () => {
				const map = new Map<number, string>();
				dockStore.pinnedSlots.forEach((s, i) => { if (s.kind === 'folder') map.set(i, s.key); });
				return map;
			},
			getItemInfo: (key) => {
				const pinnedIdx = dockStore.pinnedSlots.findIndex((s) => s.key === key);
				if (pinnedIdx >= 0) return { key, pinned: true, index: pinnedIdx };
				const runningIdx = dockStore.runningOnlyEntries.findIndex((e) => e.key === key);
				return runningIdx >= 0 ? { key, pinned: false, index: runningIdx } : null;
			},
			onStateChange: (snapshot) => {
				dndSnapshotByMonitor = { ...dndSnapshotByMonitor, [monKey]: snapshot };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: snapshot.unpinHint };
				if (snapshot.dropIntoFolderKey) scheduleLabelPosition(monKey);
			},
			onVisualFrame: (snapshot) => applyDockDndVisuals(monKey, snapshot),
			onDropSettle: (key, residualPrimary, residualCross) => {
				magneticWaves.get(monKey)?.setDragState(null, 0, 0, new Map(), false, {
					key,
					dx: isVertical ? residualCross : residualPrimary,
					dy: isVertical ? residualPrimary : residualCross
				});
			},
			onDragStart: (key) => {
				draggingKeyByMonitor = { ...draggingKeyByMonitor, [monKey]: key };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: false };
				closePreview(monKey);
				closeAppFolder(monKey);
				closeStack(monKey, false);
			},
			onReorderPinned: (key, targetIdx) => dockStore.movePinnedSlot(key, targetIdx),
			onPinAtIndex: (key, targetIdx) => {
				const entry = latestEntryByKey.get(key);
				if (dockStore.pinAtIndex(entry?.desktopId ?? entry?.appId ?? key, targetIdx)) {
					announce(surfaceWidgets.get(monKey), 'Pinned app to dock', 'medium');
				}
			},
			onDropIntoFolder: (draggedKey, draggedWasPinned, folderKey) => {
				const folderId = parseFolderSlotKey(folderKey);
				if (!folderId) return;
				const entry = latestEntryByKey.get(draggedKey);
				const folder = latestFolderByKey.get(folderKey);
				if (dockStore.addAppToFolder(folderId, entry?.desktopId ?? entry?.appId ?? draggedKey, draggedWasPinned)) {
					announce(surfaceWidgets.get(monKey), `Added ${entry?.name ?? 'app'} to ${folder?.name ?? 'folder'}`, 'medium');
				}
			},
			onUnpin: (key) => {
				if (dockStore.unpinSlot(key)) {
					announce(surfaceWidgets.get(monKey), parseFolderSlotKey(key) !== null ? 'Removed folder from dock' : 'Unpinned app from dock', 'medium');
				}
			},
			onDragEnd: () => {
				draggingKeyByMonitor = { ...draggingKeyByMonitor, [monKey]: null };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: false };
			}
		});
		scope.track(() => ctrl.dispose());
		return ctrl;
	});
	const itemButtonWidgets = new Map<string, any>();
	const itemVisualRefs = new Map<string, { fixed: any; visual: any }>();
	const itemMenus = new Map<string, ContextMenuApi>();
	const trashMenus = new Map<string, ContextMenuApi>();

	const latestEntryByKey = new Map<string, DockAppEntry>();
	const latestFolderByKey = new Map<string, Extract<DockPinnedSlot, { kind: 'folder' }>>();
	const latestIdxByKey = new Map<string, number>();

	const dockWindowAttachments = new Map<string, UiAttachment>();
	const dockShelfAttachments = new Map<string, UiAttachment>();
	const dockPresenceAttachments = new Map<string, UiAttachment>();
	const previewEscapeTraps = new Map<string, UiAttachment>();
	const previewPopoverAttachments = new Map<string, UiAttachment>();
	const previewDropAttachments = new Map<string, UiAttachment>();
	const labelLayerAttachments = new Map<string, UiAttachment>();
	const floatingLabelAttachments = new Map<string, UiAttachment>();
	const rovingAttachments = new Map<string, UiAttachment>();
	const magneticVisualAttachments = new Map<string, UiAttachment>();
	const itemButtonAttachments = new Map<string, UiAttachment>();
	const itemDropAttachments = new Map<string, UiAttachment>();
	const itemMenuAttachments = new Map<string, UiAttachment>();
	const trashMenuAttachments = new Map<string, UiAttachment>();
	const trashDropAttachments = new Map<string, UiAttachment>();
	const hotspotDropAttachments = new Map<string, UiAttachment>();
	const stageDropAttachments = new Map<string, UiAttachment>();

	const attachPreviewPopAnim = animatePopover({ openDurationMs: 160, closeDurationMs: 105 });

	const edgeReveal = createEdgeRevealController({
		getPosition: () => cfg.position,
		getVisibility: () => cfg.visibility,
		getDwellMs: () => cfg.dwellMs,
		getLeaveDelayMs: () => cfg.leaveDelayMs,
		getCompositor: () => compositor,
		isGloballyVisible: () =>
			dockStore.visible && (dockStore.entries.length > 0 || dockStore.pinnedSlots.length > 0),
		isForceRevealed: () => dockStore.forceReveal,
		onClearForceReveal: () => dockStore.clearForceReveal(),
		isSuppressed: () => dockStore.userSuppressed,
		onClearSuppressed: () => dockStore.clearSuppressed(),
		isHoldOpen: (monKey) =>
			Boolean(
				draggingKeyByMonitor[monKey] ||
					externalDragByMonitor[monKey] ||
					menuOpenByMonitor[monKey] ||
					stackOpenByMonitor[monKey] ||
					openFolderByMonitor[monKey] ||
					previewKeyByMonitor[monKey]
			),
		unmountDelayMs: 210,
		getHotspotGraceMs: () => Math.max(520, cfg.leaveDelayMs + 280),
		openMode: 'map-frames',
		onHideMonitor: (monKey) => clearHoveredItem(monKey),
		onShownChange: (anyShown) => dockStore.setShownState(anyShown)
	});

	const focusCtrl = createMonitorFocusController({
		getSurface: (monKey) => surfaceWidgets.get(monKey),
		announcement: 'Application dock focused. Use arrow keys to navigate apps.',
		onBeforeFocus: (monKey) => {
			dockStore.clearSuppressed();
			edgeReveal.setRevealed(monKey, true);
			edgeReveal.setFocused(monKey, true);
		}
	});

	function focusDockSurface(preferredKey?: string): boolean {
		const targetKey = resolveTargetMonitorKey(monitorTargets, preferredKey, compositor);
		if (!targetKey || (dockStore.entries.length === 0 && dockStore.pinnedSlots.length === 0)) return false;
		focusCtrl.focus(targetKey);
		return true;
	}

	function stopFrameMap(map: Map<string, () => void>, predicate?: (k: string) => boolean): void {
		for (const [k, stop] of map.entries()) {
			if (!predicate || predicate(k)) {
				try { stop(); } catch { /* ignore */ }
				map.delete(k);
			}
		}
	}

	function pruneEntryCaches(activeEntryKeys: Set<string>, activeAppIds: Set<string>): void {
		for (const k of lastScrollMsByEntry.keys()) if (!activeEntryKeys.has(k)) lastScrollMsByEntry.delete(k);
		clearTimerMap(animTimers, (k) => !activeEntryKeys.has(k) && !pendingLaunchKeys.has(k));
		clearTimerMap(springLoadTimers, (k) => !activeEntryKeys.has(splitCompositeKey(k)[1]));
		for (const m of [
			cachedOriginRects, magneticVisualAttachments, itemButtonWidgets,
			itemButtonAttachments, itemDropAttachments, itemMenuAttachments, itemMenus
		] as const) {
			for (const k of m.keys()) if (!activeEntryKeys.has(splitCompositeKey(k)[1])) m.delete(k);
		}
		for (const k of lastReportedOriginSig.keys()) {
			if (!activeAppIds.has(splitCompositeKey(k)[1])) lastReportedOriginSig.delete(k);
		}
	}

	$effect(() => {
		const entries = dockStore.entries;
		const slots = dockStore.pinnedSlots;
		const folderStacks = cfg.showFolderStacks ? cfg.folderStacks : [];
		latestEntriesRef.entries = entries;
		const running = dockStore.runningOnlyEntries;
		latestEntryByKey.clear();
		latestFolderByKey.clear();
		latestIdxByKey.clear();
		const activeEntryKeys = new Set<string>(['__trash__']);
		const activeOriginAppIds = new Set<string>();
		for (const folderPath of folderStacks) activeEntryKeys.add(`__stack__:${folderPath}`);
		slots.forEach((slot, i) => {
			activeEntryKeys.add(slot.key);
			latestIdxByKey.set(slot.key, i);
			if (slot.kind === 'app') latestEntryByKey.set(slot.key, slot.entry);
			else latestFolderByKey.set(slot.key, slot);
		});
		running.forEach((entry, j) => {
			latestEntryByKey.set(entry.key, entry);
			latestIdxByKey.set(entry.key, slots.length + j);
		});
		untrack(() => {
			for (const [monKey, fid] of Object.entries(openFolderByMonitor)) {
				if (fid && !slots.some((s) => s.kind === 'folder' && s.id === fid)) {
					openFolderByMonitor = { ...openFolderByMonitor, [monKey]: null };
					folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: null };
					folderOpenOptsByMonitor = { ...folderOpenOptsByMonitor, [monKey]: null };
				}
			}
			for (const entry of entries) {
				activeEntryKeys.add(entry.key);
				for (const id of collectOriginAppIds(entry)) activeOriginAppIds.add(id.toLowerCase());
				if (pendingLaunchKeys.has(entry.key) && entry.runningCount > 0) {
					pendingLaunchKeys.delete(entry.key);
					for (const wave of magneticWaves.values()) wave.stopLaunchBounce(entry.key);
					const timer = animTimers.get(entry.key);
					if (timer) { clearTimeout(timer); animTimers.delete(entry.key); }
					if (launchingKeys[entry.key]) {
						const copy = { ...launchingKeys };
						delete copy[entry.key];
						launchingKeys = copy;
					}
				}
			}
			for (const [monKey, prevKey] of Object.entries(previewKeyByMonitor)) {
				if (prevKey && (!latestEntryByKey.get(prevKey) || latestEntryByKey.get(prevKey)!.runningCount === 0)) {
					closePreview(monKey);
				}
			}
			pruneEntryCaches(activeEntryKeys, activeOriginAppIds);
		});
	});

	let lastOutputOriginSig = '';
	$effect(() => {
		const entries = dockStore.entries;
		const targets = monitorTargets;
		const outputs = compositor?.outputs ?? [];
		const revealMap = edgeReveal.revealerOpenByMonitor;
		void cfg.position;
		void cfg.iconSize;
		void cfg.margin;
		if (!compositor?.launchOrigins || entries.length === 0 || outputs.length === 0) return;

		const outputSig = outputs.map((o) => `${o.name}:${o.width}x${o.height}`).join('|');
		if (outputSig !== lastOutputOriginSig) {
			lastOutputOriginSig = outputSig;
			cachedOriginRects.clear();
			lastReportedOriginSig.clear();
		}
		const anyRevealed = targets.some((t) => Boolean(revealMap[t.key]));
		const reportAll = () => {
			for (const target of targets) {
				for (const entry of entries) reportOriginForEntry(target.key, entry, false);
			}
		};
		untrack(reportAll);
		if (!anyRevealed) return;
		const t = setTimeout(reportAll, 260);
		return () => clearTimeout(t);
	});

	const previewEscapeTrap = (monKey: string): UiAttachment =>
		memoAttach(previewEscapeTraps, monKey, () =>
			focusTrap({
				autoFocus: false,
				restoreFocus: false,
				active: () => Boolean(previewKeyByMonitor[monKey]),
				onEscape: () => closePreview(monKey)
			})
		);

	let dockWinCleanups = new Map<string, () => void>();
	function bindDockWindow(monKey: string, w: any | null): void {
		dockWinCleanups.get(monKey)?.();
		dockWinCleanups.delete(monKey);
		if (!w) return;
		const ret = attachDockWindow(monKey)({ widget: w } as any);
		if (typeof ret === 'function') dockWinCleanups.set(monKey, ret);
	}

	function getMagneticWave(monKey: string): MagneticDockWave {
		const wave = magneticWaves.ensure(monKey);
		wave.setPosition(cfg.position);
		wave.setLiftInverted(isTopHosted);
		wave.setMaxExtraScale(cfg.magnification);
		return wave;
	}

	const attachMagneticVisual = (monKey: string, entryKey: string) =>
		memoAttach(magneticVisualAttachments, `${monKey}\0${entryKey}`, () =>
			setup((visual: any) => {
				const cacheKey = `${monKey}\0${entryKey}`;
				const fixed = visual?.get_parent?.();
				const parentOverlay = fixed?.get_parent?.();
				try { parentOverlay?.set_measure_overlay?.(fixed, false); } catch { /* ignore */ }
				let btn = itemButtonWidgets.get(cacheKey);
				for (let cur = parentOverlay, step = 0; !btn && step < 6 && cur; step++, cur = cur.get_parent?.()) {
					if (cur.has_css_class?.('dock-item')) btn = cur;
				}
				if (!btn || !fixed || !visual) return;
				itemVisualRefs.set(cacheKey, { fixed, visual });
				const unregWave = getMagneticWave(monKey).registerItem(entryKey, btn, fixed, visual);
				return () => {
					unregWave();
					if (itemVisualRefs.get(cacheKey)?.visual === visual) itemVisualRefs.delete(cacheKey);
				};
			})
		);

	let lastHideSignalSeq = dockStore.hideSignalSeq;
	let lastActiveWorkspaceKey = '';
	const pinItemSize = $derived(Math.max(isTabletMode ? 58 : 52, cfg.iconSize + 10));

	function applyDockDndVisuals(monKey: string, snap: DockDndSnapshot): void {
		const wave = magneticWaves.get(monKey);
		if (!wave) return;
		if (!snap.activeKey) {
			wave.setDragState(null, 0, 0, new Map(), false);
			return;
		}
		const stride = pinItemSize + DOCK_DEFAULT_GAP_PX;
		const shifts = new Map<string, number>();
		dockStore.pinnedSlots.forEach((s, i) => {
			if (s.key === snap.activeKey) return;
			const shift = computeDockSlotShiftPx(i, snap, stride);
			if (shift !== 0) shifts.set(s.key, shift);
		});
		wave.setDragState(
			snap.activeKey,
			isVertical ? snap.crossDelta : snap.primaryDelta,
			isVertical ? snap.primaryDelta : snap.crossDelta,
			shifts,
			snap.unpinHint
		);
	}

	function getDockDnd(monKey: string): DockDndController {
		return dockDndControllers.ensure(monKey);
	}

	// React immediately to `dock toggle off` IPC hide requests
	$effect(() => {
		const seq = dockStore.hideSignalSeq;
		if (seq !== lastHideSignalSeq) {
			lastHideSignalSeq = seq;
			untrack(() => edgeReveal.clearAllRevealed(true));
		}
	});

	// Clear manual suppression naturally when switching workspaces
	$effect(() => {
		const activeWs = compositor?.workspaces?.find((ws) => ws.focused || ws.active);
		const key = activeWs ? `${activeWs.output}:${activeWs.id}` : '';
		if (key && lastActiveWorkspaceKey && key !== lastActiveWorkspaceKey) {
			untrack(() => dockStore.clearSuppressed());
		}
		lastActiveWorkspaceKey = key;
	});

	function pruneMonitorCaches(activeKeys: Set<string>, targets: DockMonitorTarget[]): void {
		const isDetached = (k: string) => !activeKeys.has(k);
		const activeOutputs = new Set(targets.map((t) => t.connector).filter((c): c is string => Boolean(c)));
		clearTimerMap(previewShowTimers, isDetached);
		clearTimerMap(previewHideTimers, isDetached);
		clearTimerMap(externalDragLeaveTimers, isDetached);
		clearTimerMap(springLoadTimers, (k) => !activeKeys.has(splitCompositeKey(k)[0]));
		for (const k of magneticWaves.keys()) { if (isDetached(k)) magneticWaves.delete(k); }
		for (const k of dockDndControllers.keys()) { if (isDetached(k)) dockDndControllers.delete(k); }
		stopFrameMap(labelFrameStops, isDetached);
		stopFrameMap(inputRegionFrameStops, isDetached);
		pruneKeyedMaps(
			[
				trashMenus, windowWidgets, surfaceWidgets, shelfWidgets, dockWindowAttachments,
				dockShelfAttachments, dockPresenceAttachments, previewPopoverAttachments, previewEscapeTraps,
				labelLayerAttachments, floatingLabelAttachments, labelFixedWidgets, labelPillWidgets,
				trashMenuAttachments, trashDropAttachments, hotspotDropAttachments, stageDropAttachments
			],
			activeKeys
		);
		pruneKeyedMaps(
			[
				rovingAttachments, cachedOriginRects, magneticVisualAttachments, itemButtonWidgets,
				itemButtonAttachments, itemDropAttachments, itemMenuAttachments, itemMenus, previewDropAttachments
			],
			activeKeys,
			true
		);
		for (const k of lastReportedOriginSig.keys()) {
			const [output] = splitCompositeKey(k);
			if (output !== '' && !activeOutputs.has(output)) lastReportedOriginSig.delete(k);
		}
		const prevPreviewKeys = previewKeyByMonitor;
		previewKeyByMonitor = pruneMonitorRecord(prevPreviewKeys, activeKeys);
		menuOpenByMonitor = pruneMonitorRecord(menuOpenByMonitor, activeKeys);
		stackOpenByMonitor = pruneMonitorRecord(stackOpenByMonitor, activeKeys);
		stackAnchorByMonitor = pruneMonitorRecord(stackAnchorByMonitor, activeKeys);
		openFolderByMonitor = pruneMonitorRecord(openFolderByMonitor, activeKeys);
		folderAnchorByMonitor = pruneMonitorRecord(folderAnchorByMonitor, activeKeys);
		folderOpenOptsByMonitor = pruneMonitorRecord(folderOpenOptsByMonitor, activeKeys);
		externalDragByMonitor = pruneMonitorRecord(externalDragByMonitor, activeKeys);
		draggingKeyByMonitor = pruneMonitorRecord(draggingKeyByMonitor, activeKeys);
		dragOffByMonitor = pruneMonitorRecord(dragOffByMonitor, activeKeys);
		hoveredIndexByMonitor = pruneMonitorRecord(hoveredIndexByMonitor, activeKeys);
		hoveredEntryKeyByMonitor = pruneMonitorRecord(hoveredEntryKeyByMonitor, activeKeys);
		for (const [k, val] of Object.entries(prevPreviewKeys)) {
			if (isDetached(k) && val) dockStore.resolvedThumbs?.stopStream?.();
		}
	}

	// Sync `<revealer>` reveal / hide / delayed unmount lifecycle
	$effect(() => {
		const targets = monitorTargets;
		const activeKeys = edgeReveal.syncMonitors(targets);
		untrack(() => pruneMonitorCaches(activeKeys, targets));
	});

	// Register `dock.focus` & `dock.open-folder` handlers & cleanup timers on component unmount
	$effect(() => {
		const unregisterFocus = dockStore.registerFocusHandler(focusDockSurface);
		const unregisterOpenFolder = dockStore.registerOpenFolderHandler((folderId, opts) => {
			const targetKey = resolveTargetMonitorKey(monitorTargets, undefined, compositor);
			if (!targetKey || !dockStore.appFolders.some((f) => f.id === folderId)) return false;
			dockStore.clearSuppressed();
			edgeReveal.setRevealed(targetKey, true);
			openAppFolder(targetKey, folderId, undefined, opts);
			return true;
		});
		return () => {
			unregisterFocus();
			unregisterOpenFolder();
			edgeReveal.dispose();
			focusCtrl.dispose();
			for (const tm of [animTimers, previewShowTimers, previewHideTimers, springLoadTimers, externalDragLeaveTimers]) {
				clearTimerMap(tm);
			}
			dockDndControllers.dispose();
			magneticWaves.dispose();
			stopFrameMap(inputRegionFrameStops);
			stopFrameMap(labelFrameStops);
			for (const m of [
				lastScrollMsByEntry, scrollAccumByEntry,
				windowWidgets, surfaceWidgets, shelfWidgets, dockShelfAttachments, itemButtonWidgets,
				itemVisualRefs, itemMenus, trashMenus, latestEntryByKey, latestFolderByKey, latestIdxByKey,
				dockWindowAttachments, dockPresenceAttachments, previewPopoverAttachments, previewEscapeTraps,
				previewDropAttachments, labelLayerAttachments, floatingLabelAttachments, labelFixedWidgets,
				labelPillWidgets, rovingAttachments, magneticVisualAttachments, itemButtonAttachments,
				itemDropAttachments, itemMenuAttachments, trashMenuAttachments, trashDropAttachments,
				hotspotDropAttachments, stageDropAttachments, pendingLaunchKeys, cachedOriginRects, lastReportedOriginSig
			]) {
				m.clear();
			}
			lastOutputOriginSig = '';
			dockStore.resolvedThumbs?.stopStream?.();
			dockStore.setShownState(false);
		};
	});

	function setHoveredItem(monKey: string, idx: number, entryKey?: string): void {
		if (idx >= 0 && hoveredIndexByMonitor[monKey] !== idx) {
			hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: idx };
		}
		if (entryKey !== undefined && hoveredEntryKeyByMonitor[monKey] !== entryKey) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: entryKey };
		}
	}

	function clearHoveredItem(monKey: string): void {
		if (hoveredIndexByMonitor[monKey] !== -1) hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: -1 };
		if (hoveredEntryKeyByMonitor[monKey] != null) hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
	}

	function clearHoverKey(monKey: string, key: string): void {
		if (hoveredEntryKeyByMonitor[monKey] === key) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
		}
	}

	function triggerLaunchHop(entry: DockAppEntry): void {
		if (isReducedMotion()) return;
		const key = entry.key;
		if (entry.runningCount > 0) {
			for (const wave of magneticWaves.values()) wave.triggerBounce(key, false);
			return;
		}
		pendingLaunchKeys.add(key);
		for (const wave of magneticWaves.values()) wave.startLaunchBounce(key);
		const prev = animTimers.get(key);
		if (prev) clearTimeout(prev);
		launchingKeys = { ...launchingKeys, [key]: true };
		animTimers.set(
			key,
			setTimeout(() => {
				animTimers.delete(key);
				pendingLaunchKeys.delete(key);
				const copy = { ...launchingKeys };
				delete copy[key];
				launchingKeys = copy;
			}, scaleDuration(2000))
		);
	}

	function cancelPreviewTimers(monKey: string): void {
		for (const tm of [previewShowTimers, previewHideTimers]) {
			const t = tm.get(monKey);
			if (t) { clearTimeout(t); tm.delete(monKey); }
		}
	}

	function closePreview(monKey: string): void {
		cancelPreviewTimers(monKey);
		if (previewKeyByMonitor[monKey]) {
			previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: null };
			dockStore.resolvedThumbs?.stopStream?.();
		}
		queueMicrotask(() => edgeReveal.maybeClearStickyReveal(monKey));
	}

	function requestThumbsForEntry(entry: DockAppEntry): void {
		const liveThumbs = dockStore.resolvedThumbs;
		if (!liveThumbs || entry.runningCount === 0) return;
		const winAppIds = Array.from(new Set(entry.windows.map((w) => (w.appId ?? '').trim()).filter(Boolean)));
		const fallbackAppId = (entry.appId ?? '').trim().replace(/\.desktop$/i, '');
		const primaryAppId = winAppIds[0] || fallbackAppId;
		for (const id of winAppIds) liveThumbs.requestCaptureApp(id);
		if (fallbackAppId && !winAppIds.some((id) => id.toLowerCase() === fallbackAppId.toLowerCase())) {
			liveThumbs.requestCaptureApp(fallbackAppId);
		}
		if (winAppIds.length === 0) liveThumbs.requestCaptureAll();
		if (primaryAppId && typeof liveThumbs.startStreamApp === 'function') liveThumbs.startStreamApp(primaryAppId);
	}

	function schedulePreviewShow(monKey: string, entry: DockAppEntry): void {
		cancelPreviewTimers(monKey);
		if (entry.runningCount === 0 || menuOpenByMonitor[monKey] || draggingKeyByMonitor[monKey]) {
			closePreview(monKey);
			return;
		}
		if (previewKeyByMonitor[monKey]) {
			if (previewKeyByMonitor[monKey] !== entry.key) {
				previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: entry.key };
			}
			requestThumbsForEntry(entry);
			return;
		}
		previewShowTimers.set(
			monKey,
			setTimeout(() => {
				previewShowTimers.delete(monKey);
				if (menuOpenByMonitor[monKey] || draggingKeyByMonitor[monKey]) return;
				const latest = latestEntryByKey.get(entry.key);
				if (!latest || latest.runningCount === 0) return;
				previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: latest.key };
				requestThumbsForEntry(latest);
			}, PREVIEW_SHOW_DELAY_MS)
		);
	}

	function schedulePreviewHide(monKey: string): void {
		const showT = previewShowTimers.get(monKey);
		if (showT) { clearTimeout(showT); previewShowTimers.delete(monKey); }
		if (!previewKeyByMonitor[monKey]) return;
		const prevHide = previewHideTimers.get(monKey);
		if (prevHide) clearTimeout(prevHide);
		previewHideTimers.set(
			monKey,
			setTimeout(() => {
				previewHideTimers.delete(monKey);
				if (previewKeyByMonitor[monKey]) {
					previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: null };
					dockStore.resolvedThumbs?.stopStream?.();
				}
				edgeReveal.maybeClearStickyReveal(monKey);
			}, PREVIEW_HIDE_DELAY_MS)
		);
	}

	function cancelPreviewHide(monKey: string): void {
		const hideT = previewHideTimers.get(monKey);
		if (hideT) { clearTimeout(hideT); previewHideTimers.delete(monKey); }
	}

	/* === Native XDG Trash Watcher === */
	function getTrashFilesDir(): string | null {
		try {
			const p = typeof paths.data === 'function' ? paths.data('Trash', 'files') : String(paths.data ?? '');
			return p ? (p.endsWith('Trash/files') ? p : `${p}/Trash/files`) : null;
		} catch { return null; }
	}

	async function recountTrash(): Promise<void> {
		const dirPath = getTrashFilesDir();
		if (!dirPath) { trashCount = 0; return; }
		try { trashCount = (await listDir(dirPath)).length; } catch { trashCount = 0; }
	}

	$effect(() => {
		const dirPath = getTrashFilesDir();
		if (!dirPath) { trashCount = 0; return; }
		let disposed = false;
		let debounceTimer: ReturnType<typeof setTimeout> | null = null;
		let stopWatch: (() => void) | null = null;
		const refresh = () => { if (!disposed) void recountTrash(); };
		refresh();
		void (async () => {
			try {
				await mkdir(dirPath);
				if (disposed) return;
				refresh();
				stopWatch = watch(dirPath, () => {
					if (disposed) return;
					if (debounceTimer !== null) clearTimeout(debounceTimer);
					debounceTimer = setTimeout(() => { debounceTimer = null; refresh(); }, 150);
				});
			} catch { /* ignore */ }
		})();
		return () => {
			disposed = true;
			if (debounceTimer !== null) clearTimeout(debounceTimer);
			try { stopWatch?.(); } catch { /* ignore */ }
		};
	});

	async function emptyTrash(): Promise<void> {
		try {
			const res = await exec(['gio', 'trash', '--empty']);
			if (!res.ok) return;
			void recountTrash();
			ctx?.emit('toast', { id: 'dock-trash', kind: 'feedback', level: 'success', icon: 'delete', title: 'Trash Emptied', durationMs: 2200 });
		} catch { /* ignore */ }
	}

	const trashMenuItems = $derived<ContextMenuItem[]>([
		{ id: 'open-trash', label: 'Open Trash', icon: 'folder_open', action: () => void openUriInAppScope('trash:///') },
		{ id: 'empty-trash', label: trashCount > 0 ? `Empty Trash (${trashCount})` : 'Empty Trash', icon: 'delete_forever', disabled: trashCount === 0, action: () => void emptyTrash() }
	]);

	const attachPreviewPopover = (monKey: string) =>
		memoAttach(previewPopoverAttachments, monKey, () =>
			setup((widget: any) => {
				queueMicrotask(() => {
					try {
						const { x, y } = computePopoverMagOffset(cfg.position, cfg.iconSize, 0);
						widget.set_offset?.(x, y);
						widget.popup?.();
					} catch { /* ignore headless */ }
				});
				return () => { try { dismissPopover(widget); } catch { /* ignore */ } };
			})
		);

	function getFloatingLabelInfo(monKey: string): { key: string; text: string } | null {
		const dropFolderKey = dndSnapshotByMonitor[monKey]?.dropIntoFolderKey;
		if (dropFolderKey) {
			const folder = latestFolderByKey.get(dropFolderKey);
			if (folder) return { key: dropFolderKey, text: `Add to ${folder.name}` };
		}
		const hoveredKey = hoveredEntryKeyByMonitor[monKey];
		if (
			!hoveredKey ||
			previewKeyByMonitor[monKey] ||
			menuOpenByMonitor[monKey] ||
			stackOpenByMonitor[monKey] ||
			openFolderByMonitor[monKey] ||
			draggingKeyByMonitor[monKey]
		) {
			return null;
		}
		if (hoveredKey === '__trash__') return { key: hoveredKey, text: 'Trash' };
		if (hoveredKey === '__stack__:__recents__') {
			return { key: hoveredKey, text: cfg.folderStacks.length === 1 ? getFolderStackLabel(cfg.folderStacks[0]) : 'Recents' };
		}
		if (hoveredKey.startsWith('__stack__:')) {
			return { key: hoveredKey, text: getFolderStackLabel(hoveredKey.slice('__stack__:'.length)) };
		}
		const folder = latestFolderByKey.get(hoveredKey);
		if (folder) return { key: hoveredKey, text: folder.name };
		const name = latestEntryByKey.get(hoveredKey)?.name;
		return name ? { key: hoveredKey, text: name } : null;
	}

	function positionFloatingLabel(monKey: string, hoveredKey: string, text: string): void {
		const stage = surfaceWidgets.get(monKey);
		const fixed = labelFixedWidgets.get(monKey);
		const pill = labelPillWidgets.get(monKey);
		const btn = itemButtonWidgets.get(`${monKey}\0${hoveredKey}`);
		if (!stage || !fixed || !pill || !btn) return;
		try {
			const bounds = measureBounds(btn, stage);
			if (!bounds) return;
			const { x, y } = computeFloatingLabelPosition({
				bounds,
				pillWidth: Number(pill.get_width?.() ?? 0) || Math.max(48, text.length * 7.5 + 22),
				pillHeight: Number(pill.get_height?.() ?? 0) || 26,
				stageWidth: Number(stage.get_width?.() ?? 0),
				stageHeight: Number(stage.get_height?.() ?? 0),
				iconSize: cfg.iconSize,
				position: cfg.position
			});
			setFixedChildTransform(fixed, pill, { x, y, originX: 0, originY: 0 });
		} catch { /* ignore */ }
	}

	let activeDownloadPreview: any = null;

	function showDownloadPreviewStart(info: { urlCount: number; destDir: string; firstUrl?: string }): void {
		const folderName = info.destDir.slice(info.destDir.lastIndexOf('/') + 1) || 'Downloads';
		const handle = ctx?.emit('preview', {
			id: 'recents-download',
			source: 'dock-recents',
			icon: 'downloading',
			title: info.urlCount === 1 ? `Downloading to ${folderName}…` : `Downloading ${info.urlCount} files…`,
			detail: info.firstUrl ?? '',
			status: 'active',
			progress: -1,
			persistent: true,
			shelvable: true
		});
		if (handle) activeDownloadPreview = handle;
	}

	function showDownloadPreviewResult(result: {
		handled: boolean;
		summary?: string;
		tone?: 'default' | 'error';
		savedPaths?: string[];
		destDir?: string;
		isHtmlOnly?: boolean;
	}): void {
		const savedPath = result.savedPaths?.[0];
		const folderDir = result.destDir ?? '';
		const fileName = savedPath ? savedPath.slice(savedPath.lastIndexOf('/') + 1) : '';
		const payload: Record<string, unknown> =
			result.tone === 'error'
				? { id: 'recents-download', source: 'dock-recents', icon: 'error', title: 'Download failed', detail: result.summary ?? 'Could not save dropped item', status: 'error', persistent: false, durationMs: 4200 }
				: {
						id: 'recents-download',
						source: 'dock-recents',
						icon: result.isHtmlOnly ? 'language' : 'download_done',
						title: result.isHtmlOnly ? 'Saved webpage' : fileName || 'Downloaded',
						detail: result.summary ?? fileName,
						status: 'done',
						persistent: false,
						shelvable: true,
						durationMs: 5500,
						...(savedPath
							? {
									media: { path: savedPath, draggable: true, tooltip: 'Drag into any app' },
									actions: [
										{ id: 'open-file', label: 'Open', primary: true, onActivate: () => void openUriInAppScope(`file://${savedPath}`) },
										...(folderDir ? [{ id: 'show-folder', label: 'Folder', onActivate: () => void openUriInAppScope(`file://${folderDir}`) }] : [])
									]
								}
							: {})
					};
		if (activeDownloadPreview && !activeDownloadPreview.disposed && typeof activeDownloadPreview.emit === 'function') {
			activeDownloadPreview.emit(payload);
		} else {
			activeDownloadPreview = ctx?.emit('preview', payload) ?? null;
		}
	}

	function computePopupAnchor(
		monKey: string,
		buttonKey: string,
		popupW: number,
		popupH: number,
		explicitBtn?: any,
		emitRecentsOrigin = false
	): PopupAnchorSpec {
		const EDGE_PAD = 12;
		const useNormalTopExclusivity = Boolean(isTopHosted && hostedStrip?.reserveSpace);
		const exclusivity: 'ignore' | 'normal' = useNormalTopExclusivity ? 'normal' : 'ignore';
		const crossOffset = hostedStrip
			? isTopHosted
				? useNormalTopExclusivity
					? 8
					: hostedStrip.marginTop + (hostedStrip.height ?? Math.max(40, cfg.iconSize + 12)) + 10
				: hostedStrip.marginBottom + (hostedStrip.height ?? Math.max(40, cfg.iconSize + 12)) + 10
			: Math.max(76, cfg.margin + cfg.iconSize + 38);
		const btn = explicitBtn ?? itemButtonWidgets.get(`${monKey}\0${buttonKey}`);
		const win = windowWidgets.get(monKey) ?? btn?.get_root?.() ?? null;
		const meta = getMonitorOutputMeta(monKey);
		if (btn && win && meta.width > 0 && meta.height > 0 && typeof win.get_width === 'function') {
			try {
				const bounds = measureBounds(btn, win);
				const winWidth = Number(win.get_width() ?? 0);
				const winHeight = Number(win.get_height?.() ?? 0);
				if (bounds && winWidth > 0 && winHeight > 0 && bounds.width >= 8 && bounds.height >= 8) {
					const rawRect = computeOriginRectFromBounds({ bounds, winWidth, winHeight, outputWidth: meta.width, outputHeight: meta.height, position: cfg.position });
					const rect = hostedStrip
						? {
								...rawRect,
								x: hostedStrip.marginLeft + bounds.x,
								y: isTopHosted
									? hostedStrip.marginTop + bounds.y
									: meta.height - winHeight - hostedStrip.marginBottom + bounds.y
							}
						: rawRect;
					if (emitRecentsOrigin) ctx?.emit('dock:recents-origin', { output: meta.connector, rect });
					if (cfg.position === 'left' || cfg.position === 'right') {
						const marginTop = Math.round(Math.max(EDGE_PAD, Math.min(meta.height - popupH - EDGE_PAD, rect.y + rect.height / 2 - popupH / 2)));
						return cfg.position === 'left'
							? { anchor: 'top left', marginLeft: crossOffset, marginRight: 0, marginTop, marginBottom: 0, exclusivity }
							: { anchor: 'top right', marginLeft: 0, marginRight: crossOffset, marginTop, marginBottom: 0, exclusivity };
					}
					const marginLeft = Math.round(Math.max(EDGE_PAD, Math.min(meta.width - popupW - EDGE_PAD, rect.x + rect.width / 2 - popupW / 2)));
					if (isTopHosted) {
						return { anchor: 'top left', marginLeft, marginRight: 0, marginTop: crossOffset, marginBottom: 0, exclusivity };
					}
					return { anchor: 'bottom left', marginLeft, marginRight: 0, marginTop: 0, marginBottom: crossOffset, exclusivity };
				}
			} catch (err) {
				console.warn('[popup-anchor] compute failed:', err);
			}
		}
		if (cfg.position === 'left') return { anchor: 'left bottom', marginLeft: crossOffset, marginRight: 0, marginTop: 0, marginBottom: 24, exclusivity };
		if (cfg.position === 'right') return { anchor: 'right bottom', marginLeft: 0, marginRight: crossOffset, marginTop: 0, marginBottom: 24, exclusivity };
		if (isTopHosted) return { anchor: 'top left', marginLeft: 24, marginRight: 0, marginTop: crossOffset, marginBottom: 0, exclusivity };
		return { anchor: 'bottom left', marginLeft: 24, marginRight: 0, marginTop: 0, marginBottom: crossOffset, exclusivity };
	}

	const computeStackWindowAnchor = (monKey: string, stackId: string, explicitBtn?: any): PopupAnchorSpec =>
		computePopupAnchor(monKey, stackId === '__trash__' ? '__trash__' : `__stack__:${stackId}`, 320, 350, explicitBtn, stackId === '__recents__');

	function computeAppFolderAnchor(monKey: string, folderId: string, explicitBtn?: any): PopupAnchorSpec {
		const appCount = dockStore.appFolders.find((f) => f.id === folderId)?.apps.length ?? 0;
		const cols = appCount > 9 ? 4 : 3;
		const rows = Math.max(1, Math.ceil(appCount / cols));
		return computePopupAnchor(monKey, `__folder__:${folderId}`, cols === 4 ? 404 : 318, Math.min(410, 78 + rows * 88), explicitBtn);
	}

	function openStack(monKey: string, stackId: string, btn?: any): void {
		closeAppFolder(monKey);
		stackAnchorByMonitor = { ...stackAnchorByMonitor, [monKey]: computeStackWindowAnchor(monKey, stackId, btn) };
		stackOpenByMonitor = { ...stackOpenByMonitor, [monKey]: stackId };
	}

	function closeStack(monKey: string, checkReveal = true): void {
		if (!stackOpenByMonitor[monKey]) return;
		stackOpenByMonitor = { ...stackOpenByMonitor, [monKey]: null };
		stackAnchorByMonitor = { ...stackAnchorByMonitor, [monKey]: null };
		if (checkReveal) queueMicrotask(() => edgeReveal.maybeClearStickyReveal(monKey));
	}

	function closeAppFolder(monKey: string): void {
		if (!openFolderByMonitor[monKey]) return;
		openFolderByMonitor = { ...openFolderByMonitor, [monKey]: null };
		folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: null };
		folderOpenOptsByMonitor = { ...folderOpenOptsByMonitor, [monKey]: null };
		dockStore.clearForceReveal();
		queueMicrotask(() => edgeReveal.maybeClearStickyReveal(monKey));
	}

	function openAppFolder(monKey: string, folderId: string, explicitBtn?: any, opts?: { focusRename?: boolean; openPicker?: boolean }): void {
		closePreview(monKey);
		closeStack(monKey, false);
		folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: computeAppFolderAnchor(monKey, folderId, explicitBtn) };
		folderOpenOptsByMonitor = { ...folderOpenOptsByMonitor, [monKey]: { ...(opts ?? {}), seq: ++folderOpenSeq } };
		openFolderByMonitor = { ...openFolderByMonitor, [monKey]: folderId };
	}

	let lastOpenFolderShapeSig = '';
	$effect(() => {
		const folders = dockStore.appFolders;
		const parts: string[] = [];
		const activeEntries: Array<{ monKey: string; folderId: string }> = [];
		for (const [monKey, fid] of Object.entries(openFolderByMonitor)) {
			const f = fid ? folders.find((item) => item.id === fid) : undefined;
			if (!f) continue;
			const cols = f.apps.length > 9 ? 4 : 3;
			parts.push(`${monKey}:${fid}:${cols}x${Math.max(1, Math.ceil(f.apps.length / cols))}`);
			activeEntries.push({ monKey, folderId: fid! });
		}
		const sig = parts.join('|');
		if (sig === lastOpenFolderShapeSig) return;
		const prevSig = lastOpenFolderShapeSig;
		lastOpenFolderShapeSig = sig;
		if (!prevSig || activeEntries.length === 0) return;
		untrack(() => {
			for (const { monKey, folderId } of activeEntries) {
				const btn = itemButtonWidgets.get(`${monKey}\0__folder__:${folderId}`);
				folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: computeAppFolderAnchor(monKey, folderId, btn) };
			}
		});
	});

	const toggleAppFolder = (monKey: string, folderId: string, explicitBtn?: any) =>
		openFolderByMonitor[monKey] === folderId ? closeAppFolder(monKey) : openAppFolder(monKey, folderId, explicitBtn);

	function handleFolderAppDropFiles(monKey: string, item: DockFolderAppItem, payload: any): void {
		const files = extractDropTargets(payload);
		if (files.length === 0) return;
		dockStore.launchAppWithFiles(item.desktopId ?? item.appId, files);
		announce(surfaceWidgets.get(monKey), `Opened ${files.length} item(s) with ${item.name}`, 'medium');
	}

	function scheduleLabelPosition(monKey: string): void {
		stopFrameMap(labelFrameStops, (k) => k === monKey);
		const info = getFloatingLabelInfo(monKey);
		if (!info) return;
		positionFloatingLabel(monKey, info.key, info.text);
		const pill = labelPillWidgets.get(monKey);
		if (!pill) return;
		let frames = 0;
		const stop = onFrame(pill, () => {
			const cur = getFloatingLabelInfo(monKey);
			if (cur) positionFloatingLabel(monKey, cur.key, cur.text);
			if (++frames >= 2) {
				if (labelFrameStops.get(monKey) === stop) labelFrameStops.delete(monKey);
				return false;
			}
			return true;
		});
		labelFrameStops.set(monKey, stop);
	}

	$effect(() => {
		const targets = monitorTargets;
		void cfg.position; void cfg.iconSize; void hoveredEntryKeyByMonitor; void previewKeyByMonitor;
		void menuOpenByMonitor; void stackOpenByMonitor; void openFolderByMonitor;
		void dndSnapshotByMonitor; void draggingKeyByMonitor; void dockStore.entries;
		untrack(() => { for (const t of targets) if (getFloatingLabelInfo(t.key)) scheduleLabelPosition(t.key); });
	});

	const attachLabelLayer = (monKey: string) =>
		memoAttach(labelLayerAttachments, monKey, () =>
			setup((fixed: any) => {
				labelFixedWidgets.set(monKey, fixed);
				try { fixed?.get_parent?.()?.set_measure_overlay?.(fixed, false); } catch { /* ignore */ }
				queueMicrotask(() => scheduleLabelPosition(monKey));
				return () => { if (labelFixedWidgets.get(monKey) === fixed) labelFixedWidgets.delete(monKey); };
			})
		);

	const attachFloatingLabel = (monKey: string) =>
		memoAttach(floatingLabelAttachments, monKey, () =>
			setup((pill: any) => {
				labelPillWidgets.set(monKey, pill);
				queueMicrotask(() => scheduleLabelPosition(monKey));
				return () => {
					stopFrameMap(labelFrameStops, (k) => k === monKey);
					if (labelPillWidgets.get(monKey) === pill) labelPillWidgets.delete(monKey);
				};
			})
		);

	const attachRoving = (monKey: string, vertical: boolean) =>
		memoAttach(rovingAttachments, `${monKey}\0${vertical ? 'v' : 'h'}`, () =>
			rovingTabIndex({ orientation: vertical ? 'vertical' : 'horizontal', wrap: true })
		);

	function getMonitorOutputMeta(monKey: string): { connector: string | null; width: number; height: number } {
		const connector = connectorByMonKey.get(monKey) ?? null;
		const outputs = compositor?.outputs ?? [];
		const matched = (connector ? outputs.find((o) => o.name === connector) : undefined) ?? compositor?.focusedOutput ?? outputs[0] ?? null;
		return {
			connector: matched?.name ?? connector,
			width: Math.max(320, Number(matched?.width ?? 2560)),
			height: Math.max(240, Number(matched?.height ?? 1600))
		};
	}

	function computeDockItemOutputRect(monKey: string, entryKey: string): CompositorOriginRect {
		const meta = getMonitorOutputMeta(monKey);
		const cacheKey = `${monKey}\0${entryKey}`;
		const win = windowWidgets.get(monKey);
		const btn = itemButtonWidgets.get(cacheKey);
		if (edgeReveal.revealerOpenByMonitor[monKey] && win && btn && typeof win.get_width === 'function') {
			try {
				const winWidth = Number(win.get_width() ?? 0);
				const winHeight = Number(win.get_height?.() ?? 0);
				const bounds = measureBounds(btn, win);
				if (bounds && winWidth > 0 && winHeight > 0 && bounds.width >= 8 && bounds.height >= 8) {
					const rawRect = computeOriginRectFromBounds({ bounds, winWidth, winHeight, outputWidth: meta.width, outputHeight: meta.height, position: cfg.position });
					const rect = hostedStrip
						? {
								...rawRect,
								x: hostedStrip.marginLeft + bounds.x,
								y: isTopHosted
									? hostedStrip.marginTop + bounds.y
									: meta.height - winHeight - hostedStrip.marginBottom + bounds.y
							}
						: rawRect;
					cachedOriginRects.set(cacheKey, rect);
					return rect;
				}
			} catch { /* fallback */ }
		}
		const cached = cachedOriginRects.get(cacheKey);
		if (cached) return cached;
		const totalEntries = Math.max(1, latestEntriesRef.entries.length);
		return estimateDockItemOutputRect({
			totalEntries,
			entryIndex: latestIdxByKey.get(entryKey) ?? Math.floor(totalEntries * 0.5),
			iconSize: cfg.iconSize,
			margin: cfg.margin,
			outputWidth: meta.width,
			outputHeight: meta.height,
			position: cfg.position
		});
	}

	function reportOriginForEntry(monKey: string, entry: DockAppEntry, registerLaunch: boolean): void {
		const facet = compositor?.launchOrigins;
		if (!facet) return;
		const rect = computeDockItemOutputRect(monKey, entry.key);
		const output = getMonitorOutputMeta(monKey).connector ?? undefined;
		const sig = formatOriginRectSig(rect);
		for (const appId of collectOriginAppIds(entry)) {
			const dedupKey = `${output ?? ''}\0${appId.toLowerCase()}`;
			if (lastReportedOriginSig.get(dedupKey) !== sig) {
				lastReportedOriginSig.set(dedupKey, sig);
				void facet.setAppOrigin(appId, rect, output);
			}
			if (registerLaunch) void facet.registerLaunchOrigin({ appId, output, rect, ttlMs: 8000 });
		}
	}

	function handleActivate(monKey: string, entry: DockAppEntry): void {
		closePreview(monKey);
		triggerLaunchHop(entry);
		reportOriginForEntry(monKey, entry, entry.runningCount === 0);
		void dockStore.activateEntry(entry, computeDockItemOutputRect(monKey, entry.key));
	}

	function handleWindowPointerMove(monKey: string, x: number, y: number): void {
		if (!draggingKeyByMonitor[monKey]) return;
		const win = windowWidgets.get(monKey);
		const surface = surfaceWidgets.get(monKey);
		let outside = false;
		if (win && surface) {
			try {
				const bounds = measureBounds(surface, win);
				if (bounds) outside = isPointerDraggedOutsideDock(cfg.position, bounds, x, y, 42);
			} catch { /* ignore */ }
		}
		if (Boolean(dragOffByMonitor[monKey]) !== outside) dragOffByMonitor = { ...dragOffByMonitor, [monKey]: outside };
	}

	function handleWindowKeyDown(monKey: string, e: { key?: string; preventDefault?: () => void }): boolean {
		if (e.key !== 'Escape') return false;
		if (openFolderByMonitor[monKey]) { closeAppFolder(monKey); e.preventDefault?.(); return true; }
		if (previewKeyByMonitor[monKey]) { closePreview(monKey); e.preventDefault?.(); return true; }
		if (edgeReveal.focusedByMonitor[monKey] || dockStore.forceReveal) {
			edgeReveal.setFocused(monKey, false);
			dockStore.clearForceReveal();
			edgeReveal.maybeClearStickyReveal(monKey);
			e.preventDefault?.();
			return true;
		}
		return false;
	}

	function syncDockInputRegion(monKey: string): void {
		const win = windowWidgets.get(monKey);
		if (!win || !win.get_mapped?.()) return;
		if (!edgeReveal.revealerOpenByMonitor[monKey]) { applyEmptyInputRegion(win); return; }
		if (draggingKeyByMonitor[monKey]) { clearInputRegion(win); return; }
		const shelf = shelfWidgets.get(monKey);
		if (shelf) {
			try {
				const bounds = measureBounds(shelf, win);
				if (bounds && bounds.width > 1 && bounds.height > 1) applyRectsInputRegion(win, [bounds]);
			} catch { /* ignore */ }
		}
	}

	function scheduleInputRegionSync(monKey: string): void {
		stopFrameMap(inputRegionFrameStops, (k) => k === monKey);
		const win = windowWidgets.get(monKey);
		if (!win || !win.get_mapped?.()) return;
		let ticks = 0;
		const stop = onFrame(win, () => {
			syncDockInputRegion(monKey);
			if (++ticks >= 2) {
				if (inputRegionFrameStops.get(monKey) === stop) inputRegionFrameStops.delete(monKey);
				return false;
			}
			return true;
		});
		inputRegionFrameStops.set(monKey, stop);
	}

	const attachDockShelf = (monKey: string) =>
		memoAttach(dockShelfAttachments, monKey, () =>
			setup((widget: any) => {
				shelfWidgets.set(monKey, widget);
				scheduleInputRegionSync(monKey);
				return () => { if (shelfWidgets.get(monKey) === widget) shelfWidgets.delete(monKey); };
			})
		);

	$effect(() => {
		const targets = monitorTargets;
		void edgeReveal.revealerOpenByMonitor; void draggingKeyByMonitor; void dockStore.entries.length;
		void dockStore.pinnedSlots.length; void cfg.iconSize; void cfg.margin; void cfg.position;
		void cfg.showFolderStacks; void cfg.showTrashStack; void cfg.showSeparator;
		untrack(() => { for (const t of targets) scheduleInputRegionSync(t.key); });
	});

	const attachDockWindow = (monKey: string) =>
		memoAttach(dockWindowAttachments, monKey, () =>
			setup((win: any) => {
				windowWidgets.set(monKey, win);
				applyA11yToWindow(win);
				const scope = new SignalScope();
				let hookedSurface: any = null;
				const stopReveal = edgeReveal.attachWindowReveal(monKey, win, {
					onMapped: () => {
						const gdkSurface = win.get_surface?.() ?? null;
						if (gdkSurface && gdkSurface !== hookedSurface) {
							hookedSurface = gdkSurface;
							scope.connect(gdkSurface, 'layout', () => scheduleInputRegionSync(monKey));
						}
						scheduleInputRegionSync(monKey);
					},
					onOpened: () => {
						scheduleInputRegionSync(monKey);
						focusCtrl.flushPending(monKey);
					}
				});
				scope.add(stopReveal);
				scope.add(() => {
					stopFrameMap(inputRegionFrameStops, (k) => k === monKey);
					if (windowWidgets.get(monKey) === win) windowWidgets.delete(monKey);
				});
				return () => scope.dispose();
			})
		);

	function handleDockPointerEnter(monKey: string, x: number, y: number): void {
		edgeReveal.handleSurfaceEnter(monKey);
		if (!draggingKeyByMonitor[monKey]) getMagneticWave(monKey).onPointerMotion(x, y);
	}

	function handleDockPointerMove(monKey: string, x: number, y: number): void {
		if (!draggingKeyByMonitor[monKey]) getMagneticWave(monKey).onPointerMotion(x, y);
	}

	function handleDockPointerLeave(monKey: string): void {
		clearHoveredItem(monKey);
		magneticWaves.get(monKey)?.onPointerLeave();
		schedulePreviewHide(monKey);
		edgeReveal.handleSurfaceLeave(monKey);
	}

	const attachDockPresence = (monKey: string) =>
		memoAttach(dockPresenceAttachments, monKey, () =>
			setup((widget: any) => {
				surfaceWidgets.set(monKey, widget);
				const wave = getMagneticWave(monKey);
				wave.attachSurface(widget, cfg.position);
				return () => {
					edgeReveal.cancelSurfaceLeave(monKey);
					if (magneticWaves.get(monKey) === wave) magneticWaves.delete(monKey);
					if (surfaceWidgets.get(monKey) === widget) surfaceWidgets.delete(monKey);
				};
			})
		);

	function handleItemPointerEnter(monKey: string, entryKey: string): void {
		if (draggingKeyByMonitor[monKey]) return;
		setHoveredItem(monKey, latestIdxByKey.get(entryKey) ?? -1, entryKey);
		const cur = latestEntryByKey.get(entryKey);
		if (cur) {
			if (cur.runningCount > 0) requestThumbsForEntry(cur);
			schedulePreviewShow(monKey, cur);
		}
	}

	function handleNonAppHover(monKey: string, key: string, idx: number): void {
		if (draggingKeyByMonitor[monKey]) return;
		closePreview(monKey);
		setHoveredItem(monKey, idx, key);
	}

	function handleItemPointerUp(monKey: string, entryKey: string, e: { button?: number }): void {
		if (e.button !== 1) return;
		const current = latestEntryByKey.get(entryKey);
		if (!current) return;
		triggerLaunchHop(current);
		reportOriginForEntry(monKey, current, true);
		dockStore.launchApp(current.desktopId ?? current.appId);
	}

	function handleItemWheel(monKey: string, entryKey: string, e: { deltaY?: number; preventDefault?: () => void }): boolean {
		const dy = Number(e.deltaY ?? 0);
		const current = latestEntryByKey.get(entryKey);
		if (!current || current.windows.length === 0 || Math.abs(dy) < 0.001) return false;
		if (!menuOpenByMonitor[monKey] && !draggingKeyByMonitor[monKey]) {
			cancelPreviewTimers(monKey);
			if (previewKeyByMonitor[monKey] !== current.key) {
				previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: current.key };
				requestThumbsForEntry(current);
			}
		}
		const acc = (scrollAccumByEntry.get(entryKey) ?? 0) + dy;
		const nowMs = Date.now();
		if (Math.abs(acc) < 0.8 || nowMs - (lastScrollMsByEntry.get(entryKey) ?? 0) < 110) {
			scrollAccumByEntry.set(entryKey, acc);
			e.preventDefault?.();
			return true;
		}
		scrollAccumByEntry.set(entryKey, 0);
		lastScrollMsByEntry.set(entryKey, nowMs);
		void dockStore.cycleEntryWindows(current, acc > 0 ? 1 : -1);
		e.preventDefault?.();
		return true;
	}

	const attachItemButton = (monKey: string, entryKey: string) =>
		memoAttach(itemButtonAttachments, `${monKey}\0${entryKey}`, () =>
			setup((widget: any) => {
				const k = `${monKey}\0${entryKey}`;
				itemButtonWidgets.set(k, widget);
				return () => { if (itemButtonWidgets.get(k) === widget) itemButtonWidgets.delete(k); };
			})
		);

	function cancelSpringLoad(cacheKey: string): void {
		const t = springLoadTimers.get(cacheKey);
		if (t) { clearTimeout(t); springLoadTimers.delete(cacheKey); }
	}

	function setExternalDragActive(monKey: string, active: boolean): void {
		const prevTimer = externalDragLeaveTimers.get(monKey);
		if (prevTimer) { clearTimeout(prevTimer); externalDragLeaveTimers.delete(monKey); }
		if (active) {
			edgeReveal.cancelSurfaceLeave(monKey);
			if (!externalDragByMonitor[monKey]) externalDragByMonitor = { ...externalDragByMonitor, [monKey]: true };
			if (cfg.visibility !== 'always') edgeReveal.setRevealed(monKey, true);
			return;
		}
		externalDragLeaveTimers.set(
			monKey,
			setTimeout(() => {
				externalDragLeaveTimers.delete(monKey);
				if (externalDragByMonitor[monKey]) externalDragByMonitor = { ...externalDragByMonitor, [monKey]: false };
				edgeReveal.maybeClearStickyReveal(monKey);
			}, 120)
		);
	}

	function clearExternalDragImmediately(monKey: string): void {
		const prevTimer = externalDragLeaveTimers.get(monKey);
		if (prevTimer) { clearTimeout(prevTimer); externalDragLeaveTimers.delete(monKey); }
		if (externalDragByMonitor[monKey]) externalDragByMonitor = { ...externalDragByMonitor, [monKey]: false };
		queueMicrotask(() => edgeReveal.maybeClearStickyReveal(monKey));
	}

	const attachPreviewDrop = (monKey: string, win: DockWinItem): UiAttachment =>
		memoAttach(previewDropAttachments, `${monKey}\0preview\0${win.id}`, () => {
			const cacheKey = `${monKey}\0preview\0${win.id}`;
			return nativeDropTarget({
				accept: ['files', 'text'],
				action: 'copy',
				hoverClass: 'dnd-drop-over',
				onEnter: () => {
					setExternalDragActive(monKey, true);
					cancelPreviewTimers(monKey);
					cancelSpringLoad(cacheKey);
					springLoadTimers.set(cacheKey, setTimeout(() => {
						springLoadTimers.delete(cacheKey);
						void dockStore.focusWindow(win);
						closePreview(monKey);
					}, 260));
				},
				onLeave: () => { cancelSpringLoad(cacheKey); setExternalDragActive(monKey, false); },
				onDrop: () => { cancelSpringLoad(cacheKey); setExternalDragActive(monKey, false); void dockStore.focusWindow(win); closePreview(monKey); return false; }
			});
		});

	const attachHotspotDrop = (monKey: string) =>
		memoAttach(hotspotDropAttachments, monKey, () =>
			nativeDropTarget({
				accept: ['files', 'text'],
				action: 'all',
				hoverClass: '',
				onEnter: () => { setExternalDragActive(monKey, true); edgeReveal.revealFromEdge(monKey); },
				onLeave: () => setExternalDragActive(monKey, false),
				onDrop: () => { clearExternalDragImmediately(monKey); return false; }
			})
		);

	const attachStageDrop = (monKey: string) =>
		memoAttach(stageDropAttachments, monKey, () =>
			nativeDropTarget({
				accept: ['files', 'text'],
				action: 'all',
				hoverClass: '',
				onEnter: () => setExternalDragActive(monKey, true),
				onMotion: (x: number, y: number) => {
					setExternalDragActive(monKey, true);
					if (!draggingKeyByMonitor[monKey]) getMagneticWave(monKey).onPointerMotion(x, y);
				},
				onLeave: () => setExternalDragActive(monKey, false),
				onDrop: () => { clearExternalDragImmediately(monKey); return false; }
			})
		);

	const attachItemDrop = (monKey: string, entryKey: string) =>
		memoAttach(itemDropAttachments, `${monKey}\0${entryKey}`, () => {
			const cacheKey = `${monKey}\0${entryKey}`;
			return nativeDropTarget({
				accept: ['files', 'text'],
				action: 'all',
				hoverClass: 'dnd-drop-over',
				onEnter: () => {
					setExternalDragActive(monKey, true);
					cancelSpringLoad(cacheKey);
					const current = latestEntryByKey.get(entryKey);
					if (current && current.runningCount > 0) {
						springLoadTimers.set(cacheKey, setTimeout(() => {
							springLoadTimers.delete(cacheKey);
							const latest = latestEntryByKey.get(entryKey);
							if (!latest || latest.runningCount === 0) return;
							if (latest.windows.length > 1) {
								cancelPreviewTimers(monKey);
								previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: entryKey };
								requestThumbsForEntry(latest);
							} else if (latest.windows[0]) {
								void dockStore.focusWindow(latest.windows[0]);
							}
						}, SPRING_LOAD_DELAY_MS));
					}
				},
				onLeave: () => { cancelSpringLoad(cacheKey); setExternalDragActive(monKey, false); },
				onDrop: (payload) => {
					cancelSpringLoad(cacheKey);
					clearExternalDragImmediately(monKey);
					const current = latestEntryByKey.get(entryKey);
					const targets = current ? extractDropTargets(payload, true) : [];
					if (!current || targets.length === 0) return false;
					triggerLaunchHop(current);
					reportOriginForEntry(monKey, current, true);
					return dockStore.launchAppWithFiles(current.desktopId ?? current.appId, targets);
				}
			});
		});

	const attachTrashDrop = (monKey: string) =>
		memoAttach(trashDropAttachments, monKey, () =>
			nativeDropTarget({
				accept: ['files', 'text'],
				action: 'all',
				hoverClass: 'dnd-drop-over',
				onEnter: () => setExternalDragActive(monKey, true),
				onLeave: () => setExternalDragActive(monKey, false),
				onDrop: (payload) => {
					clearExternalDragImmediately(monKey);
					void dispatchTrashDrop(payload).then((result) => {
						if (!result.handled) return;
						void recountTrash();
						if (result.summary) {
							ctx?.emit('toast', { id: 'dock-trash', label: 'Trash', text: result.summary, icon: result.tone === 'error' ? 'error' : 'delete' });
						}
					});
					return true;
				}
			})
		);

	const attachItemMenu = (monKey: string, entryKey: string) =>
		memoAttach(itemMenuAttachments, `${monKey}\0${entryKey}`, () =>
			contextMenuTrigger(() => {
				const api = itemMenus.get(`${monKey}\0${entryKey}`);
				if (!api) return undefined;
				closePreview(monKey);
				clearHoveredItem(monKey);
				menuOpenByMonitor = { ...menuOpenByMonitor, [monKey]: true };
				return api;
			})
		);

	const attachTrashMenu = (monKey: string) =>
		memoAttach(trashMenuAttachments, monKey, () =>
			contextMenuTrigger(() => {
				closePreview(monKey);
				clearHoveredItem(monKey);
				menuOpenByMonitor = { ...menuOpenByMonitor, [monKey]: true };
				return trashMenus.get(monKey);
			})
		);

	function buildMenuItems(monKey: string, entry: DockAppEntry): ContextMenuItem[] {
		const items: ContextMenuItem[] = [{ id: 'hdr', label: entry.name, section: true }];
		if (entry.windows.length > 1) {
			for (const win of entry.windows.slice(0, 6)) {
				items.push({ id: `win-${win.id}`, label: win.title || entry.name, icon: win.focused ? 'radio_button_checked' : 'web_asset', checked: win.focused, action: () => void dockStore.focusWindow(win) });
			}
			items.push({ id: 'sep-wins', label: '', separator: true });
		}
		if (entry.desktopId) {
			items.push({
				id: 'new-win',
				label: 'New Window',
				icon: 'open_in_new',
				action: () => { reportOriginForEntry(monKey, entry, true); dockStore.launchApp(entry.desktopId!); }
			});
		}
		items.push(
			{ id: 'pin', label: entry.pinned ? 'Unpin from Dock' : 'Pin to Dock', icon: 'push_pin', checked: entry.pinned, action: () => dockStore.togglePin(entry.desktopId ?? entry.appId) },
			{
				id: 'new-folder-with-app',
				label: 'New Folder with App',
				icon: 'create_new_folder',
				action: () => {
					const folder = dockStore.createFolderFromApp(entry.desktopId ?? entry.appId, 'New Folder');
					const win = windowWidgets.get(monKey);
					let opened = false;
					const openNow = () => { if (!opened) { opened = true; openAppFolder(monKey, folder.id, undefined, { focusRename: true }); } };
					if (win) {
						let ticks = 0;
						onFrame(win, () => (++ticks >= 2 ? (openNow(), false) : true));
					}
					setTimeout(openNow, 50);
				}
			}
		);
		for (const f of dockStore.appFolders.filter((f) => !f.apps.some((a) => a.key === entry.key)).slice(0, 4)) {
			items.push({
				id: `to-folder-${f.id}`,
				label: entry.pinned ? `Move to "${f.name}"` : `Add to "${f.name}"`,
				icon: 'drive_file_move',
				action: () => dockStore.addAppToFolder(f.id, entry.desktopId ?? entry.appId, entry.pinned)
			});
		}
		if (entry.actions.length > 0) {
			items.push({ id: 'sep-actions', label: '', separator: true });
			for (const act of entry.actions.slice(0, 6)) {
				items.push({
					id: `action-${act.id}`,
					label: act.name,
					icon: 'bolt',
					action: () => { reportOriginForEntry(monKey, entry, true); dockStore.launchAppAction(entry.desktopId ?? entry.appId, act.id); }
				});
			}
		}
		let entryAudio: ReturnType<typeof dockStore.resolveEntryAudioState>;
		try { entryAudio = dockStore.resolveEntryAudioState(entry); } catch { entryAudio = null; }
		if (entryAudio) {
			const targetLabel = entryAudio.source === 'decorator' ? entryAudio.label : undefined;
			items.push({
				id: 'toggle-audio-mute',
				label: targetLabel
					? `${entryAudio.muted ? 'Unmute' : 'Mute'} ${targetLabel}`
					: entryAudio.muted ? 'Unmute App Audio' : 'Mute App Audio',
				icon: entryAudio.muted ? 'volume_up' : 'volume_off',
				action: () => void dockStore.toggleEntryAudioMute(entry)
			});
		}
		const primaryWin = entry.windows.find((w) => w.focused) ?? entry.windows[0] ?? (entry.appId ? { appId: entry.appId } : null);
		let rawDecoratedItems: ContextMenuItem[];
		try { rawDecoratedItems = primaryWin ? collectWindowMenuItems(primaryWin) : []; } catch { rawDecoratedItems = []; }
		for (const item of rawDecoratedItems) {
			if (entryAudio?.source === 'decorator' && item.id === 'page-mute') continue;
			if (entry.actions.length > 0 && (item.id.startsWith('webapp-shortcut-') || item.id === 'hdr-webapp-shortcuts' || item.id === 'sep-webapp-shortcuts')) continue;
			if (entry.pinned && (item.id === 'webapp-pin-dock' || item.id === 'sep-webapp-pin')) continue;
			items.push(item);
		}
		if (entry.runningCount > 0) {
			const targetWin = primaryWin && 'id' in primaryWin ? primaryWin : entry.windows[0];
			const isMinimized = Boolean(targetWin && 'minimized' in targetWin && targetWin.minimized);
			items.push(
				{ id: 'sep-close', label: '', separator: true },
				...(targetWin && 'id' in targetWin && dockStore.compositor
					? [{
							id: 'toggle-minimize',
							label: isMinimized ? 'Restore Window' : 'Minimize Window',
							icon: isMinimized ? 'open_in_full' : 'minimize',
						action: () => {
							const rect = computeDockItemOutputRect(monKey, entry.key);
							const comp = dockStore.compositor;
							if (isMinimized) {
								void comp?.unminimizeWindow?.(targetWin.id, rect)?.catch?.((err) => console.warn('[dock] unminimizeWindow failed:', err));
							} else {
								void comp?.minimizeWindow?.(targetWin.id, rect)?.catch?.((err) => console.warn('[dock] minimizeWindow failed:', err));
							}
						}
						}]
					: []),
				{ id: 'close-all', label: entry.runningCount > 1 ? `Close All (${entry.runningCount})` : 'Close Window', icon: 'close', danger: true, action: () => void dockStore.closeAllWindows(entry) }
			);
		}
		const seenIds = new Set<string>();
		return items.map((item) => {
			const baseId = item.id || 'item';
			let id = baseId;
			let n = 1;
			while (seenIds.has(id)) id = `${baseId}-${++n}`;
			seenIds.add(id);
			return id === item.id ? item : { ...item, id };
		});
	}

	function isGlobeIcon(entry: DockAppEntry): boolean {
		return (
			entry.iconName === 'applications-internet' ||
			entry.iconName === 'internet-web-browser' ||
			entry.iconName === 'web-browser' ||
			(!entry.iconName && entry.appId.startsWith('chrome-'))
		);
	}
</script>

{#snippet dockDotSlot(running: boolean, focused: boolean, vertical: boolean)}
	<box class="dock-dots {vertical ? 'vertical' : 'horizontal'}" halign={vertical ? undefined : 'center'} valign={vertical ? 'center' : undefined}>
		{#if running}
			<box class="shell-indicator-dot dock-dot" class:focused />
		{/if}
	</box>
{/snippet}

{#snippet renderDockItem(entry: DockAppEntry, monKey: string, visualIdx: number)}
	{@const menuKey = `${monKey}\0${entry.key}`}
	{@const hovIdx = hoveredIndexByMonitor[monKey] ?? -1}
	{@const dist = hovIdx >= 0 ? Math.abs(visualIdx - hovIdx) : 99}
	{@const entryAudio = dockStore.resolveEntryAudioState(entry)}
	{@const showPreview =
		previewKeyByMonitor[monKey] === entry.key &&
		entry.runningCount > 0 &&
		!menuOpenByMonitor[monKey] &&
		!draggingKeyByMonitor[monKey]}
	<box class="dock-item-wrap" hexpand vexpand>
		<ContextMenu
			label={`${entry.name} options`}
			items={() => buildMenuItems(monKey, entry)}
			onbind={(api) => itemMenus.set(menuKey, api)}
			onclose={() => {
				menuOpenByMonitor = { ...menuOpenByMonitor, [monKey]: false };
				queueMicrotask(() => edgeReveal.maybeClearStickyReveal(monKey));
			}}
		/>

		{#if showPreview}
			{@const visibleWindows = entry.windows.slice(0, 4)}
			{@const { width: previewW, height: previewH } = computePreviewDimensions(visibleWindows.length)}
			<popover
				type="context"
				class="shell-popover dock-preview-popover blur-r-popover"
				autohide={false}
				has-arrow={false}
				position={cfg.position === 'left' ? 'right' : cfg.position === 'right' ? 'left' : 'top'}
				onpointerenter={() => cancelPreviewHide(monKey)}
				onpointerleave={() => schedulePreviewHide(monKey)}
				{@attach attachPreviewPopAnim}
				{@attach attachPreviewPopover(monKey)}
				{@attach previewEscapeTrap(monKey)}
			>
				<box
					class="dock-preview-strip"
					orientation={isVertical && visibleWindows.length > 1 ? 'vertical' : 'horizontal'}
					spacing={5}
					accessible-role="group"
					aria-label={`${entry.name} open window previews`}
				>
					{#each visibleWindows as win (win.id)}
						{@const thumbTex = thumbs?.getThumbTexture(win) ?? null}
						<overlay class="dock-preview-item" class:focused={win.focused} width-request={previewW} height-request={previewH}>
							<button
								class="dock-preview-btn"
								class:focused={win.focused}
								focusable
								hexpand
								vexpand
								aria-label={`Focus ${win.title || entry.name}`}
								onclick={() => { closePreview(monKey); void dockStore.focusWindow(win); }}
								{@attach attachPreviewDrop(monKey, win)}
							>
								<overlay class="dock-preview-frame" class:has-thumb={Boolean(thumbTex)} overflow="hidden">
									<LiveThumbFrame
										class="dock-preview-thumb"
										texture={thumbTex}
										width={previewW}
										height={previewH}
										gicon={entry.gicon}
										iconName={entry.iconName}
										fallbackIconSize={38}
									/>
									<box type="overlay" class="dock-preview-caption" valign="end" halign="fill" spacing={6} can-target={false}>
										{#if win.focused}<box class="shell-indicator-dot dock-preview-focus-dot" valign="center" />{/if}
										<label class="dock-preview-title" xalign={0} hexpand ellipsize="end" max-width-chars={24}>
											{win.title || entry.name}
										</label>
									</box>
								</overlay>
							</button>
							<button
								type="overlay"
								class="dock-preview-close"
								halign="end"
								valign="start"
								margin-top={6}
								margin-end={6}
								focusable
								aria-label={`Close ${win.title || entry.name}`}
								tooltip="Close window"
								onclick={() => void compositor?.closeWindow(win.id)}
							>
								<MatIcon name="close" size={11} center />
							</button>
						</overlay>
					{/each}
				</box>
			</popover>
		{/if}

		<button
			class="dock-item shell-dock-item"
			class:focused={entry.focused}
			class:running={entry.runningCount > 0}
			class:urgent={entry.urgent}
			class:mag-0={dist === 0}
			class:mag-1={dist === 1}
			class:launching={Boolean(launchingKeys[entry.key])}
			hexpand
			vexpand
			focusable
			aria-label={formatDockItemAriaLabel(entry)}
			onclick={() => handleActivate(monKey, entry)}
			onpointerenter={() => handleItemPointerEnter(monKey, entry.key)}
			onpointerleave={() => { clearHoverKey(monKey, entry.key); schedulePreviewHide(monKey); }}
			onpointerup={(e: { button?: number }) => handleItemPointerUp(monKey, entry.key, e)}
			onwheel={(e: { deltaY?: number; preventDefault?: () => void }) => handleItemWheel(monKey, entry.key, e)}
			onscroll={(e: { deltaY?: number; preventDefault?: () => void }) => handleItemWheel(monKey, entry.key, e)}
			{@attach attachItemButton(monKey, entry.key)}
			{@attach attachItemDrop(monKey, entry.key)}
			{@attach attachItemMenu(monKey, entry.key)}
			{@attach getDockDnd(monKey).attachItem(entry.key)}
		>
			<overlay hexpand vexpand>
				<box type="child" class="dock-item-inner" orientation={isVertical ? 'horizontal' : 'vertical'} spacing={2} halign="center" valign="center">
					{#if cfg.position === 'right'}{@render dockDotSlot(entry.runningCount > 0, entry.focused, true)}{/if}

					<overlay class="dock-icon-slot" overflow="visible" width-request={effectiveIconSize} height-request={effectiveIconSize} can-target={false} halign="center" valign="center">
						<box width-request={effectiveIconSize} height-request={effectiveIconSize} can-target={false} />
						<fixed type="overlay" class="dock-icon-fixed" overflow="visible" can-target={false} halign="fill" valign="fill">
							<box class="dock-icon-visual" can-target={false} halign="center" valign="center" {@attach attachMagneticVisual(monKey, entry.key)}>
								<overlay class="dock-icon-badge-layer" overflow="visible" width-request={effectiveIconSize} height-request={effectiveIconSize} can-target={false}>
									{#if entry.gicon}
										<image class="dock-icon-img" gicon={entry.gicon} pixel-size={effectiveIconSize} />
									{:else if isGlobeIcon(entry)}
										<box class="dock-fallback-globe" width-request={effectiveIconSize} height-request={effectiveIconSize} halign="center" valign="center">
											<MatIcon name="public" size={Math.round(effectiveIconSize * 0.64)} center />
										</box>
									{:else if entry.iconName && (entry.iconName.startsWith('/') || entry.iconName.startsWith('file://'))}
										<CoverImage
											file={entry.iconName.startsWith('file://') ? entry.iconName.slice(7) : entry.iconName}
											width={effectiveIconSize}
											height={effectiveIconSize}
											radius={Math.round(effectiveIconSize * 0.22)}
										/>
									{:else if entry.iconName}
										<image class="dock-icon-img" icon-name={entry.iconName} pixel-size={effectiveIconSize} />
									{:else}
										<MatIcon name="apps" size={Math.round(effectiveIconSize * 0.65)} />
									{/if}

									{#if entry.badgeCount > 0}
										<label type="overlay" class="shell-badge dock-count-badge shell-num" halign="end" valign="start" can-target={false}>
											{entry.badgeCount > 99 ? '99+' : String(entry.badgeCount)}
										</label>
									{:else if entry.urgent}
										<box type="overlay" class="shell-badge dock-urgent-badge" halign="end" valign="start" can-target={false} />
									{/if}

									{#if entryAudio}
										<box
											type="overlay"
											class={['dock-audio-badge', { muted: entryAudio.muted }]}
											halign={entry.badgeCount > 0 || entry.urgent ? 'start' : 'end'}
											valign="start"
											can-target={false}
										>
											<MatIcon name={entryAudio.muted ? 'volume_off' : 'volume_up'} size={9} center />
										</box>
									{/if}

									{#if entry.progress !== null}
										<progressbar type="overlay" class="dock-progress-bar" fraction={entry.progress} halign="fill" valign="end" can-target={false} />
									{/if}
								</overlay>
							</box>
						</fixed>
					</overlay>

					{#if cfg.position === 'left'}{@render dockDotSlot(entry.runningCount > 0, entry.focused, true)}{/if}
				</box>
				{#if cfg.position === 'bottom' && entry.runningCount > 0}
					<box type="overlay" class="dock-dots horizontal" halign="center" valign="end" margin-bottom={1} can-target={false}>
						<box class="shell-indicator-dot dock-dot" class:focused={entry.focused} />
					</box>
				{/if}
			</overlay>
		</button>
	</box>
{/snippet}

{#snippet dockBody(target: DockMonitorTarget)}
	{@const isRevealerOpen = Boolean(edgeReveal.revealerOpenByMonitor[target.key])}
	{@const pinnedCount = dockStore.pinnedSlots.length}
	{@const showSep = cfg.showSeparator && pinnedCount > 0 && dockStore.runningOnlyEntries.length > 0}
	{@const viewportCrossSize = cfg.iconSize + 114 + cfg.margin}
	{@const floatingLabelText = getFloatingLabelInfo(target.key)?.text ?? null}
			<box
				class="dock-viewport"
				overflow="visible"
				height-request={isVertical ? undefined : hostedStrip ? hostedHeight : viewportCrossSize}
				width-request={isVertical ? viewportCrossSize : undefined}
				halign={cfg.position === 'left' ? 'start' : cfg.position === 'right' ? 'end' : 'center'}
				valign={isVertical || hostedStrip ? 'center' : 'end'}
				onpointermove={cfg.position === 'bottom' ? (e) => handleWindowPointerMove(target.key, e.offsetX, e.offsetY) : undefined}
				onpointerleave={cfg.position === 'bottom' ? () => { if (draggingKeyByMonitor[target.key] && !dragOffByMonitor[target.key]) dragOffByMonitor = { ...dragOffByMonitor, [target.key]: true }; } : undefined}
				onkeydown={cfg.position === 'bottom' ? (e) => handleWindowKeyDown(target.key, e) : undefined}
			>
				<revealer
					class="dock-revealer"
					overflow="visible"
					transition-type={revealTransitionType}
					transition-duration={scaleDuration(isRevealerOpen ? 200 : 170)}
					reveal-child={isRevealerOpen}
					halign={cfg.position === 'left' ? 'start' : cfg.position === 'right' ? 'end' : 'center'}
					valign={isVertical || hostedStrip ? 'center' : 'end'}
				>
					<overlay class="dock-stage-overlay" overflow="visible" halign="center" valign="center">
						<box
							overflow="visible"
							onpointerenter={(e) => handleDockPointerEnter(target.key, e.offsetX, e.offsetY)}
							onpointermove={(e) => handleDockPointerMove(target.key, e.offsetX, e.offsetY)}
							onpointerleave={() => handleDockPointerLeave(target.key)}
							onfocus={() => edgeReveal.handleFocusEnter(target.key)}
							onblur={() => edgeReveal.handleFocusLeave(target.key, true)}
							{@attach attachDockPresence(target.key)}
							{@attach attachStageDrop(target.key)}
							class="dock-stage shell-surface-compositor dock-pos-{cfg.position}"
							halign="center"
							valign="center"
						>
							<box
								overflow="visible"
								{@attach attachRoving(target.key, isVertical)}
								{@attach attachDockShelf(target.key)}
								class="shell-surface-chrome shell-dock-surface blur-target {isVertical ? 'blur-r-card' : 'blur-r-pill'} dock-pos-{cfg.position}"
								height-request={isVertical ? undefined : hostedHeight}
								margin-bottom={cfg.position === 'bottom' && !hostedStrip ? cfg.margin : 0}
								margin-left={cfg.position === 'left' ? cfg.margin : 0}
								margin-right={cfg.position === 'right' ? cfg.margin : 0}
								class:vertical={isVertical}
								orientation={isVertical ? 'vertical' : 'horizontal'}
								spacing={4}
								halign="center"
								valign="center"
								accessible-role="toolbar"
								aria-label="Application Dock"
							>
								{#if dockStore.pinnedSlots.length > 0}
									{@const dragSnap = dndSnapshotByMonitor[target.key] ?? null}
									{@const dragKey = dragSnap?.activeKey ?? null}
									{@const dropFolderKey = dragSnap?.dropIntoFolderKey ?? null}
									<box class="dock-pinned-list" class:is-dragging={dragKey !== null} orientation={isVertical ? 'vertical' : 'horizontal'} spacing={DOCK_DEFAULT_GAP_PX} halign="center" valign="center">
										{#each dockStore.pinnedSlots as slot, i (slot.key)}
											{@const isDragged = dragKey === slot.key}
											<box class="dock-pinned-slot" class:dragging={isDragged} class:unpin-hint={isDragged && Boolean(dragSnap?.unpinHint)} halign="fill" valign="fill">
												{#if slot.kind === 'app'}
													{@render renderDockItem(slot.entry, target.key, i)}
												{:else}
													<DockAppFolderItem
														folder={slot}
														monKey={target.key}
														iconSize={effectiveIconSize}
														position={cfg.position}
														isOpen={openFolderByMonitor[target.key] === slot.id}
														isDropTarget={dropFolderKey === slot.key}
														attachButton={attachItemButton(target.key, slot.key)}
														attachVisual={attachMagneticVisual(target.key, slot.key)}
														attachDnd={getDockDnd(target.key).attachItem(slot.key)}
														onButtonReady={(btn) => {
															if (btn) {
																itemButtonWidgets.set(`${target.key}\0${slot.key}`, btn);
																if (openFolderByMonitor[target.key] === slot.id) {
																	onFrame(btn, () => {
																		if (openFolderByMonitor[target.key] === slot.id) {
																			folderAnchorByMonitor = { ...folderAnchorByMonitor, [target.key]: computeAppFolderAnchor(target.key, slot.id, btn) };
																		}
																		return false;
																	});
																}
															} else {
																itemButtonWidgets.delete(`${target.key}\0${slot.key}`);
															}
														}}
														onHoverEnter={() => handleNonAppHover(target.key, slot.key, latestIdxByKey.get(slot.key) ?? -1)}
														onHoverLeave={() => clearHoverKey(target.key, slot.key)}
														onMenuOpenChange={(open) => {
															menuOpenByMonitor = { ...menuOpenByMonitor, [target.key]: open };
															if (!open) queueMicrotask(() => edgeReveal.maybeClearStickyReveal(target.key));
														}}
														onToggleOpen={(fid, btn) => toggleAppFolder(target.key, fid, btn)}
														onOpenRename={(fid, btn) => openAppFolder(target.key, fid, btn, { focusRename: true })}
														onOpenPicker={(fid, btn) => openAppFolder(target.key, fid, btn, { openPicker: true })}
														onSpringOpen={(fid, btn) => { if (openFolderByMonitor[target.key] !== fid) openAppFolder(target.key, fid, btn); }}
														onUngroup={(fid) => { closeAppFolder(target.key); dockStore.ungroupFolder(fid); }}
														onDelete={(fid) => { closeAppFolder(target.key); dockStore.deleteFolder(fid); }}
													/>
												{/if}
											</box>
										{/each}
									</box>
								{/if}

								{#if showSep}
									<separator class="dock-separator" orientation={isVertical ? 'horizontal' : 'vertical'} accessible-role="separator" />
								{/if}

								{#each dockStore.runningOnlyEntries as entry, j (entry.key)}
									{@const isDragged = dndSnapshotByMonitor[target.key]?.activeKey === entry.key}
									<box class="dock-pinned-slot" class:dragging={isDragged} halign="fill" valign="fill">
										{@render renderDockItem(entry, target.key, pinnedCount + j)}
									</box>
								{/each}

								<separator class="dock-separator" orientation={isVertical ? 'horizontal' : 'vertical'} accessible-role="separator" />
								{#if cfg.showFolderStacks && cfg.folderStacks.length > 0}
									{@const recentsId = '__recents__'}
									{@const stackKey = `__stack__:${recentsId}`}
									<DockFolderStack
										monKey={target.key}
										folderPaths={cfg.folderStacks}
										iconSize={effectiveIconSize}
										position={cfg.position}
										isOpen={stackOpenByMonitor[target.key] === recentsId}
										badgeMode={cfg.recentsBadgeMode}
										attachButton={attachItemButton(target.key, stackKey)}
										attachVisual={attachMagneticVisual(target.key, stackKey)}
										onButtonReady={(btn) => {
											if (!btn) return;
											itemButtonWidgets.set(`${target.key}\0${stackKey}`, btn);
											const emitSoon = () => computeStackWindowAnchor(target.key, recentsId, btn);
											queueMicrotask(emitSoon);
											onFrame(btn, () => { emitSoon(); return false; });
										}}
										onDropStart={showDownloadPreviewStart}
										onDropFeedback={showDownloadPreviewResult}
										onHoverEnter={() => {
											computeStackWindowAnchor(target.key, recentsId);
											handleNonAppHover(target.key, stackKey, latestEntriesRef.entries.length);
										}}
										onHoverLeave={() => clearHoverKey(target.key, stackKey)}
										onOpenChange={(open, btn) => {
											if (open) openStack(target.key, recentsId, btn);
											else if (stackOpenByMonitor[target.key] === recentsId) closeStack(target.key);
										}}
									/>
								{/if}

								<box class="dock-item-wrap" hexpand vexpand>
									<ContextMenu
										label="Trash actions"
										items={trashMenuItems}
										onbind={(api) => trashMenus.set(target.key, api)}
										onclose={() => {
											menuOpenByMonitor = { ...menuOpenByMonitor, [target.key]: false };
											queueMicrotask(() => edgeReveal.maybeClearStickyReveal(target.key));
										}}
									/>
									<button
										class="dock-item dock-trash-btn shell-dock-item"
										class:active={stackOpenByMonitor[target.key] === '__trash__'}
										hexpand
										vexpand
										focusable
										aria-label={trashCount > 0 ? `Trash (${trashCount} items)` : 'Trash (empty)'}
										onclick={() => {
											const trashDir = getTrashFilesDir();
											if (!cfg.showTrashStack || !trashDir) { void openUriInAppScope('trash:///'); return; }
											if (stackOpenByMonitor[target.key] === '__trash__') closeStack(target.key);
											else openStack(target.key, '__trash__');
										}}
										onpointerenter={() => handleNonAppHover(target.key, '__trash__', latestEntriesRef.entries.length + (cfg.showFolderStacks ? cfg.folderStacks.length : 0))}
										onpointerleave={() => clearHoverKey(target.key, '__trash__')}
										{@attach attachItemButton(target.key, '__trash__')}
										{@attach attachTrashDrop(target.key)}
										{@attach attachTrashMenu(target.key)}
									>
										<overlay halign="center" valign="center">
											<box class="dock-item-inner" orientation={isVertical ? 'horizontal' : 'vertical'} spacing={2} halign="center" valign="center">
												{#if cfg.position === 'right'}{@render dockDotSlot(false, false, true)}{/if}
												<overlay class="dock-icon-slot" overflow="visible" width-request={effectiveIconSize} height-request={effectiveIconSize} can-target={false} halign="center" valign="center">
													<box width-request={effectiveIconSize} height-request={effectiveIconSize} can-target={false} />
													<fixed type="overlay" class="dock-icon-fixed" overflow="visible" can-target={false} halign="fill" valign="fill">
														<box class="dock-icon-visual" can-target={false} halign="center" valign="center" {@attach attachMagneticVisual(target.key, '__trash__')}>
															<image class="dock-icon-img" icon-name={trashCount > 0 ? 'user-trash-full' : 'user-trash'} pixel-size={effectiveIconSize} />
														</box>
													</fixed>
												</overlay>
												{#if cfg.position === 'left'}{@render dockDotSlot(false, false, true)}{/if}
											</box>
										</overlay>
									</button>
								</box>
							</box>
						</box>
						<fixed type="overlay" class="dock-label-layer" can-target={false} overflow="visible" {@attach attachLabelLayer(target.key)}>
							{#if floatingLabelText}
								<box class="dock-floating-label" can-target={false} {@attach attachFloatingLabel(target.key)}>
									<label class="dock-label-text">{floatingLabelText}</label>
								</box>
							{/if}
						</fixed>
					</overlay>
				</revealer>
			</box>
{/snippet}

{#snippet dockHost()}
	{#if Boolean(edgeReveal.mountedByMonitor[primaryTarget.key]) && (dockStore.entries.length > 0 || dockStore.pinnedSlots.length > 0)}
		{@render dockBody(primaryTarget)}
	{/if}
{/snippet}

{#each monitorTargets as target (target.key)}
	{@const wantShow = edgeReveal.shouldShow(target.key, target.connector)}
	{@const isMounted = Boolean(edgeReveal.mountedByMonitor[target.key])}
	{@const isRevealerOpen = Boolean(edgeReveal.revealerOpenByMonitor[target.key])}
	{@const pinnedCount = dockStore.pinnedSlots.length}
	{@const showSep = cfg.showSeparator && pinnedCount > 0 && dockStore.runningOnlyEntries.length > 0}
	{@const viewportCrossSize = cfg.iconSize + 114 + cfg.margin}
	{@const floatingLabelText = getFloatingLabelInfo(target.key)?.text ?? null}
	{@const dockNeedsOverlay =
		isOutputFullscreen(compositor, target.connector) &&
		(dockStore.forceReveal ||
			Boolean(menuOpenByMonitor[target.key]) ||
			Boolean(stackOpenByMonitor[target.key]) ||
			Boolean(openFolderByMonitor[target.key]))}

	{#if dockStore.visible && cfg.visibility !== 'always' && !wantShow && !isRevealerOpen}
		<window
			class="dock-edge-hotspot no-blur"
			class:tablet-mode={isTabletMode}
			namespace="sauce-dock-hotspot"
			layer="top"
			anchor={cfg.position}
			exclusivity="normal"
			keymode="none"
			decorated={false}
			monitor={target.monitor}
		>
			<box
				class="dock-edge-hotspot-zone"
				width-request={isVertical ? (isTabletMode ? 12 : 6) : (isTabletMode ? 240 : 200)}
				height-request={isVertical ? (isTabletMode ? 240 : 200) : (isTabletMode ? 12 : 6)}
				onpointerenter={() => edgeReveal.handleHotspotEnter(target.key, false)}
				onpointermove={() => edgeReveal.handleHotspotEnter(target.key, false)}
				onpointerleave={() => edgeReveal.cancelHotspotDwell(target.key)}
				{@attach attachHotspotDrop(target.key)}
				{@attach edgeReveal.attachHotspotSwipe(target.key)}
			/>
		</window>
	{/if}

	{#if isMounted && (dockStore.entries.length > 0 || dockStore.pinnedSlots.length > 0)}
		{#if cfg.position !== 'bottom'}
		<LayerSurface
			id="dock.shelf"
			namespace="shell-dock"
			windowClass={['shell-dock-window', `dock-pos-${cfg.position}`, { 'tablet-mode': isTabletMode, vertical: isVertical }]}
			layerOverride={dockNeedsOverlay ? 'overlay' : undefined}
			exclusivityOverride={cfg.visibility === 'always' ? Math.max(40, cfg.iconSize + 12) + cfg.margin : 'normal'}
			defaults={{
				layer: 'top',
				anchor: [cfg.position],
				margin: { top: 0, right: 0, bottom: 0, left: 0 },
				exclusivity: 'normal',
				keymode: 'on-demand',
				inputMode: 'full'
			}}
			monitor={target.monitor}
			onpointermove={(e) => handleWindowPointerMove(target.key, e.offsetX, e.offsetY)}
			onpointerleave={() => { if (draggingKeyByMonitor[target.key] && !dragOffByMonitor[target.key]) dragOffByMonitor = { ...dragOffByMonitor, [target.key]: true }; }}
			onkeydown={(e) => handleWindowKeyDown(target.key, e)}
			onWindowBind={(w) => bindDockWindow(target.key, w)}
		>
			{@render dockBody(target)}
		</LayerSurface>
		{/if}

		{#if stackOpenByMonitor[target.key]}
			{@const activeStackId = stackOpenByMonitor[target.key]!}
			{@const isTrashStack = activeStackId === '__trash__'}
			{@const trashDir = getTrashFilesDir()}
			{@const stackPaths = isTrashStack ? (trashDir ? [trashDir] : []) : cfg.folderStacks}
			{@const stackAnchor = stackAnchorByMonitor[target.key]}
			{#if stackPaths.length > 0}
				<DockFolderStackWindow
					folderPaths={stackPaths}
					iconSize={cfg.iconSize}
					position={isTopHosted ? 'top' : cfg.position}
					exclusivity={stackAnchor?.exclusivity}
					monitor={target.monitor}
					anchor={stackAnchor?.anchor}
					marginLeft={stackAnchor?.marginLeft}
					marginRight={stackAnchor?.marginRight}
					marginTop={stackAnchor?.marginTop}
					marginBottom={stackAnchor?.marginBottom}
					titleOverride={isTrashStack ? 'Trash' : undefined}
					openUriOverride={isTrashStack ? 'trash:///' : undefined}
					isTrash={isTrashStack}
					onEmptyTrash={isTrashStack ? () => void emptyTrash() : undefined}
					clipboardService={isTrashStack ? null : (ctx?.useOptional?.('clipboard') ?? null)}
					shelvedItems={isTrashStack ? [] : shelvedPreviews}
					onUnshelve={isTrashStack ? undefined : (id) => ctx?.emit('preview:unshelve', { id })}
					onclose={() => closeStack(target.key)}
				/>
			{/if}
		{/if}

		{#if openFolderByMonitor[target.key]}
			{@const activeFolder = dockStore.appFolders.find((f) => f.id === openFolderByMonitor[target.key])}
			{@const folderAnchor = folderAnchorByMonitor[target.key]}
			{@const folderOpts = folderOpenOptsByMonitor[target.key]}
			{#if activeFolder}
				{#key activeFolder.id}
					<DockAppFolderWindow
						folder={activeFolder}
						allFolders={dockStore.appFolders}
						iconSize={cfg.iconSize}
						position={isTopHosted ? 'top' : cfg.position}
						exclusivity={folderAnchor?.exclusivity}
						monitor={target.monitor}
						anchor={folderAnchor?.anchor}
						marginLeft={folderAnchor?.marginLeft}
						marginRight={folderAnchor?.marginRight}
						marginTop={folderAnchor?.marginTop}
						marginBottom={folderAnchor?.marginBottom}
						initialRename={Boolean(folderOpts?.focusRename)}
						initialPicker={Boolean(folderOpts?.openPicker)}
						openRequestSeq={folderOpts?.seq ?? 0}
						onLaunchApp={(item) => void dockStore.launchOrActivateFolderApp(item)}
						onNewWindow={(item) => dockStore.launchApp(item.desktopId ?? item.appId)}
						onLaunchAction={(item, actionId) => dockStore.launchAppAction(item.desktopId ?? item.appId, actionId)}
						onDropFilesOnApp={(item, payload) => handleFolderAppDropFiles(target.key, item, payload)}
						onRename={(fid, name) => dockStore.renameFolder(fid, name)}
						onAddApp={(fid, appId) => dockStore.addAppToFolder(fid, appId, false)}
						onRemoveApp={(fid, appKey) => dockStore.removeAppFromFolder(fid, appKey)}
						onMoveOutToDock={(fid, appKey) => dockStore.moveAppOutOfFolderToDock(fid, appKey)}
						onMoveInside={(fid, appKey, targetIdx) => dockStore.moveAppInsideFolder(fid, appKey, targetIdx)}
						onMoveBetweenFolders={(fromId, toId, appKey) => dockStore.moveAppBetweenFolders(fromId, toId, appKey)}
						onclose={() => closeAppFolder(target.key)}
					/>
				{/key}
			{/if}
		{/if}
	{/if}
{/each}
