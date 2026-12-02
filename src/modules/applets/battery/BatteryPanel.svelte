<script lang="ts">
	/**
	 * Clean Progressive-Disclosure Battery & Power Panel (`src/modules/applets/battery/BatteryPanel.svelte`).
	 *
	 * - Page 1 (Main, uncluttered): Hero RadialGauge + live status/remaining/draw,
	 *   instant optimistic Power Profile SegmentedControl (`Saver | Balanced | Perf`),
	 *   quick 1-row Charge Limit toggle (when supported), and a clean "Power & Hardware" button -> Page 2.
	 * - Page 2 (Details Subpage with Back button): Live UPower BatteryHistoryChart,
	 *   full Battery Health / Cycles / Capacity / Voltage diagnostics, auto-detected Hardware Telemetry
	 *   (APU Temp, TDP, Fan RPM), extra Hardware/Firmware controls (Boot Sound, Panel Overdrive, etc.),
	 *   and Connected Peripheral Batteries.
	 */
	import { untrack } from 'svelte';
	import type { BatteryContract } from '#modules/upower/types';
	import type { HardwareContract, PowerProfileId } from '#modules/rog-z13/types';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		MatIcon,
		PopoverHeader,
		RadialGauge,
		SegmentedControl,
		type SegmentOption
	} from '#ui';
	import BatteryHistoryChart from './BatteryHistoryChart.svelte';
	import {
		formatProfileIcon,
		formatProfileLabel,
		formatRemainingTime,
		getBatteryContext,
		toBatteryHistoryChartData,
		type BatteryConfig
	} from './index.ts';

	let {
		ctx,
		host,
		presentation = 'popover',
		active = true,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<BatteryConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<BatteryConfig>;
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBatteryContext());
	const battery = $derived<BatteryContract | undefined>(
		resolvedCtx?.useOptional<BatteryContract>('battery') ?? host?.registry?.useOptional<BatteryContract>('battery')
	);
	const hardware = $derived<HardwareContract | undefined>(
		resolvedCtx?.useOptional<HardwareContract>('hardware') ?? host?.registry?.useOptional<HardwareContract>('hardware')
	);
	const handleBack = $derived(onBack ?? onback);

	let mountSeq = $state(0);
	let page = $state<'main' | 'details'>('main');
	let chargeLimitError = $state<string | null>(null);

	function formatDegradedReason(reason: string): string {
		const norm = reason.trim().toLowerCase();
		if (norm === 'lap-detected') return 'Performance reduced: Lap detected';
		if (norm === 'high-operating-temperature') return 'Performance reduced: High operating temperature';
		return `Performance degraded: ${reason}`;
	}

	async function toggleChargeLimit(): Promise<void> {
		const cl = hardware?.chargeLimit;
		if (!cl) return;
		chargeLimitError = null;
		try {
			await cl.set(!cl.enabled, cl.enabled ? 100 : 80);
		} catch (err) {
			chargeLimitError =
				err instanceof Error ? err.message : 'Unable to change battery charge limit';
		}
	}

	// Refresh charge history & hardware status lazily whenever panel becomes active (0 background polling!)
	$effect(() => {
		if (!active) return;
		const bat = battery;
		const hw = hardware;
		if (!bat) return;
		untrack(() => {
			mountSeq++;
			void bat.refreshHistory?.();
			void hw?.refresh?.();
		});
	});

	const pct = $derived(Math.round(battery?.percent ?? 0));
	const isLow = $derived(
		Boolean(battery?.present && !battery.charging && !battery.pluggedIn && pct <= 20 && pct > 10)
	);
	const isCritical = $derived(
		Boolean(battery?.present && !battery.charging && !battery.pluggedIn && pct <= 10)
	);

	const statusTitle = $derived.by(() => {
		if (!battery) return 'Unavailable';
		if (!battery.present) return 'AC Power';
		if (battery.charging) return 'Charging';
		if (battery.pluggedIn) return pct >= 95 ? 'Fully Charged' : 'Plugged In';
		return 'Discharging';
	});

	const remainingSec = $derived(
		battery ? (battery.charging ? battery.timeToFullSec : battery.timeToEmptySec) : null
	);

	const remainingText = $derived(
		battery ? formatRemainingTime(remainingSec, battery.charging) : ''
	);

	const estimatedClockTime = $derived.by(() => {
		if (!battery || !remainingSec || remainingSec < 60) return '';
		const target = new Date(Date.now() + remainingSec * 1000);
		const hhmm = target.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
		return battery.charging ? `Full around ${hhmm}` : `Until ~${hhmm}`;
	});

	const powerLabel = $derived.by(() => {
		if (!battery) return '';
		if (battery.powerWatts >= 0.2) {
			return battery.charging
				? `+${battery.powerWatts.toFixed(1)} W charging`
				: `${battery.powerWatts.toFixed(1)} W draw`;
		}
		return battery.pluggedIn ? 'On AC power' : 'Idle power';
	});

	const gaugeColor = $derived<[number, number, number]>(
		battery?.charging
			? [0.56, 0.82, 0.96]
			: isCritical
				? [0.92, 0.25, 0.3]
				: isLow
					? [0.86, 0.63, 0.11]
					: [0.73, 0.82, 0.90]
	);

	const historyData = $derived(toBatteryHistoryChartData(battery?.history ?? []));

	const profileOptions = $derived<Array<SegmentOption<PowerProfileId>>>(
		(hardware?.powerProfiles?.available ?? []).map((id) => ({
			id,
			label: formatProfileLabel(id),
			icon: formatProfileIcon(id)
		}))
	);

	const hwSensors = $derived(hardware?.telemetry ?? []);

	// Extra hardware controls (excluding profile & charge-limit which already have dedicated controls)
	const extraHardwareControls = $derived(
		(hardware?.controls ?? []).filter(
			(c) => c.id !== 'z13-power-profile' && c.id !== 'z13-charge-limit'
		)
	);

	const detailsSummary = $derived.by(() => {
		const bits: string[] = [];
		if (battery?.healthPercent !== null && battery?.healthPercent !== undefined) {
			bits.push(`${Math.round(battery.healthPercent)}% health`);
		}
		if (hwSensors.length > 0) {
			bits.push(`${hwSensors[0].label} ${hwSensors[0].value}${hwSensors[0].unit}`);
		}
		if ((battery?.peripherals.length ?? 0) > 0) {
			bits.push(`${battery!.peripherals.length} device${battery!.peripherals.length === 1 ? '' : 's'}`);
		}
		if (bits.length === 0) bits.push('Charge history & diagnostics');
		else bits.push('History');
		return bits.join(' · ');
	});
</script>

<box
	class="bat-panel bat-panel-{presentation}"
	orientation="vertical"
	spacing={10}
	width-request={presentation === 'popover' ? 316 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation === 'subpage' || presentation === 'tab'}
	accessible-role="region"
	aria-label="Battery and Power"
>
	{#if page === 'details' && battery}
		<!-- PAGE 2: POWER HISTORY, BATTERY DIAGNOSTICS & HARDWARE CONTROLS -->
		<PopoverHeader
			title="Power & Hardware"
			subtitle={hardware?.deviceName || `${pct}% · ${statusTitle}`}
			icon="monitoring"
			showBack={true}
			onback={() => (page = 'main')}
		/>

		<scrolledwindow
			vexpand={presentation !== 'popover'}
			min-content-height={presentation === 'subpage' ? 250 : undefined}
			max-content-height={presentation === 'subpage' ? 420 : presentation === 'popover' ? 420 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={8} valign="start">
				{#if battery.present}
					<BatteryHistoryChart
						samples={historyData.samples}
						rangeStart={historyData.rangeStart}
						rangeEnd={historyData.rangeEnd}
					/>

					{#if battery.healthPercent !== null || battery.cycleCount !== null}
						<box class="shell-card" orientation="vertical" spacing={7}>
							{#if battery.healthPercent !== null}
								<centerbox>
									<box type="start" spacing={7} valign="center">
										<MatIcon name="favorite" size={14} class="shell-primary-icon" />
										<label class="shell-muted">Battery Health</label>
									</box>
									<label type="end" class="shell-badge accent shell-num">
										{Math.round(battery.healthPercent)}%
									</label>
								</centerbox>
							{/if}
							{#if battery.cycleCount !== null}
								<centerbox>
									<box type="start" spacing={7} valign="center">
										<MatIcon name="autorenew" size={14} class="shell-primary-icon" />
										<label class="shell-muted">Charge Cycles</label>
									</box>
									<label type="end" class="shell-num">{battery.cycleCount}</label>
								</centerbox>
							{/if}
						</box>
					{/if}

					{#if battery.sleepInhibitors.length > 0}
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="shell-section-label">SLEEP INHIBITORS ({battery.sleepInhibitors.length})</label>
							<box class="shell-card compact" orientation="vertical" spacing={5}>
								{#each battery.sleepInhibitors.slice(0, 4) as inh (`${inh.app}:${inh.what}`)}
									<centerbox class="bat-inhibitor-row">
										<box type="start" spacing={7} valign="center">
											<MatIcon name="coffee" size={14} class="shell-warn-icon" />
											<box orientation="vertical" spacing={0}>
												<label xalign={0} ellipsize="end" max-width-chars={20}>{inh.app}</label>
												{#if inh.reason}
													<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={24}>{inh.reason}</label>
												{/if}
											</box>
										</box>
										<label type="end" class="shell-badge">{inh.what}</label>
									</centerbox>
								{/each}
							</box>
						</box>
					{/if}

					{#if battery.energyCulprits.length > 0}
						<box orientation="vertical" spacing={5}>
							<label xalign={0} class="shell-section-label">TOP ENERGY APPS</label>
							<box class="shell-card compact" orientation="vertical" spacing={5}>
								{#each battery.energyCulprits.slice(0, 4) as app (app.pid)}
									<centerbox>
										<box type="start" spacing={7} valign="center">
											<MatIcon name="bolt" size={14} class="shell-warn-icon" />
											<label class="shell-muted" ellipsize="end" max-width-chars={20}>{app.name}</label>
										</box>
										<label type="end" class="shell-pop-sub shell-num">{app.cpuPercent.toFixed(1)}% CPU</label>
									</centerbox>
								{/each}
							</box>
						</box>
					{/if}
				{/if}

				{#if hwSensors.length > 0}
					<box orientation="vertical" spacing={5}>
						<label xalign={0} class="shell-section-label">THERMALS & FANS</label>
						<box class="shell-card compact" spacing={6} homogeneous>
							{#each hwSensors.slice(0, 3) as sensor (sensor.id)}
								<box
									class="bat-sensor-cell"
									class:warn={sensor.severity === 'warn'}
									class:danger={sensor.severity === 'danger'}
									orientation="vertical"
									spacing={2}
									halign="fill"
								>
									<box spacing={4} valign="center">
										<MatIcon
											name={sensor.icon || 'memory'}
											size={13}
											class={sensor.severity === 'danger'
												? 'shell-danger-icon'
												: sensor.severity === 'warn'
													? 'shell-warn-icon'
													: 'shell-primary-icon'}
										/>
										<label class="shell-pop-sub">{sensor.label}</label>
									</box>
									<label xalign={0} class="shell-num">{sensor.value}{sensor.unit}</label>
								</box>
							{/each}
						</box>
					</box>
				{/if}

				{#if hardware && (hardware.chargeLimit?.supported || extraHardwareControls.length > 0)}
					<box orientation="vertical" spacing={5}>
						<label xalign={0} class="shell-section-label">HARDWARE CONTROLS</label>
						<box class="shell-card" orientation="vertical" spacing={8}>
							{#if hardware.chargeLimit?.supported}
								{@const cl = hardware.chargeLimit}
								<centerbox>
									<box type="start" spacing={7} valign="center">
										<MatIcon name="battery_saver" size={15} class="shell-primary-icon" />
										<box orientation="vertical" spacing={0}>
											<label xalign={0}>Battery Charge Limit</label>
											<label xalign={0} class="shell-pop-sub">Preserve battery longevity</label>
										</box>
									</box>
									<button
										type="end"
										class="shell-chip sm"
										class:on={cl.enabled}
										focusable
										aria-pressed={cl.enabled}
										aria-label={cl.enabled ? 'Disable 80% battery charge limit' : 'Enable 80% battery charge limit'}
										onclick={() => void toggleChargeLimit()}
									>
										{cl.enabled ? `${cl.threshold}% Cap` : '100% Full'}
									</button>
								</centerbox>
								{#if chargeLimitError}
									<box class="bat-warn-note" spacing={6} valign="center" accessible-role="alert">
										<MatIcon name="warning" size={14} class="shell-warn-icon" />
										<label xalign={0} hexpand wrap class="shell-pop-sub">{chargeLimitError}</label>
										<button
											class="shell-icon-btn sm"
											focusable
											aria-label="Dismiss charge limit error"
											onclick={() => (chargeLimitError = null)}
										>
											<MatIcon name="close" size={13} />
										</button>
									</box>
								{/if}
							{/if}

							{#each extraHardwareControls as ctrl (ctrl.id)}
								{#if ctrl.kind === 'toggle'}
									<centerbox>
										<box type="start" spacing={7} valign="center">
											<MatIcon
												name={ctrl.icon || 'tune'}
												size={15}
												class={ctrl.value ? 'shell-primary-icon' : 'shell-muted'}
											/>
											<box orientation="vertical" spacing={0}>
												<label xalign={0}>{ctrl.label}</label>
												{#if ctrl.description}
													<label xalign={0} class="shell-pop-sub">{ctrl.description}</label>
												{/if}
											</box>
										</box>
										<button
											type="end"
											class="shell-chip sm"
											class:on={ctrl.value}
											disabled={ctrl.disabled}
											focusable
											aria-pressed={ctrl.value}
											aria-label={`Toggle ${ctrl.label}`}
											onclick={() => void ctrl.onChange(!ctrl.value)}
										>
											{ctrl.value ? 'On' : 'Off'}
										</button>
									</centerbox>
								{/if}
							{/each}
						</box>
					</box>
				{/if}

				{#if battery.peripherals.length > 0}
					<box orientation="vertical" spacing={5}>
						<label xalign={0} class="shell-section-label">CONNECTED DEVICES</label>
						<box class="shell-card compact" orientation="vertical" spacing={6}>
							{#each battery.peripherals as dev (dev.id)}
								{@const lowDev = dev.percent <= 15 && !dev.charging}
								<centerbox>
									<box type="start" spacing={7} valign="center">
										<MatIcon
											name={dev.icon || 'devices'}
											size={14}
											class={lowDev ? 'shell-danger-icon' : 'shell-primary-icon'}
										/>
										<label class="shell-muted" ellipsize="end" max-width-chars={20}>{dev.name}</label>
									</box>
									<label type="end" class="shell-num" class:shell-danger-icon={lowDev}>
										{dev.charging ? '⚡ ' : ''}{Math.round(dev.percent)}%
									</label>
								</centerbox>
							{/each}
						</box>
					</box>
				{/if}
			</box>
		</scrolledwindow>
	{:else}
		<!-- PAGE 1: CLEAN, COMPACT BATTERY OVERVIEW -->
		{#if presentation !== 'popover'}
			<PopoverHeader
				title="Battery & Power"
				subtitle={battery?.present ? `${pct}% · ${statusTitle}` : statusTitle}
				icon="battery_full"
				showBack={Boolean(handleBack)}
				onback={handleBack}
			/>
		{/if}

		{#if !battery}
			<box class="shell-card" orientation="vertical" spacing={6} halign="center" margin={14}>
				<MatIcon name="battery_unknown" size={24} class="shell-muted" />
				<label class="shell-pop-sub">No battery provider connected</label>
			</box>
		{:else}
			{#if battery.present}
				<box class="shell-card" spacing={14} valign="center">
					<RadialGauge
						value={pct}
						label={battery.charging ? 'CHG' : 'BAT'}
						size={82}
						color={gaugeColor}
						triggerKey={mountSeq}
					/>
					<box orientation="vertical" spacing={3} hexpand valign="center">
						<label xalign={0} class="shell-pop-title">{statusTitle}</label>
						{#if remainingText}
							<label xalign={0} class="shell-accent-text shell-num">{remainingText}</label>
						{/if}
						{#if estimatedClockTime}
							<label xalign={0} class="shell-pop-sub shell-num">{estimatedClockTime}</label>
						{/if}
						<label xalign={0} class="shell-pop-sub shell-num">{powerLabel}</label>
					</box>
				</box>
			{/if}

			<!-- Instant Optimistic Power Profile Switcher -->
			{#if hardware?.powerProfiles && profileOptions.length > 0}
				{@const profs = hardware.powerProfiles}
				<box orientation="vertical" spacing={6}>
					<label xalign={0} class="shell-section-label">POWER PROFILE</label>
					<SegmentedControl
						label="System power profile"
						options={profileOptions}
						value={profs.active}
						onchange={(id: PowerProfileId) => void profs.set(id)}
					/>

					{#if profs.performanceDegraded}
						<box class="bat-warn-note" spacing={7} valign="center" accessible-role="status">
							<MatIcon name="warning" size={14} class="shell-warn-icon" />
							<label xalign={0} hexpand wrap class="shell-pop-sub">
								{formatDegradedReason(profs.performanceDegraded)}
							</label>
						</box>
					{/if}

					{#if profs.activeHolds.length > 0}
						<box class="shell-card compact" orientation="vertical" spacing={4} accessible-role="status">
							{#each profs.activeHolds.slice(0, 3) as hold (`${hold.appId}:${hold.profile}:${hold.reason}`)}
								<box spacing={6} valign="center">
									<MatIcon name="lock" size={13} class="shell-primary-icon" />
									<label xalign={0} hexpand wrap class="shell-pop-sub">
										{hold.appId || 'System'} holding {formatProfileLabel(hold.profile)}{hold.reason ? ` — ${hold.reason}` : ''}
									</label>
								</box>
							{/each}
						</box>
					{/if}
				</box>
			{/if}

			<!-- Quick 1-row Charge Limit Toggle (when supported) -->
			{#if hardware?.chargeLimit?.supported}
				{@const cl = hardware.chargeLimit}
				<box class="shell-card compact" orientation="vertical" spacing={6}>
					<box spacing={8} valign="center">
						<box
							class="cc-device-avatar"
							class:on={cl.enabled}
							width-request={28}
							height-request={28}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<MatIcon name="battery_saver" size={15} center class={cl.enabled ? '' : 'shell-muted'} />
						</box>
						<label xalign={0} hexpand>Charge Limit</label>
						<button
							class="shell-chip sm"
							class:on={cl.enabled}
							focusable
							aria-pressed={cl.enabled}
							aria-label={cl.enabled ? 'Disable 80% battery charge limit' : 'Enable 80% battery charge limit'}
							tooltip="Toggle 80% longevity cap vs 100% full charge"
							onclick={() => void toggleChargeLimit()}
						>
							{cl.enabled ? `${cl.threshold}% Cap` : '100% Full'}
						</button>
					</box>
					{#if chargeLimitError}
						<box class="bat-warn-note" spacing={6} valign="center" accessible-role="alert">
							<MatIcon name="warning" size={14} class="shell-warn-icon" />
							<label xalign={0} hexpand wrap class="shell-pop-sub">{chargeLimitError}</label>
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Dismiss charge limit error"
								onclick={() => (chargeLimitError = null)}
							>
								<MatIcon name="close" size={13} />
							</button>
						</box>
					{/if}
				</box>
			{/if}

			<!-- Progressive Disclosure Entry to Page 2 (History, Health, Thermals & Firmware Controls) -->
			<button
				class="bat-details-nav"
				hexpand
				focusable
				aria-label={`Open Power and Hardware details: ${detailsSummary}`}
				tooltip="View charge history chart, battery health, thermals & hardware controls"
				onclick={() => {
					page = 'details';
					void battery.refreshEnergyCulprits?.();
				}}
			>
				<box spacing={9} hexpand valign="center">
					<box
						class="cc-device-avatar"
						width-request={28}
						height-request={28}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon name="monitoring" size={15} center class="shell-primary-icon" />
					</box>
					<box orientation="vertical" spacing={0} hexpand valign="center">
						<label xalign={0}>Power & Hardware</label>
						<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end">
							{detailsSummary}
						</label>
					</box>
					<MatIcon name="chevron_right" size={16} class="shell-muted" />
				</box>
			</button>
		{/if}
	{/if}
</box>
