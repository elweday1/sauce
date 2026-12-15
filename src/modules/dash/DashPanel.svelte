<script lang="ts">
	/**
	 * Modular Bento Dashboard Panel (`src/modules/dash/DashPanel.svelte`).
	 *
	 * - Top bar (`dash-header`) with 12h/24h toggle, tabs (`Today`, `Calendar`,
	 *   `Focus`, `World`, + `config.externalTabs`), and `Customize`.
	 * - Today view: 2-column Bento grid respecting `dashGrid.items`.
	 */
	import { untrack } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { announce, rovingTabIndex } from '#ui/a11y';
	import { isFocusedEditable, setup } from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext, PresentationMode } from '#host';
	import type {
		BatteryContract,
		CalendarContract,
		CalendarDayDecoration,
		CalendarEvent,
		CalendarFeaturedCard,
		CalendarFeaturedRow,
		MediaContract,
		NotificationsContract,
		SessionContract
	} from './deps.types.ts';
	import { batteryLevelIcon, CoverImage, MatIcon, ShellBoundary } from '#ui';
	import CalendarWidget from './CalendarWidget.svelte';
	import FocusView from './FocusView.svelte';
	import ProgressRing from './ProgressRing.svelte';
	import WorldClockView from './WorldClockView.svelte';
	import { dashGrid } from './dash-grid.svelte.ts';
	import { dashTools, formatMmSs, formatScreenTime, isSafeMeetingUrl, openMeetingUrl } from './dash-tools.svelte.ts';

	interface TabDef { id: string; label: string; icon: string; }

	const BUILTIN_TABS: readonly TabDef[] = [
		{ id: 'today', label: 'Today', icon: 'space_dashboard' },
		{ id: 'calendar', label: 'Calendar', icon: 'calendar_month' },
		{ id: 'focus', label: 'Focus', icon: 'timer' },
		{ id: 'world', label: 'World', icon: 'public' }
	];
	const LEFT_IDS = new Set(['clock', 'calendar', 'featured']);
	const RIGHT_IDS = new Set(['timer', 'media', 'today-summary', 'battery', 'world-clocks']);

	let {
		ctx = null, presentation = 'popover', subpage = null, active = true,
		monitorWidth = 1280, monitorHeight = 1080, onClose, onclose, onBack, onback
	}: {
		ctx?: ModuleContext<Record<string, unknown>> | null;
		presentation?: PresentationMode;
		subpage?: string | null;
		active?: boolean;
		monitorWidth?: number;
		monitorHeight?: number;
		onClose?: () => void; onclose?: () => void; onBack?: () => void; onback?: () => void;
	} = $props();

	const activeCtx = $derived(ctx ?? dashTools.ctx);
	const cfg = $derived(dashTools.config);
	const calendar = $derived(activeCtx?.useOptional<CalendarContract>('calendar') ?? dashTools.calendar);
	const notifications = $derived(activeCtx?.useOptional<NotificationsContract>('notifications') ?? dashTools.notifications);
	const session = $derived(activeCtx?.useOptional<SessionContract>('session') ?? dashTools.session);
	const battery = $derived(activeCtx?.useOptional<BatteryContract>('battery') ?? dashTools.battery);
	const media = $derived(activeCtx?.useOptional<MediaContract>('media') ?? dashTools.media);
	const panelWidth = $derived(Math.min(680, Math.max(380, Math.floor((monitorWidth || 1280) - 28))));
	const isNarrow = $derived(panelWidth < 520);
	const maxBodyHeight = $derived(
		presentation === 'standalone' ? undefined : Math.max(400, Math.min(680, Math.floor((monitorHeight || 1080) - 160)))
	);

	let panelRoot: any = null;
	let now = $state(new Date());
	let copiedRowId = $state<string | null>(null);
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;
	let loadedExt = $state.raw<Record<string, any>>({});
	let extError = $state<Record<string, string>>({});
	const loadingExt = new Set<string>();

	const resolveHandle = (id: string): ActiveModuleHandle | undefined =>
		activeCtx?.getChildModule(id) ?? activeCtx?.getActiveModules().find((m) => m.id === id);

	const externalTabs = $derived.by(() => {
		const out: Array<TabDef & { handle: ActiveModuleHandle }> = [];
		for (const id of cfg.externalTabs) {
			const handle = resolveHandle(id);
			if (!(handle?.surfaces?.detail ?? handle?.surfaces?.panel)) continue;
			out.push({ id, label: handle.def.meta?.label ?? id, icon: handle.def.meta?.icon ?? 'widgets', handle });
		}
		return out;
	});
	const allTabs = $derived<TabDef[]>([...BUILTIN_TABS, ...externalTabs]);
	const showTabLabels = $derived(externalTabs.length <= 2 && panelWidth >= 560);

	function mapTabId(raw: string | null | undefined): string {
		const clean = (raw ?? '').trim();
		if (!clean || clean === 'today' || clean === 'overview' || clean === 'edit' || clean === 'add') return 'today';
		if (clean === 'calendar' || clean === 'world') return clean;
		if (clean === 'focus' || clean === 'clock-tools' || clean === 'timer' || clean === 'stopwatch') return 'focus';
		return externalTabs.some((t) => t.id === clean) ? clean : 'today';
	}
	const activeTab = $derived(mapTabId(dashTools.activeTab));

	$effect(() => {
		const isOpen = Boolean(active);
		const reqSub = subpage;
		if (!isOpen) { untrack(() => { dashTools.setPanelOpen(false); dashGrid.toggleEditMode(false); }); return; }
		now = new Date();
		untrack(() => {
			dashGrid.ensureInitialized();
			dashTools.setPanelOpen(true);
			if (reqSub) {
				const clean = reqSub.trim();
				dashTools.activeTab = mapTabId(clean);
				dashGrid.toggleEditMode(clean === 'edit' || clean === 'add');
			} else {
				dashTools.activeTab = mapTabId(dashTools.activeTab);
				dashGrid.toggleEditMode(false);
			}
		});
		const tid = setInterval(() => (now = new Date()), 1000);
		return () => { clearInterval(tid); untrack(() => { dashTools.setPanelOpen(false); dashGrid.toggleEditMode(false); }); };
	});

	$effect(() => {
		const tab = activeTab;
		const ext = externalTabs.find((t) => t.id === tab);
		const loader = ext?.handle.surfaces?.detail ?? ext?.handle.surfaces?.panel;
		if (!ext || !loader || loadedExt[tab] || loadingExt.has(tab)) return;
		loadingExt.add(tab);
		void Promise.resolve().then(() => loader())
			.then((mod: any) => {
				const comp = mod?.default ?? mod;
				if (comp) loadedExt = { ...loadedExt, [tab]: comp };
				else extError = { ...extError, [tab]: `${ext.label} did not export a component.` };
			})
			.catch((err: unknown) => { extError = { ...extError, [tab]: err instanceof Error ? err.message : String(err) }; })
			.finally(() => loadingExt.delete(tab));
	});

	const todayKey = $derived(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`);
	const miniTimeStr = $derived(now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: !dashTools.format24h }));
	const heroTime = $derived(now.toLocaleTimeString(undefined, {
		hour: '2-digit', minute: '2-digit', ...(cfg.showSeconds ? { second: '2-digit' } : {}), hour12: !dashTools.format24h
	}));
	const heroDate = $derived(now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }));
	const todaySublabel = $derived.by<CalendarDayDecoration | null>(() => {
		void calendar?.revision;
		return (calendar?.getDayDecorations(todayKey, now) ?? []).find((d) => d.slot === 'sublabel') ?? null;
	});
	const todayFeaturedCards = $derived.by<CalendarFeaturedCard[]>(() => {
		void calendar?.revision;
		return calendar?.getFeaturedCards(todayKey, now) ?? [];
	});
	const nextMeeting = $derived.by<CalendarEvent | null>(() => {
		void calendar?.revision;
		const ev = calendar?.nextMeeting ?? null;
		return ev && ev.endMs > now.getTime() ? ev : null;
	});
	const nextMeetingCountdown = $derived.by(() => {
		if (!nextMeeting) return '';
		const diffMs = nextMeeting.startMs - now.getTime();
		if (diffMs <= 0) return 'Live now';
		const mins = Math.ceil(diffMs / 60_000);
		if (mins < 60) return `In ${mins}m`;
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		return m > 0 ? `In ${h}h ${m}m` : `In ${h}h`;
	});

	const worldMiniList = $derived(dashTools.getWorldClockDisplays(now).slice(0, 3));
	const quickTimerProgress = $derived(
		dashTools.timerTotalSec > 0 ? Math.max(0, Math.min(1, 1 - dashTools.timerRemainingSec / dashTools.timerTotalSec)) : 0
	);
	const hasMedia = $derived(Boolean(media && (media.playing || media.title?.trim())));
	const batteryPct = $derived(Math.round(battery?.percent ?? 0));
	const batteryIcon = $derived(battery?.present ? batteryLevelIcon(batteryPct, Boolean(battery.charging)) : 'power');

	const visibleIds = $derived(new Set<string>(dashGrid.items.map((w) => w.id)));
	const leftColumnIds = $derived(dashGrid.items.map((w) => w.id).filter((id) => LEFT_IDS.has(id)));
	const rightColumnIds = $derived.by(() => {
		let glanceSeen = false;
		return dashGrid.items.map((w) => w.id).filter((id) => {
			if (!RIGHT_IDS.has(id)) return false;
			if (id === 'today-summary' || id === 'battery') { if (glanceSeen) return false; glanceSeen = true; }
			return true;
		});
	});
	const customizeDefs = $derived(dashGrid.catalog.filter((d) => LEFT_IDS.has(d.id) || RIGHT_IDS.has(d.id)));

	const formatEventStart = (ev: CalendarEvent): string =>
		ev.allDay ? 'All day' : new Date(ev.startMs).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: !dashTools.format24h });

	function formatRemainingSec(sec: number | null | undefined): string {
		if (!sec || !Number.isFinite(sec) || sec <= 0) return '';
		const mins = Math.round(sec / 60);
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h ${m}m`;
	}

	function selectTab(tabId: string): void { dashTools.activeTab = tabId; if (tabId !== 'today') dashGrid.toggleEditMode(false); }
	function handleClose(): void { dashGrid.toggleEditMode(false); (onClose ?? onclose)?.(); if (!onClose && !onclose) activeCtx?.emit('panel:close', { id: 'dash' }); }
	function handleBack(): void {
		const cb = onBack ?? onback;
		if (cb) cb(); else if (activeTab !== 'today') selectTab('today'); else handleClose();
	}
	function handleCopyRow(row: CalendarFeaturedRow): void {
		const text = row.copyText || `${row.label}: ${row.value}`;
		clipboard.writeText(text);
		copiedRowId = row.id;
		announce(panelRoot, `Copied ${text}`, 'medium');
		if (copiedTimer !== null) clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => { copiedTimer = null; if (copiedRowId === row.id) copiedRowId = null; }, 1400);
	}
	async function handleJoinMeeting(ev: CalendarEvent): Promise<void> {
		if (!isSafeMeetingUrl(ev.meetingUrl)) return;
		if (await openMeetingUrl(ev.meetingUrl)) { announce(panelRoot, `Joining ${ev.title}`, 'medium'); handleClose(); }
	}
	function handleKeyDownCapture(e: { key: string }): boolean {
		if (e.key !== 'Escape') return false;
		if (dashGrid.editMode) { dashGrid.toggleEditMode(false); return true; }
		if (!isFocusedEditable(panelRoot)) { handleClose(); return true; }
		return false;
	}
	const attachPanelRoot = setup((widget: any) => {
		panelRoot = widget;
		return () => { if (copiedTimer !== null) clearTimeout(copiedTimer); copiedTimer = null; if (panelRoot === widget) panelRoot = null; };
	});
</script>

{#snippet renderBentoCard(cardId: string)}
	{#if cardId === 'clock'}
		<box class="shell-card dash-card dash-hero-card" orientation="vertical" spacing={8}>
			<centerbox hexpand>
				<button type="start" class="dash-hero-time-btn" focusable aria-label={`Time ${heroTime}. Toggle 12 or 24 hour format`} tooltip="Click to toggle 12h / 24h" onclick={() => dashTools.toggleFormat24h()}>
					<label xalign={0} class="dash-hero-time shell-num">{heroTime}</label>
				</button>
				<box type="end" class="dash-wellbeing-pill" spacing={5} valign="center">
					<MatIcon name="hourglass_top" size={13} class="shell-primary-icon" />
					<label class="shell-num">{formatScreenTime(dashTools.activeMinutesToday)} today</label>
				</box>
			</centerbox>
			<box orientation="vertical" spacing={2}>
				<label xalign={0} class="dash-hero-date" ellipsize="end" width-chars={1}>{heroDate}</label>
				{#if todaySublabel}
					<label xalign={0} class="dash-hero-sub" ellipsize="end" width-chars={1}>{todaySublabel.headerText || todaySublabel.subLabel || ''}</label>
				{/if}
			</box>
			{#if nextMeeting}
				<separator class="shell-divider"></separator>
				<centerbox class="dash-next-meeting" hexpand>
					<box type="start" spacing={8} valign="center" hexpand>
						<MatIcon name={nextMeeting.meetingUrl ? 'videocam' : 'event'} size={16} class="shell-primary-icon" />
						<box orientation="vertical" spacing={1} hexpand>
							<label xalign={0} class="dash-next-title" ellipsize="end" width-chars={1}>{nextMeeting.title}</label>
							<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>{formatEventStart(nextMeeting)} · {nextMeetingCountdown}</label>
						</box>
					</box>
					{#if isSafeMeetingUrl(nextMeeting.meetingUrl)}
						<button type="end" class="shell-chip sm on dash-join-btn" focusable aria-label={`Join ${nextMeeting.title}`} onclick={() => void handleJoinMeeting(nextMeeting)}>Join</button>
					{/if}
				</centerbox>
			{/if}
		</box>
	{:else if cardId === 'calendar'}
		<box class="shell-card dash-card dash-cal-card" orientation="vertical" spacing={0}>
			<CalendarWidget {calendar} compact={true} />
		</box>
	{:else if cardId === 'featured' && todayFeaturedCards.length > 0}
		{#each todayFeaturedCards as card (card.sourceId)}
			<box class="shell-card dash-card dash-featured-card" class:accent={card.accent !== false} orientation="vertical" spacing={8}>
				<centerbox hexpand>
					<box type="start" spacing={8} valign="center" hexpand>
						<box class="cc-icon-badge" width-request={32} height-request={32} valign="center"><MatIcon name={card.icon || 'auto_awesome'} size={16} center /></box>
						<box orientation="vertical" spacing={1} hexpand>
							<label xalign={0} class="dash-card-title" ellipsize="end" width-chars={1}>{card.title}</label>
							{#if card.subtitle}<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>{card.subtitle}</label>{/if}
						</box>
					</box>
					<box type="end" spacing={4} valign="center">
						{#if card.badge}<label class="shell-badge accent shell-num">{card.badge}</label>{/if}
						{#if card.actions}
							{#each card.actions as act (act.id)}
								<button class="dash-mini-btn" focusable aria-label={act.label} tooltip={act.label} onclick={() => void act.onTrigger()}>
									{#if act.icon}<MatIcon name={act.icon} size={13} center />{:else}<label>{act.label}</label>{/if}
								</button>
							{/each}
						{/if}
					</box>
				</centerbox>
				{#if typeof card.progressFraction === 'number' && Number.isFinite(card.progressFraction)}
					<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, card.progressFraction))}></progressbar>
				{/if}
				{#if card.rows.length > 0}
					<box orientation="vertical" spacing={3}>
						{#each card.rows as row (row.id)}
							<button class="dash-featured-row" class:highlighted={row.highlighted} class:muted={row.muted} focusable aria-label={`${row.label} ${row.value}. Copy`} tooltip="Click to copy" onclick={() => handleCopyRow(row)}>
								<centerbox hexpand>
									<box type="start" spacing={7} valign="center">
										{#if row.icon}<MatIcon name={row.icon} size={14} class={row.highlighted ? 'shell-primary-icon' : 'shell-muted'} />{/if}
										<label class:shell-muted={row.muted} ellipsize="end" width-chars={1}>{row.label}</label>
									</box>
									<box type="end" spacing={5} valign="center">
										{#if copiedRowId === row.id}<label class="shell-badge success">Copied</label>
										{:else if row.badge}<label class="shell-badge" class:accent={row.highlighted}>{row.badge}</label>{/if}
										<label class="shell-num" class:shell-muted={row.muted}>{row.value}</label>
									</box>
								</centerbox>
							</button>
						{/each}
					</box>
				{/if}
			</box>
		{/each}
	{:else if cardId === 'timer'}
		<box class="shell-card dash-card dash-focus-card" orientation="vertical" spacing={10}>
			<centerbox hexpand>
				<box type="start" spacing={6} valign="center">
					<MatIcon name={dashTools.timerKind === 'pomodoro' ? 'local_fire_department' : 'timer'} size={15} class="shell-primary-icon" />
					<label class="dash-card-title">Quick Focus</label>
					{#if dashTools.pomodoroCycles > 0}<label class="shell-badge accent shell-num">{dashTools.pomodoroCycles}</label>{/if}
				</box>
				<button type="end" class="dash-link-btn" focusable aria-label="Open Focus tab" onclick={() => selectTab('focus')}>Focus</button>
			</centerbox>
			<box spacing={12} valign="center" hexpand>
				<ProgressRing value={quickTimerProgress} size={84} strokeWidth={7} active={dashTools.timerRunning} tone={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'break' ? 'good' : 'primary'} label={dashTools.timerLabel}>
					<label class="dash-ring-mini-time shell-num">{formatMmSs(dashTools.timerRemainingSec)}</label>
				</ProgressRing>
				<box orientation="vertical" spacing={7} hexpand valign="center">
					<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>
						{dashTools.timerKind === 'pomodoro' ? (dashTools.pomodoroPhase === 'break' ? 'Short Break' : 'Pomodoro Focus') : dashTools.timerLabel}{dashTools.timerRunning ? ' · Running' : ''}
					</label>
					<box spacing={6} valign="center">
						<button class="shell-chip sm on" focusable aria-label={dashTools.timerRunning ? 'Pause timer' : 'Start timer'} onclick={() => dashTools.toggleTimer()}>
							<box spacing={4} valign="center"><MatIcon name={dashTools.timerRunning ? 'pause' : 'play_arrow'} size={14} /><label>{dashTools.timerRunning ? 'Pause' : 'Start'}</label></box>
						</button>
						<button class="dash-hdr-icon-btn" focusable aria-label="Reset timer" tooltip="Reset" onclick={() => dashTools.resetTimer()}><MatIcon name="restart_alt" size={14} center /></button>
					</box>
					<box spacing={6} valign="center">
						<button class="dash-preset-chip" class:on={dashTools.timerKind === 'pomodoro' && dashTools.pomodoroPhase === 'focus'} focusable aria-label="Start 25 minute focus" onclick={() => dashTools.startPomodoro('focus')}>25m</button>
						<button class="dash-preset-chip" focusable aria-label="Start 5 minute timer" onclick={() => dashTools.startTimerSec(300, '5m Timer')}>5m</button>
					</box>
				</box>
			</box>
		</box>
	{:else if cardId === 'media' && hasMedia}
		<box class="shell-card dash-card dash-media-card" spacing={10} valign="center">
			{#if media?.artLocalPath}<CoverImage file={media.artLocalPath} width={48} height={48} radius={10} label="Album art" />
			{:else}<box class="cc-icon-badge" width-request={48} height-request={48} valign="center"><MatIcon name="music_note" size={20} center /></box>{/if}
			<box orientation="vertical" spacing={1} hexpand valign="center">
				<label xalign={0} class="dash-card-title" ellipsize="end" width-chars={1}>{media?.title || media?.activePlayer?.identity || 'Now Playing'}</label>
				<label xalign={0} class="shell-pop-sub" ellipsize="end" width-chars={1}>{media?.artist || media?.album || (media?.playing ? 'Playing' : 'Paused')}</label>
			</box>
			<box spacing={4} valign="center">
				<button class="dash-hdr-icon-btn" focusable disabled={!media?.canPrev} aria-label="Previous track" onclick={() => void media?.prev()}><MatIcon name="skip_previous" size={16} center /></button>
				<button class="shell-icon-btn sm" class:on={Boolean(media?.playing)} width-request={32} height-request={32} focusable aria-label={media?.playing ? 'Pause playback' : 'Play playback'} onclick={() => void media?.playPause()}>
					<MatIcon name={media?.playing ? 'pause' : 'play_arrow'} size={17} center />
				</button>
				<button class="dash-hdr-icon-btn" focusable disabled={!media?.canNext} aria-label="Next track" onclick={() => void media?.next()}><MatIcon name="skip_next" size={16} center /></button>
			</box>
		</box>
	{:else if cardId === 'today-summary' || cardId === 'battery'}
		{@const batTime = battery?.charging ? formatRemainingSec(battery.timeToFullSec) : formatRemainingSec(battery?.timeToEmptySec)}
		<box class="shell-card dash-card dash-glance-card" orientation="vertical" spacing={8}>
			<centerbox hexpand>
				<box type="start" spacing={8} valign="center"><MatIcon name={batteryIcon} size={17} class="shell-primary-icon" /><label class="dash-card-title shell-num">{battery?.present ? `Battery ${batteryPct}%` : 'System Glance'}</label></box>
				{#if battery?.present && battery.powerWatts >= 0.5}<label type="end" class="shell-badge shell-num">{battery.powerWatts.toFixed(1)}W</label>{/if}
			</centerbox>
			{#if battery?.present}
				<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" width-chars={1}>
					{battery.charging ? 'Charging' : battery.pluggedIn ? 'Plugged in' : 'On battery'}{batTime ? (battery.charging ? ` · ${batTime} to full` : ` · ${batTime} left`) : ''}
				</label>
				<progressbar class="shell-progress" fraction={Math.max(0, Math.min(1, batteryPct / 100))}></progressbar>
			{/if}
			<centerbox hexpand>
				<box type="start" spacing={6} valign="center">
					{#if notifications}<label class="shell-badge shell-num" class:accent={notifications.unreadCount > 0}>{notifications.unreadCount > 0 ? `${notifications.unreadCount} unread` : 'No alerts'}</label>{/if}
					{#if session?.powerSaver}<label class="shell-badge warn">Power Saver</label>
					{:else if session && session.thermalState !== 'nominal'}<label class="shell-badge warn">Thermal: {session.thermalState}</label>{/if}
				</box>
				{#if notifications}
					<button type="end" class="dash-preset-chip" class:on={notifications.dnd} focusable aria-pressed={notifications.dnd} aria-label={notifications.dnd ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb'} onclick={() => void notifications.setDnd(!notifications.dnd)}>
						<box spacing={4} valign="center"><MatIcon name={notifications.dnd ? 'notifications_off' : 'notifications'} size={13} /><label>DND</label></box>
					</button>
				{/if}
			</centerbox>
		</box>
	{:else if cardId === 'world-clocks'}
		<box class="shell-card dash-card dash-world-mini" orientation="vertical" spacing={7}>
			<centerbox hexpand>
				<box type="start" spacing={6} valign="center"><MatIcon name="public" size={15} class="shell-primary-icon" /><label class="dash-card-title">World Clocks</label></box>
				<button type="end" class="dash-link-btn" focusable aria-label="Manage world clocks" onclick={() => selectTab('world')}>Manage</button>
			</centerbox>
			{#if worldMiniList.length === 0}<label xalign={0} class="shell-pop-sub">No world clocks pinned</label>
			{:else}
				<box orientation="vertical" spacing={4}>
					{#each worldMiniList as wc (wc.id)}
						<centerbox class="dash-wc-chip" hexpand>
							<box type="start" spacing={6} valign="center">
								<MatIcon name={wc.isDaytime ? 'wb_sunny' : 'dark_mode'} size={13} class="dash-world-icon {wc.isDaytime ? 'day' : 'night'}" />
								<label class="dash-wc-city" ellipsize="end" max-width-chars={14}>{wc.label}</label>
								<label class="dash-wc-meta shell-num">{wc.offsetText}{wc.dayDeltaText ? ` · ${wc.dayDeltaText}` : ''}</label>
							</box>
							<label type="end" class="dash-wc-time shell-num">{wc.timeText}</label>
						</centerbox>
					{/each}
				</box>
			{/if}
		</box>
	{/if}
{/snippet}

<box {@attach attachPanelRoot} onkeydowncapture={handleKeyDownCapture} class="dash-panel" class:standalone={presentation === 'standalone'} orientation="vertical" spacing={12} width-request={panelWidth} accessible-role="region" aria-label="Dashboard, Calendar, Focus, and World Clocks">
	<centerbox class="dash-header" hexpand>
		<box type="start" spacing={6} valign="center">
			{#if presentation === 'subpage' || onBack || onback}
				<button class="dash-hdr-icon-btn" focusable aria-label="Go back" tooltip="Back" onclick={handleBack}><MatIcon name="arrow_back" size={16} center /></button>
			{/if}
			<button class="dash-time-pill" focusable aria-label={`Time ${miniTimeStr}, toggle 12h or 24h`} tooltip="Click to toggle 12h / 24h" onclick={() => dashTools.toggleFormat24h()}>
				<box spacing={5} valign="center"><label class="dash-time-pill-val shell-num">{miniTimeStr}</label><label class="dash-time-pill-mode">{dashTools.format24h ? '24H' : '12H'}</label></box>
			</button>
		</box>
		<box type="center" class="dash-tabs" spacing={2} valign="center" accessible-role="tab-list" aria-label="Dashboard views" {@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}>
			{#each allTabs as tab (tab.id)}
				{@const selected = activeTab === tab.id}
				<button class="dash-tab-btn" class:on={selected} focusable role="tab" aria-selected={selected} aria-label={tab.label} tooltip={tab.label} onclick={() => selectTab(tab.id)}>
					<box spacing={5} valign="center" halign="center"><MatIcon name={tab.icon} size={14} />{#if showTabLabels || selected}<label>{tab.label}</label>{/if}</box>
				</button>
			{/each}
		</box>
		<box type="end" spacing={6} valign="center">
			{#if activeTab === 'today'}
				<button class="dash-customize-btn" class:on={dashGrid.editMode} focusable aria-pressed={dashGrid.editMode} aria-label={dashGrid.editMode ? 'Done customizing cards' : 'Customize Today cards'} onclick={() => dashGrid.toggleEditMode()}>
					<box spacing={4} valign="center"><MatIcon name={dashGrid.editMode ? 'check' : 'tune'} size={14} /><label>{dashGrid.editMode ? 'Done' : 'Customize'}</label></box>
				</button>
			{/if}
		</box>
	</centerbox>

	{#if activeTab === 'today'}
		<scrolledwindow class="dash-bento-scroll" hscrollbar-policy="never" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-height={true} max-content-height={maxBodyHeight} hexpand>
			<box orientation="vertical" spacing={12} hexpand>
				{#if dashTools.activeReminder}
					<centerbox class="shell-card compact dash-reminder-banner">
						<box type="start" spacing={8} valign="center" hexpand>
							<MatIcon name="self_improvement" size={18} class="shell-warn-icon" />
							<box orientation="vertical" spacing={1} hexpand><label xalign={0} class="dash-card-title">{dashTools.activeReminder.title}</label><label xalign={0} class="shell-pop-sub" wrap max-width-chars={46}>{dashTools.activeReminder.body}</label></box>
						</box>
						<button type="end" class="dash-link-btn" focusable aria-label="Dismiss wellbeing reminder" onclick={() => dashTools.dismissReminder()}>Dismiss</button>
					</centerbox>
				{/if}
				{#if dashGrid.editMode}
					<box class="shell-card compact dash-customize-bar" orientation="vertical" spacing={8}>
						<centerbox hexpand>
							<box type="start" spacing={6} valign="center"><MatIcon name="dashboard_customize" size={15} class="shell-primary-icon" /><label class="dash-card-title">Today Cards</label></box>
							<box type="end" spacing={6} valign="center">
								<button class="dash-mini-btn" focusable disabled={!dashGrid.hasUndo} aria-label="Undo card layout change" onclick={() => dashGrid.undo()}>Undo</button>
								<button class="dash-mini-btn" focusable aria-label="Reset card layout to default" onclick={() => dashGrid.reset()}>Reset</button>
							</box>
						</centerbox>
						<grid column-homogeneous column-spacing={6} row-spacing={6} hexpand>
							{#each customizeDefs as def, idx (def.id)}
								{@const enabled = visibleIds.has(def.id)}
								<button col={idx % 3} row={Math.floor(idx / 3)} class="dash-card-toggle" class:on={enabled} focusable aria-pressed={enabled} aria-label={`${enabled ? 'Hide' : 'Show'} ${def.label}`} onclick={() => dashGrid.toggleWidget(def.id)}>
									<box spacing={5} valign="center" hexpand><MatIcon name={def.icon} size={14} /><label xalign={0} hexpand ellipsize="end" width-chars={1}>{def.label}</label><MatIcon name={enabled ? 'check_circle' : 'add_circle_outline'} size={13} /></box>
								</button>
							{/each}
						</grid>
					</box>
				{/if}
				<box class="dash-bento-columns" orientation={isNarrow ? 'vertical' : 'horizontal'} spacing={12} homogeneous={!isNarrow} hexpand>
					<box class="dash-bento-col" orientation="vertical" spacing={12} hexpand>{#each leftColumnIds as cid (cid)}{@render renderBentoCard(cid)}{/each}</box>
					<box class="dash-bento-col" orientation="vertical" spacing={12} hexpand>{#each rightColumnIds as cid (cid)}{@render renderBentoCard(cid)}{/each}</box>
				</box>
			</box>
		</scrolledwindow>
	{:else if activeTab === 'calendar'}
		<CalendarWidget {calendar} compact={false} />
	{:else if activeTab === 'focus'}
		<FocusView />
	{:else if activeTab === 'world'}
		<WorldClockView />
	{:else}
		{@const ext = externalTabs.find((t) => t.id === activeTab)}
		{#if ext}
			{@const ExtComp = loadedExt[ext.id]}
			{#if ExtComp}
				<ShellBoundary name={ext.label} variant="card">
					<ExtComp ctx={activeCtx} config={ext.handle.config ?? {}} presentation="tab" active={active && activeTab === ext.id} onBack={() => selectTab('today')} onback={() => selectTab('today')} onClose={handleClose} onclose={handleClose} />
				</ShellBoundary>
			{:else if extError[ext.id]}
				<box class="shell-card compact" orientation="vertical" spacing={6}><label class="dash-card-title">{ext.label} unavailable</label><label class="shell-pop-sub" wrap max-width-chars={46}>{extError[ext.id]}</label></box>
			{:else}
				<box spacing={8} halign="center" valign="center" height-request={140}><spinner spinning={true}></spinner><label class="shell-pop-sub">Loading {ext.label}…</label></box>
			{/if}
		{/if}
	{/if}
</box>
