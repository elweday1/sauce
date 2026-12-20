<script module lang="ts">
	import type { Component } from 'svelte';

	/** Module-level caches of lazy-loaded tile & subpage components so opening/navigating never flashes or stalls. */
	const subpageComponentCache = new Map<string, Component<any>>();
	const tileComponentCache = new Map<string, Component<any>>();
	/** Cached user avatar path (`undefined` = unresolved, `null` = none found) to avoid sync filesystem/D-Bus probes on remount. */
	let cachedUserAvatarPath: string | null | undefined = undefined;
</script>

<script lang="ts">
	/* global AbortController, AbortSignal */
	/**
	 * Modular Control Center Panel (`src/modules/control-center/ControlCenterPanel.svelte`).
	 *
	 * - Responsive 8-column spring DnD grid (`createSortableGrid`, clamped to `Math.min(468, viewportWidth - 24)`).
	 * - Dynamic tile projection: renders each active tile submodule's `surfaces.tile` inside `<ShellBoundary>`.
	 * - TRUE LAZY SUBPAGE STACK: ONLY mounts the single active subpage (`{#if activeSubpage}`)
	 *   with `presentation="subpage"` and `onBack` — NEVER eagerly mounts N subpages across M monitors!
	 * - Keyboard & touch ergonomics: `Alt+Left`, `Backspace` (outside text entries), `Escape`
	 *   (pops subpage -> exits edit mode -> closes CC on root), and horizontal swipe-right-to-go-back!
	 * - Edit Mode with Drag & Resize, **Pin to Bar** toggle, Add Tile, Undo, and Reset.
	 */
	import { onDestroy, untrack } from 'svelte';
	import { call, getProp, t } from '#sys/dbus';
	import { env, paths } from '#sys/desktop';
	import { readText, stat } from '#sys/fs';
	import { announce, collectFocusableChildren } from '#ui/a11y';
	import { createSortableGrid, swipeToDismiss, swipeTracker } from '#ui/gestures';
	import { isReducedMotion, scaleDuration } from '#ui/motion';
	import {
		isFocusedEditable,
		isPointerInsideButton,
		isWidgetRtl,
		pickWidgetHasClass,
		ref,
		setup
	} from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext, PresentationMode } from '#host';
	import type { CompositorContract } from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import type { NotificationsContract } from './deps.types.ts';
	import {
		A11yQuickPanel,
		ContextMenu,
		contextMenuTrigger,
		ControlTile,
		CoverImage,
		formatUptime,
		getA11yStore,
		MatIcon,
		PopoverHeader,
		ShellBoundary,
		type ContextMenuApi,
		type ContextMenuItem,
		getSharedWmBusClient
	} from '#ui';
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

	function resolveCompositorName(comp: CompositorContract | null | undefined): string {
		if (!comp) return 'wayland';
		const raw = String((comp as { name?: string }).name || comp.id || '').trim();
		if (!raw) return 'wayland';
		const clean = raw.replace(/^compositor\./i, '');
		if (clean === 'wayland-generic') return 'wayland';
		return clean;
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
	const inputMode = $derived(
		activeCtx?.useOptional<InputModeContract>('input-mode') ?? ccGrid.inputMode
	);
	const notifications = $derived(
		activeCtx?.useOptional<NotificationsContract>('notifications') ?? ccGrid.notifications
	);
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

	async function existingAvatarFile(
		filePath: string | null | undefined,
		signal?: AbortSignal
	): Promise<string | null> {
		const trimmed = typeof filePath === 'string' ? filePath.trim() : '';
		if (!trimmed) return null;
		try {
			const info = await stat(trimmed, { signal });
			if (info?.kind === 'file') return trimmed;
		} catch {
			// ignore
		}
		return null;
	}

	// Resolve user profile photo once per session when panel becomes active (AccountsService D-Bus + standard Linux ~/.face paths)
	$effect(() => {
		if (!active) return;
		if (cachedUserAvatarPath !== undefined) {
			userAvatarPath = cachedUserAvatarPath;
			return;
		}
		let cancelled = false;
		const ac = new AbortController();

		void (async () => {
			const localCandidates = [
				homeDir ? `${homeDir}/.face` : '',
				homeDir ? `${homeDir}/.face.icon` : '',
				`/var/lib/AccountsService/icons/${username}`
			];
			for (const candidate of localCandidates) {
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
			// Fallback: query org.freedesktop.Accounts asynchronously for custom IconFile path
			try {
				const objPath = await call<string>(
					{
						bus: 'system',
						name: 'org.freedesktop.Accounts',
						path: '/org/freedesktop/Accounts',
						iface: 'org.freedesktop.Accounts'
					},
					'FindUserByName',
					[username],
					[t.str],
					AbortSignal.any([ac.signal, AbortSignal.timeout(1200)])
				);
				if (
					cancelled ||
					typeof objPath !== 'string' ||
					!objPath.startsWith('/org/freedesktop/Accounts/')
				) {
					return;
				}
				const iconPath = await getProp<unknown>(
					{
						bus: 'system',
						name: 'org.freedesktop.Accounts',
						path: objPath,
						iface: 'org.freedesktop.Accounts.User'
					},
					'IconFile',
					AbortSignal.any([ac.signal, AbortSignal.timeout(1200)])
				);
				if (cancelled) return;
				const valid = await existingAvatarFile(typeof iconPath === 'string' ? iconPath : '', ac.signal);
				if (cancelled) return;
				if (valid) {
					cachedUserAvatarPath = valid;
					userAvatarPath = valid;
				}
			} catch {
				// AccountsService unavailable or no custom avatar
			}
		})();

		return () => {
			cancelled = true;
			ac.abort();
		};
	});

	// Sync active state & initial subpage requested from IPC/caller (untracked store mutations prevent re-trigger on Back)
	$effect(() => {
		const isOpenNow = active;
		const requestedSub = subpage;
		untrack(() => {
			ccGrid.isOpen = isOpenNow;
			if (!isOpenNow) {
				ccGrid.resetSubpages();
				ccGrid.toggleEditMode(false);
				return;
			}
			if (requestedSub) {
				if (requestedSub === 'edit') {
					ccGrid.toggleEditMode(true);
				} else if (requestedSub === 'add') {
					ccGrid.openSubpage(ADD_SUBPAGE_ID);
				} else {
					ccGrid.openSubpage(requestedSub);
				}
			} else {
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

	// Read /proc/uptime asynchronously whenever panel becomes active (zero idle polling!)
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
			.catch(() => {
				// ignore non-Linux / test environment
			});
		return () => {
			cancelled = true;
		};
	});

	// Seed from module-level tile cache (persists across popover unmounts) + single-batch reactive update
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
			const id =
				typeof ev?.id === 'string'
					? ev.id
					: typeof ev?.moduleId === 'string'
						? ev.moduleId
						: '';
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

	onDestroy(() => {
		destroyed = true;
		tileCtxMenus.clear();
		tileWrapWidgets.clear();
	});

	function resolveHandle(id: string): ActiveModuleHandle | undefined {
		const c = activeCtx;
		if (!c) return ccGrid.resolveModuleHandle(id);
		return c.getChildModule(id) ?? c.getActiveModules().find((m) => m.id === id);
	}

	function getTileMeta(id: string): { label: string; icon: string; description: string } {
		const meta = resolveHandle(id)?.def.meta;
		if (meta) {
			return {
				label: meta.label,
				icon: meta.icon ?? 'widgets',
				description: meta.description ?? ''
			};
		}
		if (id === 'dnd') {
			return {
				label: 'Do Not Disturb',
				icon: 'do_not_disturb_on',
				description: 'Silence notification alerts and popups'
			};
		}
		if (id === 'display-profiles') {
			return {
				label: 'Displays',
				icon: 'desktop_windows',
				description: 'Resolution, refresh rate, scaling, and VRR'
			};
		}
		if (id === 'a11y') {
			return {
				label: 'Accessibility',
				icon: 'accessibility_new',
				description: 'Motion, contrast, text scaling, and assistive tools'
			};
		}
		return {
			label: id
				.split('-')
				.map((s) => (s ? s[0].toUpperCase() + s.slice(1) : ''))
				.join(' '),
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
			const loader = resolveHandle(id)?.surfaces?.card ?? resolveHandle(id)?.surfaces?.tile;
			if (!loader) continue;
			tileLoading.add(id);
			missing.push({ id, loader });
		}

		if (hasCachedHits) {
			loadedTiles = { ...currentLoaded, ...cachedHits };
		}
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
				if (comp) {
					batch[id] = comp;
					any = true;
				}
			}
			if (any && !destroyed) {
				loadedTiles = { ...untrack(() => loadedTiles), ...batch };
			}
		});
	});

	// Keep the outgoing subpage mounted briefly while `<stack>` slides back to `root`
	const SUBPAGE_TRANSITION_MS = 180;
	const reducedMotion = $derived(Boolean(a11yStore.current.reduceMotion) || isReducedMotion());
	const subpageTransitionMs = $derived(reducedMotion ? 0 : scaleDuration(SUBPAGE_TRANSITION_MS));
	let renderedSubpage = $state<string | null>(null);
	let subpageUnmountTimer: ReturnType<typeof setTimeout> | null = null;
	let subpageFocusTimer: ReturnType<typeof setTimeout> | null = null;
	let prevSubpageSnapshot: string | null = null;

	$effect(() => {
		const next = ccGrid.activeSubpage;
		const prev = prevSubpageSnapshot;
		prevSubpageSnapshot = next;
		const transitionMs = subpageTransitionMs;

		if (subpageUnmountTimer !== null) {
			clearTimeout(subpageUnmountTimer);
			subpageUnmountTimer = null;
		}
		if (subpageFocusTimer !== null) {
			clearTimeout(subpageFocusTimer);
			subpageFocusTimer = null;
		}

		subpageWrapWidget?.set_opacity?.(1);

		if (next !== null) {
			renderedSubpage = next;
		} else if (renderedSubpage !== null) {
			const delay = transitionMs > 0 ? transitionMs + 20 : 0;
			if (delay === 0) {
				renderedSubpage = null;
			} else {
				subpageUnmountTimer = setTimeout(() => {
					subpageUnmountTimer = null;
					if (ccGrid.activeSubpage === null) renderedSubpage = null;
				}, delay);
			}
		}

		if (prev !== next) {
			const focusDelay = next !== null ? 24 : Math.max(24, transitionMs + 10);
			subpageFocusTimer = setTimeout(() => {
				subpageFocusTimer = null;
				if (destroyed || !panelRoot) return;
				if (next !== null && subpageWrapWidget) {
					const target = collectFocusableChildren(subpageWrapWidget)[0];
					target?.grab_focus?.();
				} else if (next === null && rootBoxWidget) {
					const preferredTile =
						ccGrid.editMode && ccGrid.selectedId
							? tileWrapWidgets.get(ccGrid.selectedId)
							: null;
					const target =
						(preferredTile ? collectFocusableChildren(preferredTile)[0] : null) ??
						collectFocusableChildren(rootBoxWidget)[0];
					target?.grab_focus?.();
				}
			}, focusDelay);
		}

		return () => {
			if (subpageUnmountTimer !== null) {
				clearTimeout(subpageUnmountTimer);
				subpageUnmountTimer = null;
			}
			if (subpageFocusTimer !== null) {
				clearTimeout(subpageFocusTimer);
				subpageFocusTimer = null;
			}
		};
	});

	// TRUE LAZY SUBPAGE LOADER: tracks `renderedSubpage` so outgoing subpage stays mounted during slide-back
	let activeSubpageComp = $state.raw<Component<any> | null>(null);
	let subpageLoading = $state(false);
	let subpageError = $state<string | null>(null);
	let subpageLoadSeq = 0;

	$effect(() => {
		void reloadRev;
		const id = renderedSubpage;
		if (!id || id === ADD_SUBPAGE_ID) {
			activeSubpageComp = null;
			subpageLoading = false;
			subpageError = null;
			return;
		}
		const cached = subpageComponentCache.get(id);
		if (cached) {
			subpageLoadSeq += 1;
			activeSubpageComp = cached;
			subpageLoading = false;
			subpageError = null;
			return;
		}
		const handle = resolveHandle(id);
		const loader = handle?.surfaces?.detail ?? handle?.surfaces?.panel;
		if (!loader) {
			activeSubpageComp = null;
			subpageLoading = false;
			subpageError = id === 'a11y' ? null : `Module "${id}" does not provide a subpage panel.`;
			return;
		}
		const seq = ++subpageLoadSeq;
		subpageLoading = false;
		subpageError = null;
		activeSubpageComp = null;
		// Only show a loading indicator if an import genuinely takes > 220ms (never flash on local chunks)
		const loadDelayTimer = setTimeout(() => {
			if (seq === subpageLoadSeq && renderedSubpage === id && !activeSubpageComp && !subpageError) {
				subpageLoading = true;
			}
		}, 220);
		const loadTimeoutTimer = setTimeout(() => {
			if (seq === subpageLoadSeq && renderedSubpage === id && !activeSubpageComp && !subpageError) {
				subpageLoadSeq += 1;
				subpageError = `Timed out loading "${id}" subpage.`;
				subpageLoading = false;
			}
		}, 5000);

		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				clearTimeout(loadDelayTimer);
				clearTimeout(loadTimeoutTimer);
				if (destroyed || seq !== subpageLoadSeq || renderedSubpage !== id) return;
				const comp = mod?.default ?? mod;
				if (!comp) {
					subpageError = `Module "${id}" panel did not export a component.`;
				} else {
					subpageComponentCache.set(id, comp);
					activeSubpageComp = comp;
				}
				subpageLoading = false;
			})
			.catch((err) => {
				clearTimeout(loadDelayTimer);
				clearTimeout(loadTimeoutTimer);
				if (destroyed || seq !== subpageLoadSeq || renderedSubpage !== id) return;
				subpageError = err instanceof Error ? err.message : String(err);
				subpageLoading = false;
			});
		return () => {
			clearTimeout(loadDelayTimer);
			clearTimeout(loadTimeoutTimer);
		};
	});

	let panelRoot: any = null;
	let rootBoxWidget: any = null;
	let subpageWrapWidget: any = null;
	const tileCtxMenus = new Map<string, ContextMenuApi>();
	const tileWrapWidgets = new Map<string, any>();

	const attachRootBox = setup((widget: any) => {
		rootBoxWidget = widget;
		return () => {
			if (rootBoxWidget === widget) rootBoxWidget = null;
		};
	});

	const attachSubpageWrap = setup((widget: any) => {
		subpageWrapWidget = widget;
		return () => {
			if (subpageWrapWidget === widget) subpageWrapWidget = null;
		};
	});

	function attachTileWidget(id: string) {
		return setup((widget: any) => {
			tileWrapWidgets.set(id, widget);
			return () => {
				if (tileWrapWidgets.get(id) === widget) tileWrapWidgets.delete(id);
			};
		});
	}

	const attachToastSwipe = swipeToDismiss({
		direction: 'both',
		threshold: 64,
		enabled: () => ccGrid.lastToast !== null,
		onDismiss: () => ccGrid.dismissToast()
	});

	$effect(() => {
		const toast = ccGrid.lastToast;
		if (!toast || !panelRoot) return;
		announce(panelRoot, toast.title, 'medium');
	});

	const attachSwipeBack = swipeTracker({
		orientation: 'horizontal',
		allowMouseDrag: false,
		rtlAware: true,
		snapPoints: [0, 1],
		enabled: () => ccGrid.activeSubpage !== null,
		getInitialProgress: () => 0,
		onUpdate: (progress) => {
			const clamped = Math.max(0, Math.min(1, progress));
			subpageWrapWidget?.set_opacity?.(Math.max(0.35, 1 - clamped * 0.55));
		},
		onEnd: ({ to }) => {
			subpageWrapWidget?.set_opacity?.(1);
			if (to >= 0.5 && ccGrid.activeSubpage !== null) {
				handleBack();
			}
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

	// DnD & Fluid 2D Resize state
	let draggingId = $state<string | null>(null);
	let settlingDrag = $state(false);
	let resizingId = $state<string | null>(null);
	let activeResizeAxis = $state<'x' | 'y' | 'xy' | null>(null);
	let settlingResize = $state(false);
	let resizePreviewSpan = $state<number>(4);
	let resizePreviewRowSpan = $state<number>(1);

	function isPointerInsideResizeHandle(gridWidget: any, sx: number, sy: number): boolean {
		return pickWidgetHasClass(gridWidget, sx, sy, [
			'cc-resize-handle-zone',
			'cc-resize-pill',
			'cc-resize-bottom-zone',
			'cc-resize-pill-y',
			'cc-resize-corner-zone',
			'cc-resize-corner-grip'
		]);
	}

	function detectResizeAxis(gridWidget: any, sx: number, sy: number): 'x' | 'y' | 'xy' | null {
		if (pickWidgetHasClass(gridWidget, sx, sy, ['cc-resize-corner-zone', 'cc-resize-corner-grip'])) {
			return 'xy';
		}
		if (pickWidgetHasClass(gridWidget, sx, sy, ['cc-resize-bottom-zone', 'cc-resize-pill-y'])) {
			return 'y';
		}
		if (pickWidgetHasClass(gridWidget, sx, sy, ['cc-resize-handle-zone', 'cc-resize-pill'])) {
			return 'x';
		}
		return null;
	}

	function makeDndController(width: number) {
		return createSortableGrid<string>({
			cols: CC_GRID_COLS,
			fixedWidth: width,
			rowHeight: TILE_HEIGHT,
			colGap: 8,
			rowGap: ROW_GAP,
			resizeAxes: 'xy',
			resizeEdgeWidth: 26,
			resizeBottomHeight: 22,
			dropOutBoundsMargin: 14,
			enabled: () => ccGrid.editMode && ccGrid.activeSubpage === null,
			getItems: () => ccGrid.activeItems,
			getAllowedSpans: (id) => ccGrid.getAllowedSpans(id),
			getAllowedRowSpans: (id) => ccGrid.getAllowedRowSpans(id),
			getSelectedId: () => ccGrid.selectedId,
			isIgnoredTarget: isPointerInsideButton,
			isResizeHandle: isPointerInsideResizeHandle,
			isResizeHandleAxis: detectResizeAxis,
			onSelect: (id) => {
				ccGrid.selectedId = id === null ? null : ccGrid.selectedId === id ? null : id;
			},
			onDragStart: (id) => {
				ccGrid.selectedId = id;
				draggingId = id;
				settlingDrag = false;
			},
			onMoveCommit: (id, targetIdx) => {
				settlingDrag = true;
				ccGrid.moveToIndex(id, targetIdx);
			},
			onDragRelease: () => {
				settlingDrag = true;
			},
			onDragEnd: () => {
				draggingId = null;
				settlingDrag = false;
			},
			onResizeStart: (id, initialSpan) => {
				ccGrid.selectedId = id;
				resizingId = id;
				activeResizeAxis ??= 'x';
				settlingResize = false;
				resizePreviewSpan = initialSpan;
				const item = ccGrid.activeItems.find((i) => i.id === id);
				resizePreviewRowSpan = item?.rowSpan ?? 1;
			},
			onResizeStart2D: (id, initialSpan, initialRowSpan, axis) => {
				ccGrid.selectedId = id;
				resizingId = id;
				activeResizeAxis = axis;
				settlingResize = false;
				resizePreviewSpan = initialSpan;
				resizePreviewRowSpan = initialRowSpan;
			},
			onResizePreview: (_id, nextSpan) => {
				resizePreviewSpan = nextSpan;
			},
			onResizePreview2D: (_id, nextSpan, nextRowSpan) => {
				resizePreviewSpan = nextSpan;
				resizePreviewRowSpan = nextRowSpan;
			},
			onResizeCommit: (id, targetSpan) => {
				settlingResize = true;
				ccGrid.setSpan(id, targetSpan as CcTileSpan);
			},
			onResizeCommit2D: (id, targetSpan, targetRowSpan) => {
				settlingResize = true;
				ccGrid.setSpan2D(id, targetSpan as CcTileSpan, targetRowSpan as CcTileRowSpan);
			},
			onResizeRelease: () => {
				settlingResize = true;
			},
			onResizeEnd: () => {
				resizingId = null;
				activeResizeAxis = null;
				settlingResize = false;
			},
			onDelete: (id) => {
				ccGrid.removeTile(id);
			},
			onUndo: () => {
				ccGrid.undo();
			},
			onEscape: () => {
				if (ccGrid.selectedId) {
					ccGrid.selectedId = null;
				} else {
					ccGrid.toggleEditMode(false);
					resetDragState();
				}
			}
		});
	}

	const dnd = $derived(makeDndController(gridWidth));

	function resetDragState(): void {
		dnd.cancel();
		draggingId = null;
		settlingDrag = false;
		resizingId = null;
		activeResizeAxis = null;
		settlingResize = false;
	}

	$effect(() => {
		void ccGrid.activeItems;
		const editing = ccGrid.editMode;
		void ccGrid.activeSubpage;
		untrack(() => {
			dnd.sync();
			if (!editing) {
				ccGrid.selectedId = null;
				dnd.cancel();
				tileCtxMenus.clear();
			}
		});
	});

	const attachPanelRoot = ref((widget: any) => {
		panelRoot = widget;
	});

	// Keyboard Navigation (`Alt+Left` / RTL `Alt+Right`, `Backspace` outside entries, `Escape` stack pop)
	function handleKeyDownCapture(e: { key: string; altKey?: boolean; ctrlKey?: boolean }): boolean {
		if (e.key === 'Escape') {
			if (isFocusedEditable(panelRoot)) return false;
			if (ccGrid.activeSubpage !== null) {
				handleBack();
				return true;
			}
			if (ccGrid.editMode) {
				if (ccGrid.selectedId) {
					ccGrid.selectedId = null;
					return true;
				}
				ccGrid.toggleEditMode(false);
				resetDragState();
				return true;
			}
			handleClose();
			return true;
		}

		const backKey = isWidgetRtl(panelRoot) ? 'ArrowRight' : 'ArrowLeft';
		if (e.altKey && e.key === backKey && ccGrid.activeSubpage !== null) {
			handleBack();
			return true;
		}

		if (
			e.key === 'Backspace' &&
			ccGrid.activeSubpage !== null &&
			!isFocusedEditable(panelRoot)
		) {
			handleBack();
			return true;
		}

		if (e.ctrlKey && (e.key === 'z' || e.key === 'Z') && ccGrid.editMode) {
			if (ccGrid.undo()) {
				announce(panelRoot, 'Undid Control Center change', 'medium');
				return true;
			}
		}

		return false;
	}

	function buildEditTileMenu(id: string, currentSpan: number, currentRowSpan = 1): ContextMenuItem[] {
		const allowed = ccGrid.getAllowedSpans(id);
		const allowedRows = ccGrid.getAllowedRowSpans(id);
		const pinned = ccGrid.isPinnedToBar(id);
		const presetItems: ContextMenuItem[] = [];
		if (allowedRows.includes(2) && allowed.includes(2) && (id === 'audio' || id === 'audio-input' || id === 'displays' || id === 'brightness')) {
			presetItems.push({
				id: 'preset-vert-2x2',
				label: 'Vertical Slider (2×2)',
				icon: 'height',
				checked: currentSpan === 2 && currentRowSpan === 2,
				action: () => ccGrid.setSpan2D(id, 2, 2)
			});
		}
		if (id === 'media' && allowedRows.includes(2) && allowed.includes(4)) {
			presetItems.push({
				id: 'preset-media-4x2',
				label: 'Square Player (4×2)',
				icon: 'crop_square',
				checked: currentSpan === 4 && currentRowSpan === 2,
				action: () => ccGrid.setSpan2D(id, 4, 2)
			});
		}
		return [
			...presetItems,
			...(presetItems.length > 0 ? [{ id: 'sep-pre', label: '', separator: true }] : []),
			...allowed.map((sp) => ({
				id: `span-${sp}`,
				label: `Width: ${sp}/8`,
				icon: 'straighten',
				checked: currentSpan === sp,
				action: () => ccGrid.setSpan(id, sp)
			})),
			...(allowedRows.length > 1
				? [
						{ id: 'sep-row', label: '', separator: true },
						...allowedRows.map((rs) => ({
							id: `rspan-${rs}`,
							label: `Height: ${rs} row${rs > 1 ? 's' : ''}`,
							icon: 'unfold_more',
							checked: currentRowSpan === rs,
							action: () => ccGrid.setSpan2D(id, currentSpan, rs)
						}))
					]
				: []),
			{ id: 'sep-pin', label: '', separator: true },
			{
				id: 'pin-bar',
				label: pinned ? 'Unpin from Bar' : 'Pin to Bar',
				icon: 'push_pin',
				checked: pinned,
				action: () => ccGrid.togglePinToBar(id)
			},
			{ id: 'sep-rm', label: '', separator: true },
			{
				id: 'rm',
				label: 'Remove Tile',
				icon: 'delete',
				danger: true,
				action: () => ccGrid.removeTile(id)
			}
		];
	}
</script>

{#snippet renderTileBody(id: string, span: number, rowSpan = 1)}
	{@const handle = resolveHandle(id)}
	{@const meta = getTileMeta(id)}
	{@const TileComp = loadedTiles[id] ?? null}
	{@const hasPanel =
		Boolean(handle?.surfaces?.detail ?? handle?.surfaces?.panel) || id === 'a11y' || id === 'display-profiles' || id === 'dnd'}

	<ShellBoundary
		name={meta.label}
		variant="card"
		onerror={(err) => handle?.ctx?.reportFault?.(err, 'render')}
	>
		{#if ccGrid.editMode}
			<ControlTile
				{span}
				{rowSpan}
				icon={meta.icon}
				iconFilled={false}
				title={meta.label}
				shortTitle={meta.label}
				subtitle=""
				active={false}
				expanded={false}
				slider={null}
			/>
		{:else if id === 'dnd'}
			{@const dndOn = Boolean(notifications?.dnd)}
			<ControlTile
				{span}
				{rowSpan}
				icon="do_not_disturb_on"
				iconFilled={dndOn}
				title="Do Not Disturb"
				shortTitle="DND"
				subtitle={notifications ? (dndOn ? 'On' : 'Off') : 'Unavailable'}
				active={dndOn}
				expanded={ccGrid.activeSubpage === 'notifications'}
				tooltip={dndOn ? 'Do Not Disturb: On · Click to disable' : 'Enable Do Not Disturb'}
				actionTooltip={dndOn ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
				onAction={notifications ? () => void notifications.setDnd(!dndOn) : undefined}
				onExpand={() => ccGrid.openSubpage('notifications')}
			/>
		{:else if id === 'display-profiles'}
			{@const focusedOut = compositor?.focusedOutput ?? null}
			{@const displaySub = focusedOut
				? `${focusedOut.width}×${focusedOut.height} · ${Math.round(focusedOut.refreshHz)} Hz`
				: 'Resolution · Scale · VRR'}
			<ControlTile
				{span}
				{rowSpan}
				icon="desktop_windows"
				title="Displays"
				shortTitle="Displays"
				subtitle={displaySub}
				active={false}
				expanded={ccGrid.activeSubpage === 'displays'}
				tooltip={focusedOut
					? `${focusedOut.name}: ${focusedOut.width}×${focusedOut.height} @ ${Math.round(focusedOut.refreshHz)} Hz`
					: 'Display Resolution, Scale & VRR'}
				actionTooltip="Display Settings"
				onAction={() => ccGrid.openSubpage('displays')}
				onExpand={() => ccGrid.openSubpage('displays')}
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
					openDetail: (target?: string) => ccGrid.openSubpage(target || id),
					close: handleClose
				}}
				{span}
				{rowSpan}
				expanded={ccGrid.activeSubpage === id}
				editing={ccGrid.editMode}
				onOpenSubpage={(target?: string) => ccGrid.openSubpage(target || id)}
				onOpenPanel={(target?: string) => {
					if (target || hasPanel) ccGrid.openSubpage(target || id);
				}}
				onExpand={() => {
					if (hasPanel) ccGrid.openSubpage(id);
				}}
				onClose={handleClose}
				onclose={handleClose}
			/>
		{:else}
			<ControlTile
				{span}
				{rowSpan}
				icon={meta.icon}
				title={meta.label}
				shortTitle={meta.label}
				subtitle={hasPanel ? 'Settings' : ''}
				onExpand={hasPanel ? () => ccGrid.openSubpage(id) : undefined}
			/>
		{/if}
	</ShellBoundary>
{/snippet}

<box
	{@attach attachPanelRoot}
	{@attach attachSwipeBack}
	{@attach dnd.keyboard}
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
		<box {@attach attachRootBox} stack-name="root" orientation="vertical" spacing={10}>
		{#if ccGrid.editMode}
			{@const selectedItem = ccGrid.selectedId
				? ccGrid.activeItems.find((i) => i.id === ccGrid.selectedId)
				: null}
			<box class="cc-header-bar editing" hexpand spacing={10} valign="center">
				<box
					class="cc-user-avatar editing"
					width-request={40}
					height-request={40}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<MatIcon name="dashboard_customize" size={20} center class="cc-avatar-icon" />
				</box>
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title" hexpand ellipsize="end" width-chars={1}>
						Customize Layout
					</label>
					<label xalign={0} class="shell-pop-sub shell-num" hexpand ellipsize="end" width-chars={1}>
						{ccGrid.selectedId
							? `${getTileMeta(ccGrid.selectedId).label}${selectedItem ? ` · ${selectedItem.span}×${selectedItem.rowSpan ?? 1}` : ''} · Drag or pull edge`
							: 'Drag tiles · Pull edge or corner to resize'}
					</label>
				</box>
				<box spacing={6} valign="center" hexpand={false}>
					{#if ccGrid.canUndo}
						<button
							class="shell-icon-btn sm"
							width-request={34}
							height-request={34}
							valign="center"
							focusable
							aria-label="Undo layout change"
							tooltip="Undo (Ctrl+Z)"
							onclick={() => ccGrid.undo()}
						>
							<MatIcon name="undo" size={16} center />
						</button>
					{/if}
					{#if ccGrid.availableToAdd.length > 0}
						<button
							class="shell-icon-btn sm"
							width-request={34}
							height-request={34}
							valign="center"
							focusable
							aria-label="Add tile"
							tooltip="Add Tile"
							onclick={() => ccGrid.openSubpage(ADD_SUBPAGE_ID)}
						>
							<MatIcon name="add" size={17} center />
						</button>
					{/if}
					<button
						class="shell-icon-btn sm"
						width-request={34}
						height-request={34}
						valign="center"
						focusable
						aria-label="Reset Control Center layout"
						tooltip="Reset Default Layout"
						onclick={() => ccGrid.reset()}
					>
						<MatIcon name="restart_alt" size={16} center />
					</button>
					<button
						class="shell-icon-btn sm on cc-edit-done"
						width-request={34}
						height-request={34}
						valign="center"
						focusable
						aria-label="Done customizing Control Center"
						tooltip="Done Editing"
						onclick={() => {
							ccGrid.toggleEditMode(false);
							resetDragState();
						}}
					>
						<MatIcon name="check" size={16} center />
					</button>
				</box>
			</box>
		{:else}
			<box class="cc-header-bar" hexpand spacing={10} valign="center">
				{#if userAvatarPath}
					<box
						class="cc-user-avatar photo"
						width-request={40}
						height-request={40}
						overflow="hidden"
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<CoverImage
							file={userAvatarPath}
							width={38}
							height={38}
							radius={0}
							label={`${username} profile photo`}
						/>
					</box>
				{:else}
					<box
						class="cc-user-avatar fallback"
						width-request={40}
						height-request={40}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon name="account_circle" size={24} filled center class="cc-avatar-icon" />
					</box>
				{/if}
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title" hexpand ellipsize="end" width-chars={1}>
						{username}@{hostname}
					</label>
					<label xalign={0} class="shell-pop-sub shell-num" hexpand ellipsize="end" width-chars={1}>
						{headerSubtitle}
					</label>
				</box>
				<box spacing={6} valign="center" hexpand={false}>
					<button
						class="shell-icon-btn sm"
						valign="center"
						halign="center"
						width-request={34}
						height-request={34}
						focusable
						aria-label="Open Settings"
						tooltip="Settings (Mod+,)"
						onclick={() => {
							handleClose();
							activeCtx?.emit('host:settings-open', {});
						}}
					>
						<MatIcon name="settings" size={16} center />
					</button>
					<button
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
					<button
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
				</box>
			</box>
		{/if}

		{#if ccGrid.lastToast}
			{@const toast = ccGrid.lastToast}
			<box
				{@attach attachToastSwipe}
				class="shell-card compact cc-toast-banner"
				spacing={8}
				valign="center"
				hexpand
				accessible-role="status"
			>
				<MatIcon name="info" size={16} class="cc-avatar-icon" center />
				<label xalign={0} class="cc-toast-label" hexpand ellipsize="end" width-chars={1}>
					{toast.title}
				</label>
				{#if toast.canUndo && ccGrid.canUndo}
					<button
						class="shell-chip sm cc-toast-undo"
						valign="center"
						focusable
						aria-label={`Undo ${toast.title}`}
						onclick={() => ccGrid.undo()}
					>
						Undo
					</button>
				{/if}
				<button
					class="shell-icon-btn sm cc-toast-dismiss"
					width-request={26}
					height-request={26}
					valign="center"
					focusable
					aria-label="Dismiss notice"
					tooltip="Dismiss"
					onclick={() => ccGrid.dismissToast()}
				>
					<MatIcon name="close" size={13} center />
				</button>
			</box>
		{/if}

		<!-- Responsive 8-Column Spring DnD Grid -->
		<scrolledwindow
			class="cc-grid-scroll"
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			propagate-natural-height={true}
			max-content-height={gridMaxHeight}
			kinetic-scrolling={!ccGrid.editMode}
			vexpand
		>
		{#key gridWidth}
			<overlay vexpand valign="start">
				<box
					{@attach dnd.grid}
					class="cc-spring-grid"
					class:is-dragging={draggingId !== null}
					valign="start"
					halign="start"
				>
					{#each ccGrid.placed as item (item.id)}
						{@const meta = getTileMeta(item.id)}
						{@const isPinned = ccGrid.isPinnedToBar(item.id)}
						{@const rSpan = item.rowspan ?? item.rowSpan ?? 1}
						{@const tileH = rSpan * TILE_HEIGHT + (rSpan - 1) * ROW_GAP}
						{@const canResizeX = ccGrid.getAllowedSpans(item.id).length > 1}
						{@const canResizeY = ccGrid.getAllowedRowSpans(item.id).length > 1}
						{@const isSelected = ccGrid.editMode && ccGrid.selectedId === item.id}
						<box
							{@attach dnd.item(item.id)}
							{@attach attachTileWidget(item.id)}
							height-request={tileH}
							class="cc-tile-wrap"
							class:editing={ccGrid.editMode}
							class:compact={item.span === 1}
							class:selected={isSelected}
							class:dragging={draggingId === item.id}
							class:resizing={resizingId === item.id}
							orientation="vertical"
							spacing={0}
						>
							{#if ccGrid.editMode}
								<ContextMenu
									label={`${meta.label} tile options`}
									items={buildEditTileMenu(item.id, item.span, rSpan)}
									onbind={(api) => tileCtxMenus.set(item.id, api)}
								/>
							{/if}
							<overlay vexpand valign="fill" hexpand>
								<box
									class="cc-tile-content"
									orientation="vertical"
									vexpand
									valign="fill"
									hexpand
									can-target={!ccGrid.editMode}
								>
									{@render renderTileBody(item.id, item.span, rSpan)}
								</box>

								{#if ccGrid.editMode}
									<overlay
										type="overlay"
										class="cc-edit-overlay"
										vexpand
										valign="fill"
										hexpand
										cursor={draggingId === item.id ? 'grabbing' : 'grab'}
										tooltip="{meta.label} ({item.span}×{rSpan}) · Drag to move · Pull edge or corner to resize"
										{@attach contextMenuTrigger(() => tileCtxMenus.get(item.id))}
									>
										<box type="child" hexpand vexpand />

										<!-- Sleek frosted floating action capsule (Pin + Remove) -->
										<box
											type="overlay"
											class="cc-edit-capsule"
											class:has-pinned={isPinned}
											spacing={1}
											halign={item.span === 1 ? 'center' : 'end'}
											valign="start"
											margin-top={item.span === 1 ? 3 : 5}
											margin-end={item.span === 1 ? 0 : 7}
										>
											<button
												class="cc-edit-pin"
												class:pinned={isPinned}
												focusable
												aria-pressed={isPinned}
												aria-label={isPinned ? `Unpin ${meta.label} from bar` : `Pin ${meta.label} to bar`}
												tooltip={isPinned ? 'Unpin from Bar' : 'Pin to Bar'}
												onclick={() => {
													const nowPinned = ccGrid.togglePinToBar(item.id);
													announce(
														panelRoot,
														`${meta.label} ${nowPinned ? 'pinned to' : 'unpinned from'} bar`,
														'medium'
													);
												}}
											>
												<MatIcon name="push_pin" size={11} filled={isPinned} center />
											</button>
											{#if ccGrid.activeItems.length > 1}
												<button
													class="cc-edit-remove"
													focusable
													aria-label={`Remove ${meta.label} tile`}
													tooltip={`Remove ${meta.label}`}
													onclick={() => ccGrid.removeTile(item.id)}
												>
													<MatIcon name="close" size={11} center />
												</button>
											{/if}
										</box>

										{#if item.span >= 2 && (isSelected || resizingId === item.id)}
											<label
												type="overlay"
												class="cc-edit-size-badge shell-num"
												halign="start"
												valign="end"
												margin-start={8}
												margin-bottom={6}
											>
												{item.span}×{rSpan}
											</label>
										{/if}

										{#if canResizeX}
											<!-- Right-edge horizontal resize grip -->
											<box
												type="overlay"
												class="cc-resize-handle-zone"
												valign="fill"
												halign="end"
												margin-bottom={canResizeY ? 16 : 0}
												cursor="ew-resize"
												tooltip="Drag right edge to resize width ({item.span}×{rSpan})"
											>
												<box class="cc-resize-pill" hexpand valign="center" halign="end" />
											</box>
										{/if}

										{#if canResizeY && item.span >= 2}
											<!-- Bottom-edge vertical resize grip -->
											<box
												type="overlay"
												class="cc-resize-bottom-zone"
												valign="end"
												halign="fill"
												margin-end={16}
												cursor="ns-resize"
												tooltip="Drag bottom edge to resize height ({item.span}×{rSpan})"
											>
												<box class="cc-resize-pill-y" vexpand valign="end" halign="center" />
											</box>
										{/if}

										{#if canResizeY}
											<!-- Bottom-right 2D corner grip -->
											<box
												type="overlay"
												class="cc-resize-corner-zone"
												valign="end"
												halign="end"
												cursor="nwse-resize"
												tooltip="Drag corner to resize ({item.span}×{rSpan})"
											>
												<box class="cc-resize-corner-grip" halign="end" valign="end" />
											</box>
										{/if}
									</overlay>
								{/if}
							</overlay>
						</box>
					{/each}
				</box>

				<!-- Unclipped GPU-Transformed DnD Overlay -->
				<box type="overlay" can-target={false} {@attach dnd.overlay}>
					{#if (draggingId && !settlingDrag) || (resizingId && !settlingResize)}
						<box {@attach dnd.dropShadow} class="cc-drop-shadow" can-target={false} />
					{/if}

					{#if resizingId}
						{@const rMeta = getTileMeta(resizingId)}
						<box
							{@attach dnd.resizeGhost}
							class="cc-resize-ghost"
							class:axis-x={activeResizeAxis === 'x'}
							class:axis-y={activeResizeAxis === 'y'}
							class:axis-xy={activeResizeAxis === 'xy'}
							valign="fill"
							can-target={false}
						>
							<box hexpand vexpand spacing={8} halign="center" valign="center">
								<MatIcon name={rMeta.icon} size={18} class="cc-avatar-icon" />
								{#if resizePreviewSpan >= 2}
									<label class="shell-pop-title" ellipsize="end" width-chars={1}>
										{rMeta.label}
									</label>
								{/if}
								<label class="cc-resize-hud shell-num">{resizePreviewSpan}×{resizePreviewRowSpan}</label>
							</box>
						</box>
					{/if}

					{#if draggingId}
						{@const dragItem = ccGrid.activeItems.find((i) => i.id === draggingId)}
						<box
							{@attach dnd.floatingCard}
							class="cc-drag-overlay"
							class:settling={settlingDrag}
							orientation="vertical"
							can-target={false}
						>
							{#if dragItem}
								{@render renderTileBody(dragItem.id, dragItem.span, dragItem.rowSpan ?? 1)}
							{/if}
						</box>
					{/if}
				</box>
			</overlay>
		{/key}
		</scrolledwindow>
		</box>

		<!-- ==================== LAZY SUBPAGE STACK SLOT ==================== -->
		<box
			stack-name="subpage"
			{@attach attachSubpageWrap}
			class="cc-subpage-wrap"
			width-request={gridWidth}
			orientation="vertical"
			spacing={10}
			vexpand
		>
			{#if renderedSubpage === ADD_SUBPAGE_ID}
				<PopoverHeader
					title="Add Tile"
					subtitle="Choose an active module to restore to your grid"
					showBack={true}
					onback={handleBack}
				/>
				{#if ccGrid.availableToAdd.length === 0}
					<box
						class="shell-card compact cc-add-empty"
						orientation="vertical"
						spacing={8}
						halign="fill"
						valign="center"
						height-request={128}
					>
						<MatIcon name="check_circle" size={26} class="cc-avatar-icon" center />
						<label class="shell-pop-sub">All configured tiles are already on your grid.</label>
						<button class="shell-btn ghost sm" halign="center" focusable onclick={handleBack}>
							Back to Layout
						</button>
					</box>
				{:else}
					<scrolledwindow
						hscrollbar-policy="never"
						vscrollbar-policy="automatic"
						propagate-natural-height={true}
						max-content-height={Math.min(380, gridMaxHeight)}
					>
						<box class="shell-card compact cc-add-list" orientation="vertical" spacing={4}>
							{#each ccGrid.availableToAdd as availId (availId)}
								{@const aMeta = getTileMeta(availId)}
								{@const defSpan = ccGrid.getDefaultSpan(availId)}
								{@const defRowSpan = ccGrid.getDefaultRowSpan(availId)}
								<button
									class="shell-list-btn cc-add-row"
									focusable
									aria-label={`Add ${aMeta.label} tile`}
									onclick={() => {
										ccGrid.addTile(availId);
										handleBack();
									}}
								>
									<box hexpand spacing={10} valign="center">
										<box
											class="cc-icon-badge"
											width-request={34}
											height-request={34}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<MatIcon name={aMeta.icon} size={18} center class="cc-badge-icon" />
										</box>
										<box orientation="vertical" spacing={1} hexpand valign="center">
											<label xalign={0} class="shell-list-label" hexpand ellipsize="end" width-chars={1}>
												{aMeta.label}
											</label>
											{#if aMeta.description}
												<label xalign={0} class="shell-list-sub" hexpand ellipsize="end" width-chars={1}>
													{aMeta.description}
												</label>
											{/if}
										</box>
										<label class="shell-badge shell-num cc-add-span-badge">
											{defSpan}×{defRowSpan}
										</label>
										<MatIcon name="add_circle" size={18} class="cc-badge-icon" center />
									</box>
								</button>
							{/each}
						</box>
					</scrolledwindow>
				{/if}
			{:else if renderedSubpage !== null}
				{@const activeId = renderedSubpage}
				{@const subHandle = resolveHandle(activeId)}
				{@const subMeta = getTileMeta(activeId)}
				{#if subpageLoading}
					<PopoverHeader title={subMeta.label} showBack={true} onback={handleBack} />
					<box spacing={8} halign="center" valign="center" height-request={120}>
						<spinner spinning={true} />
						<label class="shell-pop-sub">Loading {subMeta.label}…</label>
					</box>
				{:else if activeSubpageComp}
					<ShellBoundary
						name={subMeta.label}
						variant="card"
						onBack={handleBack}
						onerror={(err) => {
							try {
								subHandle?.ctx?.reportFault?.(err, 'render');
							} catch {
								// Fault reporting must never destabilize Control Center
							}
						}}
					>
						{@const SubpageComp = activeSubpageComp}
						<SubpageComp
							ctx={activeCtx}
							config={subHandle?.config ?? {}}
							presentation="subpage"
							onBack={handleBack}
							onback={handleBack}
							onClose={handleClose}
							onclose={handleClose}
						/>
					</ShellBoundary>
				{:else if activeId === 'a11y'}
					<ShellBoundary name="Accessibility" variant="card">
						<A11yQuickPanel showHeader={true} showBack={true} {inputMode} onback={handleBack} />
					</ShellBoundary>
				{:else}
					<PopoverHeader title={subMeta.label} showBack={true} onback={handleBack} />
					<box class="shell-card compact" orientation="vertical" spacing={8}>
						<label xalign={0} class="shell-pop-sub" wrap max-width-chars={44}>
							{subpageError ?? `${subMeta.label} subpage is unavailable.`}
						</label>
						<button class="shell-btn ghost" halign="end" focusable onclick={handleBack}>
							Back
						</button>
					</box>
				{/if}
			{/if}
		</box>
	</stack>
</box>
