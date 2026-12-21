<script lang="ts">
	/**
	 * Accessible Notification Center Panel (`src/modules/notifications/NotificationsPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'`.
	 * - Focus Mode selector, DND timed presets, grouped stacks, live search filter,
	 *   Snooze (`15m` / `1h` / `Tomorrow`), per-app mute/bypass menu + rules subpage,
	 *   draggable thumbnails (`nativeDragSource`), and Clear All with `UndoToast` calling `undoClearAll()`.
	 * - ZERO `<box onclick>` — every interactive trigger is a semantic focusable `<button>`.
	 */
	import { untrack } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import { clickGesture, nativeDragSource, swipeToDismiss } from '#ui/gestures';
	import { animateWidgetExit, scaleDuration } from '#ui/motion';
	import { isFocusedEditable, isWidgetRtl, setup, SignalScope } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import type { FocusModeId, NotificationEntry, SessionContract } from './deps.types.ts';
	import {
		ContextMenu,
		CoverImage,
		MatIcon,
		PopoverHeader,
		SegmentedControl,
		TrayIcon,
		UndoToast,
		VirtualList,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem,
		type SegmentOption
	} from '#ui';
	import {
		extractProgressValue,
		FOCUS_MODES,
		formatRemainingMs,
		formatTimeAgo,
		getFocusModeMeta,
		groupNotifications,
		msUntilTomorrowMorning,
		normAppKey,
		notifStore,
		resolveNotificationGlyph,
		resolveNotificationIconFile,
		resolveNotificationIconName,
		SNOOZE_PRESETS,
		splitNotificationDayBuckets,
		type NotificationGroup
	} from './state.svelte.ts';

	let {
		ctx,
		presentation = 'popover',
		active = true,
		onback,
		onBack,
		onclose,
		onClose
	}: {
		ctx?: ModuleContext;
		presentation?: PresentationMode;
		active?: boolean;
		onback?: () => void;
		onBack?: () => void;
		onclose?: () => void;
		onClose?: () => void;
	} = $props();

	const handleBack = $derived(onback ?? onBack);
	const handleClose = $derived(onclose ?? onClose);

	const notifs = $derived(notifStore.getNotifications(ctx));
	const session = $derived(ctx?.useOptional<SessionContract>('session'));
	const isSessionPaused = $derived(Boolean(session?.dpmsOff || session?.suspended));
	const hasFocusModeModule = $derived(Boolean(ctx?.hasCapability?.('focus-mode')));

	let panelWidget: any = null;
	let searchEntryWidget: any = null;
	let panelMapped = $state(false);
	let page = $state<'main' | 'rules'>('main');
	let searchOpen = $state(false);
	let searchQuery = $state('');
	let activeFilter = $state<'all' | 'unread' | 'urgent'>('all');
	let sessionUnreadIds = $state.raw<Set<string>>(new Set());
	let didMarkReadThisOpen = false;
	let groupLimit = $state(24);
	let tailLimits = $state<Record<string, number>>({});
	let expandedGroups = $state<Record<string, boolean>>({});
	let mountedGroups = $state<Record<string, boolean>>({});
	const cardWidgets = new Map<string, any>();
	const groupWidgets = new Map<string, any>();
	const dismissingIds = new Set<string>();
	const dismissingGroups = new Set<string>();
	const expandGroupTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const collapseGroupTimers = new Map<string, ReturnType<typeof setTimeout>>();
	let expandedMsgs = $state<Record<string, boolean>>({});
	let replyDrafts = $state<Record<string, string>>({});
	let copiedOtpId = $state<string | null>(null);
	let copiedOtpTimer: ReturnType<typeof setTimeout> | null = null;
	let dndMenu: ContextMenuApi | null = null;
	let itemCtxMenus: Record<string, ContextMenuApi | null> = {};

	$effect(() => {
		void searchQuery;
		void activeFilter;
		groupLimit = 24;
	});

	const emptySnap = {
		items: [] as NotificationEntry[],
		dnd: false,
		dndUntilMs: null as number | null,
		focusMode: 'none' as FocusModeId,
		privacyMask: false,
		mutedApps: [] as string[],
		bypassApps: [] as string[]
	};
	let frozenSnap = $state.raw(
		untrack(() =>
			notifs
				? {
						items: notifs.items,
						dnd: Boolean(notifs.dnd),
						dndUntilMs: notifs.dndUntilMs,
						focusMode: notifs.focusMode,
						privacyMask: Boolean(notifs.privacyMask),
						mutedApps: notifs.mutedApps,
						bypassApps: notifs.bypassApps
					}
				: emptySnap
		)
	);
	$effect(() => {
		if (!active) return;
		const src = notifs;
		frozenSnap = src
			? {
					items: src.items,
					dnd: Boolean(src.dnd),
					dndUntilMs: src.dndUntilMs,
					focusMode: src.focusMode,
					privacyMask: Boolean(src.privacyMask),
					mutedApps: src.mutedApps,
					bypassApps: src.bypassApps
				}
			: emptySnap;
	});

	const items = $derived(active ? (notifs?.items ?? []) : frozenSnap.items);
	const dnd = $derived(active ? Boolean(notifs?.dnd) : frozenSnap.dnd);
	const dndUntilMs = $derived(active ? (notifs?.dndUntilMs ?? null) : frozenSnap.dndUntilMs);
	const focusMode = $derived<FocusModeId>(active ? (notifs?.focusMode ?? 'none') : frozenSnap.focusMode);
	const privacyMask = $derived(active ? Boolean(notifs?.privacyMask) : frozenSnap.privacyMask);
	const mutedApps = $derived(active ? (notifs?.mutedApps ?? []) : frozenSnap.mutedApps);
	const bypassApps = $derived(active ? (notifs?.bypassApps ?? []) : frozenSnap.bypassApps);

	// Snapshot unseen items for this visit and mark read when panel opens
	$effect(() => {
		const isOpen = active && panelMapped;
		const provider = notifs;
		if (!isOpen) {
			didMarkReadThisOpen = false;
			untrack(() => {
				searchOpen = false;
				searchQuery = '';
				activeFilter = 'all';
				tailLimits = {};
			});
			return;
		}
		if (!provider || didMarkReadThisOpen) return;
		didMarkReadThisOpen = true;
		untrack(() => {
			const unread = new Set<string>();
			for (const it of provider.items) {
				if (!it.read) unread.add(it.id);
			}
			sessionUnreadIds = unread;
			provider.markRead?.();
		});
	});

	let clockNowMs = $state(Date.now());
	$effect(() => {
		if (!active || !panelMapped || isSessionPaused) return;
		clockNowMs = Date.now();
		if (items.length === 0 && !dndUntilMs) return;
		const tid = setInterval(() => {
			clockNowMs = Date.now();
		}, 30_000);
		return () => clearInterval(tid);
	});

	const sessionUnreadCount = $derived.by(() => {
		let c = 0;
		for (const it of items) {
			if (sessionUnreadIds.has(it.id)) c++;
		}
		return c;
	});
	const urgentCount = $derived.by(() => {
		let c = 0;
		for (const it of items) {
			if (it.urgency >= 2) c++;
		}
		return c;
	});

	const filteredItems = $derived.by(() => {
		const q = searchQuery.trim().toLowerCase();
		return items.filter((it) => {
			if (activeFilter === 'unread' && !sessionUnreadIds.has(it.id)) return false;
			if (activeFilter === 'urgent' && it.urgency < 2) return false;
			if (!q) return true;
			return (
				it.appName.toLowerCase().includes(q) ||
				it.summary.toLowerCase().includes(q) ||
				it.body.toLowerCase().includes(q)
			);
		});
	});

	const groups = $derived(groupNotifications(filteredItems));
	const visibleGroups = $derived(groups.slice(0, groupLimit));
	const dayBuckets = $derived(splitNotificationDayBuckets(visibleGroups, clockNowMs));
	const remainingGroups = $derived(Math.max(0, groups.length - visibleGroups.length));
	const totalCount = $derived(items.length);

	// Prune per-notification UI state when notifications are dismissed (gated on `active`)
	$effect(() => {
		if (!active) return;
		const liveIds = new Set(items.map((it) => it.id));
		const liveGroupKeys = new Set(groups.map((g) => g.key));
		untrack(() => {
			for (const id of Object.keys(itemCtxMenus)) {
				if (!liveIds.has(id)) delete itemCtxMenus[id];
			}
			const msgKeys = Object.keys(expandedMsgs);
			if (msgKeys.some((k) => !liveIds.has(k))) {
				const next: Record<string, boolean> = {};
				for (const k of msgKeys) {
					if (liveIds.has(k)) next[k] = expandedMsgs[k];
				}
				expandedMsgs = next;
			}
			const draftKeys = Object.keys(replyDrafts);
			if (draftKeys.some((k) => !liveIds.has(k))) {
				const next: Record<string, string> = {};
				for (const k of draftKeys) {
					if (liveIds.has(k)) next[k] = replyDrafts[k];
				}
				replyDrafts = next;
			}
			const grpKeys = Object.keys(expandedGroups);
			if (grpKeys.some((k) => !liveGroupKeys.has(k))) {
				const next: Record<string, boolean> = {};
				for (const k of grpKeys) {
					if (liveGroupKeys.has(k)) next[k] = expandedGroups[k];
				}
				expandedGroups = next;
			}
			const mountedKeys = Object.keys(mountedGroups);
			if (mountedKeys.some((k) => !liveGroupKeys.has(k))) {
				const next: Record<string, boolean> = {};
				for (const k of mountedKeys) {
					if (liveGroupKeys.has(k)) next[k] = mountedGroups[k];
				}
				mountedGroups = next;
			}
		});
	});

	$effect(() => {
		return () => {
			for (const t of expandGroupTimers.values()) clearTimeout(t);
			expandGroupTimers.clear();
			for (const t of collapseGroupTimers.values()) clearTimeout(t);
			collapseGroupTimers.clear();
			dismissingIds.clear();
			dismissingGroups.clear();
			cardWidgets.clear();
			groupWidgets.clear();
		};
	});
	const activeFocusMeta = $derived(getFocusModeMeta(focusMode));
	const dndRemainingText = $derived(formatRemainingMs(dndUntilMs, clockNowMs));

	const headerSubtitle = $derived.by(() => {
		if (focusMode !== 'none') {
			return dndRemainingText
				? `${activeFocusMeta.label} · ${dndRemainingText}`
				: activeFocusMeta.label;
		}
		if (dnd) {
			return dndRemainingText ? `Do Not Disturb · ${dndRemainingText}` : 'Do Not Disturb';
		}
		if (totalCount === 0) return 'All caught up';
		return `${totalCount} ${totalCount === 1 ? 'alert' : 'alerts'} · ${groups.length} ${groups.length === 1 ? 'app' : 'apps'}`;
	});

	const focusSegmentOptions = $derived<SegmentOption<FocusModeId>[]>(
		FOCUS_MODES.slice(0, 4).map((m) => ({
			id: m.id,
			label: m.shortLabel,
			icon: m.icon,
			active: focusMode === m.id
		}))
	);

	const extraFocusModes = FOCUS_MODES.slice(4);

	const panelWidth = $derived(
		presentation === 'subpage' || presentation === 'tab' ? 360 : 396
	);
	const listHeight = $derived(
		presentation === 'standalone' ? 420 : presentation === 'subpage' ? 320 : 356
	);

	const dndPresetItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Do Not Disturb', section: true },
		{
			id: 'off',
			label: 'Off',
			icon: 'notifications_active',
			checked: !dnd && focusMode === 'none',
			action: () => {
				void notifs?.setFocusMode?.('none');
				void notifs?.setDnd(false);
			}
		},
		{ id: 'sep', label: '', separator: true },
		{
			id: '15m',
			label: 'For 15 minutes',
			icon: 'timer',
			action: () => void notifs?.setDnd(true, 15 * 60_000)
		},
		{
			id: '1h',
			label: 'For 1 hour',
			icon: 'schedule',
			action: () => void notifs?.setDnd(true, 60 * 60_000)
		},
		{
			id: 'tomorrow',
			label: 'Until tomorrow, 8:00 AM',
			icon: 'bedtime',
			action: () => void notifs?.setDnd(true, msUntilTomorrowMorning(8))
		},
		{
			id: 'indef',
			label: 'Until turned off',
			icon: 'do_not_disturb_on',
			action: () => void notifs?.setDnd(true)
		}
	]);

	function isAppMuted(appName: string): boolean {
		return mutedApps.includes(normAppKey(appName));
	}

	function isAppBypassed(appName: string): boolean {
		return bypassApps.includes(normAppKey(appName));
	}

	function toggleGroup(key: string): void {
		const pendingExpand = expandGroupTimers.get(key);
		if (pendingExpand) {
			clearTimeout(pendingExpand);
			expandGroupTimers.delete(key);
		}
		const pendingCollapse = collapseGroupTimers.get(key);
		if (pendingCollapse) {
			clearTimeout(pendingCollapse);
			collapseGroupTimers.delete(key);
		}
		const isOpen = Boolean(expandedGroups[key]) || Boolean(pendingExpand);
		const animMs = scaleDuration(190);
		if (!isOpen) {
			mountedGroups = { ...mountedGroups, [key]: true };
			if (animMs <= 0) {
				expandedGroups = { ...expandedGroups, [key]: true };
			} else {
				const t = setTimeout(() => {
					expandGroupTimers.delete(key);
					if (mountedGroups[key]) {
						expandedGroups = { ...expandedGroups, [key]: true };
					}
				}, 16);
				expandGroupTimers.set(key, t);
			}
		} else {
			expandedGroups = { ...expandedGroups, [key]: false };
			if (tailLimits[key] !== undefined) {
				const nextLimits = { ...tailLimits };
				delete nextLimits[key];
				tailLimits = nextLimits;
			}
			if (animMs <= 0) {
				const next = { ...mountedGroups };
				delete next[key];
				mountedGroups = next;
			} else {
				const t = setTimeout(() => {
					collapseGroupTimers.delete(key);
					if (!expandedGroups[key]) {
						const next = { ...mountedGroups };
						delete next[key];
						mountedGroups = next;
					}
				}, animMs + 25);
				collapseGroupTimers.set(key, t);
			}
		}
	}

	function toggleMsg(id: string): void {
		expandedMsgs = { ...expandedMsgs, [id]: !expandedMsgs[id] };
	}

	function submitReply(item: NotificationEntry): void {
		const text = (replyDrafts[item.id] ?? '').trim();
		if (!text || !notifs) return;
		void notifs.sendReply?.(item.id, text);
		replyDrafts = { ...replyDrafts, [item.id]: '' };
		announce(panelWidget, `Reply sent to ${item.appName}`, 'medium');
	}

	function copyOtpInPanel(item: NotificationEntry): void {
		if (!item.otpCode) return;
		void clipboard.writeText(item.otpCode);
		copiedOtpId = item.id;
		announce(panelWidget, `Verification code ${item.otpCode} copied`, 'medium');
		if (copiedOtpTimer !== null) clearTimeout(copiedOtpTimer);
		copiedOtpTimer = setTimeout(() => {
			copiedOtpTimer = null;
			if (copiedOtpId === item.id) copiedOtpId = null;
		}, 1200);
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

	function bindCardWidget(id: string) {
		return setup((w: any) => {
			cardWidgets.set(id, w);
			return () => {
				if (cardWidgets.get(id) === w) cardWidgets.delete(id);
			};
		});
	}

	function bindGroupWidget(key: string) {
		return setup((w: any) => {
			groupWidgets.set(key, w);
			return () => {
				if (groupWidgets.get(key) === w) groupWidgets.delete(key);
			};
		});
	}

	function dismissItemAnimated(id: string): void {
		if (dismissingIds.has(id)) return;
		const animMs = scaleDuration(140);
		if (animMs <= 0) {
			void notifs?.dismiss(id);
			return;
		}
		dismissingIds.add(id);
		void animateWidgetExit(cardWidgets.get(id), { toX: 48, durationMs: 140 }).finally(() => {
			dismissingIds.delete(id);
			void notifs?.dismiss(id);
		});
	}

	function clearGroup(group: NotificationGroup, immediate = false): void {
		if (immediate) {
			for (const it of group.items) void notifs?.dismiss(it.id);
			announce(panelWidget, `Cleared notifications from ${group.appName}`, 'medium');
			return;
		}
		if (dismissingGroups.has(group.key)) return;
		const animMs = scaleDuration(140);
		if (animMs <= 0) {
			for (const it of group.items) void notifs?.dismiss(it.id);
			announce(panelWidget, `Cleared notifications from ${group.appName}`, 'medium');
			return;
		}
		dismissingGroups.add(group.key);
		void animateWidgetExit(groupWidgets.get(group.key), { toX: 48, durationMs: 140 }).finally(
			() => {
				dismissingGroups.delete(group.key);
				for (const it of group.items) void notifs?.dismiss(it.id);
				announce(panelWidget, `Cleared notifications from ${group.appName}`, 'medium');
			}
		);
	}

	function toggleSearch(): void {
		if (searchOpen) {
			searchOpen = false;
			searchQuery = '';
		} else {
			searchOpen = true;
			queueMicrotask(() => {
				searchEntryWidget?.grab_focus?.();
			});
		}
	}

	const attachSearchEntry = setup((w: any) => {
		searchEntryWidget = w;
		return () => {
			if (searchEntryWidget === w) searchEntryWidget = null;
		};
	});

	function snoozeItem(item: NotificationEntry, label: string, durationMs: number): void {
		void notifs?.snooze?.(item.id, durationMs);
		announce(panelWidget, `Snoozed ${item.appName} for ${label}`, 'medium');
	}

	function buildItemMenu(item: NotificationEntry): ContextMenuItem[] {
		const muted = isAppMuted(item.appName);
		const bypassed = isAppBypassed(item.appName);
		const shortApp = truncate(item.appName, 16);
		const copyText = [item.summary, item.body].filter(Boolean).join('\n');

		return [
			{ id: 'snooze-hdr', label: 'Snooze', section: true },
			...SNOOZE_PRESETS.map((preset) => ({
				id: `snooze-${preset.id}`,
				label: `Snooze · ${preset.label}`,
				icon: 'snooze',
				action: () => snoozeItem(item, preset.label, preset.getMs())
			})),
			{ id: 'sep-rules', label: '', separator: true },
			...(muted
				? [
						{
							id: 'unmute',
							label: `Unmute ${shortApp}`,
							icon: 'notifications',
							action: () => void notifs?.setAppRule?.(item.appName, { muted: false })
						}
					]
				: [
						{
							id: 'mute-1h',
							label: `Mute ${shortApp} (1h)`,
							icon: 'notifications_off',
							action: () =>
								void notifs?.setAppRule?.(item.appName, { mutedUntilMs: Date.now() + 3600_000 })
						},
						{
							id: 'mute-forever',
							label: `Mute ${shortApp}`,
							icon: 'notifications_off',
							action: () => void notifs?.setAppRule?.(item.appName, { muted: true })
						}
					]),
			{
				id: 'bypass',
				label: bypassed ? `Stop bypassing DND for ${shortApp}` : `Allow ${shortApp} in DND`,
				icon: bypassed ? 'do_not_disturb_on' : 'do_not_disturb_off',
				checked: bypassed,
				action: () => void notifs?.setAppRule?.(item.appName, { bypassDnd: !bypassed })
			},
			{
				id: 'rules-page',
				label: 'Manage app rules…',
				icon: 'tune',
				action: () => (page = 'rules')
			},
			{ id: 'sep-actions', label: '', separator: true },
			...(copyText && !privacyMask
				? [
						{
							id: 'copy',
							label: 'Copy message',
							icon: 'content_copy',
							action: () => {
								void clipboard.writeText(copyText);
								announce(panelWidget, 'Notification text copied', 'low');
							}
						}
					]
				: []),
			{
				id: 'dismiss',
				label: 'Dismiss',
				icon: 'close',
				danger: true,
				action: () => void notifs?.dismiss(item.id)
			}
		];
	}

	const allKnownRuleApps = $derived.by(() => {
		if (!active || page !== 'rules') return [];
		const map = new Map<string, string>();
		for (const m of mutedApps) map.set(m, m);
		for (const b of bypassApps) map.set(b, b);
		for (const it of items) {
			const k = normAppKey(it.appName);
			if (k && !map.has(k)) map.set(k, it.appName);
		}
		return [...map.entries()].map(([key, label]) => ({
			key,
			label,
			muted: mutedApps.includes(key),
			bypassed: bypassApps.includes(key)
		}));
	});

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		const scope = new SignalScope();
		panelMapped = typeof w.get_mapped === 'function' ? Boolean(w.get_mapped()) : true;
		scope.connect(w, 'map', () => {
			panelMapped = true;
		});
		scope.connect(w, 'unmap', () => {
			panelMapped = false;
		});
		return () => {
			scope.dispose();
			panelMapped = false;
			if (panelWidget === w) panelWidget = null;
			if (copiedOtpTimer !== null) {
				clearTimeout(copiedOtpTimer);
				copiedOtpTimer = null;
			}
		};
	});
	function handleKeyDownCapture(e: { key: string; altKey?: boolean; ctrlKey?: boolean }): boolean {
		if (e.ctrlKey && e.key.toLowerCase() === 'f' && page === 'main') {
			searchOpen = true;
			queueMicrotask(() => searchEntryWidget?.grab_focus?.());
			return true;
		}
		if (e.key === '/' && page === 'main' && !isFocusedEditable(panelWidget)) {
			searchOpen = true;
			queueMicrotask(() => searchEntryWidget?.grab_focus?.());
			return true;
		}
		if (e.key === 'Escape') {
			if (isFocusedEditable(panelWidget)) {
				if (searchQuery.trim().length > 0) {
					searchQuery = '';
					return true;
				}
				if (searchOpen) {
					searchOpen = false;
					return true;
				}
				return false;
			}
			if (searchQuery.trim().length > 0) {
				searchQuery = '';
				return true;
			}
			if (searchOpen) {
				searchOpen = false;
				return true;
			}
			if (page !== 'main') {
				page = 'main';
				return true;
			}
			return false;
		}
		const backKey = isWidgetRtl(panelWidget) ? 'ArrowRight' : 'ArrowLeft';
		if (e.altKey && e.key === backKey && page !== 'main') {
			page = 'main';
			return true;
		}
		return false;
	}
</script>

{#snippet historyCard(
	item: NotificationEntry,
	group: NotificationGroup,
	posCls: string,
	isGroupHead: boolean,
	isGroupExpanded: boolean
)}
	{@const isCollapsedGroup = isGroupHead && group.count > 1 && !isGroupExpanded}
	{@const isMsgExpanded = Boolean(expandedMsgs[item.id])}
	{@const isUnread = sessionUnreadIds.has(item.id)}
	{@const hasOpenBtn =
		Boolean(item.hasDefaultAction) && !item.actions.some((a) => a.key === 'default')}
	{@const showSummary =
		Boolean(item.summary) &&
		item.summary.trim().toLowerCase() !== item.appName.trim().toLowerCase()}
	{@const appMuted = isAppMuted(item.appName)}
	{@const iconFile = resolveNotificationIconFile(item)}
	{@const iconName = resolveNotificationIconName(item)}
	{@const hasNativeIcon = Boolean(iconFile || (iconName && iconName !== 'notifications'))}
	{@const semanticGlyph = hasNativeIcon ? null : resolveNotificationGlyph(item.appName, item.summary)}
	{@const progressVal = extractProgressValue(notifs, item)}
	<box
		{@attach bindCardWidget(item.id)}
		class={['notif-card', posCls, { critical: item.urgency >= 2, interactive: true, unread: isUnread }]}
		spacing={10}
		valign="start"
		{@attach clickGesture(
			() => {
				if (isCollapsedGroup) clearGroup(group);
				else dismissItemAnimated(item.id);
			},
			{ button: 2, capture: true }
		)}
		{@attach swipeToDismiss({
			direction: 'both',
			threshold: 84,
			enabled: () => !isCollapsedGroup,
			onDismiss: () => void notifs?.dismiss(item.id)
		})}
		onrightclick={() => itemCtxMenus[item.id]?.open()}
	>
		<ContextMenu
			items={() => buildItemMenu(item)}
			minWidth={244}
			label={`Options for ${item.appName}`}
			onbind={(api) => (itemCtxMenus[item.id] = api)}
		/>

		{#if item.urgency >= 2}
			<box class="notif-critical-bar" vexpand />
		{/if}

		<!-- Main Content Column -->
		<box orientation="vertical" spacing={5} hexpand>
			<box spacing={8} valign="start">
				<button
					class="notif-card-hit"
					hexpand
					focusable
					aria-expanded={isGroupHead && group.count > 1 ? isGroupExpanded : isMsgExpanded}
					aria-label={`${item.appName}: ${item.summary}. ${isGroupHead && group.count > 1 ? (isGroupExpanded ? 'Collapse group' : `Expand ${group.count} alerts`) : isMsgExpanded ? 'Collapse details' : 'Expand details'}`}
					onclick={() => {
						if (isGroupHead && group.count > 1) toggleGroup(group.key);
						else toggleMsg(item.id);
					}}
				>
					<box spacing={10} valign="start" hexpand>
						<!-- App Avatar -->
						<box
							class={['notif-avatar', { monogram: !hasNativeIcon }]}
							width-request={34}
							height-request={34}
							hexpand={false}
							vexpand={false}
							halign="start"
							valign="start"
						>
							<box hexpand vexpand halign="center" valign="center">
								{#if hasNativeIcon}
									<TrayIcon file={iconFile} iconName={iconName} size={20} radius={5} />
								{:else if semanticGlyph}
									<MatIcon name={semanticGlyph} size={16} class="shell-primary-icon" />
								{:else}
									<label class="notif-monogram-letter" xalign={0.5} yalign={0.5}>
										{(item.appName || '?').charAt(0).toUpperCase()}
									</label>
								{/if}
							</box>
						</box>

						<box orientation="vertical" spacing={2} hexpand>
							<box spacing={5} valign="center">
								{#if isUnread}
									<box class="notif-unread-dot" width-request={6} height-request={6} valign="center" />
								{/if}
								<label xalign={0} class="notif-app" ellipsize="end" max-width-chars={16}>
									{item.appName}
								</label>
								<label class="shell-pop-sub shell-num">· {formatTimeAgo(item.timestampMs, clockNowMs)}</label>
								{#if appMuted}
									<MatIcon name="notifications_off" size={12} class="shell-muted" />
								{/if}
								{#if item.snoozedUntilMs && item.snoozedUntilMs > clockNowMs}
									<label class="shell-badge info">Snoozed</label>
								{/if}
							</box>

							{#if showSummary}
								<label
									xalign={0}
									class="notif-summary"
									wrap
									lines={isMsgExpanded ? 0 : 1}
									ellipsize={isMsgExpanded ? 'none' : 'end'}
								>
									{item.summary}
								</label>
							{/if}

							{#if item.body}
								{@const bodyMarkup = privacyMask && !isMsgExpanded ? null : resolveBodyMarkup(item)}
								{#if bodyMarkup}
									<label
										xalign={0}
										class="notif-body"
										wrap
										lines={isMsgExpanded ? 0 : 2}
										ellipsize={isMsgExpanded ? 'none' : 'end'}
										use-markup={true}
										markup={bodyMarkup}
									/>
								{:else}
									<label
										xalign={0}
										class="notif-body"
										wrap
										lines={isMsgExpanded ? 0 : 2}
										ellipsize={isMsgExpanded ? 'none' : 'end'}
									>
										{privacyMask && !isMsgExpanded ? 'Notification content hidden' : item.body}
									</label>
								{/if}
							{/if}

							{#if progressVal !== null && !privacyMask}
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
									<label class="shell-pop-sub shell-num">{progressVal}%</label>
								</box>
							{/if}
						</box>
					</box>
				</button>

				{#if item.imagePath && !privacyMask && !isMsgExpanded}
					<box
						class="np-thumb-drag"
						overflow="hidden"
						tooltip="Drag image to another app"
						{@attach nativeDragSource({
							action: 'copy',
							getFiles: () => (item.imagePath ? [item.imagePath] : []),
							iconName: 'image-x-generic'
						})}
					>
						<CoverImage file={item.imagePath} width={44} height={44} radius={8} />
					</box>
				{/if}

				<!-- Card Action Icons: Stack Count, Options/Snooze Menu, Dismiss -->
				<box spacing={3} valign="start">
					{#if isGroupHead && group.count > 1}
						<button
							class="np-stack-toggle"
							focusable
							aria-expanded={isGroupExpanded}
							aria-label={isGroupExpanded
								? `Collapse ${group.count} from ${group.appName}`
								: `Expand ${group.count} from ${group.appName}`}
							onclick={() => toggleGroup(group.key)}
						>
							<box spacing={2} valign="center">
								<label class="notif-count-pill shell-num" class:expanded={isGroupExpanded}>
									{group.count}
								</label>
								<MatIcon
									name="keyboard_arrow_down"
									size={15}
									class={isGroupExpanded ? 'notif-chevron expanded' : 'notif-chevron'}
								/>
							</box>
						</button>
					{/if}
					<button
						class="shell-icon-btn sm np-mini-btn"
						width-request={26}
						height-request={26}
						focusable
						aria-label={`Snooze or configure rules for ${item.appName}`}
						tooltip="Snooze & app rules"
						onclick={() => itemCtxMenus[item.id]?.open()}
					>
						<MatIcon name="more_horiz" size={14} class="shell-muted" />
					</button>
					<button
						class="shell-icon-btn sm notif-dismiss np-mini-btn"
						width-request={26}
						height-request={26}
						focusable
						aria-label={isCollapsedGroup
							? `Dismiss all ${group.count} from ${group.appName}`
							: `Dismiss notification from ${item.appName}`}
						tooltip={isCollapsedGroup ? `Clear all ${group.count}` : 'Dismiss'}
						onclick={() => {
							if (isCollapsedGroup) clearGroup(group);
							else dismissItemAnimated(item.id);
						}}
					>
						<MatIcon name="close" size={14} class="shell-muted" />
					</button>
				</box>
			</box>

			<!-- Expanded Full Preview Image -->
			{#if isMsgExpanded && item.imagePath && !privacyMask}
				<box
					class="np-thumb-drag"
					overflow="hidden"
					margin-top={2}
					tooltip="Drag image to another app"
					{@attach nativeDragSource({
						action: 'copy',
						getFiles: () => (item.imagePath ? [item.imagePath] : []),
						iconName: 'image-x-generic'
					})}
				>
					<CoverImage file={item.imagePath} width={300} height={148} radius={10} />
				</box>
			{/if}

			{#if item.repliedText}
				<box spacing={5} valign="center">
					<MatIcon name="reply" size={13} class="shell-primary-icon" />
					<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={36}>
						Replied: {item.repliedText}
					</label>
				</box>
			{/if}

			{#if item.otpCode && !isCollapsedGroup && !privacyMask}
				<button
					class={['notif-otp-btn', { copied: copiedOtpId === item.id }]}
					focusable
					aria-label={`Copy verification code ${item.otpCode}`}
					tooltip={`Copy ${item.otpCode} to clipboard`}
					onclick={() => copyOtpInPanel(item)}
				>
					<box spacing={6} halign="center" valign="center">
						<MatIcon name={copiedOtpId === item.id ? 'check' : 'content_copy'} size={14} />
						<label class="shell-num">
							{copiedOtpId === item.id ? 'Copied' : `Copy ${item.otpDisplay ?? item.otpCode}`}
						</label>
					</box>
				</button>
			{/if}

			{#if item.supportsReply && !isCollapsedGroup && !privacyMask}
				<box class="notif-reply-row" spacing={6} valign="center">
					<entry
						class="notif-reply-input"
						hexpand
						placeholder-text={item.replyPlaceholder || 'Reply…'}
						aria-label={`Reply to ${item.appName}`}
						text={replyDrafts[item.id] ?? ''}
						oninput={(v: string) => (replyDrafts = { ...replyDrafts, [item.id]: v ?? '' })}
						onactivate={() => submitReply(item)}
					/>
					<button
						class="notif-reply-send"
						width-request={30}
						height-request={30}
						focusable
						aria-label="Send reply"
						tooltip="Send reply"
						disabled={!(replyDrafts[item.id] ?? '').trim()}
						onclick={() => submitReply(item)}
					>
						<MatIcon name="send" size={14} />
					</button>
				</box>
			{/if}

			{#if (item.actions.length > 0 || hasOpenBtn) && !isCollapsedGroup}
				<box spacing={6} margin-top={2} valign="center">
					{#if hasOpenBtn}
						<button
							class="notif-action-btn"
							focusable
							aria-label={`Open ${item.appName}`}
							onclick={() => {
								void notifs?.invokeAction(item.id, 'default');
								handleClose?.();
							}}
						>
							<box spacing={4} valign="center">
								<MatIcon name="open_in_new" size={13} />
								<label>Open</label>
							</box>
						</button>
					{/if}
					{#each item.actions.slice(0, 3) as act (act.key)}
						<button
							class="notif-action-btn"
							focusable
							aria-label={act.label}
							onclick={() => void notifs?.invokeAction(item.id, act.key)}
						>
							{truncate(act.label, 18)}
						</button>
					{/each}
				</box>
			{/if}
		</box>
	</box>
{/snippet}

<box
	{@attach attachPanel}
	onkeydowncapture={handleKeyDownCapture}
	class={['notif-panel', `pres-${presentation}`]}
	orientation="vertical"
	hexpand
	spacing={10}
	width-request={panelWidth}
	accessible-role="region"
	aria-label="Notification center"
>
	<stack
		transition-type="slide-left-right"
		transition-duration={scaleDuration(180)}
		vhomogeneous={false}
		hhomogeneous={true}
		visible-child-name={page}
	>
		<!-- ==================== MAIN NOTIFICATION CENTER ==================== -->
		<box stack-name="main" orientation="vertical" spacing={10}>
			<PopoverHeader
				title="Notifications"
				subtitle={headerSubtitle}
				icon={presentation === 'subpage'
					? ''
					: focusMode !== 'none' && focusMode !== 'dnd'
						? activeFocusMeta.icon
						: dnd || focusMode === 'dnd'
							? 'notifications_off'
							: 'notifications'}
				showBack={presentation === 'subpage' && Boolean(handleBack)}
				onback={() => handleBack?.()}
			>
				{#snippet actions()}
					<button
						class="shell-icon-btn sm"
						class:on={searchOpen || searchQuery.trim().length > 0}
						width-request={32}
						height-request={32}
						focusable
						aria-pressed={searchOpen}
						aria-label={searchOpen ? 'Close search' : 'Search notifications'}
						tooltip="Search (Ctrl+F or /)"
						onclick={toggleSearch}
					>
						<MatIcon name="search" size={16} />
					</button>

					<box valign="center">
						<ContextMenu
							items={dndPresetItems}
							minWidth={224}
							label="Do Not Disturb presets"
							onbind={(api) => (dndMenu = api)}
						/>
						<button
							class="shell-icon-btn sm"
							class:on={dnd}
							width-request={32}
							height-request={32}
							focusable
							aria-pressed={dnd}
							aria-label={dnd ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'}
							tooltip="Do Not Disturb (Click: Toggle · Right-click: Presets)"
							onclick={() => void notifs?.setDnd(!dnd)}
							onrightclick={() => dndMenu?.open()}
						>
							<MatIcon name="notifications_off" size={16} filled={dnd} />
						</button>
					</box>

					{#if notifs?.setPrivacyMask}
						<button
							class="shell-icon-btn sm"
							class:on={privacyMask}
							width-request={32}
							height-request={32}
							focusable
							aria-pressed={privacyMask}
							aria-label={privacyMask ? 'Show notification content' : 'Hide notification content'}
							tooltip={privacyMask ? 'Privacy mask ON' : 'Hide notification content'}
							onclick={() => void notifs?.setPrivacyMask?.(!privacyMask)}
						>
							<MatIcon name={privacyMask ? 'visibility_off' : 'visibility'} size={16} />
						</button>
					{/if}

					<button
						class="shell-icon-btn sm"
						width-request={32}
						height-request={32}
						focusable
						aria-label="Notification app rules and Focus Modes"
						tooltip="App rules & Focus Modes"
						onclick={() => (page = 'rules')}
					>
						<MatIcon name="tune" size={16} />
					</button>

					{#if totalCount > 0}
						<button
							class="shell-chip sm"
							focusable
							aria-label="Clear all notifications"
							tooltip="Clear all notifications"
							onclick={() => void notifStore.clearAllWithUndo(ctx)}
						>
							Clear
						</button>
					{/if}

					{#if presentation === 'standalone' && handleClose}
						<button
							class="shell-icon-btn sm"
							width-request={32}
							height-request={32}
							focusable
							aria-label="Close notification center"
							tooltip="Close (Esc)"
							onclick={() => handleClose?.()}
						>
							<MatIcon name="close" size={16} />
						</button>
					{/if}
				{/snippet}
			</PopoverHeader>

			<!-- UndoToast immediately after Clear All -->
			{#if notifStore.undoVisible}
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

			<!-- Active DND Hero Banner (exact original NotificationPill layout) -->
			{#if dnd && !hasFocusModeModule}
				<box class="shell-card notif-dnd-banner" orientation="vertical" spacing={8}>
					<box spacing={10} valign="center">
						<box
							class="cc-device-avatar on"
							width-request={34}
							height-request={34}
							hexpand={false}
							vexpand={false}
							valign="center"
							halign="center"
						>
							<box hexpand vexpand halign="center" valign="center">
								<MatIcon name="notifications_off" size={17} />
							</box>
						</box>
						<box orientation="vertical" spacing={1} hexpand valign="center">
							<label xalign={0} class="notif-summary">Do Not Disturb</label>
							<label xalign={0} class="shell-pop-sub">{dndRemainingText || 'Until turned off'}</label>
						</box>
						<button
							class="shell-chip sm on"
							focusable
							aria-label="Turn off Do Not Disturb"
							onclick={() => void notifs?.setDnd(false)}
						>
							Turn off
						</button>
					</box>
				</box>
			{/if}

			<!-- Optional Focus Mode Selector (shown ONLY when `focus-mode` module is explicitly enabled) -->
			{#if hasFocusModeModule}
				<box orientation="vertical" spacing={6}>
					<SegmentedControl
						label="Focus mode"
						options={focusSegmentOptions}
						value={focusMode}
						onchange={(mode: FocusModeId) => {
							void notifs?.setFocusMode?.(mode);
							announce(panelWidget, `Focus mode set to ${getFocusModeMeta(mode).label}`, 'medium');
						}}
					/>
					<box spacing={5} valign="center">
						{#each extraFocusModes as fm (fm.id)}
							<button
								class="shell-chip sm"
								class:on={focusMode === fm.id}
								focusable
								aria-pressed={focusMode === fm.id}
								aria-label={`${fm.label} focus mode`}
								tooltip={fm.description}
								onclick={() => {
									const next: FocusModeId = focusMode === fm.id ? 'none' : fm.id;
									void notifs?.setFocusMode?.(next);
									announce(panelWidget, `Focus mode set to ${getFocusModeMeta(next).label}`, 'medium');
								}}
							>
								<box spacing={4} valign="center">
									<MatIcon name={fm.icon} size={13} />
									<label>{fm.label}</label>
								</box>
							</button>
						{/each}
						<box hexpand />
						<button
							class="shell-chip sm"
							focusable
							aria-label="Timed Do Not Disturb presets"
							tooltip="DND timers (15m / 1h / Tomorrow)"
							onclick={() => dndMenu?.open()}
						>
							<box spacing={4} valign="center">
								<MatIcon name="schedule" size={13} />
								<label>{dndRemainingText || 'Timer'}</label>
							</box>
						</button>
					</box>
				</box>
			{/if}

			<!-- Collapsible Search Bar & Quick Filter Chips -->
			<revealer
				reveal-child={searchOpen}
				transition-type="slide-down"
				transition-duration={scaleDuration(170)}
			>
				<box class="notif-search-box" spacing={6} valign="center">
					<MatIcon name="search" size={15} class="shell-muted" />
					<entry
						{@attach attachSearchEntry}
						class="notif-search-input"
						hexpand
						placeholder-text="Filter by app, title, or text…"
						aria-label="Filter notifications"
						text={searchQuery}
						oninput={(v: string) => (searchQuery = v ?? '')}
					/>
					{#if searchQuery.trim().length > 0}
						<button
							class="shell-icon-btn sm np-mini-btn"
							width-request={22}
							height-request={22}
							focusable
							aria-label="Clear search query"
							onclick={() => {
								searchQuery = '';
								searchEntryWidget?.grab_focus?.();
							}}
						>
							<MatIcon name="close" size={13} />
						</button>
					{/if}
				</box>
			</revealer>

			{#if totalCount > 0 && (sessionUnreadCount > 0 || urgentCount > 0)}
				<box class="notif-filter-row" spacing={6} valign="center">
					<button
						class="shell-chip sm notif-filter-chip"
						class:on={activeFilter === 'all'}
						focusable
						aria-pressed={activeFilter === 'all'}
						onclick={() => (activeFilter = 'all')}
					>
						All
					</button>
					{#if sessionUnreadCount > 0}
						<button
							class="shell-chip sm notif-filter-chip"
							class:on={activeFilter === 'unread'}
							focusable
							aria-pressed={activeFilter === 'unread'}
							onclick={() => (activeFilter = activeFilter === 'unread' ? 'all' : 'unread')}
						>
							Unread · {sessionUnreadCount}
						</button>
					{/if}
					{#if urgentCount > 0}
						<button
							class="shell-chip sm notif-filter-chip"
							class:on={activeFilter === 'urgent'}
							focusable
							aria-pressed={activeFilter === 'urgent'}
							onclick={() => (activeFilter = activeFilter === 'urgent' ? 'all' : 'urgent')}
						>
							Urgent · {urgentCount}
						</button>
					{/if}
				</box>
			{/if}

			<!-- Grouped Notification History -->
			{#if groups.length > 0}
				<scrolledwindow
					propagate-natural-height={true}
					max-content-height={listHeight}
					vscrollbar-policy="automatic"
					hscrollbar-policy="never"
				>
					<box orientation="vertical" spacing={8} margin-end={4}>
						{#each dayBuckets as bucket (bucket.id)}
							{#if bucket.label}
								<label class="notif-section-lbl" xalign={0}>{bucket.label}</label>
							{/if}
							{#each bucket.groups as group (group.key)}
								{@const isMulti = group.count > 1}
								{@const isGroupExpanded = isMulti && Boolean(expandedGroups[group.key])}
								{@const tailLimit = tailLimits[group.key] ?? 12}
								{@const visibleTail = isMulti ? group.items.slice(1, 1 + tailLimit) : []}
								{@const remainingTail = isMulti ? Math.max(0, group.items.length - 1 - visibleTail.length) : 0}
								<box
									{@attach bindGroupWidget(group.key)}
									class="notif-group-wrap"
									orientation="vertical"
									spacing={0}
									{@attach swipeToDismiss({
										direction: 'both',
										threshold: 88,
										enabled: () => isMulti && !isGroupExpanded,
										onDismiss: () => clearGroup(group, true)
									})}
								>
									{@render historyCard(
										group.latest,
										group,
										isGroupExpanded ? 'group-first' : 'single',
										true,
										isGroupExpanded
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
												aria-label={`Show ${group.count} notifications from ${group.appName}`}
												onclick={() => toggleGroup(group.key)}
											>
												<box orientation="vertical" spacing={0}>
													<box class="notif-stack-peek" />
													{#if group.count > 2}
														<box class="notif-stack-peek-2" />
													{/if}
												</box>
											</button>
										</revealer>

										<revealer
											reveal-child={isGroupExpanded}
											transition-type="slide-down"
											transition-duration={scaleDuration(180)}
										>
											{#if mountedGroups[group.key]}
												<box orientation="vertical" spacing={2} margin-top={2}>
													{#each visibleTail as item, idx (item.id)}
														{@render historyCard(
															item,
															group,
															remainingTail === 0 && idx === visibleTail.length - 1
																? 'group-last'
																: 'group-mid',
															false,
															true
														)}
													{/each}
													<box spacing={6} halign="end" margin-top={2}>
														{#if remainingTail > 0}
															<button
																class="notif-action-btn"
																focusable
																aria-label={`Show more notifications from ${group.appName} (${remainingTail} more)`}
																onclick={() => {
																	tailLimits = { ...tailLimits, [group.key]: tailLimit + 20 };
																}}
															>
																Show more ({remainingTail} more)
															</button>
														{/if}
														<button
															class="notif-action-btn muted"
															focusable
															aria-label={`Clear all ${group.count} notifications from ${group.appName}`}
															onclick={() => clearGroup(group)}
														>
															Clear all {group.count} from {truncate(group.appName, 14)}
														</button>
													</box>
												</box>
											{/if}
										</revealer>
									{/if}
								</box>
							{/each}
						{/each}
						{#if remainingGroups > 0}
							<button
								class="shell-btn ghost"
								halign="center"
								margin-top={4}
								focusable
								aria-label={`Show more notification groups (${remainingGroups} remaining)`}
								onclick={() => (groupLimit += 24)}
							>
								Show more ({remainingGroups} remaining)
							</button>
						{/if}
					</box>
				</scrolledwindow>
			{:else}
				<box
					class="notif-empty"
					orientation="vertical"
					spacing={6}
					halign="center"
					valign="center"
					height-request={180}
				>
					<MatIcon
						name={searchQuery
							? 'search_off'
							: focusMode !== 'none' && focusMode !== 'dnd'
								? activeFocusMeta.icon
								: dnd || focusMode === 'dnd'
									? 'notifications_off'
									: 'notifications'}
						size={32}
						class="shell-muted"
					/>
					<label class="notif-summary">
						{searchQuery
							? 'No matching notifications'
							: focusMode !== 'none' && focusMode !== 'dnd'
								? `${activeFocusMeta.label} mode is on`
								: dnd || focusMode === 'dnd'
									? 'Do Not Disturb is on'
									: 'All caught up'}
					</label>
					<label class="shell-pop-sub">
						{searchQuery
							? 'Try a different filter query'
							: 'New alerts will appear here automatically'}
					</label>
				</box>
			{/if}
		</box>

		<!-- ==================== APP RULES SUBPAGE ==================== -->
		<box stack-name="rules" orientation="vertical" spacing={10}>
			<PopoverHeader
				title="App Rules"
				subtitle="Per-application mute & DND bypass"
				showBack={true}
				onback={() => (page = 'main')}
			/>

			{#if allKnownRuleApps.length === 0}
				<box
					class="notif-empty"
					orientation="vertical"
					spacing={6}
					halign="center"
					valign="center"
					height-request={180}
				>
					<MatIcon name="tune" size={28} class="shell-muted" />
					<label class="notif-summary">No app rules yet</label>
					<label class="shell-pop-sub">Right-click or open the menu on any notification</label>
				</box>
			{:else}
				<VirtualList
					items={allKnownRuleApps}
					heightRequest={listHeight}
					hexpand
					ariaLabel="Notification app rules"
				>
					{#snippet row(app)}
						<box class="shell-card compact" spacing={8} valign="center" margin-bottom={6} margin-end={4}>
							<label xalign={0} hexpand ellipsize="end" class="notif-summary">
								{app.label}
							</label>
							<button
								class="shell-chip sm"
								class:on={app.muted}
								focusable
								aria-pressed={app.muted}
								aria-label={app.muted ? `Unmute ${app.label}` : `Mute ${app.label}`}
								onclick={() => void notifs?.setAppRule?.(app.key, { muted: !app.muted })}
							>
								{app.muted ? 'Muted' : 'Mute'}
							</button>
							<button
								class="shell-chip sm"
								class:on={app.bypassed}
								focusable
								aria-pressed={app.bypassed}
								aria-label={app.bypassed
									? `Remove DND bypass for ${app.label}`
									: `Allow ${app.label} during DND`}
								onclick={() => void notifs?.setAppRule?.(app.key, { bypassDnd: !app.bypassed })}
							>
								{app.bypassed ? 'Bypass DND' : 'Allow DND'}
							</button>
						</box>
					{/snippet}
				</VirtualList>
			{/if}
		</box>
	</stack>
</box>
