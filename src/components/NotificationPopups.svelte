<script lang="ts">
	import { animateMount, blurTarget, getGI, setup } from 'svelte-gjs';
	import { swipeToDismiss } from 'svelte-gjs/gestures';
	import { CoverImage, MatIcon, TrayIcon } from '../shell/index.js';
	import {
		notifications,
		resolveNotificationGlyph,
		type NotificationItem,
		type PopupGroup
	} from '../services/notifications.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';

	let { monitor }: { monitor: unknown } = $props();

	let expandedGroups = $state<Record<string, boolean>>({});
	let drafts = $state<Record<string, string>>({});

	const allGroups = $derived(notifications.activePopupGroups);
	const maxVisible = $derived(notifications.maxVisiblePopupGroups);
	const visibleGroups = $derived(allGroups.slice(0, maxVisible));
	const overflowGroups = $derived(allGroups.slice(maxVisible));
	const overflowAlertCount = $derived(
		overflowGroups.reduce((sum, g) => sum + g.count, 0)
	);
	const overflowSummary = $derived.by(() => {
		if (overflowGroups.length === 0) return '';
		const names = overflowGroups.slice(0, 2).map((g) => g.appName);
		const extra = overflowGroups.length - names.length;
		const appPart = extra > 0 ? `${names.join(', ')} +${extra}` : names.join(', ');
		return `+${overflowAlertCount} more · ${appPart}`;
	});

	const hasReplyPopup = $derived(
		visibleGroups.some(
			(g) =>
				!notifications.privacyMode &&
				(g.latest.hasInlineReply ||
					(Boolean(expandedGroups[g.key]) && g.items.some((i) => i.hasInlineReply)))
		)
	);

	/**
	 * Smoothly reveals a newly mounted `<revealer>` on the next frame so incoming popups
	 * glide open and push existing cards down smoothly (no vertical snap!).
	 */
	function smoothReveal(isOpen: () => boolean) {
		return setup((w: any) => {
			if (typeof w?.set_reveal_child !== 'function') return;
			w.set_reveal_child(false);
			const timer = setTimeout(() => {
				try {
					if (isOpen()) w.set_reveal_child(true);
				} catch {
					// ignore
				}
			}, 16);
			return () => clearTimeout(timer);
		});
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

	function toggleGroup(group: PopupGroup) {
		const next = !expandedGroups[group.key];
		expandedGroups = { ...expandedGroups, [group.key]: next };
		if (next) notifications.pausePopupGroup(group.appName);
		else notifications.resumePopupGroup(group.appName);
	}

	function submitReply(item: NotificationItem): boolean {
		const text = (drafts[item.id] ?? '').trim();
		if (!text) return false;
		notifications.sendReply(item, text);
		const next = { ...drafts };
		delete next[item.id];
		drafts = next;
		notifications.dismissPopup(item.id);
		return true;
	}
</script>

{#snippet popupCard(
	item: NotificationItem,
	group: PopupGroup,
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
	{@const progress = notifications.getPopupProgress(item.id)}
	{@const hasNativeIcon = Boolean(
		item.resolvedIconFile || (item.resolvedIconName && item.resolvedIconName !== 'notifications')
	)}
	{@const semanticGlyph = hasNativeIcon ? null : resolveNotificationGlyph(item.appName, item.summary)}
	{let hovered = $state(false)}
	{let swiping = $state(false)}
	<box
		class={[
			'np-card',
			posCls,
			{
				critical: item.urgency >= 2,
				interactive: isGroupHead && isMulti,
				paused: hovered || swiping || isGroupExpanded,
				swiping
			}
		]}
		{@attach blurTarget(16)}
		{@attach swipeToDismiss({
			direction: 'right',
			threshold: 84,
			enabled: () => enableCardSwipe,
			onSwipeState: (active) => {
				swiping = active;
				if (active) notifications.pausePopupTimer(item.id);
				else if (!hovered && !isGroupExpanded && !(drafts[item.id] ?? '').trim()) {
					notifications.resumePopupTimer(item.id);
				}
			},
			onDismiss: () => notifications.dismissPopup(item.id)
		})}
		orientation="vertical"
		spacing={0}
		onclick={isGroupHead && isMulti
			? (ev: { widget?: any; x?: number; y?: number }) => {
					if (
						ev?.widget &&
						ev.x !== undefined &&
						ev.y !== undefined &&
						isInsideInteractiveChild(ev.widget, ev.x, ev.y)
					) {
						return;
					}
					toggleGroup(group);
				}
			: undefined}
		onpointerenter={() => {
			hovered = true;
			if (isCollapsedHead) notifications.pausePopupGroup(group.appName);
			else notifications.pausePopupTimer(item.id);
		}}
		onpointerleave={() => {
			hovered = false;
			if (!swiping && !isGroupExpanded && !(drafts[item.id] ?? '').trim()) {
				if (isCollapsedHead) notifications.resumePopupGroup(group.appName);
				else notifications.resumePopupTimer(item.id);
			}
		}}
	>
		<box class="np-body-pad" orientation="vertical" spacing={9}>
			<box spacing={11} valign="start">
				<!-- Centered Circular App Avatar / Semantic Glyph / Monogram -->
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
								file={item.resolvedIconFile}
								iconName={item.resolvedIconName}
								size={22}
								radius={6}
							/>
						{:else if item.urgency >= 2}
							<MatIcon name="priority_high" size={18} class="dms-danger-icon" />
						{:else if semanticGlyph}
							<MatIcon name={semanticGlyph} size={17} class="dms-primary-icon" />
						{:else}
							<label class="np-monogram-letter" xalign={0.5} yalign={0.5}>
								{(item.appName || '?').charAt(0).toUpperCase()}
							</label>
						{/if}
					</box>
				</box>

				<!-- Content Column -->
				<box orientation="vertical" spacing={3} hexpand valign="center">
					<centerbox>
						<box type="start" spacing={5} valign="center">
							<label xalign={0} ellipsize="end" max-width-chars={18} class="np-app">
								{item.appName}
							</label>
							<label class="np-time">· now</label>
							{#if item.urgency >= 2}
								<label class="np-urgent-pill">URGENT</label>
							{/if}
						</box>
						<box type="end" spacing={4} valign="center">
							{#if isGroupHead && isMulti}
								<box
									class="np-stack-badge"
									spacing={2}
									valign="center"
									tooltip={isGroupExpanded
										? `Collapse ${group.count} from ${group.appName}`
										: `Show ${group.count} from ${group.appName}`}
								>
									<label class="np-count-pill dms-num" class:expanded={isGroupExpanded}>
										{group.count}
									</label>
									<MatIcon
										name="keyboard_arrow_down"
										size={15}
										class={isGroupExpanded ? 'np-chevron expanded' : 'np-chevron'}
									/>
								</box>
							{/if}
							<button
								type="end"
								class="np-close-btn"
								width-request={24}
								height-request={24}
								hexpand={false}
								vexpand={false}
								valign="center"
								halign="end"
								tooltip={isCollapsedHead
									? `Dismiss all ${group.count} from ${group.appName} (or swipe right)`
									: 'Dismiss (or swipe right)'}
								onclick={() => {
									if (isCollapsedHead) notifications.dismissPopupGroup(group.appName);
									else notifications.dismissPopup(item.id);
								}}
							>
								<MatIcon name="close" size={13} />
							</button>
						</box>
					</centerbox>

					{#if showSummary}
						<label xalign={0} wrap={true} max-width-chars={32} class="np-summary">
							{item.summary}
						</label>
					{/if}
					{#if item.body}
						<label xalign={0} wrap={true} max-width-chars={34} class="np-body">
							{notifications.privacyMode ? 'Notification content hidden' : item.body}
						</label>
					{/if}
				</box>

				<!-- Optional Content Thumbnail -->
				{#if !notifications.privacyMode}
					{#if item.imagePath}
						<CoverImage file={item.imagePath} width={48} height={48} radius={10} />
					{:else if item.imagePixbuf}
						<TrayIcon pixbuf={item.imagePixbuf} size={48} radius={10} />
					{/if}
				{/if}
			</box>

			<!-- Inline Reply Input Bar -->
			{#if item.hasInlineReply && !isCollapsedHead && !notifications.privacyMode}
				<box class="np-reply-row" spacing={6} valign="center">
					<entry
						class="np-reply-input"
						hexpand
						placeholder-text={item.replyPlaceholder || 'Reply…'}
						value={drafts[item.id] ?? ''}
						onfocus={() => notifications.pausePopupTimer(item.id)}
						oninput={(v: string) => {
							notifications.pausePopupTimer(item.id);
							drafts = { ...drafts, [item.id]: v };
						}}
						onactivate={() => submitReply(item)}
					/>
					<button
						class="np-reply-send"
						width-request={32}
						height-request={32}
						hexpand={false}
						vexpand={false}
						valign="center"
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
					{#each item.actions.slice(0, 3) as act (act.id)}
						<button
							class="np-action-btn"
							onclick={() => {
								notifications.invokeAction(item, act.id);
								notifications.dismissPopup(item.id);
							}}
						>
							<box spacing={5} halign="center" valign="center">
								{#if item.actionIcons}
									<TrayIcon iconName={act.id} size={14} radius={3} />
								{/if}
								<label ellipsize="end" max-width-chars={14}>{act.label}</label>
							</box>
						</button>
					{/each}
				</box>
			{/if}
		</box>

		<!-- Smooth 60fps Real Countdown Hairline -->
		{#if !isGroupExpanded || isGroupHead}
			<progressbar
				class={['np-timer-bar', { critical: item.urgency >= 2, paused: hovered || swiping || isGroupExpanded }]}
				fraction={progress}
				hexpand
			/>
		{/if}
	</box>
{/snippet}

{#if allGroups.length > 0}
	<window
		class="shell-notif-popups-window"
		namespace="shell-notifications"
		layer="overlay"
		anchor="top right"
		layer-margin-top={20}
		layer-margin-right={0}
		exclusivity="ignore"
		keymode={hasReplyPopup ? 'on-demand' : 'none'}
		{monitor}
		decorated={false}
	>
		<box class="np-window-pad" orientation="vertical" spacing={0} width-request={410}>
			{#each visibleGroups as group (group.key)}
				{@const isMulti = group.count > 1}
				{@const isGroupExpanded = isMulti && Boolean(expandedGroups[group.key])}
				{@const isGroupClosing = notifications.isPopupGroupClosing(group.key)}
				{@const tailItems = isMulti ? group.items.slice(1, 5) : []}
				{let deckSwiping = $state(false)}
				<revealer
					reveal-child={!isGroupClosing}
					transition-type="slide-down"
					transition-duration={220}
					{@attach smoothReveal(() => !notifications.isPopupGroupClosing(group.key))}
				>
					<box
						class={['np-group-slot', { swiping: deckSwiping, closing: isGroupClosing }]}
						orientation="vertical"
						spacing={0}
						margin-bottom={10}
						{@attach animateMount({ fromClass: 'np-enter', once: true, stiffness: 320, damping: 28 })}
						{@attach swipeToDismiss({
							direction: 'right',
							threshold: 84,
							enabled: () => isMulti && !isGroupExpanded,
							onSwipeState: (active) => {
								deckSwiping = active;
								if (active) notifications.pausePopupGroup(group.appName);
								else if (!isGroupExpanded) notifications.resumePopupGroup(group.appName);
							},
							onDismiss: () => notifications.dismissPopupGroup(group.appName)
						})}
					>
						<!-- Head Card (updates in-place on bursts — zero sibling blink!) -->
						{@render popupCard(
							group.latest,
							group,
							isGroupExpanded ? 'group-first' : 'single',
							true,
							isGroupExpanded,
							!isMulti || isGroupExpanded
						)}

						<!-- Stacked Deck Peek Strips -->
						{#if isMulti}
							<revealer
								reveal-child={!isGroupExpanded}
								transition-type="slide-up"
								transition-duration={190}
							>
								<box orientation="vertical" spacing={0} onclick={() => toggleGroup(group)}>
									<box class="np-stack-peek" />
									{#if group.count > 2}
										<box class="np-stack-peek-2" />
									{/if}
								</box>
							</revealer>

							<!-- Smoothly Animated Expanded Stack Tail -->
							<revealer
								reveal-child={isGroupExpanded}
								transition-type="slide-down"
								transition-duration={220}
							>
								<box orientation="vertical" spacing={3} margin-top={3}>
									{#each tailItems as tailItem, idx (tailItem.id)}
										{@const tailClosing = notifications.isPopupClosing(tailItem.id)}
										<revealer
											reveal-child={!tailClosing}
											transition-type="slide-down"
											transition-duration={190}
										>
											<box class={['np-tail-slot', { closing: tailClosing }]} orientation="vertical">
												{@render popupCard(
													tailItem,
													group,
													idx === tailItems.length - 1 ? 'group-last' : 'group-mid',
													false,
													isGroupExpanded,
													true
												)}
											</box>
										</revealer>
									{/each}
								</box>
							</revealer>
						{/if}
					</box>
				</revealer>
			{/each}

			<!-- Smart Overflow Summary Pill (when > 3 distinct apps notify at once) -->
			{#if overflowGroups.length > 0}
				<revealer
					reveal-child={true}
					transition-type="slide-down"
					transition-duration={220}
					{@attach smoothReveal(() => overflowGroups.length > 0)}
				>
					<box
						class="np-overflow-pill"
						spacing={8}
						valign="center"
						{@attach blurTarget(999)}
						{@attach animateMount({ fromClass: 'np-enter', once: true, stiffness: 320, damping: 28 })}
						{@attach swipeToDismiss({
							direction: 'right',
							threshold: 76,
							onDismiss: () => notifications.dismissOverflowPopups(visibleGroups.map((g) => g.key))
						})}
						onclick={(ev: { widget?: any; x?: number; y?: number }) => {
							if (
								ev?.widget &&
								ev.x !== undefined &&
								ev.y !== undefined &&
								isInsideInteractiveChild(ev.widget, ev.x, ev.y)
							) {
								return;
							}
							notifications.dismissAllPopups();
							popouts.open('notifications');
						}}
					>
						<MatIcon name="notifications" size={14} class="dms-primary-icon" />
						<label xalign={0} hexpand ellipsize="end" class="np-overflow-label">
							{overflowSummary}
						</label>
						<MatIcon name="chevron_right" size={15} class="np-overflow-arrow" />
						<button
							class="np-close-btn"
							width-request={22}
							height-request={22}
							hexpand={false}
							vexpand={false}
							valign="center"
							tooltip="Dismiss extra popups"
							onclick={() => notifications.dismissOverflowPopups(visibleGroups.map((g) => g.key))}
						>
							<MatIcon name="close" size={12} />
						</button>
					</box>
				</revealer>
			{/if}
		</box>
	</window>
{/if}