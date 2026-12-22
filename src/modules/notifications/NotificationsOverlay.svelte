<script lang="ts">
	/**
	 * Standalone Notification Popups Overlay (`src/modules/notifications/NotificationsOverlay.svelte`).
	 *
	 * - 100% standalone-capable: requires ONLY the `'notifications'` provider.
	 * - GPU spring entrance (`animateMount` with `fromX`/`fromY` over shared child-transform driver,
	 *   keeping Wayland frosted blur locked 1:1) and smooth slide+fade+collapse exits on manual
	 *   dismiss, action invoke, OTP copy, and auto-expiry.
	 * - GPU `<gsk-canvas>` countdown hairline with cached palette/corner tokens and native VSync
	 *   (0 Hz idle when paused, locked, DPMS-off, persistent, or reduced motion).
	 * - Click-to-open Freedesktop `default` action, explicit pin toggle, clamped long bodies with
	 *   tap-to-expand, draggable `nativeDragSource` thumbnails, and sleek critical accent rail.
	 */
	import { untrack } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce, focusTrap } from '#ui/a11y';
	import { nativeDragSource, swipeToDismiss } from '#ui/gestures';
	import {
		animateMount,
		animateWidgetExit,
		createWidgetAnimator,
		isReducedMotion,
		scaleDuration
	} from '#ui/motion';
	import { MonitorQuery, setup, SignalScope } from '#ui/surface';
	import { blurTarget, desktopStyle } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import type { NotificationEntry } from './deps.types.ts';
	import {
		applyA11yToWindow,
		clearGskSnapshotFunc,
		CoverImage,
		createModalTransition,
		getA11yStore,
		gskFillRoundedRect,
		MatIcon,
		sampleWidgetPalette,
		setGskSnapshotFunc,
		TrayIcon,
		UndoToast,
		type Rgb01,
		type WidgetPalette
	} from '#ui';
	import NotificationsPanel from './NotificationsPanel.svelte';
	import EphemeralSurfaces from './EphemeralSurfaces.svelte';
	import {
		extractProgressValue,
		groupNotifications,
		notifStore,
		resolveNotificationGlyph,
		resolveNotificationIconFile,
		resolveNotificationIconName,
		type NotificationGroup
	} from './state.svelte.ts';

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	const monitorQuery = new MonitorQuery();

	const notifs = $derived(notifStore.getNotifications(ctx));
	const inputMode = $derived(notifStore.getInputMode(ctx));
	const session = $derived(notifStore.getSession(ctx));

	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const isSessionPaused = $derived(
		Boolean(session?.locked || session?.dpmsOff || session?.suspended)
	);
	const privacyMasked = $derived(Boolean(notifs?.privacyMask || session?.locked));

	function parseMaxPopups(raw: unknown): number {
		const n = Number(raw);
		return Number.isFinite(n) && n >= 1 ? Math.min(8, Math.round(n)) : 3;
	}

	let maxVisibleGroups = $state(3);
	$effect(() => {
		const readMax = () => {
			const cfg = ctx?.config as Record<string, unknown> | undefined;
			maxVisibleGroups = parseMaxPopups(cfg?.maxPopups ?? cfg?.['max-popups']);
		};
		readMax();
		if (!ctx?.on) return;
		const offSet = ctx.on('host:setting-changed', (ev) => {
			if (ev.moduleId === 'notifications' && ev.key === 'maxPopups') {
				maxVisibleGroups = parseMaxPopups(ev.value);
			}
		});
		const offCfg = ctx.on('host:config-applied', readMax);
		return () => {
			offSet();
			offCfg();
		};
	});

	// Clamp popup column cleanly to monitor viewport (`Math.min(404, monitorWidth - 24)`)
	const monitorWidth = $derived.by(() => {
		try {
			const g = monitor?.get_geometry?.();
			if (g && g.width > 0) return Number(g.width);
		} catch {
			// fallback
		}
		const first = monitorQuery.current[0];
		if (first && first.width > 0) return first.width;
		return 1920;
	});
	const popupWidth = $derived(Math.max(260, Math.min(404, monitorWidth - 24)));

	let expandedGroups = $state<Record<string, boolean>>({});
	let expandedBodies = $state<Record<string, boolean>>({});
	let pinnedPopups = $state<Record<string, boolean>>({});
	let drafts = $state<Record<string, string>>({});
	let copiedOtpId = $state<string | null>(null);
	let copiedOtpTimer: ReturnType<typeof setTimeout> | null = null;
	let stackHovered = $state(false);
	let overlayWindowWidget: any = null;
	let overlayMapped = $state(false);
	let centerMounted = $state(false);
	let centerEntered = $state(false);
	let centerExiting = $state(false);

	// Smooth exit animation + height collapse state
	let displayedPopups = $state.raw<NotificationEntry[]>([]);
	let exitingIds = $state<Record<string, boolean>>({});
	let exitingGroupKeys = $state<Record<string, boolean>>({});
	const swipedIds = new Set<string>();
	const exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const groupExitTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const groupSlotWidgets = new Map<string, any>();
	const cardWidgets = new Map<string, any>();

	const centerTransition = createModalTransition(
		{
			getOpen: () => notifStore.standaloneCenterOpen,
			setWindowVisible: (v) => {
				centerMounted = v;
			},
			getWindowVisible: () => centerMounted,
			setEntered: (v) => {
				centerEntered = v;
			},
			setClosing: (v) => {
				centerExiting = v;
			},
			getClosing: () => centerExiting
		},
		{
			enterDurationMs: 190,
			exitDurationMs: 175,
			spring: {
				fromX: 24,
				exitX: 16,
				enterDurationSec: 0.32,
				enterBounce: 0.2,
				exitDurationSec: 0.17
			}
		}
	);

	$effect(() => {
		const open = notifStore.standaloneCenterOpen;
		untrack(() => {
			centerTransition.syncOpen(open);
		});
	});

	$effect(() => {
		if (!ctx?.on) return;
		return ctx.on('compositor:gesture', (ev: any) => {
			if (!ev || ev.id !== 'shell:notifications' || notifStore.hasExternalController) return;
			if (ev.phase === 'begin') {
				notifStore.openCenter();
			} else if (ev.phase === 'end' && !ev.committed) {
				notifStore.closeCenter();
			} else if (ev.phase === 'cancel') {
				notifStore.closeCenter();
			}
		});
	});

	const resetStackHover = setup(() => () => {
		stackHovered = false;
	});

	function bindGroupSlot(groupKey: string) {
		return setup((widget: any) => {
			groupSlotWidgets.set(groupKey, widget);
			return () => {
				if (groupSlotWidgets.get(groupKey) === widget) {
					groupSlotWidgets.delete(groupKey);
				}
			};
		});
	}

	function bindCardWidget(itemId: string) {
		return setup((widget: any) => {
			cardWidgets.set(itemId, widget);
			return () => {
				if (cardWidgets.get(itemId) === widget) {
					cardWidgets.delete(itemId);
				}
			};
		});
	}

	function clearExitTimer(id: string): void {
		const t = exitTimers.get(id);
		if (t) {
			clearTimeout(t);
			exitTimers.delete(id);
		}
	}

	function clearGroupExitTimer(key: string): void {
		const t = groupExitTimers.get(key);
		if (t) {
			clearTimeout(t);
			groupExitTimers.delete(key);
		}
	}

	$effect(() => {
		return () => {
			if (copiedOtpTimer !== null) {
				clearTimeout(copiedOtpTimer);
				copiedOtpTimer = null;
			}
			for (const t of exitTimers.values()) clearTimeout(t);
			exitTimers.clear();
			for (const t of groupExitTimers.values()) clearTimeout(t);
			groupExitTimers.clear();
			centerTransition.dispose();
		};
	});

	let nowMs = $state(Date.now());
	const announcedIds = new Set<string>();

	const livePopups = $derived(notifs?.popups ?? []);

	// Keep displayedPopups synced with livePopups while animating non-swiped exits cleanly
	$effect(() => {
		const live = livePopups;
		untrack(() => {
			const liveById = new Map<string, NotificationEntry>();
			for (const p of live) liveById.set(p.id, p);

			const prev = displayedPopups;
			const next: NotificationEntry[] = [];
			const seen = new Set<string>();

			// Keep live entries in their updated order, preserving exiting ghosts in-place
			let li = 0;
			for (const oldItem of prev) {
				if (liveById.has(oldItem.id)) {
					// If an exiting notification was updated/replaced with the same ID, revive it
					if (exitingIds[oldItem.id]) {
						clearExitTimer(oldItem.id);
						const copy = { ...exitingIds };
						delete copy[oldItem.id];
						exitingIds = copy;
					}
					const fresh = liveById.get(oldItem.id)!;
					while (li < live.length && !seen.has(live[li]!.id) && live[li]!.id !== oldItem.id) {
						const incoming = live[li]!;
						if (!prev.some((p) => p.id === incoming.id)) {
							next.push(incoming);
							seen.add(incoming.id);
						}
						li++;
					}
					next.push(fresh);
					seen.add(oldItem.id);
					continue;
				}
				if (swipedIds.has(oldItem.id) || isReducedMotion()) {
					swipedIds.delete(oldItem.id);
					clearExitTimer(oldItem.id);
					if (exitingIds[oldItem.id]) {
						const copy = { ...exitingIds };
						delete copy[oldItem.id];
						exitingIds = copy;
					}
					continue;
				}
				next.push(oldItem);
				seen.add(oldItem.id);
				if (!exitingIds[oldItem.id]) {
					schedulePassiveExit(oldItem.id);
				}
			}

			for (const p of live) {
				if (!seen.has(p.id)) {
					next.push(p);
					seen.add(p.id);
				}
			}
			displayedPopups = next;
		});
	});

	function schedulePassiveExit(id: string): void {
		if (exitingIds[id]) return;
		const exitMs = scaleDuration(165);
		if (exitMs <= 0) {
			displayedPopups = displayedPopups.filter((p) => p.id !== id);
			return;
		}
		exitingIds = { ...exitingIds, [id]: true };
		void animateWidgetExit(cardWidgets.get(id), { toX: 44, durationMs: 165 });
		const t = setTimeout(() => {
			exitTimers.delete(id);
			displayedPopups = displayedPopups.filter((p) => p.id !== id);
			if (exitingIds[id]) {
				const copy = { ...exitingIds };
				delete copy[id];
				exitingIds = copy;
			}
		}, exitMs + 25);
		exitTimers.set(id, t);
	}

	function dismissPopupAnimated(id: string): void {
		if (exitingIds[id]) return;
		const exitMs = scaleDuration(165);
		if (exitMs <= 0) {
			swipedIds.add(id);
			void notifs?.dismissPopup(id);
			return;
		}
		exitingIds = { ...exitingIds, [id]: true };
		void animateWidgetExit(cardWidgets.get(id), { toX: 46, durationMs: 165 });
		clearExitTimer(id);
		const t = setTimeout(() => {
			exitTimers.delete(id);
			swipedIds.add(id);
			displayedPopups = displayedPopups.filter((p) => p.id !== id);
			if (exitingIds[id]) {
				const copy = { ...exitingIds };
				delete copy[id];
				exitingIds = copy;
			}
			void notifs?.dismissPopup(id);
		}, exitMs + 20);
		exitTimers.set(id, t);
	}

	function dismissGroupAnimated(group: NotificationGroup): void {
		if (exitingGroupKeys[group.key]) return;
		const exitMs = scaleDuration(165);
		if (exitMs <= 0) {
			for (const item of group.items) {
				swipedIds.add(item.id);
				void notifs?.dismissPopup(item.id);
			}
			return;
		}
		exitingGroupKeys = { ...exitingGroupKeys, [group.key]: true };
		const nextExit = { ...exitingIds };
		for (const item of group.items) nextExit[item.id] = true;
		exitingIds = nextExit;
		void animateWidgetExit(groupSlotWidgets.get(group.key), { toX: 48, durationMs: 165 });
		clearGroupExitTimer(group.key);
		const t = setTimeout(() => {
			groupExitTimers.delete(group.key);
			const dropIds = new Set(group.items.map((i) => i.id));
			for (const id of dropIds) {
				clearExitTimer(id);
				swipedIds.add(id);
			}
			displayedPopups = displayedPopups.filter((p) => !dropIds.has(p.id));
			const remExit = { ...exitingIds };
			for (const id of dropIds) delete remExit[id];
			exitingIds = remExit;
			const remGroups = { ...exitingGroupKeys };
			delete remGroups[group.key];
			exitingGroupKeys = remGroups;
			for (const item of group.items) void notifs?.dismissPopup(item.id);
		}, exitMs + 20);
		groupExitTimers.set(group.key, t);
	}

	const allGroups = $derived(groupNotifications(displayedPopups));
	const visibleGroups = $derived(allGroups.slice(0, maxVisibleGroups));
	const overflowGroups = $derived(allGroups.slice(maxVisibleGroups));
	const overflowAlertCount = $derived(overflowGroups.reduce((sum, g) => sum + g.count, 0));
	const hasCriticalPopup = $derived(displayedPopups.some((item) => item.urgency >= 2));
	const overflowSummary = $derived.by(() => {
		if (overflowGroups.length === 0) return '';
		const names = overflowGroups.slice(0, 2).map((g) => g.appName);
		const extra = overflowGroups.length - names.length;
		const appPart = extra > 0 ? `${names.join(', ')} +${extra}` : names.join(', ');
		return `+${overflowAlertCount} more · ${appPart}`;
	});

	// Refresh relative popup timestamps cleanly ONLY while popups are visible/mapped and session is awake/unlocked
	$effect(() => {
		if (visibleGroups.length === 0 || !overlayMapped || isSessionPaused) return;
		nowMs = Date.now();
		const timer = setInterval(() => {
			nowMs = Date.now();
		}, 15_000);
		return () => clearInterval(timer);
	});

	function formatPopupRelativeTime(timestampMs: number, currentMs: number): string {
		const diffSec = Math.max(0, Math.floor((currentMs - timestampMs) / 1000));
		if (diffSec < 45) return 'now';
		const mins = Math.floor(diffSec / 60);
		if (mins < 60) return `${mins}m`;
		const hrs = Math.floor(mins / 60);
		if (hrs < 24) return `${hrs}h`;
		const days = Math.floor(hrs / 24);
		return `${days}d`;
	}

	function resolveBodyMarkup(item: NotificationEntry): string | null {
		const provider = notifs as
			| (typeof notifs & { getBodyMarkup?: (id: string) => string | null })
			| null;
		const fromProvider = provider?.getBodyMarkup?.(item.id);
		if (typeof fromProvider === 'string' && fromProvider.length > 0) return fromProvider;
		return typeof item.bodyMarkup === 'string' && item.bodyMarkup.length > 0
			? item.bodyMarkup
			: null;
	}

	const hasReplyPopup = $derived(
		visibleGroups.some(
			(g) =>
				!privacyMasked &&
				(Boolean(g.latest.supportsReply) ||
					(Boolean(expandedGroups[g.key]) && g.items.some((i) => Boolean(i.supportsReply))))
		)
	);

	function pauseGroup(group: NotificationGroup): void {
		for (const item of group.items) {
			notifs?.pausePopup?.(item.id);
		}
	}

	function resumeGroup(group: NotificationGroup): void {
		for (const item of group.items) {
			if (
				!pinnedPopups[item.id] &&
				!expandedBodies[item.id] &&
				!(drafts[item.id] ?? '').trim()
			) {
				notifs?.resumePopup?.(item.id);
			}
		}
	}

	function toggleGroup(group: NotificationGroup): void {
		const next = !expandedGroups[group.key];
		expandedGroups = { ...expandedGroups, [group.key]: next };
		if (next) pauseGroup(group);
		else resumeGroup(group);
	}

	function togglePinPopup(item: NotificationEntry): void {
		const next = !pinnedPopups[item.id];
		pinnedPopups = { ...pinnedPopups, [item.id]: next };
		if (next) {
			notifs?.pausePopup?.(item.id);
			if (!session?.locked) {
				announce(overlayWindowWidget, `Notification from ${item.appName} paused`, 'low');
			}
		} else {
			if (!expandedBodies[item.id]) notifs?.resumePopup?.(item.id);
			if (!session?.locked) {
				announce(overlayWindowWidget, `Notification from ${item.appName} resumed`, 'low');
			}
		}
	}

	function dismissOverflow(): void {
		for (const g of overflowGroups) {
			for (const item of g.items) {
				swipedIds.add(item.id);
				void notifs?.dismissPopup(item.id);
			}
		}
	}

	function submitReply(item: NotificationEntry): void {
		const text = (drafts[item.id] ?? '').trim();
		if (!text || !notifs) return;
		void notifs.sendReply?.(item.id, text);
		const next = { ...drafts };
		delete next[item.id];
		drafts = next;
	}

	function copyOtpFromPopup(item: NotificationEntry): void {
		if (!item.otpCode) return;
		void clipboard.writeText(item.otpCode);
		copiedOtpId = item.id;
		notifs?.pausePopup?.(item.id);
		if (copiedOtpTimer !== null) clearTimeout(copiedOtpTimer);
		copiedOtpTimer = setTimeout(() => {
			copiedOtpTimer = null;
			if (copiedOtpId === item.id) copiedOtpId = null;
			dismissPopupAnimated(item.id);
		}, 550);
	}

	const countdownSyncByNode = new WeakMap<object, () => void>();

	/**
	 * GPU `<gsk-canvas>` countdown hairline with cached palette & corner tokens,
	 * running at native monitor VSync while unpaused and 0 Hz idle otherwise.
	 */
	function attachCountdownBar(itemId: string, isCritical: boolean, isPausedFn: () => boolean) {
		return setup((widget: any, node: any) => {
			let currentFrac = 1;
			let cachedPalette: WidgetPalette | null = null;
			let cachedCorner = 'rounded';

			const refreshStyleCache = () => {
				cachedPalette = sampleWidgetPalette(widget);
				cachedCorner = desktopStyle.getToken<string>('shape.corner', 'rounded');
			};

			const computeFraction = (): { frac: number; active: boolean } => {
				const dl = notifs?.getPopupDeadline?.(itemId);
				if (!dl || dl.durationMs <= 0) return { frac: 1, active: false };
				if (dl.pausedRemainingMs !== null) {
					return {
						frac: Math.max(0, Math.min(1, dl.pausedRemainingMs / dl.durationMs)),
						active: false
					};
				}
				if (dl.expiresAtMs === null) {
					return { frac: 1, active: false };
				}
				const rem = Math.max(0, dl.expiresAtMs - Date.now());
				return {
					frac: Math.max(0, Math.min(1, rem / dl.durationMs)),
					active: rem > 0 && !isPausedFn() && !isReducedMotion()
				};
			};

			const snapshotDraw = (wgt: any, snapshot: any, w: number, h: number) => {
				if (!snapshot || w <= 2 || h <= 0) return;
				const { frac } = computeFraction();
				currentFrac = frac;
				const pal = cachedPalette ?? (cachedPalette = sampleWidgetPalette(wgt));
				const sharp = cachedCorner === 'sharp' || cachedCorner === 'crisp';
				const r = sharp ? 0 : h / 2;

				const fgRgb: Rgb01 = [pal.fg[0], pal.fg[1], pal.fg[2]];
				const troughAlpha = pal.highContrast ? 0.34 : pal.isLight ? 0.16 : 0.14;
				gskFillRoundedRect(snapshot, 0, 0, w, h, r, fgRgb, troughAlpha);

				if (currentFrac > 0.005) {
					const fillW = Math.max(h, w * currentFrac);
					const fillSrc = isCritical ? pal.error : pal.secondary;
					const fillRgb: Rgb01 = [fillSrc[0], fillSrc[1], fillSrc[2]];
					const pausedNow = isPausedFn();
					const fillAlpha = pal.highContrast
						? 1.0
						: pausedNow
							? 0.96
							: isCritical
								? 0.88
								: pal.isLight
									? 0.88
									: 0.78;
					gskFillRoundedRect(snapshot, 0, 0, fillW, h, r, fillRgb, fillAlpha);
				}
			};

			refreshStyleCache();
			setGskSnapshotFunc(widget, snapshotDraw);

			const animator = createWidgetAnimator(
				() => {
					const st = computeFraction();
					currentFrac = st.frac;
					return st.active;
				},
				{ maxFps: 0, maxDt: 0.05 }
			);
			const detachAnim = animator.attach(widget);
			const scope = new SignalScope();
			scope.connect(widget, 'map', () => {
				refreshStyleCache();
				const st = computeFraction();
				currentFrac = st.frac;
				if (st.active) animator.wake();
				widget.queue_draw?.();
			});
			scope.connect(widget, 'style-updated', () => {
				refreshStyleCache();
				widget.queue_draw?.();
			});

			const syncAnimator = () => {
				const st = computeFraction();
				currentFrac = st.frac;
				if (st.active) animator.wake();
				else animator.stop();
				widget.queue_draw?.();
			};
			if (node) countdownSyncByNode.set(node, syncAnimator);
			const initial = computeFraction();
			if (initial.active) animator.wake();

			return () => {
				if (node) countdownSyncByNode.delete(node);
				scope.dispose();
				detachAnim();
				clearGskSnapshotFunc(widget);
			};
		});
	}

	const attachOverlayWindow = setup((win: any) => {
		overlayWindowWidget = win;
		applyA11yToWindow(win);
		const scope = new SignalScope();
		overlayMapped = typeof win.get_mapped === 'function' ? Boolean(win.get_mapped()) : true;
		scope.connect(win, 'map', () => {
			overlayMapped = true;
		});
		scope.connect(win, 'unmap', () => {
			overlayMapped = false;
		});
		return () => {
			scope.dispose();
			overlayMapped = false;
			if (overlayWindowWidget === win) overlayWindowWidget = null;
		};
	});

	// Announce incoming critical/high-urgency notifications to Orca / AT-SPI2 (NEVER while locked!)
	// and prune per-popup UI state maps when popups expire/dismiss.
	$effect(() => {
		const live = livePopups;
		const liveIds = new Set(live.map((n) => n.id));
		const shownIds = new Set(displayedPopups.map((n) => n.id));
		const liveGroupKeys = new Set(allGroups.map((g) => g.key));
		for (const id of [...announcedIds]) {
			if (!liveIds.has(id)) announcedIds.delete(id);
		}
		untrack(() => {
			const pinnedKeys = Object.keys(pinnedPopups);
			if (pinnedKeys.some((k) => !shownIds.has(k))) {
				const next: Record<string, boolean> = {};
				for (const k of pinnedKeys) {
					if (shownIds.has(k)) next[k] = pinnedPopups[k];
				}
				pinnedPopups = next;
			}
			const expBodyKeys = Object.keys(expandedBodies);
			if (expBodyKeys.some((k) => !shownIds.has(k))) {
				const next: Record<string, boolean> = {};
				for (const k of expBodyKeys) {
					if (shownIds.has(k)) next[k] = expandedBodies[k];
				}
				expandedBodies = next;
			}
			const draftKeys = Object.keys(drafts);
			if (draftKeys.some((k) => !shownIds.has(k))) {
				const next: Record<string, string> = {};
				for (const k of draftKeys) {
					if (shownIds.has(k)) next[k] = drafts[k];
				}
				drafts = next;
			}
			const grpKeys = Object.keys(expandedGroups);
			if (grpKeys.some((k) => !liveGroupKeys.has(k))) {
				const next: Record<string, boolean> = {};
				for (const k of grpKeys) {
					if (liveGroupKeys.has(k)) next[k] = expandedGroups[k];
				}
				expandedGroups = next;
			}
		});
		if (!overlayWindowWidget || session?.locked) return;
		for (const item of live) {
			if (announcedIds.has(item.id)) continue;
			announcedIds.add(item.id);
			if (item.urgency >= 2) {
				const text = privacyMasked
					? `Urgent notification from ${item.appName}`
					: `Urgent notification from ${item.appName}: ${item.summary}${item.body ? `. ${item.body}` : ''}`;
				announce(overlayWindowWidget, text, 'high');
			} else if (item.urgency === 1) {
				const text = privacyMasked
					? `Notification from ${item.appName}`
					: `${item.appName}: ${item.summary}`;
				announce(overlayWindowWidget, text, 'medium');
			}
		}
	});
</script>

{#snippet popupCard(
	item: NotificationEntry,
	group: NotificationGroup,
	posCls: string,
	isGroupHead: boolean,
	isGroupExpanded: boolean,
	enableCardSwipe: boolean
)}
	{@const isMulti = group.count > 1}
	{@const isCollapsedHead = isGroupHead && isMulti && !isGroupExpanded}
	{@const showSummary =
		Boolean(item.summary) &&
		item.summary.trim().toLowerCase() !== item.appName.trim().toLowerCase()}
	{@const iconFile = resolveNotificationIconFile(item)}
	{@const iconName = resolveNotificationIconName(item)}
	{@const hasNativeIcon = Boolean(iconFile || (iconName && iconName !== 'notifications'))}
	{@const semanticGlyph = hasNativeIcon ? null : resolveNotificationGlyph(item.appName, item.summary)}
	{@const progressVal = extractProgressValue(notifs, item)}
	{@const isPinned = Boolean(pinnedPopups[item.id])}
	{@const isBodyExpanded = Boolean(expandedBodies[item.id])}
	{@const hasDeadline = notifs?.getPopupDeadline?.(item.id)?.expiresAtMs != null}
	{let hovered = $state(false)}
	{let swiping = $state(false)}
	<box
		{@attach bindCardWidget(item.id)}
		class={[
			'shell-surface-popover',
			'np-card',
			posCls,
			{
				critical: item.urgency >= 2,
				interactive: (isGroupHead && isMulti) || Boolean(item.hasDefaultAction),
				paused: hovered || swiping || isGroupExpanded || isPinned || isBodyExpanded,
				swiping
			}
		]}
		accessible-role={item.urgency >= 2 ? 'alert' : 'status'}
		aria-label={`${item.appName}: ${item.summary}`}
		{@attach blurTarget(isGroupExpanded ? 'card' : 'popover')}
		{@attach swipeToDismiss({
			direction: 'right',
			threshold: 84,
			enabled: () => enableCardSwipe,
			onSwipeState: (active) => {
				swiping = active;
				if (active) notifs?.pausePopup?.(item.id);
				else if (
					!hovered &&
					!isGroupExpanded &&
					!isPinned &&
					!isBodyExpanded &&
					!(drafts[item.id] ?? '').trim()
				) {
					notifs?.resumePopup?.(item.id);
				}
			},
			onDismiss: () => {
				swipedIds.add(item.id);
				void notifs?.dismissPopup(item.id);
			}
		})}
		orientation="horizontal"
		spacing={0}
		onpointerenter={() => {
			hovered = true;
			if (isCollapsedHead) pauseGroup(group);
			else notifs?.pausePopup?.(item.id);
		}}
		onpointerleave={() => {
			hovered = false;
			if (
				!swiping &&
				!isGroupExpanded &&
				!isPinned &&
				!isBodyExpanded &&
				!(drafts[item.id] ?? '').trim()
			) {
				if (isCollapsedHead) resumeGroup(group);
				else notifs?.resumePopup?.(item.id);
			}
		}}
	>
		{#if item.urgency >= 2}
			<box class="np-critical-rail" vexpand margin-top={10} margin-bottom={10} margin-start={5} />
		{/if}

		<box orientation="vertical" spacing={0} hexpand>
			<box class="np-body-pad" orientation="vertical" spacing={9}>
				<box spacing={10} valign="start">
					<!-- Semantic Keyboard-Accessible Card Header/Body Button -->
					<button
						class="np-card-hit"
						hexpand
						focusable
						aria-expanded={isGroupHead && isMulti ? isGroupExpanded : undefined}
						aria-pressed={!(isGroupHead && isMulti) && !item.hasDefaultAction ? isPinned : undefined}
						aria-label={isGroupHead && isMulti
							? `${item.appName}, ${group.count} notifications. ${isGroupExpanded ? 'Collapse stack' : 'Expand stack'}`
							: item.hasDefaultAction
								? `${item.appName}: ${item.summary}. Open`
								: `${item.appName}: ${item.summary}`}
						onclick={() => {
							if (isGroupHead && isMulti) {
								toggleGroup(group);
							} else if (item.hasDefaultAction) {
								void notifs?.invokeAction(item.id, 'default');
							} else if ((item.body?.length ?? 0) > 120) {
								const next = !expandedBodies[item.id];
								expandedBodies = { ...expandedBodies, [item.id]: next };
								if (next) notifs?.pausePopup?.(item.id);
								else if (!hovered && !isPinned) notifs?.resumePopup?.(item.id);
							} else {
								togglePinPopup(item);
							}
						}}
					>
						<box spacing={11} valign="start" hexpand>
							<!-- Rounded App Avatar / Semantic Glyph / Monogram -->
							<box
								class={[
									'np-avatar',
									{
										critical: item.urgency >= 2,
										tinted: !hasNativeIcon && item.urgency < 2
									}
								]}
								width-request={36}
								height-request={36}
								hexpand={false}
								vexpand={false}
								halign="start"
								valign="start"
							>
								<box hexpand vexpand halign="center" valign="center">
									{#if hasNativeIcon}
										<TrayIcon
											file={iconFile}
											iconName={iconName}
											size={22}
											radius={6}
										/>
									{:else if item.urgency >= 2}
										<MatIcon name="priority_high" size={18} class="shell-danger-icon" />
									{:else if semanticGlyph}
										<MatIcon name={semanticGlyph} size={17} class="shell-primary-icon" />
									{:else}
										<label class="np-monogram-letter" xalign={0.5} yalign={0.5}>
											{(item.appName || '?').charAt(0).toUpperCase()}
										</label>
									{/if}
								</box>
							</box>

							<!-- Content Column -->
							<box orientation="vertical" spacing={2} hexpand valign="center">
								<box spacing={5} valign="center">
									<label xalign={0} ellipsize="end" max-width-chars={18} class="np-app">
										{item.appName}
									</label>
									<label class="np-time shell-num">· {formatPopupRelativeTime(item.timestampMs, nowMs)}</label>
									{#if item.urgency >= 2}
										<label class="np-urgent-pill">URGENT</label>
									{/if}
									{#if isPinned}
										<label class="np-paused-pill">PINNED</label>
									{/if}
								</box>

								{#if showSummary}
									<label xalign={0} wrap={true} max-width-chars={30} class="np-summary">
										{item.summary}
									</label>
								{/if}
								{#if item.body}
									{@const bodyMarkup = privacyMasked ? null : resolveBodyMarkup(item)}
									{#if bodyMarkup}
										<label
											xalign={0}
											wrap={true}
											lines={isBodyExpanded ? 0 : 4}
											ellipsize={isBodyExpanded ? 'none' : 'end'}
											max-width-chars={32}
											class="np-body"
											use-markup={true}
											markup={bodyMarkup}
										/>
									{:else}
										<label
											xalign={0}
											wrap={true}
											lines={isBodyExpanded ? 0 : 4}
											ellipsize={isBodyExpanded ? 'none' : 'end'}
											max-width-chars={32}
											class="np-body"
										>
											{privacyMasked ? 'Notification content hidden' : item.body}
										</label>
									{/if}
								{/if}

								<!-- Optional Freedesktop `value` (0–100%) Progress Bar -->
								{#if progressVal !== null && !privacyMasked}
									<box spacing={6} valign="center" margin-top={2}>
										<progressbar
											class="np-value-bar"
											fraction={progressVal / 100}
											hexpand
											aria-label={`${item.summary || item.appName} progress`}
											aria-valuenow={progressVal}
											aria-valuemin={0}
											aria-valuemax={100}
										/>
										<label class="np-time shell-num">{progressVal}%</label>
									</box>
								{/if}
							</box>
						</box>
					</button>

					<!-- Optional Draggable Image Thumbnail (`nativeDragSource`) -->
					{#if !privacyMasked && item.imagePath}
						<box
							class="np-thumb-drag"
							overflow="hidden"
							tooltip="Drag image to another app"
							valign="start"
							{@attach nativeDragSource({
								action: 'copy',
								getFiles: () => (item.imagePath ? [item.imagePath] : []),
								iconName: 'image-x-generic'
							})}
						>
							<CoverImage
								file={item.imagePath}
								width={48}
								height={48}
								radius={8}
								label={`Attachment from ${item.appName}`}
							/>
						</box>
					{/if}

					<!-- Stack Count Toggle, Pin & Dismiss Controls -->
					<box spacing={3} valign="start">
						{#if isGroupHead && isMulti}
							<button
								class="np-stack-toggle"
								focusable
								aria-expanded={isGroupExpanded}
								aria-label={isGroupExpanded
									? `Collapse ${group.count} notifications from ${group.appName}`
									: `Expand ${group.count} notifications from ${group.appName}`}
								tooltip={isGroupExpanded
									? `Collapse ${group.count} from ${group.appName}`
									: `Show ${group.count} from ${group.appName}`}
								onclick={() => toggleGroup(group)}
							>
								<box spacing={2} valign="center">
									<label class="np-count-pill shell-num" class:expanded={isGroupExpanded}>
										{group.count}
									</label>
									<MatIcon
										name="keyboard_arrow_down"
										size={15}
										class={isGroupExpanded ? 'np-chevron expanded' : 'np-chevron'}
									/>
								</box>
							</button>
						{/if}
						{#if hasDeadline && !isCollapsedHead}
							<button
								class={['np-pin-btn', { pinned: isPinned }]}
								width-request={24}
								height-request={24}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-pressed={isPinned}
								aria-label={isPinned ? 'Unpin notification' : 'Keep notification open'}
								tooltip={isPinned ? 'Unpin (resume timer)' : 'Keep open'}
								onclick={() => togglePinPopup(item)}
							>
								<MatIcon name="push_pin" size={12} filled={isPinned} />
							</button>
						{/if}
						<button
							class="np-close-btn"
							width-request={24}
							height-request={24}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable
							aria-label={isCollapsedHead
								? `Dismiss all ${group.count} notifications from ${group.appName}`
								: `Dismiss notification from ${item.appName}`}
							tooltip={isCollapsedHead
								? `Dismiss all ${group.count} from ${group.appName} (or swipe right)`
								: 'Dismiss (or swipe right)'}
							onclick={() => {
								if (isCollapsedHead) dismissGroupAnimated(group);
								else dismissPopupAnimated(item.id);
							}}
						>
							<MatIcon name="close" size={13} />
						</button>
					</box>
				</box>

				<!-- Sleek Monospace Verification Code Chip -->
				{#if item.otpCode && !isCollapsedHead && !privacyMasked}
					<button
						class={['np-otp-btn', { copied: copiedOtpId === item.id }]}
						focusable
						aria-label={`Copy verification code ${item.otpCode}`}
						tooltip={`Copy ${item.otpCode} to clipboard`}
						onclick={() => copyOtpFromPopup(item)}
					>
						<box spacing={6} halign="center" valign="center">
							<MatIcon name={copiedOtpId === item.id ? 'check' : 'content_copy'} size={13} />
							<label class="np-otp-code shell-num">
								{copiedOtpId === item.id ? 'Copied' : (item.otpDisplay ?? item.otpCode)}
							</label>
						</box>
					</button>
				{/if}

				<!-- Inline Reply Input Bar -->
				{#if item.supportsReply && !isCollapsedHead && !privacyMasked}
					<box class="np-reply-row" spacing={6} valign="center">
						<entry
							class="np-reply-input"
							hexpand
							placeholder-text={item.replyPlaceholder || 'Reply…'}
							aria-label={`Reply to ${item.appName}`}
							text={drafts[item.id] ?? ''}
							onfocus={() => {
								notifs?.pausePopup?.(item.id);
								if (inputMode?.tabletMode && inputMode?.oskAvailable) {
									void inputMode.showOsk?.();
								}
							}}
							oninput={(v: string) => {
								notifs?.pausePopup?.(item.id);
								drafts = { ...drafts, [item.id]: v ?? '' };
							}}
							onactivate={() => submitReply(item)}
						/>
						<button
							class="np-reply-send"
							width-request={31}
							height-request={31}
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable
							aria-label="Send reply"
							tooltip="Send reply"
							disabled={!(drafts[item.id] ?? '').trim()}
							onclick={() => submitReply(item)}
						>
							<MatIcon name="send" size={14} />
						</button>
					</box>
				{/if}

				<!-- Action Buttons -->
				{#if item.actions && item.actions.length > 0 && !isCollapsedHead}
					<box spacing={6} homogeneous={true}>
						{#each item.actions.slice(0, 3) as act (act.key)}
							<button
								class="np-action-btn"
								focusable
								aria-label={act.label}
								onclick={() => void notifs?.invokeAction(item.id, act.key)}
							>
								<box spacing={5} halign="center" valign="center">
									{#if act.iconName}
										<TrayIcon iconName={act.iconName} size={14} radius={3} />
									{/if}
									<label ellipsize="end" max-width-chars={14}>{act.label}</label>
								</box>
							</button>
						{/each}
					</box>
				{/if}
			</box>

			<!-- Zero-Polling GPU Countdown Hairline -->
			{#if hasDeadline && (!isGroupExpanded || isGroupHead)}
				<box margin-start={14} margin-end={14} margin-bottom={6}>
					<gsk-canvas
						height-request={3}
						hexpand
						accessible-role="presentation"
						{@attach attachCountdownBar(
							item.id,
							item.urgency >= 2,
							() =>
								hovered ||
								swiping ||
								isGroupExpanded ||
								isPinned ||
								isBodyExpanded ||
								isSessionPaused
						)}
						{@attach (node: any) => {
							void (
								hovered ||
								swiping ||
								isGroupExpanded ||
								isPinned ||
								isBodyExpanded ||
								isSessionPaused
							);
							countdownSyncByNode.get(node)?.();
						}}
					/>
				</box>
			{/if}
		</box>
	</box>
{/snippet}

<!-- Live Popup Banners Overlay -->
{#if allGroups.length > 0 || notifStore.undoVisible}
	<window
		{@attach attachOverlayWindow}
		class={['shell-notif-popups-window', { 'tablet-mode': isTablet }]}
		namespace="shell-notifications"
		layer={hasCriticalPopup || hasReplyPopup ? 'overlay' : 'top'}
		anchor="top right"
		layer-margin-top={20}
		layer-margin-right={0}
		exclusivity="ignore"
		keymode={hasReplyPopup ? 'on-demand' : 'none'}
		{monitor}
		decorated={false}
	>
		<box
			class={['np-window-pad', { 'np-stack-unfurled': stackHovered || visibleGroups.length <= 1 }]}
			orientation="vertical"
			spacing={8}
			width-request={popupWidth}
			onpointerenter={() => (stackHovered = true)}
			onpointerleave={() => (stackHovered = false)}
			{@attach resetStackHover}
		>
			{#if notifStore.undoVisible && !notifStore.standaloneCenterOpen}
				<UndoToast
					id={notifStore.undoSeq}
					level="info"
					icon="delete_sweep"
					title={`Cleared ${notifStore.undoClearedCount} notification${notifStore.undoClearedCount === 1 ? '' : 's'}`}
					actionLabel="Undo"
					onUndo={() => void notifStore.undoClearAll(ctx)}
					onDismiss={() => notifStore.dismissUndoBanner()}
				/>
			{/if}

			{#each visibleGroups as group, groupIdx (group.key)}
				{@const isMulti = group.count > 1}
				{@const isGroupExpanded = isMulti && Boolean(expandedGroups[group.key])}
				{@const tailItems = isMulti ? group.items.slice(1, 5) : []}
				{@const groupExiting =
					Boolean(exitingGroupKeys[group.key]) ||
					group.items.every((it) => Boolean(exitingIds[it.id]))}
				{let deckSwiping = $state(false)}
				<box
					{@attach bindGroupSlot(group.key)}
					class={[
						'np-group-slot',
						`np-depth-${Math.min(2, groupIdx)}`,
						{ swiping: deckSwiping, closing: groupExiting }
					]}
					orientation="vertical"
					spacing={0}
					{@attach animateMount({ fromX: 34, fromY: -4, duration: 0.34, bounce: 0.14, once: true })}
					{@attach swipeToDismiss({
						direction: 'right',
						threshold: 84,
						enabled: () => isMulti && !isGroupExpanded,
						onSwipeState: (active) => {
							deckSwiping = active;
							if (active) pauseGroup(group);
							else if (!isGroupExpanded) resumeGroup(group);
						},
						onDismiss: () => {
							for (const item of group.items) {
								swipedIds.add(item.id);
								void notifs?.dismissPopup(item.id);
							}
						}
					})}
				>
					{@render popupCard(
						group.latest,
						group,
						isGroupExpanded ? 'group-first' : 'single',
						true,
						isGroupExpanded,
						!isMulti || isGroupExpanded
					)}

					{#if isMulti}
						<revealer
							reveal-child={!isGroupExpanded}
							transition-type="slide-up"
							transition-duration={scaleDuration(180)}
						>
							<button
								class="np-stack-peek-btn"
								focusable
								aria-label={`Expand ${group.count} notifications from ${group.appName}`}
								onclick={() => toggleGroup(group)}
							>
								<box orientation="vertical" spacing={0}>
									<box class="np-stack-peek" />
									{#if group.count > 2}
										<box class="np-stack-peek-2" />
									{/if}
								</box>
							</button>
						</revealer>

						<revealer
							reveal-child={isGroupExpanded}
							transition-type="slide-down"
							transition-duration={scaleDuration(180)}
						>
							<box orientation="vertical" spacing={6} margin-top={6}>
								{#each tailItems as tailItem, idx (tailItem.id)}
									<box
										class={['np-tail-slot', { closing: Boolean(exitingIds[tailItem.id]) }]}
										orientation="vertical"
									>
										{@render popupCard(
											tailItem,
											group,
											idx === tailItems.length - 1 ? 'group-last' : 'group-mid',
											false,
											isGroupExpanded,
											true
										)}
									</box>
								{/each}
							</box>
						</revealer>
					{/if}
				</box>
			{/each}

			{#if overflowGroups.length > 0}
				<box
					class="shell-surface-chrome np-overflow-pill"
					spacing={6}
					valign="center"
					{@attach blurTarget('pill')}
					{@attach animateMount({ fromX: 28, fromY: -2, duration: 0.3, bounce: 0.12, once: true })}
					{@attach swipeToDismiss({
						direction: 'right',
						threshold: 76,
						onDismiss: dismissOverflow
					})}
				>
					<button
						class="np-overflow-hit"
						hexpand
						focusable
						aria-label={`${overflowSummary}. Open notification center`}
						onclick={() => {
							for (const p of livePopups) {
								swipedIds.add(p.id);
								void notifs?.dismissPopup(p.id);
							}
							notifStore.openCenter();
						}}
					>
						<box spacing={8} valign="center" hexpand>
							<MatIcon name="notifications" size={14} class="shell-primary-icon" />
							<label xalign={0} hexpand ellipsize="end" class="np-overflow-label">
								{overflowSummary}
							</label>
							<MatIcon name="chevron_right" size={15} class="np-overflow-arrow" />
						</box>
					</button>
					<button
						class="np-close-btn"
						width-request={24}
						height-request={24}
						hexpand={false}
						vexpand={false}
						valign="center"
						focusable
						aria-label="Dismiss extra notification popups"
						tooltip="Dismiss extra popups"
						onclick={dismissOverflow}
					>
						<MatIcon name="close" size={12} />
					</button>
				</box>
			{/if}
		</box>
	</window>
{/if}

<!-- Standalone Notification Center Drawer (when toggled without a bar pill) -->
{#if centerMounted}
	<window
		class={['shell-notif-center-window', { 'tablet-mode': isTablet }]}
		namespace="shell-notifications-center"
		layer="overlay"
		anchor="top right"
		layer-margin-top={4}
		layer-margin-right={0}
		exclusivity="ignore"
		keymode={notifStore.standaloneCenterOpen && !centerExiting ? 'on-demand' : 'none'}
		{monitor}
		decorated={false}
		{@attach centerTransition.attachWindow}
		{@attach focusTrap({
			autoFocus: true,
			restoreFocus: true,
			active: () => notifStore.standaloneCenterOpen && !centerExiting,
			onEscape: () => notifStore.closeCenter()
		})}
	>
		<overlay class="osd-root">
			<fixed
				type="child"
				class="osd-fixed-stage"
				overflow="visible"
				valign="start"
				halign="end"
				{@attach centerTransition.attachStage}
			>
				<box
					class={['np-standalone-pad', { entered: centerEntered, exiting: centerExiting }]}
					{@attach centerTransition.attachDialog}
				>
					<box
						class={['shell-surface-popover', 'np-standalone-shell', { entered: centerEntered, exiting: centerExiting }]}
						{@attach blurTarget('popover')}
					>
						<NotificationsPanel
							{ctx}
							presentation="standalone"
							onclose={() => notifStore.closeCenter()}
						/>
					</box>
				</box>
			</fixed>
		</overlay>
	</window>
{/if}

<EphemeralSurfaces {monitor} {isTablet} />
