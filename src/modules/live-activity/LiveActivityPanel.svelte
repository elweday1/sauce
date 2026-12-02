<script lang="ts">
	/**
	 * Live Activity / Dynamic Island Popover Panel (`src/modules/live-activity/LiveActivityPanel.svelte`).
	 *
	 * Rendered inside the bar's `SharedPopoverHost` so no two bar popovers are open at once.
	 */
	import type { AudioContract } from '#modules/pipewire/types';
	import type { CalendarContract, CalendarEvent } from '#modules/calendar/types';
	import type { CastSessionInfo, CompositorContract } from '#modules/niri/types';
	import type { MediaContract } from '#modules/mpris/types';
	import { announce, poll, setup, wavySeekbar } from '#gtk';
	import type { ModuleContext } from '#host';
	import { MatIcon, truncate } from '#ui';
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
		active = true,
		audio: audioProp,
		compositor: compositorProp,
		calendar: calendarProp,
		media: mediaProp,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<LiveActivityModuleConfig>;
		config?: LiveActivityModuleConfig;
		active?: boolean;
		audio?: AudioContract | null;
		compositor?: CompositorContract | null;
		calendar?: CalendarContract | null;
		media?: MediaContract | null;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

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

	let ext = $state(getLiveActivityExternalState());
	let panelWidget: any = null;

	const recording = $derived(ext.recording?.active ? ext.recording : null);
	const timer = $derived(ext.timer?.active ? ext.timer : null);
	const activeCast = $derived<CastSessionInfo | null>(
		(compositor?.screencast?.casts ?? []).find((c) => c.isActive || c.isDynamicTarget) ?? null
	);
	const privacy = $derived(audio?.privacy ?? null);
	const privacyActive = $derived(
		Boolean(privacy && (privacy.micActive || privacy.cameraActive || privacy.screenShareActive))
	);

	const needsFastTick = $derived(Boolean(recording || timer));
	const nowTick = poll(1000, Date.now(), () => Date.now(), {
		paused: () => !active || !needsFastTick
	});
	const slowMeetingTick = poll(30_000, Date.now(), () => Date.now(), {
		paused: () => !active || needsFastTick || !calendar?.nextMeeting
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

	const primaryTargetModule = $derived.by<string>(() => {
		if (recording) return 'capture';
		if (activeCast) return 'privacy';
		if (timer) return 'dash';
		if (upcomingMeeting) return 'dash';
		if (privacyActive) return 'privacy';
		if (media?.playing && media.title) return 'media';
		return 'dash';
	});

	function closeSelf(): void {
		(onClose ?? onclose)?.();
	}

	function routeToModule(moduleId: string): void {
		closeSelf();
		resolvedCtx?.emit('bar:open-panel', { id: moduleId });
		resolvedCtx?.emit('shell:open-module', { id: moduleId });
		resolvedCtx?.emit('host:route-module', { id: moduleId });
	}

	async function handleJoinMeeting(meeting: CalendarEvent): Promise<void> {
		if (!meeting.meetingUrl) return;
		closeSelf();
		announce(panelWidget, `Joining ${meeting.title}`, 'medium');
		await openMeetingUrl(meeting.meetingUrl);
	}

	function stopRecording(): void {
		resolvedCtx?.emit('capture:stop-recording');
		closeSelf();
		announce(panelWidget, 'Requested screen recording stop', 'medium');
	}

	function clearTimer(): void {
		const sourceId = timer?.sourceId;
		resolvedCtx?.emit('clock:timer-clear');
		resolvedCtx?.emit('timer:state', { active: false });
		if (sourceId) {
			resolvedCtx?.emit('live-activity:update', { id: sourceId, active: false });
		}
		closeSelf();
		announce(panelWidget, 'Cleared active timer', 'medium');
	}

	$effect(() => {
		ext = getLiveActivityExternalState();
		return subscribeLiveActivityExternalState((next) => {
			ext = next;
		});
	});

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
	const mediaProgress = $derived.by(() => {
		const len = Number(media?.durationSec ?? 0);
		const pos = Number(media?.positionSec ?? 0);
		if (len > 0) return Math.max(0, Math.min(1, pos / len));
		return media?.playing ? 0.35 : 0;
	});
</script>

<box
	{@attach attachPanel}
	orientation="vertical"
	spacing={8}
	width-request={316}
	accessible-role="region"
	aria-label="Active live activities"
>
	<centerbox>
		<box type="start" spacing={6} valign="center">
			<MatIcon name="dynamic_feed" size={16} class="shell-primary-icon" />
			<label class="shell-pop-title" accessible-role="heading" aria-level={2}>
				Live Activity
			</label>
		</box>
		<button
			type="end"
			class="shell-chip sm"
			focusable
			aria-label={`Open ${primaryTargetModule} panel`}
			onclick={() => routeToModule(primaryTargetModule)}
		>
			Open
		</button>
	</centerbox>

	{#if recording}
		<box class="shell-card compact la-card-danger" orientation="vertical" spacing={6}>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<MatIcon name="radio_button_checked" size={16} filled class="shell-danger-icon" />
					<box orientation="vertical" spacing={1}>
						<label xalign={0} class="la-card-title">{recording.label || 'Screen Recording'}</label>
						<label xalign={0} class="shell-pop-sub shell-num">
							Elapsed {formatElapsedClock(nowMs - recording.startedAtMs)}
						</label>
					</box>
				</box>
				<button
					type="end"
					class="shell-btn danger"
					focusable
					aria-label="Stop screen recording"
					onclick={stopRecording}
				>
					Stop
				</button>
			</centerbox>
		</box>
	{/if}

	{#if activeCast && compositor?.screencast}
		<box class="shell-card compact" orientation="vertical" spacing={6}>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<MatIcon name="cast_connected" size={16} filled class="la-cast-icon" />
					<box orientation="vertical" spacing={1}>
						<label xalign={0} class="la-card-title">Dynamic Screencast</label>
						<label xalign={0} class="shell-pop-sub">{castTargetLabel}</label>
					</box>
				</box>
				<button
					type="end"
					class="shell-btn danger"
					focusable
					aria-label="Clear dynamic cast target"
					onclick={() => void compositor.screencast?.clearDynamicCast()}
				>
					Clear
				</button>
			</centerbox>
			<box spacing={5} homogeneous>
				<button
					class="shell-chip sm"
					focusable
					aria-label="Switch cast target to focused window"
					onclick={() => void compositor.screencast?.setDynamicCastWindow()}
				>
					Cast Focused Win
				</button>
				<button
					class="shell-chip sm"
					focusable
					aria-label="Switch cast target to active output"
					onclick={() => void compositor.screencast?.setDynamicCastOutput()}
				>
					Cast Display
				</button>
			</box>
		</box>
	{/if}

	{#if timer}
		<box class="shell-card compact" orientation="vertical" spacing={6}>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<MatIcon
						name={timer.kind === 'stopwatch' ? 'timer' : 'hourglass_bottom'}
						size={16}
						class="shell-primary-icon"
					/>
					<box orientation="vertical" spacing={1}>
						<label xalign={0} class="la-card-title">{timer.label}</label>
						<label xalign={0} class="shell-pop-sub shell-num">{timerClockText}</label>
					</box>
				</box>
				<button
					type="end"
					class="shell-chip sm"
					focusable
					aria-label="Dismiss active timer"
					onclick={clearTimer}
				>
					Clear
				</button>
			</centerbox>
		</box>
	{/if}

	{#if upcomingMeeting}
		<box class="shell-card compact accent" orientation="vertical" spacing={6}>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<MatIcon name="videocam" size={16} filled class="shell-primary-icon" />
					<box orientation="vertical" spacing={1}>
						<label xalign={0} class="la-card-title" ellipsize="end" max-width-chars={22}>
							{upcomingMeeting.title}
						</label>
						<label xalign={0} class="shell-pop-sub shell-num">
							{meetingCountdownText}{upcomingMeeting.calendarName ? ` · ${upcomingMeeting.calendarName}` : ''}
						</label>
					</box>
				</box>
				{#if upcomingMeeting.meetingUrl}
					<button
						type="end"
						class="shell-btn primary"
						focusable
						aria-label={`Join meeting ${upcomingMeeting.title}`}
						onclick={() => void handleJoinMeeting(upcomingMeeting)}
					>
						Join
					</button>
				{/if}
			</centerbox>
		</box>
	{/if}

	{#if privacyActive && privacy && audio}
		<box class="shell-card compact" orientation="vertical" spacing={6}>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<MatIcon
						name={privacy.cameraActive ? 'videocam' : audio.micMuted ? 'mic_off' : 'mic'}
						size={16}
						filled
						class="shell-warn-icon"
					/>
					<box orientation="vertical" spacing={1}>
						<label xalign={0} class="la-card-title">Privacy Sensors Active</label>
						<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={24}>
							{privacy.apps.map((a) => a.name).join(', ') || 'Active media capture'}
						</label>
					</box>
				</box>
				<button
					type="end"
					class="shell-chip sm"
					class:on={audio.micMuted}
					focusable
					aria-pressed={audio.micMuted}
					aria-label={audio.micMuted ? 'Unmute microphone' : 'Mute microphone'}
					onclick={() => void audio.toggleMicMute()}
				>
					{audio.micMuted ? 'Unmute' : 'Mute'}
				</button>
			</centerbox>
		</box>
	{/if}

	{#if media?.playing && media.title}
		<box class="shell-card compact" orientation="vertical" spacing={4}>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<MatIcon name="music_note" size={16} class="shell-primary-icon" />
					<box orientation="vertical" spacing={1}>
						<label xalign={0} class="la-card-title" ellipsize="end" max-width-chars={22}>
							{media.title}
						</label>
						{#if media.artist}
							<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={24}>
								{media.artist}
							</label>
						{/if}
					</box>
				</box>
				<button
					type="end"
					class="shell-icon-btn sm"
					focusable
					aria-label="Pause playback"
					onclick={() => void media.playPause()}
				>
					<MatIcon name="pause" size={15} />
				</button>
			</centerbox>
			<box
				class="la-media-wave-row"
				hexpand
				{@attach wavySeekbar({
					getProgress: () => mediaProgress,
					getPlaying: () => Boolean(media?.playing),
					onSeek: (fraction) => {
						const len = Number(media?.durationSec ?? 0);
						if (len > 0 && typeof media?.seek === 'function') {
							void media.seek(fraction * len);
						}
					}
				})}
			/>
		</box>
	{/if}
</box>
