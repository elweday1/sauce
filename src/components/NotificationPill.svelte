<script lang="ts">
	import { animatePopover, copyToClipboard, getGI, setup } from 'svelte-gjs';
	import { swipeToDismiss } from 'svelte-gjs/gestures';
	import { middleClick } from '../lib/gestures.js';
	import {
		ContextMenu,
		CoverImage,
		MatIcon,
		PopoverHeader,
		TrayIcon,
		shouldAutoOpen,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '../shell/index.js';
	import {
		notifications,
		resolveNotificationGlyph,
		type NotificationGroup,
		type NotificationItem
	} from '../services/notifications.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';

	let pillCtx: ContextMenuApi | null = null;
	let dndMenu: ContextMenuApi | null = null;
	let itemCtxMenus: Record<string, ContextMenuApi | null> = {};

	let page = $state<'main' | 'rules'>('main');
	let expandedGroups = $state<Record<string, boolean>>({});
	let expandedLimits = $state<Record<string, number>>({});
	let expandedMsgs = $state<Record<string, boolean>>({});
	let replyDrafts = $state<Record<string, string>>({});
	let closingCards = $state<Record<string, boolean>>({});
	let closingGroups = $state<Record<string, boolean>>({});

	function smoothDismissItem(item: NotificationItem) {
		if (closingCards[item.id]) return;
		closingCards = { ...closingCards, [item.id]: true };
		setTimeout(() => {
			notifications.dismiss(item);
			const next = { ...closingCards };
			delete next[item.id];
			closingCards = next;
		}, 185);
	}

	function smoothDismissGroup(group: NotificationGroup) {
		if (closingGroups[group.key]) return;
		closingGroups = { ...closingGroups, [group.key]: true };
		setTimeout(() => {
			notifications.clearApp(group.appName);
			const next = { ...closingGroups };
			delete next[group.key];
			closingGroups = next;
		}, 185);
	}

	const DEFAULT_GROUP_LIMIT = 8;
	const groups = $derived(notifications.groupedItems);
	const totalCount = $derived(notifications.items.length);

	const headerSubtitle = $derived(
		notifications.doNotDisturb
			? `Do Not Disturb · ${notifications.dndStatusText}`
			: totalCount === 0
				? 'All caught up'
				: `${totalCount} ${totalCount === 1 ? 'alert' : 'alerts'} · ${groups.length} ${groups.length === 1 ? 'app' : 'apps'}`
	);

	function toggleGroup(key: string) {
		const next = !expandedGroups[key];
		expandedGroups = { ...expandedGroups, [key]: next };
		if (!next) {
			const nextLim = { ...expandedLimits };
			delete nextLim[key];
			expandedLimits = nextLim;
		}
	}

	function showMoreInGroup(key: string) {
		const cur = expandedLimits[key] ?? DEFAULT_GROUP_LIMIT;
		expandedLimits = { ...expandedLimits, [key]: cur + 10 };
	}

	function toggleMsg(id: string) {
		expandedMsgs = { ...expandedMsgs, [id]: !expandedMsgs[id] };
	}

	function isInsideInteractiveChild(container: any, x: number, y: number): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk || typeof container?.pick !== 'function') return false;
		try {
			let cur = container.pick(x, y, Gtk.PickFlags?.DEFAULT ?? 0);
			while (cur && cur !== container) {
				if (
					(Gtk.Button && cur instanceof Gtk.Button) ||
					(Gtk.Entry && cur instanceof Gtk.Entry)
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

	function submitReply(item: NotificationItem) {
		const text = (replyDrafts[item.id] ?? '').trim();
		if (!text) return;
		notifications.sendReply(item, text);
		replyDrafts = { ...replyDrafts, [item.id]: '' };
	}

	const dndPresetMenuItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Do Not Disturb', section: true },
		{
			id: 'off',
			label: 'Off',
			icon: 'notifications_active',
			checked: !notifications.doNotDisturb,
			action: () => notifications.disableDnd()
		},
		{ id: 'sep1', label: '', separator: true },
		{ id: 'm15', label: 'For 15 minutes', icon: 'timer', action: () => notifications.enableDndFor(15) },
		{ id: 'm30', label: 'For 30 minutes', icon: 'timer', action: () => notifications.enableDndFor(30) },
		{ id: 'm60', label: 'For 1 hour', icon: 'schedule', action: () => notifications.enableDndFor(60) },
		{ id: 'm180', label: 'For 3 hours', icon: 'schedule', action: () => notifications.enableDndFor(180) },
		{ id: 'm480', label: 'For 8 hours', icon: 'schedule', action: () => notifications.enableDndFor(480) },
		{
			id: 'tomorrow',
			label: 'Until tomorrow, 8:00 AM',
			icon: 'bedtime',
			action: () => notifications.enableDndUntilTomorrow()
		},
		{
			id: 'indef',
			label: 'Until I turn it off',
			icon: 'do_not_disturb_on',
			action: () => notifications.enableDndFor(0)
		}
	]);

	const pillCtxItems = $derived<ContextMenuItem[]>([
		...dndPresetMenuItems,
		{ id: 'sep-end', label: '', separator: true },
		{
			id: 'privacy',
			label: notifications.privacyMode ? 'Show Notification Content' : 'Hide Notification Content',
			icon: notifications.privacyMode ? 'visibility' : 'visibility_off',
			checked: notifications.privacyMode,
			action: () => notifications.togglePrivacyMode()
		},
		{
			id: 'clear',
			label: 'Clear All Notifications',
			icon: 'delete_sweep',
			danger: true,
			disabled: totalCount === 0,
			action: () => notifications.clearAll()
		}
	]);

	function notifMenuItems(item: NotificationItem): ContextMenuItem[] {
		const muted = notifications.isAppMuted(item.appName);
		const rem = notifications.muteRemainingText(item.appName);
		const bypassed = notifications.isAppDndBypassed(item.appName);
		const copyText = [item.summary, item.body].filter(Boolean).join('\n');
		const shortApp = truncate(item.appName, 16);

		return [
			{
				id: 'rules',
				label: 'Notification rules…',
				icon: 'tune',
				action: () => (page = 'rules')
			},
			...(muted
				? [
						{
							id: 'unmute',
							label: `Unmute popups for ${shortApp}${rem ? ` (${rem} left)` : ''}`,
							icon: 'notifications',
							action: () => notifications.unmuteApp(item.appName)
						}
					]
				: [
						{
							id: 'mute-1h',
							label: `Mute popups for ${shortApp} (1h)`,
							icon: 'notifications_off',
							action: () => notifications.muteApp(item.appName, 60)
						},
						{
							id: 'mute-4h',
							label: `Mute popups for ${shortApp} (4h)`,
							icon: 'notifications_off',
							action: () => notifications.muteApp(item.appName, 240)
						},
						{
							id: 'mute-all',
							label: `Mute popups for ${shortApp}`,
							icon: 'notifications_off',
							action: () => notifications.muteApp(item.appName)
						}
					]),
			{
				id: 'dnd-bypass',
				label: bypassed ? `Block ${shortApp} in Do Not Disturb` : `Allow ${shortApp} in Do Not Disturb`,
				icon: bypassed ? 'do_not_disturb_on' : 'do_not_disturb_off',
				checked: bypassed,
				action: () => notifications.toggleAppDndBypass(item.appName)
			},
			{ id: 'sep1', label: '', separator: true },
			...(copyText
				? [
						{
							id: 'copy',
							label: 'Copy message',
							icon: 'content_copy',
							action: () => copyToClipboard(copyText)
						}
					]
				: []),
			{
				id: 'dismiss',
				label: 'Dismiss',
				icon: 'close',
				action: () => notifications.dismiss(item)
			},
			{
				id: 'clear-app',
				label: `Clear all from ${shortApp}`,
				icon: 'delete_sweep',
				danger: true,
				action: () => notifications.clearApp(item.appName)
			}
		];
	}

	const autoOpen = shouldAutoOpen('notifications');
	const autoExpandFirst = shouldAutoOpen('notifications-expanded');
	const attachAuto = setup((w: any) => {
		const unregister = popouts.register('notifications', {
			open: (arg?: string) => {
				page = arg === 'rules' ? 'rules' : 'main';
				if (arg === 'expanded' && groups.length > 0) {
					const multi = groups.find((g) => g.count > 1);
					if (multi) expandedGroups = { [multi.key]: true };
				}
				w.popup?.();
			},
			close: () => w.popdown?.(),
			isOpen: () => Boolean(w.get_visible?.())
		});
		const t =
			autoOpen || autoExpandFirst
				? setTimeout(() => {
						if (autoExpandFirst && groups.length > 0) {
							const multi = groups.find((g) => g.count > 1);
							if (multi) expandedGroups = { [multi.key]: true };
						}
						w.popup?.();
					}, 550)
				: null;
		return () => {
			unregister();
			if (t) clearTimeout(t);
		};
	});
</script>

{#snippet notificationCard(
	item: NotificationItem,
	group: NotificationGroup,
	posCls: string,
	isGroupHead: boolean,
	isGroupExpanded: boolean
)}
	{@const isCollapsedGroup = isGroupHead && !isGroupExpanded}
	{@const isMsgExpanded = Boolean(expandedMsgs[item.id])}
	{@const showSummary =
		Boolean(item.summary) &&
		item.summary.trim().toLowerCase() !== item.appName.trim().toLowerCase()}
	{@const appMuted = notifications.isAppMuted(item.appName)}
	{@const hasContentImage = Boolean(item.imagePath || item.imagePixbuf)}
	{@const canExpandMsg =
		!isGroupHead &&
		(item.body.length > 72 || item.summary.length > 44 || hasContentImage || notifications.privacyMode)}
	{@const isCardClickable = isGroupHead || canExpandMsg}
	{@const showLargeImage = isMsgExpanded && hasContentImage && !notifications.privacyMode}
	{@const hasNativeIcon = Boolean(
		item.resolvedIconFile || (item.resolvedIconName && item.resolvedIconName !== 'notifications')
	)}
	{@const semanticGlyph = hasNativeIcon ? null : resolveNotificationGlyph(item.appName, item.summary)}
	<box
		class={['dms-notif-card', posCls, { critical: item.urgency >= 2, interactive: isCardClickable }]}
		spacing={10}
		valign="start"
		{@attach swipeToDismiss({
			direction: 'both',
			threshold: 88,
			enabled: () => !isCollapsedGroup,
			onDismiss: () => smoothDismissItem(item)
		})}
		onclick={isCardClickable
			? (ev: { widget?: any; x?: number; y?: number }) => {
					if (
						ev?.widget &&
						ev.x !== undefined &&
						ev.y !== undefined &&
						isInsideInteractiveChild(ev.widget, ev.x, ev.y)
					) {
						return;
					}
					if (isGroupHead) toggleGroup(group.key);
					else if (canExpandMsg) toggleMsg(item.id);
				}
			: undefined}
		onrightclick={() => itemCtxMenus[item.id]?.open()}
	>
		<ContextMenu
			items={notifMenuItems(item)}
			minWidth={248}
			onbind={(api) => (itemCtxMenus[item.id] = api)}
		/>

		{#if item.urgency >= 2}
			<box class="dms-notif-critical-bar" vexpand />
		{/if}

		<!-- Centered Circular App Avatar / Semantic Glyph / Monogram -->
		<box
			class={['dms-notif-avatar', { monogram: !hasNativeIcon }]}
			width-request={34}
			height-request={34}
			hexpand={false}
			vexpand={false}
			halign="start"
			valign="start"
			margin-top={1}
		>
			<box hexpand vexpand halign="center" valign="center">
				{#if hasNativeIcon}
					<TrayIcon
						file={item.resolvedIconFile}
						iconName={item.resolvedIconName}
						size={22}
						radius={6}
					/>
				{:else if semanticGlyph}
					<MatIcon name={semanticGlyph} size={16} class="dms-primary-icon" />
				{:else}
					<label class="dms-notif-monogram-letter" xalign={0.5} yalign={0.5}>
						{(item.appName || '?').charAt(0).toUpperCase()}
					</label>
				{/if}
			</box>
		</box>

		<!-- Main Content Column -->
		<box orientation="vertical" spacing={4} hexpand>
			<!-- Header Row -->
			<centerbox>
				<box type="start" spacing={5} valign="center">
					<label xalign={0} class="dms-notif-app" ellipsize="end" max-width-chars={17}>
						{item.appName}
					</label>
					{#if item.timeAgo}
						<label class="dms-pop-sub">· {item.timeAgo}</label>
					{/if}
					{#if appMuted}
						<MatIcon name="notifications_off" size={12} class="dms-muted" />
					{/if}
				</box>

				<box type="end" spacing={4} valign="center">
					{#if isGroupHead}
						<box
							class="dms-notif-expand-indicator"
							spacing={3}
							valign="center"
							tooltip={isGroupExpanded
								? `Collapse ${group.count} notifications from ${group.appName}`
								: `Show ${group.count} notifications from ${group.appName}`}
						>
							<label class="dms-notif-count-pill dms-num" class:expanded={isGroupExpanded}>
								{group.count}
							</label>
							<MatIcon
								name="keyboard_arrow_down"
								size={16}
								class={isGroupExpanded ? 'dms-notif-chevron expanded' : 'dms-notif-chevron'}
							/>
						</box>
					{:else if canExpandMsg}
						<box class="dms-notif-expand-indicator" valign="center">
							<MatIcon
								name="keyboard_arrow_down"
								size={16}
								class={isMsgExpanded ? 'dms-notif-chevron expanded' : 'dms-notif-chevron'}
							/>
						</box>
					{/if}

					<button
						class="dms-micro-btn dms-notif-dismiss"
						hexpand={false}
						vexpand={false}
						valign="center"
						tooltip={isCollapsedGroup
							? `Dismiss all ${group.count} from ${group.appName} (or swipe)`
							: 'Dismiss (or swipe)'}
						onclick={() => {
							if (isCollapsedGroup) smoothDismissGroup(group);
							else smoothDismissItem(item);
						}}
					>
						<MatIcon name="close" size={14} class="dms-muted" />
					</button>
				</box>
			</centerbox>

			<!-- Full-Card Body Block (entire outer card is clickable!) -->
			<box spacing={8} valign="start" hexpand>
				<box orientation="vertical" spacing={2} hexpand>
					{#if showSummary}
						<label
							xalign={0}
							class="dms-notif-summary"
							wrap
							lines={isMsgExpanded ? 0 : 1}
							ellipsize={isMsgExpanded ? 'none' : 'end'}
						>
							{item.summary}
						</label>
					{/if}
					{#if item.body}
						<label
							xalign={0}
							class="dms-notif-body"
							wrap
							lines={isMsgExpanded ? 0 : 2}
							ellipsize={isMsgExpanded ? 'none' : 'end'}
						>
							{notifications.privacyMode && !isMsgExpanded
								? 'Notification content hidden'
								: item.body}
						</label>
					{/if}
				</box>

				{#if hasContentImage && !showLargeImage && (!notifications.privacyMode || isMsgExpanded)}
					{#if item.imagePath}
						<CoverImage file={item.imagePath} width={48} height={48} radius={9} />
					{:else if item.imagePixbuf}
						<TrayIcon pixbuf={item.imagePixbuf} size={48} radius={9} />
					{/if}
				{/if}
			</box>

			<!-- Animated Expanded Full-Width Image Preview -->
			{#if hasContentImage && !notifications.privacyMode}
				<revealer
					reveal-child={showLargeImage}
					transition-type="slide-down"
					transition-duration={200}
				>
					<box margin-top={4}>
						{#if item.imagePath}
							<CoverImage file={item.imagePath} width={300} height={160} radius={10} />
						{:else if item.imagePixbuf}
							<TrayIcon pixbuf={item.imagePixbuf} size={160} radius={10} />
						{/if}
					</box>
				</revealer>
			{/if}

			<!-- Sent Reply Confirmation -->
			{#if item.repliedText}
				<box spacing={5} valign="center" margin-top={2}>
					<MatIcon name="reply" size={13} class="dms-primary-icon" />
					<label xalign={0} class="dms-pop-sub" ellipsize="end" max-width-chars={36}>
						Replied: {item.repliedText}
					</label>
				</box>
			{/if}

			<!-- Inline Reply Input Box -->
			{#if item.hasInlineReply && !isCollapsedGroup && !notifications.privacyMode}
				<box class="dms-notif-reply-row" spacing={6} valign="center">
					<entry
						class="dms-notif-reply-input"
						hexpand
						placeholder-text={item.replyPlaceholder || 'Reply…'}
						value={replyDrafts[item.id] ?? ''}
						oninput={(v: string) => (replyDrafts = { ...replyDrafts, [item.id]: v })}
						onactivate={() => submitReply(item)}
					/>
					<button
						class="dms-notif-reply-send"
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						valign="center"
						tooltip="Send reply"
						disabled={!(replyDrafts[item.id] ?? '').trim()}
						onclick={() => submitReply(item)}
					>
						<MatIcon name="send" size={14} />
					</button>
				</box>
			{/if}

			<!-- Action Buttons Row -->
			{#if item.actions.length > 0 && !isCollapsedGroup}
				<box spacing={6} margin-top={4} valign="center">
					{#each item.actions.slice(0, 3) as act (act.id)}
						<button
							class="dms-notif-action-btn"
							onclick={() => notifications.invokeAction(item, act.id)}
						>
							{truncate(act.label, 18)}
						</button>
					{/each}
				</box>
			{/if}
		</box>
	</box>
{/snippet}

<menubutton
	{@attach middleClick(() => notifications.toggleDnd())}
	class="dms-pill icon-only"
	class:accent={notifications.doNotDisturb}
	tooltip={notifications.doNotDisturb
		? `Do Not Disturb (${notifications.dndStatusText}) · Middle-click: Toggle · Right-click: Menu`
		: `Notifications (${totalCount}) · Middle-click: DND · Right-click: Menu`}
	onrightclick={() => pillCtx?.open()}
>
	<ContextMenu items={pillCtxItems} minWidth={230} onbind={(api) => (pillCtx = api)} />
	<overlay width-request={29} height-request={29} valign="center" halign="center">
		<MatIcon
			name={notifications.doNotDisturb ? 'notifications_off' : 'notifications'}
			size={17}
			filled={notifications.doNotDisturb}
			class={notifications.doNotDisturb ? 'dms-primary-icon' : ''}
		/>
		{#if notifications.unreadCount > 0 && !notifications.doNotDisturb}
			<box
				type="overlay"
				class="dms-bell-badge"
				halign="end"
				valign="start"
				margin-top={4}
				margin-end={4}
			/>
		{/if}
	</overlay>

	<popover
		{@attach animatePopover()}
		{@attach attachAuto}
		autohide={!autoOpen && !autoExpandFirst}
		class="dms-popover"
		position="bottom" has-arrow={false}
		onmap={() => {
			notifications.refreshDnd();
			notifications.markAllRead();
		}}
		onclosed={() => {
			page = 'main';
			expandedGroups = {};
			expandedLimits = {};
			expandedMsgs = {};
		}}
	>
		<stack
			width-request={396}
			transition-type="slide-left-right"
			transition-duration={210}
			vhomogeneous={false}
			hhomogeneous={true}
			visible-child-name={page}
		>
			<!-- ==================== PAGE 1: NOTIFICATION CENTER ==================== -->
			<box stack-name="main" orientation="vertical" spacing={10}>
				<!-- Modern Full-Width Header -->
				<PopoverHeader title="Notifications" subtitle={headerSubtitle}>
					{#snippet actions()}
						<box valign="center">
							<ContextMenu items={dndPresetMenuItems} minWidth={224} onbind={(api) => (dndMenu = api)} />
							<button
								class="dms-icon-btn sm"
								class:on={notifications.doNotDisturb}
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								valign="center"
								tooltip="Do Not Disturb (Click: Toggle · Right-click: Presets)"
								onclick={() => notifications.toggleDnd()}
								onrightclick={() => dndMenu?.open()}
							>
								<MatIcon
									name={notifications.doNotDisturb ? 'notifications_off' : 'do_not_disturb_on'}
									size={16}
									filled={notifications.doNotDisturb}
								/>
							</button>
						</box>
						<button
							class="dms-icon-btn sm"
							class:on={notifications.privacyMode}
							width-request={32}
							height-request={32}
							hexpand={false}
							vexpand={false}
							valign="center"
							tooltip={notifications.privacyMode
								? 'Privacy mode ON · Click to show content'
								: 'Hide notification content'}
							onclick={() => notifications.togglePrivacyMode()}
						>
							<MatIcon
								name={notifications.privacyMode ? 'visibility_off' : 'visibility'}
								size={16}
							/>
						</button>
						<button
							class="dms-icon-btn sm"
							width-request={32}
							height-request={32}
							hexpand={false}
							vexpand={false}
							valign="center"
							tooltip="Notification rules & presets"
							onclick={() => (page = 'rules')}
						>
							<MatIcon name="tune" size={16} />
						</button>
						{#if totalCount > 0}
							<button
								class="dms-chip sm"
								hexpand={false}
								valign="center"
								tooltip="Clear all notifications"
								onclick={() => notifications.clearAll()}
							>
								Clear
							</button>
						{/if}
					{/snippet}
				</PopoverHeader>

				<!-- Active DND Hero Banner -->
				{#if notifications.doNotDisturb}
					<box class="dms-card dms-dnd-banner" orientation="vertical" spacing={8}>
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
									<MatIcon name="do_not_disturb_on" size={17} />
								</box>
							</box>
							<box orientation="vertical" spacing={1} hexpand valign="center">
								<label xalign={0} class="dms-notif-summary">Do Not Disturb</label>
								<label xalign={0} class="dms-pop-sub">{notifications.dndStatusText}</label>
							</box>
							<button class="dms-chip sm on" onclick={() => notifications.disableDnd()}>
								Turn off
							</button>
						</box>
					</box>
				{/if}

				<!-- Grouped Swipeable Notification List (Smooth Gtk.Revealer Group Expand/Collapse & Dismiss!) -->
				{#if groups.length > 0}
					<scrolledwindow height-request={376} vscrollbar-policy="automatic" hscrollbar-policy="never">
						<box orientation="vertical" spacing={0} margin-end={4}>
							{#each groups as group (group.key)}
								{@const isMulti = group.count > 1}
								{@const isGroupExpanded = isMulti && Boolean(expandedGroups[group.key])}
								{@const isGroupClosing = Boolean(closingGroups[group.key])}
								{@const isSingleClosing = !isMulti && Boolean(closingCards[group.latest.id])}
								<revealer
									reveal-child={!isGroupClosing && !isSingleClosing}
									transition-type="slide-down"
									transition-duration={190}
								>
									{#if isMulti}
										{@const limit = expandedLimits[group.key] ?? DEFAULT_GROUP_LIMIT}
										{@const tailItems = group.items.slice(1, limit)}
										{@const hiddenCount = Math.max(0, group.items.length - 1 - tailItems.length)}
										<box
											class={['dms-notif-group-wrap', { closing: isGroupClosing }]}
											orientation="vertical"
											spacing={0}
											margin-bottom={10}
											{@attach swipeToDismiss({
												direction: 'both',
												threshold: 88,
												enabled: () => !isGroupExpanded,
												onDismiss: () => smoothDismissGroup(group)
											})}
										>
											<!-- Anchored Top Card (stays pinned while rest of group glides open beneath!) -->
											{@render notificationCard(
												group.latest,
												group,
												isGroupExpanded ? 'group-first' : 'single',
												true,
												isGroupExpanded
											)}

											<!-- Stacked deck peek strips smoothly collapse as group reveals (also clickable!) -->
											<revealer
												reveal-child={!isGroupExpanded}
												transition-type="slide-up"
												transition-duration={190}
											>
												<box orientation="vertical" spacing={0} onclick={() => toggleGroup(group.key)}>
													<box class="dms-notif-stack-peek" />
													{#if group.count > 2}
														<box class="dms-notif-stack-peek-2" />
													{/if}
												</box>
											</revealer>

											<!-- Smoothly Animated Expanded Group Tail -->
											<revealer
												reveal-child={isGroupExpanded}
												transition-type="slide-down"
												transition-duration={220}
											>
												<box orientation="vertical" spacing={2} margin-top={2}>
													{#each tailItems as item, idx (item.id)}
														{@const itemClosing = Boolean(closingCards[item.id])}
														<revealer
															reveal-child={!itemClosing}
															transition-type="slide-down"
															transition-duration={185}
														>
															<box class={['dms-notif-item-wrap', { closing: itemClosing }]} orientation="vertical">
																{@render notificationCard(
																	item,
																	group,
																	idx === tailItems.length - 1 && hiddenCount === 0
																		? 'group-last'
																		: 'group-mid',
																	false,
																	true
																)}
															</box>
														</revealer>
													{/each}

													{#if hiddenCount > 0}
														<box class="dms-notif-card group-last dms-notif-group-footer" spacing={6} valign="center">
															<button
																class="dms-notif-more-btn"
																hexpand
																onclick={() => showMoreInGroup(group.key)}
															>
																<box halign="start" spacing={5} valign="center">
																	<MatIcon name="keyboard_arrow_down" size={15} class="dms-primary-icon" />
																	<label class="dms-accent-text">
																		Show {hiddenCount} more
																	</label>
																</box>
															</button>
															<button
																class="dms-notif-action-btn muted"
																onclick={() => smoothDismissGroup(group)}
															>
																Clear all
															</button>
														</box>
													{:else}
														<box halign="end" margin-top={2} margin-end={2}>
															<button
																class="dms-notif-action-btn muted"
																onclick={() => smoothDismissGroup(group)}
															>
																Clear all {group.count} from {truncate(group.appName, 14)}
															</button>
														</box>
													{/if}
												</box>
											</revealer>
										</box>
									{:else}
										<box
											class={['dms-notif-item-wrap', { closing: isSingleClosing }]}
											orientation="vertical"
											margin-bottom={10}
										>
											{@render notificationCard(group.latest, group, 'single', false, false)}
										</box>
									{/if}
								</revealer>
							{/each}
						</box>
					</scrolledwindow>
				{:else}
					<box class="dms-card dms-notif-empty" orientation="vertical" spacing={10} halign="fill">
						<box
							class="cc-device-avatar lg"
							width-request={44}
							height-request={44}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<box hexpand vexpand halign="center" valign="center">
								<MatIcon name="notifications_none" size={22} class="dms-muted" />
							</box>
						</box>
						<box orientation="vertical" spacing={3} halign="center">
							<label class="dms-pop-title">All caught up</label>
							<label class="dms-pop-sub">No new notifications · Swipe alerts to dismiss</label>
						</box>
					</box>
				{/if}
			</box>

			<!-- ==================== PAGE 2: NOTIFICATION RULES & PRESETS ==================== -->
			<box stack-name="rules" orientation="vertical" spacing={10}>
				<PopoverHeader
					title="Notification Rules"
					subtitle="Timeout {(notifications.defaultTimeoutMs / 1000).toFixed(1)}s · Max {notifications.maxPopups} popups"
					showBack
					onback={() => (page = 'main')}
				/>

				<scrolledwindow height-request={376} vscrollbar-policy="automatic" hscrollbar-policy="never">
					<box orientation="vertical" spacing={10} valign="start">
						<!-- Do Not Disturb Quick Presets -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="dms-section-label">DO NOT DISTURB</label>
							<box class="dms-card" orientation="vertical" spacing={8}>
								<box spacing={6} homogeneous={true}>
									<button
										class="dms-chip sm"
										class:on={!notifications.doNotDisturb}
										onclick={() => notifications.disableDnd()}
									>
										Off
									</button>
									<button class="dms-chip sm" onclick={() => notifications.enableDndFor(15)}>
										15m
									</button>
									<button class="dms-chip sm" onclick={() => notifications.enableDndFor(60)}>
										1h
									</button>
									<button class="dms-chip sm" onclick={() => notifications.enableDndFor(180)}>
										3h
									</button>
									<button class="dms-chip sm" onclick={() => notifications.enableDndUntilTomorrow()}>
										8 AM
									</button>
								</box>
							</box>
						</box>

						<!-- Privacy Mode Toggle -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="dms-section-label">PRIVACY</label>
							<box class="dms-card" spacing={10} valign="center">
								<box
									class="cc-device-avatar"
									class:on={notifications.privacyMode}
									width-request={34}
									height-request={34}
									hexpand={false}
									vexpand={false}
									halign="center"
									valign="center"
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon
											name={notifications.privacyMode ? 'visibility_off' : 'visibility'}
											size={17}
											class={notifications.privacyMode ? '' : 'dms-muted'}
										/>
									</box>
								</box>
								<box orientation="vertical" spacing={1} hexpand valign="center">
									<label xalign={0} class="dms-notif-summary">Hide Notification Content</label>
									<label xalign={0} class="dms-pop-sub">Mask message bodies & thumbnails</label>
								</box>
								<button
									class="dms-chip sm"
									class:on={notifications.privacyMode}
									onclick={() => notifications.togglePrivacyMode()}
								>
									{notifications.privacyMode ? 'On' : 'Off'}
								</button>
							</box>
						</box>

						<!-- Muted Apps -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="dms-section-label">MUTED APPS</label>
							<box class="dms-card" orientation="vertical" spacing={6}>
								{#if notifications.mutedAppEntries.length > 0}
									{#each notifications.mutedAppEntries as entry (entry.app)}
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<MatIcon name="notifications_off" size={16} class="dms-muted" />
												<box orientation="vertical" spacing={0}>
													<label xalign={0} class="dms-notif-summary">{entry.app}</label>
													<label xalign={0} class="dms-pop-sub">{entry.remaining}</label>
												</box>
											</box>
											{#if !entry.fromConfig}
												<button
													type="end"
													class="dms-chip sm"
													onclick={() => notifications.unmuteApp(entry.app)}
												>
													Unmute
												</button>
											{:else}
												<label type="end" class="dms-badge">config.kdl</label>
											{/if}
										</centerbox>
									{/each}
								{:else}
									<label xalign={0} class="dms-pop-sub">
										No muted apps · Right-click any notification to mute its app
									</label>
								{/if}
							</box>
						</box>

						<!-- DND Bypass Apps -->
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="dms-section-label">DND BYPASS APPS</label>
							<box class="dms-card" orientation="vertical" spacing={6}>
								{#if notifications.dndBypassAppEntries.length > 0}
									{#each notifications.dndBypassAppEntries as entry (entry.app)}
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<MatIcon name="notifications_active" size={16} class="dms-primary-icon" />
												<label xalign={0} class="dms-notif-summary">{entry.app}</label>
											</box>
											{#if !entry.fromConfig}
												<button
													type="end"
													class="dms-chip sm"
													onclick={() => notifications.toggleAppDndBypass(entry.app)}
												>
													Remove
												</button>
											{:else}
												<label type="end" class="dms-badge">config.kdl</label>
											{/if}
										</centerbox>
									{/each}
								{:else}
									<label xalign={0} class="dms-pop-sub">
										No bypass apps · Right-click a notification to allow it during DND
									</label>
								{/if}
							</box>
						</box>
					</box>
				</scrolledwindow>
			</box>
		</stack>
	</popover>
</menubutton>
