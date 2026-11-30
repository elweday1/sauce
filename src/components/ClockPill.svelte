<script lang="ts">
	import { animatePopover, copyToClipboard, createClock, setup } from 'svelte-gjs';
	import {
		ContextMenu,
		MatIcon,
		shouldAutoOpen,
		type ContextMenuApi,
		type ContextMenuItem
	} from '../shell/index.js';
	import { prayer } from '../services/prayer.svelte.ts';
	import { weather } from '../services/weather.svelte.ts';
	import { batteryService } from '../services/battery.svelte.ts';
	import { control } from '../services/control.svelte.ts';
	import { wallpaper } from '../services/wallpaper.svelte.ts';
	import { capture } from '../services/capture.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';
	import { niri } from '../services/niri.svelte.ts';
	import { shellConfig } from '../services/config.svelte.ts';
	import { clockTools, formatMmSs, formatStopwatch } from '../services/clock-tools.svelte.ts';

	let ctxMenu: ContextMenuApi | null = null;
	type DashMode = 'calendar' | 'timer' | 'stopwatch';
	let dashMode = $state<DashMode>('calendar');

	// Bar pill clock respects config.kdl clock.format-24h & clock.show-seconds (zero 1Hz churn when closed!)
	const slowTick = createClock(5000, (d) => d);
	const fastTick = createClock(1000, (d) => d);
	let dashOpen = $state(false);

	const timeStr = $derived.by(() => {
		const cfg = shellConfig.current.clock;
		const d = cfg.showSeconds ? fastTick.current : slowTick.current;
		return d.toLocaleTimeString(cfg.format24h ? 'en-GB' : 'en-US', {
			hour: '2-digit',
			minute: '2-digit',
			...(cfg.showSeconds ? { second: '2-digit' } : {}),
			hour12: !cfg.format24h
		});
	});

	const timeWithSec = $derived.by(() => {
		const cfg = shellConfig.current.clock;
		const d = fastTick.current;
		return d.toLocaleTimeString(cfg.format24h ? 'en-GB' : 'en-US', {
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hour12: !cfg.format24h
		});
	});

	const dateStr = createClock(30000, (d) => {
		const wd = d.toLocaleDateString('en-US', { weekday: 'short' });
		return `${wd} ${d.getDate()}`;
	});

	const fullDate = createClock(60000, (d) =>
		d.toLocaleDateString('en-US', {
			weekday: 'long',
			year: 'numeric',
			month: 'long',
			day: 'numeric'
		})
	);

	const ctxItems = $derived<ContextMenuItem[]>([
		{
			id: 'copy-dt',
			label: 'Copy Time & Date',
			icon: 'content_copy',
			action: () => copyToClipboard(`${timeWithSec} — ${fullDate.current}`)
		},
		{
			id: 'pomo',
			label: 'Start 25m Pomodoro',
			icon: 'timer',
			action: () => clockTools.startPomodoro('focus')
		},
		{
			id: 'walls',
			label: 'Wallpapers',
			icon: 'wallpaper',
			action: () => wallpaper.openPicker()
		},
		{
			id: 'launcher',
			label: 'Vicinae Launcher',
			icon: 'apps',
			action: () => niri.toggleLauncher()
		},
		{ id: 'sep1', label: '', separator: true },
		{ id: 'hdr-tools', label: 'Quick Tools', section: true },
		{ id: 'shot', label: 'Screen Capture', icon: 'screenshot_region', action: () => capture.openToolbar() },
		{ id: 'color', label: 'Color Picker', icon: 'colorize', action: () => control.openColorPicker() },
		{
			id: 'clip',
			label: 'Clipboard History',
			icon: 'content_paste',
			action: () => popouts.open('control-center', 'clipboard')
		},
		{ id: 'note', label: 'Notepad', icon: 'edit_note', action: () => control.openNotepad() }
	]);

	const w = $derived(weather.current);
	const b = $derived(batteryService.current);
	const p = $derived(prayer.current);
	const autoOpen = shouldAutoOpen('clock');

	const attachAuto = setup((wgt: any) => {
		const unregister = popouts.register('dash', {
			open: (arg?: string) => {
				if (arg === 'wallpaper') {
					wallpaper.openPicker();
					return;
				}
				if (arg === 'timer' || arg === 'stopwatch' || arg === 'calendar') {
					dashMode = arg;
				}
				if (!wgt.get_visible?.()) wgt.popup?.();
			},
			close: () => wgt.popdown?.(),
			isOpen: () => Boolean(wgt.get_visible?.())
		});
		const t = autoOpen ? setTimeout(() => wgt.popup?.(), 550) : null;
		return () => {
			unregister();
			if (t) clearTimeout(t);
		};
	});

	function openWallpapers() {
		popouts.close('dash');
		wallpaper.openPicker();
	}

	function openCapture() {
		popouts.close('dash');
		capture.openToolbar();
	}

	function openClipboard() {
		popouts.open('control-center', 'clipboard');
	}
</script>

<menubutton class="dms-pill" tooltip="Clock, Calendar & Timers (Right-click: Tools)" onrightclick={() => ctxMenu?.open()}>
	<ContextMenu items={ctxItems} onbind={(api) => (ctxMenu = api)} />
	<box spacing={6} valign="center">
		<label class="dms-num">{timeStr}</label>
		<label class="dms-dot-sep">•</label>
		<label class="dms-num">{dateStr.current}</label>
		{#if clockTools.barBadgeText}
			<label class="clock-timer-badge dms-num">{clockTools.barBadgeText}</label>
		{/if}
	</box>

	<popover
		{@attach animatePopover()}
		{@attach attachAuto}
		autohide={!autoOpen}
		class="dms-popover"
		position="bottom" has-arrow={false}
		onmap={() => {
			dashOpen = true;
			void clockTools.refreshAgenda();
		}}
		onclosed={() => (dashOpen = false)}
	>
		<!-- Clean Dashboard with Calendar/Agenda, Timer/Pomodoro & Stopwatch -->
		<box orientation="vertical" spacing={10} width-request={360}>
			<!-- Hero Clock & Date + Weather/Battery Summary -->
			<box spacing={8}>
				<box class="dms-card" hexpand orientation="vertical" spacing={2} valign="fill">
					<label xalign={0} class="dms-dash-clock dms-num">{dashOpen ? timeWithSec : timeStr}</label>
					<label xalign={0} class="dms-pop-sub">{fullDate.current}</label>
					{#if p.dateHijri}
						<label xalign={0} class="dms-accent-text">{p.dateHijri}</label>
					{/if}
				</box>

				<box class="dms-card" width-request={86} orientation="vertical" spacing={4} valign="fill" halign="fill">
					<box orientation="vertical" spacing={3} valign="center" vexpand halign="center">
						<MatIcon name={w.iconName} size={24} class="dms-primary-icon" />
						<label class="dms-pop-title dms-num">{weather.formatTemp(w.tempC, true)}</label>
						{#if b.present}
							<label class="dms-badge dms-num">{b.percentage}%</label>
						{/if}
					</box>
				</box>
			</box>

			{#if p.available}
				<centerbox class="dms-card accent compact">
					<box type="start" spacing={9} valign="center">
						<box class="cc-icon-badge" halign="center" valign="center">
							<MatIcon name={p.currIconName} size={16} />
						</box>
						<box orientation="vertical" spacing={0}>
							<label xalign={0} class="dms-num">Next: {p.nextName}</label>
							<label xalign={0} class="dms-pop-sub dms-num">at {p.nextTimeFormatted}</label>
						</box>
					</box>
					<label type="end" class="dms-badge accent dms-num">in {p.countdownText}</label>
				</centerbox>
			{/if}

			<!-- Compact Dash Mode Switcher (Calendar · Timer · Stopwatch) -->
			<box spacing={5} homogeneous>
				<button
					class="dms-chip sm"
					class:on={dashMode === 'calendar'}
					onclick={() => (dashMode = 'calendar')}
				>
					<box spacing={4} halign="center" valign="center">
						<MatIcon name="calendar_month" size={14} />
						<label>Calendar</label>
					</box>
				</button>
				<button
					class="dms-chip sm"
					class:on={dashMode === 'timer'}
					onclick={() => (dashMode = 'timer')}
				>
					<box spacing={4} halign="center" valign="center">
						<MatIcon name="timer" size={14} />
						<label>{clockTools.timerRunning ? formatMmSs(clockTools.timerRemainingSec) : 'Timer'}</label>
					</box>
				</button>
				<button
					class="dms-chip sm"
					class:on={dashMode === 'stopwatch'}
					onclick={() => (dashMode = 'stopwatch')}
				>
					<box spacing={4} halign="center" valign="center">
						<MatIcon name="av_timer" size={14} />
						<label>{clockTools.swRunning ? formatMmSs(clockTools.swElapsedMs / 1000) : 'Stopwatch'}</label>
					</box>
				</button>
			</box>

			{#if dashMode === 'calendar'}
				<calendar />
				{#if clockTools.agenda.length > 0}
					<box class="dms-card compact" orientation="vertical" spacing={4}>
						<label xalign={0} class="dms-section-label">UPCOMING</label>
						{#each clockTools.agenda.slice(0, 3) as ev (ev.id)}
							<centerbox>
								<box type="start" spacing={6} valign="center">
									<MatIcon name="event" size={13} class="dms-primary-icon" />
									<label xalign={0} ellipsize="end" max-width-chars={24}>{ev.title}</label>
								</box>
								<label type="end" class="dms-pop-sub dms-num">{ev.dateLabel} · {ev.timeLabel}</label>
							</centerbox>
						{/each}
					</box>
				{/if}
			{:else if dashMode === 'timer'}
				<box class="dms-card" orientation="vertical" spacing={10}>
					<centerbox>
						<box type="start" spacing={6} valign="center">
							<MatIcon
								name={clockTools.timerKind === 'pomodoro' ? 'local_fire_department' : 'timer'}
								size={16}
								class="dms-primary-icon"
							/>
							<label class="dms-pop-title">
								{clockTools.timerKind === 'pomodoro'
									? clockTools.pomodoroPhase === 'focus'
										? 'Pomodoro Focus'
										: 'Short Break'
									: clockTools.timerLabel}
							</label>
						</box>
						{#if clockTools.pomodoroCycles > 0}
							<label type="end" class="dms-badge accent dms-num">{clockTools.pomodoroCycles} done</label>
						{/if}
					</centerbox>

					<label class="dms-dash-clock dms-num" halign="center">
						{formatMmSs(clockTools.timerRemainingSec)}
					</label>

					<progressbar class="dms-progress" fraction={clockTools.timerProgress} />

					<box spacing={6} halign="center">
						<button class="dms-chip sm" onclick={() => clockTools.bumpTimer(-1)}>-1m</button>
						<button
							class="dms-chip on"
							onclick={() => clockTools.toggleTimer()}
						>
							<box spacing={4} valign="center">
								<MatIcon name={clockTools.timerRunning ? 'pause' : 'play_arrow'} size={15} />
								<label>{clockTools.timerRunning ? 'Pause' : 'Start'}</label>
							</box>
						</button>
						<button class="dms-chip sm" onclick={() => clockTools.bumpTimer(1)}>+1m</button>
						<button class="dms-icon-btn sm" tooltip="Reset Timer" onclick={() => clockTools.resetTimer()}>
							<MatIcon name="restart_alt" size={15} />
						</button>
					</box>

					<box spacing={5} homogeneous>
						<button class="dms-chip sm" onclick={() => clockTools.startTimer(5, '5m Timer')}>5m</button>
						<button class="dms-chip sm" onclick={() => clockTools.startTimer(10, '10m Timer')}>10m</button>
						<button class="dms-chip sm" onclick={() => clockTools.startTimer(15, '15m Timer')}>15m</button>
						<button
							class="dms-chip sm"
							class:on={clockTools.timerKind === 'pomodoro'}
							onclick={() => clockTools.startPomodoro('focus')}
						>
							25m Pomo
						</button>
					</box>
				</box>
			{:else}
				<box class="dms-card" orientation="vertical" spacing={10}>
					<label class="dms-dash-clock dms-num" halign="center">
						{formatStopwatch(clockTools.swElapsedMs)}
					</label>

					<box spacing={6} halign="center">
						<button class="dms-chip on" onclick={() => clockTools.toggleStopwatch()}>
							<box spacing={4} valign="center">
								<MatIcon name={clockTools.swRunning ? 'pause' : 'play_arrow'} size={15} />
								<label>{clockTools.swRunning ? 'Pause' : 'Start'}</label>
							</box>
						</button>
						<button
							class="dms-chip sm"
							disabled={!clockTools.swRunning}
							onclick={() => clockTools.lapStopwatch()}
						>
							Lap
						</button>
						<button class="dms-icon-btn sm" tooltip="Reset Stopwatch" onclick={() => clockTools.resetStopwatch()}>
							<MatIcon name="restart_alt" size={15} />
						</button>
					</box>

					{#if clockTools.swLaps.length > 0}
						<box orientation="vertical" spacing={3}>
							{#each clockTools.swLaps as lap, idx (idx)}
								<centerbox>
									<label type="start" class="dms-pop-sub">Lap {clockTools.swLaps.length - idx}</label>
									<label type="end" class="dms-num">{lap}</label>
								</centerbox>
							{/each}
						</box>
					{/if}
				</box>
			{/if}

			<!-- Compact 4-Column Quick Utilities Dock -->
			<grid column-homogeneous column-spacing={6}>
				<button col={0} row={0} class="dms-dock-action" onclick={openClipboard}>
					<box orientation="vertical" spacing={4} halign="center" valign="center">
						<MatIcon name="content_paste" size={18} class="dms-primary-icon" />
						<label class="dms-pop-sub">Clip</label>
					</box>
				</button>
				<button col={1} row={0} class="dms-dock-action" onclick={openCapture}>
					<box orientation="vertical" spacing={4} halign="center" valign="center">
						<MatIcon name="screenshot_region" size={18} class="dms-primary-icon" />
						<label class="dms-pop-sub">Capture</label>
					</box>
				</button>
				<button col={2} row={0} class="dms-dock-action" onclick={() => control.openColorPicker()}>
					<box orientation="vertical" spacing={4} halign="center" valign="center">
						<MatIcon name="colorize" size={18} class="dms-primary-icon" />
						<label class="dms-pop-sub">Color</label>
					</box>
				</button>
				<button col={3} row={0} class="dms-dock-action" onclick={openWallpapers}>
					<box orientation="vertical" spacing={4} halign="center" valign="center">
						<MatIcon name="wallpaper" size={18} class="dms-primary-icon" />
						<label class="dms-pop-sub">Walls</label>
					</box>
				</button>
			</grid>
		</box>
	</popover>
</menubutton>
