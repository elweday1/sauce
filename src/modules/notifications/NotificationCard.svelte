<script lang="ts">
	/**
	 * Shared Notification Card (`src/modules/notifications/NotificationCard.svelte`).
	 *
	 * Unified card renderer shared by `NotificationsPanel` (`variant="history"`) and
	 * `NotificationsOverlay` (`variant="popup"`), preserving exact per-variant CSS classes,
	 * AT-SPI2 semantics, drag-and-drop thumbnails, inline OTP/reply/actions, and swipe gestures.
	 */
	import type { Snippet } from 'svelte';
	import { clickGesture, nativeDragSource, swipeToDismiss } from '#ui/gestures';
	import { ref } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import {
		ContextMenu,
		CoverImage,
		MatIcon,
		TrayIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import type { NotificationEntry } from './deps.types.ts';
	import {
		extractProgressValue,
		formatTimeAgo,
		resolveNotificationGlyph,
		resolveNotificationIconFile,
		resolveNotificationIconName,
		type NotificationGroup,
		type NotificationsHandle
	} from './state.svelte.ts';

	let {
		variant,
		item,
		group,
		posCls,
		isGroupHead,
		isGroupExpanded,
		notifs = null,
		privacyMask = false,
		nowMs,
		copiedOtp = false,
		replyDraft = '',
		onReplyDraftChange,
		onSubmitReply,
		onCopyOtp,
		onToggleGroup,
		onDismiss,
		onSwipeDismiss,
		onInvokeAction,
		onBindCard,
		// History-only
		isUnread = false,
		isMsgExpanded = false,
		appMuted = false,
		menuItems,
		onToggleMsg,
		onOpenDefault,
		// Popup-only
		enableSwipe = false,
		isPinned = false,
		isBodyExpanded = false,
		hasDeadline = false,
		onTogglePin,
		onToggleBodyExpand,
		onReplyFocus,
		onPause,
		onResume,
		countdown
	}: {
		variant: 'history' | 'popup';
		item: NotificationEntry;
		group: NotificationGroup;
		posCls: string;
		isGroupHead: boolean;
		isGroupExpanded: boolean;
		notifs?: NotificationsHandle | null;
		privacyMask?: boolean;
		nowMs: number;
		copiedOtp?: boolean;
		replyDraft?: string;
		onReplyDraftChange?: (value: string) => void;
		onSubmitReply?: () => void;
		onCopyOtp?: () => void;
		onToggleGroup?: () => void;
		onDismiss?: () => void;
		onSwipeDismiss?: () => void;
		onInvokeAction?: (key: string) => void;
		onBindCard?: (widget: any | null) => void;
		isUnread?: boolean;
		isMsgExpanded?: boolean;
		appMuted?: boolean;
		menuItems?: () => ContextMenuItem[];
		onToggleMsg?: () => void;
		onOpenDefault?: () => void;
		enableSwipe?: boolean;
		isPinned?: boolean;
		isBodyExpanded?: boolean;
		hasDeadline?: boolean;
		onTogglePin?: () => void;
		onToggleBodyExpand?: (hovered: boolean) => void;
		onReplyFocus?: () => void;
		onPause?: () => void;
		onResume?: () => void;
		countdown?: Snippet<[{ hovered: boolean; swiping: boolean }]>;
	} = $props();

	const isPopup = $derived(variant === 'popup');
	const isMulti = $derived(group.count > 1);
	const isCollapsedGroup = $derived(isGroupHead && isMulti && !isGroupExpanded);
	const showSummary = $derived(
		Boolean(item.summary) &&
			item.summary.trim().toLowerCase() !== item.appName.trim().toLowerCase()
	);
	const iconFile = $derived(resolveNotificationIconFile(item));
	const iconName = $derived(resolveNotificationIconName(item));
	const hasNativeIcon = $derived(Boolean(iconFile || (iconName && iconName !== 'notifications')));
	const semanticGlyph = $derived(
		hasNativeIcon ? null : resolveNotificationGlyph(item.appName, item.summary)
	);
	const progressVal = $derived(extractProgressValue(notifs, item));
	const hasOpenBtn = $derived(
		!isPopup && Boolean(item.hasDefaultAction) && !item.actions.some((a) => a.key === 'default')
	);

	let ctxMenu: ContextMenuApi | null = null;
	let hovered = $state(false);
	let swiping = $state(false);

	function formatPopupRelativeTime(timestampMs: number, currentMs: number): string {
		const diffSec = Math.max(0, Math.floor((currentMs - timestampMs) / 1000));
		if (diffSec < 45) return 'now';
		const mins = Math.floor(diffSec / 60);
		if (mins < 60) return `${mins}m`;
		const hrs = Math.floor(mins / 60);
		if (hrs < 24) return `${hrs}h`;
		return `${Math.floor(hrs / 24)}d`;
	}

	const timeLabel = $derived(
		isPopup
			? formatPopupRelativeTime(item.timestampMs, nowMs)
			: formatTimeAgo(item.timestampMs, nowMs)
	);

	const bodyMarkup = $derived.by(() => {
		if (!item.body) return null;
		if (privacyMask && (isPopup || !isMsgExpanded)) return null;
		const provider = notifs as
			| (NotificationsHandle & { getBodyMarkup?: (id: string) => string | null })
			| null;
		const fromProvider = provider?.getBodyMarkup?.(item.id);
		if (typeof fromProvider === 'string' && fromProvider.length > 0) return fromProvider;
		return typeof item.bodyMarkup === 'string' && item.bodyMarkup.length > 0
			? item.bodyMarkup
			: null;
	});

	const noopAttach = () => {};
	const attachBlur = $derived(isPopup ? blurTarget(isGroupExpanded ? 'card' : 'popover') : noopAttach);
	const attachMiddleClick = $derived(
		!isPopup
			? clickGesture(() => onDismiss?.(), { button: 2, capture: true })
			: noopAttach
	);

	function handleHitClick(): void {
		if (isGroupHead && isMulti) {
			onToggleGroup?.();
			return;
		}
		if (!isPopup) {
			onToggleMsg?.();
			return;
		}
		if (item.hasDefaultAction) {
			onInvokeAction?.('default');
		} else if ((item.body?.length ?? 0) > 120) {
			onToggleBodyExpand?.(hovered);
		} else {
			onTogglePin?.();
		}
	}

	function shouldKeepPaused(): boolean {
		return (
			hovered ||
			swiping ||
			isGroupExpanded ||
			isPinned ||
			isBodyExpanded ||
			Boolean(replyDraft.trim())
		);
	}
</script>

{#snippet cardInner()}
	<box spacing={isPopup ? 10 : 8} valign="start">
		<button
			class={isPopup ? 'np-card-hit' : 'notif-card-hit'}
			hexpand
			focusable
			aria-expanded={isGroupHead && isMulti ? isGroupExpanded : isPopup ? undefined : isMsgExpanded}
			aria-pressed={isPopup && !(isGroupHead && isMulti) && !item.hasDefaultAction ? isPinned : undefined}
			aria-label={isPopup
				? isGroupHead && isMulti
					? `${item.appName}, ${group.count} notifications. ${isGroupExpanded ? 'Collapse stack' : 'Expand stack'}`
					: item.hasDefaultAction
						? `${item.appName}: ${item.summary}. Open`
						: `${item.appName}: ${item.summary}`
				: `${item.appName}: ${item.summary}. ${isGroupHead && isMulti ? (isGroupExpanded ? 'Collapse group' : `Expand ${group.count} alerts`) : isMsgExpanded ? 'Collapse details' : 'Expand details'}`}
			onclick={handleHitClick}
		>
			<box spacing={isPopup ? 11 : 10} valign="start" hexpand>
				<!-- App Avatar / Semantic Glyph / Monogram -->
				<box
					class={isPopup
						? ['np-avatar', { critical: item.urgency >= 2, tinted: !hasNativeIcon && item.urgency < 2 }]
						: ['notif-avatar', { monogram: !hasNativeIcon }]}
					width-request={isPopup ? 36 : 34}
					height-request={isPopup ? 36 : 34}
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
								size={isPopup ? 22 : 20}
								radius={isPopup ? 6 : 5}
							/>
						{:else if isPopup && item.urgency >= 2}
							<MatIcon name="priority_high" size={18} class="shell-danger-icon" />
						{:else if semanticGlyph}
							<MatIcon name={semanticGlyph} size={isPopup ? 17 : 16} class="shell-primary-icon" />
						{:else}
							<label
								class={isPopup ? 'np-monogram-letter' : 'notif-monogram-letter'}
								xalign={0.5}
								yalign={0.5}
							>
								{(item.appName || '?').charAt(0).toUpperCase()}
							</label>
						{/if}
					</box>
				</box>

				<!-- Text & Progress Column -->
				<box orientation="vertical" spacing={2} hexpand valign={isPopup ? 'center' : undefined}>
					<box spacing={5} valign="center">
						{#if !isPopup && isUnread}
							<box class="notif-unread-dot" width-request={6} height-request={6} valign="center" />
						{/if}
						<label
							xalign={0}
							class={isPopup ? 'np-app' : 'notif-app'}
							ellipsize="end"
							max-width-chars={isPopup ? 18 : 16}
						>
							{item.appName}
						</label>
						<label class={isPopup ? 'np-time shell-num' : 'shell-pop-sub shell-num'}>
							· {timeLabel}
						</label>
						{#if isPopup}
							{#if item.urgency >= 2}
								<label class="np-urgent-pill">URGENT</label>
							{/if}
							{#if isPinned}
								<label class="np-paused-pill">PINNED</label>
							{/if}
						{:else}
							{#if appMuted}
								<MatIcon name="notifications_off" size={12} class="shell-muted" />
							{/if}
							{#if item.snoozedUntilMs && item.snoozedUntilMs > nowMs}
								<label class="shell-badge info">Snoozed</label>
							{/if}
						{/if}
					</box>

					{#if showSummary}
						<label
							xalign={0}
							class={isPopup ? 'np-summary' : 'notif-summary'}
							wrap={true}
							max-width-chars={isPopup ? 30 : undefined}
							lines={isPopup ? undefined : isMsgExpanded ? 0 : 1}
							ellipsize={isPopup ? undefined : isMsgExpanded ? 'none' : 'end'}
						>
							{item.summary}
						</label>
					{/if}

					{#if item.body}
						{@const expanded = isPopup ? isBodyExpanded : isMsgExpanded}
						{#if bodyMarkup}
							<label
								xalign={0}
								class={isPopup ? 'np-body' : 'notif-body'}
								wrap={true}
								lines={expanded ? 0 : isPopup ? 4 : 2}
								ellipsize={expanded ? 'none' : 'end'}
								max-width-chars={isPopup ? 32 : undefined}
								use-markup={true}
								markup={bodyMarkup}
							/>
						{:else}
							<label
								xalign={0}
								class={isPopup ? 'np-body' : 'notif-body'}
								wrap={true}
								lines={expanded ? 0 : isPopup ? 4 : 2}
								ellipsize={expanded ? 'none' : 'end'}
								max-width-chars={isPopup ? 32 : undefined}
							>
								{privacyMask && (isPopup || !isMsgExpanded)
									? 'Notification content hidden'
									: item.body}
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
							<label class={isPopup ? 'np-time shell-num' : 'shell-pop-sub shell-num'}>
								{progressVal}%
							</label>
						</box>
					{/if}
				</box>
			</box>
		</button>

		{#if item.imagePath && !privacyMask && (isPopup || !isMsgExpanded)}
			<box
				class="np-thumb-drag"
				overflow="hidden"
				tooltip="Drag image to another app"
				valign={isPopup ? 'start' : undefined}
				{@attach nativeDragSource({
					action: 'copy',
					getFiles: () => (item.imagePath ? [item.imagePath] : []),
					iconName: 'image-x-generic'
				})}
			>
				<CoverImage
					file={item.imagePath}
					width={isPopup ? 48 : 44}
					height={isPopup ? 48 : 44}
					radius={8}
					label={isPopup ? `Attachment from ${item.appName}` : undefined}
				/>
			</box>
		{/if}

		<!-- Card Action Icons -->
		<box spacing={3} valign="start">
			{#if isGroupHead && isMulti}
				<button
					class="np-stack-toggle"
					focusable
					aria-expanded={isGroupExpanded}
					aria-label={isGroupExpanded
						? `Collapse ${group.count}${isPopup ? ' notifications' : ''} from ${group.appName}`
						: `Expand ${group.count}${isPopup ? ' notifications' : ''} from ${group.appName}`}
					tooltip={isPopup
						? isGroupExpanded
							? `Collapse ${group.count} from ${group.appName}`
							: `Show ${group.count} from ${group.appName}`
						: undefined}
					onclick={() => onToggleGroup?.()}
				>
					<box spacing={2} valign="center">
						<label
							class={isPopup ? 'np-count-pill shell-num' : 'notif-count-pill shell-num'}
							class:expanded={isGroupExpanded}
						>
							{group.count}
						</label>
						<MatIcon
							name="keyboard_arrow_down"
							size={15}
							class={isPopup
								? isGroupExpanded
									? 'np-chevron expanded'
									: 'np-chevron'
								: isGroupExpanded
									? 'notif-chevron expanded'
									: 'notif-chevron'}
						/>
					</box>
				</button>
			{/if}

			{#if isPopup}
				{#if hasDeadline && !isCollapsedGroup}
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
						onclick={() => onTogglePin?.()}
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
					aria-label={isCollapsedGroup
						? `Dismiss all ${group.count} notifications from ${group.appName}`
						: `Dismiss notification from ${item.appName}`}
					tooltip={isCollapsedGroup
						? `Dismiss all ${group.count} from ${group.appName} (or swipe right)`
						: 'Dismiss (or swipe right)'}
					onclick={() => onDismiss?.()}
				>
					<MatIcon name="close" size={13} />
				</button>
			{:else}
				<button
					class="shell-icon-btn sm np-mini-btn"
					width-request={26}
					height-request={26}
					focusable
					aria-label={`Snooze or configure rules for ${item.appName}`}
					tooltip="Snooze & app rules"
					onclick={() => ctxMenu?.open()}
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
					onclick={() => onDismiss?.()}
				>
					<MatIcon name="close" size={14} class="shell-muted" />
				</button>
			{/if}
		</box>
	</box>

	<!-- Expanded Full Preview Image (History) -->
	{#if !isPopup && isMsgExpanded && item.imagePath && !privacyMask}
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

	{#if !isPopup && item.repliedText}
		<box spacing={5} valign="center">
			<MatIcon name="reply" size={13} class="shell-primary-icon" />
			<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={36}>
				Replied: {item.repliedText}
			</label>
		</box>
	{/if}

	{#if item.otpCode && !isCollapsedGroup && !privacyMask}
		<button
			class={[isPopup ? 'np-otp-btn' : 'notif-otp-btn', { copied: copiedOtp }]}
			focusable
			aria-label={`Copy verification code ${item.otpCode}`}
			tooltip={`Copy ${item.otpCode} to clipboard`}
			onclick={() => onCopyOtp?.()}
		>
			<box spacing={6} halign="center" valign="center">
				<MatIcon name={copiedOtp ? 'check' : 'content_copy'} size={isPopup ? 13 : 14} />
				<label class={isPopup ? 'np-otp-code shell-num' : 'shell-num'}>
					{copiedOtp
						? 'Copied'
						: isPopup
							? (item.otpDisplay ?? item.otpCode)
							: `Copy ${item.otpDisplay ?? item.otpCode}`}
				</label>
			</box>
		</button>
	{/if}

	{#if item.supportsReply && !isCollapsedGroup && !privacyMask}
		<box class={isPopup ? 'np-reply-row' : 'notif-reply-row'} spacing={6} valign="center">
			<entry
				class={isPopup ? 'np-reply-input' : 'notif-reply-input'}
				hexpand
				placeholder-text={item.replyPlaceholder || 'Reply…'}
				aria-label={`Reply to ${item.appName}`}
				text={replyDraft}
				onfocus={isPopup ? () => onReplyFocus?.() : undefined}
				oninput={(v: string) => onReplyDraftChange?.(v ?? '')}
				onactivate={() => onSubmitReply?.()}
			/>
			<button
				class={isPopup ? 'np-reply-send' : 'notif-reply-send'}
				width-request={isPopup ? 31 : 30}
				height-request={isPopup ? 31 : 30}
				hexpand={isPopup ? false : undefined}
				vexpand={isPopup ? false : undefined}
				valign={isPopup ? 'center' : undefined}
				focusable
				aria-label="Send reply"
				tooltip="Send reply"
				disabled={!replyDraft.trim()}
				onclick={() => onSubmitReply?.()}
			>
				<MatIcon name="send" size={14} />
			</button>
		</box>
	{/if}

	{#if (item.actions.length > 0 || hasOpenBtn) && !isCollapsedGroup}
		<box
			spacing={6}
			margin-top={isPopup ? undefined : 2}
			valign={isPopup ? undefined : 'center'}
			homogeneous={isPopup ? true : undefined}
		>
			{#if hasOpenBtn}
				<button
					class="notif-action-btn"
					focusable
					aria-label={`Open ${item.appName}`}
					onclick={() => onOpenDefault?.()}
				>
					<box spacing={4} valign="center">
						<MatIcon name="open_in_new" size={13} />
						<label>Open</label>
					</box>
				</button>
			{/if}
			{#each item.actions.slice(0, 3) as act (act.key)}
				<button
					class={isPopup ? 'np-action-btn' : 'notif-action-btn'}
					focusable
					aria-label={act.label}
					onclick={() => onInvokeAction?.(act.key)}
				>
					{#if isPopup}
						<box spacing={5} halign="center" valign="center">
							{#if act.iconName}
								<TrayIcon iconName={act.iconName} size={14} radius={3} />
							{/if}
							<label ellipsize="end" max-width-chars={14}>{act.label}</label>
						</box>
					{:else}
						{truncate(act.label, 18)}
					{/if}
				</button>
			{/each}
		</box>
	{/if}
{/snippet}

<box
	{@attach ref((w) => onBindCard?.(w))}
	{@attach attachBlur}
	{@attach attachMiddleClick}
	{@attach swipeToDismiss({
		direction: isPopup ? 'right' : 'both',
		threshold: 84,
		enabled: () => (isPopup ? enableSwipe : !isCollapsedGroup),
		onSwipeState: isPopup
			? (active) => {
					swiping = active;
					if (active) onPause?.();
					else if (!shouldKeepPaused()) onResume?.();
				}
			: undefined,
		onDismiss: () => onSwipeDismiss?.()
	})}
	class={isPopup
		? [
				'shell-surface-popover',
				'np-card',
				posCls,
				{
					critical: item.urgency >= 2,
					interactive: (isGroupHead && isMulti) || Boolean(item.hasDefaultAction),
					paused: hovered || swiping || isGroupExpanded || isPinned || isBodyExpanded,
					swiping
				}
			]
		: ['notif-card', 'shell-card', posCls, { critical: item.urgency >= 2, interactive: true, unread: isUnread }]}
	orientation={isPopup ? 'horizontal' : undefined}
	spacing={isPopup ? 0 : 10}
	valign={isPopup ? undefined : 'start'}
	accessible-role={isPopup ? (item.urgency >= 2 ? 'alert' : 'status') : undefined}
	aria-label={isPopup ? `${item.appName}: ${item.summary}` : undefined}
	onrightclick={!isPopup ? () => ctxMenu?.open() : undefined}
	onpointerenter={isPopup
		? () => {
				hovered = true;
				onPause?.();
			}
		: undefined}
	onpointerleave={isPopup
		? () => {
				hovered = false;
				if (!shouldKeepPaused()) onResume?.();
			}
		: undefined}
>
	{#if !isPopup && menuItems}
		<ContextMenu
			items={menuItems}
			minWidth={244}
			label={`Options for ${item.appName}`}
			onbind={(api) => (ctxMenu = api)}
		/>
	{/if}

	{#if item.urgency >= 2}
		{#if isPopup}
			<box class="np-critical-rail" vexpand margin-top={10} margin-bottom={10} margin-start={5} />
		{:else}
			<box class="notif-critical-bar" vexpand />
		{/if}
	{/if}

	{#if isPopup}
		<box orientation="vertical" spacing={0} hexpand>
			<box class="np-body-pad" orientation="vertical" spacing={9}>
				{@render cardInner()}
			</box>
			{#if countdown}
				{@render countdown({ hovered, swiping })}
			{/if}
		</box>
	{:else}
		<box orientation="vertical" spacing={5} hexpand>
			{@render cardInner()}
		</box>
	{/if}
</box>
