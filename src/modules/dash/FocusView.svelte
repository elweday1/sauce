<script lang="ts">
	/** Focus, Timer & Stopwatch View (`src/modules/dash/FocusView.svelte`). */
	import { onDestroy } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { MatIcon } from '#ui';
	import { rovingTabIndex } from '#ui/a11y';
	import { dashTools, formatMmSs, formatScreenTime, formatStopwatch } from './dash-tools.svelte.ts';
	import ProgressRing from './ProgressRing.svelte';

	type FocusMode = 'pomodoro' | 'timer' | 'stopwatch';
	const MODE_ITEMS: ReadonlyArray<{ id: FocusMode; label: string; icon: string }> = [
		{ id: 'pomodoro', label: 'Pomodoro', icon: 'local_fire_department' },
		{ id: 'timer', label: 'Timer', icon: 'timer' },
		{ id: 'stopwatch', label: 'Stopwatch', icon: 'av_timer' }
	];
	const TIMER_PRESETS = [5, 10, 15, 25, 45] as const;

	let mode = $state<FocusMode>(
		dashTools.swRunning || (!dashTools.timerRunning && dashTools.swElapsedMs > 0)
			? 'stopwatch'
			: dashTools.timerKind === 'pomodoro' ? 'pomodoro' : 'timer'
	);
	let lastTimerPresetSec = $state(dashTools.timerKind === 'timer' && dashTools.timerTotalSec > 0 ? dashTools.timerTotalSec : 15 * 60);
	let copiedLaps = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | null = null;
	let prevTimerRunning = dashTools.timerRunning;
	let prevSwRunning = dashTools.swRunning;

	$effect(() => {
		const tr = dashTools.timerRunning;
		const sr = dashTools.swRunning;
		if (tr && !prevTimerRunning) mode = dashTools.timerKind;
		if (sr && !prevSwRunning) mode = 'stopwatch';
		prevTimerRunning = tr;
		prevSwRunning = sr;
	});

	onDestroy(() => { if (copyTimer !== null) clearTimeout(copyTimer); });

	const isPomo = $derived(dashTools.timerKind === 'pomodoro');
	const isTimer = $derived(dashTools.timerKind === 'timer');
	const pomoTotal = $derived(
		isPomo
			? Math.max(1, dashTools.timerTotalSec)
			: Math.max(1, dashTools.pomodoroPhase === 'break' ? dashTools.pomodoroBreakSec : dashTools.pomodoroFocusSec)
	);
	const pomoRem = $derived(isPomo ? dashTools.timerRemainingSec : pomoTotal);
	const timerTotal = $derived(isTimer ? Math.max(1, dashTools.timerTotalSec) : Math.max(1, lastTimerPresetSec));
	const timerRem = $derived(isTimer ? dashTools.timerRemainingSec : timerTotal);

	const ringValue = $derived(
		mode === 'pomodoro' ? Math.max(0, Math.min(1, 1 - pomoRem / pomoTotal))
		: mode === 'timer' ? Math.max(0, Math.min(1, 1 - timerRem / timerTotal))
		: (dashTools.swElapsedMs % 60_000) / 60_000
	);
	const ringActive = $derived(
		mode === 'stopwatch' ? dashTools.swRunning : (mode === 'pomodoro' ? isPomo : isTimer) && dashTools.timerRunning
	);
	const ringTone = $derived<'primary' | 'secondary' | 'warn' | 'good'>(
		mode === 'pomodoro' ? (dashTools.pomodoroPhase === 'break' ? 'good' : 'primary')
		: mode === 'timer' && isTimer && dashTools.timerRunning && timerRem <= 10 ? 'warn' : 'secondary'
	);
	const displayTime = $derived(
		mode === 'stopwatch' ? formatStopwatch(dashTools.swElapsedMs) : formatMmSs(mode === 'pomodoro' ? pomoRem : timerRem)
	);
	const statusPillText = $derived.by(() => {
		if (mode === 'pomodoro') return dashTools.pomodoroPhase === 'break' ? 'Short Break' : `Focus Cycle #${dashTools.pomodoroCycles + 1}`;
		if (mode === 'stopwatch') return `Lap ${dashTools.swLaps.length + 1}`;
		if (isTimer) return dashTools.timerRunning ? (dashTools.timerLabel || 'Running') : timerRem < timerTotal ? 'Paused' : (dashTools.timerLabel || 'Timer');
		return `${Math.round(lastTimerPresetSec / 60)}m Timer`;
	});
	const canReset = $derived(
		mode === 'stopwatch' ? dashTools.swRunning || dashTools.swElapsedMs > 0 || dashTools.swLaps.length > 0
		: mode === 'pomodoro' ? isPomo && (dashTools.timerRunning || pomoRem < pomoTotal)
		: isTimer && (dashTools.timerRunning || timerRem < timerTotal)
	);
	const wellbeingFraction = $derived(
		dashTools.dailyLimitMinutes > 0 ? Math.max(0, Math.min(1, dashTools.activeMinutesToday / dashTools.dailyLimitMinutes)) : 0
	);

	function handlePrimaryToggle(): void {
		if (mode === 'stopwatch') { dashTools.toggleStopwatch(); return; }
		if (mode === 'pomodoro') {
			if (isPomo) dashTools.toggleTimer();
			else dashTools.startPomodoro(dashTools.pomodoroPhase);
			return;
		}
		if (isTimer) dashTools.toggleTimer();
		else dashTools.startTimerSec(lastTimerPresetSec, `${Math.round(lastTimerPresetSec / 60)}m Timer`);
	}

	function handleReset(): void {
		if (mode === 'stopwatch') dashTools.resetStopwatch();
		else dashTools.resetTimer();
	}

	function startTimerPreset(mins: number): void {
		lastTimerPresetSec = mins * 60;
		mode = 'timer';
		dashTools.startTimerSec(mins * 60, `${mins}m Timer`);
	}

	function startPomodoroPreset(focusMin: number, breakMin: number, phase: 'focus' | 'break'): void {
		mode = 'pomodoro';
		dashTools.setPomodoroDurations(focusMin, breakMin);
		dashTools.startPomodoro(phase);
	}

	function copyLapsToClipboard(): void {
		if (dashTools.swLaps.length === 0) return;
		const canCmp = dashTools.swLaps.length >= 2 && dashTools.fastestLapNumber !== dashTools.slowestLapNumber;
		const lines = dashTools.swLaps.map((lap) => {
			const tag = canCmp
				? lap.lapNumber === dashTools.fastestLapNumber ? ' [Fastest]'
				: lap.lapNumber === dashTools.slowestLapNumber ? ' [Slowest]' : '' : '';
			return `Lap ${lap.lapNumber}: ${lap.splitText} (${lap.totalText})${tag}`;
		});
		clipboard.writeText(lines.join('\n'));
		copiedLaps = true;
		if (copyTimer !== null) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => { copyTimer = null; copiedLaps = false; }, 1600);
	}
</script>

<box class="dash-focus-root" orientation="vertical" spacing={12} hexpand vexpand>
	<box
		class="dash-focus-modes shell-segmented"
		orientation="horizontal"
		spacing={3}
		homogeneous={true}
		hexpand
		accessible-role="tab-list"
		aria-label="Focus mode"
		{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
	>
		{#each MODE_ITEMS as item (item.id)}
			{@const selected = mode === item.id}
			<button class="dash-focus-mode-btn" class:on={selected} focusable role="tab" aria-selected={selected} aria-label={item.label} onclick={() => (mode = item.id)}>
				<box orientation="horizontal" spacing={6} halign="center" valign="center">
					<MatIcon name={item.icon} size={14} />
					<label label={item.label} />
				</box>
			</button>
		{/each}
	</box>

	<box class="dash-focus-hero shell-card" orientation="vertical" spacing={12} hexpand valign="center">
		<ProgressRing value={ringValue} size={172} strokeWidth={10} active={ringActive} tone={ringTone} label={`${statusPillText} progress`}>
			<label class="dash-focus-time shell-num" halign="center">{displayTime}</label>
			<box class="dash-focus-phase" class:active={ringActive} halign="center" valign="center">
				<label label={statusPillText} class="shell-num" />
			</box>
		</ProgressRing>

		<box class="dash-focus-controls" orientation="horizontal" spacing={8} halign="center" valign="center">
			<button class="dash-focus-play-btn shell-btn primary" class:running={ringActive} focusable aria-label={ringActive ? `Pause ${mode}` : `Start ${mode}`} onclick={handlePrimaryToggle}>
				<box orientation="horizontal" spacing={6} valign="center" halign="center">
					<MatIcon name={ringActive ? 'pause' : 'play_arrow'} size={17} />
					<label label={ringActive ? 'Pause' : 'Start'} />
				</box>
			</button>

			{#if mode === 'stopwatch'}
				<button class="dash-focus-action-btn shell-btn" focusable disabled={!dashTools.swRunning} aria-label="Record stopwatch lap" onclick={() => dashTools.lapStopwatch()}>
					<box orientation="horizontal" spacing={5} valign="center" halign="center">
						<MatIcon name="flag" size={15} />
						<label label="Lap" />
					</box>
				</button>
			{/if}

			<button class="dash-focus-reset-btn shell-icon-btn" focusable disabled={!canReset} aria-label={`Reset ${mode}`} tooltip={`Reset ${mode}`} onclick={handleReset}>
				<MatIcon name="restart_alt" size={17} center />
			</button>
		</box>

		{#if mode === 'pomodoro'}
			<box class="dash-focus-presets" orientation="horizontal" spacing={6} halign="center" valign="center">
				<button class="dash-focus-preset-btn" class:on={isPomo && dashTools.pomodoroPhase === 'focus' && dashTools.pomodoroFocusSec === 25 * 60} focusable aria-label="Start 25 minute focus session" onclick={() => startPomodoroPreset(25, 5, 'focus')}>Focus 25m</button>
				<button class="dash-focus-preset-btn" class:on={isPomo && dashTools.pomodoroPhase === 'break' && dashTools.pomodoroBreakSec === 5 * 60} focusable aria-label="Start 5 minute short break" onclick={() => startPomodoroPreset(25, 5, 'break')}>Break 5m</button>
				<button class="dash-focus-preset-btn" class:on={isPomo && dashTools.pomodoroPhase === 'focus' && dashTools.pomodoroFocusSec === 45 * 60} focusable aria-label="Start 45 minute deep focus session" onclick={() => startPomodoroPreset(45, 10, 'focus')}>45m</button>
				<button class="dash-focus-preset-btn" class:on={isPomo && dashTools.pomodoroPhase === 'focus' && dashTools.pomodoroFocusSec === 15 * 60} focusable aria-label="Start 15 minute quick focus session" onclick={() => startPomodoroPreset(15, 5, 'focus')}>15m</button>
			</box>
		{:else if mode === 'timer'}
			<box class="dash-focus-presets" orientation="horizontal" spacing={6} halign="center" valign="center">
				{#each TIMER_PRESETS as mins (mins)}
					{@const sec = mins * 60}
					<button class="dash-focus-preset-btn" class:on={isTimer ? dashTools.timerTotalSec === sec : lastTimerPresetSec === sec} focusable aria-label={`Start ${mins} minute timer`} onclick={() => startTimerPreset(mins)}>{mins}m</button>
				{/each}
			</box>
		{/if}
	</box>

	{#if mode === 'stopwatch'}
		<box class="dash-focus-laps-card shell-card compact" orientation="vertical" spacing={8} hexpand vexpand>
			<centerbox hexpand class="dash-focus-laps-hdr">
				<box type="start" orientation="horizontal" spacing={6} valign="center">
					<MatIcon name="format_list_numbered" size={15} class="shell-primary-icon" />
					<label label="Laps" class="dash-focus-laps-title" />
					{#if dashTools.swLaps.length > 0}
						<label class="dash-focus-laps-count shell-num">{dashTools.swLaps.length}</label>
					{/if}
				</box>
				{#if dashTools.swLaps.length > 0}
					<button type="end" class="dash-focus-copy-btn" class:copied={copiedLaps} focusable aria-label="Copy stopwatch laps to clipboard" onclick={copyLapsToClipboard}>
						<box orientation="horizontal" spacing={4} valign="center">
							<MatIcon name={copiedLaps ? 'check' : 'content_copy'} size={13} />
							<label label={copiedLaps ? 'Copied' : 'Copy Laps'} />
						</box>
					</button>
				{/if}
			</centerbox>

			{#if dashTools.swLaps.length > 0}
				<scrolledwindow class="dash-focus-laps-scroll" hexpand vexpand hscrollbar-policy="never" vscrollbar-policy="automatic" overlay-scrolling={true} propagate-natural-height={true} max-content-height={152}>
					<box orientation="vertical" spacing={4} hexpand>
						{#each dashTools.swLaps as lap (lap.lapNumber)}
							{@const canCmp = dashTools.swLaps.length >= 2 && dashTools.fastestLapNumber !== dashTools.slowestLapNumber}
							{@const isFastest = canCmp && dashTools.fastestLapNumber === lap.lapNumber}
							{@const isSlowest = canCmp && dashTools.slowestLapNumber === lap.lapNumber}
							<centerbox class="dash-focus-lap-row" class:fastest={isFastest} class:slowest={isSlowest} hexpand>
								<box type="start" orientation="horizontal" spacing={6} valign="center">
									<label class="dash-focus-lap-num shell-num">Lap {lap.lapNumber}</label>
									{#if isFastest}
										<box class="dash-focus-lap-badge fastest" orientation="horizontal" spacing={3} valign="center">
											<MatIcon name="bolt" size={12} />
											<label label="Fastest" />
										</box>
									{:else if isSlowest}
										<box class="dash-focus-lap-badge slowest" orientation="horizontal" spacing={3} valign="center">
											<MatIcon name="hourglass_bottom" size={12} />
											<label label="Slowest" />
										</box>
									{/if}
								</box>
								<box type="end" orientation="horizontal" spacing={10} valign="center">
									<label class="dash-focus-lap-split shell-num">{lap.splitText}</label>
									<label class="dash-focus-lap-total shell-num">{lap.totalText}</label>
								</box>
							</centerbox>
						{/each}
					</box>
				</scrolledwindow>
			{:else}
				<label label="Press Lap while the stopwatch is running to record splits" class="dash-focus-laps-empty shell-muted" xalign={0} wrap={true} />
			{/if}
		</box>
	{/if}

	<box class="dash-focus-wellbeing shell-card compact" orientation="vertical" spacing={6} hexpand>
		<centerbox hexpand>
			<box type="start" orientation="horizontal" spacing={7} valign="center">
				<MatIcon name="spa" size={15} class="shell-good-icon" />
				<label label="Active today" class="dash-focus-wellbeing-label" />
			</box>
			<box type="end" orientation="horizontal" spacing={8} valign="center">
				<label class="dash-focus-wellbeing-val shell-num">
					{formatScreenTime(dashTools.activeMinutesToday)}{dashTools.dailyLimitEnabled ? ` / ${formatScreenTime(dashTools.dailyLimitMinutes)}` : ''}
				</label>
				<button class="dash-focus-wellbeing-toggle" class:on={dashTools.dailyLimitEnabled} focusable aria-label={dashTools.dailyLimitEnabled ? 'Disable daily limit' : 'Enable daily limit'} onclick={() => dashTools.setDailyLimit(!dashTools.dailyLimitEnabled, dashTools.dailyLimitMinutes)}>
					{dashTools.dailyLimitEnabled ? 'Limit On' : 'Limit Off'}
				</button>
			</box>
		</centerbox>
		{#if dashTools.dailyLimitEnabled}
			<progressbar class="dash-focus-wellbeing-bar" fraction={wellbeingFraction} hexpand aria-label="Daily screen time progress" />
		{/if}
	</box>
</box>
