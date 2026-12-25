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
	 * - Delegates card rendering to `NotificationCard` and standalone center chrome to `OverlayShell`.
	 */
	import { untrack } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { swipeToDismiss } from '#ui/gestures';
	import {
		animateMount,
		animateWidgetExit,
		createWidgetAnimator,
		isReducedMotion,
		scaleDuration
	} from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { blurTarget, desktopStyle } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import type { NotificationEntry } from './deps.types.ts';
	import {
		applyA11yToWindow,
		clearGskSnapshotFunc,
		getA11yStore,
		gskFillRoundedRect,
		LayerSurface,
		MatIcon,
		OverlayShell,
		registerLayer,
		resolveLayer,
		sampleWidgetPalette,
		setGskSnapshotFunc,
		UndoToast,
		useConfigRev,
		useMonitorMetrics,
		type Rgb01,
		type SampledWidgetPalette
	} from '#ui';
	import NotificationCard from './NotificationCard.svelte';
	import NotificationsPanel from './NotificationsPanel.svelte';
	import EphemeralSurfaces from './EphemeralSurfaces.svelte';
	import {
		groupNotifications,
		notifStore,
		type NotificationGroup
	} from './state.svelte.ts';

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	const monMetrics = useMonitorMetrics({ getMonitor: () => monitor });
	const cfgRev = useConfigRev(() => ctx);

	const notifs = $derived(notifStore.getNotifications(ctx));
	const inputMode = $derived(notifStore.getInputMode(ctx));
	const session = $derived(notifStore.getSession(ctx));

	let overlayWinCleanup: (() => void) | null = null;
	function handleOverlayWinBind(w: any | null): void {
		overlayWinCleanup?.();
		overlayWinCleanup = null;
		if (w) {
			const ret = attachOverlayWindow({ widget: w } as any);
			if (typeof ret === 'function') overlayWinCleanup = ret;
		}
	}

	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const isSessionPaused = $derived(
		Boolean(session?.locked || session?.dpmsOff || session?.suspended)
	);
	const privacyMasked = $derived(Boolean(notifs?.privacyMask || session?.locked));

	$effect(() =>
		registerLayer('notifications.popups', {
			label: 'Notification Banners',
			description: 'Live popup toast stack for incoming notifications',
			icon: 'notifications',
			group: 'Notifications',
			ownerModuleId: 'notifications',
			relatedPage: 'workspace/notifications',
			supportsTimeout: true,
			defaults: {
				layer: 'top',
				anchor: ['top', 'right'],
				margin: { top: 20, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'none',
				inputMode: 'full',
				transition: 'slide',
				durationMs: 220,
				timeoutMs: 5000
			}
		})
	);

	const notifLayerSpec = $derived(resolveLayer('notifications.popups'));
	const notifDurationMs = $derived(notifLayerSpec.transition === 'none' ? 0 : notifLayerSpec.durationMs || 180);
	const notifRevealUp = $derived<'none' | 'crossfade' | 'slide-up'>(
		notifLayerSpec.transition === 'none'
			? 'none'
			: notifLayerSpec.transition === 'fade'
				? 'crossfade'
				: 'slide-up'
	);
	const notifRevealDown = $derived<'none' | 'crossfade' | 'slide-down'>(
		notifLayerSpec.transition === 'none'
			? 'none'
			: notifLayerSpec.transition === 'fade'
				? 'crossfade'
				: 'slide-down'
	);

	const maxVisibleGroups = $derived.by(() => {
		void cfgRev.value;
		const cfg = ctx?.config as Record<string, unknown> | undefined;
		const n = Number(cfg?.maxPopups ?? cfg?.['max-popups']);
		return Number.isFinite(n) && n >= 1 ? Math.min(8, Math.round(n)) : 3;
	});

	const popupWidth = $derived(monMetrics.dialogWidth(404, 260, 24));

	let expandedGroups = $state<Record<string, boolean>>({});
	let expandedBodies = $state<Record<string, boolean>>({});
	let pinnedPopups = $state<Record<string, boolean>>({});
	let drafts = $state<Record<string, string>>({});
	let copiedOtpId = $state<string | null>(null);
	let copiedOtpTimer: ReturnType<typeof setTimeout> | null = null;
	let stackHovered = $state(false);
	let overlayWindowWidget: any = null;
	let overlayMapped = $state(false);

	// Smooth exit animation + height collapse state
	let displayedPopups = $state.raw<NotificationEntry[]>([]);
	let exitingIds = $state<Record<string, boolean>>({});
	let exitingGroupKeys = $state<Record<string, boolean>>({});
	const swipedIds = new Set<string>();
	const exitTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const groupExitTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const groupSlotWidgets = new Map<string, any>();
	const cardWidgets = new Map<string, any>();

	$effect(() => {
		if (!ctx?.on) return;
		return ctx.on('compositor:gesture', (ev: any) => {
			if (!ev || ev.id !== 'shell:notifications' || notifStore.hasExternalController) return;
			if (ev.phase === 'begin') {
				notifStore.openCenter();
			} else if ((ev.phase === 'end' && !ev.committed) || ev.phase === 'cancel') {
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

	function setCardWidget(itemId: string, widget: any | null): void {
		if (widget) cardWidgets.set(itemId, widget);
		else cardWidgets.delete(itemId);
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

			let li = 0;
			for (const oldItem of prev) {
				if (liveById.has(oldItem.id)) {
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

	$effect(() => {
		if (visibleGroups.length === 0 || !overlayMapped || isSessionPaused) return;
		nowMs = Date.now();
		const timer = setInterval(() => {
			nowMs = Date.now();
		}, 15_000);
		return () => clearInterval(timer);
	});

	const hasReplyPopup = $derived(
		visibleGroups.some(
			(g) =>
				!privacyMasked &&
				(Boolean(g.latest.supportsReply) ||
					(Boolean(expandedGroups[g.key]) && g.items.some((i) => Boolean(i.supportsReply))))
		)
	);

	function pauseGroup(group: NotificationGroup): void {
		for (const item of group.items) notifs?.pausePopup?.(item.id);
	}

	function resumeGroup(group: NotificationGroup): void {
		for (const item of group.items) {
			if (!pinnedPopups[item.id] && !expandedBodies[item.id] && !(drafts[item.id] ?? '').trim()) {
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

	function toggleBodyExpand(item: NotificationEntry, hovered: boolean): void {
		const next = !expandedBodies[item.id];
		expandedBodies = { ...expandedBodies, [item.id]: next };
		if (next) notifs?.pausePopup?.(item.id);
		else if (!hovered && !pinnedPopups[item.id]) notifs?.resumePopup?.(item.id);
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

	function attachCountdownBar(itemId: string, isCritical: boolean, isPausedFn: () => boolean) {
		return setup((widget: any, node: any) => {
			let currentFrac = 1;
			let cachedPalette: SampledWidgetPalette | null = null;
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
				if (dl.expiresAtMs === null) return { frac: 1, active: false };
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
			if (computeFraction().active) animator.wake();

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

	function pruneRecord<T>(rec: Record<string, T>, live: Set<string>): Record<string, T> | null {
		const keys = Object.keys(rec);
		if (!keys.some((k) => !live.has(k))) return null;
		const next: Record<string, T> = {};
		for (const k of keys) {
			if (live.has(k)) next[k] = rec[k];
		}
		return next;
	}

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
			const nextPinned = pruneRecord(pinnedPopups, shownIds);
			if (nextPinned) pinnedPopups = nextPinned;
			const nextBodies = pruneRecord(expandedBodies, shownIds);
			if (nextBodies) expandedBodies = nextBodies;
			const nextDrafts = pruneRecord(drafts, shownIds);
			if (nextDrafts) drafts = nextDrafts;
			const nextGroups = pruneRecord(expandedGroups, liveGroupKeys);
			if (nextGroups) expandedGroups = nextGroups;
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
	{@const isCollapsedHead = isGroupHead && group.count > 1 && !isGroupExpanded}
	{@const isPinned = Boolean(pinnedPopups[item.id])}
	{@const isBodyExpanded = Boolean(expandedBodies[item.id])}
	{@const hasDeadline = notifs?.getPopupDeadline?.(item.id)?.expiresAtMs != null}
	<NotificationCard
		variant="popup"
		{item}
		{group}
		{posCls}
		{isGroupHead}
		{isGroupExpanded}
		{notifs}
		privacyMask={privacyMasked}
		{nowMs}
		copiedOtp={copiedOtpId === item.id}
		replyDraft={drafts[item.id] ?? ''}
		enableSwipe={enableCardSwipe}
		{isPinned}
		{isBodyExpanded}
		{hasDeadline}
		onBindCard={(w) => setCardWidget(item.id, w)}
		onToggleGroup={() => toggleGroup(group)}
		onTogglePin={() => togglePinPopup(item)}
		onToggleBodyExpand={(hov) => toggleBodyExpand(item, hov)}
		onDismiss={() => {
			if (isCollapsedHead) dismissGroupAnimated(group);
			else dismissPopupAnimated(item.id);
		}}
		onSwipeDismiss={() => {
			swipedIds.add(item.id);
			void notifs?.dismissPopup(item.id);
		}}
		onCopyOtp={() => copyOtpFromPopup(item)}
		onReplyFocus={() => {
			notifs?.pausePopup?.(item.id);
			if (inputMode?.tabletMode && inputMode?.oskAvailable) {
				void inputMode.showOsk?.();
			}
		}}
		onReplyDraftChange={(v) => {
			notifs?.pausePopup?.(item.id);
			drafts = { ...drafts, [item.id]: v };
		}}
		onSubmitReply={() => submitReply(item)}
		onInvokeAction={(key) => void notifs?.invokeAction(item.id, key)}
		onPause={() => {
			if (isCollapsedHead) pauseGroup(group);
			else notifs?.pausePopup?.(item.id);
		}}
		onResume={() => {
			if (isCollapsedHead) resumeGroup(group);
			else notifs?.resumePopup?.(item.id);
		}}
	>
		{#snippet countdown({ hovered, swiping })}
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
		{/snippet}
	</NotificationCard>
{/snippet}

<!-- Live Popup Banners Overlay -->
{#if allGroups.length > 0 || notifStore.undoVisible}
	<LayerSurface
		id="notifications.popups"
		namespace="shell-notifications"
		windowClass={['shell-notif-popups-window', { 'tablet-mode': isTablet }]}
		layerOverride={hasCriticalPopup || hasReplyPopup ? 'overlay' : undefined}
		keymodeOverride={hasReplyPopup ? 'on-demand' : undefined}
		defaults={{
			layer: 'top',
			anchor: ['top', 'right'],
			margin: { top: 20, right: 0, bottom: 0, left: 0 },
			exclusivity: 'ignore',
			keymode: 'none',
			inputMode: 'full'
		}}
		{monitor}
		decorated={false}
		onWindowBind={handleOverlayWinBind}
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
							transition-type={notifRevealUp}
							transition-duration={scaleDuration(notifDurationMs)}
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
							transition-type={notifRevealDown}
							transition-duration={scaleDuration(notifDurationMs)}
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
	</LayerSurface>
{/if}

<!-- Standalone Notification Center Drawer (when toggled without a bar pill) -->
<OverlayShell
	open={notifStore.standaloneCenterOpen}
	onClose={() => notifStore.closeCenter()}
	namespace="shell-notifications-center"
	ariaLabel="Notification center"
	{monitor}
	windowClass="shell-notif-center-window"
	scrimClass="np-card-hit"
	dialogClass="np-standalone-shell"
	halign="end"
	valign="start"
	stageMarginTop={20}
	spacing={0}
	autoFocus={true}
	restoreFocus={true}
	enterDurationMs={190}
	exitDurationMs={175}
	spring={{
		fromX: 24,
		exitX: 16,
		enterDurationSec: 0.32,
		enterBounce: 0.2,
		exitDurationSec: 0.17
	}}
	onDialogBind={(w) => w?.set_margin_end?.(26)}
>
	{#snippet children()}
		<NotificationsPanel
			{ctx}
			presentation="standalone"
			onclose={() => notifStore.closeCenter()}
		/>
	{/snippet}
</OverlayShell>

<EphemeralSurfaces {monitor} {isTablet} />
