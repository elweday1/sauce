<script lang="ts">
	/**
	 * Multi-Edge Adaptive Shell Bar Surface (`src/modules/bar/BarSurface.svelte`).
	 *
	 * - Dynamic submodule projection via `ctx.getChildModule(id)` inside `<ShellBoundary>` (ZERO hardcoded switches).
	 * - Single shared lazy `SharedPopoverHost` per monitor (KDE Plasma 6 pattern).
	 * - Multi-edge placement (`top` | `bottom` | `left` | `right`).
	 * - Floating + KDE-style de-floating & adaptive opacity on maximized/tiled windows.
	 * - Auto-hide & dodge-windows with 150 ms edge dwell hysteresis (macOS pattern).
	 * - macOS active-monitor dimming (`.inactive-output` on unfocused outputs).
	 * - Configurable display notch cutout (`notchWidth`) splitting center into flanking zones.
	 * - Automatic narrow-screen / portrait overflow collapsing into a clean overflow popover.
	 * - Tablet-mode propagation, touch pull-down gestures (`barSwipeDown`), accessible `Ctrl+Alt+Tab`
	 *   focus shortcut (NO `<Control>q` shell-kill!), and Bar Edit Mode with Undo.
	 */
	import { untrack } from 'svelte';
	import {
		announce,
		animatePopover,
		collectFocusableChildren,
		createSortableList,
		getGI,
		isReducedMotion,
		MonitorQuery,
		rovingTabIndex,
		setup,
		shortcut,
		SignalScope,
		type SortableListController
	} from '#gtk';
	import type { ActiveModuleHandle, ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		ShellBoundary,
		UndoToast,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { barPopouts } from './bar-popouts.svelte.ts';
	import {
		barState,
		computeOverflowPartition,
		type BarPosition,
		type BarSection
	} from './bar-state.svelte.ts';
	import { registerBarFocusHandler } from './index.ts';
	import SharedPopoverHost from './SharedPopoverHost.svelte';

	interface MonitorEntry {
		monitor: any;
		key: string;
		connector: string | null;
		width: number;
		height: number;
		orientation: 'portrait' | 'landscape';
	}

	let {
		ctx = null
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
	} = $props();

	const activeCtx = $derived(ctx ?? barState.ctx);
	const cfg = $derived(barState.config);
	const compositor = $derived(barState.compositor);
	const inputMode = $derived(barState.inputMode);
	const isVertical = $derived(cfg.position === 'left' || cfg.position === 'right');
	const isTabletMode = $derived(Boolean(inputMode?.tabletMode));
	const configuredIdleUnmountMs = $derived.by(() => {
		const raw = activeCtx?.config as Record<string, unknown> | undefined;
		if (raw && ('idleUnmountMs' in raw || 'idle-unmount-ms' in raw)) {
			return cfg.idleUnmountMs;
		}
		return undefined;
	});

	const monitorQuery = new MonitorQuery();
	const monitorEntries = $derived.by<MonitorEntry[]>(() => {
		const snaps = monitorQuery.current;
		if (snaps.length === 0) {
			return [
				{
					monitor: null,
					key: 'default',
					connector: null,
					width: 1920,
					height: 1080,
					orientation: 'landscape'
				}
			];
		}
		return snaps.map((s, idx) => ({
			monitor: s.monitor,
			key: s.connector || s.edidKey || `monitor-${idx}`,
			connector: s.connector || null,
			width: s.width || 1920,
			height: s.height || 1080,
			orientation: s.orientation
		}));
	});

	// Propagate `.tablet-mode` globally across all active GTK4 toplevels
	$effect(() => {
		const active = isTabletMode;
		const Gtk = getGI('Gtk', '4.0');
		try {
			const toplevels = Gtk?.Window?.list_toplevels?.();
			if (toplevels && typeof toplevels.get_n_items === 'function') {
				const n = toplevels.get_n_items();
				for (let i = 0; i < n; i++) {
					const win = toplevels.get_item(i);
					if (!win) continue;
					if (active) win.add_css_class?.('tablet-mode');
					else win.remove_css_class?.('tablet-mode');
				}
			}
		} catch {
			// ignore headless tests
		}
	});

	// Per-monitor surface & pill anchor widget registries (plain Maps — non-reactive)
	const surfaceWidgets = new Map<string, any>();
	const pillAnchors = new Map<string, Map<string, any>>();
	const editMenus = new Map<string, ContextMenuApi>();
	const hiddenMenus = new Map<string, ContextMenuApi>();
	const editDndControllers = new Map<string, { sig: string; ctrl: SortableListController<string> }>();
	const unmountTimers = new Map<string, { id: number | ReturnType<typeof setTimeout>; isGlib: boolean }>();

	// Per-monitor auto-hide / dodge-windows reveal state & paired <revealer> lifecycle
	let revealedByMonitor = $state<Record<string, boolean>>({});
	let mountedByMonitor = $state<Record<string, boolean>>({});
	let revealerOpenByMonitor = $state<Record<string, boolean>>({});
	let overflowOpenByMonitor = $state<Record<string, boolean>>({});
	let focusedByMonitor = $state<Record<string, boolean>>({});
	let pillWidthsByMonitor = $state<Record<string, Record<string, number>>>({});
	let draggingEditIdBySection = $state<Record<string, string | null>>({});
	let selectedEditIdBySection = $state<Record<string, string | null>>({});

	const barRevealTransition = $derived<'slide-down' | 'slide-up' | 'slide-right' | 'slide-left'>(
		cfg.position === 'bottom'
			? 'slide-up'
			: cfg.position === 'left'
				? 'slide-right'
				: cfg.position === 'right'
					? 'slide-left'
					: 'slide-down'
	);

	function cancelUnmountTimer(monitorKey: string): void {
		const t = unmountTimers.get(monitorKey);
		if (!t) return;
		unmountTimers.delete(monitorKey);
		try {
			if (t.isGlib) getGI('GLib', '2.0')?.source_remove?.(t.id as number);
			else clearTimeout(t.id as ReturnType<typeof setTimeout>);
		} catch {
			// ignore
		}
	}

	function scheduleBarUnmount(monitorKey: string): void {
		cancelUnmountTimer(monitorKey);
		const delay = isReducedMotion() ? 0 : 230;
		const finish = () => {
			unmountTimers.delete(monitorKey);
			mountedByMonitor = { ...mountedByMonitor, [monitorKey]: false };
		};
		if (delay === 0) {
			finish();
			return;
		}
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, delay, () => {
				finish();
				return GLib.SOURCE_REMOVE ?? false;
			});
			unmountTimers.set(monitorKey, { id, isGlib: true });
		} else {
			const id = setTimeout(finish, delay);
			unmountTimers.set(monitorKey, { id, isGlib: false });
		}
	}

	// Drive paired <revealer> enter + exit lifecycle for auto-hide & dodge-windows modes
	$effect(() => {
		const barVis = barPopouts.barVisible;
		const always = cfg.visibility === 'always';
		for (const entry of monitorEntries) {
			const key = entry.key;
			const shouldShow = barVis && (always || isBarRevealed(key, entry.connector));
			untrack(() => {
				if (shouldShow) {
					cancelUnmountTimer(key);
					if (!mountedByMonitor[key]) {
						mountedByMonitor = { ...mountedByMonitor, [key]: true };
						if (always || isReducedMotion()) {
							revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
						} else {
							revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
							queueMicrotask(() => {
								if (barPopouts.barVisible && isBarRevealed(key, entry.connector)) {
									revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
								}
							});
						}
					} else if (!revealerOpenByMonitor[key]) {
						revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: true };
					}
				} else if (mountedByMonitor[key]) {
					if (revealerOpenByMonitor[key]) {
						revealerOpenByMonitor = { ...revealerOpenByMonitor, [key]: false };
					}
					scheduleBarUnmount(key);
				}
			});
		}
	});

	$effect(() => {
		return () => {
			for (const key of [...unmountTimers.keys()]) cancelUnmountTimer(key);
			for (const { ctrl } of editDndControllers.values()) ctrl.cancel();
			editDndControllers.clear();
		};
	});

	function getEditDnd(monitorKey: string, section: BarSection): SortableListController<string> {
		const dndKey = `${monitorKey}:${section}`;
		const sig = `${isVertical}:${cfg.height}:${cfg.spacing}`;
		const cached = editDndControllers.get(dndKey);
		if (cached && cached.sig === sig) return cached.ctrl;
		if (cached) cached.ctrl.cancel();

		const ctrl = createSortableList<string>({
			orientation: isVertical ? 'vertical' : 'horizontal',
			crossSize: Math.max(28, cfg.height - 6),
			itemSize: isVertical ? 32 : 76,
			getItemSize: (id) => {
				if (isVertical) return 34;
				const measured = pillWidthsByMonitor[monitorKey]?.[id];
				return Math.max(46, Math.round((measured ?? 68) + 28));
			},
			gap: Math.max(2, cfg.spacing),
			dragThreshold: 6,
			liftScale: 1.05,
			enabled: () => barState.editMode && barState.layout[section].length > 1,
			getItems: () => barState.layout[section],
			isIgnoredTarget: (listWidget, sx, sy) => {
				try {
					const Gtk = getGI('Gtk', '4.0');
					let cur = listWidget.pick?.(sx, sy, Gtk?.PickFlags?.DEFAULT ?? 0);
					while (cur && cur !== listWidget) {
						if (cur.has_css_class?.('bar-edit-more-btn')) return true;
						cur = cur.get_parent?.();
					}
				} catch {
					// ignore
				}
				return false;
			},
			getSelectedId: () => selectedEditIdBySection[dndKey] ?? null,
			onSelect: (id) => {
				selectedEditIdBySection = { ...selectedEditIdBySection, [dndKey]: id };
			},
			onDragStart: (id) => {
				draggingEditIdBySection = { ...draggingEditIdBySection, [dndKey]: id };
			},
			onMoveCommit: (id, targetIdx) => {
				barState.reorderInSection(section, id, targetIdx);
				const label = resolveHandle(id)?.def.meta?.label ?? id;
				announce(surfaceWidgets.get(monitorKey), `Moved ${label} to position ${targetIdx + 1}`, 'medium');
			},
			onDragEnd: () => {
				draggingEditIdBySection = { ...draggingEditIdBySection, [dndKey]: null };
			},
			onUndo: () => {
				barState.undo();
			},
			onEscape: () => {
				barState.toggleEditMode(false);
			}
		});
		editDndControllers.set(dndKey, { sig, ctrl });
		return ctrl;
	}

	function attachEditSlotKeys(monitorKey: string, id: string) {
		return setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			const Gdk = getGI('Gdk', '4.0');
			if (!Gtk?.EventControllerKey || !Gdk || !widget?.add_controller) return;
			const scope = new SignalScope();
			const ctrl = new Gtk.EventControllerKey();
			scope.connect(ctrl, 'key-pressed', (_c: any, keyval: number, _kc: number, state: number) => {
				if (!barState.editMode) return false;
				const hasAlt = Boolean(state & (Gdk.ModifierType?.ALT_MASK ?? 8));
				const hasShift = Boolean(state & (Gdk.ModifierType?.SHIFT_MASK ?? 1));
				if (!hasAlt && !hasShift) return false;
				const isRtl =
					Gtk.TextDirection?.RTL !== undefined &&
					widget.get_direction?.() === Gtk.TextDirection.RTL;
				let delta: -1 | 1 | 0 = 0;
				if (isVertical) {
					if (keyval === Gdk.KEY_Up) delta = -1;
					else if (keyval === Gdk.KEY_Down) delta = 1;
				} else {
					if (keyval === Gdk.KEY_Left) delta = isRtl ? 1 : -1;
					else if (keyval === Gdk.KEY_Right) delta = isRtl ? -1 : 1;
				}
				if (delta === 0) return false;
				if (barState.moveStep(id, delta)) {
					const label = resolveHandle(id)?.def.meta?.label ?? id;
					announce(
						surfaceWidgets.get(monitorKey),
						`Moved ${label} ${delta < 0 ? 'earlier' : 'later'}`,
						'medium'
					);
				}
				return true;
			});
			widget.add_controller(ctrl);
			scope.add(() => widget.remove_controller?.(ctrl));
			return () => scope.dispose();
		});
	}

	// Lazy pill component cache keyed by submodule ID
	let loadedPills = $state<Record<string, any>>({});
	const pillLoading = new Set<string>();
	const pillFailed = new Set<string>();

	function resolveHandle(id: string): ActiveModuleHandle | undefined {
		const c = activeCtx;
		if (!c) return undefined;
		return c.getChildModule(id) ?? c.getActiveModules().find((m) => m.id === id);
	}

	function ensurePillLoaded(id: string): void {
		if (loadedPills[id] || pillLoading.has(id) || pillFailed.has(id)) return;
		const handle = resolveHandle(id);
		const loader = handle?.surfaces?.pill;
		if (!loader) return;
		pillLoading.add(id);
		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				pillLoading.delete(id);
				const comp = mod?.default ?? mod;
				if (comp) {
					loadedPills = { ...loadedPills, [id]: comp };
				}
			})
			.catch((err) => {
				pillLoading.delete(id);
				pillFailed.add(id);
				console.error(`[shell:bar] Failed loading pill surface for "${id}":`, err);
			});
	}

	// Trigger lazy loading ONLY for submodule IDs currently present in the bar layout
	$effect(() => {
		void activeCtx;
		const allIds = [
			...barState.layout.start,
			...barState.layout.center,
			...barState.layout.end
		];
		for (const id of allIds) {
			ensurePillLoaded(id);
		}
	});

	function getAnchorFor(monitorKey: string, id: string): any {
		return pillAnchors.get(monitorKey)?.get(id) ?? null;
	}

	function measurePillWidth(monitorKey: string, id: string, widget: any): void {
		if (!widget) return;
		let w = 0;
		try {
			const allocW = Number(widget.get_allocated_width?.() ?? widget.get_width?.() ?? 0);
			if (Number.isFinite(allocW) && allocW > 4) w = allocW;
		} catch {
			// ignore
		}
		if (w <= 4 && typeof widget.get_preferred_size === 'function') {
			try {
				const pref = widget.get_preferred_size();
				const natW = Number(pref?.[1]?.width ?? pref?.[0]?.width ?? 0);
				if (Number.isFinite(natW) && natW > 4) w = natW;
			} catch {
				// ignore
			}
		}
		if (w <= 4) return;
		const rounded = Math.round(w);
		const curMap = pillWidthsByMonitor[monitorKey];
		const prev = curMap?.[id] ?? 0;
		if (Math.abs(prev - rounded) > 2) {
			pillWidthsByMonitor = {
				...pillWidthsByMonitor,
				[monitorKey]: { ...(curMap ?? {}), [id]: rounded }
			};
		}
	}

	const anchorAttachCache = new Map<string, ReturnType<typeof setup>>();

	function registerAnchor(monitorKey: string, id: string) {
		const cacheKey = `${monitorKey}\0${id}`;
		const existing = anchorAttachCache.get(cacheKey);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			let byId = pillAnchors.get(monitorKey);
			if (!byId) {
				byId = new Map();
				pillAnchors.set(monitorKey, byId);
			}
			byId.set(id, widget);

			const scope = new SignalScope();
			const scheduleMeasure = () => {
				scope.idle(() => {
					measurePillWidth(monitorKey, id, widget);
				});
			};

			if (typeof widget.connect === 'function') {
				scope.connect(widget, 'map', scheduleMeasure);
			}
			if (widget.get_mapped?.()) {
				scheduleMeasure();
			}

			return () => {
				scope.dispose();
				const cur = pillAnchors.get(monitorKey);
				if (cur && cur.get(id) === widget) {
					cur.delete(id);
					if (cur.size === 0) pillAnchors.delete(monitorKey);
				}
			};
		});
		anchorAttachCache.set(cacheKey, fn);
		return fn;
	}

	const hoverScrubCache = new Map<string, ReturnType<typeof setup>>();
	const surfaceAttachCache = new Map<string, ReturnType<typeof setup>>();
	const hotspotAttachCache = new Map<string, ReturnType<typeof setup>>();
	const presenceAttachCache = new Map<string, ReturnType<typeof setup>>();
	const swipeDownAttachCache = new Map<string, ReturnType<typeof setup>>();
	const barShortcutCache = new Map<string, ReturnType<typeof shortcut>>();
	const barRovingCache = new Map<string, ReturnType<typeof rovingTabIndex>>();
	const fallbackClickCache = new Map<string, ReturnType<typeof setup>>();
	const editMenuAttachCache = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	const attachOverflowPopoverAnim = animatePopover();

	function attachBarShortcut(monitorKey: string) {
		let fn = barShortcutCache.get(monitorKey);
		if (!fn) {
			fn = shortcut('<Control><Alt>Tab', () => focusBarSurface(monitorKey));
			barShortcutCache.set(monitorKey, fn);
		}
		return fn;
	}

	function attachBarRoving(monitorKey: string, vertical: boolean) {
		const key = `${monitorKey}:${vertical ? 'v' : 'h'}`;
		let fn = barRovingCache.get(key);
		if (!fn) {
			fn = rovingTabIndex({
				orientation: vertical ? 'vertical' : 'horizontal',
				wrap: true
			});
			barRovingCache.set(key, fn);
		}
		return fn;
	}

	function attachEditSlotMenu(menuKey: string) {
		let fn = editMenuAttachCache.get(menuKey);
		if (!fn) {
			fn = contextMenuTrigger(() => editMenus.get(menuKey));
			editMenuAttachCache.set(menuKey, fn);
		}
		return fn;
	}

	/**
	 * macOS menu-bar style hover-scrubbing: while a bar popover is open in `SharedPopoverHost`,
	 * sweeping the pointer over an adjacent pill that declares `surfaces.panel` switches the
	 * shared popover smoothly to that pill. Uses CAPTURE-phase motion on the bar surface so
	 * events are seen even while the popover's `autohide` GTK grab is active.
	 */
	function attachHoverScrub(monitorKey: string) {
		const existing = hoverScrubCache.get(monitorKey);
		if (existing) return existing;
		const fn = setup((surface: any) => {
			const Gtk = getGI('Gtk', '4.0');
			const GLib = getGI('GLib', '2.0');
			if (!Gtk?.EventControllerMotion || !surface?.add_controller) return;

			const scope = new SignalScope();
			const motion = new Gtk.EventControllerMotion();
			if (Gtk.PropagationPhase?.CAPTURE !== undefined) {
				motion.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			}

			let pendingId: string | null = null;
			let pendingAnchor: any = null;
			let scrubTimer: number | ReturnType<typeof setTimeout> | null = null;
			let scrubIsGlib = false;

			const cancelScrub = () => {
				pendingId = null;
				pendingAnchor = null;
				if (scrubTimer === null) return;
				try {
					if (scrubIsGlib) GLib?.source_remove?.(scrubTimer as number);
					else clearTimeout(scrubTimer as ReturnType<typeof setTimeout>);
				} catch {
					// ignore
				}
				scrubTimer = null;
				scrubIsGlib = false;
			};

			const commitScrub = () => {
				const id = pendingId;
				const anchor = pendingAnchor;
				scrubTimer = null;
				scrubIsGlib = false;
				pendingId = null;
				pendingAnchor = null;
				if (!id || barState.editMode || !barPopouts.hasAnyOpen(monitorKey)) return;
				if (barPopouts.activeByMonitor[monitorKey]?.popoutId === id) return;
				barPopouts.open(id, undefined, { monitorKey, anchorWidget: anchor });
			};

			scope.connect(motion, 'motion', (_c: any, x: number, y: number) => {
				if (barState.editMode || !barPopouts.hasAnyOpen(monitorKey)) {
					cancelScrub();
					return;
				}
				const anchors = pillAnchors.get(monitorKey);
				if (!anchors || anchors.size === 0) return;

				let hitId: string | null = null;
				let hitAnchor: any = null;
				for (const [id, anchor] of anchors) {
					if (!anchor?.get_mapped?.()) continue;
					try {
						const res = anchor.compute_bounds?.(surface);
						const ok = Array.isArray(res) ? Boolean(res[0]) : false;
						const rect = Array.isArray(res) ? res[1] : null;
						if (!ok || !rect) continue;
						const rx = Number(rect.origin?.x ?? 0);
						const ry = Number(rect.origin?.y ?? 0);
						const rw = Number(rect.size?.width ?? 0);
						const rh = Number(rect.size?.height ?? 0);
						if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) {
							hitId = id;
							hitAnchor = anchor;
							break;
						}
					} catch {
						// ignore detached widget
					}
				}

				if (!hitId || !hitAnchor) {
					cancelScrub();
					return;
				}

				const activeId = barPopouts.activeByMonitor[monitorKey]?.popoutId ?? null;
				if (hitId === activeId) {
					cancelScrub();
					return;
				}
				if (!resolveHandle(hitId)?.surfaces?.panel) {
					cancelScrub();
					return;
				}
				if (pendingId === hitId) return;

				cancelScrub();
				pendingId = hitId;
				pendingAnchor = hitAnchor;
				if (GLib?.timeout_add) {
					scrubIsGlib = true;
					scrubTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, 45, () => {
						commitScrub();
						return GLib.SOURCE_REMOVE ?? false;
					});
				} else {
					scrubIsGlib = false;
					scrubTimer = setTimeout(commitScrub, 45);
				}
			});

			scope.connect(motion, 'leave', cancelScrub);

			surface.add_controller(motion);
			scope.add(() => {
				cancelScrub();
				surface.remove_controller?.(motion);
			});
			return () => scope.dispose();
		});
		hoverScrubCache.set(monitorKey, fn);
		return fn;
	}

	let pendingFocusMonitorKey: string | null = null;
	let pendingFocusTimer: ReturnType<typeof setTimeout> | null = null;

	function registerSurface(monitorKey: string) {
		const existing = surfaceAttachCache.get(monitorKey);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			surfaceWidgets.set(monitorKey, widget);
			if (pendingFocusMonitorKey === monitorKey) {
				queueMicrotask(() => {
					if (focusBarSurface(monitorKey)) {
						pendingFocusMonitorKey = null;
					}
				});
			}
			return () => {
				if (surfaceWidgets.get(monitorKey) === widget) {
					surfaceWidgets.delete(monitorKey);
				}
			};
		});
		surfaceAttachCache.set(monitorKey, fn);
		return fn;
	}

	function computeAnchorString(pos: BarPosition): string {
		switch (pos) {
			case 'bottom':
				return 'bottom left right';
			case 'left':
				return 'left top bottom';
			case 'right':
				return 'right top bottom';
			case 'top':
			default:
				return 'top left right';
		}
	}

	function computeMargins(pos: BarPosition, floating: boolean, defloated: boolean, margin: number) {
		// When `defloatOnMaximize` is enabled on a floating bar, keep layer-shell window anchored flush
		// and animate the floating margins in CSS (`.floating-inset` <-> `.defloated`) at 180Hz!
		if (!floating || defloated || cfg.defloatOnMaximize) {
			return { top: 0, bottom: 0, left: 0, right: 0 };
		}
		if (pos === 'top') return { top: margin, bottom: 0, left: margin, right: margin };
		if (pos === 'bottom') return { top: 0, bottom: margin, left: margin, right: margin };
		if (pos === 'left') return { top: margin, bottom: margin, left: margin, right: 0 };
		return { top: margin, bottom: margin, left: 0, right: margin };
	}

	function isOutputMaximized(connector: string | null): boolean {
		if (!compositor || !cfg.defloatOnMaximize) return false;
		const target = connector ?? compositor.focusedOutput?.name ?? '';
		if (!target) return false;
		try {
			if (typeof compositor.hasMaximizedOn === 'function') {
				return Boolean(compositor.hasMaximizedOn(target));
			}
			return Boolean(compositor.hasMaximizedOrTiledOn(target));
		} catch {
			return false;
		}
	}

	function isOutputMaximizedOrTiled(connector: string | null, forDodge = false): boolean {
		if (!compositor) return false;
		if (!forDodge && !cfg.adaptiveOpacity) return false;
		const target = connector ?? compositor.focusedOutput?.name ?? '';
		if (!target) return false;
		try {
			return Boolean(compositor.hasMaximizedOrTiledOn(target));
		} catch {
			return false;
		}
	}

	function isOutputFocused(connector: string | null): boolean {
		if (!compositor?.focusedOutput || !connector) return true;
		return compositor.focusedOutput.name === connector;
	}

	function isBarRevealed(monitorKey: string, connector: string | null): boolean {
		if (cfg.visibility === 'always') return true;
		if (barState.editMode) return true;
		if (barPopouts.hasAnyOpen(monitorKey)) return true;
		if (overflowOpenByMonitor[monitorKey]) return true;
		if (focusedByMonitor[monitorKey]) return true;
		if (revealedByMonitor[monitorKey]) return true;
		if (cfg.visibility === 'dodge-windows') {
			return !isOutputMaximizedOrTiled(connector, true);
		}
		return false;
	}

	// Edge hysteresis hotspot attachment (macOS 150ms dwell + touch swipe-in gesture for hidden bars!)
	function attachEdgeHotspot(monitorKey: string) {
		const existing = hotspotAttachCache.get(monitorKey);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			const GLib = getGI('GLib', '2.0');
			if (!widget?.add_controller) return;

			const scope = new SignalScope();
			let dwellTimer: number | ReturnType<typeof setTimeout> | null = null;
			let isGlibTimer = false;

			const cancelDwell = () => {
				if (dwellTimer === null) return;
				try {
					if (isGlibTimer) GLib?.source_remove?.(dwellTimer as number);
					else clearTimeout(dwellTimer as ReturnType<typeof setTimeout>);
				} catch {
					// ignore
				}
				dwellTimer = null;
				isGlibTimer = false;
			};

			const revealBar = () => {
				revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
			};

			if (Gtk?.EventControllerMotion) {
				const ctrl = new Gtk.EventControllerMotion();
				scope.connect(ctrl, 'enter', () => {
					cancelDwell();
					const delay = Math.max(0, cfg.dwellMs);
					if (delay === 0) {
						revealBar();
						return;
					}
					if (GLib?.timeout_add) {
						isGlibTimer = true;
						dwellTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, delay, () => {
							dwellTimer = null;
							isGlibTimer = false;
							revealBar();
							return GLib.SOURCE_REMOVE ?? false;
						});
					} else {
						isGlibTimer = false;
						dwellTimer = setTimeout(() => {
							dwellTimer = null;
							revealBar();
						}, delay);
					}
				});

				scope.connect(ctrl, 'leave', () => {
					cancelDwell();
				});

				widget.add_controller(ctrl);
				scope.add(() => widget.remove_controller?.(ctrl));
			}

			// Touch swipe-down (or edge-inward swipe) gesture on the hidden-bar edge hotspot
			if (Gtk?.GestureDrag) {
				const drag = new Gtk.GestureDrag();
				drag.set_touch_only?.(true);
				let swiped = false;
				const checkSwipe = (dx: number, dy: number) => {
					if (swiped) return;
					const triggered =
						cfg.position === 'bottom'
							? dy <= -16 && Math.abs(dy) >= Math.abs(dx)
							: cfg.position === 'left'
								? dx >= 16 && dx >= Math.abs(dy)
								: cfg.position === 'right'
									? dx <= -16 && Math.abs(dx) >= Math.abs(dy)
									: dy >= 16 && dy >= Math.abs(dx);
					if (triggered) {
						swiped = true;
						cancelDwell();
						revealBar();
					}
				};
				scope.connect(drag, 'drag-begin', () => {
					swiped = false;
				});
				scope.connect(drag, 'drag-update', (_g: any, dx: number, dy: number) => {
					checkSwipe(dx, dy);
				});
				scope.connect(drag, 'drag-end', (_g: any, dx: number, dy: number) => {
					checkSwipe(dx, dy);
				});
				widget.add_controller(drag);
				scope.add(() => widget.remove_controller?.(drag));
			}

			scope.add(cancelDwell);
			return () => scope.dispose();
		});
		hotspotAttachCache.set(monitorKey, fn);
		return fn;
	}

	// Auto-hide pointer hover & keyboard focus tracker on the bar surface
	function attachBarPresence(monitorKey: string) {
		const existing = presenceAttachCache.get(monitorKey);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			const GLib = getGI('GLib', '2.0');
			if (!widget?.add_controller) return;

			const scope = new SignalScope();
			let leaveTimer: number | ReturnType<typeof setTimeout> | null = null;
			let isGlibTimer = false;

			const cancelLeave = () => {
				if (leaveTimer === null) return;
				try {
					if (isGlibTimer) GLib?.source_remove?.(leaveTimer as number);
					else clearTimeout(leaveTimer as ReturnType<typeof setTimeout>);
				} catch {
					// ignore
				}
				leaveTimer = null;
				isGlibTimer = false;
			};

			if (Gtk?.EventControllerMotion) {
				const motion = new Gtk.EventControllerMotion();
				scope.connect(motion, 'enter', () => {
					cancelLeave();
					if (cfg.visibility !== 'always' && !revealedByMonitor[monitorKey]) {
						revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
					}
				});
				scope.connect(motion, 'leave', () => {
					if (cfg.visibility === 'always') return;
					cancelLeave();
					const delay = Math.max(0, cfg.leaveDelayMs);
					const hideNow = () => {
						if (
							barPopouts.hasAnyOpen(monitorKey) ||
							overflowOpenByMonitor[monitorKey] ||
							barState.editMode ||
							focusedByMonitor[monitorKey]
						) {
							return;
						}
						revealedByMonitor = { ...revealedByMonitor, [monitorKey]: false };
					};
					if (delay === 0) {
						hideNow();
					} else if (GLib?.timeout_add) {
						isGlibTimer = true;
						leaveTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, delay, () => {
							leaveTimer = null;
							isGlibTimer = false;
							hideNow();
							return GLib.SOURCE_REMOVE ?? false;
						});
					} else {
						isGlibTimer = false;
						leaveTimer = setTimeout(() => {
							leaveTimer = null;
							hideNow();
						}, delay);
					}
				});
				widget.add_controller(motion);
				scope.add(() => widget.remove_controller?.(motion));
			}

			if (Gtk?.EventControllerFocus) {
				const focusCtrl = new Gtk.EventControllerFocus();
				scope.connect(focusCtrl, 'enter', () => {
					cancelLeave();
					focusedByMonitor = { ...focusedByMonitor, [monitorKey]: true };
				});
				scope.connect(focusCtrl, 'leave', () => {
					focusedByMonitor = { ...focusedByMonitor, [monitorKey]: false };
				});
				widget.add_controller(focusCtrl);
				scope.add(() => widget.remove_controller?.(focusCtrl));
			}

			scope.add(cancelLeave);
			return () => scope.dispose();
		});
		presenceAttachCache.set(monitorKey, fn);
		return fn;
	}

	// Touch swipe-down gesture from the top bar (start->notifications, center->dash, end->control-center; RTL-mirrored)
	function attachBarSwipeDown(monitorKey: string) {
		const existing = swipeDownAttachCache.get(monitorKey);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk?.GestureDrag || !widget?.add_controller) return;
			const scope = new SignalScope();
			const drag = new Gtk.GestureDrag();
			drag.set_touch_only?.(true);
			let startX = 0;

			scope.connect(drag, 'drag-begin', (_g: any, sx: number) => {
				startX = sx;
			});
			scope.connect(drag, 'drag-end', (_g: any, dx: number, dy: number) => {
				const trigger =
					cfg.position === 'bottom'
						? dy <= -28 && Math.abs(dy) > Math.abs(dx) * 1.2
						: dy >= 28 && dy > Math.abs(dx) * 1.2;
				if (!trigger) return;
				const width = Math.max(1, widget.get_width?.() ?? 1280);
				const rawRatio = startX / width;
				const isRtl =
					Gtk.TextDirection?.RTL !== undefined &&
					widget.get_direction?.() === Gtk.TextDirection.RTL;
				const ratio = isRtl ? 1 - rawRatio : rawRatio;
				if (ratio < 0.32) {
					barPopouts.open('notifications', undefined, { monitorKey });
				} else if (ratio > 0.68) {
					barPopouts.open('control-center', undefined, { monitorKey });
				} else {
					barPopouts.open('dash', undefined, { monitorKey });
				}
			});

			widget.add_controller(drag);
			scope.add(() => widget.remove_controller?.(drag));
			return () => scope.dispose();
		});
		swipeDownAttachCache.set(monitorKey, fn);
		return fn;
	}

	// Accessible Ctrl+Alt+Tab / `bar.focus` IPC focus jump onto the bar (NO Ctrl+Q shell-kill shortcut!)
	function focusBarSurface(monitorKey: string): boolean {
		barPopouts.showBar();
		if (cfg.visibility !== 'always') {
			revealedByMonitor = { ...revealedByMonitor, [monitorKey]: true };
		}
		const surface = surfaceWidgets.get(monitorKey);
		if (!surface) {
			pendingFocusMonitorKey = monitorKey;
			if (pendingFocusTimer) clearTimeout(pendingFocusTimer);
			pendingFocusTimer = setTimeout(() => {
				pendingFocusTimer = null;
				if (pendingFocusMonitorKey === monitorKey) {
					focusBarSurface(monitorKey);
					pendingFocusMonitorKey = null;
				}
			}, 120);
			return false;
		}
		const items = collectFocusableChildren(surface);
		const first = items[0];
		if (first) {
			first.grab_focus?.();
			announce(surface, 'Shell bar focused. Use arrow keys to navigate pills.', 'medium');
			return true;
		}
		return false;
	}

	function resolveFocusMonitorKey(preferred?: string): string | null {
		if (preferred) {
			const match = monitorEntries.find(
				(m) => m.key === preferred || m.connector === preferred
			);
			if (match) return match.key;
		}
		const targetFromPopouts = barPopouts.resolveTargetMonitor(preferred);
		if (targetFromPopouts) return targetFromPopouts;
		const focusedName = compositor?.focusedOutput?.name;
		if (focusedName) {
			const match = monitorEntries.find(
				(m) => m.connector === focusedName || m.key === focusedName
			);
			if (match) return match.key;
		}
		return monitorEntries[0]?.key ?? null;
	}

	$effect(() => {
		const unregisterFocus = registerBarFocusHandler((preferred) => {
			const targetKey = resolveFocusMonitorKey(preferred);
			if (!targetKey) return false;
			return focusBarSurface(targetKey);
		});
		return () => {
			unregisterFocus();
			if (pendingFocusTimer) {
				clearTimeout(pendingFocusTimer);
				pendingFocusTimer = null;
			}
		};
	});

	// Memoized fallback bubble-phase click for non-button pills that declare `surfaces.panel`
	function attachFallbackPanelClick(monitorKey: string, id: string) {
		const key = `${monitorKey}\0${id}`;
		const existing = fallbackClickCache.get(key);
		if (existing) return existing;
		const fn = setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk?.GestureClick || !widget?.add_controller) return;
			const scope = new SignalScope();
			const click = new Gtk.GestureClick({ button: 1 });
			scope.connect(click, 'released', () => {
				const handle = resolveHandle(id);
				if (!handle?.surfaces?.panel || barState.editMode || loadedPills[id]) return;
				barPopouts.toggle(id, undefined, { monitorKey, anchorWidget: widget });
			});
			widget.add_controller(click);
			scope.add(() => widget.remove_controller?.(click));
			return () => scope.dispose();
		});
		fallbackClickCache.set(key, fn);
		return fn;
	}

	function splitForNotch(centerIds: readonly string[]): { left: string[]; right: string[] } {
		if (cfg.centerLeft.length > 0 || cfg.centerRight.length > 0) {
			const leftSet = new Set(cfg.centerLeft);
			const rightSet = new Set(cfg.centerRight);
			const left: string[] = [];
			const right: string[] = [];
			const extra: string[] = [];
			for (const id of centerIds) {
				if (leftSet.has(id)) left.push(id);
				else if (rightSet.has(id)) right.push(id);
				else extra.push(id);
			}
			for (const id of extra) {
				if (left.length <= right.length) left.push(id);
				else right.push(id);
			}
			return { left, right };
		}
		const mid = Math.ceil(centerIds.length / 2);
		return {
			left: centerIds.slice(0, mid),
			right: centerIds.slice(mid)
		};
	}

	function buildEditMenuItems(
		id: string,
		section: BarSection,
		index: number,
		sectionLength: number
	): ContextMenuItem[] {
		const meta = resolveHandle(id)?.def.meta;
		const label = meta?.label ?? id;
		const prevIcon = isVertical ? 'arrow_upward' : 'arrow_back';
		const nextIcon = isVertical ? 'arrow_downward' : 'arrow_forward';
		const prevText = isVertical ? 'Move Up' : 'Move Left';
		const nextText = isVertical ? 'Move Down' : 'Move Right';
		return [
			{ id: 'hdr', label, section: true },
			{
				id: 'prev',
				label: prevText,
				icon: prevIcon,
				disabled: index <= 0,
				action: () => barState.moveStep(id, -1)
			},
			{
				id: 'next',
				label: nextText,
				icon: nextIcon,
				disabled: index >= sectionLength - 1,
				action: () => barState.moveStep(id, 1)
			},
			{ id: 'sep1', label: '', separator: true },
			{
				id: 'sec-start',
				label: isVertical ? 'Move to Top Section' : 'Move to Start Section',
				icon: 'align_horizontal_left',
				checked: section === 'start',
				action: () => barState.moveToSection(id, 'start')
			},
			{
				id: 'sec-center',
				label: 'Move to Center Section',
				icon: 'align_horizontal_center',
				checked: section === 'center',
				action: () => barState.moveToSection(id, 'center')
			},
			{
				id: 'sec-end',
				label: isVertical ? 'Move to Bottom Section' : 'Move to End Section',
				icon: 'align_horizontal_right',
				checked: section === 'end',
				action: () => barState.moveToSection(id, 'end')
			},
			{ id: 'sep2', label: '', separator: true },
			{
				id: 'hide',
				label: 'Hide Pill',
				icon: 'visibility_off',
				danger: true,
				action: () => barState.hideWidget(id)
			}
		];
	}
</script>

{#snippet renderPillSlot(
	id: string,
	section: BarSection,
	index: number,
	sectionLength: number,
	entry: MonitorEntry
)}
	{@const handle = resolveHandle(id)}
	{@const meta = handle?.def.meta}
	{@const label = meta?.label ?? id}
	{@const icon = meta?.icon ?? 'widgets'}
	{@const hasPanel = Boolean(handle?.surfaces?.panel)}
	{@const PillComp = loadedPills[id] ?? null}
	{@const isActive = barPopouts.activeByMonitor[entry.key]?.popoutId === id}
	{@const menuKey = `${entry.key}:${id}`}

	{#if barState.editMode}
		{@const dndKey = `${entry.key}:${section}`}
		{@const isDragging = draggingEditIdBySection[dndKey] === id}
		<box
			class="bar-edit-slot"
			class:dragging={isDragging}
			orientation={isVertical ? 'vertical' : 'horizontal'}
			spacing={3}
			halign="center"
			valign="center"
			focusable
			aria-label={`${label} (drag to reorder, Alt+Arrow keys to move, right-click for options)`}
			tooltip="Drag to reorder · Alt+Arrows to move · Right-click for options"
			{@attach attachEditSlotKeys(entry.key, id)}
			{@attach attachEditSlotMenu(menuKey)}
		>
			<ContextMenu
				label={`${label} layout options`}
				items={() => buildEditMenuItems(id, section, index, sectionLength)}
				onbind={(api) => editMenus.set(menuKey, api)}
			/>
			<MatIcon name="drag_indicator" size={14} class="bar-edit-grip" />

			<box can-target={false} valign="center" halign="center">
				<ShellBoundary name={label} variant="pill">
					{#if PillComp}
						<PillComp
							ctx={activeCtx}
							config={handle?.config ?? {}}
							moduleId={id}
							output={monitorEntries.length > 1 ? entry.connector : null}
							monitorConnector={entry.connector}
							monitorKey={entry.key}
							multiMonitor={monitorEntries.length > 1}
							orientation={isVertical ? 'vertical' : 'horizontal'}
							compact={isVertical || entry.orientation === 'portrait'}
							active={false}
						/>
					{:else}
						<box class="shell-pill bar-fallback-pill" spacing={5} valign="center">
							<MatIcon name={icon} size={15} />
							{#if !isVertical}
								<label>{label}</label>
							{/if}
						</box>
					{/if}
				</ShellBoundary>
			</box>

			<button
				class="shell-micro-btn bar-edit-more-btn"
				focusable
				aria-label={`${label} options`}
				tooltip={`${label} options (move section / hide)`}
				onclick={() => editMenus.get(menuKey)?.open()}
			>
				<MatIcon name="more_vert" size={14} />
			</button>
		</box>
	{:else if handle}
		<box
			class="bar-pill-slot"
			class:active={isActive}
			valign="center"
			halign="center"
			{@attach registerAnchor(entry.key, id)}
			{@attach attachFallbackPanelClick(entry.key, id)}
		>
			<ShellBoundary name={label} variant="pill">
				{#if PillComp}
					<PillComp
						ctx={activeCtx}
						config={handle.config ?? {}}
						moduleId={id}
						output={monitorEntries.length > 1 ? entry.connector : null}
						monitorConnector={entry.connector}
						monitorKey={entry.key}
						multiMonitor={monitorEntries.length > 1}
						orientation={isVertical ? 'vertical' : 'horizontal'}
						compact={isVertical || entry.orientation === 'portrait'}
						active={isActive}
						onOpenPanel={(subpage?: string) => {
							if (!hasPanel) return false;
							if (subpage !== undefined) {
								return barPopouts.open(id, subpage, {
									monitorKey: entry.key,
									anchorWidget: getAnchorFor(entry.key, id)
								});
							}
							barPopouts.toggle(id, undefined, {
								monitorKey: entry.key,
								anchorWidget: getAnchorFor(entry.key, id)
							});
							return true;
						}}
						onTogglePanel={(subpage?: string) => {
							if (!hasPanel) return false;
							return barPopouts.toggle(id, subpage, {
								monitorKey: entry.key,
								anchorWidget: getAnchorFor(entry.key, id)
							});
						}}
						onClosePanel={() => barPopouts.close(id, entry.key)}
						onclick={() => {
							if (hasPanel) {
								barPopouts.toggle(id, undefined, {
									monitorKey: entry.key,
									anchorWidget: getAnchorFor(entry.key, id)
								});
							}
						}}
					/>
				{:else}
					<button
						class="shell-pill bar-fallback-pill"
						class:active={isActive}
						focusable
						aria-label={label}
						aria-expanded={hasPanel ? isActive : undefined}
						tooltip={isActive ? undefined : label}
						onclick={() => {
							if (hasPanel) {
								barPopouts.toggle(id, undefined, {
									monitorKey: entry.key,
									anchorWidget: getAnchorFor(entry.key, id)
								});
							}
						}}
					>
						<box spacing={5} valign="center" halign="center">
							<MatIcon name={icon} size={16} class={isActive ? 'shell-primary-icon' : ''} />
							{#if !isVertical}
								<label>{label}</label>
							{/if}
						</box>
					</button>
				{/if}
			</ShellBoundary>
		</box>
	{/if}
{/snippet}

{#snippet renderSortableSection(ids: string[], section: BarSection, entry: MonitorEntry)}
	{#if barState.editMode && ids.length > 1}
		{@const dnd = getEditDnd(entry.key, section)}
		{@const dndKey = `${entry.key}:${section}`}
		{@const dragId = draggingEditIdBySection[dndKey] ?? null}
		{@const dragLabel = dragId ? (resolveHandle(dragId)?.def.meta?.label ?? dragId) : ''}
		{@const dragIcon = dragId ? (resolveHandle(dragId)?.def.meta?.icon ?? 'widgets') : 'widgets'}
		<overlay class="bar-edit-dnd-wrap" halign="center" valign="center">
			<box
				{@attach dnd.list}
				{@attach dnd.keyboard}
				class="bar-edit-dnd-list"
				class:is-dragging={dragId !== null}
				halign="center"
				valign="center"
			>
				{#each ids as id, idx (id)}
					<box {@attach dnd.item(id)} halign="fill" valign="fill">
						{@render renderPillSlot(id, section, idx, ids.length, entry)}
					</box>
				{/each}
			</box>
			<box type="overlay" {@attach dnd.overlay} can-target={false}>
				<box {@attach dnd.dropShadow} class="bar-edit-drop-shadow" can-target={false} />
				<box
					{@attach dnd.floatingCard}
					class="bar-edit-floating-card"
					spacing={5}
					valign="center"
					halign="center"
					can-target={false}
				>
					{#if dragId}
						<MatIcon name="drag_indicator" size={14} class="bar-edit-grip" />
						<MatIcon name={dragIcon} size={15} />
						{#if !isVertical}
							<label>{dragLabel}</label>
						{/if}
					{/if}
				</box>
			</box>
		</overlay>
	{:else}
		{#each ids as id, idx (id)}
			{@render renderPillSlot(id, section, idx, ids.length, entry)}
		{/each}
	{/if}
{/snippet}

{#each monitorEntries as entry (entry.key)}
	{@const hasMaxOrTiled = isOutputMaximizedOrTiled(entry.connector)}
	{@const hasMaximized = isOutputMaximized(entry.connector)}
	{@const defloated = !cfg.floating || (cfg.defloatOnMaximize && hasMaximized)}
	{@const adaptiveOpaque = cfg.adaptiveOpacity && hasMaxOrTiled}
	{@const inactiveOutput =
		monitorEntries.length > 1 && cfg.dimInactiveOutputs && !isOutputFocused(entry.connector)}
	{@const revealed = isBarRevealed(entry.key, entry.connector)}
	{@const isBarMounted = Boolean(
		mountedByMonitor[entry.key] ?? (barPopouts.barVisible && (cfg.visibility === 'always' || revealed))
	)}
	{@const isBarRevealerOpen = Boolean(
		revealerOpenByMonitor[entry.key] ?? (barPopouts.barVisible && (cfg.visibility === 'always' || revealed))
	)}
	{@const margins = computeMargins(cfg.position, cfg.floating, defloated, cfg.margin)}
	{@const anchorStr = computeAnchorString(cfg.position)}
	{@const partition = computeOverflowPartition(
		barState.layout,
		entry.width,
		entry.orientation,
		cfg.narrowThresholdPx,
		isVertical,
		pillWidthsByMonitor[entry.key],
		cfg.spacing,
		cfg.notchWidth
	)}
	{@const hasNotch = !isVertical && cfg.notchWidth > 0}
	{@const notchSplit = hasNotch ? splitForNotch(partition.visibleCenter) : null}

	<!-- Edge Dwell Trigger Hotspot (active ONLY when bar is hidden in auto-hide / dodge-windows mode) -->
	{#if barPopouts.barVisible && cfg.visibility !== 'always' && !revealed}
		<window
			class="bar-edge-hotspot no-blur"
			namespace="shell-bar-hotspot"
			layer="overlay"
			anchor={anchorStr}
			exclusivity="normal"
			keymode="none"
			decorated={false}
			monitor={entry.monitor}
		>
			<box
				class="bar-edge-hotspot-zone"
				hexpand={!isVertical}
				vexpand={isVertical}
				height-request={isVertical ? undefined : isTabletMode ? 12 : 4}
				width-request={isVertical ? (isTabletMode ? 12 : 4) : undefined}
				{@attach attachEdgeHotspot(entry.key)}
			/>
		</window>
	{/if}

	{#if isBarMounted}
		<window
			class="shell-bar-window bar-pos-{cfg.position}"
			class:tablet-mode={isTabletMode}
			class:vertical={isVertical}
			class:defloated
			class:blur-r-bar={!defloated}
			class:blur-r-0={defloated}
			class:inactive-output={inactiveOutput}
			namespace="shell-bar"
			layer={cfg.visibility === 'always' ? 'top' : 'overlay'}
			anchor={anchorStr}
			exclusive-edge={cfg.position}
			exclusivity={cfg.visibility === 'always' ? 'exclusive' : 'normal'}
			keymode="on-demand"
			layer-margin-top={margins.top}
			layer-margin-bottom={margins.bottom}
			layer-margin-left={margins.left}
			layer-margin-right={margins.right}
			monitor={entry.monitor}
			decorated={false}
			{@attach attachBarShortcut(entry.key)}
		>
			<revealer
				class="bar-revealer"
				transition-type={barRevealTransition}
				transition-duration={isReducedMotion() ? 0 : 210}
				reveal-child={isBarRevealerOpen}
			>
			<centerbox
				{@attach registerSurface(entry.key)}
				{@attach attachBarPresence(entry.key)}
				{@attach attachHoverScrub(entry.key)}
				{@attach attachBarSwipeDown(entry.key)}
				{@attach attachBarRoving(entry.key, isVertical)}
				class="shell-bar-surface blur-target bar-pos-{cfg.position}"
				class:vertical={isVertical}
				class:floating-inset={cfg.floating && cfg.defloatOnMaximize && !defloated}
				class:defloated
				class:blur-r-bar={!defloated}
				class:blur-r-0={defloated}
				class:adaptive-opaque={adaptiveOpaque}
				class:inactive-output={inactiveOutput}
				orientation={isVertical ? 'vertical' : 'horizontal'}
				hexpand={!isVertical}
				vexpand={isVertical}
				height-request={isVertical ? undefined : cfg.height}
				width-request={isVertical ? cfg.height : undefined}
				accessible-role="toolbar"
				aria-label="Desktop shell bar"
			>
				<!-- START SECTION -->
				<box
					type="start"
					class="bar-zone bar-zone-start"
					orientation={isVertical ? 'vertical' : 'horizontal'}
					spacing={cfg.spacing}
					valign="center"
					halign="center"
				>
					{@render renderSortableSection(partition.visibleStart, 'start', entry)}
				</box>

				<!-- CENTER SECTION (with optional Notch Safe-Area Cutout + Edit Controls) -->
				<box
					type="center"
					class="bar-zone bar-zone-center"
					orientation={isVertical ? 'vertical' : 'horizontal'}
					spacing={cfg.spacing}
					valign="center"
					halign="center"
				>
					{#if hasNotch && notchSplit}
						<box class="bar-notch-flank start" spacing={cfg.spacing} valign="center">
							{#each notchSplit.left as id, idx (id)}
								{@render renderPillSlot(id, 'center', idx, partition.visibleCenter.length, entry)}
							{/each}
						</box>
						<box
							class="bar-notch-cutout"
							width-request={cfg.notchWidth}
							height-request={1}
							can-target={false}
						/>
						<box class="bar-notch-flank end" spacing={cfg.spacing} valign="center">
							{#each notchSplit.right as id, idx (id)}
								{@render renderPillSlot(
									id,
									'center',
									notchSplit.left.length + idx,
									partition.visibleCenter.length,
									entry
								)}
							{/each}
						</box>
					{:else}
						{@render renderSortableSection(partition.visibleCenter, 'center', entry)}
					{/if}

					{#if barState.editMode}
						<box
							class="bar-edit-controls"
							orientation={isVertical ? 'vertical' : 'horizontal'}
							spacing={4}
							valign="center"
							halign="center"
						>
							{#if barState.layout.hidden.length > 0}
								<button
									class="shell-chip sm"
									focusable
									aria-label={`Restore hidden pills (${barState.layout.hidden.length})`}
									tooltip="Restore hidden bar pills"
									onclick={() => hiddenMenus.get(entry.key)?.open()}
								>
									<box spacing={3} valign="center">
										<MatIcon name="add" size={13} />
										<label>{barState.layout.hidden.length}</label>
									</box>
									<ContextMenu
										label="Restore hidden pills"
										items={barState.layout.hidden.map((hid) => {
											const hMeta = resolveHandle(hid)?.def.meta;
											return {
												id: `show-${hid}`,
												label: `Show ${hMeta?.label ?? hid}`,
												icon: hMeta?.icon ?? 'widgets',
												action: () =>
													barState.showWidget(hid, hMeta?.defaultSection ?? 'end')
											};
										})}
										onbind={(api) => hiddenMenus.set(entry.key, api)}
									/>
								</button>
							{/if}

							<button
								class="shell-icon-btn sm"
								focusable
								disabled={!barState.canUndo}
								aria-label="Undo bar layout change"
								tooltip="Undo bar change"
								onclick={() => barState.undo()}
							>
								<MatIcon name="undo" size={14} />
							</button>

							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Reset bar layout to defaults"
								tooltip="Reset bar layout"
								onclick={() => barState.reset()}
							>
								<MatIcon name="restart_alt" size={14} />
							</button>

							<button
								class="shell-chip sm on"
								focusable
								aria-label="Done customizing bar"
								tooltip="Finish bar customization"
								onclick={() => barState.toggleEditMode(false)}
							>
								Done
							</button>
						</box>
					{/if}
				</box>

				<!-- END SECTION (plus Narrow-Screen / Portrait Overflow Chevron) -->
				<box
					type="end"
					class="bar-zone bar-zone-end"
					orientation={isVertical ? 'vertical' : 'horizontal'}
					spacing={cfg.spacing}
					valign="center"
					halign="center"
				>
					{#if partition.overflowIds.length > 0}
						<menubutton
							class="shell-pill icon-only bar-overflow-btn"
							focusable
							aria-label={`Overflow bar widgets (${partition.overflowIds.length})`}
							tooltip={`${partition.overflowIds.length} collapsed widgets`}
						>
							<box spacing={3} valign="center" halign="center">
								<MatIcon name="expand_more" size={16} />
								<label class="shell-badge shell-num">{partition.overflowIds.length}</label>
							</box>

							<popover
								{@attach attachOverflowPopoverAnim}
								class="shell-popover bar-overflow-popover"
								position={cfg.position === 'bottom' ? 'top' : 'bottom'}
								has-arrow={false}
								onmap={() => {
									overflowOpenByMonitor = { ...overflowOpenByMonitor, [entry.key]: true };
								}}
								onclosed={() => {
									overflowOpenByMonitor = { ...overflowOpenByMonitor, [entry.key]: false };
								}}
							>
								<box orientation="vertical" spacing={6} width-request={240}>
									<label xalign={0} class="shell-section-label">MORE WIDGETS</label>
									{#if overflowOpenByMonitor[entry.key]}
										{#each partition.overflowIds as oid (oid)}
											{@const oHandle = resolveHandle(oid)}
											{@const oMeta = oHandle?.def.meta}
											{@const oLabel = oMeta?.label ?? oid}
											{@const oIcon = oMeta?.icon ?? 'widgets'}
											{@const oHasPanel = Boolean(oHandle?.surfaces?.panel)}
											<button
												class="shell-list-btn"
												focusable
												aria-label={oLabel}
												onclick={() => {
													overflowOpenByMonitor = {
														...overflowOpenByMonitor,
														[entry.key]: false
													};
													if (oHasPanel) {
														barPopouts.open(oid, undefined, { monitorKey: entry.key });
													}
												}}
											>
												<box hexpand spacing={8} valign="center">
													<MatIcon name={oIcon} size={16} class="shell-primary-icon" />
													<label hexpand xalign={0}>{oLabel}</label>
													{#if oHasPanel}
														<MatIcon name="chevron_right" size={15} class="shell-muted" />
													{/if}
												</box>
											</button>
										{/each}
									{/if}
								</box>
							</popover>
						</menubutton>
					{/if}

					{@render renderSortableSection(partition.visibleEnd, 'end', entry)}
				</box>
			</centerbox>
			</revealer>
		</window>

		<!-- Single Shared Layer-Shell Popout Host for this Monitor (zero Gtk.Popover / xdg_popup!) -->
		<SharedPopoverHost
			ctx={activeCtx}
			monitor={entry.monitor}
			monitorKey={entry.key}
			monitorConnector={entry.connector}
			monitorWidth={entry.width}
			monitorHeight={entry.height}
			barPosition={cfg.position}
			idleUnmountMs={configuredIdleUnmountMs}
			getHostWidget={() => surfaceWidgets.get(entry.key)}
			getAnchorWidget={(id) => getAnchorFor(entry.key, id)}
			getSectionForModule={(id) => barState.findSection(id)}
		/>
	{/if}
{/each}

{#if barState.editMode && barState.lastEditToast}
	<window
		class="bar-toast-window"
		namespace="shell-bar-toast"
		layer="overlay"
		anchor="bottom"
		exclusivity="normal"
		keymode="none"
		layer-margin-bottom={20}
		decorated={false}
	>
		<UndoToast
			id={barState.lastEditToast.id}
			title={barState.lastEditToast.title}
			level="info"
			onUndo={barState.canUndo ? () => barState.undo() : undefined}
			onDismiss={() => barState.dismissToast()}
		/>
	</window>
{/if}
