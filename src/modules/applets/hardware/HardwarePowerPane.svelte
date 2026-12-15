<script lang="ts">
	import type { ModuleContext } from '#host/types';
	import {
		createRetainedList,
		createRetainedValue,
		MatIcon,
		SegmentedControl,
		type RetainedListStore,
		type RetainedValueStore
	} from '#ui';
	import type {
		BatteryTelemetryContract,
		ChargeLimitPayload,
		HardwareSensor,
		PowerProfilesPayload,
		TelemetryPayload
	} from './deps.types.ts';
	import {
		formatHardwareProfileIcon,
		formatHardwareProfileLabel,
		formatHardwareSensorReading,
		getHardwareContext,
		resolveHardwareCapThresholds,
		type HardwarePillConfig
	} from './index.ts';

	let {
		ctx: propCtx
	}: {
		ctx?: ModuleContext<HardwarePillConfig> | null;
		presentation?: string;
	} = $props();

	const resolvedCtx = $derived(propCtx ?? getHardwareContext());
	const battery = $derived(resolvedCtx?.useOptional<BatteryTelemetryContract>('battery'));

	interface PaneStores {
		pp: RetainedValueStore<PowerProfilesPayload>;
		tel: RetainedListStore<TelemetryPayload>;
		cl: RetainedValueStore<ChargeLimitPayload>;
	}

	let stores = $state.raw<PaneStores | null>(null);
	$effect(() => {
		const targetCtx = resolvedCtx;
		const pp = createRetainedValue<PowerProfilesPayload>(targetCtx, 'hardware:power-profiles', {
			deviceName: 'Linux',
			active: 'balanced',
			available: [],
			performanceDegraded: null,
			activeHolds: []
		});
		const tel = createRetainedList<TelemetryPayload>(targetCtx, 'hardware:telemetry');
		const cl = createRetainedValue<ChargeLimitPayload>(targetCtx, 'hardware:charge-limit', {
			supported: false,
			enabled: false,
			threshold: 80,
			availableThresholds: []
		});
		const next: PaneStores = { pp, tel, cl };
		stores = next;
		return () => {
			pp.dispose();
			tel.dispose();
			cl.dispose();
			if (stores === next) stores = null;
		};
	});

	const availableProfiles = $derived(stores?.pp.value.available ?? []);
	const activeProfile = $derived(stores?.pp.value.active ?? 'balanced');
	const degradedReason = $derived(stores?.pp.value.performanceDegraded ?? null);
	const activeHolds = $derived(stores?.pp.value.activeHolds ?? []);
	const deviceName = $derived(stores?.pp.value.deviceName || 'Hardware');
	const telemetry = $derived<HardwareSensor[]>(
		(stores?.tel.items ?? []).flatMap((entry) =>
			Array.isArray(entry?.sensors) ? entry.sensors.filter((s) => Boolean(s && s.label)) : []
		)
	);
	const chargeLimit = $derived<ChargeLimitPayload>(
		stores?.cl.value ?? {
			supported: false,
			enabled: false,
			threshold: 80,
			availableThresholds: []
		}
	);
	const capInfo = $derived(
		resolveHardwareCapThresholds(
			chargeLimit.availableThresholds && chargeLimit.availableThresholds.length > 0
				? chargeLimit.availableThresholds
				: [60, 80, 90, 100]
		)
	);

	const batPercent = $derived(Math.max(0, Math.min(100, Math.round(battery?.percent ?? 0))));
	const batCharging = $derived(Boolean(battery?.charging));
	const batWattsRaw = $derived(battery?.powerWatts ?? battery?.watts);
	const batWatts = $derived(
		typeof batWattsRaw === 'number' && Number.isFinite(batWattsRaw) && batWattsRaw > 0.05
			? `${batCharging ? '+' : ''}${batWattsRaw.toFixed(1)} W`
			: ''
	);
	const batTimeText = $derived.by(() => {
		const sec = batCharging ? battery?.timeToFullSec : battery?.timeToEmptySec;
		if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return '';
		const mins = Math.round(sec / 60);
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		const span = h > 0 ? `${h}h ${m}m` : `${m}m`;
		return batCharging ? `${span} until full` : `${span} remaining`;
	});

	const hasAnyContent = $derived(
		Boolean(battery?.present) ||
			availableProfiles.length > 0 ||
			Boolean(chargeLimit.supported) ||
			telemetry.length > 0
	);

	function formatDegradedReason(reason: string): string {
		const norm = reason.trim().toLowerCase();
		if (norm === 'lap-detected') return 'Performance reduced: Lap detected';
		if (norm === 'high-operating-temperature')
			return 'Performance reduced: High operating temperature';
		return `Performance degraded: ${reason}`;
	}

	function setProfile(profile: string): void {
		resolvedCtx?.emit('hardware:set-power-profile', { profile });
		resolvedCtx?.emit('toast', {
			id: 'power-profile',
			kind: 'feedback',
			level: 'info',
			icon: formatHardwareProfileIcon(profile),
			title: 'Power Profile',
			body: formatHardwareProfileLabel(profile),
			durationMs: 2000
		});
	}

	function setChargeLimit(enabled: boolean, threshold?: number): void {
		const nextThreshold = threshold ?? chargeLimit.threshold ?? capInfo.defaultCap;
		resolvedCtx?.emit('hardware:set-charge-limit', {
			enabled,
			threshold: nextThreshold
		});
		resolvedCtx?.emit('toast', {
			id: 'charge-limit',
			kind: 'feedback',
			level: 'success',
			icon: 'battery_saver',
			title: enabled ? `Charge Limit: ${nextThreshold}%` : 'Charge Limit Off',
			body: enabled ? 'Extending battery lifespan' : 'Charging to 100%',
			durationMs: 2200
		});
	}

	function refreshSensors(): void {
		resolvedCtx?.emit('hardware:refresh', {});
	}
</script>

<box orientation="vertical" spacing={14} hexpand>
	{#if !hasAnyContent}
		<adw-statuspage
			class="compact"
			icon-name="applications-system-symbolic"
			title="No Power or Telemetry Controls Detected"
			description="Enable a hardware or battery provider to manage power profiles, battery care, and sensors."
		/>
	{:else}
		<!-- Live Battery Hero Card -->
		{#if battery?.present}
			<box class="hero-metric-card" orientation="vertical" spacing={12} hexpand>
				<box spacing={12} valign="center" hexpand>
					<box
						class="m3-pref-icon-well"
						width-request={44}
						height-request={44}
						hexpand={false}
						vexpand={false}
						valign="center"
						halign="center"
					>
						<MatIcon
							name={batCharging
								? 'battery_charging_full'
								: batPercent <= 20
									? 'battery_alert'
									: 'battery_full'}
							size={22}
							class={batPercent <= 20 && !batCharging ? 'shell-danger-icon' : 'shell-primary-icon'}
							center
						/>
					</box>
					<box orientation="vertical" spacing={2} hexpand valign="center">
						<box spacing={8} valign="baseline">
							<label class="hero-metric-value shell-num" label={`${batPercent}%`} xalign={0} />
							<label
								class="m3-source-pill"
								label={batCharging ? 'Charging' : battery.pluggedIn ? 'Plugged In' : 'On Battery'}
								valign="center"
							/>
							{#if batWatts}
								<label class="m3-source-pill shell-num" label={batWatts} valign="center" />
							{/if}
						</box>
						<label
							class="hero-metric-sub"
							xalign={0}
							label={[
								batTimeText,
								typeof battery.healthPercent === 'number' && battery.healthPercent > 0
									? `Health ${Math.round(battery.healthPercent)}%`
									: '',
								typeof battery.cycleCount === 'number' && battery.cycleCount >= 0
									? `${battery.cycleCount} cycles`
									: ''
							]
								.filter(Boolean)
								.join(' · ') || 'Battery telemetry active'}
						/>
					</box>
				</box>
				<progressbar class="hero-metric-bar" fraction={batPercent / 100} hexpand />
			</box>
		{/if}

		<!-- Power Profile & Battery Care Card -->
		{#if availableProfiles.length > 0 || chargeLimit.supported || telemetry.length > 0}
			<box class="kb-card-list" orientation="vertical" spacing={8} hexpand>
				{#if availableProfiles.length > 0}
					<box class="mod-grid-card" orientation="vertical" spacing={10} hexpand>
						<box spacing={10} valign="center" hexpand>
							<MatIcon
								name={formatHardwareProfileIcon(activeProfile)}
								size={18}
								class="shell-primary-icon"
							/>
							<box orientation="vertical" spacing={1} hexpand>
								<label class="mod-card-title" label="Power Profile" xalign={0} />
								<label
									class="mod-card-desc"
									label={`Active: ${formatHardwareProfileLabel(activeProfile)}`}
									xalign={0}
								/>
							</box>
						</box>
						<SegmentedControl
							label="Power Profile"
							options={availableProfiles.map((id) => ({
								id,
								label: formatHardwareProfileLabel(id),
								icon: formatHardwareProfileIcon(id)
							}))}
							value={activeProfile}
							onchange={(id: string) => setProfile(id)}
						/>

						{#if degradedReason}
							<box class="kb-clean-row" spacing={8} valign="center" accessible-role="status">
								<MatIcon name="warning" size={15} class="shell-warn-icon" />
								<label
									class="mod-card-desc"
									label={formatDegradedReason(degradedReason)}
									xalign={0}
									hexpand
									wrap
								/>
							</box>
						{/if}

						{#if activeHolds.length > 0}
							{#each activeHolds.slice(0, 3) as hold, idx (`${hold.appId}:${hold.profile}:${idx}`)}
								<box class="kb-clean-row" spacing={8} valign="center" accessible-role="status">
									<MatIcon name="lock" size={14} class="shell-primary-icon" />
									<label
										class="mod-card-desc"
										label={`${hold.appId || 'System'} holding ${formatHardwareProfileLabel(hold.profile)}${hold.reason ? ` — ${hold.reason}` : ''}`}
										xalign={0}
										hexpand
										wrap
									/>
								</box>
							{/each}
						{/if}
					</box>
				{/if}

				{#if chargeLimit.supported}
					{@const activeCap =
						chargeLimit.threshold &&
						chargeLimit.threshold < 100 &&
						capInfo.thresholds.includes(chargeLimit.threshold)
							? chargeLimit.threshold
							: capInfo.defaultCap}
					<box class="mod-grid-card" orientation="vertical" spacing={10} hexpand>
						<box spacing={10} valign="center" hexpand>
							<MatIcon name="battery_saver" size={18} class="shell-primary-icon" />
							<box orientation="vertical" spacing={1} hexpand>
								<label class="mod-card-title" label="Battery Care Limit" xalign={0} />
								<label
									class="mod-card-desc"
									label={chargeLimit.enabled
										? `Capping charge at ${chargeLimit.threshold ?? capInfo.defaultCap}% while plugged in`
										: 'Charging to 100% (enable to extend battery lifespan)'}
									xalign={0}
								/>
							</box>
							<switch
								active={Boolean(chargeLimit.enabled)}
								valign="center"
								focusable
								aria-label="Toggle battery charge limit"
								tooltip="Cap maximum battery charge while plugged in to preserve battery health"
								onstate-set={(_w: unknown, next: boolean) => {
									if (next !== Boolean(chargeLimit.enabled)) {
										setChargeLimit(
											next,
											next
												? chargeLimit.threshold && chargeLimit.threshold < 100
													? chargeLimit.threshold
													: capInfo.defaultCap
												: 100
										);
									}
									return false;
								}}
							/>
						</box>

						{#if chargeLimit.enabled && capInfo.thresholds.length > 1}
							<SegmentedControl
								label="Battery charge limit threshold"
								options={capInfo.thresholds.map((t) => ({
									id: String(t),
									label: `${t}%`
								}))}
								value={String(activeCap)}
								onchange={(id: string) => setChargeLimit(true, Number(id))}
							/>
						{/if}
					</box>
				{/if}

				{#if telemetry.length > 0}
					<box class="mod-grid-card" orientation="vertical" spacing={8} hexpand>
						<box spacing={10} valign="center" hexpand>
							<MatIcon name="monitoring" size={18} class="shell-primary-icon" />
							<box orientation="vertical" spacing={1} hexpand>
								<label class="mod-card-title" label="Live Hardware Sensors" xalign={0} />
								<label class="mod-card-desc" label={deviceName} xalign={0} />
							</box>
							<button
								class="m3-seg-btn"
								valign="center"
								focusable
								aria-label="Refresh hardware sensors"
								tooltip="Refresh sensor readings"
								onclick={refreshSensors}
							>
								<box spacing={4} valign="center">
									<MatIcon name="refresh" size={14} />
									<label label="Refresh" />
								</box>
							</button>
						</box>

						{#each telemetry as sensor, i (`${sensor.id}:${i}`)}
							{@const reading = formatHardwareSensorReading(sensor)}
							{@const sevClass =
								sensor.severity === 'danger'
									? 'shell-danger-icon'
									: sensor.severity === 'warn'
										? 'shell-warn-icon'
										: 'shell-primary-icon'}
							<box class="kb-clean-row" spacing={8} valign="center" hexpand>
								<MatIcon name={sensor.icon || 'sensors'} size={15} class={sevClass} />
								<label
									class="mod-card-desc"
									label={sensor.label}
									tooltip={`Sensor ID: ${sensor.id} (pin it in Featured Sensor)`}
									xalign={0}
									hexpand
									ellipsize="end"
								/>
								<label class="m3-source-pill shell-num" label={reading || '—'} valign="center" />
							</box>
						{/each}
					</box>
				{/if}
			</box>
		{/if}
	{/if}
</box>
