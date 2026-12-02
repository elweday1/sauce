<script lang="ts">
	import type { AudioContract } from '#modules/pipewire/types';
	import type { CalendarContract, CalendarEvent } from '#modules/calendar/types';
	import type { CastSessionInfo, CompositorContract } from '#modules/niri/types';
	import type { MediaContract } from '#modules/mpris/types';
	import { animatePopover, announce, poll, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import { MatIcon, truncate } from '#ui';
	import LiveActivityPanel from './LiveActivityPanel.svelte';
	import {
		formatElapsedClock,
		getLiveActivityContext,
		getLiveActivityExternalState,
		openMeetingUrl,
		subscribeLiveActivityExternalState,
		type LiveActivityModuleConfig
	} from './index.ts';

	let {
		ctx,
		config,
		active = false,
		onOpenPanel,
		onTogglePanel,
		onClosePanel,
		audio: audioProp,
		compositor: compositorProp,
		calendar: calendarProp,
		media: mediaProp
	}: {
		ctx?: ModuleContext<LiveActivityModuleConfig>;
		config?: LiveActivityModuleConfig;
		active?: boolean;
		onOpenPanel?: (subpage?: string) => boolean | void;
		onTogglePanel?: (subpage?: string) => boolean | void;
		onClosePanel?: () => void;
		audio?: AudioContract | null;
		compositor?: CompositorContract | null;
		calendar?: CalendarContract | null;
		media?: MediaContract | null;
	} = $props();

	const hasSharedPopover = $derived(Boolean(onTogglePanel || onOpenPanel));

	const resolvedCtx = $derived(ctx ?? getLiveActivityContext());
	const audio = $derived(audioProp ?? resolvedCtx?.useOptional<AudioContract>('audio') ?? null);
	const compositor = $derived(
		compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);
	const calendar = $derived(
		calendarProp ?? resolvedCtx?.useOptional<CalendarContract>('calendar') ?? null
	);
	const media = $derived(mediaProp ?? resolvedCtx?.useOptional<MediaContract>('media') ?? null);

	const meetingLeadMs = $derived(
		Math.max(
			1,
			Number(
				config?.meetingLeadMinutes ??
					config?.['meeting-lead-minutes'] ??
					resolvedCtx?.config?.meetingLeadMinutes ??
					resolvedCtx?.config?.['meeting-lead-minutes'] ??
					15
			)
		) * 60_000
	);
	const showPrivacyInCapsule = $derived(
		Boolean(
			config?.showPrivacyInCapsule ??
				config?.['show-privacy-in-capsule'] ??
				resolvedCtx?.config?.showPrivacyInCapsule ??
				resolvedCtx?.config?.['show-privacy-in-capsule'] ??
				false
		)
	);
	const showMediaFallback = $derived(
		Boolean(
			config?.showMediaFallback ??
				config?.['show-media-fallback'] ??
				resolvedCtx?.config?.showMediaFallback ??
				resolvedCtx?.config?.['show-media-fallback'] ??
				false
		)
	);

	let ext = $state(getLiveActivityExternalState());
	let popoverOpen = $state(false);
	let capsuleWidget: any = null;
	let popoverWidget: any = null;

	const recording = $derived(ext.recording?.active ? ext.recording : null);
	const timer = $derived(ext.timer?.active ? ext.timer : null);
	const activeCast = $derived<CastSessionInfo | null>(
		(compositor?.screencast?.casts ?? []).find((c) => c.isActive || c.isDynamicTarget) ?? null
	);
	const privacy = $derived(audio?.privacy ?? null);
	const privacyActive = $derived(
		Boolean(privacy && (privacy.micActive || privacy.cameraActive || privacy.screenShareActive))
	);
	const mediaPlaying = $derived(Boolean(showMediaFallback && media?.playing && media?.title));

	const needsFastTick = $derived(Boolean(recording || timer));
	const nowTick = poll(1000, Date.now(), () => Date.now(), {
		paused: () => !needsFastTick
	});
	const slowMeetingTick = poll(30_000, Date.now(), () => Date.now(), {
		paused: () => needsFastTick || !calendar?.nextMeeting
	});
	const nowMs = $derived(needsFastTick ? nowTick.current : slowMeetingTick.current);

	const upcomingMeeting = $derived.by<CalendarEvent | null>(() => {
		const next = calendar?.nextMeeting ?? null;
		if (!next || next.allDay) return null;
		const untilStart = next.startMs - nowMs;
		if (untilStart <= meetingLeadMs && next.endMs > nowMs) {
			return next;
		}
		return null;
	});

	const castTargetLabel = $derived.by(() => {
		if (!activeCast) return '';
		if (activeCast.kind === 'window') {
			const win = compositor?.windows.find((w) => w.id === activeCast.targetId);
			return win ? truncate(win.title || win.appId, 18) : 'Window Cast';
		}
		if (activeCast.kind === 'output') {
			return activeCast.output ? `Cast ${activeCast.output}` : 'Display Cast';
		}
		return 'Cast Paused';
	});

	const timerClockText = $derived.by(() => {
		if (!timer) return '';
		if (timer.pausedRemainingMs !== undefined) return formatElapsedClock(timer.pausedRemainingMs);
		if (timer.kind === 'countdown' && timer.endsAtMs) {
			return formatElapsedClock(Math.max(0, timer.endsAtMs - nowMs));
		}
		return formatElapsedClock(Math.max(0, nowMs - timer.startedAtMs));
	});

	const meetingCountdownText = $derived.by(() => {
		if (!upcomingMeeting) return '';
		const diff = upcomingMeeting.startMs - nowMs;
		if (diff <= 0) return 'Now';
		const mins = Math.ceil(diff / 60_000);
		return `in ${mins}m`;
	});

	type ActivityKind = 'recording' | 'cast' | 'timer' | 'meeting' | 'privacy' | 'media';

	interface PrimaryActivity {
		kind: ActivityKind;
		targetModule: string;
		icon: string;
		title: string;
		badge: string;
		tone: 'danger' | 'cast' | 'info' | 'warn' | 'accent';
	}

	const primary = $derived.by<PrimaryActivity | null>(() => {
		// Priority 1: Active Screen Recording Timer
		if (recording) {
			return {
				kind: 'recording',
				targetModule: 'capture',
				icon: 'radio_button_checked',
				title: recording.label || 'REC',
				badge: formatElapsedClock(nowMs - recording.startedAtMs),
				tone: 'danger'
			};
		}
		// Priority 2: Active Niri Dynamic Cast Target
		if (activeCast) {
			return {
				kind: 'cast',
				targetModule: 'privacy',
				icon: 'cast_connected',
				title: castTargetLabel,
				badge: activeCast.isDynamicTarget ? 'LIVE' : 'CAST',
				tone: 'cast'
			};
		}
		// Priority 3: Running Countdown / Stopwatch
		if (timer) {
			return {
				kind: 'timer',
				targetModule: 'clock',
				icon: timer.kind === 'stopwatch' ? 'timer' : 'hourglass_bottom',
				title: truncate(timer.label, 14),
				badge: timerClockText,
				tone: 'info'
			};
		}
		// Priority 4: Upcoming Meeting (< 15 min)
		if (upcomingMeeting) {
			return {
				kind: 'meeting',
				targetModule: 'clock',
				icon: 'videocam',
				title: truncate(upcomingMeeting.title, 18),
				badge: meetingCountdownText,
				tone: 'accent'
			};
		}
		// Optional Priority 5: Active Mic / Cam / Screen Privacy (opt-in; dedicated `privacy` pill handles this by default)
		if (showPrivacyInCapsule && privacyActive && privacy) {
			const icon = privacy.cameraActive
				? 'videocam'
				: privacy.screenShareActive
					? 'screen_share'
					: audio?.micMuted
						? 'mic_off'
						: 'mic';
			const appLabel = privacy.apps[0]?.name ?? (privacy.cameraActive ? 'Camera' : privacy.screenShareActive ? 'Screen' : 'Mic');
			return {
				kind: 'privacy',
				targetModule: 'privacy',
				icon,
				title: truncate(appLabel, 16),
				badge: privacy.cameraActive ? 'CAM' : privacy.screenShareActive ? 'SHARE' : 'MIC',
				tone: 'warn'
			};
		}
		// Optional Priority 6: Active Media Playback Fallback
		if (mediaPlaying && media) {
			return {
				kind: 'media',
				targetModule: 'media',
				icon: 'music_note',
				title: truncate(media.title, 18),
				badge: 'PLAY',
				tone: 'accent'
			};
		}
		return null;
	});

	$effect(() => {
		const visible = Boolean(primary);
		resolvedCtx?.emit('live-activity:visibility', { visible });
		return () => {
			resolvedCtx?.emit('live-activity:visibility', { visible: false });
		};
	});

	async function handleJoinMeeting(meeting: CalendarEvent) {
		if (!meeting.meetingUrl) return;
		if (hasSharedPopover) onClosePanel?.();
		else popoverWidget?.popdown?.();
		announce(capsuleWidget, `Joining ${meeting.title}`, 'medium');
		await openMeetingUrl(meeting.meetingUrl);
	}

	$effect(() => {
		ext = getLiveActivityExternalState();
		return subscribeLiveActivityExternalState((next) => {
			ext = next;
		});
	});

	const attachCapsule = setup((w: any) => {
		capsuleWidget = w;
		return () => {
			if (capsuleWidget === w) capsuleWidget = null;
		};
	});

	const attachPopover = setup((w: any) => {
		popoverWidget = w;
		return () => {
			if (popoverWidget === w) popoverWidget = null;
		};
	});
</script>

{#if primary}
	<box
		{@attach attachCapsule}
		class={['la-capsule', `la-${primary.tone}`]}
		class:active={hasSharedPopover ? active : popoverOpen}
		spacing={4}
		valign="center"
		accessible-role="status"
		aria-label={`Live activity: ${primary.title} ${primary.badge}`}
	>
		{#if hasSharedPopover}
			<button
				class="la-trigger"
				focusable
				aria-label={`Live activity: ${primary.title}, ${primary.badge}. Activate to expand controls.`}
				aria-expanded={active}
				aria-haspopup={true}
				tooltip={`${primary.title} · ${primary.badge} (Click to expand)`}
				onclick={() => {
					if (onTogglePanel) onTogglePanel();
					else onOpenPanel?.();
				}}
			>
				<box spacing={6} valign="center">
					<MatIcon name={primary.icon} size={15} filled class="la-icon" />
					<label class="la-title" ellipsize="end" max-width-chars={18}>{primary.title}</label>
					<label class="shell-num la-badge">{primary.badge}</label>
				</box>
			</button>
		{:else}
			<menubutton
				class="la-trigger"
				focusable
				aria-label={`Live activity: ${primary.title}, ${primary.badge}. Activate to expand controls.`}
				aria-expanded={popoverOpen}
				aria-haspopup={true}
				tooltip={`${primary.title} · ${primary.badge} (Click to expand)`}
			>
				<box spacing={6} valign="center">
					<MatIcon name={primary.icon} size={15} filled class="la-icon" />
					<label class="la-title" ellipsize="end" max-width-chars={18}>{primary.title}</label>
					<label class="shell-num la-badge">{primary.badge}</label>
				</box>

				<popover
					{@attach animatePopover()}
					{@attach attachPopover}
					class="shell-popover la-popover"
					position="bottom"
					has-arrow={false}
					onmap={() => (popoverOpen = true)}
					onclosed={() => (popoverOpen = false)}
				>
					{#if popoverOpen}
						<LiveActivityPanel
							{ctx}
							{config}
							{audio}
							{compositor}
							{calendar}
							{media}
							onClose={() => popoverWidget?.popdown?.()}
						/>
					{/if}
				</popover>
			</menubutton>
		{/if}

		<!-- Direct 1-click Join Meeting Pill Button when upcoming meeting has a join URL -->
		{#if primary.kind === 'meeting' && upcomingMeeting?.meetingUrl}
			<button
				class="la-quick-join"
				focusable
				aria-label={`Join ${upcomingMeeting.title} now`}
				tooltip={`Join ${upcomingMeeting.title}`}
				onclick={() => void handleJoinMeeting(upcomingMeeting)}
			>
				Join
			</button>
		{/if}
	</box>
{/if}
