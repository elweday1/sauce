<script lang="ts">
	/**
	 * Smooth Wayland App Dock (`src/modules/dock/DockSurface.svelte`).
	 *
	 * - Honors `always`, `dodge-windows`, `auto-hide`, edge-dwell hotspot, and `dock toggle` IPC.
	 * - Uses a fixed-height transparent viewport + GTK4 native `<revealer>` (`slide-up`/`slide-right`/
	 *   `slide-left`) so the dock glides smoothly out of the screen edge with ZERO Wayland surface
	 *   resize jitter and 1:1 pixel-locked native Wayland frosted blur (`blur-target`).
	 * - Keeps `<button.dock-item>` hitboxes 100% stationary while animating only the inner
	 *   `can-target={false}` `.dock-icon-visual`, eliminating hover enter/leave oscillation jitter.
	 */
	import { untrack } from 'svelte';
	import { paths } from '#sys/desktop';
	import { listDir, mkdir, trash, watch } from '#sys/fs';
	import { exec } from '#sys/process';
	import {
		announce,
		collectFocusableChildren,
		focusTrap,
		rovingTabIndex
	} from '#ui/a11y';
	import {
		nativeDropTarget,
		swipe
	} from '#ui/gestures';
	import {
		computeSlotShiftPx as computeDockSlotShiftPx,
		createDockDndController,
		DOCK_DEFAULT_GAP_PX,
		type DockDndController,
		type DockDndSnapshot
	} from './dock-dnd.ts';
	import {
		animatePopover,
		isReducedMotion,
		onFrame,
		scaleDuration
	} from '#ui/motion';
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
		clearInputRegion,
		collectWindowMenuItems,
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		getA11yStore,
		LiveThumbFrame,
		MatIcon,
		openUriInAppScope,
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
		compositeSplitFirst,
		computeFloatingLabelPosition,
		computeOriginRectFromBounds,
		computePopoverMagOffset,
		computePreviewDimensions,
		estimateDockItemOutputRect,
		extractDropTargets,
		formatDockItemAriaLabel,
		formatOriginRectSig,
		getFolderStackLabel,
		getHotspotSwipeDirection,
		getRevealTransitionType,
		isPointerDraggedOutsideDock,
		parseBoundsResult,
		pruneRecordKeys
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

	let {
		ctx = null
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
	} = $props();

	const cfg = $derived(dockStore.config);
	const compositor = $derived(dockStore.compositor);
	const a11yStore = getA11yStore();
	const thumbs = $derived(dockStore.resolvedThumbs);
	const isVertical = $derived(dockStore.isVertical);
	const isTabletMode = $derived(Boolean(a11yStore.current.largeTargets));

	const revealTransitionType = $derived(getRevealTransitionType(cfg.position));

	const monitorQuery = new MonitorQuery();
	const monitorTargets = $derived.by<DockMonitorTarget[]>(() => {
		const snaps = monitorQuery.current;
		if (snaps.length === 0) {
			return [{ monitor: null, key: 'default', connector: null }];
		}
		if (cfg.multiMonitor) {
			return snaps.map((s, idx) => ({
				monitor: s.monitor,
				key: s.connector || s.edidKey || `dock-${idx}`,
				connector: s.connector || null
			}));
		}
		const focusedName = compositor?.focusedOutput?.name;
		const matched = focusedName ? snaps.find((s) => s.connector === focusedName) : undefined;
		const chosen = matched ?? snaps[0];
		return [
			{
				monitor: chosen.monitor,
				key: chosen.connector || chosen.edidKey || 'dock-primary',
				connector: chosen.connector || null
			}
		];
	});

	const connectorByMonKey = $derived.by(() => {
		const m = new Map<string, string | null>();
		for (const t of monitorTargets) m.set(t.key, t.connector);
		return m;
	});

	const cachedOriginRects = new Map<string, CompositorOriginRect>();
	const lastReportedOriginSig = new Map<string, string>();
	const latestEntriesRef = { entries: [] as DockAppEntry[] };
	let revealedByMonitor = $state<Record<string, boolean>>({});
	let focusedByMonitor = $state<Record<string, boolean>>({});
	let menuOpenByMonitor = $state<Record<string, boolean>>({});
	let stackOpenByMonitor = $state<Record<string, string | null>>({});
	let openFolderByMonitor = $state<Record<string, string | null>>({});
	let folderOpenOptsByMonitor = $state<
		Record<string, { focusRename?: boolean; openPicker?: boolean; seq: number } | null>
	>({});
	let folderOpenSeq = 0;
	let folderAnchorByMonitor = $state<
		Record<
			string,
			{
				anchor: string;
				marginLeft: number;
				marginRight: number;
				marginTop: number;
				marginBottom: number;
			} | null
		>
	>({});
	let shelvedPreviews = $state<
		Array<{
			id: string;
			title: string;
			detail: string;
			statusNote: string;
			icon: string;
			progress: number;
			actions: ReadonlyArray<{ id: string; label: string; icon?: string; onActivate: () => void | Promise<void> }>;
		}>
	>([]);
	$effect(() => {
		const modCtx = ctx;
		if (!modCtx?.on) return;
		const off = modCtx.on<{ items?: typeof shelvedPreviews }>('preview:shelved', (data) => {
			shelvedPreviews = Array.isArray(data?.items) ? data.items : [];
		});
		modCtx.emit?.('preview:shelved-request', {});
		return () => off();
	});
	let stackAnchorByMonitor = $state<
		Record<
			string,
			{
				anchor: string;
				marginLeft: number;
				marginRight: number;
				marginTop: number;
				marginBottom: number;
			} | null
		>
	>({});
	let externalDragByMonitor = $state<Record<string, boolean>>({});
	let draggingKeyByMonitor = $state<Record<string, string | null>>({});
	let dragOffByMonitor = $state<Record<string, boolean>>({});

	// Smooth `<revealer>` mount & reveal lifecycle per monitor
	let mountedByMonitor = $state<Record<string, boolean>>({});
	let revealOpenByMonitor = $state<Record<string, boolean>>({});
	const desiredByMonitor = new Map<string, boolean>();
	const unmountTimers = new Map<string, ReturnType<typeof setTimeout>>();

	// Smooth zero-jitter hover magnification & label pill tracking per monitor
	let hoveredIndexByMonitor = $state<Record<string, number>>({});
	let hoveredEntryKeyByMonitor = $state<Record<string, string | null>>({});

	// Live hover window preview popover per monitor (running app entry key; deliberate dwell)
	let previewKeyByMonitor = $state<Record<string, string | null>>({});
	const previewShowTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const previewHideTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const pointerInsideDock = new Map<string, boolean>();
	const PREVIEW_SHOW_DELAY_MS = 260;
	const PREVIEW_HIDE_DELAY_MS = 220;

	// Rhythmic launch hop animation by entry key
	let launchingKeys = $state<Record<string, boolean>>({});
	const pendingLaunchKeys = new Set<string>();
	const animTimers = new Map<string, ReturnType<typeof setTimeout>>();

	// Per-monitor surface widgets, magnetic wave controllers & pinned sortable controllers
	const windowWidgets = new Map<string, any>();
	const surfaceWidgets = new Map<string, any>();
	const shelfWidgets = new Map<string, any>();
	const dockShelfAttachments = new Map<string, UiAttachment>();
	const inputRegionFrameStops = new Map<string, () => void>();
	const magneticWaves = new Map<string, MagneticDockWave>();
	const itemButtonWidgets = new Map<string, any>();
	const dockDndControllers = new Map<string, DockDndController>();
	const itemVisualRefs = new Map<string, { fixed: any; visual: any }>();
	let dndSnapshotByMonitor = $state<Record<string, DockDndSnapshot>>({});
	const hotspotDwellTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const hotspotGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const dockLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const springLoadTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const externalDragLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const SPRING_LOAD_DELAY_MS = 450;
	const lastScrollMsByEntry = new Map<string, number>();
	const scrollAccumByEntry = new Map<string, number>();

	// Latest reactive entry + folder + visual index lookup so memoized `{@attach}` handlers never churn
	const latestEntryByKey = new Map<string, DockAppEntry>();
	const latestFolderByKey = new Map<string, Extract<DockPinnedSlot, { kind: 'folder' }>>();
	const latestIdxByKey = new Map<string, number>();

	function pruneEntryCaches(activeEntryKeys: Set<string>, activeAppIds: Set<string>): void {
		for (const k of lastScrollMsByEntry.keys()) {
			if (!activeEntryKeys.has(k)) lastScrollMsByEntry.delete(k);
		}
		for (const [k, t] of animTimers.entries()) {
			if (!activeEntryKeys.has(k) && !pendingLaunchKeys.has(k)) {
				clearTimeout(t);
				animTimers.delete(k);
			}
		}
		for (const [k, t] of springLoadTimers.entries()) {
			const [, entryKey] = compositeSplitFirst(k);
			if (!activeEntryKeys.has(entryKey)) {
				clearTimeout(t);
				springLoadTimers.delete(k);
			}
		}
		for (const m of [
			cachedOriginRects,
			magneticVisualAttachments,
			itemButtonWidgets,
			itemButtonAttachments,
			itemDropAttachments,
			itemMenuAttachments,
			itemMenus
		] as const) {
			for (const k of m.keys()) {
				const [, entryKey] = compositeSplitFirst(k);
				if (!activeEntryKeys.has(entryKey)) m.delete(k);
			}
		}
		for (const k of lastReportedOriginSig.keys()) {
			const [, appId] = compositeSplitFirst(k);
			if (!activeAppIds.has(appId)) lastReportedOriginSig.delete(k);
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
		for (const folderPath of folderStacks) {
			activeEntryKeys.add(`__stack__:${folderPath}`);
		}
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i]!;
			activeEntryKeys.add(slot.key);
			latestIdxByKey.set(slot.key, i);
			if (slot.kind === 'app') {
				latestEntryByKey.set(slot.key, slot.entry);
			} else {
				latestFolderByKey.set(slot.key, slot);
			}
		}
		for (let j = 0; j < running.length; j++) {
			latestEntryByKey.set(running[j].key, running[j]);
			latestIdxByKey.set(running[j].key, slots.length + j);
		}
		// Close stale folder popovers if a folder was deleted/ungrouped
		untrack(() => {
			for (const [monKey, fid] of Object.entries(openFolderByMonitor)) {
				if (!fid) continue;
				if (!slots.some((s) => s.kind === 'folder' && s.id === fid)) {
					openFolderByMonitor = { ...openFolderByMonitor, [monKey]: null };
					folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: null };
					folderOpenOptsByMonitor = { ...folderOpenOptsByMonitor, [monKey]: null };
				}
			}
		});
		// Stop active launch bounce once a window appears; close stale preview popovers
		untrack(() => {
			for (const entry of entries) {
				activeEntryKeys.add(entry.key);
				for (const id of collectOriginAppIds(entry)) {
					activeOriginAppIds.add(id.toLowerCase());
				}
				if (pendingLaunchKeys.has(entry.key) && entry.runningCount > 0) {
					pendingLaunchKeys.delete(entry.key);
					for (const wave of magneticWaves.values()) {
						wave.stopLaunchBounce(entry.key);
					}
					const timer = animTimers.get(entry.key);
					if (timer) {
						clearTimeout(timer);
						animTimers.delete(entry.key);
					}
					if (launchingKeys[entry.key]) {
						const copy = { ...launchingKeys };
						delete copy[entry.key];
						launchingKeys = copy;
					}
				}
			}
			for (const [monKey, prevKey] of Object.entries(previewKeyByMonitor)) {
				if (!prevKey) continue;
				const entry = latestEntryByKey.get(prevKey);
				if (!entry || entry.runningCount === 0) {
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
		const revealMap = revealOpenByMonitor;
		const pos = cfg.position;
		const iconSize = cfg.iconSize;
		const margin = cfg.margin;
		void pos;
		void iconSize;
		void margin;
		if (!compositor?.launchOrigins || entries.length === 0 || outputs.length === 0) return;

		const outputSig = outputs.map((o) => `${o.name}:${o.width}x${o.height}`).join('|');
		if (outputSig !== lastOutputOriginSig) {
			lastOutputOriginSig = outputSig;
			cachedOriginRects.clear();
			lastReportedOriginSig.clear();
		}

		// Touch revealMap keys so reactivity tracks reveal completion cleanly
		let anyRevealed = false;
		for (const t of targets) {
			if (revealMap[t.key]) anyRevealed = true;
		}

		const reportAll = () => {
			for (const target of targets) {
				for (const entry of entries) {
					reportOriginForEntry(target.key, entry, false);
				}
			}
		};

		// Report immediately so unpinned/new windows always have an origin before close
		untrack(reportAll);

		if (!anyRevealed) return;
		const t = setTimeout(reportAll, 260);
		return () => clearTimeout(t);
	});

	// Memoized stable Svelte `{@attach}` callbacks so reactive window-focus / thumbnail updates
	// NEVER tear down and re-mount controllers, hover timers, drop targets, or wave hooks!
	const dockWindowAttachments = new Map<string, UiAttachment>();
	const previewEscapeTraps = new Map<string, UiAttachment>();
	/** Popup has its own Escape handling: autohide=false popups never see the window keydown. */
	function previewEscapeTrap(monKey: string): UiAttachment {
		let fn = previewEscapeTraps.get(monKey);
		if (!fn) {
			fn = focusTrap({
				autoFocus: false,
				restoreFocus: false,
				active: () => !!previewKeyByMonitor[monKey],
				onEscape: () => closePreview(monKey)
			});
			previewEscapeTraps.set(monKey, fn);
		}
		return fn;
	}
	const attachPreviewPopAnim = animatePopover({ openDurationMs: 160, closeDurationMs: 105 });
	const dockPresenceAttachments = new Map<string, UiAttachment>();
	const edgeHotspotSwipeAttachments = new Map<string, UiAttachment>();
	const previewPopoverAttachments = new Map<string, UiAttachment>();
	const labelLayerAttachments = new Map<string, UiAttachment>();
	const floatingLabelAttachments = new Map<string, UiAttachment>();
	const labelFixedWidgets = new Map<string, any>();
	const labelPillWidgets = new Map<string, any>();
	const labelFrameStops = new Map<string, () => void>();
	const rovingAttachments = new Map<string, UiAttachment>();
	const magneticVisualAttachments = new Map<string, UiAttachment>();
	const itemButtonAttachments = new Map<string, UiAttachment>();
	const itemDropAttachments = new Map<string, UiAttachment>();
	const itemMenuAttachments = new Map<string, UiAttachment>();
	const trashMenuAttachments = new Map<string, UiAttachment>();
	const trashDropAttachments = new Map<string, UiAttachment>();
	const hotspotDropAttachments = new Map<string, UiAttachment>();
	const stageDropAttachments = new Map<string, UiAttachment>();

	function getMagneticWave(monKey: string): MagneticDockWave {
		let wave = magneticWaves.get(monKey);
		if (!wave) {
			wave = new MagneticDockWave();
			magneticWaves.set(monKey, wave);
		}
		wave.setPosition(cfg.position);
		return wave;
	}

	function attachMagneticVisual(monKey: string, entryKey: string) {
		const cacheKey = `${monKey}\0${entryKey}`;
		let fn = magneticVisualAttachments.get(cacheKey);
		if (!fn) {
			fn = setup((visual: any) => {
				const fixed = visual?.get_parent?.();
				const parentOverlay = fixed?.get_parent?.();
				try {
					parentOverlay?.set_measure_overlay?.(fixed, false);
				} catch {
					// ignore
				}
				let btn = itemButtonWidgets.get(cacheKey);
				if (!btn) {
					let cur = parentOverlay;
					for (let step = 0; step < 6 && cur; step++) {
						if (cur.has_css_class?.('dock-item')) {
							btn = cur;
							break;
						}
						cur = cur.get_parent?.();
					}
				}
				if (!btn || !fixed || !visual) return;
				itemVisualRefs.set(cacheKey, { fixed, visual });
				const unregWave = getMagneticWave(monKey).registerItem(entryKey, btn, fixed, visual);
				return () => {
					unregWave();
					if (itemVisualRefs.get(cacheKey)?.visual === visual) {
						itemVisualRefs.delete(cacheKey);
					}
				};
			});
			magneticVisualAttachments.set(cacheKey, fn);
		}
		return fn;
	}
	let pendingFocusMonitorKey: string | null = null;
	let pendingFocusTimer: ReturnType<typeof setTimeout> | null = null;

	const itemMenus = new Map<string, ContextMenuApi>();
	let lastHideSignalSeq = dockStore.hideSignalSeq;
	let lastActiveWorkspaceKey = '';

	const pinCrossSize = $derived(Math.max(isTabletMode ? 62 : 56, cfg.iconSize + 14));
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
		const slots = dockStore.pinnedSlots;
		for (let i = 0; i < slots.length; i++) {
			const s = slots[i]!;
			if (s.key === snap.activeKey) continue;
			const shift = computeDockSlotShiftPx(i, snap, stride);
			if (shift !== 0) shifts.set(s.key, shift);
		}
		const dx = isVertical ? snap.crossDelta : snap.primaryDelta;
		const dy = isVertical ? snap.primaryDelta : snap.crossDelta;
		wave.setDragState(snap.activeKey, dx, dy, shifts, snap.unpinHint);
	}

	function getDockDnd(monKey: string): DockDndController {
		const cached = dockDndControllers.get(monKey);
		if (cached) return cached;

		const ctrl = createDockDndController({
			isVertical: () => isVertical,
			getItemStride: () => pinItemSize + DOCK_DEFAULT_GAP_PX,
			getUnpinThreshold: () => Math.max(48, Math.round(cfg.iconSize * 1.4)),
			getPinnedCount: () => dockStore.pinnedSlots.length,
			isFolderKey: (key) => parseFolderSlotKey(key) !== null,
			getFolderIndices: () => {
				const map = new Map<number, string>();
				const slots = dockStore.pinnedSlots;
				for (let i = 0; i < slots.length; i++) {
					const s = slots[i]!;
					if (s.kind === 'folder') map.set(i, s.key);
				}
				return map;
			},
			getItemInfo: (key) => {
				const pinnedIdx = dockStore.pinnedSlots.findIndex((s) => s.key === key);
				if (pinnedIdx >= 0) return { key, pinned: true, index: pinnedIdx };
				const runningIdx = dockStore.runningOnlyEntries.findIndex((e) => e.key === key);
				if (runningIdx >= 0) return { key, pinned: false, index: runningIdx };
				return null;
			},
			onStateChange: (snapshot) => {
				dndSnapshotByMonitor = { ...dndSnapshotByMonitor, [monKey]: snapshot };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: snapshot.unpinHint };
				if (snapshot.dropIntoFolderKey) {
					scheduleLabelPosition(monKey);
				}
			},
			onVisualFrame: (snapshot) => {
				applyDockDndVisuals(monKey, snapshot);
			},
			onDropSettle: (key, residualPrimary, residualCross) => {
				const wave = magneticWaves.get(monKey);
				if (!wave) return;
				const dx = isVertical ? residualCross : residualPrimary;
				const dy = isVertical ? residualPrimary : residualCross;
				wave.setDragState(null, 0, 0, new Map(), false, { key, dx, dy });
			},
			onDragStart: (key) => {
				draggingKeyByMonitor = { ...draggingKeyByMonitor, [monKey]: key };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: false };
				closePreview(monKey);
				closeAppFolder(monKey);
				if (stackOpenByMonitor[monKey]) {
					stackOpenByMonitor = { ...stackOpenByMonitor, [monKey]: null };
					stackAnchorByMonitor = { ...stackAnchorByMonitor, [monKey]: null };
				}
			},
			onReorderPinned: (key, targetIdx) => {
				dockStore.movePinnedSlot(key, targetIdx);
			},
			onPinAtIndex: (key, targetIdx) => {
				const entry = latestEntryByKey.get(key);
				const pinId = entry?.desktopId ?? entry?.appId ?? key;
				if (dockStore.pinAtIndex(pinId, targetIdx)) {
					announce(surfaceWidgets.get(monKey), 'Pinned app to dock', 'medium');
				}
			},
			onDropIntoFolder: (draggedKey, draggedWasPinned, folderKey) => {
				const folderId = parseFolderSlotKey(folderKey);
				if (!folderId) return;
				const entry = latestEntryByKey.get(draggedKey);
				const appId = entry?.desktopId ?? entry?.appId ?? draggedKey;
				const folder = latestFolderByKey.get(folderKey);
				if (dockStore.addAppToFolder(folderId, appId, draggedWasPinned)) {
					announce(
						surfaceWidgets.get(monKey),
						`Added ${entry?.name ?? 'app'} to ${folder?.name ?? 'folder'}`,
						'medium'
					);
				}
			},
			onUnpin: (key) => {
				if (dockStore.unpinSlot(key)) {
					const isFolder = parseFolderSlotKey(key) !== null;
					announce(
						surfaceWidgets.get(monKey),
						isFolder ? 'Removed folder from dock' : 'Unpinned app from dock',
						'medium'
					);
				}
			},
			onDragEnd: () => {
				draggingKeyByMonitor = { ...draggingKeyByMonitor, [monKey]: null };
				dragOffByMonitor = { ...dragOffByMonitor, [monKey]: false };
			}
		});
		dockDndControllers.set(monKey, ctrl);
		return ctrl;
	}

	function resolveTargetMonitorKey(preferred?: string): string | null {
		const targets = monitorTargets;
		if (targets.length === 0) return null;
		if (preferred) {
			const exact = targets.find((t) => t.key === preferred || t.connector === preferred);
			if (exact) return exact.key;
		}
		const focusedName = compositor?.focusedOutput?.name;
		if (focusedName) {
			const match = targets.find((t) => t.connector === focusedName || t.key === focusedName);
			if (match) return match.key;
		}
		return targets[0]?.key ?? null;
	}

	function focusFirstDockItem(monKey: string): boolean {
		const surface = surfaceWidgets.get(monKey);
		if (!surface) return false;
		const items = collectFocusableChildren(surface);
		const first = items[0];
		if (!first) return false;
		try {
			first.grab_focus?.();
			announce(surface, 'Application dock focused. Use arrow keys to navigate apps.', 'medium');
			return true;
		} catch {
			return false;
		}
	}

	function focusDockSurface(preferredKey?: string): boolean {
		const targetKey = resolveTargetMonitorKey(preferredKey);
		if (!targetKey || (dockStore.entries.length === 0 && dockStore.pinnedSlots.length === 0)) return false;
		dockStore.clearSuppressed();
		revealedByMonitor = { ...revealedByMonitor, [targetKey]: true };
		focusedByMonitor = { ...focusedByMonitor, [targetKey]: true };

		if (focusFirstDockItem(targetKey)) {
			pendingFocusMonitorKey = null;
			return true;
		}

		pendingFocusMonitorKey = targetKey;
		if (pendingFocusTimer) clearTimeout(pendingFocusTimer);
		pendingFocusTimer = setTimeout(() => {
			pendingFocusTimer = null;
			if (pendingFocusMonitorKey === targetKey) {
				focusFirstDockItem(targetKey);
				pendingFocusMonitorKey = null;
			}
		}, 120);
		return true;
	}

	function isOutputMaximizedOrTiled(connector: string | null): boolean {
		if (!compositor) return false;
		const target = connector ?? compositor.focusedOutput?.name ?? '';
		if (!target) return false;
		try {
			return Boolean(compositor.hasMaximizedOrTiledOn(target));
		} catch {
			return false;
		}
	}

	function isOutputFullscreen(connector: string | null): boolean {
		if (!compositor) return false;
		const target = connector ?? compositor.focusedOutput?.name ?? '';
		if (!target) return Boolean(compositor.isFullscreen);
		const activeWsIds = new Set(
			(compositor.workspaces ?? [])
				.filter((ws) => (ws.active || ws.focused) && (!ws.output || ws.output === target))
				.map((ws) => ws.id)
		);
		const hasFsWindow = (compositor.windows ?? []).some(
			(win) =>
				win.fullscreen &&
				(!win.output || win.output === target) &&
				(activeWsIds.size === 0 || win.workspaceId === null || activeWsIds.has(win.workspaceId))
		);
		if (hasFsWindow) return true;
		if (compositor.focusedOutput?.name === target) {
			return Boolean(compositor.isFullscreen);
		}
		return false;
	}

	function isDockRevealed(monKey: string, connector: string | null): boolean {
		if (!dockStore.visible) return false;
		if (dockStore.forceReveal) return true;
		if (draggingKeyByMonitor[monKey]) return true;
		if (externalDragByMonitor[monKey]) return true;
		if (menuOpenByMonitor[monKey]) return true;
		if (stackOpenByMonitor[monKey]) return true;
		if (openFolderByMonitor[monKey]) return true;
		if (previewKeyByMonitor[monKey]) return true;
		if (focusedByMonitor[monKey]) return true;
		if (revealedByMonitor[monKey]) return true;
		if (dockStore.userSuppressed) return false;
		if (cfg.visibility === 'always') return true;
		if (cfg.visibility === 'dodge-windows') {
			return !isOutputMaximizedOrTiled(connector);
		}
		return false;
	}

	function shouldShowDock(monKey: string, connector: string | null): boolean {
		return Boolean(
			(dockStore.entries.length > 0 || dockStore.pinnedSlots.length > 0) &&
				isDockRevealed(monKey, connector)
		);
	}

	// React immediately to `dock toggle off` IPC hide requests
	$effect(() => {
		const seq = dockStore.hideSignalSeq;
		if (seq !== lastHideSignalSeq) {
			lastHideSignalSeq = seq;
			untrack(() => {
				revealedByMonitor = {};
				focusedByMonitor = {};
			});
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
		const activeOutputs = new Set<string>();
		for (let i = 0; i < targets.length; i++) {
			const c = targets[i].connector;
			if (c) activeOutputs.add(c);
		}
		for (const [k, t] of unmountTimers.entries()) {
			if (!activeKeys.has(k)) {
				clearTimeout(t);
				unmountTimers.delete(k);
			}
		}
		for (const k of previewShowTimers.keys()) {
			if (!activeKeys.has(k)) cancelPreviewTimers(k);
		}
		for (const k of previewHideTimers.keys()) {
			if (!activeKeys.has(k)) cancelPreviewTimers(k);
		}
		for (const k of hotspotDwellTimers.keys()) {
			if (!activeKeys.has(k)) cancelHotspotDwell(k);
		}
		for (const k of hotspotGraceTimers.keys()) {
			if (!activeKeys.has(k)) cancelHotspotGrace(k);
		}
		for (const k of dockLeaveTimers.keys()) {
			if (!activeKeys.has(k)) cancelDockLeave(k);
		}
		for (const [k, t] of externalDragLeaveTimers.entries()) {
			if (!activeKeys.has(k)) {
				clearTimeout(t);
				externalDragLeaveTimers.delete(k);
			}
		}
		for (const [k, wave] of magneticWaves.entries()) {
			if (!activeKeys.has(k)) {
				wave.dispose();
				magneticWaves.delete(k);
			}
		}
		for (const [k, ctrl] of dockDndControllers.entries()) {
			if (!activeKeys.has(k)) {
				ctrl.dispose();
				dockDndControllers.delete(k);
			}
		}
		for (const [k, stop] of labelFrameStops.entries()) {
			if (!activeKeys.has(k)) {
				try {
					stop();
				} catch {
					// ignore
				}
				labelFrameStops.delete(k);
			}
		}
		for (const m of [
			desiredByMonitor,
			pointerInsideDock,
			trashMenus,
			windowWidgets,
			surfaceWidgets,
			dockWindowAttachments,
			dockPresenceAttachments,
			edgeHotspotSwipeAttachments,
			previewPopoverAttachments,
			labelLayerAttachments,
			floatingLabelAttachments,
			labelFixedWidgets,
			labelPillWidgets,
			trashMenuAttachments,
			trashDropAttachments,
			hotspotDropAttachments,
			stageDropAttachments
		] as const) {
			for (const k of m.keys()) {
				if (!activeKeys.has(k)) m.delete(k);
			}
		}
		for (const k of rovingAttachments.keys()) {
			const [monKey] = compositeSplitFirst(k);
			if (!activeKeys.has(monKey)) rovingAttachments.delete(k);
		}
		for (const [k, t] of springLoadTimers.entries()) {
			const [monKey] = compositeSplitFirst(k);
			if (!activeKeys.has(monKey)) {
				clearTimeout(t);
				springLoadTimers.delete(k);
			}
		}
		for (const m of [
			cachedOriginRects,
			magneticVisualAttachments,
			itemButtonWidgets,
			itemButtonAttachments,
			itemDropAttachments,
			itemMenuAttachments,
			itemMenus
		] as const) {
			for (const k of m.keys()) {
				const [monKey] = compositeSplitFirst(k);
				if (!activeKeys.has(monKey)) m.delete(k);
			}
		}
		for (const k of lastReportedOriginSig.keys()) {
			const [output] = compositeSplitFirst(k);
			if (output !== '' && !activeOutputs.has(output)) {
				lastReportedOriginSig.delete(k);
			}
		}
		const prevPreviewKeys = previewKeyByMonitor;
		mountedByMonitor = pruneRecordKeys(mountedByMonitor, activeKeys);
		revealOpenByMonitor = pruneRecordKeys(revealOpenByMonitor, activeKeys);
		previewKeyByMonitor = pruneRecordKeys(prevPreviewKeys, activeKeys);
		revealedByMonitor = pruneRecordKeys(revealedByMonitor, activeKeys);
		focusedByMonitor = pruneRecordKeys(focusedByMonitor, activeKeys);
		menuOpenByMonitor = pruneRecordKeys(menuOpenByMonitor, activeKeys);
		stackOpenByMonitor = pruneRecordKeys(stackOpenByMonitor, activeKeys);
		stackAnchorByMonitor = pruneRecordKeys(stackAnchorByMonitor, activeKeys);
		openFolderByMonitor = pruneRecordKeys(openFolderByMonitor, activeKeys);
		folderAnchorByMonitor = pruneRecordKeys(folderAnchorByMonitor, activeKeys);
		folderOpenOptsByMonitor = pruneRecordKeys(folderOpenOptsByMonitor, activeKeys);
		externalDragByMonitor = pruneRecordKeys(externalDragByMonitor, activeKeys);
		draggingKeyByMonitor = pruneRecordKeys(draggingKeyByMonitor, activeKeys);
		dragOffByMonitor = pruneRecordKeys(dragOffByMonitor, activeKeys);
		hoveredIndexByMonitor = pruneRecordKeys(hoveredIndexByMonitor, activeKeys);
		hoveredEntryKeyByMonitor = pruneRecordKeys(hoveredEntryKeyByMonitor, activeKeys);
		for (const [k, val] of Object.entries(prevPreviewKeys)) {
			if (!activeKeys.has(k) && val) {
				dockStore.resolvedThumbs?.stopStream?.();
			}
		}
	}

	// Sync `<revealer>` reveal / hide / delayed unmount lifecycle
	$effect(() => {
		const targets = monitorTargets;
		const hasEntries = dockStore.entries.length > 0 || dockStore.pinnedSlots.length > 0;
		const desired: Record<string, boolean> = {};
		let anyDesired = false;
		for (const t of targets) {
			const want = hasEntries && isDockRevealed(t.key, t.connector);
			desired[t.key] = want;
			if (want) anyDesired = true;
		}

		untrack(() => {
			dockStore.setShownState(anyDesired);
			const reduced = isReducedMotion();

			// Prune removed monitors cleanly across all registries & transient caches
			const activeKeys = new Set(targets.map((t) => t.key));
			pruneMonitorCaches(activeKeys, targets);

			for (const [monKey, want] of Object.entries(desired)) {
				desiredByMonitor.set(monKey, want);
				const isMounted = Boolean(mountedByMonitor[monKey]);
				const isOpen = Boolean(revealOpenByMonitor[monKey]);

				if (want) {
					const pendingUnmount = unmountTimers.get(monKey);
					if (pendingUnmount) {
						clearTimeout(pendingUnmount);
						unmountTimers.delete(monKey);
					}
					if (!isMounted) {
						// Mount with revealer closed; `attachDockWindow` flips it open cleanly after `map`
						revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: reduced };
						mountedByMonitor = { ...mountedByMonitor, [monKey]: true };
					} else if (!isOpen) {
						// Interruptible mid-flight reversal if pointer re-enters during slide-out
						revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: true };
					}
				} else if (isMounted) {
					if (hoveredIndexByMonitor[monKey] !== -1) {
						hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: -1 };
					}
					if (hoveredEntryKeyByMonitor[monKey] != null) {
						hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
					}
					if (reduced) {
						revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: false };
						mountedByMonitor = { ...mountedByMonitor, [monKey]: false };
					} else {
						if (isOpen) {
							revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: false };
						}
						if (!unmountTimers.has(monKey)) {
							unmountTimers.set(
								monKey,
								setTimeout(() => {
									unmountTimers.delete(monKey);
									if (!desiredByMonitor.get(monKey)) {
										mountedByMonitor = { ...mountedByMonitor, [monKey]: false };
										revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: false };
										hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: -1 };
										hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
									}
								}, scaleDuration(210))
							);
						}
					}
				}
			}
		});
	});

	// Keep pinned sortable controllers synced ONLY when pinned key order actually changes
	// (never on routine window focus changes!).
	let lastPinnedOrderSig = '';
	$effect(() => {
		const sig = dockStore.pinnedSlots.map((s) => s.key).join('\0');
		if (sig === lastPinnedOrderSig) return;
		lastPinnedOrderSig = sig;
	});

	// Register `dock.focus` & `dock.open-folder` handlers & cleanup timers on component unmount
	$effect(() => {
		const unregisterFocus = dockStore.registerFocusHandler(focusDockSurface);
		const unregisterOpenFolder = dockStore.registerOpenFolderHandler((folderId, opts) => {
			const targetKey = resolveTargetMonitorKey();
			if (!targetKey) return false;
			if (!dockStore.appFolders.some((f) => f.id === folderId)) return false;
			dockStore.clearSuppressed();
			revealedByMonitor = { ...revealedByMonitor, [targetKey]: true };
			openAppFolder(targetKey, folderId, undefined, opts);
			return true;
		});
		return () => {
			unregisterFocus();
			unregisterOpenFolder();
			if (pendingFocusTimer) {
				clearTimeout(pendingFocusTimer);
				pendingFocusTimer = null;
			}
			for (const t of unmountTimers.values()) clearTimeout(t);
			for (const t of animTimers.values()) clearTimeout(t);
			for (const t of previewShowTimers.values()) clearTimeout(t);
			for (const t of previewHideTimers.values()) clearTimeout(t);
			for (const t of hotspotDwellTimers.values()) clearTimeout(t);
			for (const t of hotspotGraceTimers.values()) clearTimeout(t);
			for (const t of dockLeaveTimers.values()) clearTimeout(t);
			for (const t of springLoadTimers.values()) clearTimeout(t);
			for (const ctrl of dockDndControllers.values()) ctrl.dispose();
			dockDndControllers.clear();
			unmountTimers.clear();
			animTimers.clear();
			previewShowTimers.clear();
			previewHideTimers.clear();
			hotspotDwellTimers.clear();
			hotspotGraceTimers.clear();
			dockLeaveTimers.clear();
			springLoadTimers.clear();
			lastScrollMsByEntry.clear();
			connectorByMonKey.clear();
			desiredByMonitor.clear();
			pointerInsideDock.clear();
			windowWidgets.clear();
			surfaceWidgets.clear();
			shelfWidgets.clear();
			for (const stop of inputRegionFrameStops.values()) {
				try {
					stop();
				} catch {
					// ignore
				}
			}
			inputRegionFrameStops.clear();
			dockShelfAttachments.clear();
			for (const wave of magneticWaves.values()) {
				try {
					wave.dispose();
				} catch {
					// ignore
				}
			}
			magneticWaves.clear();
			itemButtonWidgets.clear();
			itemMenus.clear();
			trashMenus.clear();
			latestEntryByKey.clear();
			latestFolderByKey.clear();
			latestIdxByKey.clear();
			dockWindowAttachments.clear();
			dockPresenceAttachments.clear();
			edgeHotspotSwipeAttachments.clear();
			previewPopoverAttachments.clear();
			labelLayerAttachments.clear();
			floatingLabelAttachments.clear();
			for (const stop of labelFrameStops.values()) {
				try {
					stop();
				} catch {
					// ignore
				}
			}
			labelFrameStops.clear();
			labelFixedWidgets.clear();
			labelPillWidgets.clear();
			rovingAttachments.clear();
			magneticVisualAttachments.clear();
			itemButtonAttachments.clear();
			itemDropAttachments.clear();
			itemMenuAttachments.clear();
			trashMenuAttachments.clear();
			trashDropAttachments.clear();
			hotspotDropAttachments.clear();
			stageDropAttachments.clear();
			for (const t of externalDragLeaveTimers.values()) clearTimeout(t);
			externalDragLeaveTimers.clear();
			pendingLaunchKeys.clear();
			cachedOriginRects.clear();
			lastReportedOriginSig.clear();
			lastOutputOriginSig = '';
			dockStore.resolvedThumbs?.stopStream?.();
			dockStore.setShownState(false);
		};
	});

	function setHoveredItem(monKey: string, idx: number): void {
		if (hoveredIndexByMonitor[monKey] !== idx) {
			hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: idx };
		}
	}

	function clearHoveredItem(monKey: string): void {
		if (hoveredIndexByMonitor[monKey] !== -1) {
			hoveredIndexByMonitor = { ...hoveredIndexByMonitor, [monKey]: -1 };
		}
		if (hoveredEntryKeyByMonitor[monKey] != null) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
		}
	}

	function triggerLaunchHop(entry: DockAppEntry): void {
		if (isReducedMotion()) return;
		const key = entry.key;
		const isFreshLaunch = entry.runningCount === 0;
		if (!isFreshLaunch) {
			for (const wave of magneticWaves.values()) {
				wave.triggerBounce(key, false);
			}
			return;
		}
		pendingLaunchKeys.add(key);
		for (const wave of magneticWaves.values()) {
			wave.startLaunchBounce(key);
		}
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
		const showT = previewShowTimers.get(monKey);
		if (showT) {
			clearTimeout(showT);
			previewShowTimers.delete(monKey);
		}
		const hideT = previewHideTimers.get(monKey);
		if (hideT) {
			clearTimeout(hideT);
			previewHideTimers.delete(monKey);
		}
	}

	function maybeClearStickyReveal(monKey: string): void {
		if (cfg.visibility === 'always') return;
		if (
			pointerInsideDock.get(monKey) ||
			menuOpenByMonitor[monKey] ||
			stackOpenByMonitor[monKey] ||
			openFolderByMonitor[monKey] ||
			previewKeyByMonitor[monKey] ||
			focusedByMonitor[monKey] ||
			draggingKeyByMonitor[monKey] ||
			externalDragByMonitor[monKey]
		) {
			return;
		}
		dockStore.clearForceReveal();
		if (revealedByMonitor[monKey]) {
			revealedByMonitor = { ...revealedByMonitor, [monKey]: false };
		}
	}

	function closePreview(monKey: string): void {
		cancelPreviewTimers(monKey);
		if (previewKeyByMonitor[monKey]) {
			previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: null };
			dockStore.resolvedThumbs?.stopStream?.();
		}
		queueMicrotask(() => maybeClearStickyReveal(monKey));
	}

	function requestThumbsForEntry(entry: DockAppEntry): void {
		const liveThumbs = dockStore.resolvedThumbs;
		if (!liveThumbs || entry.runningCount === 0) return;

		const winAppIds = Array.from(
			new Set(entry.windows.map((w) => (w.appId ?? '').trim()).filter(Boolean))
		);
		const fallbackAppId = (entry.appId ?? '').trim().replace(/\.desktop$/i, '');
		const primaryAppId = winAppIds[0] || fallbackAppId;

		for (const id of winAppIds) {
			liveThumbs.requestCaptureApp(id);
		}
		if (fallbackAppId && !winAppIds.some((id) => id.toLowerCase() === fallbackAppId.toLowerCase())) {
			liveThumbs.requestCaptureApp(fallbackAppId);
		}
		if (winAppIds.length === 0) {
			liveThumbs.requestCaptureAll();
		}

		if (primaryAppId && typeof liveThumbs.startStreamApp === 'function') {
			liveThumbs.startStreamApp(primaryAppId);
		}
	}

	function schedulePreviewShow(monKey: string, entry: DockAppEntry): void {
		const hideT = previewHideTimers.get(monKey);
		if (hideT) {
			clearTimeout(hideT);
			previewHideTimers.delete(monKey);
		}
		const showT = previewShowTimers.get(monKey);
		if (showT) {
			clearTimeout(showT);
			previewShowTimers.delete(monKey);
		}

		if (
			entry.runningCount === 0 ||
			menuOpenByMonitor[monKey] ||
			draggingKeyByMonitor[monKey]
		) {
			closePreview(monKey);
			return;
		}

		// If a preview is already open on this monitor, switch immediately with zero flicker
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

	/* === Native XDG Trash Watcher (0% idle CPU via #sys/fs watch) === */
	let trashCount = $state(0);
	const trashMenus = new Map<string, ContextMenuApi>();

	function getTrashFilesDir(): string | null {
		try {
			const p = typeof paths.data === 'function' ? paths.data('Trash', 'files') : String(paths.data ?? '');
			return p ? (p.endsWith('Trash/files') ? p : `${p}/Trash/files`) : null;
		} catch {
			return null;
		}
	}

	async function recountTrash(): Promise<void> {
		const dirPath = getTrashFilesDir();
		if (!dirPath) {
			trashCount = 0;
			return;
		}
		try {
			const entries = await listDir(dirPath);
			trashCount = entries.length;
		} catch {
			trashCount = 0;
		}
	}

	$effect(() => {
		const dirPath = getTrashFilesDir();
		if (!dirPath) {
			trashCount = 0;
			return;
		}
		let disposed = false;
		let debounceTimer: ReturnType<typeof setTimeout> | null = null;
		let stopWatch: (() => void) | null = null;

		const refresh = () => {
			if (!disposed) void recountTrash();
		};
		refresh();

		void (async () => {
			try {
				await mkdir(dirPath);
				if (disposed) return;
				refresh();
				stopWatch = watch(dirPath, () => {
					if (disposed) return;
					if (debounceTimer !== null) clearTimeout(debounceTimer);
					debounceTimer = setTimeout(() => {
						debounceTimer = null;
						refresh();
					}, 150);
				});
			} catch {
				// ignore watcher setup failures
			}
		})();

		return () => {
			disposed = true;
			if (debounceTimer !== null) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}
			try {
				stopWatch?.();
			} catch {
				// ignore
			}
			stopWatch = null;
		};
	});

	async function emptyTrash(): Promise<void> {
		try {
			const res = await exec(['gio', 'trash', '--empty']);
			if (!res.ok) return;
			void recountTrash();
			ctx?.emit('toast', {
				id: 'dock-trash',
				kind: 'feedback',
				level: 'success',
				icon: 'delete',
				title: 'Trash Emptied',
				durationMs: 2200
			});
		} catch {
			// ignore
		}
	}

	const trashMenuItems = $derived<ContextMenuItem[]>([
		{
			id: 'open-trash',
			label: 'Open Trash',
			icon: 'folder_open',
			action: () => void openUriInAppScope('trash:///')
		},
		{
			id: 'empty-trash',
			label: trashCount > 0 ? `Empty Trash (${trashCount})` : 'Empty Trash',
			icon: 'delete_forever',
			disabled: trashCount === 0,
			action: () => void emptyTrash()
		}
	]);

	function cancelHotspotDwell(monKey: string): void {
		const t = hotspotDwellTimers.get(monKey);
		if (!t) return;
		clearTimeout(t);
		hotspotDwellTimers.delete(monKey);
	}

	function cancelHotspotGrace(monKey: string): void {
		const t = hotspotGraceTimers.get(monKey);
		if (!t) return;
		clearTimeout(t);
		hotspotGraceTimers.delete(monKey);
	}

	function cancelDockLeave(monKey: string): void {
		const t = dockLeaveTimers.get(monKey);
		if (!t) return;
		clearTimeout(t);
		dockLeaveTimers.delete(monKey);
	}

	function schedulePreviewHide(monKey: string): void {
		const showT = previewShowTimers.get(monKey);
		if (showT) {
			clearTimeout(showT);
			previewShowTimers.delete(monKey);
		}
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
				maybeClearStickyReveal(monKey);
			}, PREVIEW_HIDE_DELAY_MS)
		);
	}

	function cancelPreviewHide(monKey: string): void {
		const hideT = previewHideTimers.get(monKey);
		if (hideT) {
			clearTimeout(hideT);
			previewHideTimers.delete(monKey);
		}
	}

	function applyPopoverMagOffset(widget: any, extraPx = 0): void {
		const { x, y } = computePopoverMagOffset(cfg.position, cfg.iconSize, extraPx);
		widget.set_offset?.(x, y);
	}

	function attachPreviewPopover(monKey: string) {
		const cached = previewPopoverAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			queueMicrotask(() => {
				try {
					applyPopoverMagOffset(widget, 0);
					widget.popup?.();
				} catch {
					// ignore headless
				}
			});

			return () => {
				try {
					widget.popdown?.();
				} catch {
					// ignore
				}
			};
		});
		previewPopoverAttachments.set(monKey, fn);
		return fn;
	}

	function getFloatingLabelInfo(monKey: string): { key: string; text: string } | null {
		const dropFolderKey = dndSnapshotByMonitor[monKey]?.dropIntoFolderKey;
		if (dropFolderKey) {
			const folder = latestFolderByKey.get(dropFolderKey);
			if (folder) {
				return { key: dropFolderKey, text: `Add to ${folder.name}` };
			}
		}
		const hoveredKey = hoveredEntryKeyByMonitor[monKey];
		if (!hoveredKey) return null;
		if (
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
			return {
				key: hoveredKey,
				text: cfg.folderStacks.length === 1
					? getFolderStackLabel(cfg.folderStacks[0])
					: 'Recents'
			};
		}
		if (hoveredKey.startsWith('__stack__:')) {
			return { key: hoveredKey, text: getFolderStackLabel(hoveredKey.slice('__stack__:'.length)) };
		}
		const folder = latestFolderByKey.get(hoveredKey);
		if (folder) return { key: hoveredKey, text: folder.name };
		const name = latestEntryByKey.get(hoveredKey)?.name;
		return name ? { key: hoveredKey, text: name } : null;
	}

	function getFloatingLabelText(monKey: string): string | null {
		return getFloatingLabelInfo(monKey)?.text ?? null;
	}

	function positionFloatingLabel(monKey: string, hoveredKey: string, text: string): void {
		const stage = surfaceWidgets.get(monKey);
		const fixed = labelFixedWidgets.get(monKey);
		const pill = labelPillWidgets.get(monKey);
		const btn = itemButtonWidgets.get(`${monKey}\0${hoveredKey}`);
		if (!stage || !fixed || !pill || !btn || typeof btn.compute_bounds !== 'function') return;
		try {
			const bounds = parseBoundsResult(btn.compute_bounds(stage));
			if (!bounds) return;
			const pillWidth = Number(pill.get_width?.() ?? 0) || Math.max(48, text.length * 7.5 + 22);
			const pillHeight = Number(pill.get_height?.() ?? 0) || 26;
			const stageWidth = Number(stage.get_width?.() ?? 0);
			const stageHeight = Number(stage.get_height?.() ?? 0);
			const { x, y } = computeFloatingLabelPosition({
				bounds,
				pillWidth,
				pillHeight,
				stageWidth,
				stageHeight,
				iconSize: cfg.iconSize,
				position: cfg.position
			});
			setFixedChildTransform(fixed, pill, { x, y, originX: 0, originY: 0 });
		} catch {
			// ignore
		}
	}

	let activeDownloadPreview: any = null;

	function showDownloadPreviewStart(info: { urlCount: number; destDir: string; firstUrl?: string }): void {
		const folderName = info.destDir.slice(info.destDir.lastIndexOf('/') + 1) || 'Downloads';
		const label =
			info.urlCount === 1 ? `Downloading to ${folderName}…` : `Downloading ${info.urlCount} files…`;
		const handle = ctx?.emit('preview', {
			id: 'recents-download',
			source: 'dock-recents',
			icon: 'downloading',
			title: label,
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
				? {
						id: 'recents-download',
						source: 'dock-recents',
						icon: 'error',
						title: 'Download failed',
						detail: result.summary ?? 'Could not save dropped item',
						status: 'error',
						persistent: false,
						durationMs: 4200
					}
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
									media: {
										path: savedPath,
										draggable: true,
										tooltip: 'Drag into any app'
									},
									actions: [
										{
											id: 'open-file',
											label: 'Open',
											primary: true,
											onActivate: () => void openUriInAppScope(`file://${savedPath}`)
										},
										...(folderDir
											? [
													{
														id: 'show-folder',
														label: 'Folder',
														onActivate: () => void openUriInAppScope(`file://${folderDir}`)
													}
												]
											: [])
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
	): { anchor: string; marginLeft: number; marginRight: number; marginTop: number; marginBottom: number } {
		const EDGE_PAD = 12;
		const crossOffset = Math.max(76, cfg.margin + cfg.iconSize + 38);
		const btn = explicitBtn ?? itemButtonWidgets.get(`${monKey}\0${buttonKey}`);
		const win = windowWidgets.get(monKey);
		const meta = getMonitorOutputMeta(monKey);
		const monW = meta.width;
		const monH = meta.height;

		if (
			btn &&
			win &&
			monW > 0 &&
			monH > 0 &&
			typeof btn.compute_bounds === 'function' &&
			typeof win.get_width === 'function' &&
			typeof win.get_height === 'function'
		) {
			try {
				const bounds = parseBoundsResult(btn.compute_bounds(win));
				const winWidth = Number(win.get_width() ?? 0);
				const winHeight = Number(win.get_height() ?? 0);
				if (bounds && winWidth > 0 && winHeight > 0 && bounds.width >= 8 && bounds.height >= 8) {
					const rect = computeOriginRectFromBounds({
						bounds,
						winWidth,
						winHeight,
						outputWidth: monW,
						outputHeight: monH,
						position: cfg.position
					});
					if (emitRecentsOrigin) {
						ctx?.emit('dock:recents-origin', { output: meta.connector, rect });
					}
					if (cfg.position === 'left') {
						const btnCenterY = rect.y + rect.height / 2;
						const marginTop = Math.round(
							Math.max(EDGE_PAD, Math.min(monH - popupH - EDGE_PAD, btnCenterY - popupH / 2))
						);
						return {
							anchor: 'top left',
							marginLeft: crossOffset,
							marginRight: 0,
							marginTop,
							marginBottom: 0
						};
					}
					if (cfg.position === 'right') {
						const btnCenterY = rect.y + rect.height / 2;
						const marginTop = Math.round(
							Math.max(EDGE_PAD, Math.min(monH - popupH - EDGE_PAD, btnCenterY - popupH / 2))
						);
						return {
							anchor: 'top right',
							marginLeft: 0,
							marginRight: crossOffset,
							marginTop,
							marginBottom: 0
						};
					}
					const btnCenterX = rect.x + rect.width / 2;
					const marginLeft = Math.round(
						Math.max(EDGE_PAD, Math.min(monW - popupW - EDGE_PAD, btnCenterX - popupW / 2))
					);
					return {
						anchor: 'bottom left',
						marginLeft,
						marginRight: 0,
						marginTop: 0,
						marginBottom: crossOffset
					};
				}
			} catch (err) {
				console.warn('[popup-anchor] compute failed:', err);
			}
		}

		if (cfg.position === 'left') {
			return { anchor: 'left bottom', marginLeft: crossOffset, marginRight: 0, marginTop: 0, marginBottom: 24 };
		}
		if (cfg.position === 'right') {
			return { anchor: 'right bottom', marginLeft: 0, marginRight: crossOffset, marginTop: 0, marginBottom: 24 };
		}
		return { anchor: 'bottom left', marginLeft: 24, marginRight: 0, marginTop: 0, marginBottom: crossOffset };
	}

	function computeStackWindowAnchor(
		monKey: string,
		stackId: string,
		explicitBtn?: any
	): { anchor: string; marginLeft: number; marginRight: number; marginTop: number; marginBottom: number } {
		const buttonKey = stackId === '__trash__' ? '__trash__' : `__stack__:${stackId}`;
		return computePopupAnchor(monKey, buttonKey, 320, 350, explicitBtn, stackId === '__recents__');
	}

	function computeAppFolderAnchor(
		monKey: string,
		folderId: string,
		explicitBtn?: any
	): { anchor: string; marginLeft: number; marginRight: number; marginTop: number; marginBottom: number } {
		const folder = dockStore.appFolders.find((f) => f.id === folderId);
		const appCount = folder?.apps.length ?? 0;
		const cols = appCount > 9 ? 4 : 3;
		const popupW = cols === 4 ? 404 : 318;
		const rows = Math.max(1, Math.ceil(appCount / cols));
		const popupH = Math.min(410, 78 + rows * 88);
		return computePopupAnchor(monKey, `__folder__:${folderId}`, popupW, popupH, explicitBtn);
	}

	function closeAppFolder(monKey: string): void {
		if (!openFolderByMonitor[monKey]) return;
		openFolderByMonitor = { ...openFolderByMonitor, [monKey]: null };
		folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: null };
		folderOpenOptsByMonitor = { ...folderOpenOptsByMonitor, [monKey]: null };
		dockStore.clearForceReveal();
		queueMicrotask(() => maybeClearStickyReveal(monKey));
	}

	function openAppFolder(
		monKey: string,
		folderId: string,
		explicitBtn?: any,
		opts?: { focusRename?: boolean; openPicker?: boolean }
	): void {
		closePreview(monKey);
		if (stackOpenByMonitor[monKey]) {
			stackOpenByMonitor = { ...stackOpenByMonitor, [monKey]: null };
			stackAnchorByMonitor = { ...stackAnchorByMonitor, [monKey]: null };
		}
		const anchorSpec = computeAppFolderAnchor(monKey, folderId, explicitBtn);
		folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: anchorSpec };
		folderOpenSeq += 1;
		folderOpenOptsByMonitor = {
			...folderOpenOptsByMonitor,
			[monKey]: { ...(opts ?? {}), seq: folderOpenSeq }
		};
		openFolderByMonitor = { ...openFolderByMonitor, [monKey]: folderId };
	}

	// Re-anchor an open folder if its column/row bucket changes while open (e.g., 9 -> 10 apps).
	let lastOpenFolderShapeSig = '';
	$effect(() => {
		const openMap = openFolderByMonitor;
		const folders = dockStore.appFolders;
		const parts: string[] = [];
		const activeEntries: Array<{ monKey: string; folderId: string }> = [];
		for (const [monKey, fid] of Object.entries(openMap)) {
			if (!fid) continue;
			const f = folders.find((item) => item.id === fid);
			if (!f) continue;
			const cols = f.apps.length > 9 ? 4 : 3;
			const rows = Math.max(1, Math.ceil(f.apps.length / cols));
			parts.push(`${monKey}:${fid}:${cols}x${rows}`);
			activeEntries.push({ monKey, folderId: fid });
		}
		const sig = parts.join('|');
		if (sig === lastOpenFolderShapeSig) return;
		const prevSig = lastOpenFolderShapeSig;
		lastOpenFolderShapeSig = sig;
		if (!prevSig || activeEntries.length === 0) return;
		untrack(() => {
			for (const { monKey, folderId } of activeEntries) {
				const btn = itemButtonWidgets.get(`${monKey}\0__folder__:${folderId}`);
				const nextAnchor = computeAppFolderAnchor(monKey, folderId, btn);
				folderAnchorByMonitor = { ...folderAnchorByMonitor, [monKey]: nextAnchor };
			}
		});
	});

	function toggleAppFolder(monKey: string, folderId: string, explicitBtn?: any): void {
		if (openFolderByMonitor[monKey] === folderId) {
			closeAppFolder(monKey);
		} else {
			openAppFolder(monKey, folderId, explicitBtn);
		}
	}

	function handleFolderPointerEnter(monKey: string, folderKey: string): void {
		if (draggingKeyByMonitor[monKey]) return;
		closePreview(monKey);
		const idx = latestIdxByKey.get(folderKey) ?? -1;
		if (idx >= 0) setHoveredItem(monKey, idx);
		if (hoveredEntryKeyByMonitor[monKey] !== folderKey) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: folderKey };
		}
	}

	function handleFolderPointerLeave(monKey: string, folderKey: string): void {
		if (hoveredEntryKeyByMonitor[monKey] === folderKey) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
		}
	}

	function handleFolderAppDropFiles(monKey: string, item: DockFolderAppItem, payload: any): void {
		const { files } = extractDropTargets(payload);
		if (files.length === 0) return;
		dockStore.launchAppWithFiles(item.desktopId ?? item.appId, files);
		announce(surfaceWidgets.get(monKey), `Opened ${files.length} item(s) with ${item.name}`, 'medium');
	}

	function scheduleLabelPosition(monKey: string): void {
		const prevStop = labelFrameStops.get(monKey);
		if (prevStop) {
			labelFrameStops.delete(monKey);
			try {
				prevStop();
			} catch {
				// ignore
			}
		}
		const info = getFloatingLabelInfo(monKey);
		if (!info) return;
		positionFloatingLabel(monKey, info.key, info.text);
		const pill = labelPillWidgets.get(monKey);
		if (!pill || typeof pill.add_tick_callback !== 'function') return;
		let frames = 0;
		const stop = onFrame(pill, () => {
			const cur = getFloatingLabelInfo(monKey);
			if (cur) {
				positionFloatingLabel(monKey, cur.key, cur.text);
			}
			frames += 1;
			if (frames >= 2) {
				if (labelFrameStops.get(monKey) === stop) {
					labelFrameStops.delete(monKey);
				}
				return false;
			}
			return true;
		});
		labelFrameStops.set(monKey, stop);
	}

	$effect(() => {
		const targets = monitorTargets;
		const _pos = cfg.position;
		const _icon = cfg.iconSize;
		const _hov = hoveredEntryKeyByMonitor;
		const _prev = previewKeyByMonitor;
		const _menu = menuOpenByMonitor;
		const _stack = stackOpenByMonitor;
		const _folder = openFolderByMonitor;
		const _dnd = dndSnapshotByMonitor;
		const _drag = draggingKeyByMonitor;
		const _entries = dockStore.entries;
		void _pos;
		void _icon;
		void _hov;
		void _prev;
		void _menu;
		void _stack;
		void _folder;
		void _dnd;
		void _drag;
		void _entries;
		untrack(() => {
			for (const t of targets) {
				if (getFloatingLabelText(t.key)) {
					scheduleLabelPosition(t.key);
				}
			}
		});
	});

	function attachLabelLayer(monKey: string) {
		const cached = labelLayerAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((fixed: any) => {
			labelFixedWidgets.set(monKey, fixed);
			try {
				fixed?.get_parent?.()?.set_measure_overlay?.(fixed, false);
			} catch {
				// ignore
			}
			queueMicrotask(() => scheduleLabelPosition(monKey));
			return () => {
				if (labelFixedWidgets.get(monKey) === fixed) labelFixedWidgets.delete(monKey);
			};
		});
		labelLayerAttachments.set(monKey, fn);
		return fn;
	}

	function attachFloatingLabel(monKey: string) {
		const cached = floatingLabelAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((pill: any) => {
			labelPillWidgets.set(monKey, pill);
			queueMicrotask(() => scheduleLabelPosition(monKey));
			return () => {
				const prevStop = labelFrameStops.get(monKey);
				if (prevStop) {
					labelFrameStops.delete(monKey);
					try {
						prevStop();
					} catch {
						// ignore
					}
				}
				if (labelPillWidgets.get(monKey) === pill) labelPillWidgets.delete(monKey);
			};
		});
		floatingLabelAttachments.set(monKey, fn);
		return fn;
	}

	function attachRoving(monKey: string, vertical: boolean) {
		const key = `${monKey}\0${vertical ? 'v' : 'h'}`;
		const cached = rovingAttachments.get(key);
		if (cached) return cached;
		const fn = rovingTabIndex({
			orientation: vertical ? 'vertical' : 'horizontal',
			wrap: true
		});
		rovingAttachments.set(key, fn);
		return fn;
	}

	function getMonitorOutputMeta(monKey: string): {
		connector: string | null;
		width: number;
		height: number;
	} {
		const connector = connectorByMonKey.get(monKey) ?? null;
		const outputs = compositor?.outputs ?? [];
		const matched =
			(connector ? outputs.find((o) => o.name === connector) : undefined) ??
			compositor?.focusedOutput ??
			outputs[0] ??
			null;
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
		const isShown = Boolean(revealOpenByMonitor[monKey]);

		if (
			isShown &&
			win &&
			btn &&
			typeof btn.compute_bounds === 'function' &&
			typeof win.get_width === 'function' &&
			typeof win.get_height === 'function'
		) {
			try {
				const winWidth = Number(win.get_width() ?? 0);
				const winHeight = Number(win.get_height() ?? 0);
				const bounds = parseBoundsResult(btn.compute_bounds(win));
				if (bounds && winWidth > 0 && winHeight > 0 && bounds.width >= 8 && bounds.height >= 8) {
					const rect = computeOriginRectFromBounds({
						bounds,
						winWidth,
						winHeight,
						outputWidth: meta.width,
						outputHeight: meta.height,
						position: cfg.position
					});
					cachedOriginRects.set(cacheKey, rect);
					return rect;
				}
			} catch {
				// Fall back to cached or estimated slot geometry
			}
		}

		const cached = cachedOriginRects.get(cacheKey);
		if (cached) return cached;

		// Slot geometry estimate when the dock hasn't been hovered/revealed yet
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

	function reportOriginForEntry(
		monKey: string,
		entry: DockAppEntry,
		registerLaunch: boolean
	): void {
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
			if (registerLaunch) {
				void facet.registerLaunchOrigin({
					appId,
					output,
					rect,
					ttlMs: 8000
				});
			}
		}
	}

	function handleActivate(monKey: string, entry: DockAppEntry): void {
		closePreview(monKey);
		triggerLaunchHop(entry);
		reportOriginForEntry(monKey, entry, entry.runningCount === 0);
		const originRect = computeDockItemOutputRect(monKey, entry.key);
		void dockStore.activateEntry(entry, originRect);
	}

	function handleWindowPointerMove(monKey: string, x: number, y: number): void {
		if (!draggingKeyByMonitor[monKey]) return;
		const win = windowWidgets.get(monKey);
		const surface = surfaceWidgets.get(monKey);
		let outside = false;
		if (win && surface && typeof surface.compute_bounds === 'function') {
			try {
				const bounds = parseBoundsResult(surface.compute_bounds(win));
				if (bounds) {
					outside = isPointerDraggedOutsideDock(cfg.position, bounds, x, y, 42);
				}
			} catch {
				// ignore
			}
		}
		if (Boolean(dragOffByMonitor[monKey]) !== outside) {
			dragOffByMonitor = { ...dragOffByMonitor, [monKey]: outside };
		}
	}

	function handleWindowPointerLeave(monKey: string): void {
		if (!draggingKeyByMonitor[monKey]) return;
		if (!dragOffByMonitor[monKey]) {
			dragOffByMonitor = { ...dragOffByMonitor, [monKey]: true };
		}
	}

	function handleWindowKeyDown(
		monKey: string,
		e: { key?: string; preventDefault?: () => void }
	): boolean {
		if (e.key !== 'Escape') return false;
		if (openFolderByMonitor[monKey]) {
			closeAppFolder(monKey);
			e.preventDefault?.();
			return true;
		}
		if (previewKeyByMonitor[monKey]) {
			closePreview(monKey);
			e.preventDefault?.();
			return true;
		}
		if (focusedByMonitor[monKey] || dockStore.forceReveal) {
			focusedByMonitor = { ...focusedByMonitor, [monKey]: false };
			dockStore.clearForceReveal();
			maybeClearStickyReveal(monKey);
			e.preventDefault?.();
			return true;
		}
		return false;
	}

	function syncDockInputRegion(monKey: string): void {
		const win = windowWidgets.get(monKey);
		if (!win || !win.get_mapped?.()) return;
		if (!revealOpenByMonitor[monKey]) {
			applyEmptyInputRegion(win);
			return;
		}
		if (draggingKeyByMonitor[monKey]) {
			clearInputRegion(win);
			return;
		}
		const shelf = shelfWidgets.get(monKey);
		if (shelf && typeof shelf.compute_bounds === 'function') {
			try {
				const bounds = parseBoundsResult(shelf.compute_bounds(win));
				if (bounds && bounds.width > 1 && bounds.height > 1) {
					applyRectsInputRegion(win, [bounds]);
				}
			} catch {
				// ignore during teardown
			}
		}
	}

	function scheduleInputRegionSync(monKey: string): void {
		const prev = inputRegionFrameStops.get(monKey);
		if (prev) {
			inputRegionFrameStops.delete(monKey);
			try {
				prev();
			} catch {
				// ignore
			}
		}
		const win = windowWidgets.get(monKey);
		if (!win || !win.get_mapped?.()) return;
		let ticks = 0;
		const stop = onFrame(win, () => {
			ticks += 1;
			syncDockInputRegion(monKey);
			if (ticks >= 2) {
				if (inputRegionFrameStops.get(monKey) === stop) {
					inputRegionFrameStops.delete(monKey);
				}
				return false;
			}
			return true;
		});
		inputRegionFrameStops.set(monKey, stop);
	}

	function attachDockShelf(monKey: string) {
		const cached = dockShelfAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			shelfWidgets.set(monKey, widget);
			scheduleInputRegionSync(monKey);
			return () => {
				if (shelfWidgets.get(monKey) === widget) shelfWidgets.delete(monKey);
			};
		});
		dockShelfAttachments.set(monKey, fn);
		return fn;
	}

	$effect(() => {
		const _targets = monitorTargets;
		const _reveal = revealOpenByMonitor;
		const _drag = draggingKeyByMonitor;
		const _count = dockStore.entries.length;
		const _slotCount = dockStore.pinnedSlots.length;
		const _icon = cfg.iconSize;
		const _margin = cfg.margin;
		const _pos = cfg.position;
		const _folders = cfg.showFolderStacks;
		const _trash = cfg.showTrashStack;
		const _sep = cfg.showSeparator;
		void _reveal;
		void _drag;
		void _count;
		void _slotCount;
		void _icon;
		void _margin;
		void _pos;
		void _folders;
		void _trash;
		void _sep;
		untrack(() => {
			for (const t of _targets) {
				scheduleInputRegionSync(t.key);
			}
		});
	});

	/**
	 * Opens the `<revealer>` strictly AFTER the Wayland LayerShell window maps + 1 frame,
	 * ensuring a silky 180Hz slide-in every time with zero snap or jitter.
	 */
	function attachDockWindow(monKey: string) {
		const cached = dockWindowAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((win: any) => {
			windowWidgets.set(monKey, win);
			applyA11yToWindow(win);
			const scope = new SignalScope();
			let stopFrames: (() => void) | null = null;
			let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
			let started = false;
			let hookedSurface: any = null;

			const hookSurfaceLayout = () => {
				const gdkSurface = win.get_surface?.() ?? null;
				if (!gdkSurface || gdkSurface === hookedSurface) return;
				hookedSurface = gdkSurface;
				scope.connect(gdkSurface, 'layout', () => scheduleInputRegionSync(monKey));
			};

			const clearHandles = () => {
				if (stopFrames) {
					const stop = stopFrames;
					stopFrames = null;
					try {
						stop();
					} catch {
						// ignore
					}
				}
				if (fallbackTimer !== null) {
					clearTimeout(fallbackTimer);
					fallbackTimer = null;
				}
			};

			const openIfDesired = () => {
				clearHandles();
				if (desiredByMonitor.get(monKey)) {
					revealOpenByMonitor = { ...revealOpenByMonitor, [monKey]: true };
				}
				scheduleInputRegionSync(monKey);
				if (pendingFocusMonitorKey === monKey) {
					queueMicrotask(() => {
						if (focusFirstDockItem(monKey)) {
							pendingFocusMonitorKey = null;
						}
					});
				}
			};

			const scheduleOpen = () => {
				hookSurfaceLayout();
				scheduleInputRegionSync(monKey);
				if (started) return;
				started = true;
				if (isReducedMotion()) {
					openIfDesired();
					return;
				}
				let frames = 0;
				win.queue_draw?.();
				stopFrames = onFrame(win, () => {
					frames += 1;
					if (frames >= 2) {
						stopFrames = null;
						openIfDesired();
						return false;
					}
					win.queue_draw?.();
					return true;
				});
				fallbackTimer = setTimeout(openIfDesired, 55);
			};

			scope.connect(win, 'map', scheduleOpen);
			if (win.get_mapped?.()) scheduleOpen();

			scope.add(() => {
				clearHandles();
				const stopInput = inputRegionFrameStops.get(monKey);
				if (stopInput) {
					inputRegionFrameStops.delete(monKey);
					try {
						stopInput();
					} catch {
						// ignore
					}
				}
				if (windowWidgets.get(monKey) === win) {
					windowWidgets.delete(monKey);
				}
			});
			return () => scope.dispose();
		});
		dockWindowAttachments.set(monKey, fn);
		return fn;
	}

	function revealFromEdge(monKey: string): void {
		dockStore.clearSuppressed();
		revealedByMonitor = { ...revealedByMonitor, [monKey]: true };
		// If user glanced the edge and moved away before entering the dock, auto-hide after grace period
		cancelHotspotGrace(monKey);
		const graceMs = Math.max(520, cfg.leaveDelayMs + 280);
		hotspotGraceTimers.set(
			monKey,
			setTimeout(() => {
				hotspotGraceTimers.delete(monKey);
				if (
					cfg.visibility !== 'always' &&
					!pointerInsideDock.get(monKey) &&
					!menuOpenByMonitor[monKey] &&
					!stackOpenByMonitor[monKey] &&
					!openFolderByMonitor[monKey] &&
					!previewKeyByMonitor[monKey] &&
					!focusedByMonitor[monKey] &&
					!draggingKeyByMonitor[monKey] &&
					!externalDragByMonitor[monKey]
				) {
					dockStore.clearForceReveal();
					revealedByMonitor = { ...revealedByMonitor, [monKey]: false };
				}
			}, graceMs)
		);
	}

	function scheduleHotspotDwell(monKey: string): void {
		if (hotspotDwellTimers.has(monKey)) return;
		const delay = Math.max(0, cfg.dwellMs);
		if (delay === 0) {
			revealFromEdge(monKey);
			return;
		}
		hotspotDwellTimers.set(
			monKey,
			setTimeout(() => {
				hotspotDwellTimers.delete(monKey);
				revealFromEdge(monKey);
			}, delay)
		);
	}

	function attachEdgeHotspotSwipe(monKey: string) {
		const cached = edgeHotspotSwipeAttachments.get(monKey);
		if (cached) return cached;
		const fn = swipe({
			touchOnly: true,
			minVelocity: 60,
			onSwipe: (ev) => {
				if (ev.direction === getHotspotSwipeDirection(cfg.position)) {
					cancelHotspotDwell(monKey);
					revealFromEdge(monKey);
				}
			}
		});
		edgeHotspotSwipeAttachments.set(monKey, fn);
		return fn;
	}

	function handleDockPointerEnter(monKey: string, x: number, y: number): void {
		pointerInsideDock.set(monKey, true);
		cancelDockLeave(monKey);
		if (cfg.visibility !== 'always') {
			revealedByMonitor = { ...revealedByMonitor, [monKey]: true };
		}
		if (!draggingKeyByMonitor[monKey]) {
			const wave = getMagneticWave(monKey);
			wave.setPosition(cfg.position);
			wave.onPointerMotion(x, y);
		}
	}

	function handleDockPointerMove(monKey: string, x: number, y: number): void {
		if (!draggingKeyByMonitor[monKey]) {
			const wave = getMagneticWave(monKey);
			wave.setPosition(cfg.position);
			wave.onPointerMotion(x, y);
		}
	}

	function handleDockPointerLeave(monKey: string): void {
		pointerInsideDock.set(monKey, false);
		clearHoveredItem(monKey);
		magneticWaves.get(monKey)?.onPointerLeave();
		schedulePreviewHide(monKey);
		if (cfg.visibility === 'always') return;
		cancelDockLeave(monKey);
		const hideNow = () => {
			if (
				menuOpenByMonitor[monKey] ||
				stackOpenByMonitor[monKey] ||
				openFolderByMonitor[monKey] ||
				previewKeyByMonitor[monKey] ||
				focusedByMonitor[monKey] ||
				draggingKeyByMonitor[monKey] ||
				externalDragByMonitor[monKey]
			) {
				return;
			}
			dockStore.clearForceReveal();
			revealedByMonitor = { ...revealedByMonitor, [monKey]: false };
		};
		const delay = Math.max(0, cfg.leaveDelayMs);
		if (delay === 0) {
			hideNow();
			return;
		}
		dockLeaveTimers.set(
			monKey,
			setTimeout(() => {
				dockLeaveTimers.delete(monKey);
				hideNow();
			}, delay)
		);
	}

	function handleDockFocusEnter(monKey: string): void {
		cancelDockLeave(monKey);
		focusedByMonitor = { ...focusedByMonitor, [monKey]: true };
	}

	function handleDockFocusLeave(monKey: string): void {
		focusedByMonitor = { ...focusedByMonitor, [monKey]: false };
		queueMicrotask(() => maybeClearStickyReveal(monKey));
	}

	function attachDockPresence(monKey: string) {
		const cached = dockPresenceAttachments.get(monKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			surfaceWidgets.set(monKey, widget);
			const wave = getMagneticWave(monKey);
			wave.attachSurface(widget, cfg.position);

			return () => {
				cancelDockLeave(monKey);
				wave.dispose();
				if (magneticWaves.get(monKey) === wave) magneticWaves.delete(monKey);
				if (surfaceWidgets.get(monKey) === widget) surfaceWidgets.delete(monKey);
			};
		});
		dockPresenceAttachments.set(monKey, fn);
		return fn;
	}

	function handleItemPointerEnter(monKey: string, entryKey: string): void {
		if (draggingKeyByMonitor[monKey]) return;
		const idx = latestIdxByKey.get(entryKey) ?? -1;
		const cur = latestEntryByKey.get(entryKey);
		if (idx >= 0) setHoveredItem(monKey, idx);
		if (hoveredEntryKeyByMonitor[monKey] !== entryKey) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: entryKey };
		}
		if (cur) {
			if (cur.runningCount > 0) requestThumbsForEntry(cur);
			schedulePreviewShow(monKey, cur);
		}
	}

	function handleItemPointerLeave(monKey: string, entryKey: string): void {
		if (hoveredEntryKeyByMonitor[monKey] === entryKey) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
		}
		schedulePreviewHide(monKey);
	}

	function handleStackPointerEnter(monKey: string, folderPath: string, stackIdx: number): void {
		if (draggingKeyByMonitor[monKey]) return;
		closePreview(monKey);
		const stackKey = `__stack__:${folderPath}`;
		setHoveredItem(monKey, latestEntriesRef.entries.length + stackIdx);
		if (hoveredEntryKeyByMonitor[monKey] !== stackKey) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: stackKey };
		}
	}

	function handleStackPointerLeave(monKey: string, folderPath: string): void {
		const stackKey = `__stack__:${folderPath}`;
		if (hoveredEntryKeyByMonitor[monKey] === stackKey) {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
		}
	}

	function handleTrashPointerEnter(monKey: string): void {
		if (draggingKeyByMonitor[monKey]) return;
		closePreview(monKey);
		const stackOffset = cfg.showFolderStacks ? cfg.folderStacks.length : 0;
		setHoveredItem(monKey, latestEntriesRef.entries.length + stackOffset);
		if (hoveredEntryKeyByMonitor[monKey] !== '__trash__') {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: '__trash__' };
		}
	}

	function handleTrashPointerLeave(monKey: string): void {
		if (hoveredEntryKeyByMonitor[monKey] === '__trash__') {
			hoveredEntryKeyByMonitor = { ...hoveredEntryKeyByMonitor, [monKey]: null };
		}
	}

	function handleItemPointerUp(monKey: string, entryKey: string, e: { button?: number }): void {
		// Middle mouse button (GTK button 2 -> W3C button 1) launches a new window
		if (e.button !== 1) return;
		const current = latestEntryByKey.get(entryKey);
		if (!current) return;
		triggerLaunchHop(current);
		reportOriginForEntry(monKey, current, true);
		dockStore.launchApp(current.desktopId ?? current.appId);
	}

	function handleItemWheel(
		monKey: string,
		entryKey: string,
		e: { deltaY?: number; preventDefault?: () => void }
	): boolean {
		const dy = Number(e.deltaY ?? 0);
		const current = latestEntryByKey.get(entryKey);
		if (!current || current.windows.length === 0 || Math.abs(dy) < 0.001) return false;
		// Always pop open the live preview strip on first scroll tick (mouse wheel or touchpad).
		if (!menuOpenByMonitor[monKey] && !draggingKeyByMonitor[monKey]) {
			cancelPreviewTimers(monKey);
			if (previewKeyByMonitor[monKey] !== current.key) {
				previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: current.key };
				requestThumbsForEntry(current);
			}
		}
		const acc = (scrollAccumByEntry.get(entryKey) ?? 0) + dy;
		const nowMs = Date.now();
		const lastMs = lastScrollMsByEntry.get(entryKey) ?? 0;
		// Discrete wheel ticks have |dy| >= 1; touchpad smooth scrolls accumulate until >= 0.8.
		if (Math.abs(acc) < 0.8 || nowMs - lastMs < 110) {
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

	// Memoized widget registration & menu map cleanup per dock item button
	function attachItemButton(monKey: string, entryKey: string) {
		const menuKey = `${monKey}\0${entryKey}`;
		const cached = itemButtonAttachments.get(menuKey);
		if (cached) return cached;
		const fn = setup((widget: any) => {
			itemButtonWidgets.set(menuKey, widget);
			return () => {
				if (itemButtonWidgets.get(menuKey) === widget) {
					itemButtonWidgets.delete(menuKey);
				}
			};
		});
		itemButtonAttachments.set(menuKey, fn);
		return fn;
	}

	const previewDropAttachments = new Map<string, UiAttachment>();

	function attachPreviewDrop(monKey: string, win: DockWindowInfo): UiAttachment {
		const cacheKey = `${monKey}\0preview\0${win.id}`;
		const cached = previewDropAttachments.get(cacheKey);
		if (cached) return cached;
		const fn = nativeDropTarget({
			accept: ['files', 'text'],
			action: 'copy',
			hoverClass: 'dnd-drop-over',
			onEnter: () => {
				setExternalDragActive(monKey, true);
				cancelPreviewTimers(monKey);
				cancelSpringLoad(cacheKey);
				springLoadTimers.set(
					cacheKey,
					setTimeout(() => {
						springLoadTimers.delete(cacheKey);
						void dockStore.focusWindow(win);
						closePreview(monKey);
					}, 260)
				);
			},
			onLeave: () => {
				cancelSpringLoad(cacheKey);
				setExternalDragActive(monKey, false);
			},
			onDrop: () => {
				cancelSpringLoad(cacheKey);
				setExternalDragActive(monKey, false);
				void dockStore.focusWindow(win);
				closePreview(monKey);
				return false;
			}
		});
		previewDropAttachments.set(cacheKey, fn);
		return fn;
	}

	function cancelSpringLoad(cacheKey: string): void {
		const t = springLoadTimers.get(cacheKey);
		if (!t) return;
		clearTimeout(t);
		springLoadTimers.delete(cacheKey);
	}

	function setExternalDragActive(monKey: string, active: boolean): void {
		const prevTimer = externalDragLeaveTimers.get(monKey);
		if (prevTimer) {
			clearTimeout(prevTimer);
			externalDragLeaveTimers.delete(monKey);
		}
		if (active) {
			cancelDockLeave(monKey);
			if (!externalDragByMonitor[monKey]) {
				externalDragByMonitor = { ...externalDragByMonitor, [monKey]: true };
			}
			if (cfg.visibility !== 'always' && !revealedByMonitor[monKey]) {
				revealedByMonitor = { ...revealedByMonitor, [monKey]: true };
			}
			return;
		}
		externalDragLeaveTimers.set(
			monKey,
			setTimeout(() => {
				externalDragLeaveTimers.delete(monKey);
				if (externalDragByMonitor[monKey]) {
					externalDragByMonitor = { ...externalDragByMonitor, [monKey]: false };
				}
				maybeClearStickyReveal(monKey);
			}, 120)
		);
	}

	function clearExternalDragImmediately(monKey: string): void {
		const prevTimer = externalDragLeaveTimers.get(monKey);
		if (prevTimer) {
			clearTimeout(prevTimer);
			externalDragLeaveTimers.delete(monKey);
		}
		if (externalDragByMonitor[monKey]) {
			externalDragByMonitor = { ...externalDragByMonitor, [monKey]: false };
		}
		queueMicrotask(() => maybeClearStickyReveal(monKey));
	}

	function attachHotspotDrop(monKey: string) {
		const cached = hotspotDropAttachments.get(monKey);
		if (cached) return cached;
		const fn = nativeDropTarget({
			accept: ['files', 'text'],
			action: 'all',
			hoverClass: '',
			onEnter: () => {
				setExternalDragActive(monKey, true);
				revealFromEdge(monKey);
			},
			onLeave: () => {
				setExternalDragActive(monKey, false);
			},
			onDrop: () => {
				clearExternalDragImmediately(monKey);
				return false;
			}
		});
		hotspotDropAttachments.set(monKey, fn);
		return fn;
	}

	function attachStageDrop(monKey: string) {
		const cached = stageDropAttachments.get(monKey);
		if (cached) return cached;
		const fn = nativeDropTarget({
			accept: ['files', 'text'],
			action: 'all',
			hoverClass: '',
			onEnter: () => {
				setExternalDragActive(monKey, true);
			},
			onMotion: (x: number, y: number) => {
				setExternalDragActive(monKey, true);
				if (!draggingKeyByMonitor[monKey]) {
					const wave = getMagneticWave(monKey);
					wave.setPosition(cfg.position);
					wave.onPointerMotion(x, y);
				}
			},
			onLeave: () => {
				setExternalDragActive(monKey, false);
			},
			onDrop: () => {
				clearExternalDragImmediately(monKey);
				return false;
			}
		});
		stageDropAttachments.set(monKey, fn);
		return fn;
	}

	function attachItemDrop(monKey: string, entryKey: string) {
		const cacheKey = `${monKey}\0${entryKey}`;
		const cached = itemDropAttachments.get(cacheKey);
		if (cached) return cached;
		const fn = nativeDropTarget({
			accept: ['files', 'text'],
			action: 'all',
			hoverClass: 'dnd-drop-over',
			onEnter: () => {
				setExternalDragActive(monKey, true);
				cancelSpringLoad(cacheKey);
				const current = latestEntryByKey.get(entryKey);
				if (current && current.runningCount > 0) {
					springLoadTimers.set(
						cacheKey,
						setTimeout(() => {
							springLoadTimers.delete(cacheKey);
							const latest = latestEntryByKey.get(entryKey);
							if (!latest || latest.runningCount === 0) return;
							if (latest.windows.length > 1) {
								cancelPreviewTimers(monKey);
								previewKeyByMonitor = { ...previewKeyByMonitor, [monKey]: entryKey };
								requestThumbsForEntry(latest);
							} else {
								const targetWin = latest.windows[0];
								if (targetWin) {
									void dockStore.focusWindow(targetWin);
								}
							}
						}, SPRING_LOAD_DELAY_MS)
					);
				}
			},
			onLeave: () => {
				cancelSpringLoad(cacheKey);
				setExternalDragActive(monKey, false);
			},
			onDrop: (payload) => {
				cancelSpringLoad(cacheKey);
				clearExternalDragImmediately(monKey);
				const current = latestEntryByKey.get(entryKey);
				if (!current) return false;
				const targets = extractDropTargets(payload, true);
				if (targets.length === 0) return false;
				triggerLaunchHop(current);
				reportOriginForEntry(monKey, current, true);
				return dockStore.launchAppWithFiles(current.desktopId ?? current.appId, targets);
			}
		});
		itemDropAttachments.set(cacheKey, fn);
		return fn;
	}

	function attachTrashDrop(monKey: string) {
		const cached = trashDropAttachments.get(monKey);
		if (cached) return cached;
		const fn = nativeDropTarget({
			accept: ['files', 'text'],
			action: 'all',
			hoverClass: 'dnd-drop-over',
			onEnter: () => {
				setExternalDragActive(monKey, true);
			},
			onLeave: () => {
				setExternalDragActive(monKey, false);
			},
			onDrop: (payload) => {
				clearExternalDragImmediately(monKey);
				void dispatchTrashDrop(payload).then((result) => {
					if (!result.handled) return;
					void recountTrash();
					if (result.summary) {
						ctx?.emit('toast', {
							id: 'dock-trash',
							label: 'Trash',
							text: result.summary,
							icon: result.tone === 'error' ? 'error' : 'delete'
						});
					}
				});
				return true;
			}
		});
		trashDropAttachments.set(monKey, fn);
		return fn;
	}

	function attachItemMenu(monKey: string, entryKey: string) {
		const menuKey = `${monKey}\0${entryKey}`;
		const cached = itemMenuAttachments.get(menuKey);
		if (cached) return cached;
		const fn = contextMenuTrigger(() => {
			const api = itemMenus.get(menuKey);
			if (!api) {
				console.warn('[dock] context menu missing for', menuKey, 'keys=', [...itemMenus.keys()]);
				return undefined;
			}
			closePreview(monKey);
			clearHoveredItem(monKey);
			menuOpenByMonitor = { ...menuOpenByMonitor, [monKey]: true };
			return api;
		});
		itemMenuAttachments.set(menuKey, fn);
		return fn;
	}

	function attachTrashMenu(monKey: string) {
		const cached = trashMenuAttachments.get(monKey);
		if (cached) return cached;
		const fn = contextMenuTrigger(() => {
			closePreview(monKey);
			clearHoveredItem(monKey);
			menuOpenByMonitor = { ...menuOpenByMonitor, [monKey]: true };
			return trashMenus.get(monKey);
		});
		trashMenuAttachments.set(monKey, fn);
		return fn;
	}

	function buildMenuItems(monKey: string, entry: DockAppEntry): ContextMenuItem[] {
		const items: ContextMenuItem[] = [{ id: 'hdr', label: entry.name, section: true }];

		if (entry.windows.length > 1) {
			for (const win of entry.windows.slice(0, 6)) {
				items.push({
					id: `win-${win.id}`,
					label: win.title || entry.name,
					icon: win.focused ? 'radio_button_checked' : 'web_asset',
					checked: win.focused,
					action: () => void dockStore.focusWindow(win)
				});
			}
			items.push({ id: 'sep-wins', label: '', separator: true });
		}

		if (entry.desktopId) {
			items.push({
				id: 'new-win',
				label: 'New Window',
				icon: 'open_in_new',
				action: () => {
					reportOriginForEntry(monKey, entry, true);
					dockStore.launchApp(entry.desktopId!);
				}
			});
		}
		items.push({
			id: 'pin',
			label: entry.pinned ? 'Unpin from Dock' : 'Pin to Dock',
			icon: 'push_pin',
			checked: entry.pinned,
			action: () => dockStore.togglePin(entry.desktopId ?? entry.appId)
		});
		items.push({
			id: 'new-folder-with-app',
			label: 'New Folder with App',
			icon: 'create_new_folder',
			action: () => {
				const folder = dockStore.createFolderFromApp(entry.desktopId ?? entry.appId, 'New Folder');
				const win = windowWidgets.get(monKey);
				let opened = false;
				const openNow = () => {
					if (opened) return;
					opened = true;
					openAppFolder(monKey, folder.id, undefined, { focusRename: true });
				};
				if (win) {
					let ticks = 0;
					onFrame(win, () => {
						ticks += 1;
						if (ticks >= 2) {
							openNow();
							return false;
						}
						return true;
					});
					setTimeout(openNow, 50);
				} else {
					setTimeout(openNow, 50);
				}
			}
		});
		const availableFolders = dockStore.appFolders
			.filter((f) => !f.apps.some((a) => a.key === entry.key))
			.slice(0, 4);
		for (const f of availableFolders) {
			items.push({
				id: `to-folder-${f.id}`,
				label: entry.pinned ? `Move to "${f.name}"` : `Add to "${f.name}"`,
				icon: 'drive_file_move',
				action: () => {
					dockStore.addAppToFolder(f.id, entry.desktopId ?? entry.appId, entry.pinned);
				}
			});
		}

		if (entry.actions.length > 0) {
			items.push({ id: 'sep-actions', label: '', separator: true });
			for (const act of entry.actions.slice(0, 6)) {
				items.push({
					id: `action-${act.id}`,
					label: act.name,
					icon: 'bolt',
					action: () => {
						reportOriginForEntry(monKey, entry, true);
						dockStore.launchAppAction(entry.desktopId ?? entry.appId, act.id);
					}
				});
			}
		}

		let entryAudio: ReturnType<typeof dockStore.resolveEntryAudioState> = null;
		try {
			entryAudio = dockStore.resolveEntryAudioState(entry);
		} catch {
			entryAudio = null;
		}
		if (entryAudio) {
			const targetLabel = entryAudio.source === 'decorator' ? entryAudio.label : undefined;
			const audioLabel = targetLabel
				? `${entryAudio.muted ? 'Unmute' : 'Mute'} ${targetLabel}`
				: entryAudio.muted
					? 'Unmute App Audio'
					: 'Mute App Audio';
			items.push({
				id: 'toggle-audio-mute',
				label: audioLabel,
				icon: entryAudio.muted ? 'volume_up' : 'volume_off',
				action: () => void dockStore.toggleEntryAudioMute(entry)
			});
		}

		const primaryWin =
			entry.windows.find((w) => w.focused) ??
			entry.windows[0] ??
			(entry.appId ? { appId: entry.appId } : null);
		let rawDecoratedItems: ContextMenuItem[] = [];
		try {
			rawDecoratedItems = primaryWin ? collectWindowMenuItems(primaryWin) : [];
		} catch {
			rawDecoratedItems = [];
		}
		const decoratedMenuItems = rawDecoratedItems.filter((item) => {
			if (entryAudio?.source === 'decorator' && item.id === 'page-mute') return false;
			// Avoid duplicating .desktop Actions with browser manifest shortcuts or Pin-to-Dock.
			if (entry.actions.length > 0 && item.id.startsWith('webapp-shortcut-')) return false;
			if (entry.actions.length > 0 && item.id === 'hdr-webapp-shortcuts') return false;
			if (entry.actions.length > 0 && item.id === 'sep-webapp-shortcuts') return false;
			if (entry.pinned && item.id === 'webapp-pin-dock') return false;
			if (entry.pinned && item.id === 'sep-webapp-pin') return false;
			return true;
		});
		if (decoratedMenuItems.length > 0) {
			items.push(...decoratedMenuItems);
		}

		if (entry.runningCount > 0) {
			items.push(
				{ id: 'sep-close', label: '', separator: true },
				{
					id: 'close-all',
					label: entry.runningCount > 1 ? `Close All (${entry.runningCount})` : 'Close Window',
					icon: 'close',
					danger: true,
					action: () => void dockStore.closeAllWindows(entry)
				}
			);
		}

		// Guarantee unique item IDs so Svelte `{#each ... (item.id)}` can never fail on
		// colliding desktop action or browser decorator IDs.
		const seenIds = new Set<string>();
		const uniqueItems: ContextMenuItem[] = [];
		for (const item of items) {
			const baseId = item.id || 'item';
			let id = baseId;
			let n = 1;
			while (seenIds.has(id)) {
				n += 1;
				id = `${baseId}-${n}`;
			}
			seenIds.add(id);
			uniqueItems.push(id === item.id ? item : { ...item, id });
		}
		return uniqueItems;
	}
</script>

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
				queueMicrotask(() => maybeClearStickyReveal(monKey));
			}}
		/>

		{#if showPreview}
			{@const visibleWindows = entry.windows.slice(0, 4)}
			{@const previewDims = computePreviewDimensions(visibleWindows.length)}
			{@const previewW = previewDims.width}
			{@const previewH = previewDims.height}
			<popover
				type="context"
				class="shell-popover dock-preview-popover blur-r-card"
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
						<overlay
							class="dock-preview-item"
							class:focused={win.focused}
							width-request={previewW}
							height-request={previewH}
						>
							<button
								class="dock-preview-btn"
								class:focused={win.focused}
								focusable
								hexpand
								vexpand
								aria-label={`Focus ${win.title || entry.name}`}
								onclick={() => {
									closePreview(monKey);
									void dockStore.focusWindow(win);
								}}
								{@attach attachPreviewDrop(monKey, win)}
							>
								<overlay
									class="dock-preview-frame"
									class:has-thumb={Boolean(thumbTex)}
									overflow="hidden"
								>
									<LiveThumbFrame
										class="dock-preview-thumb"
										texture={thumbTex}
										width={previewW}
										height={previewH}
										gicon={entry.gicon}
										iconName={entry.iconName}
										fallbackIconSize={38}
									/>

									<box
										type="overlay"
										class="dock-preview-caption"
										valign="end"
										halign="fill"
										spacing={6}
										can-target={false}
									>
										{#if win.focused}
											<box class="shell-indicator-dot dock-preview-focus-dot" valign="center" />
										{/if}
										<label
											class="dock-preview-title"
											xalign={0}
											hexpand
											ellipsize="end"
											max-width-chars={24}
										>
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
			class="dock-item"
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
			onpointerleave={() => handleItemPointerLeave(monKey, entry.key)}
			onpointerup={(e: { button?: number }) => handleItemPointerUp(monKey, entry.key, e)}
			onwheel={(e: { deltaY?: number; preventDefault?: () => void }) => handleItemWheel(monKey, entry.key, e)}
			onscroll={(e: { deltaY?: number; preventDefault?: () => void }) => handleItemWheel(monKey, entry.key, e)}
			{@attach attachItemButton(monKey, entry.key)}
			{@attach attachItemDrop(monKey, entry.key)}
			{@attach attachItemMenu(monKey, entry.key)}
			{@attach getDockDnd(monKey).attachItem(entry.key)}
		>
			<box
				class="dock-item-inner"
				orientation={isVertical ? 'horizontal' : 'vertical'}
				spacing={2}
				halign="center"
				valign="center"
			>
				{#if cfg.position === 'right'}
					<box class="dock-dots vertical" valign="center">
						{#if entry.runningCount > 0}
							<box class="shell-indicator-dot dock-dot" class:focused={entry.focused} />
						{/if}
					</box>
				{/if}

				<!-- Visually animated icon layer inside non-measured `<overlay>` (`set_measure_overlay(..., false)` stops size jitter!) -->
				<overlay
					class="dock-icon-slot"
					overflow="visible"
					width-request={cfg.iconSize}
					height-request={cfg.iconSize}
					can-target={false}
					halign="center"
					valign="center"
				>
					<box
						width-request={cfg.iconSize}
						height-request={cfg.iconSize}
						can-target={false}
					/>
					<fixed
						type="overlay"
						class="dock-icon-fixed"
						overflow="visible"
						can-target={false}
						halign="fill"
						valign="fill"
					>
						<box
							class="dock-icon-visual"
							can-target={false}
							halign="center"
							valign="center"
							{@attach attachMagneticVisual(monKey, entry.key)}
						>
							<overlay
								class="dock-icon-badge-layer"
								overflow="visible"
								width-request={cfg.iconSize}
								height-request={cfg.iconSize}
								can-target={false}
							>
								{#if entry.gicon}
									<image class="dock-icon-img" gicon={entry.gicon} pixel-size={cfg.iconSize} />
								{:else if entry.iconName}
									{#if entry.iconName === 'applications-internet' || entry.iconName === 'internet-web-browser' || entry.iconName === 'web-browser'}
										<box
											class="dock-fallback-globe"
											width-request={cfg.iconSize}
											height-request={cfg.iconSize}
											halign="center"
											valign="center"
										>
											<MatIcon name="public" size={Math.round(cfg.iconSize * 0.64)} center />
										</box>
									{:else if entry.iconName.startsWith('/') || entry.iconName.startsWith('file://')}
										<CoverImage
											file={entry.iconName.startsWith('file://') ? entry.iconName.slice(7) : entry.iconName}
											width={cfg.iconSize}
											height={cfg.iconSize}
											radius={Math.round(cfg.iconSize * 0.22)}
										/>
									{:else}
										<image class="dock-icon-img" icon-name={entry.iconName} pixel-size={cfg.iconSize} />
									{/if}
								{:else if entry.appId.startsWith('chrome-')}
									<box
										class="dock-fallback-globe"
										width-request={cfg.iconSize}
										height-request={cfg.iconSize}
										halign="center"
										valign="center"
									>
										<MatIcon name="public" size={Math.round(cfg.iconSize * 0.64)} center />
									</box>
								{:else}
									<MatIcon name="apps" size={Math.round(cfg.iconSize * 0.65)} />
								{/if}

								{#if entry.badgeCount > 0}
									<label
										type="overlay"
										class="shell-badge dock-count-badge shell-num"
										halign="end"
										valign="start"
										can-target={false}
									>
										{entry.badgeCount > 99 ? '99+' : String(entry.badgeCount)}
									</label>
								{:else if entry.urgent}
									<box
										type="overlay"
										class="shell-badge dock-urgent-badge"
										halign="end"
										valign="start"
										can-target={false}
									/>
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
									<progressbar
										type="overlay"
										class="dock-progress-bar"
										fraction={entry.progress}
										halign="fill"
										valign="end"
										can-target={false}
									/>
								{/if}
							</overlay>
						</box>
					</fixed>
				</overlay>

				{#if cfg.position === 'bottom'}
					<box class="dock-dots horizontal" halign="center">
						{#if entry.runningCount > 0}
							<box class="shell-indicator-dot dock-dot" class:focused={entry.focused} />
						{/if}
					</box>
				{:else if cfg.position === 'left'}
					<box class="dock-dots vertical" valign="center">
						{#if entry.runningCount > 0}
							<box class="shell-indicator-dot dock-dot" class:focused={entry.focused} />
						{/if}
					</box>
				{/if}
			</box>
		</button>
	</box>
{/snippet}

{#each monitorTargets as target (target.key)}
	{@const wantShow = shouldShowDock(target.key, target.connector)}
	{@const isMounted = Boolean(mountedByMonitor[target.key])}
	{@const isRevealerOpen = Boolean(revealOpenByMonitor[target.key])}
	{@const pinnedCount = dockStore.pinnedSlots.length}
	{@const showSep =
		cfg.showSeparator && pinnedCount > 0 && dockStore.runningOnlyEntries.length > 0}
	{@const viewportCrossSize = cfg.iconSize + 114 + cfg.margin}
	{@const floatingLabelText = getFloatingLabelText(target.key)}
	{@const dockNeedsOverlay =
		isOutputFullscreen(target.connector) &&
		(dockStore.forceReveal ||
			Boolean(focusedByMonitor[target.key]) ||
			Boolean(menuOpenByMonitor[target.key]) ||
			Boolean(stackOpenByMonitor[target.key]) ||
			Boolean(openFolderByMonitor[target.key]))}

	<!-- Edge Dwell Trigger Hotspot (active whenever dock revealer is closed in dodge-windows / auto-hide) -->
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
				onpointerenter={() => scheduleHotspotDwell(target.key)}
				onpointermove={() => scheduleHotspotDwell(target.key)}
				onpointerleave={() => cancelHotspotDwell(target.key)}
				{@attach attachHotspotDrop(target.key)}
				{@attach attachEdgeHotspotSwipe(target.key)}
			/>
		</window>
	{/if}

	{#if isMounted && (dockStore.entries.length > 0 || dockStore.pinnedSlots.length > 0)}
		<window
			class="shell-dock-window dock-pos-{cfg.position}"
			class:tablet-mode={isTabletMode}
			class:vertical={isVertical}
			namespace="shell-dock"
			layer={dockNeedsOverlay ? 'overlay' : 'top'}
			anchor={cfg.position}
			exclusive-edge={cfg.position}
			exclusivity={cfg.visibility === 'always' ? Math.max(40, cfg.iconSize + 12) + cfg.margin : 'normal'}
			keymode="on-demand"
			layer-margin-top={0}
			layer-margin-bottom={0}
			layer-margin-left={0}
			layer-margin-right={0}
			monitor={target.monitor}
			decorated={false}
			onpointermove={(e) => handleWindowPointerMove(target.key, e.offsetX, e.offsetY)}
			onpointerleave={() => handleWindowPointerLeave(target.key)}
			onkeydown={(e) => handleWindowKeyDown(target.key, e)}
			{@attach attachDockWindow(target.key)}
		>
			<!-- Fixed cross-axis viewport prevents Wayland surface resize jitter while <revealer> glides -->
			<box
				class="dock-viewport"
				height-request={isVertical ? undefined : viewportCrossSize}
				width-request={isVertical ? viewportCrossSize : undefined}
				halign={cfg.position === 'left' ? 'start' : cfg.position === 'right' ? 'end' : 'center'}
				valign={cfg.position === 'bottom' ? 'end' : 'center'}
			>
				<revealer
					class="dock-revealer"
					transition-type={revealTransitionType}
					transition-duration={scaleDuration(isRevealerOpen ? 200 : 170)}
					reveal-child={isRevealerOpen}
					halign={cfg.position === 'left' ? 'start' : cfg.position === 'right' ? 'end' : 'center'}
					valign={cfg.position === 'bottom' ? 'end' : 'center'}
				>
					<overlay class="dock-stage-overlay" overflow="visible" halign="center" valign="center">
					<box
						onpointerenter={(e) => handleDockPointerEnter(target.key, e.offsetX, e.offsetY)}
						onpointermove={(e) => handleDockPointerMove(target.key, e.offsetX, e.offsetY)}
						onpointerleave={() => handleDockPointerLeave(target.key)}
						onfocus={() => handleDockFocusEnter(target.key)}
						onblur={() => handleDockFocusLeave(target.key)}
						{@attach attachDockPresence(target.key)}
						{@attach attachStageDrop(target.key)}
						class="dock-stage dock-pos-{cfg.position}"
						halign="center"
						valign="center"
					>
						<box
							{@attach attachRoving(target.key, isVertical)}
							{@attach attachDockShelf(target.key)}
							class="shell-surface-chrome shell-dock-surface blur-target blur-r-18 dock-pos-{cfg.position}"
							margin-bottom={cfg.position === 'bottom' ? cfg.margin : 0}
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
								<box
									class="dock-pinned-list"
									class:is-dragging={dragKey !== null}
									orientation={isVertical ? 'vertical' : 'horizontal'}
									spacing={DOCK_DEFAULT_GAP_PX}
									halign="center"
									valign="center"
								>
									{#each dockStore.pinnedSlots as slot, i (slot.key)}
										{@const isDragged = dragKey === slot.key}
										<box
											class="dock-pinned-slot"
											class:dragging={isDragged}
											class:unpin-hint={isDragged && Boolean(dragSnap?.unpinHint)}
											halign="fill"
											valign="fill"
										>
											{#if slot.kind === 'app'}
												{@render renderDockItem(slot.entry, target.key, i)}
											{:else}
												<DockAppFolderItem
													folder={slot}
													monKey={target.key}
													iconSize={cfg.iconSize}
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
																		const anchorSpec = computeAppFolderAnchor(target.key, slot.id, btn);
																		folderAnchorByMonitor = {
																			...folderAnchorByMonitor,
																			[target.key]: anchorSpec
																		};
																	}
																	return false;
																});
															}
														} else {
															itemButtonWidgets.delete(`${target.key}\0${slot.key}`);
														}
													}}
													onHoverEnter={() => handleFolderPointerEnter(target.key, slot.key)}
													onHoverLeave={() => handleFolderPointerLeave(target.key, slot.key)}
													onMenuOpenChange={(open) => {
														menuOpenByMonitor = { ...menuOpenByMonitor, [target.key]: open };
														if (!open) queueMicrotask(() => maybeClearStickyReveal(target.key));
													}}
													onToggleOpen={(fid, btn) => toggleAppFolder(target.key, fid, btn)}
													onOpenRename={(fid, btn) =>
														openAppFolder(target.key, fid, btn, { focusRename: true })}
													onOpenPicker={(fid, btn) =>
														openAppFolder(target.key, fid, btn, { openPicker: true })}
													onSpringOpen={(fid, btn) => {
														if (openFolderByMonitor[target.key] !== fid) {
															openAppFolder(target.key, fid, btn);
														}
													}}
													onUngroup={(fid) => {
														closeAppFolder(target.key);
														dockStore.ungroupFolder(fid);
													}}
													onDelete={(fid) => {
														closeAppFolder(target.key);
														dockStore.deleteFolder(fid);
													}}
												/>
											{/if}
										</box>
									{/each}
								</box>
							{/if}

							{#if showSep}
								<separator
									class="dock-separator"
									orientation={isVertical ? 'horizontal' : 'vertical'}
									accessible-role="separator"
								/>
							{/if}

							{#each dockStore.runningOnlyEntries as entry, j (entry.key)}
								{@const dragSnap = dndSnapshotByMonitor[target.key] ?? null}
								{@const isDragged = dragSnap?.activeKey === entry.key}
								<box
									class="dock-pinned-slot"
									class:dragging={isDragged}
									halign="fill"
									valign="fill"
								>
									{@render renderDockItem(entry, target.key, pinnedCount + j)}
								</box>
							{/each}

							<separator
								class="dock-separator"
								orientation={isVertical ? 'horizontal' : 'vertical'}
								accessible-role="separator"
							/>
							{#if cfg.showFolderStacks && cfg.folderStacks.length > 0}
								{@const recentsId = '__recents__'}
								{@const stackKey = `__stack__:${recentsId}`}
								<DockFolderStack
									monKey={target.key}
									folderPaths={cfg.folderStacks}
									iconSize={cfg.iconSize}
									position={cfg.position}
									isOpen={stackOpenByMonitor[target.key] === recentsId}
									badgeMode={cfg.recentsBadgeMode}
									attachButton={attachItemButton(target.key, stackKey)}
									attachVisual={attachMagneticVisual(target.key, stackKey)}
									onButtonReady={(btn) => {
										if (btn) {
											itemButtonWidgets.set(`${target.key}\0${stackKey}`, btn);
											const emitSoon = () => computeStackWindowAnchor(target.key, recentsId, btn);
											queueMicrotask(emitSoon);
											onFrame(btn, () => {
												emitSoon();
												return false;
											});
										}
									}}
									onDropStart={(info) => showDownloadPreviewStart(info)}
									onDropFeedback={(result) => showDownloadPreviewResult(result)}
									onHoverEnter={() => {
										computeStackWindowAnchor(target.key, recentsId);
										handleStackPointerEnter(target.key, recentsId, 0);
									}}
									onHoverLeave={() => handleStackPointerLeave(target.key, recentsId)}
									onOpenChange={(open, btn) => {
										if (open) {
											closeAppFolder(target.key);
											const anchorSpec = computeStackWindowAnchor(target.key, recentsId, btn);
											stackAnchorByMonitor = {
												...stackAnchorByMonitor,
												[target.key]: anchorSpec
											};
											stackOpenByMonitor = { ...stackOpenByMonitor, [target.key]: recentsId };
										} else if (stackOpenByMonitor[target.key] === recentsId) {
											stackOpenByMonitor = { ...stackOpenByMonitor, [target.key]: null };
											stackAnchorByMonitor = { ...stackAnchorByMonitor, [target.key]: null };
											queueMicrotask(() => maybeClearStickyReveal(target.key));
										}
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
										queueMicrotask(() => maybeClearStickyReveal(target.key));
									}}
								/>

								<button
									class="dock-item dock-trash-btn"
									class:active={stackOpenByMonitor[target.key] === '__trash__'}
									hexpand
									vexpand
									focusable
									aria-label={trashCount > 0 ? `Trash (${trashCount} items)` : 'Trash (empty)'}
									onclick={() => {
										const trashDir = getTrashFilesDir();
										if (!cfg.showTrashStack || !trashDir) {
											void openUriInAppScope('trash:///');
											return;
										}
										if (stackOpenByMonitor[target.key] === '__trash__') {
											stackOpenByMonitor = { ...stackOpenByMonitor, [target.key]: null };
											stackAnchorByMonitor = { ...stackAnchorByMonitor, [target.key]: null };
											queueMicrotask(() => maybeClearStickyReveal(target.key));
										} else {
											closeAppFolder(target.key);
											const anchorSpec = computeStackWindowAnchor(target.key, '__trash__');
											stackAnchorByMonitor = {
												...stackAnchorByMonitor,
												[target.key]: anchorSpec
											};
											stackOpenByMonitor = { ...stackOpenByMonitor, [target.key]: '__trash__' };
										}
									}}
									onpointerenter={() => handleTrashPointerEnter(target.key)}
									onpointerleave={() => handleTrashPointerLeave(target.key)}
									{@attach attachItemButton(target.key, '__trash__')}
									{@attach attachTrashDrop(target.key)}
									{@attach attachTrashMenu(target.key)}
								>
									<overlay halign="center" valign="center">
										<box
											class="dock-item-inner"
											orientation={isVertical ? 'horizontal' : 'vertical'}
											spacing={3}
											halign="center"
											valign="center"
										>
											{#if cfg.position === 'right'}
												<box class="dock-dots vertical" valign="center" />
											{/if}

											<overlay
												class="dock-icon-slot"
												overflow="visible"
												width-request={cfg.iconSize}
												height-request={cfg.iconSize}
												can-target={false}
												halign="center"
												valign="center"
											>
												<box
													width-request={cfg.iconSize}
													height-request={cfg.iconSize}
													can-target={false}
												/>
												<fixed
													type="overlay"
													class="dock-icon-fixed"
													overflow="visible"
													can-target={false}
													halign="fill"
													valign="fill"
												>
													<box
														class="dock-icon-visual"
														can-target={false}
														halign="center"
														valign="center"
														{@attach attachMagneticVisual(target.key, '__trash__')}
													>
														<image
															class="dock-icon-img"
															icon-name={trashCount > 0 ? 'user-trash-full' : 'user-trash'}
															pixel-size={cfg.iconSize}
														/>
													</box>
												</fixed>
											</overlay>

											{#if cfg.position === 'bottom'}
												<box class="dock-dots horizontal" halign="center" />
											{:else if cfg.position === 'left'}
												<box class="dock-dots vertical" valign="center" />
											{/if}
										</box>
									</overlay>
								</button>
							</box>
						</box>
					</box>
					<fixed
						type="overlay"
						class="dock-label-layer"
						can-target={false}
						overflow="visible"
						{@attach attachLabelLayer(target.key)}
					>
						{#if floatingLabelText}
							<box
								class="dock-floating-label"
								can-target={false}
								{@attach attachFloatingLabel(target.key)}
							>
								<label class="dock-label-text">{floatingLabelText}</label>
							</box>
						{/if}
					</fixed>
					</overlay>
				</revealer>
			</box>
		</window>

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
					position={cfg.position}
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
					onclose={() => {
						stackOpenByMonitor = { ...stackOpenByMonitor, [target.key]: null };
						stackAnchorByMonitor = { ...stackAnchorByMonitor, [target.key]: null };
						queueMicrotask(() => maybeClearStickyReveal(target.key));
					}}
				/>
			{/if}
		{/if}

		{#if openFolderByMonitor[target.key]}
			{@const activeFolderId = openFolderByMonitor[target.key]!}
			{@const activeFolder = dockStore.appFolders.find((f) => f.id === activeFolderId)}
			{@const folderAnchor = folderAnchorByMonitor[target.key]}
			{@const folderOpts = folderOpenOptsByMonitor[target.key]}
			{#if activeFolder}
				{#key activeFolder.id}
					<DockAppFolderWindow
						folder={activeFolder}
						allFolders={dockStore.appFolders}
						iconSize={cfg.iconSize}
						position={cfg.position}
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
						onNewWindow={(item) => {
							dockStore.launchApp(item.desktopId ?? item.appId);
						}}
						onLaunchAction={(item, actionId) => {
							dockStore.launchAppAction(item.desktopId ?? item.appId, actionId);
						}}
						onDropFilesOnApp={(item, payload) =>
							handleFolderAppDropFiles(target.key, item, payload)}
						onRename={(fid, name) => dockStore.renameFolder(fid, name)}
						onAddApp={(fid, appId) => dockStore.addAppToFolder(fid, appId, false)}
						onRemoveApp={(fid, appKey) => dockStore.removeAppFromFolder(fid, appKey)}
						onMoveOutToDock={(fid, appKey) => dockStore.moveAppOutOfFolderToDock(fid, appKey)}
						onMoveInside={(fid, appKey, targetIdx) =>
							dockStore.moveAppInsideFolder(fid, appKey, targetIdx)}
						onMoveBetweenFolders={(fromId, toId, appKey) =>
							dockStore.moveAppBetweenFolders(fromId, toId, appKey)}
						onclose={() => closeAppFolder(target.key)}
					/>
				{/key}
			{/if}
		{/if}
	{/if}
{/each}
