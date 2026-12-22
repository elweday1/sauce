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
	import { swipeToDismiss } from '#ui/gestures';
	import { animateWidgetExit, scaleDuration } from '#ui/motion';
	import { isFocusedEditable, isWidgetRtl, ref, setup, SignalScope } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import type { FocusModeId, NotificationEntry, SessionContract } from './deps.types.ts';
	import {
		ContextMenu,
		EmptyState,
		MatIcon,
		PanelScroll,
		PopoverHeader,
		SegmentedControl,
		UndoToast,
		VirtualList,
		truncate,
		useCopyFeedback,
		type ContextMenuApi,
		type ContextMenuItem,
		type SegmentOption
	} from '#ui';
	import NotificationCard from './NotificationCard.svelte';
	import {
		FOCUS_MODES,
		formatRemainingMs,
		getFocusModeMeta,
		groupNotifications,
		msUntilTomorrowMorning,
		normAppKey,
		notifStore,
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
	const otpCopy = useCopyFeedback(1200);
	let dndMenu: ContextMenuApi | null = null;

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

	function pruneRecord<T>(rec: Record<string, T>, live: Set<string>): Record<string, T> | null {
		const keys = Object.keys(rec);
		if (!keys.some((k) => !live.has(k))) return null;
		const next: Record<string, T> = {};
		for (const k of keys) {
			if (live.has(k)) next[k] = rec[k];
		}
		return next;
	}

	// Prune per-notification UI state when notifications are dismissed (gated on `active`)
	$effect(() => {
		if (!active) return;
		const liveIds = new Set(items.map((it) => it.id));
		const liveGroupKeys = new Set(groups.map((g) => g.key));
		untrack(() => {
			const nextMsgs = pruneRecord(expandedMsgs, liveIds);
			if (nextMsgs) expandedMsgs = nextMsgs;
			const nextDrafts = pruneRecord(replyDrafts, liveIds);
			if (nextDrafts) replyDrafts = nextDrafts;
			const nextExp = pruneRecord(expandedGroups, liveGroupKeys);
			if (nextExp) expandedGroups = nextExp;
			const nextMounted = pruneRecord(mountedGroups, liveGroupKeys);
			if (nextMounted) mountedGroups = nextMounted;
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
		otpCopy.mark(item.otpCode, item.id);
		announce(panelWidget, `Verification code ${item.otpCode} copied`, 'medium');
	}

	function setCardWidget(id: string, w: any | null): void {
		if (w) cardWidgets.set(id, w);
		else cardWidgets.delete(id);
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
			if (searchQuery.trim().length > 0) {
				searchQuery = '';
				return true;
			}
			if (searchOpen) {
				searchOpen = false;
				return true;
			}
			if (isFocusedEditable(panelWidget)) return false;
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
	<NotificationCard
		variant="history"
		{item}
		{group}
		{posCls}
		{isGroupHead}
		{isGroupExpanded}
		{notifs}
		{privacyMask}
		nowMs={clockNowMs}
		copiedOtp={otpCopy.isCopied(item.id)}
		replyDraft={replyDrafts[item.id] ?? ''}
		isUnread={sessionUnreadIds.has(item.id)}
		isMsgExpanded={Boolean(expandedMsgs[item.id])}
		appMuted={isAppMuted(item.appName)}
		menuItems={() => buildItemMenu(item)}
		onBindCard={(w) => setCardWidget(item.id, w)}
		onToggleGroup={() => toggleGroup(group.key)}
		onToggleMsg={() => toggleMsg(item.id)}
		onDismiss={() => {
			if (isCollapsedGroup) clearGroup(group);
			else dismissItemAnimated(item.id);
		}}
		onSwipeDismiss={() => void notifs?.dismiss(item.id)}
		onCopyOtp={() => copyOtpInPanel(item)}
		onReplyDraftChange={(v) => (replyDrafts = { ...replyDrafts, [item.id]: v })}
		onSubmitReply={() => submitReply(item)}
		onInvokeAction={(key) => void notifs?.invokeAction(item.id, key)}
		onOpenDefault={() => {
			void notifs?.invokeAction(item.id, 'default');
			handleClose?.();
		}}
	/>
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
						{@attach ref((w) => (searchEntryWidget = w))}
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
				<PanelScroll {presentation} maxContentHeight={listHeight} propagateNaturalHeight={true}>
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
				</PanelScroll>
			{:else}
				<EmptyState
					class="notif-empty"
					icon={searchQuery
						? 'search_off'
						: focusMode !== 'none' && focusMode !== 'dnd'
							? activeFocusMeta.icon
							: dnd || focusMode === 'dnd'
								? 'notifications_off'
								: 'notifications'}
					iconSize={32}
					title={searchQuery
						? 'No matching notifications'
						: focusMode !== 'none' && focusMode !== 'dnd'
							? `${activeFocusMeta.label} mode is on`
							: dnd || focusMode === 'dnd'
								? 'Do Not Disturb is on'
								: 'All caught up'}
					subtitle={searchQuery
						? 'Try a different filter query'
						: 'New alerts will appear here automatically'}
				/>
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
				<EmptyState
					class="notif-empty"
					icon="tune"
					iconSize={28}
					title="No app rules yet"
					subtitle="Right-click or open the menu on any notification"
				/>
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
