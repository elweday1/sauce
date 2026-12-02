<script module lang="ts">
	/** Module-level caches of lazy-loaded tile & subpage components so opening/navigating never flashes or stalls. */
	const subpageComponentCache = new Map<string, any>();
	const tileComponentCache = new Map<string, any>();
</script>

<script lang="ts">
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
	import { untrack } from 'svelte';
	import {
		announce,
		createSortableGrid,
		getGI,
		isReducedMotion,
		readFileTextAsync,
		setup,
		SignalScope,
		swipeTracker
	} from '#gtk';
	import type { ActiveModuleHandle, ModuleContext, PresentationMode } from '#host';
	import type { CompositorContract } from '#modules/niri/types';
	import type { InputModeContract } from '#modules/tablet-sensors/types';
	import type { NotificationsContract } from '#modules/notifications-daemon/types';
	import {
		A11yQuickPanel,
		ContextMenu,
		contextMenuTrigger,
		ControlTile,
		CoverImage,
		formatUptime,
		MatIcon,
		PopoverHeader,
		ShellBoundary,
		UndoToast,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		CC_GRID_COLS,
		ccGrid,
		computeResponsiveGridWidth,
		type CcTileSpan
	} from './cc-grid.svelte.ts';

	const ADD_SUBPAGE_ID = '__add__';
	const TILE_HEIGHT = 56;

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
		onClose?: () => void;
		onclose?: () => void;
		onBack?: () => void;
		onback?: () => void;
	} = $props();

	const activeCtx = $derived(ctx ?? ccGrid.ctx);
	const compositor = $derived(
		activeCtx?.useOptional<CompositorContract>('compositor') ?? ccGrid.compositor
	);
	const compositorName = $derived(resolveCompositorName(compositor));
	const inputMode = $derived(
		activeCtx?.useOptional<InputModeContract>('input-mode') ?? ccGrid.inputMode
	);
	const notifications = $derived(
		activeCtx?.useOptional<NotificationsContract>('notifications') ?? ccGrid.notifications
	);
	const gridWidth = $derived(computeResponsiveGridWidth(monitorWidth, ccGrid.config.maxWidth));

	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	const username = GLib?.get_user_name?.() ?? 'user';
	const hostname = GLib?.get_host_name?.() ?? 'wayland';
	const homeDir = GLib?.get_home_dir?.() ?? '';
	let uptimeMinutes = $state(0);
	let uptimeLoaded = $state(false);
	let userAvatarPath = $state<string | null>(null);
	const headerSubtitle = $derived(
		uptimeLoaded ? `${compositorName} · up ${formatUptime(uptimeMinutes)}` : compositorName
	);

	function existingAvatarFile(path: string | null | undefined): string | null {
		const trimmed = typeof path === 'string' ? path.trim() : '';
		if (!trimmed) return null;
		try {
			if (GLib?.file_test?.(trimmed, GLib.FileTest.IS_REGULAR)) return trimmed;
		} catch {
			// ignore
		}
		return null;
	}

	// Resolve user profile photo once on mount (AccountsService D-Bus + standard Linux ~/.face paths)
	$effect(() => {
		let cancelled = false;
		const localCandidates = [
			homeDir ? `${homeDir}/.face` : '',
			homeDir ? `${homeDir}/.face.icon` : '',
			`/var/lib/AccountsService/icons/${username}`
		];
		for (const candidate of localCandidates) {
			const found = existingAvatarFile(candidate);
			if (found) {
				userAvatarPath = found;
				return;
			}
		}
		// Fallback: query org.freedesktop.Accounts asynchronously for custom IconFile path
		if (Gio?.DBus?.system && GLib?.Variant) {
			try {
				const uid =
					typeof (globalThis as any).imports?.gi?.GLib?.get_uid === 'function'
						? (globalThis as any).imports.gi.GLib.get_uid()
						: null;
				const callAccounts = (userPath: string) => {
					Gio.DBus.system.call(
						'org.freedesktop.Accounts',
						userPath,
						'org.freedesktop.DBus.Properties',
						'Get',
						new GLib.Variant('(ss)', ['org.freedesktop.Accounts.User', 'IconFile']),
						null,
						Gio.DBusCallFlags.NONE,
						1200,
						null,
						(conn: any, res: any) => {
							if (cancelled) return;
							try {
								const reply = conn.call_finish(res);
								const inner = reply?.deepUnpack?.()?.[0];
								const iconPath =
									typeof inner === 'string'
										? inner
										: typeof inner?.deepUnpack === 'function'
											? String(inner.deepUnpack())
											: '';
								const valid = existingAvatarFile(iconPath);
								if (valid) userAvatarPath = valid;
							} catch {
								// AccountsService unavailable or no custom avatar
							}
						}
					);
				};
				if (uid !== null) {
					callAccounts(`/org/freedesktop/Accounts/User${uid}`);
				} else {
					Gio.DBus.system.call(
						'org.freedesktop.Accounts',
						'/org/freedesktop/Accounts',
						'org.freedesktop.Accounts',
						'FindUserByName',
						new GLib.Variant('(s)', [username]),
						null,
						Gio.DBusCallFlags.NONE,
						1200,
						null,
						(conn: any, res: any) => {
							if (cancelled) return;
							try {
								const reply = conn.call_finish(res);
								const objPath = String(reply?.deepUnpack?.()?.[0] ?? '');
								if (objPath.startsWith('/org/freedesktop/Accounts/')) {
									callAccounts(objPath);
								}
							} catch {
								// ignore
							}
						}
					);
				}
			} catch {
				// ignore
			}
		}
		return () => {
			cancelled = true;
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
		void readFileTextAsync('/proc/uptime')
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
	const initialTiles: Record<string, any> = {};
	for (const [k, v] of tileComponentCache) initialTiles[k] = v;
	let loadedTiles = $state<Record<string, any>>(initialTiles);
	const tileLoading = new Set<string>();
	const tileFailed = new Set<string>();

	function resolveHandle(id: string): ActiveModuleHandle | undefined {
		const c = activeCtx;
		if (!c) return ccGrid.resolveModuleHandle(id);
		return c.getChildModule(id) ?? c.getActiveModules().find((m) => m.id === id);
	}

	function getTileMeta(id: string): { label: string; icon: string } {
		const meta = resolveHandle(id)?.def.meta;
		if (meta) return { label: meta.label, icon: meta.icon ?? 'widgets' };
		if (id === 'dnd') return { label: 'Do Not Disturb', icon: 'do_not_disturb_on' };
		if (id === 'display-profiles') return { label: 'Displays', icon: 'desktop_windows' };
		if (id === 'a11y') return { label: 'Accessibility', icon: 'accessibility_new' };
		return {
			label: id
				.split('-')
				.map((s) => (s ? s[0].toUpperCase() + s.slice(1) : ''))
				.join(' '),
			icon: 'widgets'
		};
	}

	$effect(() => {
		void activeCtx;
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
			const loader = resolveHandle(id)?.surfaces?.tile;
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
			if (any) {
				loadedTiles = { ...untrack(() => loadedTiles), ...batch };
			}
		});
	});

	// TRUE LAZY SUBPAGE LOADER: loads ONLY the single active subpage, clearing when returning to root
	let activeSubpageComp = $state.raw<any>(null);
	let subpageLoading = $state(false);
	let subpageError = $state<string | null>(null);
	let subpageLoadSeq = 0;

	$effect(() => {
		const id = ccGrid.activeSubpage;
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
		const loader = handle?.surfaces?.panel;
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
			if (seq === subpageLoadSeq && ccGrid.activeSubpage === id && !activeSubpageComp && !subpageError) {
				subpageLoading = true;
			}
		}, 220);

		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				clearTimeout(loadDelayTimer);
				if (seq !== subpageLoadSeq || ccGrid.activeSubpage !== id) return;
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
				if (seq !== subpageLoadSeq || ccGrid.activeSubpage !== id) return;
				subpageError = err instanceof Error ? err.message : String(err);
				subpageLoading = false;
			});
		return () => clearTimeout(loadDelayTimer);
	});

	let panelRoot: any = null;
	let subpageWrapWidget: any = null;
	const tileCtxMenus = new Map<string, ContextMenuApi>();

	// Keep the outgoing subpage mounted briefly while `<stack>` slides back to `root`
	let renderedSubpage = $state<string | null>(null);
	let subpageUnmountTimer: ReturnType<typeof setTimeout> | null = null;

	$effect(() => {
		const next = ccGrid.activeSubpage;
		if (subpageUnmountTimer !== null) {
			clearTimeout(subpageUnmountTimer);
			subpageUnmountTimer = null;
		}
		if (next !== null) {
			renderedSubpage = next;
		} else if (renderedSubpage !== null) {
			const delay = isReducedMotion() ? 0 : 220;
			if (delay === 0) {
				renderedSubpage = null;
			} else {
				subpageUnmountTimer = setTimeout(() => {
					subpageUnmountTimer = null;
					if (ccGrid.activeSubpage === null) renderedSubpage = null;
				}, delay);
			}
		}
		return () => {
			if (subpageUnmountTimer !== null) {
				clearTimeout(subpageUnmountTimer);
				subpageUnmountTimer = null;
			}
		};
	});

	const attachSubpageWrap = setup((widget: any) => {
		subpageWrapWidget = widget;
		return () => {
			if (subpageWrapWidget === widget) subpageWrapWidget = null;
		};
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
		else activeCtx?.emit('bar:close-panel', { id: 'control-center' });
	}

	function handleBack(): void {
		if (ccGrid.popSubpage()) {
			announce(panelRoot, 'Returned to Control Center', 'medium');
			return;
		}
		(onBack ?? onback ?? handleClose)();
	}

	// DnD & Fluid Resize state
	let draggingId = $state<string | null>(null);
	let settlingDrag = $state(false);
	let resizingId = $state<string | null>(null);
	let settlingResize = $state(false);
	let resizePreviewSpan = $state<number>(4);

	function isPointerInsideButton(gridWidget: any, sx: number, sy: number): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk || !gridWidget?.pick) return false;
		try {
			let cur = gridWidget.pick(sx, sy, Gtk.PickFlags.DEFAULT);
			while (cur && cur !== gridWidget) {
				if (cur instanceof Gtk.Button) return true;
				cur = cur.get_parent?.();
			}
		} catch {
			// ignore
		}
		return false;
	}

	function isPointerInsideResizeHandle(gridWidget: any, sx: number, sy: number): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk || !gridWidget?.pick) return false;
		try {
			let cur = gridWidget.pick(sx, sy, Gtk.PickFlags.DEFAULT);
			while (cur && cur !== gridWidget) {
				if (
					cur.has_css_class?.('cc-resize-handle-zone') ||
					cur.has_css_class?.('cc-resize-pill')
				) {
					return true;
				}
				cur = cur.get_parent?.();
			}
		} catch {
			// ignore
		}
		return false;
	}

	function makeDndController(width: number) {
		return createSortableGrid<string>({
			cols: CC_GRID_COLS,
			fixedWidth: width,
			rowHeight: TILE_HEIGHT,
			colGap: 6,
			rowGap: 8,
			resizeEdgeWidth: 26,
			dropOutBoundsMargin: 14,
			enabled: () => ccGrid.editMode && ccGrid.activeSubpage === null,
			getItems: () => ccGrid.activeItems,
			getAllowedSpans: (id) => ccGrid.getAllowedSpans(id),
			getSelectedId: () => ccGrid.selectedId,
			isIgnoredTarget: isPointerInsideButton,
			isResizeHandle: isPointerInsideResizeHandle,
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
				settlingResize = false;
				resizePreviewSpan = initialSpan;
			},
			onResizePreview: (_id, nextSpan) => {
				resizePreviewSpan = nextSpan;
			},
			onResizeCommit: (id, targetSpan) => {
				settlingResize = true;
				ccGrid.setSpan(id, targetSpan as CcTileSpan);
			},
			onResizeRelease: () => {
				settlingResize = true;
			},
			onResizeEnd: () => {
				resizingId = null;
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
			}
		});
	});

	function isFocusedEditable(widget: any): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk || !widget) return false;
		try {
			const root = widget.get_root?.();
			const focused = root?.get_focus?.();
			if (!focused) return false;
			if (Gtk.Editable && focused instanceof Gtk.Editable) return true;
			if (Gtk.Entry && focused instanceof Gtk.Entry) return true;
			if (Gtk.SearchEntry && focused instanceof Gtk.SearchEntry) return true;
			if (Gtk.PasswordEntry && focused instanceof Gtk.PasswordEntry) return true;
			if (Gtk.TextView && focused instanceof Gtk.TextView) return true;
			if (Gtk.Text && focused instanceof Gtk.Text) return true;
		} catch {
			// ignore
		}
		return false;
	}

	// Keyboard Navigation (`Alt+Left` / RTL `Alt+Right`, `Backspace` outside entries, `Escape` stack pop) + Swipe-Back
	const attachNavigation = setup((widget: any) => {
		panelRoot = widget;
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		const scope = new SignalScope();
		const isRtl = () =>
			Boolean(Gtk?.TextDirection?.RTL !== undefined && widget?.get_direction?.() === Gtk.TextDirection.RTL);

		if (Gtk?.EventControllerKey && Gdk && widget?.add_controller) {
			const keyCtrl = new Gtk.EventControllerKey();
			keyCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(
				keyCtrl,
				'key-pressed',
				(_c: any, keyval: number, _keycode: number, state: number) => {
					const altHeld = (state & (Gdk.ModifierType?.ALT_MASK ?? 8)) !== 0;
					const ctrlHeld = (state & (Gdk.ModifierType?.CONTROL_MASK ?? 4)) !== 0;

					if (keyval === Gdk.KEY_Escape) {
						if (ccGrid.activeSubpage !== null) {
							handleBack();
							return true;
						}
						if (ccGrid.editMode) {
							ccGrid.toggleEditMode(false);
							resetDragState();
							return true;
						}
						handleClose();
						return true;
					}

					const backKey = isRtl() ? Gdk.KEY_Right : Gdk.KEY_Left;
					if (altHeld && keyval === backKey && ccGrid.activeSubpage !== null) {
						handleBack();
						return true;
					}

					if (
						keyval === Gdk.KEY_BackSpace &&
						ccGrid.activeSubpage !== null &&
						!isFocusedEditable(widget)
					) {
						handleBack();
						return true;
					}

					if (ctrlHeld && (keyval === Gdk.KEY_z || keyval === Gdk.KEY_Z) && ccGrid.editMode) {
						if (ccGrid.undo()) {
							announce(widget, 'Undid Control Center change', 'medium');
							return true;
						}
					}

					return false;
				}
			);
			widget.add_controller(keyCtrl);
			scope.add(() => widget.remove_controller?.(keyCtrl));
		}

		return () => {
			scope.dispose();
			if (panelRoot === widget) panelRoot = null;
		};
	});

	function buildEditTileMenu(id: string, currentSpan: number): ContextMenuItem[] {
		const allowed = ccGrid.getAllowedSpans(id);
		const pinned = ccGrid.isPinnedToBar(id);
		return [
			...allowed.map((sp) => ({
				id: `span-${sp}`,
				label: `Width: ${sp}/8`,
				icon: 'straighten',
				checked: currentSpan === sp,
				action: () => ccGrid.setSpan(id, sp)
			})),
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

{#snippet renderTileBody(id: string, span: number)}
	{@const handle = resolveHandle(id)}
	{@const meta = getTileMeta(id)}
	{@const TileComp = loadedTiles[id] ?? null}
	{@const hasPanel =
		Boolean(handle?.surfaces?.panel) || id === 'a11y' || id === 'display-profiles' || id === 'dnd'}

	<ShellBoundary name={meta.label} variant="card">
		{#if ccGrid.editMode}
			<ControlTile
				{span}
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
				icon="do_not_disturb_on"
				iconFilled={dndOn}
				title="Do Not Disturb"
				shortTitle="DND"
				subtitle={dndOn ? 'On' : 'Off'}
				active={dndOn}
				expanded={ccGrid.activeSubpage === 'notifications'}
				tooltip={dndOn ? 'Do Not Disturb: On · Click to disable' : 'Enable Do Not Disturb'}
				actionTooltip={dndOn ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
				onAction={notifications ? () => void notifications.setDnd(!dndOn) : undefined}
				onExpand={() => ccGrid.openSubpage('notifications')}
			/>
		{:else if id === 'display-profiles'}
			<ControlTile
				{span}
				icon="desktop_windows"
				title="Displays"
				shortTitle="Displays"
				subtitle="Resolution · Scale · VRR"
				active={false}
				expanded={ccGrid.activeSubpage === 'displays'}
				tooltip="Display Resolution, Scale & VRR"
				actionTooltip="Display Settings"
				onAction={() => ccGrid.openSubpage('displays')}
				onExpand={() => ccGrid.openSubpage('displays')}
			/>
		{:else if TileComp}
			<TileComp
				ctx={activeCtx}
				config={handle?.config ?? {}}
				{span}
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
	{@attach attachNavigation}
	{@attach attachSwipeBack}
	{@attach dnd.keyboard}
	class="cc-panel-root"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={0}
	width-request={gridWidth}
	accessible-role="region"
	aria-label="Control Center"
>
	<stack
		class="cc-subpage-stack"
		transition-type="slide-left-right"
		transition-duration={isReducedMotion() ? 0 : 210}
		vhomogeneous={false}
		hhomogeneous={true}
		interpolate-size={true}
		visible-child-name={ccGrid.activeSubpage === null ? 'root' : 'subpage'}
	>
		<!-- ==================== ROOT CONTROL CENTER GRID ==================== -->
		<box stack-name="root" orientation="vertical" spacing={10}>
		{#if ccGrid.editMode}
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
					<MatIcon name="dashboard_customize" size={20} center class="shell-primary-icon" />
				</box>
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title" ellipsize="end" width-chars={1} max-width-chars={14}>
						Customize
					</label>
					<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1} max-width-chars={22}>
						{ccGrid.selectedId
							? `${getTileMeta(ccGrid.selectedId).label} · Drag or pull edge`
							: 'Drag tiles · Pull right edge'}
					</label>
				</box>
				<box spacing={4} valign="center" hexpand={false}>
					{#if ccGrid.canUndo}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							focusable
							aria-label="Undo layout change"
							tooltip="Undo (Ctrl+Z)"
							onclick={() => ccGrid.undo()}
						>
							<MatIcon name="undo" size={15} />
						</button>
					{/if}
					{#if ccGrid.availableToAdd.length > 0}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							focusable
							aria-label="Add tile"
							tooltip="Add Tile"
							onclick={() => ccGrid.openSubpage(ADD_SUBPAGE_ID)}
						>
							<MatIcon name="add" size={16} />
						</button>
					{/if}
					<button
						class="shell-icon-btn sm"
						width-request={32}
						height-request={32}
						focusable
						aria-label="Reset Control Center layout"
						tooltip="Reset Default Layout"
						onclick={() => ccGrid.reset()}
					>
						<MatIcon name="restart_alt" size={15} />
					</button>
					<button
						class="shell-icon-btn sm on"
						width-request={32}
						height-request={32}
						valign="center"
						focusable
						aria-label="Done customizing Control Center"
						tooltip="Done Editing"
						onclick={() => {
							ccGrid.toggleEditMode(false);
							resetDragState();
						}}
					>
						<MatIcon name="check" size={16} />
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
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<CoverImage
							file={userAvatarPath}
							width={40}
							height={40}
							radius={20}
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
						<MatIcon name="account_circle" size={24} filled center class="shell-primary-icon" />
					</box>
				{/if}
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title" ellipsize="end" width-chars={1} max-width-chars={20}>
						{username}@{hostname}
					</label>
					<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1} max-width-chars={26}>
						{headerSubtitle}
					</label>
				</box>
				<box spacing={6} valign="center" hexpand={false}>
					<button
						class="shell-icon-btn sm"
						valign="center"
						halign="center"
						width-request={32}
						height-request={32}
						focusable
						aria-label="Open Settings"
						tooltip="Settings (Mod+,)"
						onclick={() => {
							handleClose();
							activeCtx?.emit('host:settings-open', {});
						}}
					>
						<MatIcon name="settings" size={16} />
					</button>
					<button
						class="shell-icon-btn sm"
						valign="center"
						halign="center"
						width-request={32}
						height-request={32}
						focusable
						aria-label="Customize Control Center tiles"
						tooltip="Edit & Customize Layout"
						onclick={() => ccGrid.toggleEditMode(true)}
					>
						<MatIcon name="edit" size={15} />
					</button>
					<button
						class="shell-icon-btn sm danger"
						valign="center"
						halign="center"
						width-request={32}
						height-request={32}
						focusable
						aria-label="Open Power Menu"
						tooltip="Power Menu"
						onclick={() => {
							handleClose();
							activeCtx?.emit('powermenu:open');
						}}
					>
						<MatIcon name="power_settings_new" size={15} />
					</button>
				</box>
			</box>
		{/if}

		{#if ccGrid.lastToast}
			<UndoToast
				id={ccGrid.lastToast.id}
				title={ccGrid.lastToast.title}
				level="info"
				onUndo={ccGrid.lastToast.canUndo && ccGrid.canUndo ? () => ccGrid.undo() : undefined}
				onDismiss={() => ccGrid.dismissToast()}
			/>
		{/if}

		<!-- Responsive 8-Column Spring DnD Grid -->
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
						<box
							{@attach dnd.item(item.id)}
							height-request={TILE_HEIGHT}
							class="cc-tile-wrap"
							class:editing={ccGrid.editMode}
							class:compact={item.span === 1}
							class:selected={ccGrid.editMode && ccGrid.selectedId === item.id}
							class:dragging={draggingId === item.id}
							class:resizing={resizingId === item.id}
							orientation="vertical"
							spacing={0}
						>
							<ContextMenu
								label={`${meta.label} tile options`}
								items={buildEditTileMenu(item.id, item.span)}
								onbind={(api) => tileCtxMenus.set(item.id, api)}
							/>
							<overlay vexpand valign="fill" hexpand>
								<box
									class="cc-tile-content"
									orientation="vertical"
									vexpand
									valign="fill"
									hexpand
									can-target={!ccGrid.editMode}
								>
									{@render renderTileBody(item.id, item.span)}
								</box>

								{#if ccGrid.editMode}
									<overlay
										type="overlay"
										class="cc-edit-overlay"
										vexpand
										valign="fill"
										hexpand
										cursor={draggingId === item.id ? 'grabbing' : 'grab'}
										tooltip="{meta.label} ({item.span}/8) · Drag to move · Pull right edge to resize"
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
											margin-top={4}
											margin-end={item.span === 1 ? 0 : 16}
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
											<button
												class="cc-edit-remove"
												focusable
												aria-label={`Remove ${meta.label} tile`}
												tooltip={`Remove ${meta.label}`}
												onclick={() => ccGrid.removeTile(item.id)}
											>
												<MatIcon name="close" size={11} center />
											</button>
										</box>

										<!-- Minimal right-edge resize grip (generous invisible hitbox, whisper-thin visual bar) -->
										<box
											type="overlay"
											class="cc-resize-handle-zone"
											valign="fill"
											halign="end"
											cursor="ew-resize"
											tooltip="Drag edge to resize ({item.span}/8)"
										>
											<box class="cc-resize-pill" hexpand valign="center" halign="end" />
										</box>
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
						<box {@attach dnd.resizeGhost} class="cc-resize-ghost" valign="fill" can-target={false}>
							<box hexpand vexpand spacing={8} halign="center" valign="center">
								<MatIcon name={rMeta.icon} size={18} class="shell-primary-icon" />
								{#if resizePreviewSpan >= 2}
									<label class="shell-pop-title" ellipsize="end" width-chars={1}>
										{rMeta.label}
									</label>
								{/if}
								<label class="cc-resize-hud shell-num">{resizePreviewSpan}/8</label>
							</box>
							<box class="cc-resize-handle-zone" valign="fill" halign="end">
								<box class="cc-resize-pill active" hexpand valign="center" halign="end" />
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
								{@render renderTileBody(dragItem.id, dragItem.span)}
							{/if}
						</box>
					{/if}
				</box>
			</overlay>
		{/key}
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
					<box class="shell-card compact" halign="center" valign="center" height-request={84}>
						<label class="shell-pop-sub">All configured tiles are already on your grid.</label>
					</box>
				{:else}
					<box class="shell-card compact" orientation="vertical" spacing={4}>
						{#each ccGrid.availableToAdd as availId (availId)}
							{@const aMeta = getTileMeta(availId)}
							<button
								class="shell-list-btn"
								focusable
								aria-label={`Add ${aMeta.label} tile`}
								onclick={() => {
									ccGrid.addTile(availId);
									handleBack();
								}}
							>
								<box hexpand spacing={10} valign="center">
									<MatIcon name={aMeta.icon} size={18} class="shell-primary-icon" />
									<label hexpand xalign={0}>{aMeta.label}</label>
									<MatIcon name="add_circle" size={18} class="shell-primary-icon" />
								</box>
							</button>
						{/each}
					</box>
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
					<ShellBoundary name={subMeta.label} variant="card">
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
