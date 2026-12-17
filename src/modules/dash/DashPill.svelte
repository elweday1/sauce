<script module lang="ts">
	interface DashClockSub {
		needsSeconds: boolean;
		update: (ms: number) => void;
	}

	const dashClockSubs = new Set<DashClockSub>();
	let dashClockTimer: ReturnType<typeof setTimeout> | null = null;

	function clearDashClockTimer(): void {
		if (dashClockTimer !== null) {
			clearTimeout(dashClockTimer);
			dashClockTimer = null;
		}
	}

	function rescheduleDashClock(): void {
		clearDashClockTimer();
		if (dashClockSubs.size === 0) return;
		const wantsSeconds = [...dashClockSubs].some((s) => s.needsSeconds);
		const cur = new Date();
		const delayMs = wantsSeconds
			? Math.max(200, 1000 - cur.getMilliseconds())
			: Math.max(500, (60 - cur.getSeconds()) * 1000 - cur.getMilliseconds() + 50);
		dashClockTimer = setTimeout(() => {
			dashClockTimer = null;
			if (dashClockSubs.size === 0) return;
			const tickNow = Date.now();
			for (const sub of [...dashClockSubs]) sub.update(tickNow);
			rescheduleDashClock();
		}, delayMs);
	}

	function subscribeDashClock(sub: DashClockSub): () => void {
		dashClockSubs.add(sub);
		sub.update(Date.now());
		rescheduleDashClock();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			dashClockSubs.delete(sub);
			rescheduleDashClock();
		};
	}

	function syncDashClockNow(): void {
		if (dashClockSubs.size === 0) return;
		const tickNow = Date.now();
		for (const sub of [...dashClockSubs]) sub.update(tickNow);
		rescheduleDashClock();
	}
</script>

<script lang="ts">
	/**
	 * Dash & Clock Bar Pill (`src/modules/dash/DashPill.svelte`).
	 *
	 * - Shared minute-aligned clock timer across monitors (0.017 Hz idle) when
	 *   `showSeconds` is false and neither timer nor stopwatch is running; steps to 1 Hz when active.
	 * - Pauses cleanly when locked, DPMS-off, suspended, or unmapped.
	 * - Vertical-bar support, live badge for activities/timers/imminent meetings, and `ContextMenu`.
	 */
	import { clipboard } from '#sys/desktop';
	import type { ModuleContext, UiHostContext } from '#host';
	import type { CalendarContract, SessionContract } from './deps.types.ts';
	import { ContextMenu, contextMenuTrigger, MatIcon, type ContextMenuApi, type ContextMenuItem } from '#ui';
	import { setup, SignalScope } from '#ui/surface';
	import { dashTools, formatMmSs, formatStopwatch } from './dash-tools.svelte.ts';

	let {
		ctx = null,
		host = null,
		orientation = 'horizontal',
		active = false,
		onTogglePanel,
		onOpenPanel
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
		host?: UiHostContext | null;
		orientation?: 'horizontal' | 'vertical';
		active?: boolean;
		onTogglePanel?: (tab?: string) => void;
		onOpenPanel?: (tab?: string) => void;
	} = $props();

	const activeCtx = $derived(ctx ?? dashTools.ctx);
	const calendar = $derived(activeCtx?.useOptional<CalendarContract>('calendar') ?? dashTools.calendar);
	const session = $derived(activeCtx?.useOptional<SessionContract>('session') ?? dashTools.session);
	const isPaused = $derived(Boolean(session?.locked || session?.dpmsOff || session?.suspended));
	const cfg = $derived(dashTools.config);

	let clockNowMs = $state(Date.now());
	const now = $derived(new Date(clockNowMs));
	let pillMapped = $state(false);
	let ctxMenu: ContextMenuApi | null = null;
	const needSecondTick = $derived(Boolean(cfg.showSeconds || dashTools.timerRunning || dashTools.swRunning));

	const attachPill = setup((widget: any) => {
		const scope = new SignalScope();
		pillMapped = typeof widget.get_mapped === 'function' ? Boolean(widget.get_mapped()) : true;
		scope.connect(widget, 'map', () => (pillMapped = true));
		scope.connect(widget, 'unmap', () => (pillMapped = false));
		return () => {
			scope.dispose();
			pillMapped = false;
		};
	});

	$effect(() => {
		const oneHz = needSecondTick;
		if (isPaused || !pillMapped) return;
		return subscribeDashClock({ needsSeconds: oneHz, update: (ms) => (clockNowMs = ms) });
	});

	$effect(() => {
		const s = session;
		if (!s?.onResume) return;
		return s.onResume(() => {
			if (!isPaused && pillMapped) syncDashClockNow();
		});
	});

	$effect(() => {
		void isPaused;
		dashTools.syncPowerState();
	});

	const timeStr = $derived(
		now.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			...(cfg.showSeconds ? { second: '2-digit' } : {}),
			hour12: !dashTools.format24h
		})
	);
	const hourStr = $derived(
		String(dashTools.format24h ? now.getHours() : now.getHours() % 12 || 12).padStart(2, '0')
	);
	const minStr = $derived(String(now.getMinutes()).padStart(2, '0'));
	const dateStr = $derived(`${now.toLocaleDateString(undefined, { weekday: 'short' })} ${now.getDate()}`);
	const fullDateStr = $derived(
		now.toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })
	);

	const primaryActivity = $derived(dashTools.activities[0] ?? null);
	const imminentMeeting = $derived.by(() => {
		const next = calendar?.nextMeeting;
		if (!next) return null;
		const nowMs = now.getTime();
		return (next.startMs - nowMs) / 60_000 <= 10 && next.endMs > nowMs ? next : null;
	});
	const meetingMinRemaining = $derived(
		imminentMeeting ? Math.max(0, Math.ceil((imminentMeeting.startMs - now.getTime()) / 60_000)) : 0
	);

	function openTab(tab: string): void {
		dashTools.activeTab = tab;
		if (onOpenPanel) onOpenPanel(tab);
		else if (host?.openDetail) host.openDetail('dash');
		else activeCtx?.emit('panel:open', { id: 'dash', subpage: tab });
	}

	function toggleDash(): void {
		if (onTogglePanel) onTogglePanel();
		else if (host?.openDetail) host.openDetail('dash');
		else activeCtx?.emit('panel:toggle', { id: 'dash' });
	}

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'nav-today', label: 'Today', icon: 'space_dashboard', action: () => openTab('today') },
		{ id: 'nav-calendar', label: 'Calendar', icon: 'calendar_month', action: () => openTab('calendar') },
		{ id: 'nav-focus', label: 'Focus', icon: 'timer', action: () => openTab('focus') },
		{ id: 'nav-world', label: 'World Clocks', icon: 'public', action: () => openTab('world') },
		{ id: 'sep-actions', label: '', separator: true },
		{
			id: 'start-focus',
			label: 'Start 25m Focus',
			icon: 'local_fire_department',
			action: () => {
				dashTools.startPomodoro('focus');
				openTab('focus');
			}
		},
		{
			id: 'copy-dt',
			label: 'Copy Time & Date',
			icon: 'content_copy',
			action: () => clipboard.writeText(`${timeStr} — ${fullDateStr}`)
		}
	]);
</script>

<button
	{@attach attachPill}
	{@attach contextMenuTrigger(() => ctxMenu)}
	class="shell-pill dash-pill"
	class:active
	focusable
	aria-label={`Clock ${timeStr}, ${fullDateStr}`}
	aria-expanded={active}
	aria-haspopup="dialog"
	tooltip={active ? undefined : `${timeStr} · ${fullDateStr} · Right-click for Dash actions`}
	onclick={toggleDash}
>
	<ContextMenu label="Clock and Dash actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />
	{#if orientation === 'vertical'}
		<box orientation="vertical" spacing={1} halign="center" valign="center">
			<label class="shell-num dash-vert-time">{hourStr}</label>
			<label class="shell-num dash-vert-time">{minStr}</label>
			{#if primaryActivity}
				<MatIcon name={primaryActivity.data.icon ?? 'bolt'} size={12} class="shell-primary-icon" />
			{:else if dashTools.timerRunning}
				<MatIcon name={dashTools.timerKind === 'pomodoro' ? 'local_fire_department' : 'timer'} size={12} class="shell-primary-icon" />
			{:else if dashTools.swRunning}
				<MatIcon name="av_timer" size={12} class="shell-primary-icon" />
			{:else if imminentMeeting}
				<MatIcon name="videocam" size={12} class="shell-primary-icon" />
			{:else if dashTools.activeReminder}
				<MatIcon name="self_improvement" size={12} class="shell-warn-icon" />
			{/if}
		</box>
	{:else}
		<box spacing={6} valign="center">
			<label class="shell-num dash-pill-time">{timeStr}</label>
			<label class="shell-dot-sep">•</label>
			<label class="shell-num dash-pill-date">{dateStr}</label>
			{#if primaryActivity}
				<box class={`dash-pill-badge activity tone-${primaryActivity.data.tone ?? 'accent'}`} class:pulse={Boolean(primaryActivity.data.pulse)} spacing={4} valign="center">
					{#if primaryActivity.data.icon}<MatIcon name={primaryActivity.data.icon} size={12} />{/if}
					<label ellipsize="end" max-width-chars={15}>{primaryActivity.data.text}</label>
					{#if primaryActivity.data.subtext}<label class="shell-num dash-activity-sub">{primaryActivity.data.subtext}</label>{/if}
				</box>
			{:else if dashTools.timerRunning}
				<box class="dash-pill-badge timer" spacing={4} valign="center">
					<MatIcon name={dashTools.timerKind === 'pomodoro' ? 'local_fire_department' : 'timer'} size={12} />
					<label class="shell-num">{formatMmSs(dashTools.timerRemainingSec)}</label>
				</box>
			{:else if dashTools.swRunning}
				<box class="dash-pill-badge stopwatch" spacing={4} valign="center">
					<MatIcon name="av_timer" size={12} />
					<label class="shell-num">{formatStopwatch(dashTools.swElapsedMs)}</label>
				</box>
			{:else if imminentMeeting}
				<box class="dash-pill-badge meeting" spacing={4} valign="center">
					<MatIcon name={imminentMeeting.meetingUrl ? 'videocam' : 'event'} size={12} />
					<label ellipsize="end" max-width-chars={14}>{imminentMeeting.title}</label>
					<label class="shell-num dash-activity-sub">{meetingMinRemaining <= 0 ? 'Now' : `${meetingMinRemaining}m`}</label>
				</box>
			{/if}
			{#if dashTools.activeReminder}
				<MatIcon name="self_improvement" size={13} class="shell-warn-icon" />
			{/if}
		</box>
	{/if}
</button>
