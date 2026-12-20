<script lang="ts">
	/**
	 * Customizable 2D Bento Dashboard Panel (`src/modules/dash/DashPanel.svelte`).
	 *
	 * - Responsive 8-column spring DnD grid (`createSortableGrid`) with live drag, 2D resize,
	 *   + Add drawer, Undo, and Reset — matching Control Center's edit ergonomics.
	 * - Tab-free clean header with instant drill-down into Calendar, Focus, and World Clocks.
	 * - Square gauge Timer tile (`3×3`), multi-city World Clocks strip with live sky icons/temps,
	 *   interactive Month Calendar, Media Player, System Glance, and optional Stopwatch/Battery.
	 */
	import { untrack } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { createSortableGrid } from '#ui/gestures';
	import {
		isFocusedEditable,
		isPointerInsideButton,
		isWidgetRtl,
		pickWidgetHasClass,
		setup,
		SignalScope
	} from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext, PresentationMode } from '#host';
	import type {
		BatteryContract,
		CalendarContract,
		CalendarDayDecoration,
		CalendarEvent,
		CalendarFeaturedCard,
		CalendarFeaturedRow,
		MediaContract,
		NotificationsContract,
		SessionContract
	} from './deps.types.ts';
	import {
		batteryLevelIcon,
		ContextMenu,
		contextMenuTrigger,
		CoverImage,
		MatIcon,
		ShellBoundary,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import CalendarWidget from './CalendarWidget.svelte';
	import FocusView from './FocusView.svelte';
	import ProgressRing from './ProgressRing.svelte';
	import WorldClockView from './WorldClockView.svelte';
	import {
		computeDashGridWidth,
		DASH_COL_GAP,
		DASH_GRID_COLS,
		DASH_ROW_GAP,
		DASH_ROW_HEIGHT,
		dashGrid
	} from './dash-grid.svelte.ts';
	import {
		dashTools,
		formatMmSs,
		formatScreenTime,
		formatStopwatch,
		isSafeMeetingUrl,
		openMeetingUrl
	} from './dash-tools.svelte.ts';
	import { worldCitySky } from './world-cities.svelte.ts';

	interface SubviewDef {
		id: string;
		label: string;
		icon: string;
	}

	const SUBVIEW_META: Record<string, { label: string; icon: string }> = {
		calendar: { label: 'Calendar', icon: 'calendar_month' },
		focus: { label: 'Focus & Stopwatch', icon: 'timer' },
		world: { label: 'World Clocks', icon: 'public' }
	};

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
	const cfg = $derived(dashTools.config);
	const calendar = $derived(activeCtx?.useOptional<CalendarContract>('calendar') ?? dashTools.calendar);
	const notifications = $derived(
		activeCtx?.useOptional<NotificationsContract>('notifications') ?? dashTools.notifications
	);
	const session = $derived(activeCtx?.useOptional<SessionContract>('session') ?? dashTools.session);
	const battery = $derived(activeCtx?.useOptional<BatteryContract>('battery') ?? dashTools.battery);
	const media = $derived(activeCtx?.useOptional<MediaContract>('media') ?? dashTools.media);
	const gridWidth = $derived(computeDashGridWidth(monitorWidth));
	const maxBodyHeight = $derived(
		presentation === 'standalone' ? undefined : Math.max(460, Math.min(760, Math.floor((monitorHeight || 1080) - 128)))
	);

	let panelRoot: any = null;
	let panelMapped = $state(false);
	let now = $state(new Date());
	const isSessionPaused = $derived(Boolean(session?.dpmsOff || session?.suspended || session?.locked));
	let copiedRowId = $state<string | null>(null);
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;
	let addDrawerOpen = $state(false);
	let loadedExt = $state.raw<Record<string, any>>({});
	let extError = $state<Record<string, string>>({});
	const loadingExt = new Set<string>();
	const cardCtxMenus = new Map<string, ContextMenuApi>();

	// 2D Drag & Fluid Resize state
	let draggingId = $state<string | null>(null);
	let settlingDrag = $state(false);
	let resizingId = $state<string | null>(null);
	let activeResizeAxis = $state<'x' | 'y' | 'xy' | null>(null);
	let settlingResize = $state(false);
	let resizePreviewSpan = $state<number>(3);
	let resizePreviewRowSpan = $state<number>(2);

	const resolveHandle = (id: string): ActiveModuleHandle | undefined =>
		activeCtx?.getChildModule(id) ?? activeCtx?.getActiveModules().find((m) => m.id === id);

	const externalTabs = $derived.by(() => {
		const out: Array<SubviewDef & { handle: ActiveModuleHandle }> = [];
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

	function mapTabId(raw: string | null | undefined): string {
		const clean = (raw ?? '').trim();
		if (!clean || clean === 'today' || clean === 'overview' || clean === 'edit' || clean === 'add') {
			return 'today';
		}
		if (clean === 'calendar' || clean === 'world') return clean;
		if (clean === 'focus' || clean === 'clock-tools' || clean === 'timer' || clean === 'stopwatch') {
			return 'focus';
		}
		return externalTabs.some((t) => t.id === clean) ? clean : 'today';
	}

	const activeTab = $derived(mapTabId(dashTools.activeTab));
	const subviewMeta = $derived.by(() => {
		if (activeTab === 'today') return null;
		const ext = externalTabs.find((t) => t.id === activeTab);
		if (ext) return { label: ext.label, icon: ext.icon };
		return SUBVIEW_META[activeTab] ?? { label: activeTab, icon: 'widgets' };
	});

	function isPointerInsideResizeHandle(gridWidget: any, sx: number, sy: number): boolean {
		return pickWidgetHasClass(gridWidget, sx, sy, [
			'dash-resize-handle-zone',
			'dash-resize-pill',
			'dash-resize-bottom-zone',
			'dash-resize-pill-y',
			'dash-resize-corner-zone',
			'dash-resize-corner-grip'
		]);
	}

	function detectResizeAxis(gridWidget: any, sx: number, sy: number): 'x' | 'y' | 'xy' | null {
		if (pickWidgetHasClass(gridWidget, sx, sy, ['dash-resize-corner-zone', 'dash-resize-corner-grip'])) {
			return 'xy';
		}
		if (pickWidgetHasClass(gridWidget, sx, sy, ['dash-resize-bottom-zone', 'dash-resize-pill-y'])) {
			return 'y';
		}
		if (pickWidgetHasClass(gridWidget, sx, sy, ['dash-resize-handle-zone', 'dash-resize-pill'])) {
			return 'x';
		}
		return null;
	}

	function makeDndController(width: number) {
		return createSortableGrid<string>({
			cols: DASH_GRID_COLS,
			fixedWidth: width,
			rowHeight: DASH_ROW_HEIGHT,
			colGap: DASH_COL_GAP,
			rowGap: DASH_ROW_GAP,
			resizeAxes: 'xy',
			resizeEdgeWidth: 26,
			resizeBottomHeight: 22,
			dropOutBoundsMargin: 14,
			enabled: () => dashGrid.editMode && activeTab === 'today',
			getItems: () => dashGrid.items,
			getAllowedSpans: (id) => dashGrid.getAllowedSpans(id),
			getAllowedRowSpans: (id) => dashGrid.getAllowedRowSpans(id),
			getSelectedId: () => dashGrid.selectedId,
			isIgnoredTarget: isPointerInsideButton,
			isResizeHandle: isPointerInsideResizeHandle,
			isResizeHandleAxis: detectResizeAxis,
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
			onResizeStart: (id, initialSpan) => {
				dashGrid.selectedId = id;
				resizingId = id;
				activeResizeAxis ??= 'x';
				settlingResize = false;
				resizePreviewSpan = initialSpan;
				const item = dashGrid.items.find((i) => i.id === id);
				resizePreviewRowSpan = item?.rowSpan ?? 1;
			},
			onResizeStart2D: (id, initialSpan, initialRowSpan, axis) => {
				dashGrid.selectedId = id;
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
				dashGrid.setSpan(id, targetSpan);
			},
			onResizeCommit2D: (id, targetSpan, targetRowSpan) => {
				settlingResize = true;
				dashGrid.setSpan2D(id, targetSpan, targetRowSpan);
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
				dashGrid.removeWidget(id);
			},
			onUndo: () => {
				dashGrid.undo();
			},
			onEscape: () => {
				if (dashGrid.selectedId) {
					dashGrid.selectedId = null;
				} else {
					exitEditMode();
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

	function exitEditMode(): void {
		addDrawerOpen = false;
		dashGrid.toggleEditMode(false);
		resetDragState();
	}

	$effect(() => {
		void dashGrid.items;
		const editing = dashGrid.editMode;
		const tab = activeTab;
		untrack(() => {
			dnd.sync();
			if (!editing || tab !== 'today') {
				dashGrid.selectedId = null;
				addDrawerOpen = false;
				dnd.cancel();
				cardCtxMenus.clear();
			}
		});
	});

	$effect(() => {
		const isOpen = Boolean(active) && panelMapped;
		const reqSub = subpage;
		if (!isOpen) {
			untrack(() => {
				dashTools.setPanelOpen(false);
				exitEditMode();
			});
			return;
		}
		untrack(() => {
			dashGrid.ensureInitialized();
			dashTools.setPanelOpen(true);
			worldCitySky.ensureLoaded(dashTools.worldClocks);
			if (reqSub) {
				const clean = reqSub.trim();
				dashTools.activeTab = mapTabId(clean);
				dashGrid.toggleEditMode(clean === 'edit' || clean === 'add');
				if (clean === 'add') addDrawerOpen = true;
			} else {
				dashTools.activeTab = mapTabId(dashTools.activeTab);
				dashGrid.toggleEditMode(false);
			}
		});
		return () => {
			untrack(() => {
				dashTools.setPanelOpen(false);
				exitEditMode();
			});
		};
	});

	// 0 Hz idle clock: tick at 1 Hz only while Dash is open/visible, awake, on Today, and seconds are shown;
	// otherwise align cleanly to minute boundaries while open on Today.
	$effect(() => {
		const isVisibleToday = Boolean(active) && panelMapped && !isSessionPaused && activeTab === 'today';
		if (!isVisibleToday) return;
		now = new Date();
		if (cfg.showSeconds) {
			const tid = setInterval(() => (now = new Date()), 1000);
			return () => clearInterval(tid);
		}
		let tid: ReturnType<typeof setTimeout> | null = null;
		let cancelled = false;
		const scheduleNextMinute = () => {
			if (cancelled) return;
			const d = new Date();
			const ms = Math.max(500, (60 - d.getSeconds()) * 1000 - d.getMilliseconds() + 50);
			tid = setTimeout(() => {
				tid = null;
				if (cancelled) return;
				now = new Date();
				scheduleNextMinute();
			}, ms);
		};
		scheduleNextMinute();
		return () => {
			cancelled = true;
			if (tid !== null) clearTimeout(tid);
		};
	});

	$effect(() => {
		void isSessionPaused;
		untrack(() => dashTools.syncPowerState());
	});

	$effect(() => {
		if (!active) return;
		worldCitySky.ensureLoaded(dashTools.worldClocks);
	});

	$effect(() => {
		const tab = activeTab;
		const ext = externalTabs.find((t) => t.id === tab);
		const loader = ext?.handle.surfaces?.detail ?? ext?.handle.surfaces?.panel;
		if (!ext || !loader || loadedExt[tab] || loadingExt.has(tab)) return;
		loadingExt.add(tab);
		void Promise.resolve()
			.then(() => loader())
			.then((mod: any) => {
				const comp = mod?.default ?? mod;
				if (comp) loadedExt = { ...loadedExt, [tab]: comp };
				else extError = { ...extError, [tab]: `${ext.label} did not export a component.` };
			})
			.catch((err: unknown) => {
				extError = { ...extError, [tab]: err instanceof Error ? err.message : String(err) };
			})
			.finally(() => loadingExt.delete(tab));
	});

	const todayKey = $derived(
		`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
	);
	const heroTime = $derived(
		now.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			...(cfg.showSeconds ? { second: '2-digit' } : {}),
			hour12: !dashTools.format24h
		})
	);
	const heroDate = $derived(
		now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
	);
	const todaySublabel = $derived.by<CalendarDayDecoration | null>(() => {
		void calendar?.revision;
		return (calendar?.getDayDecorations(todayKey, now) ?? []).find((d) => d.slot === 'sublabel') ?? null;
	});
	const todayFeaturedCards = $derived.by<CalendarFeaturedCard[]>(() => {
		void calendar?.revision;
		return calendar?.getFeaturedCards(todayKey, now) ?? [];
	});
	const nextMeeting = $derived.by<CalendarEvent | null>(() => {
		void calendar?.revision;
		const ev = calendar?.nextMeeting ?? null;
		return ev && ev.endMs > now.getTime() ? ev : null;
	});
	const nextMeetingCountdown = $derived.by(() => {
		if (!nextMeeting) return '';
		const diffMs = nextMeeting.startMs - now.getTime();
		if (diffMs <= 0) return 'Live now';
		const mins = Math.ceil(diffMs / 60_000);
		if (mins < 60) return `In ${mins}m`;
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		return m > 0 ? `In ${h}h ${m}m` : `In ${h}h`;
	});

	const worldDisplays = $derived(dashTools.getWorldClockDisplays(now));
	const quickTimerProgress = $derived(
		dashTools.timerTotalSec > 0
			? Math.max(0, Math.min(1, 1 - dashTools.timerRemainingSec / dashTools.timerTotalSec))
			: 0
	);
	const hasMedia = $derived(Boolean(media && (media.playing || media.title?.trim())));
	const batteryPct = $derived(Math.round(battery?.percent ?? 0));
	const batteryIcon = $derived(
		battery?.present ? batteryLevelIcon(batteryPct, Boolean(battery.charging)) : 'power'
	);

	const formatEventStart = (ev: CalendarEvent): string =>
		ev.allDay
			? 'All day'
			: new Date(ev.startMs).toLocaleTimeString(undefined, {
					hour: '2-digit',
					minute: '2-digit',
					hour12: !dashTools.format24h
				});

	function formatRemainingSec(sec: number | null | undefined): string {
		if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
		const mins = Math.round(sec / 60);
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h ${m}m`;
	}

	function getCardMeta(id: string): { label: string; icon: string; description: string } {
		const d = dashGrid.getWidgetDef(id);
		if (d) return { label: d.label, icon: d.icon, description: d.description };
		return { label: id, icon: 'widgets', description: '' };
	}

	function selectTab(tabId: string): void {
		dashTools.activeTab = tabId;
		if (tabId !== 'today') exitEditMode();
	}

	function handleClose(): void {
		exitEditMode();
		(onClose ?? onclose)?.();
		if (!onClose && !onclose) activeCtx?.emit('panel:close', { id: 'dash' });
	}

	function handleBack(): void {
		const cb = onBack ?? onback;
		if (cb) cb();
		else if (activeTab !== 'today') selectTab('today');
		else handleClose();
	}

	function handleCopyRow(row: CalendarFeaturedRow): void {
		const text = row.copyText || `${row.label}: ${row.value}`;
		clipboard.writeText(text);
		copiedRowId = row.id;
		announce(panelRoot, `Copied ${text}`, 'medium');
		if (copiedTimer !== null) clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => {
			copiedTimer = null;
			if (copiedRowId === row.id) copiedRowId = null;
		}, 1400);
	}

	async function handleJoinMeeting(ev: CalendarEvent): Promise<void> {
		if (!isSafeMeetingUrl(ev.meetingUrl)) return;
		if (await openMeetingUrl(ev.meetingUrl)) {
			announce(panelRoot, `Joining ${ev.title}`, 'medium');
			handleClose();
		}
	}

	function buildEditCardMenu(id: string, currentSpan: number, currentRowSpan: number): ContextMenuItem[] {
		const allowed = dashGrid.getAllowedSpans(id);
		const allowedRows = dashGrid.getAllowedRowSpans(id);
		const items: ContextMenuItem[] = [
			...allowed.map((sp) => ({
				id: `span-${sp}`,
				label: `Width: ${sp}/8`,
				icon: 'straighten',
				checked: currentSpan === sp,
				action: () => dashGrid.setSpan(id, sp)
			})),
			...(allowedRows.length > 1
				? [
						{ id: 'sep-row', label: '', separator: true },
						...allowedRows.map((rs) => ({
							id: `rspan-${rs}`,
							label: `Height: ${rs} row${rs > 1 ? 's' : ''}`,
							icon: 'unfold_more',
							checked: currentRowSpan === rs,
							action: () => dashGrid.setSpan2D(id, currentSpan, rs)
						}))
					]
				: [])
		];
		if (dashGrid.items.length > 1) {
			items.push(
				{ id: 'sep-rem', label: '', separator: true },
				{
					id: 'remove',
					label: 'Remove from Dash',
					icon: 'delete',
					danger: true,
					action: () => dashGrid.removeWidget(id)
				}
			);
		}
		return items;
	}

	function handleKeyDownCapture(e: { key: string; altKey?: boolean; ctrlKey?: boolean }): boolean {
		if (e.key === 'Escape') {
			if (addDrawerOpen) {
				addDrawerOpen = false;
				return true;
			}
			if (dashGrid.editMode) {
				if (dashGrid.selectedId) dashGrid.selectedId = null;
				else exitEditMode();
				return true;
			}
			if (isFocusedEditable(panelRoot)) return false;
			if (activeTab !== 'today') {
				selectTab('today');
				return true;
			}
			handleClose();
			return true;
		}
		const backKey = isWidgetRtl(panelRoot) ? 'ArrowRight' : 'ArrowLeft';
		if (e.altKey && e.key === backKey && activeTab !== 'today') {
			selectTab('today');
			return true;
		}
		if (e.ctrlKey && (e.key === 'z' || e.key === 'Z') && dashGrid.editMode && dashGrid.undo()) {
			announce(panelRoot, 'Undid Dash layout change', 'medium');
			return true;
		}
		return false;
	}

	const attachPanelRoot = setup((widget: any) => {
		panelRoot = widget;
		const scope = new SignalScope();
		panelMapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => {
			panelMapped = true;
		});
		scope.connect(widget, 'unmap', () => {
			panelMapped = false;
		});
		return () => {
			scope.dispose();
			panelMapped = false;
			if (copiedTimer !== null) clearTimeout(copiedTimer);
			copiedTimer = null;
			if (panelRoot === widget) panelRoot = null;
		};
	});
</script>

{#snippet renderBentoCard(cardId: string, span: number, rowSpan: number)}
	{#if cardId === 'clock'}
		{#if rowSpan === 1}
			<box class="shell-card dash-card dash-hero-card" orientation="vertical" spacing={2} vexpand valign="center" hexpand>
				<centerbox hexpand>
					<button
						type="start"
						class="dash-hero-time-btn"
						hexpand={false}
						valign="center"
						focusable
						aria-label={`Time ${heroTime}. Toggle 12 or 24 hour format`}
						tooltip="Click to toggle 12h / 24h"
						onclick={() => dashTools.toggleFormat24h()}
					>
						<label xalign={0} class="dash-card-title shell-num">{heroTime}</label>
					</button>
					{#if span > 3}
						<box type="end" class="dash-wellbeing-pill" spacing={4} valign="center" hexpand={false}>
							<MatIcon name="hourglass_top" size={12} class="shell-primary-icon" />
							<label class="shell-num">{formatScreenTime(dashTools.activeMinutesToday)}</label>
						</box>
					{/if}
				</centerbox>
				<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
					{span >= 5 ? heroDate : now.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}
				</label>
			</box>
		{:else}
			<box class="shell-card dash-card dash-hero-card" orientation="vertical" spacing={4} vexpand valign="fill" hexpand>
				<centerbox hexpand>
					<button
						type="start"
						class="dash-hero-time-btn"
						hexpand={false}
						valign="center"
						focusable
						aria-label={`Time ${heroTime}. Toggle 12 or 24 hour format`}
						tooltip="Click to toggle 12h / 24h"
						onclick={() => dashTools.toggleFormat24h()}
					>
						<label xalign={0} class="dash-hero-time shell-num" class:compact={span <= 3}>{heroTime}</label>
					</button>
					{#if span > 3}
						<box type="end" class="dash-wellbeing-pill" spacing={5} valign="center" hexpand={false}>
							<MatIcon name="hourglass_top" size={13} class="shell-primary-icon" />
							<label class="shell-num">{formatScreenTime(dashTools.activeMinutesToday)} today</label>
						</box>
					{/if}
				</centerbox>
				<box orientation="vertical" spacing={2} vexpand valign="center">
					<label xalign={0} class="dash-hero-date" ellipsize="end" width-chars={1}>{heroDate}</label>
					{#if todaySublabel}
						<label xalign={0} class="dash-hero-sub" ellipsize="end" width-chars={1}>
							{todaySublabel.headerText || todaySublabel.subLabel || ''}
						</label>
					{/if}
				</box>
				{#if nextMeeting && (rowSpan >= 3 || !todaySublabel)}
					<separator class="shell-divider"></separator>
					<centerbox class="dash-next-meeting" hexpand>
						<box type="start" spacing={7} valign="center" hexpand>
							<MatIcon name={nextMeeting.meetingUrl ? 'videocam' : 'event'} size={15} class="shell-primary-icon" />
							<label xalign={0} class="dash-next-title" hexpand ellipsize="end" width-chars={1}>
								{nextMeeting.title} · {formatEventStart(nextMeeting)} ({nextMeetingCountdown})
							</label>
						</box>
						{#if isSafeMeetingUrl(nextMeeting.meetingUrl)}
							<button
								type="end"
								class="shell-chip sm on dash-join-btn"
								hexpand={false}
								valign="center"
								focusable
								aria-label={`Join ${nextMeeting.title}`}
								onclick={() => void handleJoinMeeting(nextMeeting)}
							>
								Join
							</button>
						{/if}
					</centerbox>
				{/if}
			</box>
		{/if}
	{:else if cardId === 'today-summary'}
		{@const batTime = battery?.charging ? formatRemainingSec(battery.timeToFullSec) : formatRemainingSec(battery?.timeToEmptySec)}
		{#if rowSpan === 1}
			<box class="shell-card dash-card dash-glance-card" orientation="vertical" spacing={4} vexpand valign="center" hexpand>
				<centerbox hexpand>
					<box type="start" spacing={5} valign="center" hexpand>
						<MatIcon name={batteryIcon} size={15} class="shell-primary-icon" />
						<label class="dash-card-title shell-num" ellipsize="end" width-chars={1}>
							{battery?.present ? `${batteryPct}%` : 'Glance'}
						</label>
						{#if notifications && span >= 4}
							<label class="shell-badge shell-num" class:accent={notifications.unreadCount > 0}>
								{notifications.unreadCount > 0 ? `${notifications.unreadCount} unread` : 'Clear'}
							</label>
						{/if}
					</box>
					{#if notifications}
						<button
							type="end"
							class="dash-hdr-icon-btn"
							class:on={notifications.dnd}
							width-request={26}
							height-request={26}
							hexpand={false}
							valign="center"
							focusable
							aria-pressed={notifications.dnd}
							aria-label={notifications.dnd ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
							tooltip="Do Not Disturb"
							onclick={() => void notifications.setDnd(!notifications.dnd)}
						>
							<MatIcon name={notifications.dnd ? 'notifications_off' : 'notifications'} size={13} center />
						</button>
					{/if}
				</centerbox>
				{#if battery?.present}
					<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, batteryPct / 100))}></progressbar>
				{/if}
			</box>
		{:else}
			<box class="shell-card dash-card dash-glance-card" orientation="vertical" spacing={4} vexpand valign="fill" hexpand>
				<centerbox hexpand>
					<box type="start" spacing={6} valign="center" hexpand>
						<MatIcon name={batteryIcon} size={17} class="shell-primary-icon" />
						<label class="dash-card-title shell-num" ellipsize="end" width-chars={1}>
							{battery?.present ? `Battery ${batteryPct}%` : 'System Glance'}
						</label>
					</box>
					{#if battery?.present && battery.powerWatts >= 0.5 && span >= 3}
						<label type="end" class="shell-badge shell-num">{battery.powerWatts.toFixed(1)}W</label>
					{/if}
				</centerbox>
				{#if battery?.present}
					<box orientation="vertical" spacing={3} vexpand valign="center" hexpand>
						<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
							{battery.charging ? 'Charging' : battery.pluggedIn ? 'Plugged in' : 'On battery'}{batTime ? (battery.charging ? ` · ${batTime} to full` : ` · ${batTime} left`) : ''}
						</label>
						<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, batteryPct / 100))}></progressbar>
					</box>
				{/if}
				<centerbox hexpand>
					<box type="start" spacing={5} valign="center">
						{#if notifications}
							<label class="shell-badge shell-num" class:accent={notifications.unreadCount > 0}>
								{notifications.unreadCount > 0 ? `${notifications.unreadCount} unread` : 'Clear'}
							</label>
						{/if}
						{#if session?.powerSaver}
							<label class="shell-badge warn">Eco</label>
						{:else if session && session.thermalState !== 'nominal'}
							<label class="shell-badge warn">{session.thermalState}</label>
						{/if}
					</box>
					{#if notifications}
						<button
							type="end"
							class="dash-preset-chip"
							class:on={notifications.dnd}
							hexpand={false}
							halign="end"
							valign="center"
							focusable
							aria-pressed={notifications.dnd}
							aria-label={notifications.dnd ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
							onclick={() => void notifications.setDnd(!notifications.dnd)}
						>
							<box spacing={4} valign="center">
								<MatIcon name={notifications.dnd ? 'notifications_off' : 'notifications'} size={13} />
								{#if span >= 3}<label>DND</label>{/if}
							</box>
						</button>
					{/if}
				</centerbox>
			</box>
		{/if}
	{:else if cardId === 'calendar'}
		<box class="shell-card dash-card dash-cal-card" orientation="vertical" spacing={0} vexpand valign="fill" hexpand overflow="hidden">
			<scrolledwindow hscrollbar-policy="external" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-width={false} propagate-natural-height={false} min-content-width={0} min-content-height={0} hexpand vexpand>
				<CalendarWidget {calendar} compact={true} dense={span <= 4} />
			</scrolledwindow>
		</box>
	{:else if cardId === 'timer'}
		{@const isSquare = span <= 3}
		{@const ringSize = isSquare ? (rowSpan >= 4 ? 136 : rowSpan === 3 ? 104 : 62) : (rowSpan >= 3 ? 96 : 72)}
		{@const ringStroke = isSquare ? (rowSpan >= 3 ? 8 : 6) : 6}
		{@const modeText = dashTools.timerKind === 'pomodoro' ? (dashTools.pomodoroPhase === 'break' ? 'BREAK' : 'FOCUS') : dashTools.timerRunning ? 'ACTIVE' : 'TIMER'}
		{#if rowSpan === 1}
			<box class="shell-card dash-card dash-focus-card" spacing={8} valign="center" vexpand hexpand>
				<box spacing={6} valign="center" hexpand>
					<MatIcon name={dashTools.timerKind === 'pomodoro' ? 'local_fire_department' : 'timer'} size={15} class="shell-primary-icon" />
					<label xalign={0} class="dash-ring-mini-time shell-num">{formatMmSs(dashTools.timerRemainingSec)}</label>
				</box>
				<box spacing={4} valign="center" hexpand={false}>
					<button
						class="dash-hdr-icon-btn"
						class:on={dashTools.timerRunning}
						width-request={30}
						height-request={28}
						hexpand={false}
						focusable
						aria-label={dashTools.timerRunning ? 'Pause timer' : 'Start timer'}
						onclick={() => dashTools.toggleTimer()}
					>
						<MatIcon name={dashTools.timerRunning ? 'pause' : 'play_arrow'} size={15} center />
					</button>
					{#if span > 3}
						<button class="dash-hdr-icon-btn" width-request={28} height-request={28} hexpand={false} focusable aria-label="Reset timer" tooltip="Reset" onclick={() => dashTools.resetTimer()}>
							<MatIcon name="restart_alt" size={14} center />
						</button>
					{/if}
					{#if span > 2}
						<button class="dash-hdr-icon-btn" width-request={26} height-request={26} hexpand={false} focusable aria-label="Open Focus & Stopwatch view" tooltip="Focus & Stopwatch" onclick={() => selectTab('focus')}>
							<MatIcon name="open_in_full" size={13} center />
						</button>
					{/if}
				</box>
			</box>
		{:else if isSquare}
			<overlay class="shell-card dash-card dash-focus-card square" vexpand valign="fill" hexpand>
				<box type="child" orientation="vertical" spacing={6} halign="center" valign="center" hexpand vexpand>
					<button
						class="dash-gauge-btn"
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
						focusable
						aria-label={dashTools.timerRunning ? `Pause timer (${formatMmSs(dashTools.timerRemainingSec)} left)` : `Start timer (${formatMmSs(dashTools.timerRemainingSec)})`}
						tooltip={dashTools.timerRunning ? 'Click gauge to pause' : 'Click gauge to start'}
						onclick={() => dashTools.toggleTimer()}
					>
						<ProgressRing
							value={quickTimerProgress}
							size={ringSize}
							strokeWidth={ringStroke}
							active={dashTools.timerRunning}
							tone={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'break' ? 'good' : 'primary'}
							label={dashTools.timerLabel}
						>
							<box orientation="vertical" spacing={1} halign="center" valign="center">
								<label class="dash-gauge-time shell-num">{formatMmSs(dashTools.timerRemainingSec)}</label>
								<label class="dash-gauge-mode">{modeText}</label>
							</box>
						</ProgressRing>
					</button>
					<box spacing={6} halign="center" valign="center" hexpand={false}>
						<button
							class="dash-hdr-icon-btn"
							class:on={dashTools.timerRunning}
							width-request={30}
							height-request={28}
							hexpand={false}
							valign="center"
							focusable
							aria-label={dashTools.timerRunning ? 'Pause timer' : 'Start timer'}
							tooltip={dashTools.timerRunning ? 'Pause' : 'Start'}
							onclick={() => dashTools.toggleTimer()}
						>
							<MatIcon name={dashTools.timerRunning ? 'pause' : 'play_arrow'} size={15} center />
						</button>
						<button
							class="dash-hdr-icon-btn"
							width-request={28}
							height-request={28}
							hexpand={false}
							valign="center"
							focusable
							aria-label="Reset timer"
							tooltip="Reset"
							onclick={() => dashTools.resetTimer()}
						>
							<MatIcon name="restart_alt" size={14} center />
						</button>
						{#if span > 2}
							<button
								class="dash-preset-chip"
								class:on={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'focus'}
								hexpand={false}
								valign="center"
								focusable
								aria-label="Start 25 minute Pomodoro"
								onclick={() => dashTools.startPomodoro('focus')}
							>
								25m
							</button>
						{/if}
					</box>
				</box>

				{#if dashTools.pomodoroCycles > 0}
					<label type="overlay" class="shell-badge accent shell-num dash-corner-badge" halign="start" valign="start">
						{dashTools.pomodoroCycles}
					</label>
				{/if}

				<button
					type="overlay"
					class="dash-corner-expand-btn"
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					halign="end"
					valign="start"
					focusable
					aria-label="Open Focus & Stopwatch view"
					tooltip="Focus & Stopwatch"
					onclick={() => selectTab('focus')}
				>
					<MatIcon name="open_in_full" size={13} center />
				</button>
			</overlay>
		{:else}
			<box class="shell-card dash-card dash-focus-card" spacing={10} valign="center" vexpand hexpand>
				<ProgressRing
					value={quickTimerProgress}
					size={ringSize}
					strokeWidth={ringStroke}
					active={dashTools.timerRunning}
					tone={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'break' ? 'good' : 'primary'}
					label={dashTools.timerLabel}
				>
					<label class="dash-ring-mini-time shell-num">{formatMmSs(dashTools.timerRemainingSec)}</label>
				</ProgressRing>
				<box orientation="vertical" spacing={8} hexpand valign="center">
					<centerbox hexpand>
						<box type="start" spacing={6} valign="center">
							<MatIcon name={dashTools.timerKind === 'pomodoro' ? 'local_fire_department' : 'timer'} size={15} class="shell-primary-icon" />
							<label class="dash-card-title" ellipsize="end" width-chars={1}>
								{dashTools.timerKind === 'pomodoro' ? (dashTools.pomodoroPhase === 'break' ? 'Break' : 'Focus') : dashTools.timerLabel}
							</label>
							{#if dashTools.pomodoroCycles > 0}
								<label class="shell-badge accent shell-num">{dashTools.pomodoroCycles}</label>
							{/if}
						</box>
						<button
							type="end"
							class="dash-hdr-icon-btn"
							width-request={26}
							height-request={26}
							hexpand={false}
							valign="center"
							focusable
							aria-label="Open Focus & Stopwatch view"
							tooltip="Focus & Stopwatch"
							onclick={() => selectTab('focus')}
						>
							<MatIcon name="open_in_full" size={13} center />
						</button>
					</centerbox>
					<box spacing={6} valign="center" hexpand={false}>
						<button class="shell-chip sm on" hexpand={false} focusable aria-label={dashTools.timerRunning ? 'Pause timer' : 'Start timer'} onclick={() => dashTools.toggleTimer()}>
							<box spacing={4} valign="center">
								<MatIcon name={dashTools.timerRunning ? 'pause' : 'play_arrow'} size={14} />
								<label>{dashTools.timerRunning ? 'Pause' : 'Start'}</label>
							</box>
						</button>
						<button class="dash-hdr-icon-btn" width-request={28} height-request={28} hexpand={false} focusable aria-label="Reset timer" tooltip="Reset" onclick={() => dashTools.resetTimer()}>
							<MatIcon name="restart_alt" size={14} center />
						</button>
						<button class="dash-preset-chip" class:on={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'focus'} hexpand={false} focusable aria-label="Start 25 minute focus" onclick={() => dashTools.startPomodoro('focus')}>
							25m
						</button>
						{#if span > 4}
							<button class="dash-preset-chip" hexpand={false} focusable aria-label="Start 5 minute timer" onclick={() => dashTools.startTimerSec(300, '5m Timer')}>
								5m
							</button>
						{/if}
					</box>
				</box>
			</box>
		{/if}
	{:else if cardId === 'media'}
		{@const compactMedia = span <= 3 && rowSpan >= 2}
		{#if !hasMedia}
			<box class="shell-card dash-card dash-media-card idle" orientation={compactMedia ? 'vertical' : 'horizontal'} spacing={8} halign="center" valign="center" vexpand hexpand>
				<box class="cc-icon-badge" width-request={rowSpan === 1 ? 30 : 36} height-request={rowSpan === 1 ? 30 : 36} hexpand={false} vexpand={false} valign="center" halign="center">
					<MatIcon name="music_note" size={17} center class="shell-muted" />
				</box>
				<label class="shell-pop-sub" ellipsize="end" width-chars={1}>Nothing playing</label>
			</box>
		{:else if compactMedia}
			<box class="shell-card dash-card dash-media-card" orientation="vertical" spacing={6} vexpand valign="fill" hexpand>
				<box spacing={9} valign="center" hexpand vexpand>
					{#if media?.artLocalPath}
						<CoverImage file={media.artLocalPath} width={40} height={40} radius={10} label="Album art" />
					{:else}
						<box class="cc-icon-badge" width-request={40} height-request={40} hexpand={false} vexpand={false} valign="center">
							<MatIcon name="music_note" size={18} center />
						</box>
					{/if}
					<box orientation="vertical" spacing={1} hexpand valign="center">
						<label xalign={0} class="dash-card-title" hexpand ellipsize="end" width-chars={1}>
							{media?.title || media?.activePlayer?.identity || 'Now Playing'}
						</label>
						<label xalign={0} class="shell-pop-sub" hexpand ellipsize="end" width-chars={1}>
							{media?.artist || media?.album || (media?.playing ? 'Playing' : 'Paused')}
						</label>
					</box>
				</box>
				<box spacing={6} halign="center" valign="center" hexpand={false}>
					{#if span >= 3}
						<button class="dash-hdr-icon-btn" width-request={30} height-request={30} hexpand={false} focusable disabled={!media?.canPrev} aria-label="Previous track" onclick={() => void media?.prev()}>
							<MatIcon name="skip_previous" size={16} center />
						</button>
					{/if}
					<button class="shell-icon-btn sm" class:on={Boolean(media?.playing)} width-request={32} height-request={32} hexpand={false} focusable aria-label={media?.playing ? 'Pause playback' : 'Play playback'} onclick={() => void media?.playPause()}>
						<MatIcon name={media?.playing ? 'pause' : 'play_arrow'} size={17} center />
					</button>
					{#if span >= 3}
						<button class="dash-hdr-icon-btn" width-request={30} height-request={30} hexpand={false} focusable disabled={!media?.canNext} aria-label="Next track" onclick={() => void media?.next()}>
							<MatIcon name="skip_next" size={16} center />
						</button>
					{/if}
				</box>
			</box>
		{:else}
			{@const artSize = rowSpan === 1 ? 36 : 46}
			<box class="shell-card dash-card dash-media-card" spacing={10} valign="center" vexpand hexpand>
				{#if media?.artLocalPath}
					<CoverImage file={media.artLocalPath} width={artSize} height={artSize} radius={10} label="Album art" />
				{:else}
					<box class="cc-icon-badge" width-request={artSize} height-request={artSize} hexpand={false} vexpand={false} valign="center">
						<MatIcon name="music_note" size={19} center />
					</box>
				{/if}
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="dash-card-title" hexpand ellipsize="end" width-chars={1}>
						{media?.title || media?.activePlayer?.identity || 'Now Playing'}
					</label>
					<label xalign={0} class="shell-pop-sub" hexpand ellipsize="end" width-chars={1}>
						{media?.artist || media?.album || (media?.playing ? 'Playing' : 'Paused')}
					</label>
				</box>
				<box spacing={4} valign="center" hexpand={false}>
					{#if span > 2}
						<button class="dash-hdr-icon-btn" width-request={28} height-request={28} hexpand={false} focusable disabled={!media?.canPrev} aria-label="Previous track" onclick={() => void media?.prev()}>
							<MatIcon name="skip_previous" size={16} center />
						</button>
					{/if}
					<button class="shell-icon-btn sm" class:on={Boolean(media?.playing)} width-request={32} height-request={32} hexpand={false} focusable aria-label={media?.playing ? 'Pause playback' : 'Play playback'} onclick={() => void media?.playPause()}>
						<MatIcon name={media?.playing ? 'pause' : 'play_arrow'} size={17} center />
					</button>
					{#if span > 2}
						<button class="dash-hdr-icon-btn" width-request={28} height-request={28} hexpand={false} focusable disabled={!media?.canNext} aria-label="Next track" onclick={() => void media?.next()}>
							<MatIcon name="skip_next" size={16} center />
						</button>
					{/if}
				</box>
			</box>
		{/if}
	{:else if cardId === 'world-clocks'}
		{@const wideStrip = span >= 6}
		{@const maxMini = rowSpan === 1 ? (span >= 7 ? 3 : span >= 4 ? 2 : 1) : wideStrip ? 4 : rowSpan >= 4 ? 5 : rowSpan === 3 ? 3 : 2}
		{@const stripList = worldDisplays.slice(0, maxMini)}
		{#if rowSpan === 1}
			<box class="shell-card dash-card dash-world-mini" spacing={6} vexpand valign="center" hexpand>
				{#if stripList.length === 0}
					<button class="dash-link-btn" hexpand focusable onclick={() => selectTab('world')}>
						Add World Clocks
					</button>
				{:else}
					<grid column-homogeneous column-spacing={6} hexpand vexpand valign="center">
						{#each stripList as wc, colIdx (wc.id)}
							{@const sky = worldCitySky.getForCity(wc)}
							<button col={colIdx} row={0} class="dash-wc-tile row-1" focusable onclick={() => selectTab('world')}>
								<centerbox hexpand>
									<box type="start" spacing={4} valign="center" hexpand>
										<MatIcon
											name={sky ? sky.iconName : wc.isDaytime ? 'wb_sunny' : 'dark_mode'}
											size={13}
											class={sky ? `dash-sky-icon sky-${sky.skyTone}` : `dash-world-icon ${wc.isDaytime ? 'day' : 'night'}`}
										/>
										<label class="dash-wc-city" ellipsize="end" width-chars={1}>{wc.label}</label>
										{#if sky}<label class="dash-wc-temp shell-num">{sky.tempText}</label>{/if}
									</box>
									<label type="end" class="dash-wc-time shell-num">{wc.timeText}</label>
								</centerbox>
							</button>
						{/each}
					</grid>
				{/if}
			</box>
		{:else}
		<box class="shell-card dash-card dash-world-mini" orientation="vertical" spacing={6} vexpand valign="fill" hexpand>
			<centerbox hexpand>
				<box type="start" spacing={6} valign="center">
					<MatIcon name="public" size={15} class="shell-primary-icon" />
					<label class="dash-card-title">World Clocks</label>
					<label class="shell-badge shell-num">{worldDisplays.length}</label>
				</box>
				<button
					type="end"
					class="dash-link-btn"
					hexpand={false}
					halign="end"
					valign="center"
					focusable
					aria-label="Search & manage world clocks"
					onclick={() => selectTab('world')}
				>
					<box spacing={4} valign="center">
						<MatIcon name="travel_explore" size={13} />
						<label>Cities</label>
					</box>
				</button>
			</centerbox>
			{#if stripList.length === 0}
				<box valign="center" vexpand halign="center">
					<label class="shell-pop-sub">No world clocks pinned — click Cities to search worldwide</label>
				</box>
			{:else if wideStrip}
				<grid column-homogeneous column-spacing={8} hexpand vexpand>
					{#each stripList as wc, colIdx (wc.id)}
						{@const sky = worldCitySky.getForCity(wc)}
						<button
							col={colIdx}
							row={0}
							class="dash-wc-tile"
							class:daytime={wc.isDaytime}
							focusable
							aria-label={`${wc.label}, ${wc.timeText}${sky ? `, ${sky.tempText} ${sky.label}` : ''}. Open World Clocks`}
							tooltip={sky ? `${wc.label}: ${sky.label} (${sky.tempText}) · ${wc.offsetText}` : `${wc.label} · ${wc.offsetText}`}
							onclick={() => selectTab('world')}
						>
							<box orientation="vertical" spacing={2} hexpand vexpand valign="center">
								<centerbox hexpand>
									<label type="start" xalign={0} class="dash-wc-city" hexpand ellipsize="end" width-chars={1}>
										{wc.label}
									</label>
									{#if sky}
										<box type="end" spacing={3} valign="center" hexpand={false}>
											<MatIcon name={sky.iconName} size={14} class="dash-sky-icon sky-{sky.skyTone}" />
											<label class="dash-wc-temp shell-num">{sky.tempText}</label>
										</box>
									{:else}
										<MatIcon
											type="end"
											name={wc.isDaytime ? 'wb_sunny' : 'dark_mode'}
											size={13}
											class="dash-world-icon {wc.isDaytime ? 'day' : 'night'}"
										/>
									{/if}
								</centerbox>
								<label xalign={0} class="dash-wc-tile-time shell-num" ellipsize="end" width-chars={1}>
									{wc.timeText}
								</label>
								<centerbox hexpand>
									<label type="start" xalign={0} class="dash-wc-meta shell-num" ellipsize="end" width-chars={1}>
										{wc.offsetText}{wc.dayDeltaText ? ` · ${wc.dayDeltaText}` : ''}
									</label>
									{#if sky}
										<label type="end" class="dash-wc-sky-sub" ellipsize="end" max-width-chars={9}>
											{sky.label}
										</label>
									{/if}
								</centerbox>
							</box>
						</button>
					{/each}
				</grid>
			{:else}
				<box orientation="vertical" spacing={4} vexpand valign="center" hexpand>
					{#each stripList as wc (wc.id)}
						{@const sky = worldCitySky.getForCity(wc)}
						<centerbox class="dash-wc-chip" hexpand>
							<box type="start" spacing={6} valign="center" hexpand>
								<MatIcon
									name={sky ? sky.iconName : wc.isDaytime ? 'wb_sunny' : 'dark_mode'}
									size={14}
									class={sky ? `dash-sky-icon sky-${sky.skyTone}` : `dash-world-icon ${wc.isDaytime ? 'day' : 'night'}`}
								/>
								<label class="dash-wc-city" ellipsize="end" max-width-chars={11}>{wc.label}</label>
								{#if sky}
									<label class="dash-wc-temp shell-num">{sky.tempText}</label>
								{:else}
									<label class="dash-wc-meta shell-num">{wc.offsetText}</label>
								{/if}
							</box>
							<label type="end" class="dash-wc-time shell-num">{wc.timeText}</label>
						</centerbox>
					{/each}
				</box>
			{/if}
		</box>
		{/if}
	{:else if cardId === 'stopwatch'}
		{#if rowSpan === 1}
			<box class="shell-card dash-card dash-focus-card" spacing={8} valign="center" vexpand hexpand>
				<box spacing={6} valign="center" hexpand>
					<MatIcon name="av_timer" size={15} class="shell-primary-icon" />
					<label class="dash-sw-mini-time shell-num">{formatStopwatch(dashTools.swElapsedMs)}</label>
				</box>
				<box spacing={4} valign="center" hexpand={false}>
					<button class="dash-hdr-icon-btn" class:on={dashTools.swRunning} width-request={30} height-request={28} hexpand={false} focusable aria-label={dashTools.swRunning ? 'Pause stopwatch' : 'Start stopwatch'} onclick={() => dashTools.toggleStopwatch()}>
						<MatIcon name={dashTools.swRunning ? 'pause' : 'play_arrow'} size={15} center />
					</button>
					{#if span > 3}
						<button class="dash-hdr-icon-btn" width-request={28} height-request={28} hexpand={false} focusable aria-label="Reset stopwatch" tooltip="Reset" onclick={() => dashTools.resetStopwatch()}>
							<MatIcon name="restart_alt" size={14} center />
						</button>
					{/if}
					{#if span > 2}
						<button class="dash-hdr-icon-btn" width-request={26} height-request={26} hexpand={false} focusable aria-label="Open Focus & Stopwatch view" onclick={() => selectTab('focus')}>
							<MatIcon name="open_in_full" size={13} center />
						</button>
					{/if}
				</box>
			</box>
		{:else}
		<box class="shell-card dash-card dash-focus-card square" orientation="vertical" spacing={8} vexpand valign="fill" hexpand overflow="hidden">
			<centerbox hexpand>
				<box type="start" spacing={5} valign="center" hexpand>
					<MatIcon name="av_timer" size={15} class="shell-primary-icon" />
					<label xalign={0} class="dash-card-title" ellipsize="end" width-chars={1}>Stopwatch</label>
				</box>
				<button
					type="end"
					class="dash-hdr-icon-btn"
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					valign="center"
					focusable
					aria-label="Open Focus & Stopwatch view"
					onclick={() => selectTab('focus')}
				>
					<MatIcon name="open_in_full" size={13} center />
				</button>
			</centerbox>
			<box vexpand valign="center" halign="center">
				<label class="dash-sw-mini-time shell-num">{formatStopwatch(dashTools.swElapsedMs)}</label>
			</box>
			<box spacing={6} halign="center" valign="center" hexpand={false}>
				<button
					class="dash-hdr-icon-btn"
					class:on={dashTools.swRunning}
					width-request={30}
					height-request={28}
					hexpand={false}
					focusable
					aria-label={dashTools.swRunning ? 'Pause stopwatch' : 'Start stopwatch'}
					onclick={() => dashTools.toggleStopwatch()}
				>
					<MatIcon name={dashTools.swRunning ? 'pause' : 'play_arrow'} size={15} center />
				</button>
				<button
					class="dash-hdr-icon-btn"
					width-request={28}
					height-request={28}
					hexpand={false}
					focusable
					disabled={dashTools.swElapsedMs <= 0}
					aria-label="Record lap"
					tooltip="Lap"
					onclick={() => dashTools.lapStopwatch()}
				>
					<MatIcon name="flag" size={14} center />
				</button>
				<button
					class="dash-hdr-icon-btn"
					width-request={28}
					height-request={28}
					hexpand={false}
					focusable
					aria-label="Reset stopwatch"
					tooltip="Reset"
					onclick={() => dashTools.resetStopwatch()}
				>
					<MatIcon name="restart_alt" size={14} center />
				</button>
			</box>
		</box>
		{/if}
	{:else if cardId === 'battery'}
		{@const batTime = battery?.charging ? formatRemainingSec(battery.timeToFullSec) : formatRemainingSec(battery?.timeToEmptySec)}
		<box class="shell-card dash-card dash-glance-card" orientation="vertical" spacing={6} vexpand valign="center" hexpand>
			<centerbox hexpand>
				<box type="start" spacing={6} valign="center">
					<MatIcon name={batteryIcon} size={16} class="shell-primary-icon" />
					<label class="dash-card-title shell-num">{battery?.present ? `${batteryPct}%` : 'Power'}</label>
				</box>
				<label type="end" class="shell-pop-sub shell-num">
					{battery?.present ? (batTime || (battery.charging ? 'Charging' : 'Battery')) : 'AC'}
				</label>
			</centerbox>
			{#if battery?.present}
				<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, batteryPct / 100))}></progressbar>
			{/if}
		</box>
	{:else if cardId === 'featured'}
		{#if todayFeaturedCards.length > 0}
			{@const card = todayFeaturedCards[0]}
			<box class="shell-card dash-card dash-featured-card" class:accent={card.accent !== false} orientation="vertical" spacing={6} vexpand valign="fill" hexpand>
				<centerbox hexpand>
					<box type="start" spacing={8} valign="center" hexpand>
						<box class="cc-icon-badge" width-request={28} height-request={28} hexpand={false} vexpand={false} valign="center">
							<MatIcon name={card.icon || 'auto_awesome'} size={15} center />
						</box>
						<box orientation="vertical" spacing={1} hexpand>
							<label xalign={0} class="dash-card-title" ellipsize="end" width-chars={1}>{card.title}</label>
							{#if card.subtitle}
								<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>{card.subtitle}</label>
							{/if}
						</box>
					</box>
					<box type="end" spacing={4} valign="center" hexpand={false}>
						{#if card.badge}<label class="shell-badge accent shell-num">{card.badge}</label>{/if}
						{#if card.actions}
							{#each card.actions as act (act.id)}
								<button class="dash-mini-btn" hexpand={false} focusable aria-label={act.label} tooltip={act.label} onclick={() => void act.onTrigger()}>
									{#if act.icon}<MatIcon name={act.icon} size={13} center />{:else}<label>{act.label}</label>{/if}
								</button>
							{/each}
						{/if}
					</box>
				</centerbox>
				{#if typeof card.progressFraction === 'number' && Number.isFinite(card.progressFraction)}
					<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, card.progressFraction))}></progressbar>
				{/if}
				{#if card.rows.length > 0}
					<box orientation="vertical" spacing={3}>
						{#each card.rows.slice(0, rowSpan >= 2 ? 3 : 1) as row (row.id)}
							<button class="dash-featured-row" class:highlighted={row.highlighted} class:muted={row.muted} focusable aria-label={`${row.label} ${row.value}. Copy`} tooltip="Click to copy" onclick={() => handleCopyRow(row)}>
								<centerbox hexpand>
									<box type="start" spacing={7} valign="center">
										{#if row.icon}<MatIcon name={row.icon} size={14} class={row.highlighted ? 'shell-primary-icon' : 'shell-muted'} />{/if}
										<label class:shell-muted={row.muted} ellipsize="end" width-chars={1}>{row.label}</label>
									</box>
									<box type="end" spacing={5} valign="center">
										{#if copiedRowId === row.id}<label class="shell-badge success">Copied</label>
										{:else if row.badge}<label class="shell-badge" class:accent={row.highlighted}>{row.badge}</label>{/if}
										<label class="shell-num" class:shell-muted={row.muted}>{row.value}</label>
									</box>
								</centerbox>
							</button>
						{/each}
					</box>
				{/if}
			</box>
		{:else}
			<box class="shell-card dash-card dash-featured-card" orientation="vertical" spacing={4} halign="center" valign="center" vexpand hexpand>
				<label class="dash-card-title">Featured Schedule</label>
				<label class="shell-pop-sub">No active countdown cards today</label>
			</box>
		{/if}
	{/if}
{/snippet}

<box
	{@attach attachPanelRoot}
	{@attach dnd.keyboard}
	onkeydowncapture={handleKeyDownCapture}
	class="dash-panel"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={10}
	width-request={gridWidth}
	accessible-role="region"
	aria-label="Dashboard, Calendar, Focus, and World Clocks"
>
	{#if activeTab !== 'today' && subviewMeta}
		<centerbox class="dash-header" hexpand>
			<box type="start" spacing={8} valign="center">
				<button
					class="dash-hdr-icon-btn"
					width-request={30}
					height-request={30}
					hexpand={false}
					valign="center"
					focusable
					aria-label="Go back"
					tooltip="Back (Esc)"
					onclick={handleBack}
				>
					<MatIcon name="arrow_back" size={16} center />
				</button>
				<MatIcon name={subviewMeta.icon} size={16} class="shell-primary-icon" />
				<label class="dash-header-title" accessible-role="heading">{subviewMeta.label}</label>
			</box>
		</centerbox>
	{:else if dashGrid.editMode}
		{@const selectedItem = dashGrid.selectedId ? dashGrid.items.find((i) => i.id === dashGrid.selectedId) : null}
		<box class="dash-header editing" hexpand spacing={8} valign="center">
			<box class="cc-icon-badge" width-request={32} height-request={32} hexpand={false} vexpand={false} valign="center" halign="center">
				<MatIcon name="dashboard_customize" size={16} center class="shell-primary-icon" />
			</box>
			<box orientation="vertical" spacing={0} hexpand valign="center">
				<label xalign={0} class="dash-header-title" ellipsize="end" width-chars={1} accessible-role="heading">Customize Dash</label>
				<label xalign={0} class="dash-header-sub shell-num" ellipsize="end" width-chars={1}>
					{dashGrid.selectedId
						? `${getCardMeta(dashGrid.selectedId).label}${selectedItem ? ` · ${selectedItem.span}×${selectedItem.rowSpan}` : ''} · Drag or pull grip`
						: 'Drag tiles · Pull edge or corner to resize'}
				</label>
			</box>
			<box spacing={5} valign="center" hexpand={false}>
				{#if dashGrid.hasUndo}
					<button class="dash-hdr-icon-btn" width-request={30} height-request={30} hexpand={false} valign="center" focusable aria-label="Undo Dash change" tooltip="Undo (Ctrl+Z)" onclick={() => dashGrid.undo()}>
						<MatIcon name="undo" size={15} center />
					</button>
				{/if}
				{#if dashGrid.availableToAdd.length > 0}
					<button
						class="dash-hdr-icon-btn"
						class:on={addDrawerOpen}
						width-request={30}
						height-request={30}
						hexpand={false}
						valign="center"
						focusable
						aria-pressed={addDrawerOpen}
						aria-label="Add Dash card"
						tooltip="Add Card"
						onclick={() => (addDrawerOpen = !addDrawerOpen)}
					>
						<MatIcon name={addDrawerOpen ? 'close' : 'add'} size={16} center />
					</button>
				{/if}
				<button class="dash-hdr-icon-btn" width-request={30} height-request={30} hexpand={false} valign="center" focusable aria-label="Reset Dash layout" tooltip="Reset Layout" onclick={() => dashGrid.reset()}>
					<MatIcon name="restart_alt" size={15} center />
				</button>
				<button
					class="shell-icon-btn sm on"
					width-request={30}
					height-request={30}
					hexpand={false}
					valign="center"
					focusable
					aria-label="Done customizing Dash"
					tooltip="Done Editing"
					onclick={exitEditMode}
				>
					<MatIcon name="check" size={15} center />
				</button>
			</box>
		</box>
	{:else}
		<centerbox class="dash-header compact" hexpand>
			<box type="start" spacing={6} valign="center">
				{#if presentation === 'subpage' || onBack || onback}
					<button class="dash-hdr-icon-btn" width-request={28} height-request={28} hexpand={false} focusable aria-label="Go back" tooltip="Back" onclick={handleBack}>
						<MatIcon name="arrow_back" size={15} center />
					</button>
				{/if}
			</box>
			<box type="end" spacing={5} valign="center" hexpand={false}>
				<button class="dash-hdr-icon-btn" width-request={28} height-request={28} hexpand={false} valign="center" focusable aria-label="Customize Dash layout" tooltip="Customize Dash" onclick={() => dashGrid.toggleEditMode(true)}>
					<MatIcon name="edit" size={14} center />
				</button>
			</box>
		</centerbox>
	{/if}

	{#if activeTab === 'today'}
		<scrolledwindow class="dash-bento-scroll" hscrollbar-policy="never" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-height={true} max-content-height={maxBodyHeight} hexpand>
			<box orientation="vertical" spacing={10} hexpand>
				{#if dashTools.activeReminder}
					<centerbox class="shell-card compact dash-reminder-banner">
						<box type="start" spacing={8} valign="center" hexpand>
							<MatIcon name="self_improvement" size={18} class="shell-warn-icon" />
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="dash-card-title">{dashTools.activeReminder.title}</label>
								<label xalign={0} class="shell-pop-sub" wrap max-width-chars={46}>{dashTools.activeReminder.body}</label>
							</box>
						</box>
						<button type="end" class="dash-link-btn" hexpand={false} focusable aria-label="Dismiss wellbeing reminder" onclick={() => dashTools.dismissReminder()}>Dismiss</button>
					</centerbox>
				{/if}

				{#if dashGrid.editMode && addDrawerOpen && dashGrid.availableToAdd.length > 0}
					<box class="shell-card compact dash-add-drawer" orientation="vertical" spacing={6} hexpand>
						<box orientation="vertical" spacing={4} hexpand>
							{#each dashGrid.availableToAdd as defItem (defItem.id)}
								<button
									class="dash-world-preset-btn"
									focusable
									aria-label={`Add ${defItem.label}`}
									onclick={() => {
										dashGrid.addWidget(defItem.id);
										if (dashGrid.availableToAdd.length === 0) addDrawerOpen = false;
									}}
								>
									<centerbox hexpand>
										<box type="start" spacing={8} valign="center" hexpand>
											<MatIcon name={defItem.icon} size={16} class="shell-primary-icon" />
											<box orientation="vertical" spacing={0} hexpand>
												<label xalign={0} class="dash-world-preset-city" ellipsize="end" width-chars={1}>{defItem.label}</label>
												<label xalign={0} class="dash-world-preset-tz shell-muted" ellipsize="end" width-chars={1}>{defItem.description}</label>
											</box>
										</box>
										<box type="end" spacing={6} valign="center" hexpand={false}>
											<label class="shell-badge shell-num">{defItem.defaultSpan}×{defItem.defaultRowSpan}</label>
											<MatIcon name="add_circle" size={16} class="shell-primary-icon" />
										</box>
									</centerbox>
								</button>
							{/each}
						</box>
					</box>
				{/if}

				{#key gridWidth}
					<overlay vexpand valign="start">
						<box {@attach dnd.grid} class="dash-spring-grid" class:is-dragging={draggingId !== null} valign="start" halign="start">
							{#each dashGrid.placed as item (item.id)}
								{@const meta = getCardMeta(item.id)}
								{@const rSpan = item.rowspan ?? item.rowSpan ?? 1}
								{@const canResizeX = dashGrid.getAllowedSpans(item.id).length > 1}
								{@const canResizeY = dashGrid.getAllowedRowSpans(item.id).length > 1}
								{@const isSelected = dashGrid.editMode && dashGrid.selectedId === item.id}
								<box
									{@attach dnd.item(item.id)}
									overflow="hidden"
									class="dash-tile-wrap"
									class:editing={dashGrid.editMode}
									class:compact={item.span <= 2}
									class:row-1={rSpan === 1}
									class:selected={isSelected}
									class:dragging={draggingId === item.id}
									class:resizing={resizingId === item.id}
									orientation="vertical"
									spacing={0}
								>
									{#if dashGrid.editMode}
										<ContextMenu
											label={`${meta.label} card options`}
											items={buildEditCardMenu(item.id, item.span, rSpan)}
											onbind={(api) => cardCtxMenus.set(item.id, api)}
										/>
									{/if}
									<overlay vexpand valign="fill" hexpand>
										<scrolledwindow
											class="dash-tile-viewport"
											hscrollbar-policy="external"
											vscrollbar-policy="external"
											propagate-natural-width={false}
											propagate-natural-height={false}
											min-content-width={0}
											min-content-height={0}
											hexpand
											vexpand
											overflow="hidden"
											can-target={!dashGrid.editMode}
										>
											<box
												class="dash-tile-content"
												overflow="hidden"
												orientation="vertical"
												vexpand
												valign="fill"
												hexpand
												can-target={!dashGrid.editMode}
											>
												<ShellBoundary variant="card" name={meta.label}>
													{@render renderBentoCard(item.id, item.span, rSpan)}
												</ShellBoundary>
											</box>
										</scrolledwindow>

										{#if dashGrid.editMode}
											<overlay
												type="overlay"
												class="dash-edit-overlay"
												vexpand
												valign="fill"
												hexpand
												cursor={draggingId === item.id ? 'grabbing' : 'grab'}
												tooltip="{meta.label} ({item.span}×{rSpan}) · Drag to move · Pull grip to resize"
												{@attach contextMenuTrigger(() => cardCtxMenus.get(item.id))}
											>
												<box type="child" hexpand vexpand />

												{#if dashGrid.items.length > 1}
													<box type="overlay" class="dash-edit-capsule" spacing={1} halign="end" valign="start" margin-top={6} margin-end={6}>
														<button
															class="dash-edit-remove"
															width-request={20}
															height-request={20}
															hexpand={false}
															vexpand={false}
															focusable
															aria-label={`Remove ${meta.label}`}
															tooltip={`Remove ${meta.label}`}
															onclick={() => dashGrid.removeWidget(item.id)}
														>
															<MatIcon name="close" size={12} center />
														</button>
													</box>
												{/if}

												{#if isSelected || resizingId === item.id}
													<label type="overlay" class="dash-edit-size-badge shell-num" halign="start" valign="end" margin-start={8} margin-bottom={6}>
														{item.span}×{rSpan}
													</label>
												{/if}

												{#if canResizeX}
													<box type="overlay" class="dash-resize-handle-zone" valign="fill" halign="end" margin-bottom={canResizeY ? 16 : 0} cursor="ew-resize" tooltip="Drag right edge to resize width">
														<box class="dash-resize-pill" hexpand valign="center" halign="end" />
													</box>
												{/if}

												{#if canResizeY}
													<box type="overlay" class="dash-resize-bottom-zone" valign="end" halign="fill" margin-end={16} cursor="ns-resize" tooltip="Drag bottom edge to resize height">
														<box class="dash-resize-pill-y" vexpand valign="end" halign="center" />
													</box>
													<box type="overlay" class="dash-resize-corner-zone" valign="end" halign="end" cursor="nwse-resize" tooltip="Drag corner to resize">
														<box class="dash-resize-corner-grip" halign="end" valign="end" />
													</box>
												{/if}
											</overlay>
										{/if}
									</overlay>
								</box>
							{/each}
						</box>

						<box type="overlay" can-target={false} {@attach dnd.overlay}>
							{#if (draggingId && !settlingDrag) || (resizingId && !settlingResize)}
								<box {@attach dnd.dropShadow} class="dash-drop-shadow" can-target={false} />
							{/if}

							{#if resizingId}
								{@const rMeta = getCardMeta(resizingId)}
								<box
									{@attach dnd.resizeGhost}
									class="dash-resize-ghost"
									class:axis-x={activeResizeAxis === 'x'}
									class:axis-y={activeResizeAxis === 'y'}
									class:axis-xy={activeResizeAxis === 'xy'}
									valign="fill"
									can-target={false}
								>
									<box hexpand vexpand spacing={8} halign="center" valign="center">
										<MatIcon name={rMeta.icon} size={18} class="shell-primary-icon" />
										{#if resizePreviewSpan >= 3}
											<label class="shell-pop-title" ellipsize="end" width-chars={1}>{rMeta.label}</label>
										{/if}
										<label class="dash-resize-hud shell-num">{resizePreviewSpan}×{resizePreviewRowSpan}</label>
									</box>
								</box>
							{/if}

							{#if draggingId}
								{@const dragItem = dashGrid.items.find((i) => i.id === draggingId)}
								<box {@attach dnd.floatingCard} class="dash-drag-overlay" class:settling={settlingDrag} orientation="vertical" can-target={false}>
									{#if dragItem}
										<ShellBoundary variant="card" name={getCardMeta(dragItem.id).label}>
											{@render renderBentoCard(dragItem.id, dragItem.span, dragItem.rowSpan ?? 1)}
										</ShellBoundary>
									{/if}
								</box>
							{/if}
						</box>
					</overlay>
				{/key}
			</box>
		</scrolledwindow>
	{:else if activeTab === 'calendar'}
		<CalendarWidget {calendar} compact={false} />
	{:else if activeTab === 'focus'}
		<FocusView />
	{:else if activeTab === 'world'}
		<WorldClockView active={Boolean(active) && panelMapped && !isSessionPaused} />
	{:else}
		{@const ext = externalTabs.find((t) => t.id === activeTab)}
		{#if ext}
			{@const ExtComp = loadedExt[ext.id]}
			{#if ExtComp}
				<ShellBoundary name={ext.label} variant="card">
					<ExtComp
						ctx={activeCtx}
						config={ext.handle.config ?? {}}
						presentation="tab"
						active={active && activeTab === ext.id}
						onBack={() => selectTab('today')}
						onback={() => selectTab('today')}
						onClose={handleClose}
						onclose={handleClose}
					/>
				</ShellBoundary>
			{:else if extError[ext.id]}
				<box class="shell-card compact" orientation="vertical" spacing={6}>
					<label class="dash-card-title">{ext.label} unavailable</label>
					<label class="shell-pop-sub" wrap max-width-chars={46}>{extError[ext.id]}</label>
				</box>
			{:else}
				<box spacing={8} halign="center" valign="center" height-request={140}>
					<spinner spinning={true}></spinner>
					<label class="shell-pop-sub">Loading {ext.label}…</label>
				</box>
			{/if}
		{/if}
	{/if}
</box>
