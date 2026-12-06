<script lang="ts">
	/**
	 * Dash & Clock Bar Pill (`src/modules/dash/DashPill.svelte`).
	 *
	 * - Minute-aligned clock timer when `showSeconds` is false (0.017 Hz — zero 1 Hz idle churn!).
	 * - Shows live timer/stopwatch pill badge, imminent meeting indicator, or wellbeing cue.
	 * - Adapts cleanly to vertical bars (`orientation === 'vertical'`).
	 * - Right-click & touch `longPress` open a lazy `ContextMenu`.
	 */
	import { clipboard } from '#sys/desktop';
	import type { ModuleContext } from '#host';
	import type { CalendarContract } from './deps.types.ts';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { dashTools } from './dash-tools.svelte.ts';

	let {
		ctx = null,
		orientation = 'horizontal',
		active = false,
		onTogglePanel,
		onOpenPanel
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
		orientation?: 'horizontal' | 'vertical';
		active?: boolean;
		onTogglePanel?: (tab?: string) => void;
		onOpenPanel?: (tab?: string) => void;
	} = $props();

	const activeCtx = $derived(ctx ?? dashTools.ctx);
	const calendar = $derived(
		activeCtx?.useOptional<CalendarContract>('calendar') ?? dashTools.calendar
	);
	const cfg = $derived(dashTools.config);

	let now = $state(new Date());
	let ctxMenu: ContextMenuApi | null = null;

	// Minute-aligned clock update (or 1s ONLY when `showSeconds` is explicitly enabled)
	$effect(() => {
		const showSec = cfg.showSeconds;
		let handle: ReturnType<typeof setTimeout> | null = null;
		let disposed = false;

		const scheduleNext = () => {
			if (disposed) return;
			const current = new Date();
			now = current;
			const delayMs = showSec
				? Math.max(250, 1000 - current.getMilliseconds())
				: Math.max(500, (60 - current.getSeconds()) * 1000 - current.getMilliseconds() + 50);

			handle = setTimeout(() => {
				handle = null;
				scheduleNext();
			}, delayMs);
		};

		scheduleNext();

		return () => {
			disposed = true;
			if (handle !== null) {
				clearTimeout(handle);
				handle = null;
			}
		};
	});

	const timeStr = $derived(
		now.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			...(cfg.showSeconds ? { second: '2-digit' } : {}),
			hour12: !dashTools.format24h
		})
	);

	const hourStr = $derived(String(now.getHours()).padStart(2, '0'));
	const minStr = $derived(String(now.getMinutes()).padStart(2, '0'));

	const dateStr = $derived.by(() => {
		const wd = now.toLocaleDateString(undefined, { weekday: 'short' });
		return `${wd} ${now.getDate()}`;
	});

	const fullDateStr = $derived(
		now.toLocaleDateString(undefined, {
			weekday: 'long',
			year: 'numeric',
			month: 'long',
			day: 'numeric'
		})
	);

	// Highlight upcoming meeting starting within 10 minutes
	const imminentMeeting = $derived.by(() => {
		const next = calendar?.nextMeeting;
		if (!next) return null;
		const deltaMin = (next.startMs - now.getTime()) / 60_000;
		if (deltaMin <= 10 && next.endMs > now.getTime()) return next;
		return null;
	});

	function openTab(tab?: string): void {
		if (tab) dashTools.activeTab = tab;
		if (onOpenPanel) onOpenPanel(tab);
		else activeCtx?.emit('bar:open-panel', { id: 'dash', subpage: tab });
	}

	function toggleDash(): void {
		if (onTogglePanel) onTogglePanel();
		else activeCtx?.emit('bar:toggle-panel', { id: 'dash' });
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		...(dashTools.primaryActivity
			? [
					{
						id: 'stop-activity',
						label: `Stop ${dashTools.primaryActivity.data.text}`,
						icon: 'stop_circle',
						action: () => {
							if (dashTools.primaryActivity) dashTools.stopActivity(dashTools.primaryActivity);
						}
					},
					{ id: 'sep-act', label: '', separator: true }
				]
			: []),
		{
			id: 'copy-dt',
			label: 'Copy Time & Date',
			icon: 'content_copy',
			action: () => clipboard.writeText(`${timeStr} — ${fullDateStr}`)
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'pomo',
			label: 'Start 25m Pomodoro',
			icon: 'local_fire_department',
			action: () => {
				dashTools.startPomodoro('focus');
				openTab('clock-tools');
			}
		},
		{
			id: 'timer-5',
			label: 'Start 5m Timer',
			icon: 'timer',
			action: () => {
				dashTools.startTimer(5, '5m Timer');
				openTab('clock-tools');
			}
		},
		{
			id: 'sw',
			label: dashTools.swRunning ? 'Pause Stopwatch' : 'Start Stopwatch',
			icon: 'av_timer',
			action: () => {
				dashTools.toggleStopwatch();
				openTab('clock-tools');
			}
		},
		{ id: 'sep2', label: '', separator: true },
		{ id: 'hdr-tools', label: 'Quick Tools', section: true },
		{
			id: 'walls',
			label: 'Wallpapers',
			icon: 'wallpaper',
			action: () => activeCtx?.emit('wallpaper:open')
		},
		{
			id: 'capture',
			label: 'Screen Capture',
			icon: 'screenshot_region',
			action: () => activeCtx?.emit('capture:open')
		},
		{
			id: 'color',
			label: 'Color Picker',
			icon: 'colorize',
			action: () => activeCtx?.emit('color-picker:pick')
		},
		{
			id: 'clip',
			label: 'Clipboard History',
			icon: 'content_paste',
			action: () => activeCtx?.emit('bar:open-panel', { id: 'control-center', subpage: 'clipboard' })
		},
		{
			id: 'launcher',
			label: 'App Launcher',
			icon: 'apps',
			action: () => activeCtx?.emit('launcher:toggle')
		},
		{ id: 'sep3', label: '', separator: true },
		{
			id: 'cal',
			label: 'Open Calendar & Meetings',
			icon: 'calendar_month',
			action: () => openTab('calendar')
		},
		{
			id: 'tools',
			label: 'Open Clock Tools & Wellbeing',
			icon: 'self_improvement',
			action: () => openTab('clock-tools')
		}
	]);

</script>

<button
	{@attach contextMenuTrigger(() => ctxMenu)}
	class="shell-pill dash-pill"
	class:active
	focusable
	aria-label={`Clock ${timeStr}, ${fullDateStr}`}
	aria-expanded={active}
	aria-haspopup="dialog"
	tooltip={active ? undefined : `${timeStr} · ${fullDateStr} · Right-click for Timers & Tools`}
	onclick={toggleDash}
>
	<ContextMenu label="Clock and Dash actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />
	{#if orientation === 'vertical'}
		<box orientation="vertical" spacing={1} halign="center" valign="center">
			<label class="shell-num dash-vert-time">{hourStr}</label>
			<label class="shell-num dash-vert-time">{minStr}</label>
			{#if dashTools.activeReminder}
				<MatIcon name="self_improvement" size={12} class="shell-warn-icon" />
			{/if}
		</box>
	{:else}
		<box spacing={6} valign="center">
			<label class="shell-num">{timeStr}</label>
			<label class="shell-dot-sep">•</label>
			<label class="shell-num">{dateStr}</label>
			{#if dashTools.primaryActivity}
				{@const act = dashTools.primaryActivity}
				<box
					class={`dash-pill-badge activity tone-${act.data.tone ?? 'accent'}`}
					class:pulse={Boolean(act.data.pulse)}
					spacing={4}
					valign="center"
				>
					{#if act.data.icon}
						<MatIcon name={act.data.icon} size={12} />
					{/if}
					<label ellipsize="end" max-width-chars={16}>{act.data.text}</label>
					{#if act.data.subtext}
						<label class="shell-num dash-activity-sub">{act.data.subtext}</label>
					{/if}
				</box>
			{:else if dashTools.barBadgeText}
				<label class="dash-pill-badge shell-num">{dashTools.barBadgeText}</label>
			{:else if imminentMeeting}
				<box class="dash-pill-badge meeting" spacing={4} valign="center">
					<MatIcon name="videocam" size={12} />
					<label ellipsize="end" max-width-chars={14}>{imminentMeeting.title}</label>
				</box>
			{/if}
			{#if dashTools.activeReminder}
				<MatIcon name="self_improvement" size={14} class="shell-warn-icon" />
			{/if}
		</box>
	{/if}
</button>
