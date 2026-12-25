<script lang="ts">
	/**
	 * Flagship Battery & Power Panel (`src/modules/battery/BatteryPanel.svelte`).
	 *
	 * - Page 1 (Main): Hero Battery Card, Power Profile Segmented Control, Battery Care,
	 *   Connected Devices, and entry to Page 2 ("Power & Hardware").
	 * - Page 2 (Details Subpage): Live UPower BatteryHistoryChart, Battery Health / Cycles,
	 *   Sleep Inhibitors, Top Energy Apps, Hardware Telemetry, and Firmware Controls.
	 */
	import { untrack } from 'svelte';
	import { scaleDuration } from '#ui/motion';
	import type { BatteryContract, PowerProfileId } from './deps.types.ts';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		batteryLevelIcon,
		createHardwareBusClient,
		EmptyState,
		MatIcon,
		PanelShell,
		SegmentedControl,
		StatusBanner,
		useCapability,
		useConfigRev,
		useDeferredReady,
		type HardwareBusClient,
		type SegmentOption
	} from '#ui';
	import BatteryHistoryChart from './BatteryHistoryChart.svelte';
	import {
		formatProfileIcon,
		formatProfileLabel,
		formatRemainingTime,
		getBatteryContext,
		resolveBatteryThresholds,
		toBatteryHistoryChartData,
		type BatteryConfig
	} from './index.ts';

	let {
		ctx,
		host,
		config,
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		onClose,
		onclose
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
	const cfgRev = useConfigRev(() => resolvedCtx);
	const thresholds = $derived.by(() => {
		void cfgRev.value;
		return resolveBatteryThresholds(config, resolvedCtx?.config);
	});
	const batteryCap = useCapability<BatteryContract>(() => resolvedCtx, () => host, 'battery');
	const battery = $derived(batteryCap.value);
	let hardware = $state.raw<HardwareBusClient | null>(null);
	$effect(() => {
		const client = createHardwareBusClient(resolvedCtx);
		hardware = client;
		return () => {
			client.dispose();
			if (hardware === client) hardware = null;
		};
	});
	const handleBack = $derived(onBack ?? onback);

	let page = $state<'main' | 'details'>('main');
	let chargeLimitError = $state<string | null>(null);
	const detailsReady = useDeferredReady(() => page === 'details', 16);
	const isDetails = $derived(page === 'details' && Boolean(battery));

	function formatDegradedReason(reason: string): string {
		const norm = reason.trim().toLowerCase();
		if (norm === 'lap-detected') return 'Performance reduced: Lap detected';
		if (norm === 'high-operating-temperature') return 'Performance reduced: High operating temperature';
		return `Performance degraded: ${reason}`;
	}

	async function setChargeLimit(enabled: boolean, threshold?: number): Promise<void> {
		const cl = hardware?.chargeLimit;
		if (!cl) return;
		chargeLimitError = null;
		try {
			await cl.set(enabled, threshold ?? (enabled ? (cl.threshold < 100 ? cl.threshold : 80) : 100));
		} catch (err) {
			chargeLimitError =
				err instanceof Error ? err.message : 'Unable to change battery charge limit';
		}
	}

	// Refresh charge history & hardware status lazily whenever panel becomes active (0 background polling!)
	$effect(() => {
		if (!active) {
			untrack(() => {
				page = 'main';
				chargeLimitError = null;
			});
			return;
		}
		const bat = battery;
		const hw = hardware;
		if (!bat) return;
		untrack(() => {
			void bat.refreshHistory?.();
			void hw?.refresh?.();
		});
	});

	const pct = $derived(Math.max(0, Math.min(100, Math.round(battery?.percent ?? 0))));
	const isLow = $derived(
		Boolean(
			battery?.present &&
				!battery.charging &&
				!battery.pluggedIn &&
				pct <= thresholds.lowThreshold &&
				pct > thresholds.criticalThreshold
		)
	);
	const isCritical = $derived(
		Boolean(
			battery?.present &&
				!battery.charging &&
				!battery.pluggedIn &&
				pct <= thresholds.criticalThreshold
		)
	);
	const isFull = $derived(Boolean(battery?.present && !battery.charging && battery.pluggedIn && pct >= 95));

	const statusTitle = $derived.by(() => {
		if (!battery) return 'Unavailable';
		if (!battery.present) return 'AC Power';
		if (battery.charging) return 'Charging';
		if (battery.pluggedIn) return pct >= 95 ? 'Full' : 'Plugged In';
		return 'Discharging';
	});

	const heroIcon = $derived(
		battery?.present ? batteryLevelIcon(pct, battery.charging) : 'power'
	);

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
		return battery.charging ? `Full ~${hhmm}` : `Until ~${hhmm}`;
	});

	const wattageText = $derived.by(() => {
		if (!battery) return '';
		if (battery.powerWatts >= 0.2) {
			return battery.charging
				? `+${battery.powerWatts.toFixed(1)} W`
				: `${battery.powerWatts.toFixed(1)} W`;
		}
		return battery.pluggedIn ? 'AC' : 'Idle';
	});

	const historyData = $derived(toBatteryHistoryChartData(battery?.history ?? []));

	const profileOptions = $derived<Array<SegmentOption<PowerProfileId>>>(
		(hardware?.powerProfiles?.available ?? []).map((id) => ({
			id,
			label: formatProfileLabel(id),
			icon: formatProfileIcon(id)
		}))
	);

	const hwSensors = $derived(hardware?.telemetry ?? []);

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
			bits.push(`${hwSensors[0].label} ${hwSensors[0].value}${hwSensors[0].unit ?? ''}`);
		}
		if (bits.length === 0) bits.push('Charge history & diagnostics');
		else bits.push('History');
		return bits.join(' · ');
	});

	const hasDetailsContent = $derived(
		Boolean(
			(battery?.present &&
				(historyData.samples.length > 1 ||
					battery.healthPercent !== null ||
					battery.cycleCount !== null ||
					battery.sleepInhibitors.length > 0 ||
					battery.energyCulprits.length > 0)) ||
				hwSensors.length > 0 ||
				extraHardwareControls.length > 0
		)
	);
</script>

<PanelShell
	title={isDetails ? 'Power & Hardware' : 'Battery & Power'}
	subtitle={isDetails
		? hardware?.deviceName || `${pct}% · ${statusTitle}`
		: battery?.present
			? `${pct}% · ${statusTitle}`
			: statusTitle}
	icon={isDetails ? 'monitoring' : 'battery_full'}
	{presentation}
	showHeader={isDetails || presentation !== 'popover'}
	showBack={isDetails ? true : Boolean(handleBack)}
	width={328}
	spacing={10}
	scrollable={isDetails}
	scrollVexpand={presentation !== 'popover'}
	minBodyHeight={presentation === 'subpage' ? 250 : undefined}
	maxBodyHeight={420}
	class={`bat-panel bat-panel-${presentation}`}
	ariaLabel="Battery and Power"
	onBack={isDetails ? () => (page = 'main') : handleBack}
	{onClose}
	{onclose}
>
	{#if isDetails && battery}
		<box orientation="vertical" spacing={8} valign="start">
			{#if detailsReady.ready}
				{#if !hasDetailsContent}
					<EmptyState
						class="shell-card"
						icon="monitoring"
						iconSize={22}
						title="No detailed power telemetry available yet"
						margin={14}
					/>
				{/if}
				{#if battery.present}
					<BatteryHistoryChart
						samples={historyData.samples}
						rangeStart={historyData.rangeStart}
						rangeEnd={historyData.rangeEnd}
						lowThreshold={thresholds.lowThreshold}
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
								{#each battery.sleepInhibitors.slice(0, 4) as inh, i (`${inh.app}:${inh.what}:${inh.pid ?? i}`)}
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
									<label xalign={0} class="shell-num">{sensor.value}{sensor.unit ?? ''}</label>
								</box>
							{/each}
						</box>
					</box>
				{/if}

				{#if extraHardwareControls.length > 0}
					<box orientation="vertical" spacing={5}>
						<label xalign={0} class="shell-section-label">HARDWARE CONTROLS</label>
						<box class="shell-card" orientation="vertical" spacing={8}>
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
										<switch
											type="end"
											active={ctrl.value}
											sensitive={!ctrl.disabled}
											valign="center"
											aria-label={`Toggle ${ctrl.label}`}
											onstate-set={(_w: any, next: boolean) => {
												if (next !== ctrl.value) void ctrl.onChange(next);
												return false;
											}}
										/>
									</centerbox>
								{/if}
							{/each}
						</box>
					</box>
				{/if}
			{/if}
		</box>
	{:else if !battery}
		<EmptyState
			class="shell-card"
			icon="battery_unknown"
			iconSize={24}
			title="No battery provider connected"
			margin={14}
		/>
	{:else}
		<!-- 1. HERO BATTERY CARD -->
		{#if battery.present}
			<box
				class="bat-hero-card"
				class:charging={battery.charging || isFull}
				class:warn={isLow}
				class:danger={isCritical}
				orientation="vertical"
				spacing={10}
			>
				<centerbox>
					<box type="start" spacing={4} valign="end">
						<label class="bat-hero-pct shell-num">{pct}</label>
						<label class="bat-hero-unit shell-num">%</label>
					</box>
					<box
						type="end"
						class="bat-status-chip"
						class:charging={battery.charging || isFull}
						class:healthy={!isLow && !isCritical}
						class:warn={isLow}
						class:danger={isCritical}
						spacing={5}
						valign="center"
					>
						<MatIcon name={heroIcon} size={14} />
						<label>{statusTitle}</label>
					</box>
				</centerbox>

				<progressbar
					class="shell-progress bat-hero-bar"
					class:charging={battery.charging || isFull}
					class:healthy={!isLow && !isCritical}
					class:warn={isLow}
					class:danger={isCritical}
					fraction={pct / 100}
					hexpand
					aria-label={`Battery charge ${pct}%`}
				/>

				<centerbox class="bat-telemetry-strip">
					<box type="start" spacing={5} valign="center">
						<MatIcon
							name={battery.charging ? 'bolt' : 'schedule'}
							size={13}
							class={battery.charging ? 'shell-good-icon' : 'shell-muted'}
						/>
						<label class="bat-telemetry-pill shell-num" ellipsize="end">
							{remainingText || (estimatedClockTime || (battery.pluggedIn ? 'Connected to AC' : 'Estimating…'))}
						</label>
					</box>
					<box type="end" spacing={5} valign="center">
						<MatIcon name="electric_bolt" size={13} class="shell-primary-icon" />
						<label class="bat-telemetry-pill shell-num">{wattageText}</label>
					</box>
				</centerbox>
			</box>
		{:else}
			<box class="bat-hero-card" spacing={10} valign="center">
				<box
					class="cc-device-avatar on"
					width-request={34}
					height-request={34}
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
				>
					<MatIcon name="power" size={18} center />
				</box>
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title">AC Power</label>
					<label xalign={0} class="shell-pop-sub">No internal battery detected</label>
				</box>
			</box>
		{/if}

		<!-- 2. POWER PROFILE SEGMENTED CONTROL -->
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
					<StatusBanner
						class="bat-warn-note"
						tone="warn"
						message={formatDegradedReason(profs.performanceDegraded)}
					/>
				{/if}

				{#if profs.activeHolds.length > 0}
					<box class="shell-card compact" orientation="vertical" spacing={4} accessible-role="status">
						{#each profs.activeHolds.slice(0, 3) as hold, i (`${hold.appId}:${hold.profile}:${hold.reason}:${i}`)}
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

		<!-- 3. BATTERY CARE / CONSERVATION QUICK CARD -->
		{#if hardware?.chargeLimit?.supported}
			{@const cl = hardware.chargeLimit}
			{@const capThresholds = (cl.availableThresholds ?? []).filter((t) => t < 100)}
			<box class="shell-card bat-care-card" orientation="vertical" spacing={0}>
				<centerbox>
					<box type="start" spacing={9} valign="center">
						<box
							class="cc-device-avatar"
							class:on={cl.enabled}
							width-request={30}
							height-request={30}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							<MatIcon name="battery_saver" size={15} center class={cl.enabled ? '' : 'shell-muted'} />
						</box>
						<box orientation="vertical" spacing={0} valign="center">
							<label xalign={0}>Battery Care</label>
							<label xalign={0} class="shell-pop-sub shell-num">
								{cl.enabled ? `Charge capped at ${cl.threshold}%` : 'Charging to 100%'}
							</label>
						</box>
					</box>
					<switch
						type="end"
						active={cl.enabled}
						valign="center"
						aria-label={cl.enabled ? `Disable ${cl.threshold}% battery charge limit` : 'Enable battery charge limit'}
						tooltip="Limit maximum charge to extend battery longevity"
						onstate-set={(_w: any, next: boolean) => {
							if (next !== cl.enabled) void setChargeLimit(next);
							return false;
						}}
					/>
				</centerbox>

				{#if capThresholds.length > 1}
					<revealer
						reveal-child={cl.enabled}
						transition-type="slide-down"
						transition-duration={scaleDuration(160)}
					>
						<box class="bat-care-thresholds" spacing={6} homogeneous>
							{#each capThresholds as thresh (thresh)}
								{@const isCur = cl.enabled && cl.threshold === thresh}
								<button
									class="shell-chip sm"
									class:on={isCur}
									focusable
									aria-pressed={isCur}
									aria-label={`Set charge limit to ${thresh}%`}
									onclick={() => void setChargeLimit(true, thresh)}
								>
									{thresh}% Cap
								</button>
							{/each}
						</box>
					</revealer>
				{/if}

				{#if chargeLimitError}
					<box margin-top={6}>
						<StatusBanner
							class="bat-warn-note"
							tone="warn"
							message={chargeLimitError}
							dismissLabel="Dismiss charge limit error"
							ondismiss={() => (chargeLimitError = null)}
						/>
					</box>
				{/if}
			</box>
		{/if}

		<!-- 4. CONNECTED PERIPHERAL DEVICES -->
		{#if battery.peripherals.length > 0}
			<box orientation="vertical" spacing={6}>
				<label xalign={0} class="shell-section-label">
					CONNECTED DEVICES ({battery.peripherals.length})
				</label>
				<box class="shell-card compact" orientation="vertical" spacing={5}>
					{#each battery.peripherals as dev (dev.id)}
						{@const devPct = Math.max(0, Math.min(100, Math.round(dev.percent)))}
						{@const lowDev = devPct <= 15 && !dev.charging}
						<box class="bat-peripheral-row" orientation="vertical" spacing={5}>
							<centerbox>
								<box type="start" spacing={8} valign="center">
									<box
										class="cc-device-avatar"
										class:on={Boolean(dev.charging)}
										width-request={26}
										height-request={26}
										hexpand={false}
										vexpand={false}
										halign="center"
										valign="center"
									>
										<MatIcon
											name={dev.icon || 'devices'}
											size={14}
											center
											class={lowDev ? 'shell-danger-icon' : dev.charging ? '' : 'shell-primary-icon'}
										/>
									</box>
									<label xalign={0} ellipsize="end" max-width-chars={19}>{dev.name}</label>
								</box>
								<box type="end" spacing={4} valign="center">
									{#if dev.charging}
										<MatIcon name="bolt" size={13} class="shell-good-icon" />
									{/if}
									<label class="shell-num shell-pop-sub" class:shell-danger-icon={lowDev}>
										{devPct}%
									</label>
								</box>
							</centerbox>
							<progressbar
								class="shell-progress bat-mini-bar"
								class:charging={Boolean(dev.charging)}
								class:danger={lowDev}
								fraction={devPct / 100}
								hexpand
								aria-label={`${dev.name} battery ${devPct}%`}
							/>
						</box>
					{/each}
				</box>
			</box>
		{/if}

		<!-- 5. PROGRESSIVE DISCLOSURE ENTRY TO PAGE 2 -->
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
</PanelShell>
