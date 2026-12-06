<script lang="ts">
	/**
	 * 2D Customizable Dashboard Panel (`src/modules/dash/DashPanel.svelte`).
	 *
	 * - 8-column × multi-row 2D spring DnD grid (`createSortableGrid` with `resizeAxes: 'xy'`).
	 * - 100% decoupled architecture: ZERO direct imports of Prayer, Weather, or any specific applet.
	 *   All calendar events, day badges, and featured cards flow strictly through the `'calendar'` provider;
	 *   media and battery widgets flow strictly through `'media'` and `'battery'`.
	 * - Slim borderless header bar with Edit Mode, Undo, + Add Widget, Reset, and UndoToast.
	 * - Quick-access subpages for Timer, Stopwatch, Add Widget, and any configured external KDL tabs.
	 */
	import { untrack } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { createSortableGrid, swipeTracker, type ResizeAxis } from '#ui/gestures';
	import { scaleDuration } from '#ui/motion';
	import {
		isFocusedEditable,
		isPointerInsideButton,
		isWidgetRtl,
		pickWidgetHasClass,
		setup
	} from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext, PresentationMode } from '#host';
	import type { BatteryContract } from './deps.types.ts';
	import type {
		CalendarContract,
		CalendarDayDecoration,
		CalendarEvent,
		CalendarFeaturedCard,
		CalendarFeaturedRow
	} from './deps.types.ts';
	import type { MediaContract } from './deps.types.ts';
	import type { SessionContract } from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import {
		batteryLevelIcon,
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		Slider,
		MatIcon,
		PopoverHeader,
		ShellBoundary,
		UndoToast,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import CalendarWidget from './CalendarWidget.svelte';
	import {
		computeDashGridWidth,
		computeRowSpanHeight,
		DASH_ADD_SUBPAGE_ID,
		DASH_COL_GAP,
		DASH_GRID_COLS,
		DASH_ROW_GAP,
		DASH_ROW_HEIGHT,
		dashGrid,
		getDashWidgetDef,
		type DashWidgetId
	} from './dash-grid.svelte.ts';
	import {
		dashTools,
		formatMmSs,
		formatStopwatch,
		formatWorldClock,
		isSafeMeetingUrl,
		openMeetingUrl
	} from './dash-tools.svelte.ts';

	let {
		ctx = null,
		presentation = 'popover',
		subpage = null,
		active = true,
		monitorWidth = 1280,
		monitorHeight = 1080,
		onClose,
		onclose,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
		presentation?: PresentationMode;
		subpage?: string | null;
		active?: boolean;
		monitorWidth?: number;
		monitorHeight?: number;
		onClose?: () => void;
		onclose?: () => void;
		onBack?: () => void;
		onback?: () => void;
	} = $props();

	const activeCtx = $derived(ctx ?? dashTools.ctx);
	const battery = $derived(activeCtx?.useOptional<BatteryContract>('battery') ?? null);
	const calendar = $derived(
		activeCtx?.useOptional<CalendarContract>('calendar') ?? dashTools.calendar
	);
	const media = $derived(activeCtx?.useOptional<MediaContract>('media') ?? null);
	const session = $derived(
		activeCtx?.useOptional<SessionContract>('session') ?? dashTools.session
	);
	const inputMode = $derived(activeCtx?.useOptional<InputModeContract>('input-mode') ?? null);
	const cfg = $derived(dashTools.config);
	const configuredFirstDayOfWeek = $derived.by<0 | 1 | 6 | null>(() => {
		const rawCfg = activeCtx?.config as Record<string, unknown> | undefined;
		const raw = rawCfg?.firstDayOfWeek ?? rawCfg?.['first-day-of-week'];
		if (raw === 0 || raw === 'sun' || raw === 'sunday') return 0;
		if (raw === 1 || raw === 'mon' || raw === 'monday') return 1;
		if (raw === 6 || raw === 'sat' || raw === 'saturday') return 6;
		return null;
	});

	const gridWidth = $derived(computeDashGridWidth(monitorWidth));
	const maxGridScrollHeight = $derived(
		presentation === 'standalone'
			? undefined
			: Math.max(460, Math.min(760, Math.floor(monitorHeight - 130)))
	);

	let panelRoot: any = null;
	let subpageWrapWidget: any = null;
	let calendarEscapeHandler: (() => boolean) | null = null;
	let copiedFeaturedTimer: ReturnType<typeof setTimeout> | null = null;
	let now = $state(new Date());
	let featuredIndex = $state(0);
	let copiedFeaturedRowId = $state<string | null>(null);
	const widgetCtxMenus = new Map<string, ContextMenuApi>();

	// Keep the outgoing subpage mounted briefly while `<stack>` slides back to `root`
	let renderedSubpage = $state<string | null>(null);
	let subpageUnmountTimer: ReturnType<typeof setTimeout> | null = null;

	$effect(() => {
		const next = dashGrid.activeSubpage;
		if (subpageUnmountTimer !== null) {
			clearTimeout(subpageUnmountTimer);
			subpageUnmountTimer = null;
		}
		if (next !== null) {
			renderedSubpage = next;
		} else if (renderedSubpage !== null) {
			const delay = scaleDuration(220);
			if (delay === 0) {
				renderedSubpage = null;
			} else {
				subpageUnmountTimer = setTimeout(() => {
					subpageUnmountTimer = null;
					if (dashGrid.activeSubpage === null) renderedSubpage = null;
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
		enabled: () => dashGrid.activeSubpage !== null,
		getInitialProgress: () => 0,
		onUpdate: (progress) => {
			const clamped = Math.max(0, Math.min(1, progress));
			subpageWrapWidget?.set_opacity?.(Math.max(0.35, 1 - clamped * 0.55));
		},
		onEnd: ({ to }) => {
			subpageWrapWidget?.set_opacity?.(1);
			if (to >= 0.5 && dashGrid.activeSubpage !== null) {
				handleBack();
			}
		}
	});

	// 1 Hz wall clock ONLY while DashPanel is active/visible (0 Hz when closed or pre-mounted hidden!)
	$effect(() => {
		const isPanelActive = active;
		const targetSubpage = subpage;
		if (!isPanelActive) {
			mediaScrubbing = false;
			untrack(() => {
				dashTools.setPanelOpen(false);
				dashGrid.resetSubpages();
				dashGrid.toggleEditMode(false);
			});
			return;
		}
		now = new Date();
		untrack(() => {
			dashGrid.ensureInitialized();
			dashTools.setPanelOpen(true);
			if (targetSubpage) {
				const clean = targetSubpage.trim();
				if (clean === 'edit') {
					dashGrid.toggleEditMode(true);
				} else if (clean === 'add') {
					dashGrid.openSubpage(DASH_ADD_SUBPAGE_ID);
				} else if (clean === 'clock-tools' || clean === 'timer') {
					dashTools.activeTab = 'timer';
					dashGrid.openSubpage('timer');
				} else if (clean === 'stopwatch') {
					dashTools.activeTab = 'stopwatch';
					dashGrid.openSubpage('stopwatch');
				} else if (clean === 'calendar' || clean === 'overview') {
					dashTools.activeTab = 'calendar';
					dashGrid.resetSubpages();
					dashGrid.toggleEditMode(false);
				} else {
					dashTools.activeTab = clean;
					dashGrid.openSubpage(clean);
				}
			} else {
				dashGrid.resetSubpages();
				dashGrid.toggleEditMode(false);
			}
		});

		const handle = setInterval(() => {
			now = new Date();
		}, 1000);

		return () => {
			untrack(() => {
				dashTools.setPanelOpen(false);
				dashGrid.resetSubpages();
				dashGrid.toggleEditMode(false);
			});
			clearInterval(handle);
		};
	});

	// Sync stopwatch/timer tick throttling with DPMS / suspend power state
	$effect(() => {
		void session?.dpmsOff;
		void session?.suspended;
		untrack(() => dashTools.syncPowerState());
	});

	// ==================== EXTERNAL KDL SUBPAGE TABS ====================

	function resolveHandle(id: string): ActiveModuleHandle | undefined {
		const c = activeCtx;
		if (!c) return undefined;
		return c.getChildModule(id) ?? c.getActiveModules().find((m) => m.id === id);
	}

	interface ExternalTabInfo {
		id: string;
		label: string;
		icon: string;
		handle: ActiveModuleHandle;
	}

	const externalTabs = $derived.by<ExternalTabInfo[]>(() => {
		const out: ExternalTabInfo[] = [];
		for (const id of cfg.externalTabs) {
			const handle = resolveHandle(id);
			if (!(handle?.surfaces?.detail ?? handle?.surfaces?.panel)) continue;
			out.push({
				id,
				label: handle.def.meta?.label ?? id,
				icon: handle.def.meta?.icon ?? 'widgets',
				handle
			});
		}
		return out;
	});

	let extSubComp = $state.raw<any>(null);
	let extSubLoading = $state(false);
	let extSubError = $state<string | null>(null);
	let extSubSeq = 0;

	let loadedDynamicCards = $state<Record<string, any>>({});
	let failedDynamicCards = $state<Record<string, boolean>>({});
	const loadingDynamicCards = new Set<string>();

	$effect(() => {
		const c = activeCtx;
		const ids = dashGrid.items.map((w) => w.id);
		if (!c) return;
		let cancelled = false;
		const loaded = untrack(() => loadedDynamicCards);
		const failed = untrack(() => failedDynamicCards);
		for (const id of ids) {
			if (loaded[id] || failed[id] || loadingDynamicCards.has(id)) continue;
			const mod = c.getActiveModules().find((m) => m.id === id);
			const loader = mod?.surfaces?.card ?? mod?.surfaces?.tile;
			if (!loader) continue;
			loadingDynamicCards.add(id);
			void Promise.resolve()
				.then(() => loader())
				.then((modLoaded: any) => {
					if (cancelled) return;
					const comp = modLoaded?.default ?? modLoaded ?? null;
					if (comp) {
						loadedDynamicCards = { ...loadedDynamicCards, [id]: comp };
					} else {
						failedDynamicCards = { ...failedDynamicCards, [id]: true };
					}
				})
				.catch(() => {
					if (!cancelled) {
						failedDynamicCards = { ...failedDynamicCards, [id]: true };
					}
				})
				.finally(() => {
					loadingDynamicCards.delete(id);
				});
		}
		return () => {
			cancelled = true;
		};
	});

	$effect(() => {
		const subId = dashGrid.activeSubpage;
		if (
			!subId ||
			subId === DASH_ADD_SUBPAGE_ID ||
			subId === 'timer' ||
			subId === 'stopwatch'
		) {
			extSubComp = null;
			extSubLoading = false;
			extSubError = null;
			return;
		}
		const handle = resolveHandle(subId);
		const loader = handle?.surfaces?.detail ?? handle?.surfaces?.panel;
		if (!loader) {
			extSubComp = null;
			extSubLoading = false;
			extSubError = `View "${subId}" is unavailable.`;
			return;
		}
		const seq = ++extSubSeq;
		extSubLoading = false;
		extSubError = null;
		extSubComp = null;
		const loadDelayTimer = setTimeout(() => {
			if (seq === extSubSeq && dashGrid.activeSubpage === subId && !extSubComp && !extSubError) {
				extSubLoading = true;
			}
		}, 220);

		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				clearTimeout(loadDelayTimer);
				if (seq !== extSubSeq || dashGrid.activeSubpage !== subId) return;
				const comp = mod?.default ?? mod;
				if (!comp) extSubError = `Module "${subId}" did not export a panel component.`;
				else extSubComp = comp;
				extSubLoading = false;
			})
			.catch((err) => {
				clearTimeout(loadDelayTimer);
				if (seq !== extSubSeq || dashGrid.activeSubpage !== subId) return;
				extSubError = err instanceof Error ? err.message : String(err);
				extSubLoading = false;
			});
		return () => clearTimeout(loadDelayTimer);
	});

	// ==================== REACTIVE DASHBOARD DATA ====================

	function toLocalDateKey(d: Date): string {
		const y = d.getFullYear();
		const m = String(d.getMonth() + 1).padStart(2, '0');
		const day = String(d.getDate()).padStart(2, '0');
		return `${y}-${m}-${day}`;
	}

	const todayKey = $derived(toLocalDateKey(now));

	const heroTime = $derived(
		now.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hour12: !dashTools.format24h
		})
	);

	const heroDate = $derived(
		now.toLocaleDateString(undefined, {
			weekday: 'long',
			month: 'long',
			day: 'numeric',
			year: 'numeric'
		})
	);

	const headerShortDate = $derived(
		now.toLocaleDateString(undefined, {
			weekday: 'short',
			month: 'short',
			day: 'numeric'
		})
	);

	const todayDecorations = $derived.by<CalendarDayDecoration[]>(() => {
		void calendar?.revision;
		return calendar?.getDayDecorations(todayKey, now) ?? [];
	});

	const todaySublabelDec = $derived(
		todayDecorations.find((d) => d.slot === 'sublabel') ?? null
	);

	const todayCornerDec = $derived(
		todayDecorations.find((d) => d.slot === 'corner') ?? null
	);

	const todayFeaturedCards = $derived.by<CalendarFeaturedCard[]>(() => {
		void calendar?.revision;
		return calendar?.getFeaturedCards(todayKey, now) ?? [];
	});

	const activeFeaturedCard = $derived<CalendarFeaturedCard | null>(
		todayFeaturedCards.length > 0
			? todayFeaturedCards[featuredIndex % todayFeaturedCards.length]
			: null
	);

	const todayEventsCount = $derived.by<number>(() => {
		void calendar?.revision;
		if (!calendar) return 0;
		const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
		const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0).getTime() - 1;
		return calendar.getEventsInRange(start, end).filter((e) => e.style !== 'marker').length;
	});

	const worldClockDisplays = $derived(
		dashTools.worldClocks.slice(0, 6).map((wc) => formatWorldClock(wc, now, dashTools.format24h))
	);

	const batteryPct = $derived(Math.round(battery?.percent ?? 0));
	const batteryIcon = $derived(
		battery?.present
			? batteryLevelIcon(batteryPct, Boolean(battery.charging))
			: 'power'
	);

	const mediaActive = $derived(Boolean(media?.activePlayer));
	const mediaTrack = $derived({
		title: (media?.title ?? '').trim(),
		artist: (media?.artist ?? '').trim(),
		album: (media?.album ?? '').trim()
	});
	let mediaScrubbing = $state(false);
	let mediaScrubSec = $state(0);
	const mediaDurationSec = $derived(Math.max(0, Math.round(media?.durationSec ?? 0)));
	const mediaDisplayPosSec = $derived(
		mediaScrubbing
			? mediaScrubSec
			: Math.max(0, Math.min(mediaDurationSec || 0, Math.round(media?.positionSec ?? 0)))
	);

	const hasTimerWidget = $derived(dashGrid.items.some((i) => i.id === 'timer'));
	const hasStopwatchWidget = $derived(dashGrid.items.some((i) => i.id === 'stopwatch'));

	function formatDurationSec(sec: number | null | undefined): string {
		if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
		const totalMin = Math.round(sec / 60);
		const h = Math.floor(totalMin / 60);
		const m = totalMin % 60;
		if (h === 0) return `${m}m`;
		if (m === 0) return `${h}h`;
		return `${h}h ${m}m`;
	}

	function formatEventStart(ev: CalendarEvent): string {
		if (ev.allDay) return 'All day';
		return new Date(ev.startMs).toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			hour12: !dashTools.format24h
		});
	}

	function handleCopyFeaturedRow(row: CalendarFeaturedRow): void {
		const text = row.copyText || `${row.label}: ${row.value}`;
		clipboard.writeText(text);
		copiedFeaturedRowId = row.id;
		announce(panelRoot, `Copied ${text}`, 'medium');
		if (copiedFeaturedTimer !== null) clearTimeout(copiedFeaturedTimer);
		copiedFeaturedTimer = setTimeout(() => {
			copiedFeaturedTimer = null;
			if (copiedFeaturedRowId === row.id) copiedFeaturedRowId = null;
		}, 1400);
	}

	async function handleJoinMeeting(ev: CalendarEvent): Promise<void> {
		if (!isSafeMeetingUrl(ev.meetingUrl)) return;
		const ok = await openMeetingUrl(ev.meetingUrl);
		if (ok) {
			announce(panelRoot, `Joining ${ev.title}`, 'medium');
			handleClose();
		}
	}

	// ==================== NAVIGATION & PANEL CONTROLS ====================

	function handleClose(): void {
		dashGrid.resetSubpages();
		dashGrid.toggleEditMode(false);
		const cb = onClose ?? onclose;
		if (cb) cb();
		else activeCtx?.emit('bar:close-panel', { id: 'dash' });
	}

	function handleBack(): void {
		if (dashGrid.popSubpage()) {
			announce(panelRoot, 'Returned to Dashboard', 'medium');
			return;
		}
		(onBack ?? onback ?? handleClose)();
	}

	// ==================== 2D SPRING DND & FLUID RESIZE ====================

	let draggingId = $state<DashWidgetId | null>(null);
	let settlingDrag = $state(false);
	let resizingId = $state<DashWidgetId | null>(null);
	let settlingResize = $state(false);
	let resizePreviewSpan = $state<number>(4);
	let resizePreviewRowSpan = $state<number>(1);
	let activeResizeAxis = $state<ResizeAxis | null>(null);

	function detectResizeHandleAxis(gridWidget: any, sx: number, sy: number): ResizeAxis | null {
		if (pickWidgetHasClass(gridWidget, sx, sy, ['dash-resize-xy'])) return 'xy';
		if (pickWidgetHasClass(gridWidget, sx, sy, ['dash-resize-x'])) return 'x';
		if (pickWidgetHasClass(gridWidget, sx, sy, ['dash-resize-y'])) return 'y';
		return null;
	}

	function makeDndController(width: number) {
		return createSortableGrid<DashWidgetId>({
			cols: DASH_GRID_COLS,
			fixedWidth: width,
			rowHeight: DASH_ROW_HEIGHT,
			colGap: DASH_COL_GAP,
			rowGap: DASH_ROW_GAP,
			resizeAxes: 'xy',
			resizeEdgeWidth: 22,
			resizeBottomHeight: 20,
			dropOutBoundsMargin: 16,
			liftScale: 1.025,
			enabled: () => dashGrid.editMode && dashGrid.activeSubpage === null,
			getItems: () => dashGrid.items,
			getAllowedSpans: (id) => dashGrid.getAllowedSpans(id),
			getAllowedRowSpans: (id) => dashGrid.getAllowedRowSpans(id),
			getSelectedId: () => dashGrid.selectedId,
			isIgnoredTarget: isPointerInsideButton,
			isResizeHandleAxis: detectResizeHandleAxis,
			onSelect: (id) => {
				dashGrid.selectedId = id === null ? null : dashGrid.selectedId === id ? null : id;
			},
			onDragStart: (id) => {
				dashGrid.selectedId = id;
				draggingId = id;
				settlingDrag = false;
			},
			onMoveCommit: (id, targetIdx) => {
				settlingDrag = true;
				dashGrid.moveToIndex(id, targetIdx);
			},
			onDragRelease: () => {
				settlingDrag = true;
			},
			onDragEnd: () => {
				draggingId = null;
				settlingDrag = false;
			},
			onResizeStart2D: (id, initialSpan, initialRowSpan, axis) => {
				dashGrid.selectedId = id;
				resizingId = id;
				settlingResize = false;
				resizePreviewSpan = initialSpan;
				resizePreviewRowSpan = initialRowSpan;
				activeResizeAxis = axis;
			},
			onResizePreview2D: (_id, nextSpan, nextRowSpan) => {
				resizePreviewSpan = nextSpan;
				resizePreviewRowSpan = nextRowSpan;
			},
			onResizeCommit2D: (id, targetSpan, targetRowSpan) => {
				settlingResize = true;
				dashGrid.setSize(id, targetSpan, targetRowSpan);
			},
			onResizeRelease: () => {
				settlingResize = true;
			},
			onResizeEnd: () => {
				resizingId = null;
				settlingResize = false;
				activeResizeAxis = null;
			},
			onDelete: (id) => {
				dashGrid.removeWidget(id);
			},
			onUndo: () => {
				dashGrid.undo();
			},
			onEscape: () => {
				if (dashGrid.selectedId) {
					dashGrid.selectedId = null;
				} else {
					dashGrid.toggleEditMode(false);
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
		activeResizeAxis = null;
	}

	$effect(() => {
		void dashGrid.items;
		const editing = dashGrid.editMode;
		void dashGrid.activeSubpage;
		untrack(() => {
			dnd.sync();
			if (!editing) {
				dashGrid.selectedId = null;
				dnd.cancel();
			}
		});
	});

	const attachPanelRoot = setup((widget: any) => {
		panelRoot = widget;
		return () => {
			if (copiedFeaturedTimer !== null) {
				clearTimeout(copiedFeaturedTimer);
				copiedFeaturedTimer = null;
			}
			widgetCtxMenus.clear();
			calendarEscapeHandler = null;
			resetDragState();
			if (panelRoot === widget) panelRoot = null;
		};
	});

	// Keyboard Navigation (`Alt+Left` / RTL `Alt+Right`, `Backspace` outside entries, `Ctrl+Z`, `Escape`)
	function handleKeyDownCapture(e: { key: string; altKey?: boolean; ctrlKey?: boolean }): boolean {
		if (e.key === 'Escape') {
			if (calendarEscapeHandler?.()) {
				return true;
			}
			if (dashGrid.activeSubpage !== null) {
				handleBack();
				return true;
			}
			if (dashGrid.editMode) {
				dashGrid.toggleEditMode(false);
				resetDragState();
				return true;
			}
			if (!isFocusedEditable(panelRoot)) {
				handleClose();
				return true;
			}
			return false;
		}

		const backKey = isWidgetRtl(panelRoot) ? 'ArrowRight' : 'ArrowLeft';
		if (e.altKey && e.key === backKey && dashGrid.activeSubpage !== null) {
			handleBack();
			return true;
		}

		if (
			e.key === 'Backspace' &&
			dashGrid.activeSubpage !== null &&
			!isFocusedEditable(panelRoot)
		) {
			handleBack();
			return true;
		}

		if (e.ctrlKey && (e.key === 'z' || e.key === 'Z') && dashGrid.editMode) {
			if (dashGrid.undo()) {
				announce(panelRoot, 'Undid dashboard layout change', 'medium');
				return true;
			}
		}

		return false;
	}

	function buildEditWidgetMenu(
		id: DashWidgetId,
		currentSpan: number,
		currentRowSpan: number
	): ContextMenuItem[] {
		const allowedW = dashGrid.getAllowedSpans(id);
		const allowedH = dashGrid.getAllowedRowSpans(id);
		const items: ContextMenuItem[] = [];

		if (allowedW.length > 1) {
			items.push({ id: 'hdr-w', label: 'Width', section: true });
			for (const sp of allowedW) {
				items.push({
					id: `span-${sp}`,
					label: `${sp}/8 columns`,
					icon: 'straighten',
					checked: currentSpan === sp,
					action: () => dashGrid.setSize(id, sp, currentRowSpan)
				});
			}
		}

		if (allowedH.length > 1) {
			if (items.length > 0) items.push({ id: 'sep-h', label: '', separator: true });
			items.push({ id: 'hdr-h', label: 'Height', section: true });
			for (const rs of allowedH) {
				items.push({
					id: `rowspan-${rs}`,
					label: `${rs} ${rs === 1 ? 'row' : 'rows'}`,
					icon: 'height',
					checked: currentRowSpan === rs,
					action: () => dashGrid.setSize(id, currentSpan, rs)
				});
			}
		}

		if (dashGrid.items.length > 1) {
			if (items.length > 0) items.push({ id: 'sep-rm', label: '', separator: true });
			items.push({
				id: 'rm',
				label: 'Remove Widget',
				icon: 'delete',
				danger: true,
				action: () => dashGrid.removeWidget(id)
			});
		}

		return items;
	}
</script>

<!-- ==================== REUSABLE TIMER & STOPWATCH BODIES ==================== -->

{#snippet renderTimerCard(span: number, rowSpan: number)}
	<box class="shell-card dash-widget-card" orientation="vertical" spacing={6} hexpand vexpand overflow="hidden">
		<centerbox>
			<box type="start" spacing={6} valign="center" hexpand>
				<MatIcon
					name={dashTools.timerKind === 'pomodoro' ? 'local_fire_department' : 'timer'}
					size={15}
					class="shell-primary-icon"
				/>
				<label class="dash-card-title" ellipsize="end" width-chars={1}>
					{dashTools.timerKind === 'pomodoro'
						? dashTools.pomodoroPhase === 'focus'
							? 'Pomodoro Focus'
							: 'Short Break'
						: dashTools.timerLabel}
				</label>
			</box>
			{#if dashTools.pomodoroCycles > 0}
				<label type="end" class="shell-badge accent shell-num">
					{dashTools.pomodoroCycles} done
				</label>
			{/if}
		</centerbox>

		<box orientation="vertical" spacing={6} hexpand vexpand valign="center">
			<label class="dash-timer-readout shell-num" halign="center">
				{formatMmSs(dashTools.timerRemainingSec)}
			</label>

			<progressbar class="shell-progress" fraction={dashTools.timerProgress} />

			<box spacing={5} halign="center" valign="center">
				<button
					class="cal-cap-chip"
					focusable
					aria-label="Subtract 1 minute"
					onclick={() => dashTools.bumpTimer(-1)}
				>
					-1m
				</button>
				<button
					class="shell-chip sm on dash-compact-btn"
					focusable
					aria-label={dashTools.timerRunning ? 'Pause timer' : 'Start timer'}
					onclick={() => dashTools.toggleTimer()}
				>
					<box spacing={4} valign="center">
						<MatIcon name={dashTools.timerRunning ? 'pause' : 'play_arrow'} size={14} />
						<label>{dashTools.timerRunning ? 'Pause' : 'Start'}</label>
					</box>
				</button>
				<button
					class="cal-cap-chip"
					focusable
					aria-label="Add 1 minute"
					onclick={() => dashTools.bumpTimer(1)}
				>
					+1m
				</button>
				<button
					class="cal-hdr-icon-btn"
					focusable
					aria-label="Reset timer"
					tooltip="Reset Timer"
					onclick={() => dashTools.resetTimer()}
				>
					<MatIcon name="restart_alt" size={14} center />
				</button>
			</box>
		</box>

		{#if rowSpan >= 2}
			<box spacing={4} homogeneous>
				<button class="cal-cap-chip" focusable onclick={() => dashTools.startTimer(5, '5m Timer')}>
					5m
				</button>
				<button class="cal-cap-chip" focusable onclick={() => dashTools.startTimer(10, '10m Timer')}>
					10m
				</button>
				<button class="cal-cap-chip" focusable onclick={() => dashTools.startTimer(15, '15m Timer')}>
					15m
				</button>
				<button
					class="cal-cap-chip"
					class:on={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'focus'}
					focusable
					onclick={() => dashTools.startPomodoro('focus')}
				>
					{span >= 6 ? '25m Pomo' : '25m'}
				</button>
				{#if rowSpan >= 3}
					<button
						class="cal-cap-chip"
						class:on={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'break'}
						focusable
						onclick={() => dashTools.startPomodoro('break')}
					>
						Break
					</button>
				{/if}
			</box>
		{/if}
	</box>
{/snippet}

{#snippet renderStopwatchCard(_span: number, _rowSpan: number)}
	<box class="shell-card dash-widget-card" orientation="vertical" spacing={6} hexpand vexpand overflow="hidden">
		<centerbox>
			<box type="start" spacing={6} valign="center">
				<MatIcon name="av_timer" size={15} class="shell-primary-icon" />
				<label class="dash-card-title">Stopwatch</label>
			</box>
			{#if dashTools.swLaps.length > 0}
				<label type="end" class="shell-badge shell-num">
					{dashTools.swLaps.length} {dashTools.swLaps.length === 1 ? 'lap' : 'laps'}
				</label>
			{/if}
		</centerbox>

		<box
			orientation="vertical"
			spacing={6}
			hexpand
			vexpand={dashTools.swLaps.length === 0}
			valign="center"
		>
			<label class="dash-timer-readout shell-num" halign="center">
				{formatStopwatch(dashTools.swElapsedMs)}
			</label>

			<box spacing={5} halign="center" valign="center">
				<button
					class="shell-chip sm on dash-compact-btn"
					focusable
					aria-label={dashTools.swRunning ? 'Pause stopwatch' : 'Start stopwatch'}
					onclick={() => dashTools.toggleStopwatch()}
				>
					<box spacing={4} valign="center">
						<MatIcon name={dashTools.swRunning ? 'pause' : 'play_arrow'} size={14} />
						<label>{dashTools.swRunning ? 'Pause' : 'Start'}</label>
					</box>
				</button>
				<button
					class="cal-cap-chip"
					focusable
					disabled={!dashTools.swRunning}
					aria-label="Record stopwatch lap"
					onclick={() => dashTools.lapStopwatch()}
				>
					Lap
				</button>
				<button
					class="cal-hdr-icon-btn"
					focusable
					aria-label="Reset stopwatch"
					tooltip="Reset Stopwatch"
					onclick={() => dashTools.resetStopwatch()}
				>
					<MatIcon name="restart_alt" size={14} center />
				</button>
			</box>
		</box>

		{#if dashTools.swLaps.length > 0}
			<scrolledwindow
				hexpand
				vexpand
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
				overlay-scrolling={true}
				propagate-natural-height={false}
				min-content-height={0}
			>
				<box orientation="vertical" spacing={2}>
					{#each dashTools.swLaps as lap (lap.lapNumber)}
						<centerbox class="dash-lap-row">
							<label type="start" class="shell-pop-sub shell-num">Lap {lap.lapNumber}</label>
							<box type="end" spacing={8} valign="center">
								<label class="shell-pop-sub shell-num">{lap.splitText}</label>
								<label class="shell-num">{lap.totalText}</label>
							</box>
						</centerbox>
					{/each}
				</box>
			</scrolledwindow>
		{/if}
	</box>
{/snippet}

<!-- ==================== 8 DASHBOARD WIDGET RENDERER ==================== -->

{#snippet renderWidgetBody(id: DashWidgetId, span: number, rowSpan: number)}
	{@const def = getDashWidgetDef(id)}
	<ShellBoundary name={def?.label ?? id} variant="card">
		{#if id === 'clock'}
			<box class="shell-card dash-widget-card dash-clock-card" orientation="vertical" spacing={rowSpan >= 2 ? 8 : 2} hexpand vexpand overflow="hidden">
				<box orientation="vertical" spacing={2} valign="center" vexpand={rowSpan === 1}>
					<label xalign={0} class="dash-hero-time shell-num" ellipsize="end" width-chars={1}>
						{heroTime}
					</label>
					<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
						{heroDate}
					</label>
					{#if todaySublabelDec}
						<label xalign={0} class="dash-subdate-lbl shell-accent-text" ellipsize="end" width-chars={1}>
							{todaySublabelDec.headerText || todaySublabelDec.subLabel || ''}
						</label>
					{/if}
				</box>

				{#if rowSpan >= 2}
					<separator class="shell-divider" />
					<scrolledwindow
						hexpand
						vexpand
						hscrollbar-policy="never"
						vscrollbar-policy="automatic"
						overlay-scrolling={true}
						propagate-natural-height={false}
						min-content-height={0}
					>
						<grid column-homogeneous column-spacing={8} row-spacing={4} hexpand>
							{#each worldClockDisplays as wc, idx (wc.id)}
								{@const colsPerRow = span >= 6 ? 2 : 1}
								<centerbox
									col={idx % colsPerRow}
									row={Math.floor(idx / colsPerRow)}
									class="dash-wc-chip"
								>
									<box type="start" orientation="vertical" spacing={0}>
										<label xalign={0} class="dash-wc-city" ellipsize="end" width-chars={1} max-width-chars={14}>
											{wc.label}
										</label>
										<label xalign={0} class="dash-wc-meta shell-num">
											{wc.offsetText}{wc.dayDeltaText ? ` · ${wc.dayDeltaText}` : ''}
										</label>
									</box>
									<label type="end" class="dash-wc-time shell-num">{wc.timeText}</label>
								</centerbox>
							{/each}
						</grid>
					</scrolledwindow>
				{/if}
			</box>

		{:else if id === 'today-summary'}
			<box
				class="shell-card dash-widget-card dash-glance-card"
				orientation="vertical"
				spacing={rowSpan >= 2 ? 8 : 4}
				hexpand
				vexpand
				overflow="hidden"
				tooltip={todayCornerDec?.tooltip || undefined}
			>
				{#if todayCornerDec}
					<box
						orientation={rowSpan >= 2 ? 'vertical' : 'horizontal'}
						spacing={rowSpan >= 2 ? 5 : 9}
						halign={rowSpan >= 2 ? 'center' : 'fill'}
						valign="center"
						hexpand
						vexpand={rowSpan === 1}
					>
						{#if todayCornerDec.icon}
							<box
								class="cc-icon-badge"
								width-request={rowSpan >= 2 ? 40 : 34}
								height-request={rowSpan >= 2 ? 40 : 34}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon
									name={todayCornerDec.icon}
									size={rowSpan >= 2 ? 22 : 18}
									center
									class="shell-primary-icon"
								/>
							</box>
						{/if}
						<box
							orientation="vertical"
							spacing={1}
							hexpand={rowSpan === 1}
							halign={rowSpan >= 2 ? 'center' : 'fill'}
							valign="center"
						>
							<label
								class="dash-glance-val shell-num"
								xalign={rowSpan >= 2 ? 0.5 : 0}
								ellipsize="end"
								width-chars={1}
							>
								{todayCornerDec.subLabel || todayCornerDec.headerText || ''}
							</label>
							{#if todayCornerDec.headerDetail || todayCornerDec.headerText}
								<label
									class="dash-glance-sub shell-num"
									xalign={rowSpan >= 2 ? 0.5 : 0}
									ellipsize="end"
									width-chars={1}
								>
									{rowSpan >= 2
										? todayCornerDec.headerText || ''
										: todayCornerDec.headerDetail || todayCornerDec.headerText || ''}
								</label>
							{/if}
							{#if rowSpan === 1 && battery?.present}
								<box spacing={3} valign="center" halign="start">
									<MatIcon name={batteryIcon} size={11} class="shell-muted" />
									<label class="dash-mini-badge shell-num">{batteryPct}%</label>
								</box>
							{/if}
						</box>
					</box>

					{#if rowSpan >= 2 && todayCornerDec.headerDetail}
						<label class="shell-pop-sub shell-num" halign="center" ellipsize="end" width-chars={1} max-width-chars={24}>
							{todayCornerDec.headerDetail}
						</label>
					{/if}

					{#if rowSpan >= 2 && battery?.present}
						<separator class="shell-divider" />
						<box orientation="vertical" spacing={4} vexpand valign="end">
							<centerbox>
								<box type="start" spacing={4} valign="center">
									<MatIcon name={batteryIcon} size={14} class="shell-primary-icon" />
									<label class="shell-pop-sub">
										{battery.charging ? 'Charging' : 'Battery'}
									</label>
								</box>
								<label type="end" class="shell-badge shell-num">{batteryPct}%</label>
							</centerbox>
							<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, batteryPct / 100))} />
						</box>
					{/if}
				{:else if battery?.present}
					<box
						orientation={rowSpan >= 2 ? 'vertical' : 'horizontal'}
						spacing={rowSpan >= 2 ? 5 : 9}
						halign={rowSpan >= 2 ? 'center' : 'fill'}
						valign="center"
						hexpand
						vexpand
					>
						<box
							class="cc-icon-badge"
							width-request={34}
							height-request={34}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<MatIcon name={batteryIcon} size={18} center class="shell-primary-icon" />
						</box>
						<box orientation="vertical" spacing={1} hexpand={rowSpan === 1} valign="center">
							<label class="dash-glance-val shell-num" xalign={rowSpan >= 2 ? 0.5 : 0}>
								{batteryPct}%
							</label>
							<label class="dash-glance-sub" xalign={rowSpan >= 2 ? 0.5 : 0} ellipsize="end" width-chars={1}>
								{battery.charging ? 'Charging' : battery.pluggedIn ? 'Plugged in' : 'Battery'}
							</label>
						</box>
					</box>
				{:else}
					<box
						orientation={rowSpan >= 2 ? 'vertical' : 'horizontal'}
						spacing={rowSpan >= 2 ? 4 : 9}
						halign={rowSpan >= 2 ? 'center' : 'fill'}
						valign="center"
						hexpand
						vexpand
					>
						<box
							class="cc-icon-badge"
							width-request={34}
							height-request={34}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<MatIcon name="today" size={18} center class="shell-primary-icon" />
						</box>
						<box orientation="vertical" spacing={1} hexpand={rowSpan === 1} valign="center">
							<label class="dash-glance-val shell-num" xalign={rowSpan >= 2 ? 0.5 : 0}>
								{todayEventsCount}
							</label>
							<label class="dash-glance-sub" xalign={rowSpan >= 2 ? 0.5 : 0} ellipsize="end" width-chars={1}>
								{todayEventsCount === 1 ? 'Event today' : 'Events today'}
							</label>
						</box>
					</box>
				{/if}
			</box>

		{:else if id === 'featured'}
			{@const card = activeFeaturedCard}
			{#if card}
				<box
					class="shell-card dash-widget-card dash-featured-widget"
					class:accent={card.accent !== false}
					orientation="vertical"
					spacing={6}
					hexpand
					vexpand
					overflow="hidden"
				>
					<centerbox vexpand={rowSpan === 1 && card.progressFraction === undefined} valign="center">
						<box type="start" spacing={10} valign="center" hexpand>
							<box
								class="cc-icon-badge"
								width-request={34}
								height-request={34}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon name={card.icon || 'auto_awesome'} size={17} center />
							</box>
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="dash-featured-title shell-num" ellipsize="end" width-chars={1}>
									{card.title}
								</label>
								{#if card.subtitle}
									<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
										{card.subtitle}
									</label>
								{/if}
							</box>
						</box>

						<box type="end" spacing={4} valign="center">
							{#if card.badge}
								<label class="shell-badge accent shell-num">{card.badge}</label>
							{/if}
							{#if rowSpan >= 2 && card.actions}
								{#each card.actions as act (act.id)}
									<button
										class="cal-card-action-btn"
										focusable
										aria-label={act.label}
										tooltip={act.label}
										onclick={() => act.onTrigger()}
									>
										{#if act.icon}
											<MatIcon name={act.icon} size={13} center />
										{:else}
											<label class="shell-num">{act.label}</label>
										{/if}
									</button>
								{/each}
							{/if}
							{#if todayFeaturedCards.length > 1}
								<button
									class="cal-card-action-btn"
									focusable
									aria-label="Next featured source card"
									tooltip="Switch Featured Source"
									onclick={() => (featuredIndex = (featuredIndex + 1) % todayFeaturedCards.length)}
								>
									<MatIcon name="chevron_right" size={14} center />
								</button>
							{/if}
						</box>
					</centerbox>

					{#if typeof card.progressFraction === 'number' && Number.isFinite(card.progressFraction)}
						<progressbar
							class="shell-progress"
							fraction={Math.max(0, Math.min(1, card.progressFraction))}
						/>
					{/if}

					{#if rowSpan >= 2 && card.rows && card.rows.length > 0}
						<scrolledwindow
							hexpand
							vexpand
							hscrollbar-policy="never"
							vscrollbar-policy="automatic"
							overlay-scrolling={true}
							propagate-natural-height={false}
							min-content-height={0}
						>
							<box orientation="vertical" spacing={2}>
								{#each card.rows as row (row.id)}
									<button
										class="cal-featured-row"
										class:highlighted={row.highlighted}
										class:muted={row.muted}
										focusable
										aria-label={`${row.label} ${row.value}. Click to copy`}
										tooltip="Click to copy"
										onclick={() => handleCopyFeaturedRow(row)}
									>
										<centerbox hexpand>
											<box type="start" spacing={7} valign="center">
												{#if row.icon}
													<MatIcon
														name={row.icon}
														size={14}
														filled={row.highlighted}
														class={row.highlighted ? 'shell-primary-icon' : row.muted ? 'shell-muted' : ''}
													/>
												{/if}
												<label class:shell-muted={row.muted} ellipsize="end" width-chars={1}>{row.label}</label>
											</box>
											<box type="end" spacing={5} valign="center">
												{#if copiedFeaturedRowId === row.id}
													<label class="shell-badge success">Copied</label>
												{:else if row.badge}
													<label class="shell-badge" class:accent={row.highlighted}>
														{row.badge}
													</label>
												{/if}
												<label class="shell-num" class:shell-muted={row.muted}>
													{row.value}
												</label>
											</box>
										</centerbox>
									</button>
								{/each}
							</box>
						</scrolledwindow>
					{/if}
				</box>
			{:else if calendar?.nextMeeting}
				{@const nextEv = calendar.nextMeeting}
				<box class="shell-card accent dash-widget-card" orientation="vertical" spacing={4} hexpand vexpand overflow="hidden" valign="fill">
					<centerbox vexpand valign="center">
						<box type="start" spacing={10} valign="center" hexpand>
							<box
								class="cc-icon-badge"
								width-request={34}
								height-request={34}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon name={nextEv.meetingUrl ? 'videocam' : 'event'} size={16} center />
							</box>
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="dash-featured-title" ellipsize="end" width-chars={1}>
									{nextEv.title}
								</label>
								<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
									Up next · {formatEventStart(nextEv)}
								</label>
							</box>
						</box>
						<box type="end" spacing={5} valign="center">
							{#if isSafeMeetingUrl(nextEv.meetingUrl)}
								<button
									class="shell-chip sm on dash-compact-btn"
									focusable
									aria-label={`Join ${nextEv.title}`}
									onclick={() => void handleJoinMeeting(nextEv)}
								>
									Join
								</button>
							{/if}
						</box>
					</centerbox>
				</box>
			{:else}
				<box class="shell-card dash-widget-card" orientation="vertical" hexpand vexpand overflow="hidden">
					<centerbox vexpand valign="center">
						<box type="start" spacing={10} valign="center" hexpand>
							<box
								class="cc-icon-badge"
								width-request={34}
								height-request={34}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon name="event_available" size={16} center />
							</box>
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="dash-featured-title" ellipsize="end" width-chars={1}>
									{todayEventsCount > 0
										? `${todayEventsCount} ${todayEventsCount === 1 ? 'event' : 'events'} today`
										: 'All clear today'}
								</label>
								<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
									No upcoming agenda items
								</label>
							</box>
						</box>
					</centerbox>
				</box>
			{/if}

		{:else if id === 'calendar'}
			<CalendarWidget
				{calendar}
				{now}
				{span}
				{rowSpan}
				format24h={dashTools.format24h}
				firstDayOfWeek={configuredFirstDayOfWeek}
				{inputMode}
				onClose={handleClose}
				onRegisterEscape={(fn) => {
					calendarEscapeHandler = fn;
				}}
			/>

		{:else if id === 'timer'}
			{@render renderTimerCard(span, rowSpan)}

		{:else if id === 'stopwatch'}
			{@render renderStopwatchCard(span, rowSpan)}

		{:else if id === 'media'}
			<box class="shell-card dash-widget-card dash-media-card" orientation="vertical" spacing={6} hexpand vexpand overflow="hidden">
				<centerbox vexpand={rowSpan === 1} valign="center">
					<box type="start" spacing={10} valign="center" hexpand>
						{#if media?.artLocalPath}
							<CoverImage
								file={media.artLocalPath}
								width={rowSpan >= 2 ? 56 : 48}
								height={rowSpan >= 2 ? 56 : 48}
								radius={10}
								label="Track artwork"
							/>
						{:else}
							<box
								class="cc-icon-badge"
								width-request={rowSpan >= 2 ? 56 : 46}
								height-request={rowSpan >= 2 ? 56 : 46}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon name="music_note" size={rowSpan >= 2 ? 24 : 20} center />
							</box>
						{/if}
						<box orientation="vertical" spacing={1} hexpand valign="center">
							<label xalign={0} class="dash-card-title" ellipsize="end" width-chars={1}>
								{mediaActive
									? mediaTrack.title || media?.activePlayer?.identity || 'Playing'
									: 'Nothing Playing'}
							</label>
							<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
								{mediaActive
									? mediaTrack.artist || media?.activePlayer?.identity || (media?.playing ? 'Playing' : 'Paused')
									: 'No active media player'}
							</label>
							{#if rowSpan >= 2 && mediaTrack.album}
								<label xalign={0} class="dash-glance-sub" ellipsize="end" width-chars={1}>
									{mediaTrack.album}
								</label>
							{/if}
						</box>
					</box>

					<box type="end" spacing={4} valign="center">
						{#if span >= 8 && mediaActive}
							<button
								class="cal-hdr-icon-btn"
								focusable
								disabled={!media?.canPrev}
								aria-label="Previous track"
								tooltip="Previous"
								onclick={() => void media?.prev()}
							>
								<MatIcon name="skip_previous" size={16} center />
							</button>
						{/if}
						<button
							class="shell-icon-btn sm"
							class:on={Boolean(media?.playing)}
							width-request={32}
							height-request={32}
							focusable
							disabled={!mediaActive}
							aria-label={media?.playing ? 'Pause media' : 'Play media'}
							tooltip={media?.playing ? 'Pause' : 'Play'}
							onclick={() => void media?.playPause()}
						>
							<MatIcon name={media?.playing ? 'pause' : 'play_arrow'} size={17} center />
						</button>
						{#if mediaActive}
							<button
								class="cal-hdr-icon-btn"
								focusable
								disabled={!media?.canNext}
								aria-label="Next track"
								tooltip="Next"
								onclick={() => void media?.next()}
							>
								<MatIcon name="skip_next" size={16} center />
							</button>
						{/if}
					</box>
				</centerbox>

				{#if rowSpan >= 2}
					<box orientation="vertical" spacing={3} vexpand valign="end">
						<Slider
							size="sm"
							label="Track position"
							valueText={mediaDurationSec > 0
								? `${formatMmSs(mediaDisplayPosSec)} of ${formatMmSs(mediaDurationSec)}`
								: 'Idle'}
							value={mediaDisplayPosSec}
							min={0}
							max={Math.max(1, mediaDurationSec)}
							step={1}
							wheelStep={5}
							disabled={!mediaActive || !media?.canSeek || mediaDurationSec <= 0}
							ondragstate={(active: boolean) => {
								mediaScrubbing = active;
								if (active) mediaScrubSec = Math.round(media?.positionSec ?? 0);
							}}
							oninput={(v: number) => {
								mediaScrubSec = v;
								if (!mediaScrubbing) void media?.seek(v);
							}}
							onchange={(v: number) => {
								mediaScrubSec = v;
								void media?.seek(v);
							}}
						/>
						<centerbox>
							<label type="start" class="dash-glance-sub shell-num">
								{media?.activePlayer?.identity ?? 'Idle'}
							</label>
							{#if media && mediaDurationSec > 0}
								<label type="end" class="dash-glance-sub shell-num">
									{formatMmSs(mediaDisplayPosSec)} / {formatMmSs(mediaDurationSec)}
								</label>
							{/if}
						</centerbox>
					</box>
				{/if}
			</box>

		{:else if id === 'battery'}
			{@const timeStr = battery?.charging
				? formatDurationSec(battery.timeToFullSec)
				: formatDurationSec(battery?.timeToEmptySec)}
			<box class="shell-card dash-widget-card" orientation="vertical" spacing={5} hexpand vexpand overflow="hidden">
				{#if span <= 2}
					<box orientation="vertical" spacing={2} halign="center" valign="center" vexpand>
						<MatIcon name={batteryIcon} size={20} class="shell-primary-icon" />
						<label class="dash-glance-val shell-num">
							{battery?.present ? `${batteryPct}%` : 'AC'}
						</label>
						{#if battery && battery.powerWatts >= 0.5}
							<label class="dash-glance-sub shell-num">{battery.powerWatts.toFixed(1)}W</label>
						{/if}
					</box>
				{:else}
					<centerbox vexpand valign="center">
						<box type="start" spacing={10} valign="center" hexpand>
							<box
								class="cc-icon-badge"
								width-request={34}
								height-request={34}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon name={batteryIcon} size={17} center />
							</box>
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="dash-card-title shell-num" ellipsize="end" width-chars={1}>
									{battery?.present ? `Battery ${batteryPct}%` : 'AC Power'}
								</label>
								<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
									{#if !battery?.present}
										External power connected
									{:else}
										{[
											battery.powerWatts >= 0.5 ? `${battery.powerWatts.toFixed(1)}W` : '',
											timeStr
												? battery.charging
													? `${timeStr} to full`
													: `${timeStr} left`
												: battery.charging
													? 'Charging'
													: battery.pluggedIn
														? 'Plugged in'
														: 'Discharging'
										]
											.filter(Boolean)
											.join(' · ')}
									{/if}
								</label>
							</box>
						</box>
					</centerbox>
					{#if battery?.present}
						<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, batteryPct / 100))} />
					{/if}
				{/if}
			</box>
		{:else}
			{@const dynMod = activeCtx?.getActiveModules().find((m) => m.id === id)}
			{#if dynMod && (dynMod.surfaces?.card || dynMod.surfaces?.tile)}
				{@const CardComp = loadedDynamicCards[id]}
				{#if CardComp}
					<CardComp
						ctx={dynMod.ctx}
						{span}
						host={{
							role: 'card',
							span,
							openDetail: () => dashGrid.openSubpage(id),
							close: () => handleClose()
						}}
						onOpenSubpage={() => dashGrid.openSubpage(id)}
					/>
				{:else if failedDynamicCards[id]}
					<box class="shell-card compact" valign="center" halign="center" vexpand hexpand>
						<label class="shell-pop-sub">{dynMod.def.meta?.label || id} unavailable</label>
					</box>
				{:else}
					<box class="shell-card compact" valign="center" halign="center" vexpand hexpand>
						<label class="shell-pop-sub">Loading {dynMod.def.meta?.label || id}…</label>
					</box>
				{/if}
			{/if}
		{/if}
	</ShellBoundary>
{/snippet}

<!-- ==================== PANEL ROOT ==================== -->

<box
	{@attach attachPanelRoot}
	{@attach attachSwipeBack}
	{@attach dnd.keyboard}
	onkeydowncapture={handleKeyDownCapture}
	class="dash-panel-root"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={0}
	width-request={gridWidth}
	accessible-role="region"
	aria-label="Dashboard, Calendar, and Timers"
>
	<stack
		class="dash-subpage-stack"
		transition-type="slide-left-right"
		transition-duration={scaleDuration(210)}
		vhomogeneous={false}
		hhomogeneous={true}
		interpolate-size={true}
		visible-child-name={dashGrid.activeSubpage === null ? 'root' : 'subpage'}
	>
		<box stack-name="root" orientation="vertical" spacing={10}>
		<!-- ==================== MODERN CC-PARITY HEADER BAR ==================== -->
		{#if dashGrid.editMode}
			{@const selectedDef = dashGrid.selectedId ? getDashWidgetDef(dashGrid.selectedId) : null}
			{@const selectedItem = dashGrid.selectedId
				? dashGrid.items.find((i) => i.id === dashGrid.selectedId)
				: null}
			<box class="dash-header-bar editing" hexpand spacing={10} valign="center">
				<box
					class="dash-header-badge editing"
					width-request={40}
					height-request={40}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<MatIcon name="dashboard_customize" size={19} center class="shell-primary-icon" />
				</box>
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title" ellipsize="end" width-chars={1}>
						Customize Dashboard
					</label>
					<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
						{selectedDef && selectedItem
							? `${selectedDef.label} (${selectedItem.span}×${selectedItem.rowSpan}) · Drag or pull edge`
							: 'Drag widgets · Pull edge or corner to resize'}
					</label>
				</box>
				<box spacing={6} valign="center" hexpand={false}>
					{#if dashGrid.canUndo}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							focusable
							aria-label="Undo dashboard layout change"
							tooltip="Undo (Ctrl+Z)"
							onclick={() => dashGrid.undo()}
						>
							<MatIcon name="undo" size={15} center />
						</button>
					{/if}
					{#if dashGrid.availableToAdd.length > 0}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							focusable
							aria-label="Add dashboard widget"
							tooltip="Add Widget"
							onclick={() => dashGrid.openSubpage(DASH_ADD_SUBPAGE_ID)}
						>
							<MatIcon name="add" size={16} center />
						</button>
					{/if}
					<button
						class="shell-icon-btn sm"
						width-request={32}
						height-request={32}
						focusable
						aria-label="Reset dashboard layout"
						tooltip="Reset Default Layout"
						onclick={() => dashGrid.reset()}
					>
						<MatIcon name="restart_alt" size={15} center />
					</button>
					<button
						class="shell-icon-btn sm on"
						width-request={32}
						height-request={32}
						focusable
						aria-label="Done customizing dashboard"
						tooltip="Done Editing"
						onclick={() => {
							dashGrid.toggleEditMode(false);
							resetDragState();
						}}
					>
						<MatIcon name="check" size={16} center />
					</button>
				</box>
			</box>
		{:else}
			<box class="dash-header-bar" hexpand spacing={10} valign="center">
				<box
					class="dash-header-badge"
					width-request={40}
					height-request={40}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<MatIcon name="calendar_today" size={18} center class="shell-primary-icon" />
				</box>
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title shell-num" ellipsize="end" width-chars={1}>
						{headerShortDate}
					</label>
					<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
						{todaySublabelDec?.headerText ||
							todaySublabelDec?.subLabel ||
							(todayEventsCount > 0
								? `${todayEventsCount} ${todayEventsCount === 1 ? 'event' : 'events'} today`
								: 'No events today')}
					</label>
				</box>

				<box spacing={6} hexpand={false} valign="center">
					{#if dashTools.timerRunning}
						<button
							class="dash-quick-pill active"
							hexpand={false}
							focusable
							aria-label="Open running timer"
							tooltip="Timer & Pomodoro"
							onclick={() => dashGrid.openSubpage('timer')}
						>
							<box spacing={4} valign="center">
								<MatIcon name="timer" size={14} />
								<label class="shell-num">{formatMmSs(dashTools.timerRemainingSec)}</label>
							</box>
						</button>
					{:else if !hasTimerWidget}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							valign="center"
							halign="center"
							focusable
							aria-label="Open Timer and Pomodoro"
							tooltip="Timer & Pomodoro"
							onclick={() => dashGrid.openSubpage('timer')}
						>
							<MatIcon name="timer" size={16} />
						</button>
					{/if}

					{#if dashTools.swRunning}
						<button
							class="dash-quick-pill active"
							hexpand={false}
							focusable
							aria-label="Open running stopwatch"
							tooltip="Stopwatch"
							onclick={() => dashGrid.openSubpage('stopwatch')}
						>
							<box spacing={4} valign="center">
								<MatIcon name="av_timer" size={14} />
								<label class="shell-num">
									{formatMmSs(Math.floor(dashTools.swElapsedMs / 1000))}
								</label>
							</box>
						</button>
					{:else if !hasStopwatchWidget}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							valign="center"
							halign="center"
							focusable
							aria-label="Open Stopwatch"
							tooltip="Stopwatch"
							onclick={() => dashGrid.openSubpage('stopwatch')}
						>
							<MatIcon name="av_timer" size={16} />
						</button>
					{/if}

					{#each externalTabs as ext (ext.id)}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							valign="center"
							halign="center"
							focusable
							aria-label={`Open ${ext.label}`}
							tooltip={ext.label}
							onclick={() => dashGrid.openSubpage(ext.id)}
						>
							<MatIcon name={ext.icon} size={16} />
						</button>
					{/each}

					<button
						class="shell-icon-btn sm"
						width-request={32}
						height-request={32}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
						focusable
						aria-label="Customize dashboard widgets"
						tooltip="Edit & Customize Layout"
						onclick={() => dashGrid.toggleEditMode(true)}
					>
						<MatIcon name="edit" size={15} />
					</button>
				</box>
			</box>
		{/if}

		{#if dashGrid.lastToast}
			<UndoToast
				id={dashGrid.lastToast.id}
				title={dashGrid.lastToast.title}
				level="info"
				onUndo={dashGrid.lastToast.canUndo && dashGrid.canUndo ? () => dashGrid.undo() : undefined}
				onDismiss={() => dashGrid.dismissToast()}
			/>
		{/if}

		<!-- ==================== 2D 8-COLUMN SPRING DND GRID ==================== -->
		<scrolledwindow
			class="dash-grid-scroll"
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			overlay-scrolling={true}
			propagate-natural-height={true}
			max-content-height={maxGridScrollHeight}
			hexpand
		>
			{#key gridWidth}
				<overlay vexpand valign="start">
					<box
						{@attach dnd.grid}
						class="dash-spring-grid"
						class:is-dragging={draggingId !== null}
						valign="start"
						halign="start"
					>
						{#each dashGrid.placed as item (item.id)}
							{@const def = getDashWidgetDef(item.id)}
							{@const canResizeX = dashGrid.getAllowedSpans(item.id).length > 1}
							{@const canResizeY = dashGrid.getAllowedRowSpans(item.id).length > 1}
							{@const tileH = computeRowSpanHeight(item.rowspan)}
							<box
								{@attach dnd.item(item.id)}
								height-request={tileH}
								overflow="hidden"
								class="dash-tile-wrap"
								class:editing={dashGrid.editMode}
								class:selected={dashGrid.editMode && dashGrid.selectedId === item.id}
								class:dragging={draggingId === item.id}
								class:resizing={resizingId === item.id}
								orientation="vertical"
								spacing={0}
							>
								{#if dashGrid.editMode}
									<ContextMenu
										label={`${def?.label ?? item.id} widget options`}
										items={buildEditWidgetMenu(item.id, item.span, item.rowspan)}
										onbind={(api) => widgetCtxMenus.set(item.id, api)}
									/>
								{/if}

								<overlay vexpand valign="fill" hexpand>
									<box
										class="dash-tile-content"
										orientation="vertical"
										vexpand
										valign="fill"
										hexpand
										overflow="hidden"
										can-target={!dashGrid.editMode}
									>
										{@render renderWidgetBody(item.id, item.span, item.rowspan)}
									</box>

									{#if dashGrid.editMode}
										<overlay
											type="overlay"
											class="dash-edit-overlay"
											vexpand
											valign="fill"
											hexpand
											cursor={draggingId === item.id ? 'grabbing' : 'grab'}
											tooltip="{def?.label ?? item.id} ({item.span}×{item.rowspan}) · Drag to move · Pull right, bottom, or corner to resize"
											{@attach contextMenuTrigger(() => widgetCtxMenus.get(item.id))}
										>
											<box type="child" hexpand vexpand />

											<!-- Hover micro-remove button (NO Pin button!) -->
											{#if dashGrid.items.length > 1}
												<box
													type="overlay"
													class="dash-edit-capsule"
													halign="end"
													valign="start"
													margin-top={5}
													margin-end={14}
												>
													<button
														class="dash-edit-remove"
														focusable
														aria-label={`Remove ${def?.label ?? item.id} widget`}
														tooltip={`Remove ${def?.label ?? item.id}`}
														onclick={() => dashGrid.removeWidget(item.id)}
													>
														<MatIcon name="close" size={12} center />
													</button>
												</box>
											{/if}

											<!-- Right-edge vertical resize hairline -->
											{#if canResizeX}
												<box
													type="overlay"
													class="dash-resize-x"
													valign="fill"
													halign="end"
													margin-bottom={canResizeY ? 18 : 0}
													cursor="ew-resize"
													tooltip="Drag right edge to resize width ({item.span}/8)"
												>
													<box class="dash-resize-pill-x" hexpand valign="center" halign="end" />
												</box>
											{/if}

											<!-- Bottom-edge horizontal resize hairline -->
											{#if canResizeY}
												<box
													type="overlay"
													class="dash-resize-y"
													halign="fill"
													valign="end"
													margin-end={canResizeX ? 18 : 0}
													cursor="ns-resize"
													tooltip="Drag bottom edge to resize height ({item.rowspan} rows)"
												>
													<box class="dash-resize-pill-y" vexpand halign="center" valign="end" />
												</box>
											{/if}

											<!-- Bottom-right corner 2-axis L-grip -->
											{#if canResizeX && canResizeY}
												<box
													type="overlay"
													class="dash-resize-xy"
													halign="end"
													valign="end"
													cursor="nwse-resize"
													tooltip="Drag corner to resize width & height ({item.span}×{item.rowspan})"
												>
													<box class="dash-resize-corner-grip" halign="end" valign="end" />
												</box>
											{/if}
										</overlay>
									{/if}
								</overlay>
							</box>
						{/each}
					</box>

					<!-- Unclipped GPU-Transformed 2D DnD & Resize Overlay -->
					<box type="overlay" can-target={false} {@attach dnd.overlay}>
						{#if (draggingId && !settlingDrag) || (resizingId && !settlingResize)}
							<box {@attach dnd.dropShadow} class="dash-drop-shadow" can-target={false} />
						{/if}

						{#if resizingId}
							{@const rDef = getDashWidgetDef(resizingId)}
							<box
								{@attach dnd.resizeGhost}
								class="dash-resize-ghost"
								orientation="vertical"
								valign="fill"
								can-target={false}
							>
								<box hexpand vexpand spacing={8} halign="center" valign="center">
									<MatIcon name={rDef?.icon ?? 'widgets'} size={18} class="shell-primary-icon" />
									<label class="shell-pop-title" ellipsize="end" width-chars={1}>
										{rDef?.label ?? resizingId}
									</label>
									<label class="dash-resize-hud shell-num">
										{resizePreviewSpan}×{resizePreviewRowSpan}
									</label>
								</box>
								{#if activeResizeAxis === 'y' || activeResizeAxis === 'xy'}
									<box class="dash-resize-pill-y active" halign="center" valign="end" margin-bottom={4} />
								{/if}
							</box>
						{/if}

						{#if draggingId}
							{@const dragItem = dashGrid.items.find((i) => i.id === draggingId)}
							<box
								{@attach dnd.floatingCard}
								class="dash-drag-overlay"
								class:settling={settlingDrag}
								orientation="vertical"
								can-target={false}
							>
								{#if dragItem}
									{@render renderWidgetBody(dragItem.id, dragItem.span, dragItem.rowSpan)}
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
			class="dash-subpage-wrap"
			orientation="vertical"
			spacing={10}
		>
			{#if renderedSubpage === DASH_ADD_SUBPAGE_ID}
				<PopoverHeader
					title="Add Widget"
					subtitle="Choose a widget to add to your dashboard"
					showBack={true}
					onback={handleBack}
				/>
				{#if dashGrid.availableToAdd.length === 0}
					<box class="shell-card compact" halign="center" valign="center" height-request={88}>
						<label class="shell-pop-sub">All available dashboard widgets are already placed.</label>
					</box>
				{:else}
					<box class="shell-card compact" orientation="vertical" spacing={4}>
						{#each dashGrid.availableToAdd as wDef (wDef.id)}
							<button
								class="shell-list-btn"
								focusable
								aria-label={`Add ${wDef.label} widget`}
								onclick={() => {
									dashGrid.addWidget(wDef.id);
									handleBack();
								}}
							>
								<box hexpand spacing={10} valign="center">
									<box
										class="cc-icon-badge"
										width-request={32}
										height-request={32}
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
									>
										<MatIcon name={wDef.icon} size={17} center />
									</box>
									<box orientation="vertical" spacing={1} hexpand valign="center">
										<box spacing={6} valign="center">
											<label xalign={0} class="dash-card-title">{wDef.label}</label>
											<label class="shell-badge shell-num">
												{wDef.defaultSpan}×{wDef.defaultRowSpan}
											</label>
										</box>
										<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
											{wDef.description}
										</label>
									</box>
									<MatIcon name="add_circle" size={18} class="shell-primary-icon" />
								</box>
							</button>
						{/each}
					</box>
				{/if}
			{:else if renderedSubpage === 'timer'}
				<PopoverHeader
					title="Timer & Pomodoro"
					subtitle="Countdown presets and focus cycles"
					showBack={true}
					onback={handleBack}
				/>
				{@render renderTimerCard(8, 3)}
			{:else if renderedSubpage === 'stopwatch'}
				<PopoverHeader
					title="Stopwatch"
					subtitle="Precision elapsed time and lap splits"
					showBack={true}
					onback={handleBack}
				/>
				{@render renderStopwatchCard(8, 3)}
			{:else if renderedSubpage !== null}
				{@const activeSub = renderedSubpage}
				{@const subHandle = resolveHandle(activeSub)}
				{@const subLabel = subHandle?.def.meta?.label ?? activeSub}
				{#if extSubLoading}
					<PopoverHeader title={subLabel} showBack={true} onback={handleBack} />
					<box spacing={8} halign="center" valign="center" height-request={120}>
						<spinner spinning={true} />
						<label class="shell-pop-sub">Loading {subLabel}…</label>
					</box>
				{:else if extSubComp}
					<ShellBoundary name={subLabel} variant="card">
						{@const SubComp = extSubComp}
						<SubComp
							ctx={activeCtx}
							config={subHandle?.config ?? {}}
							presentation="subpage"
							onBack={handleBack}
							onback={handleBack}
							onClose={handleClose}
							onclose={handleClose}
						/>
					</ShellBoundary>
				{:else}
					<PopoverHeader title={subLabel} showBack={true} onback={handleBack} />
					<box class="shell-card compact" orientation="vertical" spacing={8}>
						<label xalign={0} class="shell-pop-sub" wrap max-width-chars={44}>
							{extSubError ?? `${subLabel} view is unavailable.`}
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
